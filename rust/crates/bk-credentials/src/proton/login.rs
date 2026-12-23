//! Signing in to Proton Pass in the person's browser (`mobile/link-host/proton-login.mjs`).
//!
//! The tool's `login` prints a page of Proton to open. If the account has an extra password, the
//! tool reads it from a file the app names. That file is a named pipe only this user can open: the
//! password goes through it once, when the person has typed it, and is never in a file, an argument
//! or a log.

#[cfg(unix)]
use std::time::Duration;
use std::{path::PathBuf, pin::Pin, process::Stdio, sync::Arc};

use regex::Regex;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::mpsc,
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;
use url::Url;

#[cfg(unix)]
use crate::tools::{ToolOptions, run_tool};
use crate::{
    encoding::b64,
    secret::Secret,
    tools::{Failure, ToolKind},
};
use bk_base::js;

/// The most a login may print.
pub const PASS_OUTPUT: usize = 8 * 1024 * 1024;

/// Asks the person for the extra password. Given the token that ends the wait.
pub type Receive = Arc<dyn Fn(CancellationToken) -> Pin<Box<dyn Future<Output = Result<Secret, Failure>> + Send>> + Send + Sync>;

/// The address of a sign-in page in what the tool printed: only an `https` address of Proton's
/// `account.proton.me` (or a sub-domain), with no name, password or port.
pub fn proton_page(output: &str) -> Option<String> {
    static ADDRESS: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static HOST: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    // `\s` is JavaScript's: no U+0085, with U+FEFF.
    let address = ADDRESS.get_or_init(|| {
        Regex::new(r#"(?i)https?://[^\x{9}-\x{d} \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}<>"'`\x{1b}]+"#)
            .expect("a fixed pattern")
    });
    let host = HOST.get_or_init(|| Regex::new(r"(?i)^(?:[a-z0-9-]+\.)*account\.proton\.me$").expect("a fixed pattern"));
    for found in address.find_iter(output) {
        let candidate = found.as_str();
        let rest = candidate.get(..8).filter(|scheme| scheme.eq_ignore_ascii_case("https://")).map(|_| &candidate[8..]);
        let Some(authority) = rest.map(|rest| rest.split(['/', '?', '#']).next().unwrap_or("")).filter(|authority| !authority.is_empty()) else { continue };
        if !host.is_match(authority) || candidate.contains('\\') {
            continue;
        }
        if let Ok(url) = Url::parse(candidate)
            && url.as_str().len() <= 4096
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
        {
            return Some(url.as_str().to_owned());
        }
    }
    None
}

/// Windows' default named-pipe ACL is not private. Create a write-only pipe with an ACL for this
/// user's SID; stdin carries the password, not a file or a command-line argument. Each answer ends
/// with its pipe closed, so the reader meets the end of its file: `Disconnect` fails the reader's
/// next read instead ("no process is on the other end of the pipe"). The next pipe is opened first,
/// so the name is there for the next attempt, which is why there may be two.
const WINDOWS_PIPE: &str = r"
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [IO.Pipes.PipeSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$rule = [IO.Pipes.PipeAccessRule]::new($sid, [IO.Pipes.PipeAccessRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
$acl.AddAccessRule($rule)
$open = { [IO.Pipes.NamedPipeServerStream]::new($env:BOTKINS_PASS_PIPE, 'Out', 2, 'Byte', 'None', 0, 0, $acl) }
$pipe = & $open
try {
  [Console]::WriteLine('ready')
  while ($true) {
    $pipe.WaitForConnection()
    try {
      [Console]::WriteLine('ask')
      $response = [Console]::ReadLine()
      if ($null -eq $response) { break }
      $bytes = [Convert]::FromBase64String($response)
      try {
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
        $pipe.WaitForPipeDrain()
      } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
    } finally { $next = & $open; $pipe.Dispose(); $pipe = $next }
  }
} finally { $pipe.Dispose() }
";

/// The place the tool reads the extra password from, and what serves it.
struct PasswordPipe {
    path: String,
    /// What the server of the pipe fails with, while it is not stopped.
    failures: mpsc::UnboundedReceiver<Failure>,
    stop: CancellationToken,
    worker: JoinHandle<()>,
    child: Option<Child>,
}

impl PasswordPipe {
    async fn close(mut self) {
        self.stop.cancel();
        if let Some(child) = &mut self.child {
            let _ = child.kill().await;
        }
        let _ = self.worker.await;
    }
}

fn pipe_failure() -> Failure {
    Failure::new("Botkins couldn't open the Proton Pass extra password pipe.")
}

async fn windows_pipe(cancel: &CancellationToken, receive: Receive) -> Result<PasswordPipe, Failure> {
    let name = format!("botkins-pass-{}", bk_base::random_bytes::<24>().iter().map(|byte| format!("{byte:02x}")).collect::<String>());
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let exe = PathBuf::from(&root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let mut command = Command::new(exe);
    command
        .args(["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", WINDOWS_PIPE])
        .env_clear()
        .env("SystemRoot", &root)
        .env("BOTKINS_PASS_PIPE", &name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|_| pipe_failure())?;
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else { return Err(pipe_failure()) };
    let stop = cancel.child_token();
    let (failures, failures_receiver) = mpsc::unbounded_channel();
    let (ready_sender, mut ready) = mpsc::unbounded_channel::<()>();
    let waiting = stop.clone();
    let worker = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            let line = tokio::select! {
                line = lines.next_line() => line,
                () = waiting.cancelled() => return,
            };
            match line {
                Ok(Some(line)) if line == "ready" => {
                    let _ = ready_sender.send(());
                }
                Ok(Some(line)) if line == "ask" => match receive(waiting.clone()).await {
                    Ok(password) if !waiting.is_cancelled() => {
                        let encoded = b64(password.expose().as_bytes());
                        if stdin.write_all(format!("{encoded}\n").as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    Ok(_) => return,
                    Err(error) => {
                        if !waiting.is_cancelled() {
                            let _ = failures.send(error);
                        }
                        return;
                    }
                },
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        if !waiting.is_cancelled() {
            let _ = failures.send(pipe_failure());
        }
    });
    let mut pipe = PasswordPipe { path: format!("\\\\.\\pipe\\{name}"), failures: failures_receiver, stop, worker, child: Some(child) };
    let started = tokio::select! {
        Some(()) = ready.recv() => Ok(()),
        Some(error) = pipe.failures.recv() => Err(error),
        () = cancel.cancelled() => Err(Failure::plain("This was stopped.")),
    };
    match started {
        Ok(()) => Ok(pipe),
        Err(error) => {
            pipe.close().await;
            Err(error)
        }
    }
}

/// The first byte of a path's file is opened for writing without waiting for a reader. Fails with
/// `ENXIO` when nobody is reading yet.
#[cfg(unix)]
fn open_for_write(path: &str) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    options.open(path)
}

#[cfg(unix)]
async fn unix_pipe(dir: &std::path::Path, cancel: &CancellationToken, receive: Receive) -> Result<PasswordPipe, Failure> {
    use std::io::Write;
    let path = dir.join("extra-password");
    let mkfifo = if std::path::Path::new("/usr/bin/mkfifo").exists() { "/usr/bin/mkfifo" } else { "/bin/mkfifo" };
    run_tool(
        "Proton Pass password pipe",
        Some(std::path::Path::new(mkfifo)),
        &["-m".into(), "600".into(), path.to_string_lossy().into_owned()],
        &ToolOptions::default(),
    )
    .await?;
    let stop = cancel.child_token();
    let (failures, failures_receiver) = mpsc::unbounded_channel();
    let waiting = stop.clone();
    let fifo = path.to_string_lossy().into_owned();
    let worker = tokio::spawn(async move {
        let pause = |ms: u64| {
            let waiting = waiting.clone();
            async move {
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_millis(ms)) => {}
                    () = waiting.cancelled() => {}
                }
            }
        };
        while !waiting.is_cancelled() {
            match open_for_write(&fifo) {
                Ok(mut fd) => {
                    let password = match receive(waiting.clone()).await {
                        Ok(password) => password,
                        Err(error) => {
                            if !waiting.is_cancelled() {
                                let _ = failures.send(error);
                            }
                            return;
                        }
                    };
                    if waiting.is_cancelled() {
                        return;
                    }
                    if let Err(error) = fd.write_all(password.expose().as_bytes()) {
                        let _ = failures.send(Failure::plain(error.to_string()));
                        return;
                    }
                    drop(fd);
                    // Give the tool time to consume EOF before probing for another reader.
                    pause(250).await;
                }
                Err(error) if error.raw_os_error() == Some(libc::ENXIO) => pause(40).await,
                Err(error) => {
                    if !waiting.is_cancelled() {
                        let _ = failures.send(Failure::plain(error.to_string()));
                    }
                    return;
                }
            }
        }
    });
    Ok(PasswordPipe { path: path.to_string_lossy().into_owned(), failures: failures_receiver, stop, worker, child: None })
}

async fn password_pipe(dir: &std::path::Path, cancel: &CancellationToken, receive: Receive) -> Result<PasswordPipe, Failure> {
    if cfg!(windows) {
        return windows_pipe(cancel, receive).await;
    }
    #[cfg(unix)]
    return unix_pipe(dir, cancel, receive).await;
    #[cfg(not(unix))]
    {
        let _ = dir;
        Err(pipe_failure())
    }
}

/// Reads UTF-8 that arrives in pieces: a character cut by the end of a piece waits for the next.
#[derive(Default)]
struct Utf8Pieces(Vec<u8>);

impl Utf8Pieces {
    fn write(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let valid = match std::str::from_utf8(&self.0) {
            Ok(_) => self.0.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            // A byte that can't be UTF-8 is replaced, as Node's decoder does.
            Err(_) => self.0.len(),
        };
        let text = String::from_utf8_lossy(&self.0[..valid]).into_owned();
        self.0.drain(..valid);
        text
    }

    fn end(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.0).into_owned();
        self.0.clear();
        text
    }
}

enum Piece {
    Bytes(usize, Vec<u8>),
    End(usize),
}

/// What the person's browser sign-in is made of.
pub struct LoginOptions {
    /// The tool.
    pub cli: PathBuf,
    /// Its environment (it holds its session key).
    pub env: Vec<(String, String)>,
    /// Where the extra-password pipe goes.
    pub dir: PathBuf,
    pub cancel: CancellationToken,
    /// What stopped the sign-in, when `cancel` did.
    pub reason: Arc<dyn Fn() -> Failure + Send + Sync>,
    /// Called once with the page to open.
    pub on_open: Arc<dyn Fn(String) + Send + Sync>,
    pub receive: Receive,
}

/// Signs in. Returns when the tool has finished; fails when it fails, is stopped, or prints too much.
pub async fn browser_login(options: LoginOptions) -> Result<(), Failure> {
    let LoginOptions { cli, mut env, dir, cancel, reason, on_open, receive } = options;
    let mut pipe = password_pipe(&dir, &cancel, receive).await?;
    let result = run_login(&cli, &mut env, &cancel, &reason, on_open, &mut pipe).await;
    pipe.close().await;
    result
}

async fn run_login(
    cli: &std::path::Path,
    env: &mut Vec<(String, String)>,
    cancel: &CancellationToken,
    reason: &Arc<dyn Fn() -> Failure + Send + Sync>,
    on_open: Arc<dyn Fn(String) + Send + Sync>,
    pipe: &mut PasswordPipe,
) -> Result<(), Failure> {
    if cancel.is_cancelled() {
        return Err(reason());
    }
    env.push(("PROTON_PASS_EXTRA_PASSWORD_FILE".into(), pipe.path.clone()));
    let mut command = Command::new(cli);
    command.arg("login").env_clear().envs(env.iter().cloned()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|_| Failure::tool("Proton Pass", ToolKind::Missing, String::new()))?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(Failure::tool("Proton Pass", ToolKind::Missing, String::new()));
    };
    let (pieces, mut incoming) = mpsc::unbounded_channel();
    for (index, mut stream) in [Box::pin(stdout) as Pin<Box<dyn tokio::io::AsyncRead + Send>>, Box::pin(stderr)].into_iter().enumerate() {
        let pieces = pieces.clone();
        tokio::spawn(async move {
            let mut chunk = vec![0u8; 16 * 1024];
            loop {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        if pieces.send(Piece::Bytes(index, chunk[..count].to_vec())).is_err() {
                            return;
                        }
                    }
                }
            }
            let _ = pieces.send(Piece::End(index));
        });
    }
    drop(pieces);
    let mut size = 0usize;
    let mut detail = String::new();
    let mut opened = false;
    let mut failure: Option<Failure> = None;
    let mut pending = [String::new(), String::new()];
    let mut decoders = [Utf8Pieces::default(), Utf8Pieces::default()];
    let mut exit: Option<std::process::ExitStatus> = None;
    let mut ended = 0;
    let scan = |line: &str, opened: &mut bool| {
        if !*opened && let Some(url) = proton_page(line) {
            *opened = true;
            on_open(url);
        }
    };
    while exit.is_none() || ended < 2 {
        tokio::select! {
            status = child.wait(), if exit.is_none() => exit = status.ok().or(Some(std::process::ExitStatus::default())),
            piece = incoming.recv() => match piece {
                Some(Piece::Bytes(index, bytes)) => {
                    size += bytes.len();
                    if size > PASS_OUTPUT {
                        failure.get_or_insert(Failure::tool("Proton Pass", ToolKind::Output, String::new()));
                        let _ = child.start_kill();
                        continue;
                    }
                    let text = decoders[index].write(&bytes);
                    detail = js::tail(&format!("{detail}{text}"), 4000).to_owned();
                    let joined = format!("{}{text}", pending[index]);
                    let mut lines: Vec<&str> = joined.split(['\r', '\n']).collect();
                    let last = lines.pop().unwrap_or("");
                    for line in lines {
                        scan(line, &mut opened);
                    }
                    pending[index] = js::tail(last, 8192).to_owned();
                }
                Some(Piece::End(index)) => {
                    ended += 1;
                    let rest = format!("{}{}", pending[index], decoders[index].end());
                    scan(&rest, &mut opened);
                }
                None => ended = 2,
            },
            Some(error) = pipe.failures.recv() => {
                failure.get_or_insert(error);
                let _ = child.start_kill();
            }
            () = cancel.cancelled(), if failure.is_none() => {
                failure.get_or_insert_with(|| reason());
                let _ = child.start_kill();
            }
        }
    }
    match (failure, exit) {
        (Some(failure), _) => Err(failure),
        (None, Some(status)) if status.success() => Ok(()),
        _ => Err(Failure::tool("Proton Pass", ToolKind::Exit, detail)),
    }
}
