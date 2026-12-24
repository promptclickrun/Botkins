//! The run of Claude Code for one artifact operation (`runClaudeArtifactCommand` of `claude-artifacts.mjs`).
//!
//! The program is started headless in the staged folder, with the fixed prompt as its one message. It asks `can_use_tool` before each
//! tool; every answer comes from [`evaluate_artifact_permission_request`], so a write happens only for the one operation asked for,
//! of the staged page, to a private place.
//!
//! The program runs in a process group of its own. A stop, a timeout, a host that closes and a future that is dropped all end the whole
//! group, so no helper the program started outlives the call.

use std::{path::PathBuf, process::Stdio, time::Duration};

use bk_base::{Error, Json, Map, Result, Value, js};
use bk_claude::{command::Env, launch::cli_launch};
use bk_core::BoxFuture;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, Command},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::permission::{Context, evaluate_artifact_permission_request};

/// How much of the end of the program's error output is kept.
const STDERR_UNITS: usize = 4000;
/// How long the program has to end after it was asked to, before it is made to.
const GRACE: Duration = Duration::from_secs(3);
/// The longest line of output that is read. A longer one is skipped, as a line that is not an event is.
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
/// How many bytes of events and tool results are kept. A program that floods its output cannot grow the memory of the host past this;
/// what comes after is read and dropped. (The JavaScript kept all of it.) The `result` event is always kept.
const MAX_KEPT_BYTES: usize = 32 * 1024 * 1024;
const STOPPED: &str = "Claude artifact command was stopped.";
const TIMED_OUT: &str = "Claude artifact command timed out.";

/// What to run, and what it may do.
#[derive(Clone, Debug)]
pub struct RunRequest {
    /// The program, as the finder found it.
    pub binary: String,
    /// Its arguments ([`crate::prompt::build_cli_args`]).
    pub args: Vec<String>,
    /// Exactly the environment it gets.
    pub env: Env,
    /// The staged folder, which is also where its file is.
    pub cwd: PathBuf,
    /// The one message it is given.
    pub prompt: String,
    /// How long it may take.
    pub timeout_ms: u64,
    /// "publish", "update", "read" or "list".
    pub operation: Option<String>,
    /// An update is private-only whatever the operation says.
    pub require_private_update: bool,
    /// The artifact an update or a read is about.
    pub expected_url: Option<String>,
    /// Ends the run, and the program with it.
    pub cancel: CancellationToken,
}

/// What a run came to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunOutput {
    /// The exit code; none when a signal ended the program.
    pub code: Option<i32>,
    /// Every event it wrote.
    pub events: Vec<Value>,
    /// The text of each tool result it was shown.
    pub tool_results: Vec<String>,
    /// Its `result` event.
    pub final_result: Option<Value>,
    /// The end of its error output.
    pub stderr: String,
    /// What the place of a write was reported to be.
    pub update_visibility: Option<String>,
    /// The words of a refusal made before the upload.
    pub visibility_refusal: Option<String>,
    /// Whether a write was authorised before it happened.
    pub preflight_authorized: bool,
}

/// Starts Claude Code for one operation. Tests give their own.
pub trait Runner: Send + Sync {
    /// Runs the operation to its end.
    fn run(&self, request: RunRequest) -> BoxFuture<Result<RunOutput>>;
}

/// The real program.
#[derive(Clone, Copy, Debug, Default)]
pub struct Process;

impl Runner for Process {
    fn run(&self, request: RunRequest) -> BoxFuture<Result<RunOutput>> {
        Box::pin(run_process(request))
    }
}

/// Ends a process group when the run that owns it is dropped before it ended it.
struct Group {
    pid: Option<u32>,
}

impl Group {
    fn signal(&self, hard: bool) {
        if let Some(pid) = self.pid {
            signal_group(pid, hard);
        }
    }

    fn disarm(&mut self) {
        self.pid = None;
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.signal(true);
    }
}

#[cfg(unix)]
fn signal_group(pid: u32, hard: bool) {
    let Ok(group) = i32::try_from(pid) else { return };
    let signal = if hard { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: `kill` takes two integers and touches no memory. The negative number names the group, which is the program's own
    // (it was started as the leader of a new one); a group that is gone answers ESRCH, which is ignored.
    unsafe {
        libc::kill(-group, signal);
    }
}

#[cfg(not(unix))]
fn signal_group(_pid: u32, _hard: bool) {}

/// Asks the group to end, gives it [`GRACE`], then ends whatever is left, and reaps the program. Windows has no group to
/// ask: the program is ended at once, as Node's `child.kill` does there.
async fn terminate(child: &mut Child) {
    let pid = child.id().filter(|_| cfg!(unix));
    if let Some(pid) = pid {
        signal_group(pid, false);
    } else {
        let _ = child.start_kill();
    }
    let ended = timeout(GRACE, child.wait()).await.is_ok();
    if let Some(pid) = pid {
        // A helper that ignores the request is ended with its group.
        signal_group(pid, true);
    }
    if !ended {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

/// The text of `read` up to the last whole character; the rest waits for the next read.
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

/// Reads output a line at a time. Cancelling a wait loses nothing.
struct Lines<R> {
    source: R,
    chunk: Vec<u8>,
    line: Vec<u8>,
    ready: std::collections::VecDeque<String>,
    skipping: bool,
    done: bool,
}

impl<R: tokio::io::AsyncRead + Unpin> Lines<R> {
    fn new(source: R) -> Self {
        Self { source, chunk: vec![0; 64 * 1024], line: Vec::new(), ready: Default::default(), skipping: false, done: false }
    }

    fn take(&mut self, bytes: &[u8]) {
        for part in bytes.split_inclusive(|byte| *byte == b'\n') {
            let ends = part.last() == Some(&b'\n');
            let body = if ends { &part[..part.len() - 1] } else { part };
            if !self.skipping {
                if self.line.len() + body.len() > MAX_LINE_BYTES {
                    self.skipping = true;
                    self.line.clear();
                } else {
                    self.line.extend_from_slice(body);
                }
            }
            if ends {
                if !self.skipping {
                    self.ready.push_back(String::from_utf8_lossy(&std::mem::take(&mut self.line)).into_owned());
                }
                self.skipping = false;
                self.line.clear();
            }
        }
    }

    /// The next line, or none when the output has ended.
    async fn next(&mut self) -> Option<String> {
        loop {
            if let Some(line) = self.ready.pop_front() {
                return Some(line);
            }
            if self.done {
                return None;
            }
            match self.source.read(&mut self.chunk).await {
                Ok(count) if count > 0 => {
                    let bytes = self.chunk[..count].to_vec();
                    self.take(&bytes);
                }
                _ => {
                    self.done = true;
                    if !self.line.is_empty() && !self.skipping {
                        self.ready.push_back(String::from_utf8_lossy(&std::mem::take(&mut self.line)).into_owned());
                    }
                }
            }
        }
    }
}

/// What has come of the run so far.
#[derive(Default)]
struct Progress {
    out: RunOutput,
    write_count: u32,
    /// Bytes of events and tool results kept so far.
    kept: usize,
}

impl Progress {
    /// Whether `size` more bytes may be kept; they are counted when they may.
    fn keep(&mut self, size: usize) -> bool {
        let room = self.kept.saturating_add(size) <= MAX_KEPT_BYTES;
        if room {
            self.kept += size;
        }
        room
    }
}

/// What a run is about, as the handling of each event needs it.
#[derive(Clone, Copy)]
struct Job<'a> {
    request: &'a RunRequest,
    operation: Option<&'a str>,
    /// The staged folder, absolute.
    cwd: &'a str,
    gate: Gate<'a>,
}

/// What ends a wait: the stop of the run, or its time.
#[derive(Clone, Copy)]
struct Gate<'a> {
    cancel: &'a CancellationToken,
    deadline: Instant,
}

impl Gate<'_> {
    /// `work`, unless the run is stopped or out of time first.
    async fn hold<T>(&self, work: impl std::future::Future<Output = T>) -> std::result::Result<T, &'static str> {
        tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(STOPPED),
            () = sleep_until(self.deadline) => Err(TIMED_OUT),
            out = work => Ok(out),
        }
    }
}

/// Makes an absolute, clean path of `cwd` (`path.resolve`).
fn absolute(cwd: &std::path::Path) -> PathBuf {
    let joined = if cwd.is_absolute() { cwd.to_path_buf() } else { std::env::current_dir().map(|here| here.join(cwd)).unwrap_or_else(|_| cwd.to_path_buf()) };
    let mut clean = PathBuf::new();
    for part in joined.components() {
        match part {
            std::path::Component::ParentDir => {
                clean.pop();
            }
            std::path::Component::CurDir => {}
            other => clean.push(other.as_os_str()),
        }
    }
    clean
}

/// Takes one event of the program: answers a permission request, notes a tool result or the end.
async fn handle(event: Value, size: usize, job: &Job<'_>, progress: &mut Progress, stdin: &mut Option<ChildStdin>) -> std::result::Result<(), &'static str> {
    let Job { request, operation, cwd, gate } = *job;
    if progress.keep(size) {
        progress.out.events.push(event.clone());
    }
    match event.text("type") {
        Some("control_request") if event.at("request").text("subtype") == Some("can_use_tool") => {
            let asked = event.at("request");
            let input = if asked.at("input").is_null() { Value::Object(Map::new()) } else { asked.at("input").clone() };
            let decision = evaluate_artifact_permission_request(
                asked,
                &Context { operation, expected_url: request.expected_url.as_deref(), resolved_cwd: Some(cwd), write_count: progress.write_count },
            );
            if decision.is_write {
                if let Some(visibility) = decision.visibility {
                    progress.out.update_visibility = Some(visibility.to_owned());
                }
                if decision.allow {
                    progress.out.preflight_authorized = true;
                    progress.write_count += 1;
                } else if let Some(refusal) = decision.refusal {
                    progress.out.visibility_refusal.get_or_insert(refusal);
                }
            } else if let Some(refusal) = decision.refusal {
                progress.out.visibility_refusal.get_or_insert(refusal);
            }
            let mut answer = Map::new();
            answer.insert("subtype".into(), "success".into());
            if let Some(id) = event.get("request_id") {
                answer.insert("request_id".into(), id.clone());
            }
            let verdict = if decision.allow {
                bk_base::json!({ "behavior": "allow", "updatedInput": input })
            } else {
                bk_base::json!({ "behavior": "deny", "message": decision.deny_message })
            };
            answer.insert("response".into(), verdict);
            write_line(stdin, &bk_base::json!({ "type": "control_response", "response": Value::Object(answer) }), gate).await?;
        }
        Some("user") if event.at("message").at("content").is_array() => {
            for block in event.at("message").list("content") {
                if block.text("type") == Some("tool_result")
                    && let Some(text) = block.at("content").as_str()
                    && progress.keep(text.len())
                {
                    progress.out.tool_results.push(text.to_owned());
                }
            }
        }
        Some("result") => {
            progress.out.final_result = Some(event);
            // Its work is done: ending its input lets it exit.
            *stdin = None;
        }
        _ => {}
    }
    Ok(())
}

/// Writes one JSON line to the program, within the time and the stop of the run: a program that stops reading its input must not hold
/// the run past either. A program that has gone takes nothing, and that is not an error: its output closing says it.
async fn write_line(stdin: &mut Option<ChildStdin>, value: &Value, gate: Gate<'_>) -> std::result::Result<(), &'static str> {
    let Some(pipe) = stdin.as_mut() else { return Ok(()) };
    let mut bytes = value.to_string().into_bytes();
    bytes.push(b'\n');
    let written = gate.hold(async { pipe.write_all(&bytes).await.and(pipe.flush().await) }).await?;
    if written.is_err() {
        *stdin = None;
    }
    Ok(())
}

/// Ends the program and its group, waits for it, and gives the error the run ends with.
async fn fail(child: &mut Child, group: &mut Group, message: &'static str) -> Error {
    terminate(child).await;
    group.disarm();
    Error::new(message)
}

async fn run_process(request: RunRequest) -> Result<RunOutput> {
    let operation = request.operation.clone().or_else(|| request.require_private_update.then(|| "update".to_owned()));
    let requires_write_preflight = matches!(operation.as_deref(), Some("publish" | "update")) || request.require_private_update;
    let launch = cli_launch(&request.binary, &request.args, &request.env, bk_claude::launch::WINDOWS, request.env.get("SystemRoot").map(String::as_str))
        .map_err(Error::new)?;

    let mut command = std::process::Command::new(&launch.file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if launch.verbatim {
            for arg in &launch.args {
                command.raw_arg(arg);
            }
        } else {
            command.args(&launch.args);
        }
        // No console window for a program of the background.
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    command.args(&launch.args);
    command.current_dir(&request.cwd).env_clear().envs(&request.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    bk_base::os::complete_environment(&mut command);
    let mut command = Command::from(command);
    command.kill_on_drop(true);
    // The program leads a group of its own, so that what it starts can be ended with it.
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| Error::new(error.to_string()))?;
    let mut group = Group { pid: child.id() };
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stderr = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let stderr_task = stderr_pipe.map(|mut pipe| {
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
        })
    });

    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
    let cwd = absolute(&request.cwd).to_string_lossy().into_owned();
    let mut progress = Progress::default();
    let mut lines = stdout.map(Lines::new);

    let gate = Gate { cancel: &request.cancel, deadline };
    let job = Job { request: &request, operation: operation.as_deref(), cwd: &cwd, gate };

    // The single fixed prompt goes in as the one message.
    if let Err(message) = write_line(&mut stdin, &bk_base::json!({ "type": "user", "message": { "role": "user", "content": request.prompt } }), gate).await {
        return Err(fail(&mut child, &mut group, message).await);
    }

    if let Some(reader) = lines.as_mut() {
        loop {
            match gate.hold(reader.next()).await {
                Err(message) => return Err(fail(&mut child, &mut group, message).await),
                Ok(None) => break,
                Ok(Some(line)) => {
                    let size = line.len();
                    let line = js::trim(&line);
                    if line.is_empty() {
                        continue;
                    }
                    // Not one of its events: a banner from a wrapper script.
                    if let Ok(event) = serde_json::from_str::<Value>(line)
                        && let Err(message) = handle(event, size, &job, &mut progress, &mut stdin).await
                    {
                        return Err(fail(&mut child, &mut group, message).await);
                    }
                }
            }
        }
    }
    drop(stdin);

    // Its output is closed: it exits now, or it is made to when the time is up.
    let status = match gate.hold(child.wait()).await {
        Ok(status) => status,
        Err(message) => return Err(fail(&mut child, &mut group, message).await),
    };
    // It is reaped; whatever it started and left behind goes with its group (the group is still named by its number while one is in it).
    group.signal(true);
    group.disarm();
    if let Some(mut task) = stderr_task {
        // A helper that kept the pipe open must not hold the answer back.
        if timeout(Duration::from_secs(1), &mut task).await.is_err() {
            task.abort();
        }
    }
    let code = status.map_err(|error| Error::new(error.to_string()))?.code();
    let tail = stderr.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    let mut out = progress.out;
    out.code = code;
    out.stderr = tail;
    // Fail closed: what the program says after an upload is never a gate. A write that ended without an authorisation before it is refused.
    if requires_write_preflight && out.visibility_refusal.is_none() && !out.preflight_authorized {
        let verb = if operation.as_deref() == Some("update") { "update" } else { "publish" };
        out.visibility_refusal = Some(format!("Refused to {verb}: pre-upload authorization did not occur before writing to claude.ai."));
    }
    if out.final_result.is_some() || out.visibility_refusal.is_some() || code == Some(0) {
        return Ok(out);
    }
    let said = js::trim(&out.stderr).split('\n').rfind(|line| !line.is_empty()).map(str::to_owned);
    Err(Error::new(said.unwrap_or_else(|| format!("Claude Code exited with code {}.", code.map_or("null".to_owned(), |code| code.to_string())))))
}
