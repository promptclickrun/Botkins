//! Updates for the running terminal host: getting a release installed when the person (at the
//! terminal, from a paired phone, or by a bot they asked) says so, or by itself when they chose that.
//! Follows `desktop/desktop/terminal/updates.mjs`. The state machine that a phone is shown
//! (`AppUpdates`, "app-update-v1") is `bk_care::updates`; this is what is particular to a service,
//! and the wirer gives it to that state machine as its `Updater` (see [`TerminalUpdates`]).
//!
//! The service runs without privileges and can't replace its own program. It can only ask:
//!
//! ```text
//! the whole computer's service   it makes a file, <data folder>/run/update-requested: empty, or
//!                                "back" for the way to the earlier release (`way_back`).
//!                                A systemd watch (botkins-update.path) sees it and starts the
//!                                root job that installs the latest signed release.
//! one person's service           it starts `botkins update --apply` as that person, outside
//!                                the service's own group of processes, so the restart that
//!                                ends the service doesn't end the update.
//! ```
//!
//! Either way what gets installed is decided by [`crate::install`], not by the request: the latest
//! release from the project's own address (or the newest preview, with `updates.preview` on), checked
//! against its signed checksums. Nothing a phone, a bot or a setting says names a version or an address.
//!
//! How it ended is in `<install folder>/last-update.json`, which the install writes and the service
//! reads (`last`): after a restart on the new version, and also when the new version didn't stay up
//! and the old one was put back.

use std::{
    collections::BTreeMap,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bk_base::{Result, Value};
use tokio::task::JoinHandle;

use crate::{
    install::{Layout, Unsafe, asset_name, not_root_owned_words, read_last_update},
    manager::{Found, Scope},
};

pub use crate::install::REQUEST;

/// How long the root job has to take the request up, before the service says the install never started and takes the request back.
pub const STARTED: Duration = Duration::from_secs(2 * 60);
/// How long an install that started may take to say how it ended: three downloads of five minutes at most, and the watch on the new version.
pub const HEARD: Duration = Duration::from_secs(25 * 60);
/// How often the install's record is looked at while one is waited for.
pub const POLL: Duration = Duration::from_secs(2);

/// What is said where this copy is not installed as a service.
pub const NO_SERVICE: &str = "This computer runs Botkins from a terminal, not as a service, so it can't update itself. On the computer, run `botkins service install`, or `botkins update`.";
const BUILD_MISSING: &str = "This computer can't install this release by itself: it has no signed build for this system yet, or Botkins isn't installed as a service there. On the computer, `botkins update` says which.";
const NOT_FROM_RELEASE: &str = "This copy of Botkins wasn't installed from a release, so it doesn't update itself.";
/// What the two tools a bot has say of themselves.
pub const CHECK_WORDS: &str = "Check the version of Botkins on this host against the latest stable GitHub release.";
pub const INSTALL_WORDS: &str = "When the person asks to update Botkins, install its signed update. The service on this host restarts after this reply.";

/// How an install that didn't come off is told.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GiveUp {
    /// The state becomes an error with these words (and the log has them).
    Said(String),
    /// The same reason for the same release was said before, and nobody asked just now: the state
    /// is "a newer release is available, and it can be installed" again, with nothing said.
    Quiet,
}

/// What the update service reaches in the host around it.
pub trait UpdateHost: Send + Sync {
    /// The version this host runs.
    fn version(&self) -> String;
    /// `<data folder>/run`.
    fn run_dir(&self) -> PathBuf;
    /// The host's root folder: what a started install is told to use (`BOTKINS_DATA_DIR`).
    fn root(&self) -> PathBuf;
    fn log_info(&self, line: &str);
    fn log_error(&self, line: &str);
    /// The latest release the check found, if it has found one.
    fn latest(&self) -> Option<String>;
    /// An install ended badly before it began or before the new version ran.
    fn give_up(&self, how: GiveUp);
    /// The state changed: phones are told.
    fn changed(&self);
}

/// Starts a program outside this service's own process group.
pub trait Launch: Send + Sync {
    fn detached(&self, program: &str, args: &[String], env: &[(String, String)]) -> std::io::Result<()>;
}

/// The real thing: its own session, no input, no output.
pub struct Detached;

impl Launch for Detached {
    fn detached(&self, program: &str, args: &[String], env: &[(String, String)]) -> std::io::Result<()> {
        use std::os::unix::process::CommandExt;
        let mut command = std::process::Command::new(program);
        command
            .args(args)
            .env_clear()
            .envs(env.iter().cloned())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0);
        let mut child = command.spawn()?;
        // Nobody waits for it here: a thread does, so it doesn't stay a zombie, and the install goes on when this service ends.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

/// Finds the first folder an update by root would refuse.
pub type Folder = Arc<dyn Fn(&Path) -> Option<Unsafe> + Send + Sync>;

/// What the update service is told when it is made.
pub struct Setup {
    /// This copy's program and the words before `update`: `["/opt/botkins/current/bin/botkins"]`.
    pub command: Vec<String>,
    pub layout: Option<Layout>,
    /// `linux` or `darwin`.
    pub platform: String,
    /// `x64` or `arm64`.
    pub arch: String,
    pub env: BTreeMap<String, String>,
    pub host: Arc<dyn UpdateHost>,
    pub launch: Arc<dyn Launch>,
    /// The installed service, if there is one.
    pub found: Arc<dyn Fn() -> Option<Found> + Send + Sync>,
    /// The first folder an update by root would refuse (`install::not_root_owned`).
    pub folder: Folder,
    /// How the last install ended (`install::read_last_update` of the install folder).
    pub last: Option<Arc<dyn Fn() -> Option<Value> + Send + Sync>>,
    pub poll: Duration,
    pub started: Duration,
    pub heard: Duration,
}

impl Setup {
    /// The usual times and the real readers.
    pub fn new(
        command: Vec<String>,
        layout: Option<Layout>,
        platform: &str,
        arch: &str,
        env: BTreeMap<String, String>,
        host: Arc<dyn UpdateHost>,
        found: Arc<dyn Fn() -> Option<Found> + Send + Sync>,
    ) -> Self {
        Self {
            command,
            layout,
            platform: platform.to_owned(),
            arch: arch.to_owned(),
            env,
            host,
            launch: Arc::new(Detached),
            found,
            folder: Arc::new(|path| crate::install::not_root_owned(path, Path::new("/"))),
            last: None,
            poll: POLL,
            started: STARTED,
            heard: HEARD,
        }
    }
}

/// The update service of a terminal host: what `bk_care::updates::Updater` is given. Its parts:
/// [`TerminalUpdates::linux`] (`linux` of the options), [`TerminalUpdates::asset`] (`linuxAsset`),
/// [`TerminalUpdates::unit_available`] (`linuxUnitAvailable`, which also says what `unitMissing` is
/// now), [`TerminalUpdates::cannot_install`], [`TerminalUpdates::restart`], [`TerminalUpdates::last`]
/// and [`TerminalUpdates::notify`]. `stage` does nothing here.
pub struct TerminalUpdates {
    set: Setup,
    /// The last failure that was said: (version, message).
    told: Mutex<Option<(Option<String>, String)>>,
    watchers: Mutex<Vec<JoinHandle<()>>>,
}

impl TerminalUpdates {
    pub fn new(set: Setup) -> Self {
        let this = Self { set, told: Mutex::new(None), watchers: Mutex::new(Vec::new()) };
        // What the install that brought this version had to say, for whoever reads the log.
        if let Some(brought) = this.last()
            && brought.get("ok").and_then(Value::as_bool) == Some(true)
            && let Some(message) = brought.get("message").and_then(Value::as_str).filter(|message| !message.is_empty())
        {
            let to = brought.get("to").and_then(Value::as_str).unwrap_or("");
            this.set.host.log_info(&format!("The update to Botkins {to} went well, with this to know: {message}"));
        }
        this
    }

    /// A copy installed from a tarball, which is what the terminal host is on every system.
    pub fn linux(&self) -> bool {
        self.set.layout.is_some()
    }

    /// The tarball a version comes in on this system.
    pub fn asset(&self, version: &str) -> Result<String> {
        asset_name(version, &self.set.platform, &self.set.arch)
    }

    /// What is said when this copy can't install: a container is replaced, not updated from inside
    /// (its image is named, so the person knows what to pull).
    pub fn cannot_install(&self) -> String {
        if self.set.layout.is_some() {
            return BUILD_MISSING.to_owned();
        }
        match self.set.env.get("BOTKINS_IMAGE").filter(|image| !image.is_empty()) {
            Some(image) => format!(
                "This Botkins runs from a Docker image, which is replaced, not updated from inside. On the computer, pull the new image ({image}) and start the container again."
            ),
            None => NOT_FROM_RELEASE.to_owned(),
        }
    }

    /// Installing by itself is a choice only where this copy can install at all.
    pub fn auto_choice(&self) -> bool {
        self.set.layout.is_some()
    }

    /// Whether an update can be asked for, and what to say when it can't.
    ///
    /// The whole computer's service is updated by root, and root installs nothing into a folder
    /// somebody else can write to. That is known now, so it is said now, to whoever looks (a phone
    /// too), and no request is left for a job that would only refuse it.
    pub fn unit_available(&self) -> (bool, String) {
        let found = (self.set.found)();
        let unsafe_folder = match (&self.set.layout, &found) {
            (Some(layout), Some(found)) if found.scope == Scope::System => {
                (self.set.folder)(&layout.install_root).map(|bad| not_root_owned_words(&bad, &layout.install_root.to_string_lossy()))
            }
            _ => None,
        };
        let words = unsafe_folder.clone().unwrap_or_else(|| NO_SERVICE.to_owned());
        (found.is_some() && unsafe_folder.is_none(), words)
    }

    /// How the last install ended.
    pub fn last(&self) -> Option<Value> {
        match (&self.set.last, &self.set.layout) {
            (Some(read), _) => read(),
            (None, Some(layout)) => read_last_update(&layout.install_root),
            (None, None) => None,
        }
    }

    /// A newer release is there, for the log; the owner's phones are told by the link.
    pub fn notify(&self, version: &str) {
        self.set.host.log_info(&format!(
            "Botkins {version} is available (this is {}). Install it with `botkins update`, or from a paired phone.",
            self.set.host.version()
        ));
    }

    /// Asks for the install, and watches for how it ends. Must be called inside the runtime.
    ///
    /// An install that works restarts this service, and the next one reads how it ended. One that
    /// fails before that leaves this service running: it hears of it here, and says so.
    /// `back` asks for the earlier release in this one's place. Which that is, the install finds itself.
    pub fn restart(self: &Arc<Self>, unasked: bool, back: bool) -> std::result::Result<(), String> {
        let scope = (self.set.found)().map(|found| found.scope);
        let before = self.last().and_then(|record| record.get("at").and_then(Value::as_str).map(str::to_owned));
        let request = self.set.host.run_dir().join(REQUEST);
        // The whole computer's service leaves a request for the root job; anyone else's starts the install itself.
        let asked = scope == Some(Scope::System) && self.set.platform != "darwin";
        self.set.host.log_info(if back { "Going back to the earlier release was asked for." } else { "An update was asked for." });
        if asked {
            // Never through a link: the folder is the service's own, and a bot's tool may have put one here.
            std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .custom_flags(libc::O_NOFOLLOW)
                .mode(0o600)
                .open(&request)
                .and_then(|mut file| std::io::Write::write_all(&mut file, if back { b"back\n" } else { b"" }))
                .map_err(|error| error.to_string())?;
        } else {
            // Its own session, so the service's restart leaves it running; systemd-run where there is one, so the unit's own cleanup does too.
            let mut words = self.set.command.clone();
            words.extend(["update".to_owned(), "--apply".to_owned()]);
            words.extend(back.then(|| "--back".to_owned()));
            let (program, args) = if self.set.platform == "darwin" {
                (words[0].clone(), words[1..].to_vec())
            } else {
                let mut args: Vec<String> = ["--user", "--collect", "--unit=botkins-update"].map(str::to_owned).to_vec();
                args.extend(words);
                ("systemd-run".to_owned(), args)
            };
            let mut env: Vec<(String, String)> = self.set.env.iter().map(|(name, value)| (name.clone(), value.clone())).collect();
            env.retain(|(name, _)| name != "BOTKINS_DATA_DIR");
            env.push(("BOTKINS_DATA_DIR".into(), self.set.host.root().to_string_lossy().into_owned()));
            self.set.launch.detached(&program, &args, &env).map_err(|error| error.to_string())?;
        }
        let this = self.clone();
        let handle = tokio::spawn(async move { this.watch(unasked, asked, before, request).await });
        if let Ok(mut watchers) = self.watchers.lock() {
            watchers.retain(|watcher| !watcher.is_finished());
            watchers.push(handle);
        }
        Ok(())
    }

    async fn watch(self: Arc<Self>, unasked: bool, asked: bool, before: Option<String>, request: PathBuf) {
        let started = Instant::now();
        loop {
            tokio::time::sleep(self.set.poll).await;
            if let Some(record) = self.last() {
                let at = record.get("at").and_then(Value::as_str).map(str::to_owned);
                if at != before {
                    // An install that went well may still have something to say (service files that could not be written).
                    if record.get("ok").and_then(Value::as_bool) == Some(true) {
                        if let Some(message) = record.get("message").and_then(Value::as_str).filter(|message| !message.is_empty()) {
                            self.set.host.log_info(&format!("Update: {message}"));
                        }
                    } else {
                        let message = record
                            .get("message")
                            .and_then(Value::as_str)
                            .filter(|message| !message.is_empty())
                            .unwrap_or("The update could not be installed.")
                            .to_owned();
                        self.give_up(unasked, message);
                    }
                    return;
                }
            }
            let waited = started.elapsed();
            // The root job takes the request away as its first act. Still there after a while: no job
            // came for it. It is taken back, so a watch that starts later doesn't install unasked.
            if asked && std::fs::symlink_metadata(&request).is_ok() && waited >= self.set.started {
                let _ = std::fs::remove_file(&request);
                self.give_up(unasked, "The update did not start: this computer's update job did not take the request. On the computer, `botkins doctor` and `botkins update` say why.".to_owned());
                return;
            }
            if waited >= self.set.heard {
                self.give_up(unasked, "The update started and did not say how it ended. On the computer, `botkins update` says where it stands.".to_owned());
                return;
            }
        }
    }

    /// One notice for one cause. With installing by itself switched on, an install that fails before
    /// the new version ever runs is tried again at each check, and a fault that doesn't go away (a
    /// tool that is missing) would be said again every few hours. So the same reason for the same
    /// release is said once. After that an install nobody asked for ends quietly: there is still a
    /// newer release, and the record still holds the reason for whoever looks. One a person asked
    /// for is always answered.
    fn give_up(&self, unasked: bool, message: String) {
        let latest = self.set.host.latest();
        let again = {
            let Ok(mut told) = self.told.lock() else { return };
            let again = unasked && told.as_ref().is_some_and(|(version, said)| *version == latest && *said == message);
            *told = Some((latest, message.clone()));
            again
        };
        if again {
            self.set.host.give_up(GiveUp::Quiet);
        } else {
            self.set.host.log_error(&format!("Update: {message}"));
            self.set.host.give_up(GiveUp::Said(message));
        }
        self.set.host.changed();
    }

    /// Ends every watch (the host is stopping).
    pub fn stop(&self) {
        if let Ok(mut watchers) = self.watchers.lock() {
            for watcher in watchers.drain(..) {
                watcher.abort();
            }
        }
    }
}
