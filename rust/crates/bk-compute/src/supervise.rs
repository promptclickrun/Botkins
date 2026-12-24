//! Runs a command under a lease and counts everything it starts (`compute/supervise.mjs`).
//!
//! The caller owns the output, the timeouts and the consent. Only counters reach the ledger: never a
//! command, a path or a name of a test. A command is started by a guard (`guard.rs`), which leads a
//! group of its own; the supervisor samples that group every second, and it never ends until every
//! process the command started has gone, or has been seen to stay and is charged for.

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};
use tokio_util::sync::CancellationToken;

use crate::{
    BoxFuture,
    host::{Compute, Lease, Patch, Request, aborted, check_cancel},
    launch,
    platform::{self, Started, Writer},
    runner::{self, Env, classify},
    system::{self, Identity, Proc, same_process},
    verify::{Check, Run, node_program},
};

/// Where a command's output goes as it comes: the bytes, and whether they are from the error stream.
pub type OnData = Box<dyn FnMut(&[u8], bool) + Send>;

/// What happened to a command.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    pub code: Option<i32>,
    pub signal: Option<String>,
    /// The command could not be started at all.
    pub failed: bool,
}

/// What to run, where, and under which lease.
#[derive(Default)]
pub struct Supervise {
    pub file: String,
    pub args: Vec<String>,
    /// The shell expression the command is, when it was written as one: it decides how heavy the job is.
    pub command: Option<String>,
    pub cwd: Option<PathBuf>,
    /// What the command starts with. Nothing means this process's own.
    pub env: Option<Env>,
    /// Standard input, when the command has captured text for it.
    pub input: Option<Vec<u8>>,
    /// The command shares this process's standard streams.
    pub inherit: bool,
    pub timeout: Option<Duration>,
    /// The person's Stop.
    pub cancel: Option<CancellationToken>,
    pub request: Request,
    pub on_data: Option<OnData>,
    pub on_timeout: Option<Box<dyn FnOnce() + Send>>,
    /// Runs once the lease is held, before the command starts: an install that is no longer needed can say so.
    pub before_launch: Option<BoxFuture<Result<()>>>,
}

/// How far a test run has come, as the workers' markers say.
#[derive(Clone, Debug, Default)]
struct Files {
    started: u64,
    completed: u64,
    cpu_ms: f64,
    active: Vec<(String, i64)>,
    recent: Vec<(String, bool, i64)>,
}

impl Files {
    fn to_value(&self) -> Value {
        json!({
            "started": self.started, "completed": self.completed, "cpuMs": bk_base::json::number(self.cpu_ms),
            "active": self.active.iter().map(|(file, at)| json!({"file": file, "at": at})).collect::<Vec<_>>(),
            "recent": self.recent.iter().map(|(file, done, at)| json!({"file": file, "done": done, "at": at})).collect::<Vec<_>>(),
        })
    }
}

/// Reads and removes the two markers a test worker writes: no names, paths or results.
fn markers(dir: Option<&std::path::Path>, stats: &mut Files) {
    let Some(dir) = dir else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut names: Vec<String> = entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    let time = |name: &str| name.get(17..30).unwrap_or(name.get(17..).unwrap_or_default()).to_owned();
    names.sort_by(|a, b| time(a).cmp(&time(b)).then_with(|| b.cmp(a)));
    let pattern = marker_pattern();
    for name in names {
        let Some(found) = pattern.captures(&name) else { continue };
        if std::fs::remove_file(dir.join(&name)).is_err() {
            continue;
        }
        let (file, at) = (found[1].to_owned(), found[2].parse::<i64>().unwrap_or(0));
        if let Some(cpu) = found.get(3) {
            stats.completed += 1;
            stats.cpu_ms += cpu.as_str().parse::<f64>().unwrap_or(0.0) / 1000.0;
            stats.active.retain(|entry| entry.0 != file);
            stats.recent.push((file, true, at));
        } else {
            stats.started += 1;
            if stats.active.len() < 32 {
                stats.active.push((file.clone(), at));
            }
            stats.recent.push((file, false, at));
        }
        if stats.recent.len() > 12 {
            stats.recent.remove(0);
        }
    }
}

fn marker_pattern() -> &'static regex::Regex {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    PATTERN.get_or_init(|| regex::Regex::new(r"^([0-9a-f]{16})\.([0-9]{13})\.(?:start|end\.([0-9]{1,15}))$").expect("a fixed pattern"))
}

/// Runs a command under a lease and answers how it ended. The caller owns its output, timeouts and consent.
pub async fn supervise(host: &Arc<Compute>, options: Supervise) -> Result<Outcome> {
    host.retain();
    let done = execute(host, options).await;
    host.release();
    done
}

/// What `execute` keeps while the command runs.
struct Running {
    lease: Lease,
    guard_pid: i64,
    root: Option<Identity>,
    scope: bool,
    pid: Option<i64>,
    prior: Vec<Proc>,
    /// Why the last look at the processes could not be used. It is told once.
    unseen: Option<String>,
    cpu_ms: f64,
    last_activity: i64,
    cancelled: bool,
    files: Files,
    progress_dir: Option<PathBuf>,
    shared: Arc<Shared>,
}

/// What the readers of the command's output tell.
#[derive(Default)]
struct Shared {
    progress: AtomicU64,
    last_activity: AtomicI64,
}

impl Running {
    /// What the command uses is not known from this look: the counts stay as they were.
    fn not_seen(&mut self, why: String) {
        if self.unseen.as_ref() != Some(&why) {
            tracing::debug!(lease = %self.lease.id, "{why}");
            self.unseen = Some(why);
        }
    }

    /// One look at the group: what it has used, and whether it is quiet.
    fn apply_sample(&mut self, rows: &[Proc]) {
        let Some(leader) = rows.iter().find(|row| row.pid == self.guard_pid) else {
            return self.not_seen(format!("the guard {} is not among the {} processes", self.guard_pid, rows.len()));
        };
        if let Some(root) = self.root.as_ref().filter(|root| !same_process(Some(root), Some(&Identity::of(leader)))) {
            return self.not_seen(format!("the guard {} began at {:?} and not at {:?}", self.guard_pid, leader.birth, root.birth));
        }
        self.unseen = None;
        let root = Identity::of(leader);
        self.root = Some(root.clone());
        let mut members: Vec<&Proc> = system::tree(rows, &root, &self.prior);
        for row in rows {
            if cfg!(unix) && row.group == Some(self.guard_pid) && !members.iter().any(|member| std::ptr::eq(*member, row)) {
                members.push(row);
            }
        }
        let descendants: Vec<Proc> = members.into_iter().filter(|row| row.pid != root.pid).cloned().collect();
        let before = self.cpu_ms;
        for row in &descendants {
            let old = self.prior.iter().find(|old| same_process(Some(&Identity::of(old)), Some(&Identity::of(row)))).map_or(0.0, |old| old.cpu_ms);
            self.cpu_ms += (row.cpu_ms - old).max(0.0);
        }
        let usage = if self.scope { system::scope_usage(&self.lease.id, false) } else { None };
        if let Some(usage) = usage.as_ref().filter(|usage| usage.cpu_ms >= 0.0) {
            self.cpu_ms = usage.cpu_ms;
        }
        let events = self.files.started + self.files.completed;
        markers(self.progress_dir.as_deref(), &mut self.files);
        let output = self.shared.last_activity.load(Ordering::Relaxed);
        if output > self.last_activity {
            self.last_activity = output;
        }
        if before != self.cpu_ms || self.files.started + self.files.completed != events || descendants.len() != self.prior.len() {
            self.last_activity = now_ms();
        }
        let quiet = now_ms() - self.last_activity > 30_000;
        let wait = match self.files.active.first() {
            Some((file, _)) => format!("No recent progress in file {}", bk_base::js::head(file, 8)),
            None => "No recent CPU, file or output progress".to_owned(),
        };
        let state = if self.cancelled {
            "draining"
        } else if self.lease.background {
            "detached"
        } else if quiet {
            "waiting"
        } else {
            "running"
        };
        let mut patch: Patch = vec![
            ("root", Some(root.to_value())),
            ("group", leader.group.map(|group| json!(group))),
            ("scope", Some(json!(self.scope))),
            ("cpuMs", Some(bk_base::json::number(self.cpu_ms.max(self.files.cpu_ms)))),
            ("progress", Some(json!(self.shared.progress.load(Ordering::Relaxed)))),
            ("files", Some(self.files.to_value())),
            ("descendants", Some(json!(descendants.len()))),
        ];
        if let Some(born) = descendants.iter().find(|row| Some(row.pid) == self.pid) {
            patch.push(("birth", Some(json!(born.birth))));
        }
        let memory = usage
            .as_ref()
            .map(|usage| usage.memory)
            .filter(|memory| *memory != 0.0 && !memory.is_nan())
            .unwrap_or_else(|| descendants.iter().map(|row| row.memory).sum());
        patch.push(("descendantsSeen", Some(Value::Array(descendants.iter().take(128).map(|row| Identity::of(row).to_value()).collect()))));
        patch.push(("memory", Some(bk_base::json::number(memory))));
        patch.push(("state", Some(json!(state))));
        patch.push((
            "reason",
            Some(if quiet {
                json!(wait)
            } else if self.cancelled {
                json!("Stopping command")
            } else {
                Value::Null
            }),
        ));
        self.lease.update(patch);
        self.prior = descendants;
    }
}

/// The Node program that every test worker of a run starts through, written where the command can import it.
fn progress_script(host: &Compute) -> Option<String> {
    let path = host.dir().join("compute").join("file-progress.mjs");
    const SOURCE: &str = include_str!("file-progress.mjs");
    if std::fs::read_to_string(&path).map_or(true, |current| current != SOURCE) {
        std::fs::write(&path, SOURCE).ok()?;
    }
    Some(file_url(&path))
}

/// `file:///…` for a path, as `import` takes it.
pub fn file_url(path: &std::path::Path) -> String {
    let mut out = String::from("file://");
    for byte in path.to_string_lossy().bytes() {
        if byte.is_ascii_alphanumeric() || b"/-._~!$&'()*+,;=:@".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

async fn execute(host: &Arc<Compute>, mut options: Supervise) -> Result<Outcome> {
    let cancel = options.cancel.clone();
    let command = options
        .command
        .clone()
        .map_or_else(|| runner::Command::Argv(std::iter::once(options.file.clone()).chain(options.args.clone()).collect()), runner::Command::Text);
    let job = classify(&command);
    let mut request = std::mem::take(&mut options.request);
    if request.kind.is_empty() {
        request.kind = job.kind.to_owned();
    }
    request.requested = request.requested.or(job.requested);
    if request.cwd.is_none() {
        request.cwd = options.cwd.as_ref().map(|cwd| cwd.to_string_lossy().into_owned());
    }
    let lease = host.acquire(&request, cancel.as_ref()).await?;
    let shared = Arc::new(Shared { progress: AtomicU64::new(0), last_activity: AtomicI64::new(now_ms()) });
    let mut running = Running {
        lease,
        guard_pid: 0,
        root: None,
        scope: false,
        pid: None,
        prior: Vec::new(),
        unseen: None,
        cpu_ms: 0.0,
        last_activity: now_ms(),
        cancelled: false,
        files: Files::default(),
        progress_dir: None,
        shared: shared.clone(),
    };
    let mut result = Outcome::default();
    let mut uncertain = false;
    let mut survivors: Vec<Identity> = Vec::new();
    let outcome: Result<()> = async {
        check_cancel(cancel.as_ref())?;
        // A queued install may no longer be necessary when its lease becomes available.
        if let Some(before) = options.before_launch.take() {
            before.await?;
            check_cancel(cancel.as_ref())?;
        }
        let base = options.env.clone().unwrap_or_else(|| std::env::vars().collect());
        let mut env = runner::environment(&base, running.lease.workers as f64);
        let mut progress = None;
        // The adapter that holds a test run to its budget is a shell script, which Windows has no use for.
        if cfg!(unix) && running.lease.workers != 0 {
            let bin = launch::runner_path(&host.helper, host.dir())?;
            let path = base.get("PATH").cloned().unwrap_or_else(|| "/usr/bin:/bin".to_owned());
            env.insert("PATH".into(), format!("{}{}{}", bin.display(), launch::delimiter(), path));
            let made = tempfile_dir(&host.dir().join("compute"))?;
            env.insert("BOTKINS_PROGRESS_DIR".into(), made.to_string_lossy().into_owned());
            running.progress_dir = Some(made);
            progress = progress_script(host);
        }
        let mut launch_args = options.args.clone();
        let is_node = {
            let name = runner::basename(&options.file).to_ascii_lowercase();
            name == "node" || name == "node.exe"
        };
        if running.lease.workers != 0 && (options.file != "node" || running.progress_dir.is_none()) && is_node {
            launch_args = runner::node_args(&options.args, &mut env, progress.as_deref().unwrap_or_default());
        }
        let mut guard = Command::new(&host.helper.exe);
        guard.args(&host.helper.prefix).arg("guard").env_clear().kill_on_drop(false);
        if let Some(cwd) = &options.cwd {
            guard.current_dir(cwd);
        }
        if options.inherit {
            guard.stdin(std::process::Stdio::inherit()).stdout(std::process::Stdio::inherit()).stderr(std::process::Stdio::inherit());
        } else {
            guard
                .stdin(if options.input.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() })
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
        }
        let Started { mut child, reader, mut writer } = platform::start_guard(guard, options.inherit).await?;
        running.guard_pid = child.id().map_or(0, i64::from);
        let mut lines = BufReader::new(reader).lines();
        let mut readers = Vec::new();
        if let Some(input) = options.input.take()
            && let Some(mut stdin) = child.stdin.take()
        {
            readers.push(tokio::spawn(async move {
                let _ = stdin.write_all(&input).await;
            }));
        }
        let on_data = Arc::new(Mutex::new(options.on_data.take()));
        for (stream, error) in [(child.stdout.take().map(Stream::Out), false), (child.stderr.take().map(Stream::Err), true)] {
            let Some(mut stream) = stream else { continue };
            let (shared, on_data) = (shared.clone(), on_data.clone());
            readers.push(tokio::spawn(async move {
                let mut buffer = vec![0u8; 65536];
                loop {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(count) => {
                            shared.progress.fetch_add(count as u64, Ordering::Relaxed);
                            shared.last_activity.store(now_ms(), Ordering::Relaxed);
                            if let Some(on_data) = on_data.lock().as_mut() {
                                on_data(&buffer[..count], error);
                            }
                        }
                    }
                }
            }));
        }
        let mut send_queue: Vec<Value> = Vec::new();
        let start = json!({
            "start": true, "id": running.lease.id, "file": options.file, "args": launch_args,
            "env": env, "background": running.lease.background,
        });
        send_queue.push(start);
        let timeout = options.timeout;
        let mut deadline = timeout.map(|wait| tokio::time::Instant::now() + wait);
        let mut tick = tokio::time::interval(Duration::from_millis(if cfg!(windows) { 3000 } else { 1000 }));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut ticking = false;
        let mut sampling: Option<BoxFuture<std::io::Result<Vec<Proc>>>> = None;
        let mut messages = true;
        let mut watching = cancel.is_some();
        let mut stopped_sent = false;
        let abort = cancel.clone().unwrap_or_default();
        // The first thing the guard is told is to start.
        for message in send_queue.drain(..) {
            send(&mut writer, &message).await;
        }
        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) || running.lease.cancelled() {
            stop(&mut running, &mut writer, &mut stopped_sent).await;
        }
        let exit = loop {
            tokio::select! {
                status = child.wait() => break status,
                line = lines.next_line(), if messages => match line {
                    Ok(Some(text)) => {
                        let Ok(Value::Object(message)) = serde_json::from_str::<Value>(&text) else { continue };
                        if let Some(pid) = message.whole("pid") {
                            running.scope = message.truthy("scope");
                            running.pid = Some(pid);
                            running.root = message.get("root").and_then(Identity::from_value);
                            running.lease.update(vec![
                                ("root", running.root.as_ref().map(Identity::to_value)),
                                ("pid", Some(json!(pid))),
                                ("group", cfg!(unix).then(|| json!(running.guard_pid))),
                                ("scope", Some(json!(running.scope))),
                                ("state", Some(json!(if running.lease.background { "detached" } else { "running" }))),
                            ]);
                            sampling.get_or_insert_with(|| Box::pin(system::processes(None)));
                            ticking = true;
                            tick.reset();
                        } else if message.truthy("exited") || message.truthy("failed") {
                            result = Outcome { code: message.whole("code").map(|code| code as i32), signal: message.text("signal").map(str::to_owned), failed: message.truthy("failed") };
                            send(&mut writer, &json!({"stop": true})).await;
                        }
                    }
                    _ => messages = false,
                },
                _ = tick.tick(), if ticking => {
                    if running.lease.cancelled() {
                        stop(&mut running, &mut writer, &mut stopped_sent).await;
                    }
                    if sampling.is_none() {
                        sampling = Some(Box::pin(system::processes(None)));
                    }
                },
                rows = async { match sampling.as_mut() { Some(look) => look.as_mut().await, None => std::future::pending().await } } => {
                    sampling = None;
                    match rows {
                        Ok(rows) => running.apply_sample(&rows),
                        Err(error) => {
                            running.not_seen(format!("the processes could not be listed: {error}"));
                            uncertain = true;
                        }
                    }
                },
                () = abort.cancelled(), if watching => {
                    watching = false;
                    stop(&mut running, &mut writer, &mut stopped_sent).await;
                },
                () = async { match deadline { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                    deadline = None;
                    if let Some(on_timeout) = options.on_timeout.take() {
                        on_timeout();
                    }
                    stop(&mut running, &mut writer, &mut stopped_sent).await;
                },
            }
        };
        if let Err(error) = exit {
            return Err(Error::system(error.to_string()));
        }
        // What the readers have read is in: the group is gone, so the streams end.
        for reader in readers {
            let _ = tokio::time::timeout(Duration::from_millis(1000), reader).await;
        }
        if let Some(look) = sampling.take()
            && let Ok(rows) = look.await
        {
            running.apply_sample(&rows);
        }
        if running.cancelled {
            result.signal = Some("SIGKILL".into());
        }
        if !running.cancelled && result.code.is_none() && result.signal.is_none() && !result.failed {
            uncertain = true;
        }
        // A closed pipe or a dead shell isn't evidence that its tree is gone.
        running.lease.update(vec![("state", Some(json!("draining")))]);
        let mut attempt = 0;
        loop {
            let rows = system::processes(None).await.ok();
            let usage = if running.scope { system::scope_usage(&running.lease.id, true) } else { None };
            if let Some(usage) = usage.as_ref().filter(|usage| usage.cpu_ms >= 0.0) {
                running.cpu_ms = usage.cpu_ms;
            }
            let Some(rows) = rows else {
                uncertain = true;
                break;
            };
            let mut left: Vec<Identity> =
                rows.iter().filter(|row| running.prior.iter().any(|old| same_process(Some(&Identity::of(row)), Some(&Identity::of(old)))) || row.group == Some(running.guard_pid)).map(Identity::of).collect();
            let scoped = usage.as_ref().is_some_and(|usage| usage.populated) && left.is_empty();
            if scoped {
                // A group that still has processes of the command's own, with no name to put to them.
                left.push(Identity { pid: 0, birth: String::new() });
            }
            survivors = left;
            if survivors.is_empty() {
                break;
            }
            if attempt == 3 {
                uncertain = true;
                break;
            }
            attempt += 1;
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        // With no control group to ask, a stopped command's cleanup is not taken as certain on Windows.
        if cfg!(windows) && running.cancelled && !running.scope {
            uncertain = true;
        }
        markers(running.progress_dir.as_deref(), &mut running.files);
        running.lease.update(vec![
            ("files", Some(running.files.to_value())),
            ("cpuMs", Some(bk_base::json::number(running.cpu_ms.max(running.files.cpu_ms)))),
            ("progress", Some(json!(shared.progress.load(Ordering::Relaxed)))),
            ("descendants", Some(json!(if uncertain { running.prior.len() } else { 0 }))),
            ("memory", Some(json!(0))),
        ]);
        send(&mut writer, &json!({"stop": true})).await;
        Ok(())
    }
    .await;
    if let Some(dir) = running.progress_dir.take() {
        let _ = std::fs::remove_dir_all(dir);
    }
    let survivors: Vec<&Identity> = survivors.iter().filter(|each| each.pid != 0).collect();
    if !survivors.is_empty() {
        running.lease.update(vec![
            ("orphan", Some(json!(true))),
            ("state", Some(json!("draining"))),
            ("reason", Some(json!("Cleanup uncertain, waiting for surviving processes"))),
            ("descendantsSeen", Some(Value::Array(survivors.iter().take(128).map(|each| each.to_value()).collect()))),
        ]);
    } else {
        running.lease.finish(uncertain);
    }
    outcome.map(|()| result)
}

/// One of the command's two output streams.
enum Stream {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

impl Stream {
    async fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Out(out) => out.read(buffer).await,
            Self::Err(err) => err.read(buffer).await,
        }
    }
}

async fn send(writer: &mut Writer, message: &Value) {
    let mut line = bk_base::js::stringify(message);
    line.push('\n');
    let _ = tokio::time::timeout(Duration::from_secs(2), writer.write_all(line.as_bytes())).await;
}

/// Asks the guard to end the command, once.
async fn stop(running: &mut Running, writer: &mut Writer, sent: &mut bool) {
    if running.cancelled {
        return;
    }
    running.cancelled = true;
    if !*sent {
        *sent = true;
        send(writer, &json!({"stop": true})).await;
    }
    running.lease.update(vec![("state", Some(json!("draining"))), ("reason", Some(json!("Stopping command")))]);
}

/// A folder of its own under `parent` for the markers of one command: private to this user.
fn tempfile_dir(parent: &std::path::Path) -> Result<PathBuf> {
    use bk_base::os::DirBuilderExt;
    let path = parent.join(format!("progress-{}", bk_base::uuid().replace('-', "")[..12].to_owned()));
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    Ok(path)
}

/// A command run to its end, with what it printed (the tails of the two streams).
#[derive(Clone, Debug, Default)]
pub struct Ran {
    pub outcome: Outcome,
    pub stdout: String,
    pub stderr: String,
}

/// Runs a command to its end and keeps the last 2,000,000 characters of its output and the last 200,000 of its errors.
pub async fn supervised_run(host: &Arc<Compute>, file: &str, args: &[String], mut options: Supervise) -> Result<Ran> {
    let (out, err) = (Arc::new(Mutex::new(Vec::<u8>::new())), Arc::new(Mutex::new(Vec::<u8>::new())));
    let keep = (out.clone(), err.clone());
    options.file = file.to_owned();
    options.args = args.to_vec();
    options.on_data = Some(Box::new(move |chunk, error| {
        let (buffer, limit) = if error { (&keep.1, 1_200_000) } else { (&keep.0, 6_000_000) };
        let mut buffer = buffer.lock();
        buffer.extend_from_slice(chunk);
        if buffer.len() > limit {
            let cut = buffer.len() - limit;
            buffer.drain(..cut);
        }
    }));
    let outcome = supervise(host, options).await?;
    let text = |buffer: &Mutex<Vec<u8>>, count| bk_base::js::tail(&String::from_utf8_lossy(&buffer.lock()), count).to_owned();
    Ok(Ran { outcome, stdout: text(&out, 2_000_000), stderr: text(&err, 200_000) })
}

/// The program that checks the syntax of captured text under a lease of its own.
pub(crate) fn syntax_check(host: std::sync::Weak<Compute>) -> Run {
    Arc::new(move |cancel: CancellationToken, check: Check| {
        let host = host.upgrade();
        Box::pin(async move {
            let unfinished = || Error::new("Syntax check could not finish.");
            let host = host.ok_or_else(unfinished)?;
            // On Windows the app's own program checks it, as with the JavaScript host: a computer there may have no Node.
            let app = std::env::var_os("BOTKINS_APP_NODE").map(PathBuf::from).filter(|_| cfg!(windows));
            let (node, env) = match app {
                Some(app) => (app, Env::from([("ELECTRON_RUN_AS_NODE".to_owned(), "1".to_owned())])),
                None => (node_program(&std::env::var("PATH").unwrap_or_default(), host.dir()).ok_or_else(unfinished)?, Env::new()),
            };
            let outcome = supervise(
                &host,
                Supervise {
                    file: node.to_string_lossy().into_owned(),
                    args: vec!["--check".into(), format!("--input-type={}", check.mode), "-".into()],
                    cwd: Some(std::path::absolute(&check.cwd).unwrap_or(check.cwd.clone())),
                    env: Some(env),
                    input: Some(check.source),
                    cancel: Some(cancel.clone()),
                    request: Request { tool: Some("syntax".into()), ..Request::default() },
                    ..Supervise::default()
                },
            )
            .await?;
            if cancel.is_cancelled() {
                return Err(aborted());
            }
            outcome.code.ok_or_else(unfinished)
        }) as BoxFuture<Result<i32>>
    })
}
