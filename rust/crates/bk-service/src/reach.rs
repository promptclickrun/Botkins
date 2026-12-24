//! How a bot's shell finds the `botkins` command and the control socket. Follows
//! `desktop/desktop/terminal/reach.mjs`.
//!
//! A bot's shell is a child of this process, so it gets this process's environment and nothing else.
//! A service started by systemd or launchd has no PATH that holds `botkins`. So the host makes its own
//! launcher and puts it where every shell it starts looks first:
//!
//! ```text
//! <root>/run/bin/botkins   a small script that runs this installation's own program
//! PATH                     that folder, at the front
//! BOTKINS_SOCKET           the socket of this host, so the command talks to this host and no other
//! ```
//!
//! [`prepare_reach`] is called once, after the control socket listens.

use std::{collections::BTreeMap, path::PathBuf, time::Duration};

use bk_base::{Value, js};

#[cfg(unix)]
pub use unix::{DEFAULT_PATH, launcher_on, prepare_reach};

#[cfg(unix)]
const LAUNCHER: &str = "botkins";
/// The launcher of the desktop app sets this to "app" for its one command, so the command knows that there is no service to start.
pub const LAUNCHED_BY: &str = "BOTKINS_LAUNCHED_BY";
/// Set in the launcher Botkins puts on a bot's PATH, so lifecycle commands refuse to run from inside a bot shell.
pub const BOT_SHELL: &str = "BOTKINS_BOT_SHELL";

/// What `env` says is the one that matters: the launcher of the desktop app made this.
pub fn launched_by_app(env: &BTreeMap<String, String>) -> bool {
    env.get(LAUNCHED_BY).is_some_and(|value| value == "app")
}

/// True in a bot's own shell.
pub fn in_bot_shell(env: &BTreeMap<String, String>) -> bool {
    env.get(BOT_SHELL).is_some_and(|value| value == "1")
}

/// A word as a shell reads it with no change: in single quotes, so a space or a quote in a path is safe.
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// The text of the launcher. `command` is how this installation starts: its program, then its words
/// (the JavaScript's Node and command-line file). `app` is true for the desktop app's launcher.
pub fn launcher_text(command: &[String], app: bool) -> String {
    let words: Vec<String> = command.iter().map(|word| quoted(word)).collect();
    format!(
        "#!/bin/sh\n# Made by Botkins each time it starts. It runs this installation's own command line.\n{BOT_SHELL}=1 {}exec {} \"$@\"\n",
        if app { format!("{LAUNCHED_BY}=app ") } else { String::new() },
        words.join(" ")
    )
}

/// What [`prepare_reach`] made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reach {
    pub bin: PathBuf,
    pub command: PathBuf,
    pub socket: String,
}

impl Reach {
    /// `{ bin, command, socket }`.
    pub fn to_value(&self) -> Value {
        bk_base::json!({"bin": self.bin, "command": self.command, "socket": self.socket})
    }
}

/// The launcher is a script of a Unix shell: it is made and found on macOS and Linux.
#[cfg(unix)]
mod unix {
    use std::{
        collections::BTreeMap,
        ffi::CString,
        os::unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt, PermissionsExt},
        },
        path::{Path, PathBuf},
    };

    use bk_base::{Error, Result};

    use super::{LAUNCHER, Reach, launcher_text};
    use crate::fsx::{self, basename, dirname};

    /// For a PATH that has none (a launchd job with no environment). The shell's own default is much the same.
    pub const DEFAULT_PATH: &str = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

    /// Makes the launcher and tells `env` where it is.
    ///
    /// `data_dir` is the folder that holds `run/` (the host's root: `<root>/run/bin/botkins`), not its
    /// `data/` folder. `env` is what a bot's shell inherits; it is changed in place.
    pub fn prepare_reach(data_dir: &Path, socket: &str, env: &mut BTreeMap<String, String>, command: &[String], app: bool) -> Result<Reach> {
        if data_dir.as_os_str().is_empty() || socket.is_empty() {
            return Err(Error::new("prepareReach needs a data folder and a socket."));
        }
        let bin = data_dir.join("run").join("bin");
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&bin)?;
        // Somebody else's folder: its permissions are theirs to set.
        if std::fs::metadata(&bin).is_ok_and(|meta| meta.mode() & 0o077 != 0) {
            let _ = std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700));
        }
        let file = bin.join(LAUNCHER);
        let text = launcher_text(command, app);
        // Written whole and moved into place, so a shell that runs it right now never reads half of it.
        let current = std::fs::read_to_string(&file).ok();
        if current.as_deref() != Some(text.as_str()) || std::fs::metadata(&file)?.mode() & 0o777 != 0o755 {
            fsx::replace_file(&file, &text, 0o755)?;
        }
        env.insert("BOTKINS_SOCKET".into(), socket.to_owned());
        // At the front, once: a second call does not add it again.
        let bin_text = bin.to_string_lossy().into_owned();
        let path = env.get("PATH").filter(|path| !path.is_empty()).map_or(DEFAULT_PATH, String::as_str);
        let rest: Vec<&str> = path.split(':').filter(|entry| !entry.is_empty() && *entry != bin_text).collect();
        let mut all = vec![bin_text.as_str()];
        all.extend(rest);
        let joined = all.join(":");
        env.insert("PATH".into(), joined);
        Ok(Reach { bin, command: file, socket: socket.to_owned() })
    }

    /// Is this file one the process may run (`access(2)` with X_OK, as Node's `accessSync` does)?
    fn executable(path: &Path) -> bool {
        let Ok(name) = CString::new(path.as_os_str().as_bytes()) else { return false };
        // SAFETY: `name` is a NUL-terminated string that lives for the call, and `access` only reads it.
        unsafe { libc::access(name.as_ptr(), libc::X_OK) == 0 }
    }

    /// The launcher of a host, as the PATH in `env` finds it: a folder `.../run/bin` with an executable `botkins` in it.
    pub fn launcher_on(env: &BTreeMap<String, String>) -> Option<PathBuf> {
        for entry in env.get("PATH").map_or("", String::as_str).split(':') {
            if entry.is_empty() || basename(entry) != "bin" || basename(&dirname(entry)) != "run" {
                continue;
            }
            let file = fsx::normalize(&Path::new(entry).join(LAUNCHER));
            if executable(&file) && std::fs::metadata(&file).is_ok_and(|meta| meta.is_file()) {
                return Some(file);
            }
        }
        None
    }
}

/// Windows gets no launcher, so there is none to find.
#[cfg(windows)]
pub fn launcher_on(_env: &BTreeMap<String, String>) -> Option<PathBuf> {
    None
}

/// True when a bot's shell of a process with this environment can use `botkins`: it knows the socket, and finds the launcher.
pub fn reachable(env: &BTreeMap<String, String>) -> bool {
    env.get("BOTKINS_SOCKET").is_some_and(|socket| !socket.is_empty()) && launcher_on(env).is_some()
}

/// What `botkins doctor` says of a bot's shell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReachCheck {
    pub ok: bool,
    pub launcher: Option<String>,
    pub pid: Option<u32>,
    pub problem: Option<String>,
}

impl ReachCheck {
    fn lacks(problem: String, launcher: Option<String>) -> Self {
        Self { ok: false, launcher, pid: None, problem: Some(problem) }
    }
    /// `{ ok, launcher?, pid?, problem? }`.
    pub fn to_value(&self) -> Value {
        let mut out = bk_base::Map::new();
        out.insert("ok".into(), bk_base::json!(self.ok));
        if let Some(problem) = &self.problem {
            out.insert("problem".into(), bk_base::json!(problem));
        }
        if let Some(launcher) = &self.launcher {
            out.insert("launcher".into(), bk_base::json!(launcher));
        }
        if let Some(pid) = self.pid {
            out.insert("pid".into(), bk_base::json!(pid));
        }
        Value::Object(out)
    }
}

/// What `botkins doctor` says about a bot's shell, found out the way a bot's shell does it: a shell
/// that is a child of this process, with this process's environment, asks for the command and runs
/// `botkins status --json`. The answer names this process when the command reached this service.
/// It waits for the child without blocking, so the service can answer the child's call.
pub async fn check_reach(env: &BTreeMap<String, String>, pid: u32, timeout: Duration) -> ReachCheck {
    if env.get("BOTKINS_SOCKET").is_none_or(String::is_empty) {
        return ReachCheck::lacks(
            "BOTKINS_SOCKET is not set in this service's environment, so the `botkins` command in a bot's shell does not know where this service is.".into(),
            None,
        );
    }
    if cfg!(windows) {
        return ReachCheck::lacks("A bot's shell on Windows has no `botkins` command from this host.".into(), None);
    }
    let mut command = tokio::process::Command::new("/bin/sh");
    command.args(["-c", "command -v botkins && botkins status --json"]).env_clear().envs(env).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let ended = tokio::time::timeout(timeout, command.output()).await;
    let (error, stdout, stderr) = match ended {
        Ok(Ok(out)) => (
            (!out.status.success()).then(|| "Command failed: /bin/sh -c command -v botkins && botkins status --json".to_owned()),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        ),
        Ok(Err(error)) => (Some(error.to_string()), String::new(), String::new()),
        Err(_) => (Some("Command failed: /bin/sh -c command -v botkins && botkins status --json".into()), String::new(), String::new()),
    };
    let mut lines = stdout.splitn(2, '\n');
    let launcher = lines.next().unwrap_or("").to_owned();
    let rest = lines.next().unwrap_or("");
    if launcher.is_empty() {
        return ReachCheck::lacks("A bot's shell finds no `botkins` command on its PATH.".into(), None);
    }
    if let Some(error) = error {
        let said = js::trim(&stderr).split('\n').next_back().unwrap_or("");
        let said = if said.is_empty() { error.as_str() } else { said };
        return ReachCheck::lacks(format!("A bot's shell finds `{launcher}`, but `botkins status` fails there: {said}."), Some(launcher));
    }
    let Ok(seen) = serde_json::from_str::<Value>(rest) else {
        return ReachCheck::lacks(format!("A bot's shell finds `{launcher}`, but `botkins status --json` does not answer with JSON."), Some(launcher));
    };
    let answered = seen.get("pid").cloned();
    if answered.as_ref().and_then(Value::as_f64) != Some(f64::from(pid)) {
        // As JavaScript puts a value into a sentence: a string as it is, nothing as "undefined".
        let named = match &answered {
            None => "undefined".to_owned(),
            Some(Value::String(text)) => text.clone(),
            Some(Value::Object(_)) => "[object Object]".to_owned(),
            Some(other) => js::stringify(other),
        };
        let socket = env.get("BOTKINS_SOCKET").map_or("", String::as_str);
        return ReachCheck::lacks(
            format!("A bot's shell finds `{launcher}`, but it reaches another Botkins (process {named}, socket {socket}), not this one (process {pid})."),
            Some(launcher),
        );
    }
    ReachCheck { ok: true, launcher: Some(launcher), pid: Some(pid), problem: None }
}
