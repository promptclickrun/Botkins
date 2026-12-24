//! A run of Claude Code as a process: what is written to its input, what is read from its output,
//! and the last of its error output (the `reader` and the child handling in harness/claude.mjs,
//! `providerLines` in providers/lines.mjs).
//!
//! Output is read a line at a time. A line that isn't JSON (a banner from a wrapper script) is skipped.
//! A reader without a limit waits for as long as it takes: only the person's Stop, which kills the
//! process, or the process exiting ends the wait.
//!
//! What was read and not yet taken is bounded in bytes. A reader that is slow makes the reading task wait for room, so it
//! stops reading the process's output; the process then waits on its full pipe, and memory stays flat. Stop ends that wait at once.

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use bk_base::{Value, js, json::truthy};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin},
    sync::{Mutex, OwnedSemaphorePermit, Semaphore, mpsc, watch},
};
use tokio_util::sync::CancellationToken;

use crate::{command::Env, error::PlanError, launch::Command};

/// The longest line the program may write (a model message that has no end is not read into memory).
pub const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
/// How many bytes of what a process said may wait to be taken. A line longer than this is let in alone, when nothing else waits.
pub const QUEUE_BYTES: usize = 8 * 1024 * 1024;
/// How much of the end of a run's error output is kept for a message.
const STDERR_UNITS: usize = 2000;

/// Everything needed to start a run.
#[derive(Clone, Debug)]
pub struct Launch {
    pub command: Command,
    pub cwd: PathBuf,
    pub env: Env,
}

/// Lets a caller (a test with a stand-in program) change what is started.
pub type Launcher = Arc<dyn Fn(Launch) -> Launch + Send + Sync>;

/// What the output of a run held.
enum Line {
    Event(Value),
    /// A line longer than [`MAX_LINE_BYTES`].
    TooLong,
}

/// A started process of Claude Code.
pub struct Proc {
    stdin: Mutex<Option<ChildStdin>>,
    lines: Mutex<mpsc::UnboundedReceiver<(Line, Option<OwnedSemaphorePermit>)>>,
    /// One permit for each byte that may still wait; a line holds its bytes' permits until it is taken.
    room: Arc<Semaphore>,
    limit: usize,
    stderr: Arc<std::sync::Mutex<String>>,
    exited: watch::Receiver<bool>,
    kill: CancellationToken,
    stop_reading: CancellationToken,
}

impl Drop for Proc {
    fn drop(&mut self) {
        self.kill.cancel();
        self.stop_reading.cancel();
    }
}

/// The text of `bytes` up to the last complete character; the rest waits for the next read.
fn decode(carry: &mut Vec<u8>, read: &[u8]) -> String {
    carry.extend_from_slice(read);
    let valid = match std::str::from_utf8(carry) {
        Ok(_) => carry.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => carry.len(),
    };
    let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
    carry.drain(..valid);
    text
}

impl Proc {
    /// Starts the process: its environment is exactly `launch.env`, its input, output and error output are pipes, and it is
    /// killed when this value is dropped. The error is the system's: not found, not allowed. Up to [`QUEUE_BYTES`] of its
    /// output wait to be taken.
    pub fn spawn(launch: &Launch) -> std::io::Result<Self> {
        Self::spawn_bounded(launch, QUEUE_BYTES)
    }

    /// [`spawn`](Self::spawn) with at most `queue_bytes` of output waiting (a line longer than that waits alone).
    pub fn spawn_bounded(launch: &Launch, queue_bytes: usize) -> std::io::Result<Self> {
        let limit = queue_bytes.clamp(1, u32::MAX as usize);
        let room = Arc::new(Semaphore::new(limit));
        let mut command = std::process::Command::new(&launch.command.file);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            if launch.command.verbatim {
                for arg in &launch.command.args {
                    command.raw_arg(arg);
                }
            } else {
                command.args(&launch.command.args);
            }
            // No console window for a program of the background.
            command.creation_flags(0x0800_0000);
        }
        #[cfg(not(windows))]
        command.args(&launch.command.args);
        command.current_dir(&launch.cwd).env_clear().envs(&launch.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        bk_base::os::complete_environment(&mut command);
        let mut command = tokio::process::Command::from(command);
        command.kill_on_drop(true);
        let mut child: Child = command.spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        let stop_reading = CancellationToken::new();
        let (sender, lines) = mpsc::unbounded_channel();
        if let Some(mut stdout) = stdout {
            let stop = stop_reading.clone();
            let room = room.clone();
            tokio::spawn(async move {
                // Waits for room for a line. None: the reading was stopped, or the queue was closed.
                let admit = |bytes: usize| {
                    let (room, stop) = (room.clone(), stop.clone());
                    async move {
                        let wanted = u32::try_from(bytes.clamp(1, limit)).unwrap_or(u32::MAX);
                        tokio::select! {
                            () = stop.cancelled() => None,
                            permit = room.acquire_many_owned(wanted) => permit.ok(),
                        }
                    }
                };
                let mut line: Vec<u8> = Vec::new();
                let mut buffer = vec![0u8; 64 * 1024];
                loop {
                    let read = tokio::select! {
                        () = stop.cancelled() => return,
                        read = stdout.read(&mut buffer) => read,
                    };
                    let Ok(count) = read else { break };
                    if count == 0 {
                        break;
                    }
                    let mut rest = &buffer[..count];
                    while !rest.is_empty() {
                        let (part, end) = match rest.iter().position(|byte| *byte == b'\n') {
                            Some(at) => (&rest[..at], Some(at)),
                            None => (rest, None),
                        };
                        if line.len() + part.len() > MAX_LINE_BYTES {
                            let _ = sender.send((Line::TooLong, None));
                            return;
                        }
                        line.extend_from_slice(part);
                        let Some(end) = end else { break };
                        rest = &rest[end + 1..];
                        if line.last() == Some(&b'\r') {
                            line.pop();
                        }
                        let text = String::from_utf8_lossy(&line).into_owned();
                        line.clear();
                        // Not one of its events: the events around it still count.
                        if let Ok(event) = serde_json::from_str::<Value>(&text) {
                            // While there is no room this task reads nothing more: the process waits on its pipe.
                            let Some(permit) = admit(text.len()).await else { return };
                            let _ = sender.send((Line::Event(event), Some(permit)));
                        }
                    }
                }
                if !line.is_empty()
                    && let Ok(event) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&line))
                    && let Some(permit) = admit(line.len()).await
                {
                    let _ = sender.send((Line::Event(event), Some(permit)));
                }
            });
        }

        let stderr = Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut pipe) = stderr_pipe {
            let kept = stderr.clone();
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 8 * 1024];
                let mut carry = Vec::new();
                while let Ok(count) = pipe.read(&mut buffer).await {
                    if count == 0 {
                        break;
                    }
                    let text = decode(&mut carry, &buffer[..count]);
                    let mut kept = kept.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                    kept.push_str(&text);
                    let tail = js::tail(&kept, STDERR_UNITS).to_owned();
                    *kept = tail;
                }
            });
        }

        let kill = CancellationToken::new();
        let (done, exited) = watch::channel(false);
        let killer = kill.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                () = killer.cancelled() => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                }
            }
            let _ = done.send(true);
        });

        Ok(Self { stdin: Mutex::new(stdin), lines: Mutex::new(lines), room, limit, stderr, exited, kill, stop_reading })
    }

    /// Writes one line to the process's input. A process that has gone away takes nothing, and that is not an error here:
    /// the output closing says it.
    pub async fn write_line(&self, line: &str) {
        let mut stdin = self.stdin.lock().await;
        if let Some(pipe) = stdin.as_mut() {
            let mut bytes = Vec::with_capacity(line.len() + 1);
            bytes.extend_from_slice(line.as_bytes());
            bytes.push(b'\n');
            if pipe.write_all(&bytes).await.is_err() || pipe.flush().await.is_err() {
                *stdin = None;
            }
        }
    }

    /// Ends the process's input: the end of the conversation it was given.
    pub async fn end_input(&self) {
        let mut stdin = self.stdin.lock().await;
        if let Some(mut pipe) = stdin.take() {
            let _ = pipe.shutdown().await;
        }
    }

    /// The next thing the process says, or none when it is done (its output closed because it exited). A parsed value that
    /// JavaScript calls false (null, 0, false, "") counts as done too. With a `limit`, silence for longer than it is a 504.
    pub async fn next(&self, limit: Option<Duration>) -> Result<Option<Value>, PlanError> {
        let read = async {
            let mut lines = self.lines.lock().await;
            match lines.recv().await {
                None => Ok(None),
                Some((Line::TooLong, _)) => Err(PlanError::api("The model provider sent an oversized message.")),
                // The line's bytes are free again as it is taken.
                Some((Line::Event(event), _room)) => Ok(truthy(&event).then_some(event)),
            }
        };
        match limit.filter(|limit| !limit.is_zero()) {
            Some(limit) => tokio::time::timeout(limit, read).await.unwrap_or_else(|_| Err(PlanError::new(504, "api_error", "Claude Code stopped answering."))),
            None => read.await,
        }
    }

    /// How many bytes of its output wait to be taken.
    pub fn queued_bytes(&self) -> usize {
        self.limit - self.room.available_permits().min(self.limit)
    }

    /// Stops reading its output: what it says from now on is not kept.
    pub fn stop_reading(&self) {
        self.stop_reading.cancel();
    }

    /// Ends the process.
    pub fn kill(&self) {
        self.kill.cancel();
    }

    /// Whether the process has exited.
    pub fn exited(&self) -> bool {
        *self.exited.borrow()
    }

    /// Resolves when the process has exited.
    pub async fn wait_exit(&self) {
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(|done| *done).await;
    }

    /// The end of what it wrote on its error output.
    pub fn stderr(&self) -> String {
        self.stderr.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::decode;

    #[test]
    fn a_character_cut_between_reads_is_kept_whole() {
        let bytes = "é😀".as_bytes();
        let mut carry = Vec::new();
        let mut text = String::new();
        for byte in bytes {
            text.push_str(&decode(&mut carry, &[*byte]));
        }
        assert_eq!(text, "é😀");
        assert!(carry.is_empty());
        assert_eq!(decode(&mut Vec::new(), &[0xff, b'a']), "\u{fffd}a");
    }
}
