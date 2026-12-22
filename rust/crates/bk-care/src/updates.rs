//! The update service: what a window or a paired phone is shown of updates ("app-update-v1"), the
//! check against the latest stable release, and the install when the person (or a bot they asked)
//! says so, or by itself when they chose that. Follows `AppUpdates` of updates.mjs.
//!
//! What only the desktop shell can do (staging the signed download, restarting into it) is behind
//! [`Updater`]. Nothing here takes a version, an address or a channel from a caller: what is
//! installed is the latest signed release, and nothing else.

use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, refuse};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::{sync::watch, task::JoinHandle};

use crate::{release::Release, version::greater};

/// Why a stage or a restart failed: the error's code when it has one, and its words. Words that
/// name paths or headers are never shown, so a platform says what to show in `install_failure`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InstallError {
    pub code: Option<String>,
    pub message: String,
}

impl InstallError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { code: None, message: message.into() }
    }

    pub fn coded(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: Some(code.into()), message: message.into() }
    }
}

/// The choice to install a new release without being asked, on hosts that have it.
pub trait AutoChoice: Send + Sync {
    fn get(&self) -> bool;
    fn set(&self, on: bool);
}

/// What differs between the copies of Botkins that can update.
pub trait Updater: Send + Sync + 'static {
    /// The latest stable release, or what to say of why it could not be found.
    fn latest(&self) -> BoxFuture<Result<Release, String>>;
    /// Gets the signed download ready.
    fn stage(&self, _version: &str) -> BoxFuture<Result<(), InstallError>> {
        Box::pin(async { Ok(()) })
    }
    /// Starts the install that replaces this program. `unasked` is true when the host chose to.
    fn restart(&self, unasked: bool) -> BoxFuture<Result<(), InstallError>>;
    /// Whether what a copy installed from a tarball needs to update itself is set up.
    fn linux_unit_available(&self) -> BoxFuture<bool> {
        Box::pin(async { true })
    }
    /// Why this copy can't be updated in place (App Translocation, a bundle that can't be written), if so.
    fn install_blocker(&self) -> BoxFuture<Option<String>> {
        Box::pin(async { None })
    }
    /// What to tell of a failed install, when the platform knows the cause. Nothing: the general sentence.
    fn install_failure(&self, _error: &InstallError) -> Option<String> {
        None
    }
    /// A newer version was found, for the first time.
    fn notify(&self, _version: &str) {}
    /// The name of the tarball a copy installed from one updates to.
    fn linux_asset(&self, version: &str, arch: &str) -> String {
        format!("botkins-desktop-{version}{}.tar.gz", if arch == "arm64" { "-arm64" } else { "" })
    }
    /// True when no turn is under way: an install the host starts by itself waits for that.
    fn idle(&self) -> bool {
        true
    }
    /// How the last install ended (`{ at, from, to, ok, message?, back? }`), read from where the
    /// install job wrote it, so it is still there after the restart.
    fn last(&self) -> Option<Value> {
        None
    }
    fn log(&self, _line: &str) {}
    /// What this platform changes of how updates behave: its words, and which copy it is.
    fn configure(&self, _options: &mut UpdateOptions) {}
    /// True for a platform that looks for updates in a trial too: one that was handed a feed of its own.
    fn in_trial(&self) -> bool {
        false
    }
}

/// How the bots' two tools describe themselves.
#[derive(Clone, Debug)]
pub struct Words {
    pub check: String,
    pub install: String,
}

impl Default for Words {
    fn default() -> Self {
        Self {
            check: "Check the installed Botkins desktop version against the latest stable GitHub release.".into(),
            install: "When the person asks to update Botkins, download its signed update and restart the app after this reply.".into(),
        }
    }
}

/// What a copy is, and how it behaves.
#[derive(Clone)]
pub struct UpdateOptions {
    pub current: String,
    pub mac: bool,
    pub linux: bool,
    pub arch: String,
    /// What to say when the tarball is there and the updater isn't set up.
    pub unit_missing: String,
    /// What to say when asked to install and this copy can't. The desktop app's own words when left out.
    pub cannot_install: Option<String>,
    pub auto: Option<Arc<dyn AutoChoice>>,
    pub auto_poll: Duration,
    /// Whether no turn is under way, when whoever builds the service can tell. [`Updater::idle`] is asked besides.
    pub idle: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub words: Words,
}

impl UpdateOptions {
    pub fn new(current: impl Into<String>, arch: impl Into<String>) -> Self {
        Self {
            current: current.into(),
            mac: false,
            linux: false,
            arch: arch.into(),
            unit_missing: "Linux updates need the Botkins systemd updater unit.".into(),
            cannot_install: None,
            auto: None,
            auto_poll: Duration::from_secs(5),
            idle: None,
            words: Words::default(),
        }
    }
}

type Watcher = Arc<dyn Fn(&str) + Send + Sync>;
type Shared = watch::Receiver<Option<Result<Map>>>;

pub struct AppUpdates {
    updater: Arc<dyn Updater>,
    options: UpdateOptions,
    state: Mutex<Map>,
    unit_missing: Mutex<String>,
    watchers: Mutex<Vec<(u64, Watcher)>>,
    checking: Mutex<Option<Shared>>,
    installing: Mutex<Option<Shared>>,
    announced: Mutex<Option<String>>,
    skipped: Mutex<Option<String>>,
    auto_task: Mutex<Option<JoinHandle<()>>>,
}

fn idle_state(current: &str) -> Map {
    let mut state = Map::new();
    state.put("status", "idle");
    state.put("current", current);
    state.put("canInstall", false);
    state
}

impl AppUpdates {
    pub fn new(updater: Arc<dyn Updater>, options: UpdateOptions) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(idle_state(&options.current)),
            unit_missing: Mutex::new(options.unit_missing.clone()),
            updater,
            options,
            watchers: Mutex::new(Vec::new()),
            checking: Mutex::new(None),
            installing: Mutex::new(None),
            announced: Mutex::new(None),
            skipped: Mutex::new(None),
            auto_task: Mutex::new(None),
        })
    }

    pub fn options(&self) -> &UpdateOptions {
        &self.options
    }

    /// The state as it is: `{ status, current, canInstall, latest?, installer?, message? }`.
    pub fn state(&self) -> Value {
        Value::Object(self.state.lock().clone())
    }

    fn status_is(&self, status: &str) -> bool {
        self.state.lock().text("status") == Some(status)
    }

    /// What the tarball's updater is missing may be known only at the check: the platform says it then.
    pub fn set_unit_missing(&self, words: &str) {
        *self.unit_missing.lock() = words.to_owned();
    }

    /// What a window or a paired phone is shown: the state, with `auto` on a host that can install
    /// by itself and `last` when an install has ended here before.
    pub fn status(&self) -> Value {
        let mut status = self.state.lock().clone();
        let last = self.last_install();
        if let Some(auto) = &self.options.auto {
            status.put("auto", auto.get());
        }
        if let Some(Value::Object(mut last)) = last {
            // What a window or a phone is shown of the record is what the contract names; `back` is this computer's own.
            last.drop_field("back");
            status.put("last", Value::Object(last));
        }
        Value::Object(status)
    }

    /// How the last install ended, while it still says something about the copy that runs: an
    /// install that worked brought this version, one that failed left this version.
    pub fn last_install(&self) -> Option<Value> {
        let last = self.updater.last().filter(|last| !last.is_null())?;
        let version = if bk_base::json::truthy(last.at("ok")) { last.at("to") } else { last.at("from") };
        (version.as_str() == Some(self.options.current.as_str())).then_some(last)
    }

    /// Whether anyone is told of newer releases.
    pub fn watched(&self) -> bool {
        !self.watchers.lock().is_empty()
    }

    /// `listener(version)` each time a check finds a version newer than any it found before.
    /// Returns what stops it.
    pub fn on_available(self: &Arc<Self>, listener: impl Fn(&str) + Send + Sync + 'static) -> impl FnOnce() {
        let id = self.watchers.lock().last().map_or(1, |(id, _)| id + 1);
        self.watchers.lock().push((id, Arc::new(listener)));
        let this = self.clone();
        move || this.watchers.lock().retain(|(held, _)| *held != id)
    }

    /// Switches installing by itself on or off. Refused on a host that has no such choice.
    pub fn set_auto(self: &Arc<Self>, on: &Value) -> Result<Value> {
        let Some(auto) = &self.options.auto else {
            refuse!("This computer doesn't install updates by itself. Install one when you choose to.");
        };
        let Some(on) = on.as_bool() else { refuse!("Say on or off.") };
        auto.set(on);
        if on {
            self.auto_install();
            if ["idle", "current", "error"].iter().any(|status| self.status_is(status)) {
                let this = self.clone();
                tokio::spawn(async move {
                    let _ = this.check().await;
                });
            }
        } else {
            self.stop_auto();
        }
        Ok(self.status())
    }

    /// With the choice on and a newer release this copy can install: installs it once no turn is
    /// under way. A turn that is running is never cut short for an update nobody asked for just now.
    pub fn auto_install(self: &Arc<Self>) {
        let Some(auto) = &self.options.auto else { return };
        let offered = |this: &Self| this.status_is("available") && this.state.lock().yes("canInstall");
        if self.auto_task.lock().is_some() || !auto.get() || !offered(self) {
            return;
        }
        // A release that was tried and didn't stay up is not tried again by itself: without this, a
        // bad release would be installed, put back and installed again for as long as it is the
        // latest. Only that speaks against a release. An install that failed before the new version
        // ever ran says nothing about it, and is tried again at the next check.
        if let Some(last) = self.last_install()
            && !bk_base::json::truthy(last.at("ok"))
            && last.yes("back")
            && last.text("to") == self.state.lock().text("latest")
        {
            let to = last.text("to").unwrap_or_default().to_owned();
            if self.skipped.lock().as_deref() != Some(to.as_str()) {
                self.updater.log(&format!(
                    "Botkins {to} was tried and put back, so it is not installed by itself again. Install it with `botkins update` when you choose to."
                ));
            }
            *self.skipped.lock() = Some(to);
            return;
        }
        let this = self.clone();
        let poll = self.options.auto_poll;
        *self.auto_task.lock() = Some(tokio::spawn(async move {
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + poll, poll);
            loop {
                ticks.tick().await;
                this.attempt();
            }
        }));
        self.attempt();
    }

    fn attempt(self: &Arc<Self>) {
        let Some(auto) = &self.options.auto else { return };
        let offered = self.status_is("available") && self.state.lock().yes("canInstall");
        if !auto.get() || !offered {
            return self.stop_auto();
        }
        if !self.idle() {
            return;
        }
        self.stop_auto();
        let latest = self.state.lock().text("latest").unwrap_or_default().to_owned();
        self.updater.log(&format!("Installing Botkins {latest} by itself (updates.auto is on)."));
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.install(None, true).await {
                this.updater.log(&format!("The update was not installed: {}", error.message()));
            }
        });
    }

    fn idle(&self) -> bool {
        self.options.idle.as_ref().is_none_or(|idle| idle()) && self.updater.idle()
    }

    pub fn stop_auto(&self) {
        if let Some(task) = self.auto_task.lock().take() {
            task.abort();
        }
    }

    /// Looks for a newer release. Callers that come while one is under way share its answer.
    pub async fn check(self: &Arc<Self>) -> Result<Value> {
        if self.installing.lock().is_some() || self.status_is("restarting") {
            return Ok(self.state());
        }
        self.look().await
    }

    /// The look itself, which an install under way makes for itself (a check asked for meanwhile gets the state as it is).
    async fn look(self: &Arc<Self>) -> Result<Value> {
        let mut shared = {
            let mut checking = self.checking.lock();
            match &*checking {
                Some(shared) => shared.clone(),
                None => {
                    let (send, receive) = watch::channel(None);
                    *checking = Some(receive.clone());
                    let this = self.clone();
                    tokio::spawn(async move {
                        let found = this.discover().await;
                        *this.checking.lock() = None;
                        let _ = send.send(Some(found));
                    });
                    receive
                }
            }
        };
        wait_for(&mut shared).await.map(Value::Object)
    }

    async fn discover(self: &Arc<Self>) -> Result<Map> {
        let mut checking = idle_state(&self.options.current);
        checking.put("status", "checking");
        *self.state.lock() = checking;
        match self.find().await {
            Ok(state) => {
                self.auto_install();
                Ok(state)
            }
            Err(message) => {
                let mut state = idle_state(&self.options.current);
                state.put("status", "error");
                state.put("message", message.as_str());
                *self.state.lock() = state;
                Err(Error::new(message))
            }
        }
    }

    async fn find(self: &Arc<Self>) -> Result<Map, String> {
        let options = &self.options;
        let Release { version, assets } = self.updater.latest().await?;
        let newer = greater(&version, &options.current)?;
        let has = |name: &str| assets.iter().any(|asset| asset == name);
        let mac_compatible = [options.arch.as_str(), "universal"].iter().any(|arch| has(&format!("Botkins-{version}-{arch}-mac.zip"))) && has("latest-mac.yml");
        let mac_blocker = if options.mac && newer && mac_compatible { self.updater.install_blocker().await.filter(|words| !words.is_empty()) } else { None };
        let linux_compatible = has(&self.updater.linux_asset(&version, &options.arch));
        let unit_ready = if options.linux { self.updater.linux_unit_available().await } else { false };
        let mut state = Map::new();
        state.put("status", if newer { "available" } else { "current" });
        state.put("current", options.current.as_str());
        state.put("latest", version.as_str());
        state.put("canInstall", newer && ((options.mac && mac_compatible && mac_blocker.is_none()) || (options.linux && linux_compatible && unit_ready)));
        if options.linux && linux_compatible {
            state.put("installer", "linux-tarball");
        }
        if let Some(blocker) = &mac_blocker {
            state.put("message", blocker.as_str());
        }
        if options.linux && newer && linux_compatible && !unit_ready {
            state.put("message", self.unit_missing.lock().as_str());
        }
        *self.state.lock() = state.clone();
        if newer && self.announced.lock().as_deref() != Some(version.as_str()) {
            *self.announced.lock() = Some(version.clone());
            self.updater.notify(&version);
            // Whoever else wants to hear (the phone link tells the paired phones). One that fails stops nothing.
            let watchers: Vec<Watcher> = self.watchers.lock().iter().map(|(_, watcher)| watcher.clone()).collect();
            for watcher in watchers {
                if let Err(panic) = catch_unwind(AssertUnwindSafe(|| watcher(&version))) {
                    let said =
                        panic.downcast_ref::<String>().cloned().or_else(|| panic.downcast_ref::<&str>().map(|said| (*said).to_owned())).unwrap_or_default();
                    self.updater.log(&format!("Update notice: {said}"));
                }
            }
        }
        Ok(state)
    }

    /// Installs the latest release. `after_turn` is what the restart waits for (a bot's turn that
    /// asked, a reply on its way to a phone). `unasked` is true for an install the host starts by
    /// itself: it is given up, and tried again later, when a turn has started by the time the
    /// restart would be asked for.
    pub async fn install(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>, unasked: bool) -> Result<Value> {
        if self.status_is("restarting") {
            return Ok(self.state());
        }
        let mut shared = {
            let mut installing = self.installing.lock();
            match &*installing {
                Some(shared) => shared.clone(),
                None => {
                    let (send, receive) = watch::channel(None);
                    *installing = Some(receive.clone());
                    let this = self.clone();
                    // The check starts at once, as the caller's turn goes on.
                    tokio::spawn(async move {
                        let installed = this.run_install(after_turn, unasked).await;
                        *this.installing.lock() = None;
                        let _ = send.send(Some(installed));
                    });
                    receive
                }
            }
        };
        wait_for(&mut shared).await.map(Value::Object)
    }

    async fn run_install(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>, unasked: bool) -> Result<Map> {
        let Value::Object(mut info) = self.look().await? else { refuse!("The update service gave no answer.") };
        if info.text("status") == Some("current") {
            return Ok(info);
        }
        // The reason the check itself found, when it found one, is the one to say.
        if !info.yes("canInstall") {
            let words = info.text("message").map(str::to_owned).or_else(|| self.options.cannot_install.clone()).unwrap_or_else(|| {
                if self.options.linux {
                    "Linux tarball updates need a matching signed build and the Botkins systemd updater helper. Open GitHub Releases to see its downloads."
                        .into()
                } else {
                    "This release has no compatible in-app installer for this copy. Open GitHub Releases to see its downloads.".into()
                }
            });
            return Err(Error::new(words));
        }
        let latest = info.text("latest").unwrap_or_default().to_owned();
        let mut downloading = info.clone();
        downloading.put("status", "downloading");
        downloading.put("canInstall", false);
        *self.state.lock() = downloading;
        if let Err(error) = self.updater.stage(&latest).await {
            self.failed_install(&error);
            let message = self.state.lock().text("message").unwrap_or_default().to_owned();
            return Err(Error::new(message));
        }
        let mut restarting = info.clone();
        restarting.put("status", "restarting");
        restarting.put("canInstall", false);
        *self.state.lock() = restarting.clone();
        // Give the tool's turn time to save its reply before the native updater closes the app.
        let this = self.clone();
        tokio::spawn(async move {
            if let Some(after_turn) = after_turn {
                after_turn.await;
            }
            tokio::task::yield_now().await;
            // Looked at again at the last moment: the check and the staging above take time, and a
            // turn that began meanwhile is not cut short for an update nobody asked for just now.
            if unasked && (!this.options.auto.as_ref().is_some_and(|auto| auto.get()) || !this.idle()) {
                *this.state.lock() = std::mem::take(&mut info);
                return this.auto_install();
            }
            if let Err(error) = this.updater.restart(unasked).await {
                this.failed_install(&error);
            }
        });
        Ok(restarting)
    }

    /// The install did not go: the state says so, in words that name no path and no header.
    pub fn failed_install(&self, error: &InstallError) {
        let words = self
            .updater
            .install_failure(error)
            .unwrap_or_else(|| "The update could not be installed. Check your connection and GitHub access, then try again.".into());
        let mut state = self.state.lock();
        state.put("status", "error");
        state.put("canInstall", false);
        state.put("message", words);
    }

    /// An install that was given up without a word: the update is offered again.
    pub fn offer_again(&self) {
        let mut state = self.state.lock();
        state.put("status", "available");
        state.put("canInstall", true);
        state.shift_remove("message");
    }

    /// The state as a person is told of an install that is on its way.
    pub fn is_restarting(&self) -> bool {
        self.status_is("restarting")
    }

    /// For a tool of a bot: the words that describe its two tools.
    pub fn words(&self) -> &Words {
        &self.options.words
    }

    /// A quick check that nobody holds a timer: for tests and for the host's own health.
    pub fn has_timers(&self) -> bool {
        self.auto_task.lock().is_some()
    }

    /// The first state a window is shown, for a copy that never looks for updates.
    pub fn idle_status(current: &str) -> Value {
        json!({"status": "idle", "current": current, "canInstall": false})
    }
}

async fn wait_for(shared: &mut Shared) -> Result<Map> {
    match shared.wait_for(|answer| answer.is_some()).await {
        Ok(answer) => answer.clone().unwrap_or_else(|| Err(Error::system("no answer"))),
        Err(_) => Err(Error::new("The update service stopped before it answered.")),
    }
}

impl Drop for AppUpdates {
    fn drop(&mut self) {
        if let Some(task) = self.auto_task.get_mut().take() {
            task.abort();
        }
    }
}
