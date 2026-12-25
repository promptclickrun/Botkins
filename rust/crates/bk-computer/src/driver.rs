//! The accessibility driver program (MIT-licensed cua-driver): where Botkins finds its bundled copy, and a client that speaks to it over
//! stdio (MCP, JSON-RPC 2.0) from a child process of its own.
//!
//! Follows cua-driver-bundle.mjs and `CuaDriverClient` in computer-use.mjs. The driver starts at the first call and stops when the client is
//! stopped; it is never started at app start-up, and no other copy on the computer is ever in the call path.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::{Signal, act::ACTIONS, tree::Reply, tree::parse_mcp_result};

pub const CUA_DRIVER_LICENSE: &str = "MIT";
pub const CUA_DRIVER_REPO: &str = "trycua/cua";
pub const CUA_DRIVER_TAG_PREFIX: &str = "cua-driver-rs-v";
/// The oldest release whose tool schemas Botkins' computer-use calls are written against. A floor, not a pin.
pub const CUA_DRIVER_MIN_VERSION: &str = "0.63.2";
/// How Botkins runs the bundled driver: it owns the runtime itself and never hands calls to another copy.
pub const CUA_DRIVER_MCP_ARGS: [&str; 2] = ["mcp", "--direct"];
/// The driver's environment. `CUA_DRIVER_EMBEDDED=1` keeps it inside Botkins' permission chain and stops it from launching or prompting for
/// a standalone app; Botkins ships the driver, so its own update notice and telemetry are off.
pub const CUA_DRIVER_EMBEDDED_ENV: [(&str, &str); 3] =
    [("CUA_DRIVER_EMBEDDED", "1"), ("CUA_DRIVER_RS_UPDATE_CHECK", "false"), ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")];

/// How an input is to be delivered. Where a tool has one way only (a Mac's `set_value`, which goes through accessibility and needs
/// no window in front), the driver refuses the call for this word.
const DELIVERY: &str = "delivery_mode";

const PROTOCOL_VERSION: &str = "2024-11-05";
/// How long a call to the driver may take.
pub const CALL_TIMEOUT_MS: u64 = 30_000;

/// Where the driver is found for one system: the name of its release file and where its program sits inside it.
struct Target {
    key: &'static str,
    suffix: &'static str,
    format: &'static str,
    binary: &'static str,
    bundle: Option<&'static str>,
}

const TARGETS: [Target; 6] = [
    Target {
        key: "darwin-arm64",
        suffix: "darwin-universal",
        format: "tar.gz",
        binary: "CuaDriver.app/Contents/MacOS/cua-driver",
        bundle: Some("CuaDriver.app"),
    },
    Target {
        key: "darwin-x64",
        suffix: "darwin-universal",
        format: "tar.gz",
        binary: "CuaDriver.app/Contents/MacOS/cua-driver",
        bundle: Some("CuaDriver.app"),
    },
    Target { key: "linux-x64", suffix: "linux-x86_64", format: "tar.gz", binary: "cua-driver", bundle: None },
    Target { key: "linux-arm64", suffix: "linux-arm64", format: "tar.gz", binary: "cua-driver", bundle: None },
    Target { key: "win32-x64", suffix: "windows-x86_64", format: "zip", binary: "cua-driver.exe", bundle: None },
    Target { key: "win32-arm64", suffix: "windows-arm64", format: "zip", binary: "cua-driver.exe", bundle: None },
];

/// "0.73.0" from "0.73.0", "v0.73.0" or "cua-driver-rs-v0.73.0"; nothing for anything else (nightlies too).
pub fn parse_cua_driver_version(value: &Value) -> Option<String> {
    let text = if value.is_null() { String::new() } else { js::string(value) };
    let text = js::trim(&text);
    let tag =
        if text.starts_with(CUA_DRIVER_TAG_PREFIX) { text.to_owned() } else { format!("{CUA_DRIVER_TAG_PREFIX}{}", text.strip_prefix('v').unwrap_or(text)) };
    let rest = tag.strip_prefix(CUA_DRIVER_TAG_PREFIX)?;
    let parts: Vec<&str> = rest.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit())) {
        return None;
    }
    Some(parts.iter().map(|part| js::number(js::parse_number(part))).collect::<Vec<_>>().join("."))
}

/// Orders two versions: negative when `a` is older.
pub fn compare_cua_driver_versions(a: &str, b: &str) -> f64 {
    let (pa, pb): (Vec<f64>, Vec<f64>) = (a.split('.').map(js::parse_number).collect(), b.split('.').map(js::parse_number).collect());
    for i in 0..3 {
        let (x, y) = (pa.get(i).copied().unwrap_or(f64::NAN), pb.get(i).copied().unwrap_or(f64::NAN));
        if x != y {
            return x - y;
        }
    }
    0.0
}

pub fn cua_driver_tag(version: &str) -> String {
    format!("{CUA_DRIVER_TAG_PREFIX}{version}")
}

/// The system and processor as the release files name them: "darwin-arm64", "win32-x64".
pub fn normalize_target(platform: &str, arch: &str) -> String {
    let os = match platform {
        "macos" | "mac" => "darwin",
        "win" | "windows" => "win32",
        other => other,
    };
    let cpu = match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{os}-{cpu}")
}

/// The target's layout. With a version, also the release file's name and where to download it.
pub fn asset_for(platform: &str, arch: &str, version: Option<&str>) -> Result<Value> {
    let key = normalize_target(platform, arch);
    let target = TARGETS.iter().find(|target| target.key == key).ok_or_else(|| Error::new(format!("Unsupported cua-driver target: {key}")))?;
    let mut out = Map::new();
    out.insert("key".into(), key.into());
    out.insert("suffix".into(), target.suffix.into());
    out.insert("format".into(), target.format.into());
    out.insert("binaryRelPath".into(), target.binary.into());
    if let Some(bundle) = target.bundle {
        out.insert("appBundleRelPath".into(), bundle.into());
    }
    if let Some(version) = version.filter(|version| !version.is_empty()) {
        let file = format!("cua-driver-rs-{version}-{}.{}", target.suffix, target.format);
        out.insert("version".into(), version.into());
        out.insert("file".into(), file.clone().into());
        out.insert("url".into(), format!("https://github.com/{CUA_DRIVER_REPO}/releases/download/{}/{file}", cua_driver_tag(version)).into());
    }
    Ok(Value::Object(out))
}

/// The version recorded in a staged folder's manifest.json.
pub fn read_staged_cua_driver_version(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
    let manifest: Value = serde_json::from_str(&text).ok()?;
    parse_cua_driver_version(manifest.at("version"))
}

/// The driver program of this copy of Botkins.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bundled {
    pub path: PathBuf,
    /// "env", "electron-resources", "vendor" or "build".
    pub source: &'static str,
    pub version: Option<String>,
}

/// Where the program is looked for.
#[derive(Clone, Debug, Default)]
pub struct Places {
    pub platform: String,
    pub arch: String,
    /// `BOTKINS_CUA_DRIVER_BIN`, when set and not empty.
    pub override_path: Option<String>,
    /// The folder of an installed app's resources.
    pub resources: Option<PathBuf>,
    /// The folder of the host's own package.
    pub package_root: Option<PathBuf>,
}

impl Places {
    /// This computer, with what the environment says.
    pub fn here(resources: Option<PathBuf>, package_root: Option<PathBuf>) -> Self {
        Self {
            platform: bk_core::platform().to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            override_path: std::env::var("BOTKINS_CUA_DRIVER_BIN").ok().filter(|path| !path.is_empty()),
            resources,
            package_root,
        }
    }
}

/// Finds the bundled driver across installed apps, terminal installs, development checkouts and an explicit override.
pub fn resolve_bundled_cua_driver(places: &Places) -> Option<Bundled> {
    if let Some(path) = &places.override_path {
        return Some(Bundled { path: PathBuf::from(path), source: "env", version: None });
    }
    let key = normalize_target(&places.platform, &places.arch);
    let target = TARGETS.iter().find(|target| target.key == key)?;
    let mut dirs: Vec<(PathBuf, &'static str)> = Vec::new();
    if let Some(resources) = &places.resources {
        dirs.push((resources.join("cua-driver"), "electron-resources"));
    }
    if let Some(root) = &places.package_root {
        dirs.push((root.join("vendor").join("cua-driver"), "vendor"));
        dirs.push((root.join("build").join("cua-driver").join(&key), "build"));
    }
    dirs.into_iter().find_map(|(dir, source)| {
        let path = dir.join(target.binary);
        path.exists().then(|| Bundled { version: read_staged_cua_driver_version(&dir), path, source })
    })
}

// ── the client ──────────────────────────────────────────────────────────────────────────────────────

/// What computer use calls the driver through. Tests and other shells give their own.
pub trait Driver: Send + Sync {
    /// One tool of the driver. Ends with the signal's own sentence when it stops first; an action that was under way is cut off.
    fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>>;
    /// Whether the driver said that this tool has one way of delivery. Asking for another way would be the same call again.
    fn one_way(&self, _name: &str) -> bool {
        false
    }
    /// Ends the driver process now. The next call starts a new one.
    fn stop(&self) {}
    /// Waits until every process that was stopped is gone. One that runs is not waited for: nobody asked it to end.
    fn drain(&self) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// Stops it for good.
    fn close(&self) {
        self.stop();
    }
}

type Waiter = oneshot::Sender<std::result::Result<Value, Error>>;

/// A line for the driver. A request names its id: when nobody waits for it any more by the time its turn comes, it is not written.
struct Outgoing {
    id: Option<u64>,
    line: String,
}

struct Session {
    /// Lines for the writer task, which alone holds the pipe: a helper that stopped reading holds up that task and nothing else.
    outgoing: mpsc::UnboundedSender<Outgoing>,
    pending: Mutex<HashMap<u64, Waiter>>,
    next: AtomicU64,
    /// Ends the process: the writer lets go of the pipe at once, and the monitor kills it if it stays. Needs no lock.
    closing: CancellationToken,
    live: AtomicBool,
    /// The tools of this driver that have one way of delivery and take no word on it.
    one_way: Mutex<HashSet<String>>,
}

impl Session {
    fn fail_all(&self, reason: &str) {
        for (_, waiter) in self.pending.lock().drain() {
            let _ = waiter.send(Err(Error::new(reason)));
        }
    }

    fn send(&self, id: Option<u64>, line: &Value) -> Result<()> {
        self.outgoing.send(Outgoing { id, line: format!("{line}\n") }).map_err(|_| Error::new("cua-driver process is not running."))
    }

    /// Ends the process and everything that waits for it.
    fn end(&self, reason: &str) {
        self.live.store(false, Ordering::SeqCst);
        self.fail_all(reason);
        self.closing.cancel();
    }
}

/// A request that waits for its answer. When it is dropped (an answer, a timeout, an abort, or a caller that went away) its id leaves
/// the pending map, so a late answer finds nobody; an action that was sent ends the helper, so nothing it queued is acted on later.
struct Waiting {
    session: Arc<Session>,
    driver: std::sync::Weak<StdioDriver>,
    id: u64,
    action: bool,
    answered: bool,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.session.pending.lock().remove(&self.id);
        if self.action
            && !self.answered
            && let Some(driver) = self.driver.upgrade()
        {
            driver.stop_session(&self.session);
        }
    }
}

/// Ends a session that was started but did not finish its handshake, whatever made the start stop.
struct Starting<'a> {
    driver: &'a StdioDriver,
    session: Arc<Session>,
    done: bool,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.driver.stop_session(&self.session);
        }
    }
}

/// How the driver program is started.
#[derive(Clone)]
pub struct Launch {
    /// A program of the caller's own, in place of the bundled one.
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env: Vec<(String, String)>,
    /// The time one request has, from the moment it asks for its place until its answer.
    pub timeout: Duration,
}

impl Default for Launch {
    fn default() -> Self {
        Self { command: None, args: None, env: Vec::new(), timeout: Duration::from_millis(CALL_TIMEOUT_MS) }
    }
}

/// A persistent stdio JSON-RPC 2.0 MCP client for one cua-driver process. It starts at the first call and ends cleanly when stopped.
pub struct StdioDriver {
    me: std::sync::Weak<Self>,
    resolve: Box<dyn Fn() -> Option<Bundled> + Send + Sync>,
    launch: Launch,
    session: tokio::sync::Mutex<Option<Arc<Session>>>,
    /// The session that answers calls now, for the ones that must not wait for a start.
    current: Mutex<Option<Arc<Session>>>,
    /// What to wait for until the process of a session is gone.
    exits: Mutex<Vec<(Arc<Session>, JoinHandle<()>)>>,
    closed: AtomicBool,
}

impl StdioDriver {
    pub fn new(resolve: impl Fn() -> Option<Bundled> + Send + Sync + 'static, launch: Launch) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            resolve: Box::new(resolve),
            launch,
            session: tokio::sync::Mutex::new(None),
            current: Mutex::new(None),
            exits: Mutex::new(Vec::new()),
            closed: AtomicBool::new(false),
        })
    }

    /// Whether a driver process is running.
    pub fn is_running(&self) -> bool {
        self.current.lock().as_ref().is_some_and(|session| session.live.load(Ordering::SeqCst))
    }

    fn launch_line(&self) -> Result<(String, Vec<String>)> {
        let args = self.launch.args.clone().unwrap_or_else(|| CUA_DRIVER_MCP_ARGS.iter().map(|arg| (*arg).to_owned()).collect());
        if let Some(command) = &self.launch.command {
            return Ok((command.clone(), args));
        }
        let found = (self.resolve)()
            .ok_or_else(|| Error::new("The bundled cua-driver was not found on this computer. Reinstall Botkins or set BOTKINS_CUA_DRIVER_BIN."))?;
        Ok((found.path.to_string_lossy().into_owned(), args))
    }

    /// The running session, or a new one that has shaken hands. The deadline holds for the wait for the place, too.
    async fn started(&self, deadline: Instant) -> Result<Arc<Session>> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(Error::new("Computer use client is closed."));
        }
        let mut held = self.session.lock().await;
        if let Some(session) = held.as_ref().filter(|session| session.live.load(Ordering::SeqCst)) {
            return Ok(session.clone());
        }
        let (command, args) = self.launch_line()?;
        let mut child = Command::new(&command)
            .args(&args)
            .envs(CUA_DRIVER_EMBEDDED_ENV)
            .envs(self.launch.env.iter().map(|(key, value)| (key.as_str(), value.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| Error::new(format!("Failed to start cua-driver: {error}")))?;
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err(Error::new("Failed to start cua-driver: no pipes."));
        };
        let (outgoing, lines) = mpsc::unbounded_channel();
        let session = Arc::new(Session {
            outgoing,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            closing: CancellationToken::new(),
            live: AtomicBool::new(true),
            one_way: Mutex::default(),
        });
        // Driver diagnostics can contain a field value. They are read and thrown away, never put in a tool error.
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(_)) = lines.next_line().await {}
        });
        tokio::spawn(read_lines(session.clone(), stdout));
        tokio::spawn(write_lines(session.clone(), stdin, lines));
        let me = self.me.clone();
        let watched = session.clone();
        let monitor = tokio::spawn(async move { monitor(child, watched, me).await });
        self.exits.lock().push((session.clone(), monitor));
        *self.current.lock() = Some(session.clone());
        let mut starting = Starting { driver: self, session: session.clone(), done: false };
        self.request(
            &session,
            "initialize",
            json!({"protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "botkins", "version": "1"}}),
            None,
            deadline,
        )
        .await?;
        session.send(None, &json!({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}))?;
        starting.done = true;
        *held = Some(session.clone());
        Ok(session)
    }

    /// Ends one session, and forgets it when it is the one that answers calls now.
    fn stop_session(&self, session: &Arc<Session>) {
        {
            let mut current = self.current.lock();
            if current.as_ref().is_some_and(|held| Arc::ptr_eq(held, session)) {
                *current = None;
            }
        }
        session.end("cua-driver stopped.");
        if let Ok(mut held) = self.session.try_lock()
            && held.as_ref().is_some_and(|held| Arc::ptr_eq(held, session))
        {
            *held = None;
        }
    }

    async fn ask(&self, session: &Arc<Session>, name: &str, args: &Value, signal: Option<&Signal>, deadline: Instant) -> Result<Reply> {
        parse_mcp_result(&self.request(session, "tools/call", json!({"name": name, "arguments": args}), signal, deadline).await?)
    }

    async fn request(&self, session: &Arc<Session>, method: &str, params: Value, signal: Option<&Signal>, deadline: Instant) -> Result<Value> {
        if !session.live.load(Ordering::SeqCst) {
            return Err(Error::new("cua-driver process is not running."));
        }
        if signal.is_some_and(Signal::is_aborted) {
            return Err(Error::new("Computer use request was aborted."));
        }
        let id = session.next.fetch_add(1, Ordering::SeqCst);
        let (waiter, answer) = oneshot::channel();
        session.pending.lock().insert(id, waiter);
        let action = method == "tools/call" && params.text("name").is_some_and(|name| ACTIONS.contains(&name));
        // Dropping just the reply would leave queued native input running after Stop: an action that was sent ends the helper.
        let mut waiting = Waiting { session: session.clone(), driver: self.me.clone(), id, action, answered: false };
        session.send(Some(id), &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        let never = Signal::never();
        let signal = signal.unwrap_or(&never);
        tokio::select! {
            biased;
            answered = answer => {
                waiting.answered = true;
                answered.unwrap_or_else(|_| Err(Error::new("cua-driver stopped.")))
            }
            _ = signal.stopped() => Err(Error::new("Computer use request was aborted.")),
            _ = tokio::time::sleep_until(deadline) => {
                self.stop_session(session);
                Err(Error::new(format!("cua-driver timed out waiting for {method}.")))
            }
        }
    }
}

/// Writes the lines for the driver, one at a time. It alone waits for a pipe that is full, and it lets go the moment the session ends.
async fn write_lines(session: Arc<Session>, mut stdin: ChildStdin, mut lines: mpsc::UnboundedReceiver<Outgoing>) {
    loop {
        let next = tokio::select! {
            biased;
            _ = session.closing.cancelled() => break,
            next = lines.recv() => next,
        };
        let Some(out) = next else { break };
        if out.id.is_some_and(|id| !session.pending.lock().contains_key(&id)) {
            continue;
        }
        let write = async {
            stdin.write_all(out.line.as_bytes()).await?;
            stdin.flush().await
        };
        tokio::select! {
            biased;
            _ = session.closing.cancelled() => break,
            written = write => {
                if written.is_err() {
                    session.end("cua-driver process is not running.");
                    break;
                }
            }
        }
    }
}

/// Reads what the driver writes: answers for the calls that wait, and a refusal for anything it asks of Botkins.
async fn read_lines(session: Arc<Session>, stdout: tokio::process::ChildStdout) {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let line = js::trim(&line);
        if line.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else { continue };
        if !message.is_object() {
            continue;
        }
        // A request of the server never collides with a call of ours: it is told there is no such method.
        if let Some(method) = message.text("method") {
            let id = message.at("id");
            if !id.is_null() {
                let _ = session.send(None, &json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("Method not found: {method}")}}));
            }
            continue;
        }
        let Some(id) = message.at("id").as_u64() else { continue };
        if !message.has("result") && !message.has("error") {
            continue;
        }
        // An answer that nobody waits for any more is thrown away.
        let Some(waiter) = session.pending.lock().remove(&id) else { continue };
        let error = message.at("error");
        let _ = waiter.send(if !error.is_null() && message.has("error") {
            Err(Error::new(error.text("message").filter(|text| !text.is_empty()).unwrap_or("cua-driver RPC error")))
        } else {
            Ok(message.at("result").clone())
        });
    }
}

/// Owns the process: ends it when asked, or says it is gone when it ends by itself. It holds no lock a writer can hold.
async fn monitor(mut child: Child, session: Arc<Session>, me: std::sync::Weak<StdioDriver>) {
    tokio::select! {
        status = child.wait() => {
            let said = match status {
                Ok(status) => exit_word(&status),
                Err(_) => "unknown".to_owned(),
            };
            session.end(&format!("cua-driver exited ({said})"));
            if let Some(driver) = me.upgrade() {
                let mut current = driver.current.lock();
                if current.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session)) {
                    *current = None;
                }
            }
        }
        _ = session.closing.cancelled() => {
            // The writer has let go of its input, which asks the helper to finish; it has half a second before it is killed.
            if tokio::time::timeout(Duration::from_millis(500), child.wait()).await.is_err() {
                let _ = child.kill().await;
            }
        }
    }
}

#[cfg(unix)]
fn exit_word(status: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match (status.signal(), status.code()) {
        (Some(1), _) => "SIGHUP".into(),
        (Some(2), _) => "SIGINT".into(),
        (Some(6), _) => "SIGABRT".into(),
        (Some(9), _) => "SIGKILL".into(),
        (Some(11), _) => "SIGSEGV".into(),
        (Some(15), _) => "SIGTERM".into(),
        (Some(other), _) => other.to_string(),
        (None, Some(code)) => code.to_string(),
        _ => "unknown".into(),
    }
}

#[cfg(not(unix))]
fn exit_word(status: &std::process::ExitStatus) -> String {
    status.code().map_or_else(|| "unknown".into(), |code| code.to_string())
}

impl Driver for StdioDriver {
    fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>> {
        let (Some(me), name, signal) = (self.me.upgrade(), name.to_owned(), signal.cloned()) else {
            return Box::pin(async { Err(Error::new("Computer use client is closed.")) });
        };
        Box::pin(async move {
            if let Some(signal) = &signal {
                signal.check()?;
            }
            // One deadline for the whole request: its place in the line, the start, the write and the answer.
            let deadline = Instant::now() + me.launch.timeout;
            let never = Signal::never();
            let aborted = signal.as_ref().unwrap_or(&never);
            let session = tokio::select! {
                biased;
                started = me.started(deadline) => started?,
                _ = aborted.stopped() => return Err(Error::new("Computer use request was aborted.")),
                _ = tokio::time::sleep_until(deadline) => return Err(Error::new("cua-driver timed out waiting for tools/call.")),
            };
            let mut args = args;
            if session.one_way.lock().contains(&name) {
                args.drop_field(DELIVERY);
            }
            match me.ask(&session, &name, &args, signal.as_ref(), deadline).await {
                // It looks at the arguments before it does anything, so nothing was done yet.
                Err(error) if args.has(DELIVERY) && error.message().contains("unknown argument delivery_mode") => {
                    args.drop_field(DELIVERY);
                    session.one_way.lock().insert(name.clone());
                    me.ask(&session, &name, &args, signal.as_ref(), deadline).await
                }
                said => said,
            }
        })
    }

    fn one_way(&self, name: &str) -> bool {
        self.current.lock().as_ref().is_some_and(|session| session.one_way.lock().contains(name))
    }

    fn stop(&self) {
        let session = self.current.lock().take();
        if let Some(session) = session {
            session.end("cua-driver stopped.");
        }
        if let Ok(mut held) = self.session.try_lock() {
            *held = None;
        }
    }

    fn drain(&self) -> BoxFuture<()> {
        let stopped = {
            let mut exits = self.exits.lock();
            let (running, stopped): (Vec<_>, Vec<_>) = std::mem::take(&mut *exits).into_iter().partition(|(session, _)| session.live.load(Ordering::SeqCst));
            *exits = running;
            stopped
        };
        Box::pin(async move {
            for (_, exit) in stopped {
                let _ = exit.await;
            }
        })
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.stop();
    }
}
