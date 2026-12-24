//! A routine's script: code the owner wrote, run on this computer with no model.
//!
//! Follows desktop/desktop/routine-script.mjs. It runs with the person's shell as a login shell (so
//! their PATH and profile apply), in the bot's own folder, and stops after [`SCRIPT_TIMEOUT`]. Its
//! output (standard output and error together) is kept, cut to its last [`SCRIPT_OUTPUT`] characters.

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Result, Value, js, json};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::watch,
};
use tokio_util::sync::CancellationToken;

pub use bk_plugins::script_commands::{SCRIPT_LENGTH, SCRIPT_OUTPUT};

/// How long a routine's script may run.
pub const SCRIPT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How many bytes of output are kept before they are cut to characters: three bytes a character is the most JavaScript's text takes.
const KEPT_BYTES: usize = SCRIPT_OUTPUT * 3 + 8;

/// The program and arguments that run `script`: PowerShell on Windows, else the person's shell.
pub fn shell_for(script: &str, platform: &str, shell: Option<&str>) -> (String, Vec<String>) {
    if platform == "win32" {
        return ("powershell.exe".into(), ["-NoProfile", "-NonInteractive", "-Command", script].map(String::from).to_vec());
    }
    (shell.filter(|shell| !shell.is_empty()).unwrap_or("/bin/sh").into(), ["-l", "-c", script].map(String::from).to_vec())
}

/// How a script ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Finished {
    /// Nothing when the script was killed or could not start.
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub output: String,
    pub timed_out: bool,
    pub stopped: bool,
    pub error: Option<String>,
}

impl Finished {
    /// As the result object the JavaScript passes around: `{exitCode, signal, output, timedOut, stopped, error?}`.
    pub fn value(&self) -> Value {
        let mut value = json!({"exitCode": self.exit_code, "signal": self.signal, "output": self.output, "timedOut": self.timed_out, "stopped": self.stopped});
        if let Some(error) = self.error.as_ref().filter(|error| !error.is_empty()) {
            value["error"] = error.as_str().into();
        }
        value
    }
}

/// What a script needs to run.
#[derive(Clone, Debug)]
pub struct Options {
    pub cwd: PathBuf,
    /// No limit when `None`.
    pub timeout: Option<Duration>,
    /// Set on top of what this computer's environment has.
    pub env: Vec<(String, String)>,
    /// Text for its standard input; it is never part of the command.
    pub input: Option<String>,
    /// Whether `BOTKINS_ROUTINE` is set.
    pub routine: bool,
}

/// What supervises a script in place of a plain process (the JavaScript's `ws.compute`).
#[async_trait]
pub trait Remote: Send + Sync {
    /// Runs the script there. `on_data` takes its output as it comes, `on_timeout` is told when the limit passed.
    async fn supervise(&self, request: RemoteRun, on_data: Takes, on_timeout: Arc<dyn Fn() + Send + Sync>, cancel: CancellationToken) -> Result<RemoteEnd>;
}

/// Takes what the script prints as it comes. Named, so that `async_trait` doesn't tie the text to the whole call.
pub type Takes = Arc<dyn for<'a> Fn(&'a str) + Send + Sync>;

/// What it is asked to run.
#[derive(Clone, Debug)]
pub struct RemoteRun {
    pub command: String,
    pub file: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub timeout: Option<Duration>,
    pub input: Option<String>,
    pub env: Vec<(String, String)>,
}

/// How it ended there.
#[derive(Clone, Debug, Default)]
pub struct RemoteEnd {
    pub code: Option<i32>,
    pub signal: Option<String>,
    pub failed: bool,
}

/// A script that is running.
pub struct Running {
    stop: CancellationToken,
    done: watch::Receiver<Option<Finished>>,
}

impl Running {
    /// What ends it early, to be kept so quitting Botkins can end it.
    pub fn stop_token(&self) -> CancellationToken {
        self.stop.clone()
    }

    /// Ends it early.
    pub fn stop(&self) {
        self.stop.cancel();
    }

    /// Waits for it to end. It never fails: a script that could not start says so in its result.
    pub async fn finished(&self) -> Finished {
        let mut done = self.done.clone();
        match done.wait_for(Option::is_some).await {
            Ok(finished) => finished.clone().unwrap_or_default(),
            Err(_) => Finished { error: Some("The script could not start.".into()), ..Finished::default() },
        }
    }
}

/// The name Node gives a signal that ended a process.
#[cfg(unix)]
fn signal_name(number: i32) -> String {
    let name = match number {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 => "SIGBUS",
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 => "SIGUSR1",
        11 => "SIGSEGV",
        12 => "SIGUSR2",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        _ => return format!("SIG{number}"),
    };
    name.into()
}

/// What the script printed, kept to what fits.
#[derive(Default)]
struct Output(Mutex<Vec<u8>>);

impl Output {
    fn add(&self, bytes: &[u8]) {
        let mut kept = self.0.lock();
        kept.extend_from_slice(bytes);
        if kept.len() > KEPT_BYTES * 2 {
            let cut = kept.len() - KEPT_BYTES;
            kept.drain(..cut);
        }
    }

    /// Its last [`SCRIPT_OUTPUT`] characters. A character cut at the front is only a replacement mark that the cut drops.
    fn text(&self) -> String {
        let kept = self.0.lock();
        js::tail(&String::from_utf8_lossy(&kept), SCRIPT_OUTPUT).to_owned()
    }
}

async fn drain(mut stream: impl AsyncRead + Unpin, output: Arc<Output>) {
    let mut buffer = [0u8; 8192];
    while let Ok(count) = stream.read(&mut buffer).await {
        if count == 0 {
            break;
        }
        output.add(&buffer[..count]);
    }
}

/// Ends the script and what it started: its own process group, so a timeout or Stop ends the children too. Windows ends
/// the shell alone, as Node's `child.kill` does there, and says that it did: its exit status doesn't.
fn kill(pid: Option<u32>) -> bool {
    #[cfg(unix)]
    {
        if let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()).filter(|pid| *pid > 0) {
            unsafe { libc::kill(-pid, libc::SIGKILL) };
        }
        false
    }
    #[cfg(windows)]
    pid.is_some_and(bk_base::os::terminate)
}

/// Runs a script. It never fails to answer: the result says how it ended.
pub fn run(script: &str, options: Options, remote: Option<Arc<dyn Remote>>) -> Running {
    let platform = bk_core::platform();
    let (file, args) = shell_for(script, platform, std::env::var("SHELL").ok().as_deref());
    let stop = CancellationToken::new();
    let (tell, done) = watch::channel(None);
    let output = Arc::new(Output::default());
    let script = script.to_owned();
    let running = stop.clone();
    tokio::spawn(async move {
        let finished = match remote {
            Some(remote) => on_remote(remote, &script, file, args, &options, &output, &running).await,
            None => on_this_computer(file, args, &options, &output, &running).await,
        };
        tell.send_replace(Some(finished));
    });
    Running { stop, done }
}

async fn on_remote(
    remote: Arc<dyn Remote>,
    script: &str,
    file: String,
    args: Vec<String>,
    options: &Options,
    output: &Arc<Output>,
    stop: &CancellationToken,
) -> Finished {
    let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut env = options.env.clone();
    if options.routine {
        env.push(("BOTKINS_ROUTINE".into(), "1".into()));
    }
    let request = RemoteRun { command: script.into(), file, args, cwd: options.cwd.clone(), timeout: options.timeout, input: options.input.clone(), env };
    let (data, flag) = (output.clone(), timed_out.clone());
    let end = remote
        .supervise(
            request,
            Arc::new(move |chunk| data.add(chunk.as_bytes())),
            Arc::new(move || flag.store(true, std::sync::atomic::Ordering::SeqCst)),
            stop.clone(),
        )
        .await;
    let (stopped, timed_out) = (stop.is_cancelled(), timed_out.load(std::sync::atomic::Ordering::SeqCst));
    match end {
        Ok(end) => Finished {
            exit_code: end.code,
            signal: end.signal,
            output: output.text(),
            timed_out,
            stopped,
            error: end.failed.then(|| "The shell could not start.".to_owned()),
        },
        Err(_) => {
            Finished { output: output.text(), timed_out, stopped, error: (!stopped).then(|| "The script could not start.".to_owned()), ..Finished::default() }
        }
    }
}

async fn on_this_computer(file: String, args: Vec<String>, options: &Options, output: &Arc<Output>, stop: &CancellationToken) -> Finished {
    let mut command = Command::new(&file);
    command.args(&args).current_dir(&options.cwd).envs(options.env.iter().map(|(key, value)| (key, value)));
    if options.routine {
        command.env("BOTKINS_ROUTINE", "1");
    }
    command.stdin(if options.input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Finished { error: Some(error.to_string()), ..Finished::default() },
    };
    let pid = child.id();
    // Below normal, as every agent process Botkins starts: the person's own work comes first.
    #[cfg(unix)]
    if let Some(pid) = pid {
        // SAFETY: `setpriority` only changes the niceness of the child just started; a failure leaves it as it is.
        unsafe { libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, 10) };
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        bk_base::os::lower_priority(pid);
    }
    if let (Some(input), Some(mut stdin)) = (options.input.clone(), child.stdin.take()) {
        // A script that does not read its input closes the pipe early; that is not an error.
        tokio::spawn(async move {
            let _ = stdin.write_all(input.as_bytes()).await;
        });
    }
    let readers: Vec<_> =
        [child.stdout.take().map(|out| tokio::spawn(drain(out, output.clone()))), child.stderr.take().map(|err| tokio::spawn(drain(err, output.clone())))]
            .into_iter()
            .flatten()
            .collect();
    let (mut timed_out, mut stopped, mut ended) = (false, false, false);
    let limit = async {
        match options.timeout {
            Some(limit) => tokio::time::sleep(limit).await,
            None => std::future::pending().await,
        }
    };
    tokio::pin!(limit);
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            _ = &mut limit, if !timed_out => {
                timed_out = true;
                ended |= kill(pid);
            }
            _ = stop.cancelled(), if !stopped => {
                stopped = true;
                ended |= kill(pid);
            }
        }
    };
    for reader in readers {
        let _ = reader.await;
    }
    match status {
        Ok(status) => {
            #[cfg(unix)]
            let signal = std::os::unix::process::ExitStatusExt::signal(&status).map(signal_name);
            #[cfg(not(unix))]
            let signal = None;
            // Node names the signal it ended a script with, and gives no code then.
            let (exit_code, signal) = if ended { (None, Some("SIGKILL".to_owned())) } else { (status.code(), signal) };
            Finished { exit_code, signal, output: output.text(), timed_out, stopped, error: None }
        }
        Err(error) => Finished { output: output.text(), timed_out, stopped, error: Some(error.to_string()), ..Finished::default() },
    }
}

/// Whether a finished script said that nothing needs the bot: it exited 0 and its last line is `{"wakeAgent": false}`.
/// The run then ends quietly, with no model turn and no notification.
pub fn sleeps_agent(result: &Finished) -> bool {
    if result.exit_code != Some(0) || result.stopped || result.timed_out || result.error.as_deref().is_some_and(|error| !error.is_empty()) {
        return false;
    }
    let last = js::trim_end(&result.output).lines().next_back().map(js::trim).unwrap_or("");
    if !last.starts_with('{') {
        return false;
    }
    serde_json::from_str::<Value>(last).is_ok_and(|value| value.as_object().is_some_and(|object| object.get("wakeAgent") == Some(&Value::Bool(false))))
}

/// One line about how a script ended, such as "The script finished (exit code 0)."
pub fn script_ending(result: &Finished) -> String {
    if let Some(error) = result.error.as_deref().filter(|error| !error.is_empty()) {
        return format!("The script could not start: {error}");
    }
    if result.stopped {
        return "The script was stopped.".into();
    }
    if result.timed_out {
        return format!("The script stopped after {} minutes.", SCRIPT_TIMEOUT.as_secs() / 60);
    }
    match result.exit_code {
        None => match &result.signal {
            Some(signal) => format!("The script was ended ({signal})."),
            None => "The script was ended.".into(),
        },
        Some(0) => "The script finished (exit code 0).".into(),
        Some(code) => format!("The script failed (exit code {code})."),
    }
}

/// The home of a team member's own, made (0700) when it is missing, and the variables that put a shell in it.
/// Nothing for the owner, whose turns keep the computer's own home.
pub fn person_home_env(data: &std::path::Path, person: &str) -> Vec<(String, String)> {
    use sha2::{Digest, Sha256};
    if person.is_empty() || person == bk_core::OWNER {
        return Vec::new();
    }
    // Never the person's id itself, which a path should not carry.
    let folder: String =
        Sha256::digest(format!("person:{person}").as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>().chars().take(32).collect();
    let root = data.join("people").join(folder);
    let home = root.join("home");
    let (config, share, state, cache) = (home.join(".config"), home.join(".local").join("share"), home.join(".local").join("state"), home.join(".cache"));
    for dir in [&root, &home, &config, &share, &state, &cache] {
        make_private(dir);
    }
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    vec![
        ("HOME".into(), text(&home)),
        ("USERPROFILE".into(), text(&home)),
        ("XDG_CONFIG_HOME".into(), text(&config)),
        ("XDG_DATA_HOME".into(), text(&share)),
        ("XDG_STATE_HOME".into(), text(&state)),
        ("XDG_CACHE_HOME".into(), text(&cache)),
    ]
}

/// Makes a folder only its owner can use. Best effort, as on Windows.
fn make_private(dir: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir);
        if std::fs::metadata(dir).is_ok_and(|meta| meta.permissions().mode() & 0o077 != 0) {
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = std::fs::create_dir_all(dir);
}

/// This host's launcher, as the PATH finds it: a folder `.../run/bin` with an executable `botkins` in it.
pub fn launcher_on(path: &str) -> Option<PathBuf> {
    std::env::split_paths(path).find_map(|entry| {
        let is = |path: &std::path::Path, name: &str| path.file_name().is_some_and(|found| found == name);
        if !is(&entry, "bin") || !entry.parent().is_some_and(|parent| is(parent, "run")) {
            return None;
        }
        let file = entry.join("botkins");
        let executable = std::fs::metadata(&file).is_ok_and(|meta| {
            #[cfg(unix)]
            let runs = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o111 != 0;
            #[cfg(not(unix))]
            let runs = true;
            meta.is_file() && runs
        });
        executable.then_some(file)
    })
}

/// A text in single quotes for a POSIX shell.
pub fn shell_quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}
