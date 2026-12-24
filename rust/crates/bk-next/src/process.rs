//! One run of the engine: its server process, from start to exit.

use std::{
    path::Path,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::TcpListener,
    process::{Child, Command},
    sync::watch,
};
use tokio_util::sync::CancellationToken;

use crate::{
    api::EngineApi,
    config::{EngineDirs, engine_env},
    failure::{Failure, Outcome},
    wording::{BRAND, botkins_wording},
};

const START: Duration = Duration::from_secs(30);
/// How long the engine gets to stop when asked. One still loading a folder ignores the request.
const GRACE: Duration = Duration::from_secs(2);
const TAIL: usize = 4000;

pub struct EngineProcess {
    pub api: Arc<EngineApi>,
    pub pid: Option<u32>,
    exited: watch::Receiver<bool>,
    stop: CancellationToken,
}

impl EngineProcess {
    pub async fn start(binary: &Path, dirs: &EngineDirs) -> Outcome<Self> {
        Self::start_with(binary, dirs, None).await
    }

    /// Starts the engine with `compute` supervising the commands it runs: its `$SHELL` is the launcher
    /// that takes a lease for each command (`serverEnv` of the Botkins provider).
    pub async fn start_with(binary: &Path, dirs: &EngineDirs, compute: Option<&Arc<bk_compute::Compute>>) -> Outcome<Self> {
        end_leftover(binary, dirs).await;
        let mut attempt = 0;
        loop {
            attempt += 1;
            match Self::spawn(binary, dirs, compute).await {
                // The free port was taken by someone else before the engine had it.
                Err(error) if attempt < 3 && error.message.to_ascii_lowercase().contains("in use") => {}
                started => return started,
            }
        }
    }

    async fn spawn(binary: &Path, dirs: &EngineDirs, compute: Option<&Arc<bk_compute::Compute>>) -> Outcome<Self> {
        let port = {
            let busy = || Failure::new(format!("{BRAND} couldn't find a free port."));
            let probe = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|_| busy())?;
            probe.local_addr().map_err(|_| busy())?.port()
        };
        let password = secret()?;
        let mut env = engine_env(&bk_rt::env::shell_env().await, dirs, &password);
        // Not on Windows: there the engine keeps its own shell and every command is admitted by its receipt.
        if let Some(compute) = compute.filter(|_| cfg!(not(windows))) {
            let path = env.get("PATH").cloned().unwrap_or_default();
            let shell = compute.shell_launcher(env.get("SHELL").map(String::as_str), &path).map_err(|error| Failure::new(error.to_string()))?;
            env.insert("SHELL".to_owned(), shell.to_string_lossy().into_owned());
        }
        let mut command = Command::new(binary);
        command
            .args(["serve", "--hostname", "127.0.0.1", "--port", &port.to_string()])
            // An empty folder: the engine loads the folder it starts in as a project, and each
            // session names the folder it really works in.
            .current_dir(&dirs.server)
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| Failure::new(format!("{BRAND} couldn't start: {error}")))?;
        let pid = child.id();
        lower_priority(pid);
        if let Some(pid) = pid {
            let _ = tokio::fs::write(&dirs.pid_file, pid.to_string()).await;
        }

        let output = Arc::new(Output::default());
        let (heard, mut listening) = watch::channel(false);
        let heard = Arc::new(heard);
        let mut readers = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            readers.push(tokio::spawn(read(stdout, output.clone(), heard.clone())));
        }
        if let Some(stderr) = child.stderr.take() {
            readers.push(tokio::spawn(read(stderr, output.clone(), heard)));
        }
        let started = tokio::select! {
            biased;
            ready = async { listening.wait_for(|heard| *heard).await.is_ok() } => match ready {
                true => Ok(()),
                // Both outputs closed without the word: the engine is on its way out.
                false => Err(Some(child.wait().await.ok().and_then(|status| status.code()))),
            },
            status = child.wait() => Err(Some(status.ok().and_then(|status| status.code()))),
            _ = tokio::time::sleep(START) => Err(None),
        };
        let started = match started {
            Ok(()) => Ok(()),
            Err(Some(code)) => {
                // What the engine said last may still be in the pipes: it is read before it is quoted.
                for reader in readers {
                    let _ = tokio::time::timeout(Duration::from_millis(500), reader).await;
                }
                Err(stopped(code, &output))
            }
            Err(None) => Err(Failure::new(format!("{BRAND} took too long to start."))),
        };
        if let Err(error) = started {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let _ = tokio::fs::remove_file(&dirs.pid_file).await;
            return Err(error);
        }

        let api = Arc::new(EngineApi::new(format!("http://127.0.0.1:{port}"), password)?);
        let (exit, exited) = watch::channel(false);
        let stop = CancellationToken::new();
        tokio::spawn(watch_exit(child, stop.clone(), exit, dirs.pid_file.clone(), output));
        Ok(Self { api, pid, exited, stop })
    }

    /// An engine that runs somewhere else and speaks the engine's API: for tests and other hosts. The
    /// returned token ends it, as a process exit would.
    pub fn attached(api: Arc<EngineApi>) -> (Self, watch::Sender<bool>) {
        let (exit, exited) = watch::channel(false);
        (Self { api, pid: None, exited, stop: CancellationToken::new() }, exit)
    }

    pub fn has_exited(&self) -> bool {
        *self.exited.borrow()
    }

    pub async fn wait_exit(&self) {
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(|exited| *exited).await;
    }

    /// Stops the engine and waits until it is gone.
    pub async fn stop(&self) {
        self.stop.cancel();
        self.wait_exit().await;
    }
}

impl Drop for EngineProcess {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn watch_exit(mut child: Child, stop: CancellationToken, exit: watch::Sender<bool>, pid_file: std::path::PathBuf, output: Arc<Output>) {
    tokio::select! {
        status = child.wait() => {
            let last = output.last_line();
            tracing::warn!(?status, last = botkins_wording(&last), "the engine stopped by itself");
        }
        _ = stop.cancelled() => {
            terminate(child.id());
            if tokio::time::timeout(GRACE, child.wait()).await.is_err() {
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
        }
    }
    let _ = tokio::fs::remove_file(&pid_file).await;
    exit.send_replace(true);
}

fn stopped(code: Option<i32>, output: &Output) -> Failure {
    let code = code.map_or_else(|| "no code".to_owned(), |code| code.to_string());
    Failure::new(botkins_wording(&format!("{BRAND} stopped while starting ({code}). {}", output.last_line())))
}

/// The last of what the engine printed. Both of its outputs are read for as long as it runs: a
/// full pipe would stop it.
#[derive(Default)]
struct Output(Mutex<String>);

impl Output {
    fn push(&self, chunk: &[u8]) -> bool {
        let mut tail = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        tail.push_str(&String::from_utf8_lossy(chunk));
        if tail.len() > TAIL {
            let mut cut = tail.len() - TAIL;
            while !tail.is_char_boundary(cut) {
                cut += 1;
            }
            tail.drain(..cut);
        }
        tail.to_ascii_lowercase().contains("listening on http")
    }

    fn last_line(&self) -> String {
        let tail = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        tail.trim().lines().last().unwrap_or_default().trim().to_owned()
    }
}

async fn read(mut from: impl AsyncRead + Unpin, output: Arc<Output>, heard: Arc<watch::Sender<bool>>) {
    let mut buffer = [0u8; 4096];
    let mut listening = false;
    while let Ok(count) = from.read(&mut buffer).await {
        if count == 0 {
            break;
        }
        if output.push(&buffer[..count]) && !listening {
            listening = true;
            heard.send_replace(true);
        }
    }
}

/// Ends an engine an earlier run of this host left behind: one that was killed outright can't stop
/// its own engine, which would go on holding memory and this folder's database.
async fn end_leftover(binary: &Path, dirs: &EngineDirs) {
    let Ok(saved) = tokio::fs::read_to_string(&dirs.pid_file).await else {
        return;
    };
    let _ = tokio::fs::remove_file(&dirs.pid_file).await;
    // On Windows the job that the host put this process in ends the engine with it, so none is left behind.
    if cfg!(windows) {
        return;
    }
    let Ok(pid) = saved.trim().parse::<u32>() else {
        return;
    };
    // The number may be another program's by now: only this very engine is stopped.
    let ours = |command: String| command.contains(&*binary.to_string_lossy()) && command.contains(" serve --hostname 127.0.0.1");
    if pid <= 1 || !command_of(pid).await.is_some_and(ours) {
        return;
    }
    tracing::warn!(pid, "stopping an engine an earlier run left behind");
    terminate(Some(pid));
    for _ in 0..20 {
        tokio::time::sleep(GRACE / 20).await;
        if command_of(pid).await.is_none() {
            return;
        }
    }
    signal(pid, true);
}

async fn command_of(pid: u32) -> Option<String> {
    let output = Command::new("ps").args(["-ww", "-o", "command=", "-p", &pid.to_string()]).stdin(Stdio::null()).stderr(Stdio::null()).output().await.ok()?;
    let command = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (output.status.success() && !command.is_empty()).then_some(command)
}

fn terminate(pid: Option<u32>) {
    if let Some(pid) = pid {
        signal(pid, false);
    }
}

#[cfg(unix)]
fn signal(pid: u32, hard: bool) {
    // SAFETY: kill(2) takes plain integers.
    unsafe {
        libc::kill(pid as i32, if hard { libc::SIGKILL } else { libc::SIGTERM });
    }
}

/// Windows has no polite signal: the engine is ended at once, as Node's `child.kill` does there.
#[cfg(windows)]
fn signal(pid: u32, _hard: bool) {
    bk_base::os::terminate(pid);
}

/// The person's own windows come first: agents and the commands they run get what is left.
#[cfg(unix)]
fn lower_priority(pid: Option<u32>) {
    if let Some(pid) = pid {
        // SAFETY: setpriority(2) takes plain integers.
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS as _, pid as _, 10);
        }
    }
}

#[cfg(windows)]
fn lower_priority(pid: Option<u32>) {
    if let Some(pid) = pid {
        bk_base::os::lower_priority(pid);
    }
}

fn secret() -> Outcome<String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|error| Failure::new(format!("Secure randomness is unavailable: {error}")))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    async fn engine(script: &str) -> (tempfile::TempDir, std::path::PathBuf, EngineDirs) {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("engine.sh");
        std::fs::write(&binary, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let dirs = EngineDirs::new(root.path());
        dirs.ensure().unwrap();
        (root, binary, dirs)
    }

    #[tokio::test]
    async fn it_is_ready_when_it_says_so_and_stops_when_asked() {
        let (_root, binary, dirs) = engine("echo 'server listening on http://127.0.0.1:1'\nexec sleep 30").await;
        let engine = EngineProcess::start(&binary, &dirs).await.unwrap();
        assert!(!engine.has_exited());
        assert_eq!(std::fs::read_to_string(&dirs.pid_file).unwrap(), engine.pid.unwrap().to_string());
        engine.stop().await;
        assert!(engine.has_exited() && !dirs.pid_file.exists());
    }

    #[tokio::test]
    async fn an_engine_that_ignores_the_request_is_ended() {
        let (_root, binary, dirs) = engine("trap '' TERM\necho 'listening on http://x'\nwhile :; do sleep 1; done").await;
        let engine = EngineProcess::start(&binary, &dirs).await.unwrap();
        tokio::time::timeout(GRACE * 3, engine.stop()).await.expect("ended");
    }

    #[tokio::test]
    async fn a_failed_start_says_the_last_line_in_botkins_words() {
        let (_root, binary, dirs) = engine("echo first\necho 'opencode could not open its database' >&2\nexit 3").await;
        let error = EngineProcess::start(&binary, &dirs).await.err().unwrap().message;
        assert!(error.starts_with("The Botkins harness stopped while starting (3). "), "{error}");
        assert!(error.ends_with("could not open its database") && !error.to_lowercase().contains("opencode"), "{error}");
    }

    #[tokio::test]
    async fn an_engine_left_behind_by_an_earlier_run_is_stopped() {
        let (_root, binary, dirs) = engine("echo 'listening on http://x'\nwhile :; do sleep 1; done").await;
        let mut left = Command::new(&binary).args(["serve", "--hostname", "127.0.0.1", "--port", "1"]).stdout(Stdio::null()).spawn().unwrap();
        std::fs::write(&dirs.pid_file, left.id().unwrap().to_string()).unwrap();
        let engine = EngineProcess::start(&binary, &dirs).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), left.wait()).await.expect("the old engine is gone").unwrap();
        engine.stop().await;

        // A number that now belongs to another program is left alone.
        let mut other = Command::new("sleep").arg("30").spawn().unwrap();
        std::fs::write(&dirs.pid_file, other.id().unwrap().to_string()).unwrap();
        let engine = EngineProcess::start(&binary, &dirs).await.unwrap();
        assert!(other.try_wait().unwrap().is_none());
        engine.stop().await;
        other.kill().await.unwrap();
    }
}

#[cfg(all(test, unix))]
mod compute_tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[tokio::test]
    async fn the_engines_shell_is_the_launcher_of_the_ledger_and_the_person_keeps_their_own_shell_name() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("engine.sh");
        let seen = root.path().join("seen");
        std::fs::write(&binary, format!("#!/bin/sh\nprintf %s \"$SHELL\" > '{}'\necho 'listening on http://x'\nexec sleep 30\n", seen.display())).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let dirs = EngineDirs::new(root.path());
        dirs.ensure().unwrap();
        let options = bk_compute::Options { helper: bk_compute::Helper::new("/usr/bin/true", Vec::new()), ..bk_compute::Options::default() };
        let compute = bk_compute::Compute::open(root.path().join("data"), options).unwrap();
        let engine = EngineProcess::start_with(&binary, &dirs, Some(&compute)).await.unwrap();
        let shell = std::fs::read_to_string(&seen).unwrap();
        assert!(shell.starts_with(&root.path().join("data").join("compute").join("shell").to_string_lossy().into_owned()), "{shell}");
        let script = std::fs::read_to_string(&shell).unwrap();
        assert!(script.starts_with("#!/bin/sh\nexec '/usr/bin/true' 'shell'"), "{script}");
        engine.stop().await;
        compute.close();
    }
}
