//! What the simulators need from the computer, as traits: the programs of the platform tools, the
//! hub's HTTP, the native touch helper, the paired computers and the side pane. Each has a real
//! implementation here (or, for the last two, in the crates that own them) and a recorder in a test.

use std::{
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Result, Value};
use bk_state::State;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
};

/// What a program printed and how it ended (`defaultExec` of the JavaScript).
#[derive(Clone, Debug, Default)]
pub struct Output {
    /// The exit code, or 1 when the program did not exit by itself.
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
    /// The program is not there.
    pub missing: bool,
    pub timed_out: bool,
}

impl Output {
    pub fn success(stdout: impl Into<Vec<u8>>) -> Self {
        Self { stdout: stdout.into(), ..Self::default() }
    }

    pub fn failure(stderr: &str) -> Self {
        Self { code: 1, stderr: stderr.into(), ..Self::default() }
    }

    pub fn not_found() -> Self {
        Self { code: 1, missing: true, ..Self::default() }
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// How one program runs.
#[derive(Clone, Debug)]
pub struct Run {
    pub timeout: Duration,
    /// Variables set on top of what this process has.
    pub env: Vec<(String, String)>,
    /// What it may print, in bytes, before it is ended.
    pub max_buffer: usize,
}

impl Run {
    pub fn within(ms: u64) -> Self {
        Self { timeout: Duration::from_millis(ms), env: Vec::new(), max_buffer: 8 * 1024 * 1024 }
    }

    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    pub fn with_buffer(mut self, bytes: usize) -> Self {
        self.max_buffer = bytes;
        self
    }
}

/// A program that keeps running: the hub.
pub trait Process: Send + Sync {
    /// Asks it to stop, and what it started.
    fn end(&self);
    /// Whether it has stopped.
    fn exited(&self) -> bool;
    /// Whether it was asked to stop.
    fn ended(&self) -> bool;
}

/// The outside programs of the platform tools.
#[async_trait]
pub trait Programs: Send + Sync {
    /// Runs a program to its end, or to its time limit. A program that does not answer in time is
    /// ended with what it started.
    async fn run(&self, file: &str, args: &[String], options: &Run) -> Output;
    /// Starts a program that stays after this one (an emulator), with nothing connected to it.
    fn spawn_detached(&self, file: &str, args: &[String]) -> Result<()>;
    /// Gives a program `input`, and returns what it printed when it ended well within `limit`
    /// bytes (`None` otherwise, or when it did not end in time).
    async fn filter(&self, file: &str, args: &[String], input: &[u8], timeout: Duration, limit: usize) -> Option<Vec<u8>>;
    /// Starts the hub, keeping it.
    fn spawn_hub(&self, file: &str, args: &[String], env: &[(String, String)]) -> Result<Arc<dyn Process>>;
    /// A free port on this computer's loopback.
    async fn free_port(&self) -> Result<u16>;
}

/// One answer of the hub.
#[derive(Clone, Debug, Default)]
pub struct Reply {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Talks to the hub on this computer's loopback.
#[async_trait]
pub trait Http: Send + Sync {
    async fn request(&self, method: &str, url: &str, headers: &[(String, String)], body: Option<Vec<u8>>, timeout: Duration) -> Result<Reply>;
}

/// The touch and keyboard of one simulator, as the native helper gives it (`SimHID`).
#[async_trait]
pub trait SimHid: Send + Sync {
    async fn set_screen(&self, screen: i64) -> Result<()>;
    async fn touch(&self, phase: &str, x: f64, y: f64, width: f64, height: f64, finger: i64) -> Result<()>;
    async fn key(&self, phase: &str, usage: u32) -> Result<()>;
    async fn button(&self, name: &str) -> Result<()>;
    async fn button_hid(&self, page: u32, usage: u32, phase: &str) -> Result<()>;
    async fn orientation(&self, value: i64) -> Result<()>;
}

/// The loaded native helper.
#[async_trait]
pub trait SimNative: Send + Sync {
    /// `new SimHID(udid)`.
    fn open(&self, udid: &str) -> Result<Arc<dyn SimHid>>;
    /// Types one character the keyboard map has no key for, when the helper can (`axTypeKeyboardCharacter`).
    async fn type_character(&self, _udid: &str, _character: &str) -> Option<Result<()>> {
        None
    }
}

/// Why a helper file could not be used.
#[derive(Clone, Debug, Default)]
pub struct LoadError {
    /// The code the loader reported, such as `ERR_DLOPEN_FAILED`.
    pub code: Option<String>,
}

/// Loads the native helper from a file.
#[async_trait]
pub trait NativeLoader: Send + Sync {
    async fn load(&self, path: &Path) -> std::result::Result<Arc<dyn SimNative>, LoadError>;
}

/// Finds no native helper: this host cannot touch a simulator by itself.
pub struct NoNative;

#[async_trait]
impl NativeLoader for NoNative {
    async fn load(&self, _path: &Path) -> std::result::Result<Arc<dyn SimNative>, LoadError> {
        Err(LoadError::default())
    }
}

/// A paired computer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerHost {
    pub server_id: String,
    pub name: String,
}

/// The owner's other computers, as the simulators ask of them (`ws.teamworkPeers`).
#[async_trait]
pub trait Computers: Send + Sync {
    /// Whether they can be asked now.
    fn available(&self) -> bool;
    async fn hosts(&self) -> Result<Vec<PeerHost>>;
    /// One operation on one computer.
    async fn call(&self, server: &str, operation: &str, payload: Value) -> Result<Value>;
}

/// The side pane of a chat, which another feature keeps. `state` is held while these run.
pub trait Panes: Send + Sync {
    /// Puts a panel in front without opening the pane: `{ opened, note? }`.
    fn front(&self, state: &mut State, chat: &str, bot: &str, run: &str, panel: &str) -> Value;
    /// Takes a panel out of its chat's pane.
    fn drop_panel(&self, state: &mut State, chat: &str, panel: &str);
}

/// How long a program's pipes may stay open after it ended, because a daemon it started holds them.
fn grace() -> Duration {
    Duration::from_millis(250)
}

#[cfg(unix)]
fn signal_group(pid: u32, kill: bool) {
    use rustix::process::{Pid, Signal, kill_process_group};
    if let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) {
        let _ = kill_process_group(pid, if kill { Signal::KILL } else { Signal::TERM });
    }
}

/// Windows has no groups to signal: the program alone is ended, at once, as Node's `child.kill` does there.
#[cfg(windows)]
fn signal_group(pid: u32, _kill: bool) {
    bk_base::os::terminate(pid);
}

fn command(file: &str, args: &[String]) -> Command {
    let mut command = Command::new(file);
    command.args(args).kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    command
}

/// The real programs of this computer.
#[derive(Default)]
pub struct SystemPrograms;

struct Hub {
    pid: Option<u32>,
    ended: AtomicBool,
    exited: Arc<AtomicBool>,
}

impl Process for Hub {
    fn end(&self) {
        if self.ended.swap(true, Ordering::SeqCst) || self.exited.load(Ordering::SeqCst) {
            return;
        }
        if let Some(pid) = self.pid {
            signal_group(pid, false);
            let exited = self.exited.clone();
            // A hub that ignores the polite signal is ended for good a moment later.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if !exited.load(Ordering::SeqCst) {
                    signal_group(pid, true);
                }
            });
        }
    }

    fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    fn ended(&self) -> bool {
        self.ended.load(Ordering::SeqCst)
    }
}

fn collect(
    mut pipe: impl AsyncReadExt + Unpin + Send + 'static,
    into: Arc<Mutex<Vec<u8>>>,
    limit: usize,
    over: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut chunk = [0u8; 16 * 1024];
        while let Ok(read) = pipe.read(&mut chunk).await {
            if read == 0 {
                break;
            }
            let mut held = into.lock();
            held.extend_from_slice(&chunk[..read]);
            if held.len() > limit {
                over.store(true, Ordering::SeqCst);
                break;
            }
        }
    })
}

#[async_trait]
impl Programs for SystemPrograms {
    async fn run(&self, file: &str, args: &[String], options: &Run) -> Output {
        let mut command = command(file, args);
        command.envs(options.env.iter().map(|(key, value)| (key, value))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return Output {
                    code: 1,
                    stderr: error.to_string(),
                    missing: error.kind() == std::io::ErrorKind::NotFound,
                    timed_out: false,
                    stdout: Vec::new(),
                };
            }
        };
        let pid = child.id();
        let (out, err, over) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicBool::new(false)));
        let mut readers = Vec::new();
        if let Some(pipe) = child.stdout.take() {
            readers.push(collect(pipe, out.clone(), options.max_buffer, over.clone()));
        }
        if let Some(pipe) = child.stderr.take() {
            readers.push(collect(pipe, err.clone(), options.max_buffer, over.clone()));
        }
        let mut timed_out = false;
        let status = tokio::select! {
            status = child.wait() => status.ok(),
            () = tokio::time::sleep(options.timeout) => {
                timed_out = true;
                None
            }
            () = poll_over(&over) => None,
        };
        let status = match status {
            Some(status) => Some(status),
            None => {
                if let Some(pid) = pid {
                    signal_group(pid, true);
                }
                child.wait().await.ok();
                None
            }
        };
        // A daemon the program started may keep the pipes open: wait a moment for the rest, then let go.
        for reader in &mut readers {
            if tokio::time::timeout(grace(), &mut *reader).await.is_err() {
                reader.abort();
            }
        }
        let code = status.and_then(|status| status.code()).unwrap_or(1);
        let stderr = String::from_utf8_lossy(&err.lock()).into_owned();
        Output { code, stdout: std::mem::take(&mut *out.lock()), stderr, missing: false, timed_out }
    }

    fn spawn_detached(&self, file: &str, args: &[String]) -> Result<()> {
        let mut command = command(file, args);
        command.kill_on_drop(false).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        // It outlives the host, which is in a job that ends everything in it: no console, a group of its own, out of the job.
        #[cfg(windows)]
        command.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0100_0000);
        let mut child = command.spawn().map_err(|error| Error::system(error.to_string()))?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        Ok(())
    }

    async fn filter(&self, file: &str, args: &[String], input: &[u8], timeout: Duration, limit: usize) -> Option<Vec<u8>> {
        let mut command = command(file, args);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().ok()?;
        let pid = child.id();
        let mut stdin = child.stdin.take()?;
        let mut stdout = child.stdout.take()?;
        let input = input.to_vec();
        let feed = tokio::spawn(async move {
            let _ = stdin.write_all(&input).await;
        });
        let work = async {
            let mut out = Vec::new();
            let mut chunk = [0u8; 16 * 1024];
            loop {
                let read = stdout.read(&mut chunk).await.ok()?;
                if read == 0 {
                    break;
                }
                if out.len() <= limit {
                    out.extend_from_slice(&chunk[..read]);
                }
            }
            let status = child.wait().await.ok()?;
            (status.success() && !out.is_empty() && out.len() <= limit).then_some(out)
        };
        let result = tokio::time::timeout(timeout, work).await.ok().flatten();
        feed.abort();
        if result.is_none()
            && let Some(pid) = pid
        {
            signal_group(pid, true);
        }
        result
    }

    fn spawn_hub(&self, file: &str, args: &[String], env: &[(String, String)]) -> Result<Arc<dyn Process>> {
        let mut command = command(file, args);
        command.envs(env.iter().map(|(key, value)| (key, value))).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = command.spawn().map_err(|error| Error::system(error.to_string()))?;
        let exited = Arc::new(AtomicBool::new(false));
        let hub = Arc::new(Hub { pid: child.id(), ended: AtomicBool::new(false), exited: exited.clone() });
        tokio::spawn(async move {
            let _ = child.wait().await;
            exited.store(true, Ordering::SeqCst);
        });
        Ok(hub)
    }

    async fn free_port(&self) -> Result<u16> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        Ok(listener.local_addr()?.port())
    }
}

async fn poll_over(over: &AtomicBool) {
    while !over.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// A small HTTP/1.1 client for the hub on this computer's loopback, and nothing else.
#[derive(Default)]
pub struct LoopbackHttp;

fn split_url(url: &str) -> Result<(String, String)> {
    let rest = url.strip_prefix("http://").ok_or_else(|| Error::system("only http on the loopback is spoken"))?;
    let (host, path) = rest.split_once('/').map_or((rest, "/".to_owned()), |(host, path)| (host, format!("/{path}")));
    Ok((host.to_owned(), path))
}

/// The body of a chunked answer.
fn unchunk(mut bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(line_end) = bytes.windows(2).position(|pair| pair == b"\r\n") {
        let size = std::str::from_utf8(&bytes[..line_end]).ok().and_then(|line| usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16).ok());
        let Some(size) = size.filter(|size| *size > 0) else { break };
        let start = line_end + 2;
        let Some(chunk) = bytes.get(start..start + size) else { break };
        out.extend_from_slice(chunk);
        bytes = bytes.get(start + size + 2..).unwrap_or(&[]);
    }
    out
}

#[async_trait]
impl Http for LoopbackHttp {
    async fn request(&self, method: &str, url: &str, headers: &[(String, String)], body: Option<Vec<u8>>, timeout: Duration) -> Result<Reply> {
        let (host, path) = split_url(url)?;
        let work = async {
            let mut stream = TcpStream::connect(&host).await?;
            let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
            for (name, value) in headers {
                head.push_str(&format!("{name}: {value}\r\n"));
            }
            let body = body.unwrap_or_default();
            if !body.is_empty() || method == "POST" {
                head.push_str(&format!("Content-Length: {}\r\n", body.len()));
            }
            head.push_str("\r\n");
            stream.write_all(head.as_bytes()).await?;
            stream.write_all(&body).await?;
            let mut raw = Vec::new();
            stream.read_to_end(&mut raw).await?;
            Ok::<_, std::io::Error>(raw)
        };
        let raw = tokio::time::timeout(timeout, work).await.map_err(|_| Error::system("the hub did not answer in time"))??;
        let split = raw.windows(4).position(|window| window == b"\r\n\r\n").ok_or_else(|| Error::system("the hub answered nothing readable"))?;
        let head = String::from_utf8_lossy(&raw[..split]).into_owned();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .and_then(|line| line.split(' ').nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .ok_or_else(|| Error::system("the hub answered nothing readable"))?;
        let mut content_type = String::new();
        let mut chunked = false;
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                match name.trim().to_lowercase().as_str() {
                    "content-type" => content_type = value.trim().to_owned(),
                    "transfer-encoding" => chunked = value.to_lowercase().contains("chunked"),
                    _ => {}
                }
            }
        }
        let rest = &raw[split + 4..];
        Ok(Reply { status, content_type, body: if chunked { unchunk(rest) } else { rest.to_vec() } })
    }
}
