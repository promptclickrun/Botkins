//! Running the GitHub command-line tool `gh` the way the JavaScript host does (`execFile`): never through a shell, with a time limit,
//! an output cap and a small environment. Unlike `bk_credentials::tools::run_tool` it can be given text on its standard input and it
//! keeps what the tool printed when it fails, because the callers read GitHub's own status line out of it. Nothing here logs.

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use bk_core::BoxFuture;
use bk_credentials::tools::{find_tool, inherit, search_dirs, this_platform, tool_env};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::{mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;

/// The most each output stream may hold (`maxBuffer` of the JavaScript host).
pub const GH_OUTPUT_CAP: usize = 4 * 1024 * 1024;
/// The environment names `gh` keeps, by prefix.
pub const GH_ENV_PREFIXES: [&str; 4] = ["GH_", "GITHUB_", "XDG_CONFIG_HOME", "NO_COLOR"];

/// One run of `gh`.
#[derive(Clone)]
pub struct GhCall {
    pub bin: PathBuf,
    pub args: Vec<String>,
    /// Text for its standard input; without it the tool gets none.
    pub stdin: Option<String>,
    /// The whole environment of the tool.
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

/// Names only: a call's arguments and environment may hold a token.
impl std::fmt::Debug for GhCall {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GhCall").field("bin", &self.bin).field("timeout", &self.timeout).finish_non_exhaustive()
    }
}

/// How a run ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GhExit {
    /// It exited with success.
    Ok,
    /// It exited with this code (none: a signal).
    Failed(Option<i32>),
    /// It did not finish in time and was stopped.
    TimedOut,
    /// It printed more than the cap and was stopped.
    TooMuch,
    /// The file is not there; the text names the operating system's reason.
    Missing(String),
    /// It could not be started for another reason.
    Unstarted(String),
}

/// What a run printed and how it ended.
#[derive(Clone, Default)]
pub struct GhResult {
    pub stdout: String,
    pub stderr: String,
    pub exit: Option<GhExit>,
}

/// Names only: what a tool printed may be a token.
impl std::fmt::Debug for GhResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GhResult").field("exit", &self.exit).finish_non_exhaustive()
    }
}

impl GhResult {
    /// Whether it exited with success.
    pub fn ok(&self) -> bool {
        self.exit == Some(GhExit::Ok)
    }

    /// `err.killed || err.signal`: it was stopped, not finished.
    pub fn killed(&self) -> bool {
        matches!(self.exit, Some(GhExit::TimedOut | GhExit::TooMuch) | Some(GhExit::Failed(None)))
    }
}

/// Something that runs `gh`; the system's own, or a stand-in in a test.
pub trait GhExec: Send + Sync {
    /// Runs it.
    fn run(&self, call: GhCall) -> BoxFuture<GhResult>;
    /// The `gh` to use: the first in the usual places, or none.
    fn find_gh(&self) -> Option<PathBuf>;
    /// The environment a `gh` call gets.
    fn env(&self) -> Vec<(String, String)>;
    /// Starts a run that goes on while it is read (a sign-in waits for the person).
    fn spawn(&self, call: GhCall) -> Result<SpawnedGh, GhExit> {
        spawn_gh(call)
    }
}

/// A run in progress: what it prints as it prints it, a way to type to it, and how it ended.
pub struct SpawnedGh {
    /// Chunks of its output (both streams); ends when both are closed.
    pub output: mpsc::UnboundedReceiver<String>,
    /// Text to type to it.
    pub stdin: mpsc::UnboundedSender<String>,
    /// Its exit code (none: a signal), sent after the output ended.
    pub exit: oneshot::Receiver<Option<i32>>,
    /// Cancel to stop it.
    pub kill: CancellationToken,
}

/// Copies a stream to the channel in chunks, until it ends.
fn pump(mut stream: impl tokio::io::AsyncRead + Unpin + Send + 'static, tx: mpsc::UnboundedSender<String>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        while let Ok(count) = stream.read(&mut chunk).await {
            if count == 0 || tx.send(String::from_utf8_lossy(&chunk[..count]).into_owned()).is_err() {
                break;
            }
        }
    })
}

/// Starts a run: see [`SpawnedGh`]. The process is stopped when `kill` is cancelled.
pub fn spawn_gh(call: GhCall) -> Result<SpawnedGh, GhExit> {
    let mut command = Command::new(&call.bin);
    command.args(&call.args).env_clear().envs(call.env.iter().map(|(name, value)| (OsString::from(name), OsString::from(value))));
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound { GhExit::Missing("ENOENT".into()) } else { GhExit::Unstarted(error.kind().to_string()) }
    })?;
    let (Some(stdout), Some(stderr), Some(mut stdin)) = (child.stdout.take(), child.stderr.take(), child.stdin.take()) else {
        return Err(GhExit::Unstarted("no pipes".into()));
    };
    let (out_tx, output) = mpsc::unbounded_channel::<String>();
    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    let (exit_tx, exit) = oneshot::channel();
    let kill = CancellationToken::new();
    let stop = kill.clone();
    tokio::spawn(async move {
        while let Some(text) = stdin_rx.recv().await {
            if stdin.write_all(text.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
    });
    let readers = [pump(stdout, out_tx.clone()), pump(stderr, out_tx.clone())];
    tokio::spawn(async move {
        let status = tokio::select! {
            status = child.wait() => status.ok(),
            () = stop.cancelled() => {
                let _ = child.kill().await;
                child.wait().await.ok()
            }
        };
        for reader in readers {
            let _ = reader.await;
        }
        drop(out_tx);
        let _ = exit_tx.send(status.and_then(|status| status.code()));
    });
    Ok(SpawnedGh { output, stdin: stdin_tx, exit, kill })
}

/// `gh` of this computer.
#[derive(Clone, Debug, Default)]
pub struct SystemGh {
    /// Folders to look in instead of the usual ones.
    pub search_path: Option<Vec<PathBuf>>,
}

impl GhExec for SystemGh {
    fn run(&self, call: GhCall) -> BoxFuture<GhResult> {
        Box::pin(run_gh(call))
    }

    fn find_gh(&self) -> Option<PathBuf> {
        find_tool("gh", &search_dirs(self.search_path.clone()), this_platform())
    }

    fn env(&self) -> Vec<(String, String)> {
        let mut extra = inherit(&GH_ENV_PREFIXES);
        extra.retain(|(name, _)| name != "NO_COLOR");
        extra.push(("NO_COLOR".into(), "1".into()));
        tool_env(&search_dirs(self.search_path.clone()), &extra)
    }
}

/// Runs a tool: see [`GhCall`].
pub async fn run_gh(call: GhCall) -> GhResult {
    let mut command = Command::new(&call.bin);
    command.args(&call.args).env_clear().envs(call.env.iter().map(|(name, value)| (OsString::from(name), OsString::from(value))));
    command.stdin(if call.stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let exit =
                if error.kind() == std::io::ErrorKind::NotFound { GhExit::Missing("ENOENT".into()) } else { GhExit::Unstarted(error.kind().to_string()) };
            return GhResult { exit: Some(exit), ..GhResult::default() };
        }
    };
    if let (Some(text), Some(mut stdin)) = (call.stdin.clone(), child.stdin.take()) {
        // A tool that exits before it reads its input closes the pipe: that is for its exit status to say.
        tokio::spawn(async move {
            let _ = stdin.write_all(text.as_bytes()).await;
        });
    }
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return GhResult { exit: Some(GhExit::Unstarted("no pipes".into())), ..GhResult::default() };
    };
    let work = async {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let read = async {
            let mut out_part = (&mut stdout).take(GH_OUTPUT_CAP as u64 + 1);
            let mut err_part = (&mut stderr).take(GH_OUTPUT_CAP as u64 + 1);
            let (a, b) = tokio::join!(out_part.read_to_end(&mut out), err_part.read_to_end(&mut err));
            let _ = (a, b);
        };
        read.await;
        let status = child.wait().await;
        (status, out, err)
    };
    match tokio::time::timeout(call.timeout, work).await {
        Err(_) => {
            // `kill_on_drop` stops it as the future goes.
            GhResult { exit: Some(GhExit::TimedOut), ..GhResult::default() }
        }
        Ok((status, out, err)) => {
            let text = |bytes: &[u8]| String::from_utf8_lossy(&bytes[..bytes.len().min(GH_OUTPUT_CAP)]).into_owned();
            let exit = if out.len() > GH_OUTPUT_CAP || err.len() > GH_OUTPUT_CAP {
                GhExit::TooMuch
            } else {
                match status {
                    Ok(status) if status.success() => GhExit::Ok,
                    Ok(status) => GhExit::Failed(status.code()),
                    Err(error) => GhExit::Unstarted(error.kind().to_string()),
                }
            };
            GhResult { stdout: text(&out), stderr: text(&err), exit: Some(exit) }
        }
    }
}

/// The first line of `args` as the JavaScript host's error message shows a failed command: `Command failed: gh api ...`.
pub fn command_line(bin: &Path, args: &[String]) -> String {
    let mut line = bin.display().to_string();
    for arg in args {
        line.push(' ');
        line.push_str(arg);
    }
    line
}
