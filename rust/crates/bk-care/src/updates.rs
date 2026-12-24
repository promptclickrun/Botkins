//! The update service: what a window or a paired phone is shown of updates ("app-update-v1"), the
//! check against the latest stable release (and, when the person switched preview builds on, the
//! newest preview), and the install when the person (or a bot they asked) says so, or by itself when
//! they chose that. Follows `AppUpdates` of updates.mjs.
//!
//! What only the desktop shell can do (staging the signed download, restarting into it) is behind
//! [`Updater`]. Nothing here takes a version, an address or a channel from a caller: what is
//! installed is the latest signed release (or preview), or the one release that
//! [`preview::way_back`] names, and nothing else.

use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, refuse};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::{sync::watch, task::JoinHandle};

use crate::{
    moved,
    preview::{self, Files, Newest, go_back_warning, is_javascript, is_preview, on_preview, release_url, way_back, with_preview},
    release::{Release, named_release},
    version::greater,
    web::Net,
};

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

    /// A failure whose words are the person's to read as they are.
    pub fn said(message: impl Into<String>) -> Self {
        Self::coded(SAID, message)
    }
}

const SAID: &str = "SAID";

/// A choice of the person's that is kept somewhere: to install a new release without being asked,
/// on hosts that have it, and to take preview builds, on copies that can.
pub trait AutoChoice: Send + Sync {
    fn get(&self) -> bool;
    fn set(&self, on: bool);
}

/// An install that needs a newer updater than the one that came with the earliest releases (the
/// Linux desktop app's, which an administrator installs apart).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// To a preview, or from one with a preview's own name.
    Preview,
    /// To an earlier release.
    Back,
}

/// The install that replaces this program.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Restart {
    /// The host chose to: nobody asked just now.
    pub unasked: bool,
    pub version: String,
    /// To the release [`preview::way_back`] names, which is the older version.
    pub back: bool,
    /// The updater that this install needs, when it isn't the plain one.
    pub kind: Option<Kind>,
}

/// What differs between the copies of Botkins that can update.
pub trait Updater: Send + Sync + 'static {
    /// The latest stable release, or what to say of why it could not be found.
    fn latest(&self) -> BoxFuture<Result<Release, String>>;
    /// The newest preview newer than `after` that holds what `files` names. Only asked with the
    /// person's switch on.
    fn previews(&self, after: String, files: Files) -> BoxFuture<Result<Newest, String>> {
        Box::pin(async move { preview::preview_release(&Net::new(), None, &after, &files).await.map_err(|cause| cause.message()) })
    }
    /// The release of that version, with its files: the one to go back to, when it isn't the latest.
    fn named(&self, version: String, mac: bool) -> BoxFuture<Result<Release, String>> {
        Box::pin(async move { named_release(&Net::new(), &version, mac).await.map_err(|cause| cause.message()) })
    }
    /// Gets the signed download ready. `back` is true for the earlier release that takes this one's place.
    fn stage(&self, _version: &str, _back: bool) -> BoxFuture<Result<(), InstallError>> {
        Box::pin(async { Ok(()) })
    }
    /// Starts the install that replaces this program.
    fn restart(&self, restart: Restart) -> BoxFuture<Result<(), InstallError>>;
    /// Whether what a copy installed from a tarball needs to update itself is set up.
    fn linux_unit_available(&self, _kind: Option<Kind>) -> BoxFuture<bool> {
        Box::pin(async { true })
    }
    /// What to say when the updater that a [`Kind`] of install needs isn't there, when the platform knows more than
    /// [`UpdateOptions::preview_unit_missing`] does.
    fn newer_unit(&self) -> Option<String> {
        None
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
    /// The "Preview builds" switch, on copies that can take one. Without it, no status names it.
    pub preview: Option<Arc<dyn AutoChoice>>,
    /// What a preview must hold to be a build for this copy, when it isn't what the copy installs by itself.
    pub files: Option<Files>,
    /// Saves a copy of the data before the first preview goes on, and says where: (from, to).
    pub backup: Option<Backup>,
    /// Where the last such copy is.
    pub backup_path: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    /// What to say when a Linux updater is too old to install a preview or go back.
    pub preview_unit_missing: Option<String>,
    /// The oldest stable release that is known to open this build's data ([`preview::OPENS_BACK_TO`]).
    pub opens_back_to: Option<String>,
    /// Whoever does the install switches installing by itself off for a way back that needs it, and on
    /// again when it doesn't go: it outlives this host, which is ended on the way.
    pub installer_stays: bool,
    /// The data folder, for where the data came from and the copy made of it then ([`moved`]).
    pub data: Option<PathBuf>,
}

/// Saves a copy of the data before the first preview goes on: (from, to) → the folder it is in.
pub type Backup = Arc<dyn Fn(String, String) -> BoxFuture<Result<PathBuf>> + Send + Sync>;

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
            preview: None,
            files: None,
            backup: None,
            backup_path: None,
            preview_unit_missing: None,
            opens_back_to: preview::OPENS_BACK_TO.map(str::to_owned),
            installer_stays: false,
            data: None,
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
    /// The copy of the data made for a preview that hasn't run yet.
    saved: Mutex<Option<PathBuf>>,
    /// The latest stable release, as the last check that found one was told.
    stable: Mutex<Option<String>>,
    /// The earlier release to go back to, once it was asked about: what a release holds doesn't change.
    earlier: Mutex<Option<Release>>,
    /// Installing by itself was switched off for a way back that is under way.
    stays: Mutex<bool>,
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
        let this = Arc::new(Self {
            state: Mutex::new(idle_state(&options.current)),
            unit_missing: Mutex::new(options.unit_missing.clone()),
            updater,
            options,
            watchers: Mutex::new(Vec::new()),
            checking: Mutex::new(None),
            installing: Mutex::new(None),
            announced: Mutex::new(None),
            skipped: Mutex::new(None),
            saved: Mutex::new(None),
            stable: Mutex::new(None),
            earlier: Mutex::new(None),
            stays: Mutex::new(false),
            auto_task: Mutex::new(None),
        });
        this.as_it_was();
        this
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
    /// by itself, `preview` on one that can take preview builds, where the last copy of the data is and
    /// how the one of this move goes, and `last` when an install has ended here before.
    pub fn status(&self) -> Value {
        let mut status = self.state.lock().clone();
        let last = self.last_install();
        if let Some(auto) = &self.options.auto {
            status.put("auto", auto.get());
        }
        if self.options.preview.is_some() {
            status.put("preview", self.wants_preview());
        }
        if let Some(backup) = self.backup_path() {
            status.put("backup", backup);
        }
        if let Some(copy) = self.options.data.as_deref().and_then(moved::shown) {
            status.put("dataCopy", copy);
        }
        if let Some(Value::Object(mut last)) = last {
            // What a window or a phone is shown of the record is what the contract names; `back` is this computer's own.
            last.drop_field("back");
            status.put("last", Value::Object(last));
        }
        Value::Object(status)
    }

    /// Whether a version is a preview, as the last check says. Nothing is known before the first.
    fn on_preview(&self, version: &str) -> bool {
        is_preview(version) || self.stable.lock().as_deref().is_some_and(|stable| on_preview(version, stable))
    }

    /// The person has read that no copy of the data could be made, and doesn't want to hear it again.
    pub fn dismiss_copy(&self) -> Result<Value> {
        if let Some(data) = &self.options.data {
            moved::dismiss(data)?;
        }
        Ok(self.status())
    }

    fn wants_preview(&self) -> bool {
        self.options.preview.as_ref().is_some_and(|preview| preview.get())
    }

    fn backup_path(&self) -> Option<String> {
        self.options.backup_path.as_ref().and_then(|path| path()).filter(|path| !path.is_empty())
    }

    /// Switches preview builds on or off, and looks again at once. Refused on a copy that takes none.
    pub fn set_preview(self: &Arc<Self>, on: &Value) -> Result<Value> {
        let Some(preview) = &self.options.preview else { refuse!("This copy of Botkins doesn't take preview builds.") };
        let Some(on) = on.as_bool() else { refuse!("Say on or off.") };
        preview.set(on);
        self.look_again();
        Ok(self.status())
    }

    /// The switch was changed: what was found answers the old choice.
    pub fn look_again(self: &Arc<Self>) {
        if self.installing.lock().is_some() || self.status_is("restarting") {
            return;
        }
        self.stop_auto();
        self.look_soon();
    }

    /// Starts a check, unless one is under way. Whoever asked is shown at once that it is being looked at.
    fn look_soon(self: &Arc<Self>) {
        if self.checking.lock().is_none() {
            *self.state.lock() = self.checking_state();
        }
        let this = self.clone();
        tokio::spawn(async move {
            let _ = this.check().await;
        });
    }

    fn checking_state(&self) -> Map {
        let mut state = idle_state(&self.options.current);
        state.put("status", "checking");
        state
    }

    /// Before the first preview goes on: a copy of the data, or no preview.
    async fn save_first(&self, to: &str) -> std::result::Result<(), InstallError> {
        let first = self.on_preview(to) && !self.on_preview(&self.options.current);
        let Some(backup) = self.options.backup.as_ref().filter(|_| first) else { return Ok(()) };
        // This copy of Botkins still runs, so the preview an earlier copy was made for never did.
        self.drop_saved();
        let saved = backup(self.options.current.clone(), to.to_owned()).await.map_err(|error| {
            InstallError::said(format!("Botkins couldn't save a copy of your data first, so the preview wasn't installed: {}", error.message()))
        })?;
        *self.saved.lock() = Some(saved);
        Ok(())
    }

    /// The preview didn't go on: the copy made for it goes too.
    fn drop_saved(&self) {
        let Some(saved) = self.saved.lock().take() else { return };
        if let Err(error) = preview::discard_before_preview(&saved) {
            self.updater.log(&format!("The copy of the data in {} was not removed: {}", saved.display(), error.message()));
        }
    }

    /// Where the offered release is downloaded by hand, or with `back` the earlier one to go back to. A
    /// preview taken by hand gets the same copy of the data first.
    pub async fn release_page(&self, back: bool) -> Result<String> {
        let version = {
            let state = self.state.lock();
            if back { state.at("back").text("version") } else { state.text("latest").filter(|_| state.text("status") == Some("available")) }.map(str::to_owned)
        };
        if let Some(version) = &version {
            self.save_first(version).await.map_err(|error| Error::new(error.message))?;
        }
        let stable = self.stable.lock().clone();
        Ok(release_url(version.as_deref(), stable.as_deref()))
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
        // From now on it is the person's own choice, however a going back ends.
        *self.stays.lock() = false;
        self.settled();
        if on {
            self.auto_install();
            if ["idle", "current", "error"].iter().any(|status| self.status_is(status)) {
                self.look_soon();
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
        *self.state.lock() = self.checking_state();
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
        let (state, version, newer) = loop {
            let wanted = self.wants_preview();
            let stable = self.updater.latest().await?;
            let (Release { version, assets }, note) = if wanted {
                with_preview(stable.clone(), &options.current, |after| self.updater.previews(after, self.files())).await
            } else {
                (stable.clone(), None)
            };
            let newer = greater(&version, &options.current)?;
            *self.stable.lock() = Some(stable.version.clone());
            let offer = self.installable(&version, &assets, newer, self.kind(&version)).await;
            let back = match self.earlier(&stable, wanted) {
                Some(to) => self.back_offer(&stable, &to).await,
                None => None,
            };
            // The switch was turned while this was looking: what it found answers the old choice.
            if self.wants_preview() != wanted {
                continue;
            }
            let mut state = Map::new();
            state.put("status", if newer { "available" } else { "current" });
            state.put("current", options.current.as_str());
            state.put("latest", version.as_str());
            state.extend(offer);
            if newer && self.on_preview(&version) {
                state.put("latestIsPreview", true);
            }
            if self.on_preview(&options.current) {
                state.put("currentIsPreview", true);
            }
            if let Some(note) = note {
                state.put("previewNote", note);
            }
            if let Some(back) = back {
                state.put("back", Value::Object(back));
            }
            break (state, version, newer);
        };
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

    /// The updater that installing `version` needs: the plain one of the earliest releases takes the
    /// latest stable release only, and doesn't know a preview's own name.
    fn kind(&self, version: &str) -> Option<Kind> {
        (self.on_preview(version) || is_preview(&self.options.current)).then_some(Kind::Preview)
    }

    /// The earlier release that is offered. Two moves have a way back: from a preview, with the switch
    /// off, and from the release that replaced the JavaScript host, for whoever came from there.
    fn earlier(&self, stable: &Release, wanted: bool) -> Option<String> {
        let options = &self.options;
        options.preview.as_ref()?;
        let to = way_back(&options.current, &stable.version, options.opens_back_to.as_deref())?;
        let switched_off = !wanted && to == stable.version;
        let came_from_there = is_javascript(&to) && options.data.as_deref().is_some_and(|data| moved::came_from(data).is_some());
        (switched_off || came_from_there).then_some(to)
    }

    /// What a preview must hold to be a build for this copy.
    fn files(&self) -> Files {
        if let Some(files) = &self.options.files {
            return files.clone();
        }
        let (mac, arch, updater) = (self.options.mac, self.options.arch.clone(), self.updater.clone());
        Arc::new(move |version| {
            if mac {
                return [arch.as_str(), "universal"].iter().map(|one| vec![format!("Botkins-{version}-{one}-mac.zip"), "latest-mac.yml".into()]).collect();
            }
            vec![vec![updater.linux_asset(version, &arch), "SHA256SUMS".into(), "SHA256SUMS.asc".into()]]
        })
    }

    /// What this copy can do with a release: `{ canInstall, installer?, message? }`.
    async fn installable(&self, version: &str, assets: &[String], wanted: bool, kind: Option<Kind>) -> Map {
        let options = &self.options;
        let has = |name: &str| assets.iter().any(|asset| asset == name);
        let mac_compatible = [options.arch.as_str(), "universal"].iter().any(|arch| has(&format!("Botkins-{version}-{arch}-mac.zip"))) && has("latest-mac.yml");
        let mac_blocker = if options.mac && wanted && mac_compatible { self.updater.install_blocker().await.filter(|words| !words.is_empty()) } else { None };
        let linux_compatible = has(&self.updater.linux_asset(version, &options.arch));
        let unit_ready = if options.linux { self.updater.linux_unit_available(kind).await } else { false };
        let mut offer = Map::new();
        offer.put("canInstall", wanted && ((options.mac && mac_compatible && mac_blocker.is_none()) || (options.linux && linux_compatible && unit_ready)));
        if options.linux && linux_compatible {
            offer.put("installer", "linux-tarball");
        }
        if let Some(blocker) = &mac_blocker {
            offer.put("message", blocker.as_str());
        }
        if options.linux && wanted && linux_compatible && !unit_ready {
            let newer_unit = kind.and_then(|_| self.updater.newer_unit().or_else(|| options.preview_unit_missing.clone()));
            offer.put("message", newer_unit.unwrap_or_else(|| self.unit_missing.lock().clone()));
        }
        offer
    }

    /// The way back to `to`: `{ version, canInstall, message?, warning? }`. Nothing when what that
    /// release holds can't be asked just now: it is looked at again at the next check.
    async fn back_offer(&self, stable: &Release, to: &str) -> Option<Map> {
        let known = self.earlier.lock().clone().filter(|known| known.version == to);
        let release = match known {
            _ if to == stable.version => stable.clone(),
            Some(known) => known,
            None => match self.updater.named(to.to_owned(), self.options.mac).await {
                Ok(release) => self.earlier.lock().insert(release).clone(),
                Err(why) => {
                    self.updater.log(&format!("Botkins {to}, to go back to, was not found: {why}"));
                    return None;
                }
            },
        };
        let offer = self.installable(&release.version, &release.assets, true, Some(Kind::Back)).await;
        let mut back = Map::new();
        back.put("version", release.version.as_str());
        back.put("canInstall", offer.yes("canInstall"));
        if let Some(message) = offer.text("message") {
            back.put("message", message);
        }
        let mut warning = go_back_warning(&self.options.current, &release.version, self.options.opens_back_to.as_deref(), self.backup_path().as_deref());
        if self.would_leave_again(&release.version) {
            let data = warning.unwrap_or_else(|| "Your data stays as it is now.".to_owned());
            warning = Some(format!("{data} Botkins stops installing updates by itself, so that {} stays.", release.version));
        }
        if let Some(warning) = warning {
            back.put("warning", warning);
        }
        Some(back)
    }

    /// Installs the latest release. `after_turn` is what the restart waits for (a bot's turn that
    /// asked, a reply on its way to a phone). `unasked` is true for an install the host starts by
    /// itself: it is given up, and tried again later, when a turn has started by the time the
    /// restart would be asked for.
    pub async fn install(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>, unasked: bool) -> Result<Value> {
        self.begin(after_turn, unasked, false).await
    }

    /// To the earlier release that is offered, on the person's word. The data is opened as it is.
    pub async fn go_back(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>) -> Result<Value> {
        self.begin(after_turn, false, true).await
    }

    async fn begin(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>, unasked: bool, back: bool) -> Result<Value> {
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
                        let installed = this.run_install(after_turn, unasked, back).await;
                        *this.installing.lock() = None;
                        let _ = send.send(Some(installed));
                    });
                    receive
                }
            }
        };
        wait_for(&mut shared).await.map(Value::Object)
    }

    async fn run_install(self: &Arc<Self>, after_turn: Option<BoxFuture<()>>, unasked: bool, back: bool) -> Result<Map> {
        let Value::Object(mut info) = self.look().await? else { refuse!("The update service gave no answer.") };
        let offer = if back { info.at("back").as_object().cloned() } else { Some(info.clone()) };
        let Some(offer) = offer else { refuse!("There is no earlier release to go back to from here.") };
        if !back && info.text("status") == Some("current") {
            return Ok(info);
        }
        let version = offer.text(if back { "version" } else { "latest" }).unwrap_or_default().to_owned();
        // The reason the check itself found, when it found one, is the one to say.
        if !offer.yes("canInstall") {
            let words = offer.text("message").map(str::to_owned).unwrap_or_else(|| {
                if back {
                    return format!("This copy can't go back by itself. Download Botkins {version} from GitHub Releases.");
                }
                self.options.cannot_install.clone().unwrap_or_else(|| {
                    if self.options.linux {
                        "Linux tarball updates need a matching signed build and the Botkins systemd updater helper. Open GitHub Releases to see its downloads."
                            .into()
                    } else {
                        "This release has no compatible in-app installer for this copy. Open GitHub Releases to see its downloads.".into()
                    }
                })
            });
            return Err(Error::new(words));
        }
        let mut downloading = info.clone();
        downloading.put("status", "downloading");
        downloading.put("canInstall", false);
        *self.state.lock() = downloading;
        let ready = match self.save_first(&version).await {
            Ok(()) => self.updater.stage(&version, back).await,
            Err(error) => Err(error),
        };
        if let Err(error) = ready {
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
        let kind = if back { Some(Kind::Back) } else { self.kind(&version) };
        tokio::spawn(async move {
            if let Some(after_turn) = after_turn {
                after_turn.await;
            }
            tokio::task::yield_now().await;
            // A preview the host was about to install by itself, with the switch turned off since.
            if unasked && this.on_preview(&version) && !this.wants_preview() {
                this.drop_saved();
                *this.state.lock() = idle_state(&this.options.current);
                let _ = this.check().await;
                return;
            }
            // Looked at again at the last moment: the check and the staging above take time, and a
            // turn that began meanwhile is not cut short for an update nobody asked for just now.
            if unasked && (!this.options.auto.as_ref().is_some_and(|auto| auto.get()) || !this.idle()) {
                *this.state.lock() = std::mem::take(&mut info);
                return this.auto_install();
            }
            if back {
                this.stay(&version);
            }
            if let Err(error) = this.updater.restart(Restart { unasked, version, back, kind }).await {
                this.failed_install(&error);
            }
        });
        Ok(restarting)
    }

    /// Whether going back to `to` needs installing by itself switched off: a release of the JavaScript
    /// host reads the same choice, and would soon install the release that was left again. (With a
    /// preview left behind, the switch is off and it isn't offered.) The Mac app of those releases
    /// installs nothing by itself, so there the choice stays as it is.
    fn would_leave_again(&self, to: &str) -> bool {
        is_javascript(to) && !self.options.mac && self.options.auto.as_ref().is_some_and(|auto| auto.get())
    }

    fn stay(&self, to: &str) {
        if self.would_leave_again(to)
            && !self.options.installer_stays
            && let Some(auto) = &self.options.auto
        {
            // Noted first: the installer ends this host, and may put it back after that.
            if let Some(Err(error)) = self.options.data.as_deref().map(|data| moved::leaving(data, to)) {
                self.updater.log(&format!("What Botkins is left for was not noted: {}", error.message()));
            }
            auto.set(false);
            *self.stays.lock() = true;
            self.updater.log(&format!("Installing updates by itself is switched off, so that Botkins {to} stays."));
        }
    }

    /// Going back did not go: the choice is what it was.
    fn leave_again(&self) {
        if std::mem::take(&mut *self.stays.lock())
            && let Some(auto) = &self.options.auto
        {
            auto.set(true);
            self.settled();
        }
    }

    /// Going back did not go, and this host was ended before it could tell: at its next start the choice is what it was.
    fn as_it_was(&self) {
        let (Some(data), Some(auto)) = (&self.options.data, &self.options.auto) else { return };
        if moved::came_back(data, &self.options.current) {
            auto.set(true);
            self.updater.log("Going back to an earlier Botkins did not go, so installing updates by itself is on again.");
        }
        self.settled();
    }

    fn settled(&self) {
        if let Some(data) = &self.options.data {
            moved::settled(data);
        }
    }

    /// The install did not go: the state says so, in words that name no path and no header.
    pub fn failed_install(&self, error: &InstallError) {
        self.drop_saved();
        self.leave_again();
        let said = (error.code.as_deref() == Some(SAID) && !error.message.is_empty()).then(|| error.message.clone());
        let words = said
            .or_else(|| self.updater.install_failure(error))
            .unwrap_or_else(|| "The update could not be installed. Check your connection and GitHub access, then try again.".into());
        let mut state = self.state.lock();
        state.put("status", "error");
        state.put("canInstall", false);
        state.put("message", words);
    }

    /// An install that was given up without a word: the update is offered again.
    pub fn offer_again(&self) {
        self.leave_again();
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
