//! Running the computer's own command-line tools (password managers, the GitHub CLI) safely
//! (`mobile/link-host/tools.mjs`): never through a shell, with a time limit, an output cap and a small
//! environment. A tool's output is data. When it fails, only a short reason leaves this file.

use std::{
    collections::VecDeque,
    ffi::OsString,
    fmt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::{Error, Value, js};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::{mpsc::UnboundedSender, oneshot},
};

pub const TOOL_TIMEOUT: Duration = Duration::from_secs(30);
pub const TOOL_OUTPUT: usize = 4 * 1024 * 1024;

/// The platform of this program as Node names it: "darwin", "linux" or "win32".
pub fn this_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "win32"
    } else {
        "linux"
    }
}

/// Why a tool did not answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolKind {
    /// The tool isn't there.
    Missing,
    /// It took too long.
    Timeout,
    /// It sent back too much.
    Output,
    /// It exited with an error.
    Exit,
    /// Too many tools are already running.
    Busy,
}

impl ToolKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Timeout => "timeout",
            Self::Output => "output",
            Self::Exit => "exit",
            Self::Busy => "busy",
        }
    }
}

/// A failure with a message that is safe to show: it never holds anything a tool printed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    message: String,
    kind: Option<ToolKind>,
    detail: String,
    code: Option<String>,
    plain: bool,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), kind: None, detail: String::new(), code: None, plain: false }
    }

    /// What JavaScript throws as a plain `Error` (a code in a one-time secret that is wrong, say):
    /// its words are for the log, and whoever shows a reason says "Something went wrong." instead.
    pub fn plain(message: impl Into<String>) -> Self {
        Self { message: message.into(), kind: None, detail: String::new(), code: None, plain: true }
    }

    /// A failure a person's setup flow tells apart by `code`.
    pub fn coded(code: &str, message: impl Into<String>) -> Self {
        Self { message: message.into(), kind: None, detail: String::new(), code: Some(code.to_owned()), plain: false }
    }

    /// A tool's failure. `label` names it ("1Password took too long to answer."). `detail` is the
    /// tool's own error text, kept only when asked for, for sorting failures.
    pub fn tool(label: &str, kind: ToolKind, detail: String) -> Self {
        let message = match kind {
            ToolKind::Busy => "Your computer is busy. Try again.".to_owned(),
            ToolKind::Missing => format!("{label} isn't installed."),
            ToolKind::Timeout => format!("{label} took too long to answer."),
            ToolKind::Output => format!("{label} sent back too much."),
            ToolKind::Exit => format!("{label} reported an error."),
        };
        Self { message, kind: Some(kind), detail, code: None, plain: false }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
    pub fn kind(&self) -> Option<ToolKind> {
        self.kind
    }
    /// The tool's own error text (never shown).
    pub fn detail(&self) -> &str {
        &self.detail
    }
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
    /// Whether this is a plain error rather than a sentence that is safe to show.
    pub fn is_plain(&self) -> bool {
        self.plain
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Failure {}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        if failure.plain {
            return Error::system(failure.message);
        }
        match failure.code {
            Some(code) => Error::coded(code, failure.message),
            None => Error::new(failure.message),
        }
    }
}

/// An [`Error`] that is a sentence is a failure; a system error is a plain one.
impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        match (error.code().map(str::to_owned), error.is_system()) {
            (Some(code), false) => Failure::coded(&code, error.message()),
            (None, false) => Failure::new(error.message()),
            _ => Failure::plain(error.message()),
        }
    }
}

/// The folders a command-line tool may live in, in the order they are tried. A caller (a test)
/// may pass its own.
pub fn search_dirs(over: Option<Vec<PathBuf>>) -> Vec<PathBuf> {
    if let Some(dirs) = over {
        return dirs;
    }
    let home = home_dir();
    let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let known: Vec<PathBuf> = if cfg!(windows) {
        let program_files = var("ProgramFiles").unwrap_or_else(|| "C:\\Program Files".into());
        let local = var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"));
        vec![
            program_files.join("1Password CLI"),
            program_files.join("GitHub CLI"),
            local.join("Microsoft").join("WinGet").join("Links"),
            var("ProgramData").unwrap_or_else(|| "C:\\ProgramData".into()).join("chocolatey").join("bin"),
            home.join("scoop").join("shims"),
            var("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming")).join("npm"),
        ]
    } else {
        vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into(), home.join(".local").join("bin"), "/usr/bin".into(), "/bin".into()]
    };
    let mut out: Vec<PathBuf> = Vec::new();
    let path = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path).filter(|dir| !dir.as_os_str().is_empty()).chain(known) {
        if !out.contains(&dir) {
            out.push(dir);
        }
    }
    out
}

fn home_dir() -> PathBuf {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(name).map(PathBuf::from).unwrap_or_default()
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // `access(X_OK)` for this user, as far as the mode says.
        meta.permissions().mode() & 0o111 != 0 && access_x(path)
    }
    #[cfg(not(unix))]
    true
}

#[cfg(unix)]
fn access_x(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    // SAFETY: `c_path` is a valid NUL-terminated string that lives through the call.
    unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
}

/// The full path of a command-line tool, or nothing. On Windows only real programs (.exe, .com) count.
pub fn find_tool(name: &str, dirs: &[PathBuf], platform: &str) -> Option<PathBuf> {
    let names = if platform == "win32" { vec![format!("{name}.exe"), format!("{name}.com")] } else { vec![name.to_owned()] };
    for dir in dirs {
        for file in &names {
            let path = dir.join(file);
            if is_executable(&path) {
                return Some(path);
            }
        }
    }
    None
}

/// A Windows script shim (.cmd or .bat) for a tool. It is only used to say so: running one needs
/// cmd.exe, and quoting arguments for cmd.exe can't be made safe, so such a tool isn't run.
pub fn find_shim(name: &str, dirs: &[PathBuf], platform: &str) -> Option<PathBuf> {
    if platform != "win32" {
        return None;
    }
    dirs.iter().flat_map(|dir| [".cmd", ".bat"].map(|ext| dir.join(format!("{name}{ext}")))).find(|path| path.exists())
}

/// What a tool is started with: PATH, HOME, and only the variables its caller names. Nothing else
/// from this app's environment (which may hold tokens) is passed on.
pub fn tool_env(dirs: &[PathBuf], extra: &[(String, String)]) -> Vec<(String, String)> {
    let system: Vec<PathBuf> = if cfg!(windows) {
        vec![PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32")]
    } else {
        vec!["/usr/bin".into(), "/bin".into()]
    };
    let mut path_dirs: Vec<PathBuf> = Vec::new();
    for dir in dirs.iter().chain(&system) {
        if !path_dirs.contains(dir) {
            path_dirs.push(dir.clone());
        }
    }
    let path = std::env::join_paths(&path_dirs).map(|joined| joined.to_string_lossy().into_owned()).unwrap_or_default();
    let mut env: Vec<(String, String)> =
        vec![("PATH".into(), path), ("HOME".into(), std::env::var("HOME").unwrap_or_else(|_| home_dir().to_string_lossy().into_owned()))];
    if cfg!(windows) {
        for name in ["SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] {
            if let Ok(value) = std::env::var(name)
                && !value.is_empty()
            {
                env.push((name.into(), value));
            }
        }
    }
    for (name, value) in extra {
        match env.iter_mut().find(|(have, _)| have == name) {
            Some(slot) => slot.1 = value.clone(),
            None => env.push((name.clone(), value.clone())),
        }
    }
    env
}

/// The variables of this app's environment whose names start with one of the prefixes: a tool's
/// own settings and session.
pub fn inherit(prefixes: &[&str]) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = std::env::vars().filter(|(name, _)| prefixes.iter().any(|prefix| name.starts_with(prefix))).collect();
    found.sort();
    found
}

/// Lets a few things run at once and a few more wait; anything beyond that is turned away.
pub struct Gate {
    limit: usize,
    room: usize,
    state: Arc<Mutex<GateState>>,
}

#[derive(Default)]
struct GateState {
    active: usize,
    waiting: VecDeque<oneshot::Sender<()>>,
}

/// A place in a [`Gate`]; handing it back lets the next waiting task in, keeping its place.
struct Slot(Arc<Mutex<GateState>>);

impl Drop for Slot {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        while let Some(next) = state.waiting.pop_front() {
            if next.send(()).is_ok() {
                return;
            }
        }
        state.active -= 1;
    }
}

/// A task in the queue. Dropped before it runs, it gives its place on.
struct Waiting {
    receiver: oneshot::Receiver<()>,
    state: Arc<Mutex<GateState>>,
    taken: bool,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        // A place that was handed over but never taken is not lost.
        if !self.taken && self.receiver.try_recv().is_ok() {
            drop(Slot(self.state.clone()));
        }
    }
}

impl Gate {
    pub fn new(running: usize, queued: usize) -> Self {
        Self { limit: running, room: queued, state: Arc::default() }
    }

    /// Runs `task` when there is a place for it. `label` names it in the error when there is no room.
    pub async fn run<T>(&self, label: &str, task: impl Future<Output = T>) -> Result<T, Failure> {
        let waiting = {
            let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.active >= self.limit {
                if state.waiting.len() >= self.room {
                    return Err(Failure::tool(label, ToolKind::Busy, String::new()));
                }
                let (sender, receiver) = oneshot::channel();
                state.waiting.push_back(sender);
                Some(Waiting { receiver, state: self.state.clone(), taken: false })
            } else {
                state.active += 1;
                None
            }
        };
        if let Some(mut waiting) = waiting {
            // The place is handed over directly, so a waiting task keeps its place in line.
            let _ = (&mut waiting.receiver).await;
            waiting.taken = true;
            let _slot = Slot(self.state.clone());
            return Ok(task.await);
        }
        let _slot = Slot(self.state.clone());
        Ok(task.await)
    }
}

/// Every command-line tool this code starts goes through this: 4 at a time, 32 waiting, then "busy".
pub fn tool_gate() -> &'static Gate {
    static GATE: std::sync::OnceLock<Gate> = std::sync::OnceLock::new();
    GATE.get_or_init(|| Gate::new(4, 32))
}

/// How a tool is started.
#[derive(Clone)]
pub struct ToolOptions {
    /// The whole environment of the tool.
    pub env: Vec<(String, String)>,
    pub cwd: Option<PathBuf>,
    pub timeout: Duration,
    /// The most each of its output streams may hold.
    pub cap: usize,
    /// Whether a failure keeps the first 2,000 units of the tool's error text as its detail.
    pub keep_error: bool,
}

impl Default for ToolOptions {
    fn default() -> Self {
        Self { env: Vec::new(), cwd: None, timeout: TOOL_TIMEOUT, cap: TOOL_OUTPUT, keep_error: false }
    }
}

/// The values of an environment are secrets at times (a session, a master password): only names are shown.
impl fmt::Debug for ToolOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ToolOptions")
            .field("env", &self.env.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>())
            .field("timeout", &self.timeout)
            .field("cap", &self.cap)
            .finish_non_exhaustive()
    }
}

/// Runs a tool and gives what it printed. `label` names it in an error ("1Password took too long
/// to answer."). The tool is looked at through [`tool_gate`].
pub async fn run_tool(label: &str, file: Option<&Path>, args: &[String], options: &ToolOptions) -> Result<String, Failure> {
    run_tool_bytes(label, file, args, options).await.map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// [`run_tool`] for a tool that prints bytes.
pub async fn run_tool_bytes(label: &str, file: Option<&Path>, args: &[String], options: &ToolOptions) -> Result<Vec<u8>, Failure> {
    let Some(file) = file else { return Err(Failure::tool(label, ToolKind::Missing, String::new())) };
    tool_gate().run(label, start(label, file, args, options)).await?
}

/// Reads a stream to its end, or until it holds more than `cap`, which it says on `over`.
async fn read_capped(mut stream: impl AsyncRead + Unpin, cap: usize, over: UnboundedSender<()>) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                bytes.extend_from_slice(&chunk[..count]);
                if bytes.len() > cap {
                    let _ = over.send(());
                    break;
                }
            }
        }
    }
    bytes
}

async fn start(label: &str, file: &Path, args: &[String], options: &ToolOptions) -> Result<Vec<u8>, Failure> {
    let mut command = Command::new(file);
    command.args(args).env_clear().envs(options.env.iter().map(|(name, value)| (OsString::from(name), OsString::from(value))));
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    // A tool that waits for typed input gets none.
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let kind = if error.kind() == std::io::ErrorKind::NotFound { ToolKind::Missing } else { ToolKind::Exit };
            return Err(Failure::tool(label, kind, String::new()));
        }
    };
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(Failure::tool(label, ToolKind::Missing, String::new()));
    };
    let (over_sender, mut over) = tokio::sync::mpsc::unbounded_channel::<()>();
    let out_task = tokio::spawn(read_capped(stdout, options.cap, over_sender.clone()));
    let err_task = tokio::spawn(read_capped(stderr, options.cap, over_sender));
    let (out_stop, err_stop) = (out_task.abort_handle(), err_task.abort_handle());
    // The tool is done when it has exited and its streams have ended, as with Node's own `close`.
    let finished = async {
        let status = child.wait().await;
        (status, out_task.await.unwrap_or_default(), err_task.await.unwrap_or_default())
    };
    let ended = tokio::select! {
        done = finished => Ok(done),
        () = tokio::time::sleep(options.timeout) => Err(ToolKind::Timeout),
        Some(()) = over.recv() => Err(ToolKind::Output),
    };
    let (kind, out, err) = match ended {
        Err(kind) => {
            let _ = child.kill().await;
            out_stop.abort();
            err_stop.abort();
            (Some(kind), Vec::new(), Vec::new())
        }
        Ok((status, out, err)) => {
            if out.len() > options.cap || err.len() > options.cap {
                (Some(ToolKind::Output), Vec::new(), Vec::new())
            } else if status.is_ok_and(|status| status.success()) {
                (None, out, err)
            } else {
                (Some(ToolKind::Exit), out, err)
            }
        }
    };
    match kind {
        None => Ok(out),
        Some(kind) => {
            let detail = if options.keep_error { js::head(&String::from_utf8_lossy(&err), 2000).to_owned() } else { String::new() };
            Err(Failure::tool(label, kind, detail))
        }
    }
}

/// JSON from a tool, or a failure that says so.
pub fn parse_json(label: &str, text: &str) -> Result<Value, Failure> {
    serde_json::from_str(text).map_err(|_| Failure::new(format!("{label} sent back something unexpected.")))
}
