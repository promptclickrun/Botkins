//! Running a hook's command. It follows `runHookProcess` of `plugin-runtime.mjs`.
//!
//! The command runs through the shell (`/bin/sh -c`; `cmd` on Windows) with exactly the environment
//! it is given, its event as JSON on standard input, and a time limit. On a POSIX system the shell
//! leads a process group of its own, so a time-out stops what the command started too. At the limit
//! the group gets SIGTERM, and one second later SIGKILL: a command that ignores the first is
//! stopped for good. Standard output is kept up to 256,000 characters, standard error only at its end
//! (4,000 characters), redacted before it is cut.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use bk_base::{Value, js, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

/// The most of a hook's standard output that is kept (UTF-16 units).
pub const MAX_HOOK_OUTPUT: usize = 256_000;
/// The most of a hook's standard error that is kept (UTF-16 units).
pub const MAX_HOOK_ERROR: usize = 4_000;
/// How long a command that ignored SIGTERM is left before SIGKILL.
const KILL_AFTER: Duration = Duration::from_secs(1);

/// What to run a hook with.
pub struct HookOptions<'a> {
    /// Where it runs.
    pub cwd: PathBuf,
    /// The whole environment: nothing else is passed on.
    pub env: Vec<(String, String)>,
    /// The time limit.
    pub timeout_ms: f64,
    /// Redacts what the command wrote to standard error before it is kept.
    pub redact: Option<&'a (dyn Fn(&str) -> String + Sync)>,
    /// How many characters of standard error are held back unredacted until more arrives, so a secret that is split between two reads is found.
    pub redact_overlap: usize,
}

/// How a hook command ended.
#[derive(Clone, Debug, PartialEq)]
pub struct HookRun {
    /// Standard output when the command ended with code 0, else nothing.
    pub output: Option<String>,
    /// The exit code; nothing for a command that was stopped or ended by a signal.
    pub code: Option<i32>,
    /// The command was stopped at its limit.
    pub timed_out: bool,
    /// The command could not be started.
    pub error: Option<String>,
    /// The end of standard error, redacted.
    pub stderr: String,
    /// More than `stderr` was written.
    pub stderr_cut: bool,
    /// How long it took.
    pub ms: u64,
}

impl HookRun {
    /// As the JavaScript answer: `output, code, timedOut, stderr, stderrCut?, ms, error?`.
    pub fn to_value(&self) -> Value {
        let mut value = json!({ "output": self.output, "code": self.code, "timedOut": self.timed_out, "stderr": self.stderr });
        if self.stderr_cut {
            value["stderrCut"] = Value::Bool(true);
        }
        value["ms"] = json!(self.ms);
        if let Some(error) = &self.error {
            value["error"] = json!(error);
        }
        value
    }
}

/// Bytes of a stream as text, a chunk at a time. A character split between two reads is kept for the next.
#[derive(Default)]
struct Utf8Stream {
    held: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, chunk: &[u8]) -> String {
        self.held.extend_from_slice(chunk);
        let mut out = String::new();
        let mut rest: &[u8] = &self.held;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    rest = &[];
                    break;
                }
                Err(error) => {
                    let (good, bad) = rest.split_at(error.valid_up_to());
                    out.push_str(std::str::from_utf8(good).unwrap_or_default());
                    match error.error_len() {
                        Some(length) => {
                            out.push('\u{fffd}');
                            rest = &bad[length..];
                        }
                        None => {
                            rest = bad;
                            break;
                        }
                    }
                }
            }
        }
        self.held = rest.to_vec();
        out
    }

    fn finish(&mut self) -> String {
        if self.held.is_empty() { String::new() } else { String::from_utf8_lossy(&std::mem::take(&mut self.held)).into_owned() }
    }
}

#[derive(Default)]
struct Kept {
    output: String,
    output_len: usize,
    stderr: String,
    pending: String,
    stderr_cut: bool,
}

/// The words Node gives a failed start.
fn start_error(error: &std::io::Error, shell: &str) -> String {
    use std::io::ErrorKind;
    let name = match error.kind() {
        ErrorKind::NotFound => "ENOENT",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::OutOfMemory => "ENOMEM",
        ErrorKind::WouldBlock => "EAGAIN",
        _ => return error.to_string(),
    };
    format!("spawn {shell} {name}")
}

#[cfg(unix)]
const SHELL: &str = "/bin/sh";
#[cfg(windows)]
const SHELL: &str = "cmd.exe";

fn shell_command(command: &str) -> Command {
    #[cfg(unix)]
    {
        let mut shell = Command::new(SHELL);
        shell.arg("-c").arg(command).process_group(0);
        shell
    }
    #[cfg(windows)]
    {
        let mut shell = Command::new(SHELL);
        shell.args(["/d", "/s", "/c"]).raw_arg(format!("\"{command}\"")).creation_flags(0x0800_0000);
        shell
    }
}

/// Ends the command and what it started.
fn stop_tree(pid: Option<u32>, hard: bool) {
    let Some(pid) = pid else { return };
    #[cfg(unix)]
    {
        let signal = if hard { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: `kill` takes two integers and touches no memory. The negative number names the process group the shell leads (it was started as its leader).
        unsafe {
            libc::kill(-(pid as libc::pid_t), signal);
        }
    }
    #[cfg(windows)]
    {
        let _ = hard;
        let _ = std::process::Command::new("taskkill").args(["/pid", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    }
}

fn keep_output(kept: &Mutex<Kept>, text: &str) {
    let mut kept = kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if kept.output_len < MAX_HOOK_OUTPUT {
        let room = MAX_HOOK_OUTPUT - kept.output_len;
        let take = js::head(text, room);
        kept.output_len += js::len(take);
        kept.output.push_str(take);
    }
}

fn keep_error(kept: &Mutex<Kept>, text: &str, options: &HookOptions) {
    let mut kept = kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let pending = std::mem::take(&mut kept.pending);
    let mut next = format!("{}{}{}", kept.stderr, pending, text);
    if let Some(redact) = options.redact {
        // The last `overlap` characters stay unredacted until more arrives: a secret may continue in the next read.
        let total = js::len(&next);
        let hold = options.redact_overlap.min(total);
        let head = redact(js::head(&next, total - hold));
        kept.pending = js::slice(&next, total - hold, total).to_owned();
        next = head;
    }
    let total = js::len(&next);
    if total > MAX_HOOK_ERROR {
        kept.stderr_cut = true;
    }
    kept.stderr = js::tail(&next, MAX_HOOK_ERROR).to_owned();
}

fn flush_pending(kept: &Mutex<Kept>, options: &HookOptions) {
    let mut kept = kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if kept.pending.is_empty() {
        return;
    }
    let pending = std::mem::take(&mut kept.pending);
    let tail = options.redact.map_or_else(|| pending.clone(), |redact| redact(&pending));
    let whole = format!("{}{}", kept.stderr, tail);
    kept.stderr = js::tail(&whole, MAX_HOOK_ERROR).to_owned();
}

async fn read_all(mut stream: impl AsyncReadExt + Unpin, mut each: impl FnMut(&str)) {
    let mut decoder = Utf8Stream::default();
    let mut buffer = vec![0u8; 65_536];
    loop {
        match stream.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                let text = decoder.push(&buffer[..count]);
                if !text.is_empty() {
                    each(&text);
                }
            }
        }
    }
    let rest = decoder.finish();
    if !rest.is_empty() {
        each(&rest);
    }
}

/// Runs one hook command with its event as JSON on standard input, and says how it ended.
pub async fn run_hook_process(command: &str, input: &Value, options: &HookOptions<'_>) -> HookRun {
    let started = Instant::now();
    let kept = Mutex::new(Kept::default());
    let result = |kept: &Mutex<Kept>, output: Option<String>, code: Option<i32>, timed_out: bool, error: Option<String>| {
        let kept = kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        HookRun {
            output,
            code,
            timed_out,
            error,
            stderr: kept.stderr.clone(),
            stderr_cut: kept.stderr_cut,
            ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        }
    };
    // (Node refuses to start nothing.)
    if command.is_empty() {
        return result(&kept, None, None, false, Some("The argument 'file' cannot be empty. Received ''".to_owned()));
    }
    let mut child: Child = {
        let mut shell = shell_command(command);
        shell
            .current_dir(&options.cwd)
            .env_clear()
            .envs(options.env.iter().map(|(key, value)| (key, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        bk_base::os::complete_environment(shell.as_std_mut());
        match shell.spawn() {
            Ok(child) => child,
            Err(error) => return result(&kept, None, None, false, Some(start_error(&error, SHELL))),
        }
    };
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    // A hook need not read what it is sent. One that ends first closes its input, and the write then fails (EPIPE).
    // That is no fault of the hook: its answer still counts.
    let body = js::stringify(input);
    let write = async move {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(body.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
    };
    let read_output = async {
        if let Some(stdout) = stdout {
            read_all(stdout, |text| keep_output(&kept, text)).await;
        }
    };
    let read_error = async {
        if let Some(stderr) = stderr {
            read_all(stderr, |text| keep_error(&kept, text, options)).await;
        }
    };
    let limit = Duration::from_secs_f64((options.timeout_ms / 1000.0).clamp(0.0, 1.0e9));
    let finished = async {
        let (status, ..) = tokio::join!(child.wait(), write, read_output, read_error);
        status
    };
    let ended = tokio::time::timeout(limit, finished).await;
    match ended {
        Ok(status) => {
            flush_pending(&kept, options);
            match status {
                Ok(status) => {
                    let code = status.code();
                    let output = if code == Some(0) { Some(kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).output.clone()) } else { None };
                    result(&kept, output, code, false, None)
                }
                Err(error) => result(&kept, None, None, false, Some(error.to_string())),
            }
        }
        Err(_) => {
            stop_tree(pid, false);
            // A command that ignores SIGTERM is stopped for good a moment later. The shell is reaped then, so its number is not reused before.
            tokio::spawn(async move {
                tokio::time::sleep(KILL_AFTER).await;
                stop_tree(pid, true);
                let _ = child.wait().await;
            });
            flush_pending(&kept, options);
            result(&kept, None, None, true, None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_split_between_reads_is_kept_whole() {
        let mut stream = Utf8Stream::default();
        let bytes = "é€".as_bytes();
        let mut text = stream.push(&bytes[..1]);
        text.push_str(&stream.push(&bytes[1..3]));
        text.push_str(&stream.push(&bytes[3..]));
        assert_eq!(text, "é€");
        assert_eq!(stream.push(&[0xff]), "\u{fffd}");
    }
}
