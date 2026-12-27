//! The built-in browser: a Chromium that Botkins starts and drives over the DevTools pipe, or the
//! app's own pane, with tabs, their request guard and the secret lock of a secure fill.
//!
//! Follows `desktop/desktop/browser/native-engine.mjs`. This file is the engine's life and its
//! tabs; `actions.rs` has what the tools do and `secure.rs` the secure fill.
//!
//! Security invariants, as in the JavaScript host:
//! - Pipe transport only (`--remote-debugging-pipe`, descriptors 3 and 4). No port is ever opened.
//! - It never attaches to the person's own Chrome profile or running browser.
//! - A private (`0700`) persistent profile (`<dataDir>/browser-profile/default`) when the person
//!   keeps one, or a fresh private temporary profile removed on exit.
//! - Every request of every page goes through [`NavigationGuard`]: no private network, no unsafe
//!   scheme, on navigations, frames, popups and redirects.
//! - Downloads are denied, and unexpected JavaScript dialogs pause the tab rather than being
//!   accepted.
//! - No browser process outlives the host (a dropped child is killed, and Chromium exits when its
//!   pipe closes), and none runs when nobody uses it: after the idle time it is closed.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Value, js, json, now_ms};
use parking_lot::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;

use crate::{
    ax::RefEntry,
    cdp::{CdpClient, Filter, Limits, SendOptions, Subscription},
    chromium::{self, Env, LaunchArgs},
    guard::{GuardOptions, NavigationGuard},
    pane::{OpenParams, Pane, pane_client},
    policy::{Resolver, SystemResolver},
    process::{self, ChildHandle},
    scripts::SECURE_WORLD_NAME,
};

/// How long a browser nobody uses stays open.
pub const IDLE_REAP_MS: u64 = 30 * 60_000;
/// Longest `browser_wait` without a condition.
pub const MAX_WAIT_MS: f64 = 15_000.0;

/// What the person set that the engine reads each time it starts.
pub trait Settings: Send + Sync {
    /// `nativeBrowserDisplay`: "auto", "visible" or "headless".
    fn display_mode(&self) -> Option<Value> {
        None
    }
    /// `nativeBrowserPersist`: whether the profile is kept.
    fn persist(&self) -> bool {
        true
    }
    /// `nativeBrowserArgs`: extra flags, filtered at launch.
    fn user_args(&self) -> Value {
        Value::String(String::new())
    }
}

/// Settings that never change.
#[derive(Clone, Debug)]
pub struct FixedSettings {
    pub display_mode: Option<Value>,
    pub persist: bool,
    pub user_args: Value,
}

impl Default for FixedSettings {
    fn default() -> Self {
        Self { display_mode: None, persist: true, user_args: Value::String(String::new()) }
    }
}

impl Settings for FixedSettings {
    fn display_mode(&self) -> Option<Value> {
        self.display_mode.clone()
    }

    fn persist(&self) -> bool {
        self.persist
    }

    fn user_args(&self) -> Value {
        self.user_args.clone()
    }
}

/// Where a picture of a page is kept. Gives its path.
#[async_trait]
pub trait Screenshots: Send + Sync {
    async fn save(&self, bytes: Vec<u8>, chat_id: Option<&str>, tab_id: u64) -> Result<String, Error>;
}

/// The app's screenshots: `<dataDir>/files/<chatId>/browser-shot-<ms>-<random>.jpg` (the chat's
/// own folder, when the id is plain) or `<dataDir>/browser-shots/…`, private to the person.
#[derive(Clone, Debug)]
pub struct FileScreenshots {
    pub data_dir: PathBuf,
}

#[async_trait]
impl Screenshots for FileScreenshots {
    async fn save(&self, bytes: Vec<u8>, chat_id: Option<&str>, _tab_id: u64) -> Result<String, Error> {
        let plain = |id: &str| !id.is_empty() && js::len(id) <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        let folder = match chat_id {
            Some(id) if plain(id) => self.data_dir.join("files").join(id),
            _ => self.data_dir.join("browser-shots"),
        };
        let name = format!("browser-shot-{}-{}", now_ms(), random_name());
        write_private(&folder, &name, &bytes).await
    }
}

/// Where the engine keeps a picture when it has no store of its own: `<dataDir>/browser-shots/shot-<ms>-<hex>.jpg`.
pub(crate) async fn fallback_screenshot(data_dir: &Path, bytes: Vec<u8>) -> Result<String, Error> {
    let hex: String = bk_base::random_bytes::<4>().iter().map(|byte| format!("{byte:02x}")).collect();
    write_private(&data_dir.join("browser-shots"), &format!("shot-{}-{hex}", now_ms()), &bytes).await
}

fn random_name() -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    bk_base::random_bytes::<6>().iter().map(|byte| char::from(DIGITS[usize::from(*byte) % DIGITS.len()])).collect()
}

async fn write_private(folder: &Path, name: &str, bytes: &[u8]) -> Result<String, Error> {
    let (folder, file) = (folder.to_path_buf(), folder.join(format!("{name}.jpg")));
    let (made, bytes) = (folder.clone(), bytes.to_vec());
    let path = file.clone();
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(&made)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let _ = std::fs::set_permissions(&made, std::fs::Permissions::from_mode(0o700));
            let mut out = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&path)?;
            out.write_all(&bytes)
        }
        #[cfg(not(unix))]
        {
            std::fs::File::create(&path)?.write_all(&bytes)
        }
    })
    .await
    .map_err(|error| Error::system(error.to_string()))??;
    Ok(file.to_string_lossy().into_owned())
}

/// A check of the working tab before a step of a batch.
pub type StepCheck = Arc<dyn Fn(u64) -> Result<(), Error> + Send + Sync>;

/// The small seams the engine leaves to the working tab and the checkout.
#[derive(Clone, Default)]
pub struct Hooks {
    /// Before each step of a batch: fails when the working tab may no longer be driven.
    pub check_working_step: Option<StepCheck>,
    /// Whether the working tab is pinned: a pinned tab keeps the browser open.
    pub working_tab_pinned: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// Whether a tab is parked for a checkout and hidden from `browser_tabs`.
    pub checkout_parked: Option<Arc<dyn Fn(u64) -> bool + Send + Sync>>,
}

/// What a page script did to a tab that a checkout must know about, so that it can be undone.
#[derive(Default)]
pub struct ScriptHooks {
    /// Registered scripts: identifier → the method that removes it.
    pub scripts: Mutex<HashMap<String, String>>,
    pub bindings: Mutex<HashSet<String>>,
    pub interception: AtomicBool,
    /// Something was registered that can't be taken back one by one.
    pub unknown: AtomicBool,
}

/// What the checkout needs to hear of the engine. The default does nothing: a host without a
/// checkout has no lock.
pub trait Payments: Send + Sync {
    /// Whether a payment holds the browser (then `browser_tabs` shows no addresses).
    fn locked(&self) -> bool {
        false
    }
    /// Whether a payment is in the middle of its work on the browser.
    fn busy(&self) -> bool {
        false
    }
    fn redacted_tabs(&self) -> Value {
        json!({"browser": "native", "kind": "native", "tabs": []})
    }
    /// Fails when the browser can't be used now.
    fn assert_available(&self) -> Result<(), Error> {
        Ok(())
    }
    /// A child frame changed its own history.
    fn note_frame_history(&self, _tab: &Tab, _frame_id: &str) {}
    /// A bot's script is about to run in a tab. Gives where to note what it registers.
    fn mark_scripted(&self, _tab: &Tab) -> Arc<ScriptHooks> {
        Arc::default()
    }
}

struct NoPayments;
impl Payments for NoPayments {}

/// How the engine is made.
#[derive(Clone)]
pub struct EngineOptions {
    /// Where the profile and pictures go. Without it the profile is always a temporary one.
    pub data_dir: Option<PathBuf>,
    pub screenshots: Option<Arc<dyn Screenshots>>,
    /// A browser to use instead of looking for one.
    pub executable: Option<PathBuf>,
    pub settings: Arc<dyn Settings>,
    /// `Some(false)`: always visible when a display is there. Used before display modes existed.
    pub headless: Option<bool>,
    /// Nothing means 30 minutes; 0 never closes it.
    pub idle_ms: Option<u64>,
    /// Flags from Botkins' own code (tests): trusted.
    pub extra_args: Vec<String>,
    pub platform: String,
    pub env: Env,
    pub resolver: Arc<dyn Resolver>,
    /// Lets pages reach private addresses: only for a test's own server.
    pub allow_private: bool,
}

impl Default for EngineOptions {
    fn default() -> Self {
        Self {
            data_dir: None,
            screenshots: None,
            executable: None,
            settings: Arc::new(FixedSettings::default()),
            headless: None,
            idle_ms: None,
            extra_args: Vec::new(),
            platform: chromium::this_platform().to_owned(),
            env: chromium::process_env(),
            resolver: Arc::new(SystemResolver),
            allow_private: false,
        }
    }
}

/// A secure fill holds this tab's fields.
#[derive(Clone, Debug, PartialEq)]
pub struct SecretLock {
    pub origin: String,
    pub doc_token: Option<String>,
    pub has_visible_secret: bool,
    pub filled_at: i64,
    /// Tells one lock from the next, for a check that began under the earlier.
    pub serial: u64,
}

/// What a tab holds that changes.
#[derive(Default)]
pub struct TabState {
    pub url: String,
    pub title: String,
    pub ref_map: HashMap<String, RefEntry>,
    pub prev_ref_keys: HashSet<String>,
    pub navigation_version: u64,
    pub pending_dialog: Option<Value>,
    /// The last request the guard stopped: `{url, reason, at}`.
    pub last_blocked: Option<Value>,
    pub secret_lock: Option<SecretLock>,
    pub doc_token: Option<String>,
    /// The top frame is loading (the checkout reads this).
    pub payment_navigating: bool,
    /// The navigation version `browser_tabs` last listed.
    pub payment_listed_version: Option<u64>,
    guard: Option<Arc<NavigationGuard>>,
    subs: Vec<Subscription>,
}

/// One page of the browser.
pub struct Tab {
    pub id: u64,
    /// The DevTools target. The same as the main frame's id for Chromium.
    pub target_id: String,
    /// The DevTools session of the page, or empty for the app's pane (one page, no sessions).
    pub session_id: String,
    /// The main frame.
    pub frame_id: String,
    state: Mutex<TabState>,
}

impl Tab {
    fn new(id: u64, target_id: &str, session_id: &str, frame_id: &str) -> Arc<Self> {
        let state = TabState { url: "about:blank".into(), ..TabState::default() };
        Arc::new(Self { id, target_id: target_id.to_owned(), session_id: session_id.to_owned(), frame_id: frame_id.to_owned(), state: Mutex::new(state) })
    }

    /// Reads or changes what the tab holds. Never wait inside.
    pub fn with<T>(&self, read: impl FnOnce(&mut TabState) -> T) -> T {
        read(&mut self.state.lock())
    }

    pub fn url(&self) -> String {
        self.with(|state| state.url.clone())
    }

    pub fn title(&self) -> String {
        self.with(|state| state.title.clone())
    }

    pub fn pending_dialog(&self) -> Option<Value> {
        self.with(|state| state.pending_dialog.clone())
    }

    pub fn navigation_version(&self) -> u64 {
        self.with(|state| state.navigation_version)
    }

    pub fn doc_token(&self) -> Option<String> {
        self.with(|state| state.doc_token.clone())
    }

    pub fn secret_lock(&self) -> Option<SecretLock> {
        self.with(|state| state.secret_lock.clone())
    }

    /// The request guard of the page.
    pub fn guard(&self) -> Option<Arc<NavigationGuard>> {
        self.with(|state| state.guard.clone())
    }

    /// The session to send commands with: none for the pane.
    pub fn session(&self) -> Option<&str> {
        (!self.session_id.is_empty()).then_some(self.session_id.as_str())
    }

    /// Which events are this page's.
    pub fn filter(&self) -> Filter {
        if self.session_id.is_empty() { Filter::Browser } else { Filter::Session(self.session_id.clone()) }
    }

    /// Command options for this page.
    pub fn options(&self, cancel: Option<&CancellationToken>, ms: Option<u64>) -> SendOptions {
        let base = if self.session_id.is_empty() { SendOptions::default() } else { SendOptions::session(&self.session_id) };
        let base = base.stoppable_by(cancel);
        match ms {
            Some(ms) => base.millis(ms),
            None => base,
        }
    }
}

/// Gives a started browser its close handler when the start is over, however it ends: also when the call
/// that asked for it is dropped on the way. Not earlier, so that a browser that closes while starting is
/// looked at before it is forgotten.
struct WatchWhenOver<'a> {
    engine: &'a NativeBrowserEngine,
    cdp: CdpClient,
    private_profile: Option<PathBuf>,
}

impl Drop for WatchWhenOver<'_> {
    fn drop(&mut self) {
        self.engine.forget_when_closed(&self.cdp, self.private_profile.take());
    }
}

/// How a start of Chromium went, when nothing else was wrong with it.
enum Started {
    Running,
    /// The connection to it ended before its first page was ready. It is put away.
    Closed,
}

struct Launched {
    display: chromium::DisplayMode,
    persistent: bool,
    pane: bool,
}

#[derive(Default)]
struct Core {
    cdp: Option<CdpClient>,
    child: Option<ChildHandle>,
    profile_dir: Option<PathBuf>,
    profile_persistent: bool,
    active_launch: Option<Launched>,
    tabs: BTreeMap<u64, Arc<Tab>>,
    tab_by_target: HashMap<String, u64>,
    next_tab_id: u64,
    active_tab: Option<u64>,
    last_used: i64,
}

/// The built-in browser.
pub struct NativeBrowserEngine {
    me: Weak<Self>,
    options: EngineOptions,
    core: Mutex<Core>,
    /// Starting and closing one at a time.
    life: tokio::sync::Mutex<()>,
    /// One attach at a time for each target.
    attaching: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) next_ref: AtomicU64,
    pub(crate) serial: AtomicU64,
    in_flight: AtomicUsize,
    /// Held while a call asks whether it may begin and is counted, so that two of them never both pass the same check.
    gate: Mutex<()>,
    hooks: RwLock<Hooks>,
    payments: RwLock<Arc<dyn Payments>>,
    pane: Mutex<Option<Arc<dyn Pane>>>,
}

/// A call that holds the browser (see [`NativeBrowserEngine::admit`]).
#[must_use = "the call ends when the guard is dropped"]
pub struct CallGuard<'a> {
    engine: &'a NativeBrowserEngine,
}

impl Drop for CallGuard<'_> {
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    fn drop(&mut self) {
        let _ = self.engine.in_flight.try_update(Ordering::SeqCst, Ordering::SeqCst, |held| Some(held.saturating_sub(1)));
        self.engine.touch();
    }
}

impl NativeBrowserEngine {
    pub fn new(options: EngineOptions) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            options,
            core: Mutex::new(Core { next_tab_id: 1, ..Core::default() }),
            life: tokio::sync::Mutex::new(()),
            attaching: Mutex::default(),
            next_ref: AtomicU64::new(0),
            serial: AtomicU64::new(0),
            in_flight: AtomicUsize::new(0),
            gate: Mutex::new(()),
            hooks: RwLock::new(Hooks::default()),
            payments: RwLock::new(Arc::new(NoPayments)),
            pane: Mutex::new(None),
        })
    }

    pub(crate) fn me(&self) -> Arc<Self> {
        self.me.upgrade().expect("the engine is alive while it runs")
    }

    pub fn options(&self) -> &EngineOptions {
        &self.options
    }

    pub fn set_hooks(&self, hooks: Hooks) {
        *self.hooks.write() = hooks;
    }

    pub(crate) fn hooks(&self) -> Hooks {
        self.hooks.read().clone()
    }

    pub fn set_payments(&self, payments: Arc<dyn Payments>) {
        *self.payments.write() = payments;
    }

    pub fn payments(&self) -> Arc<dyn Payments> {
        self.payments.read().clone()
    }

    /// Gives the engine the app's pane to run on in place of Chromium. A running browser is not
    /// moved: close the engine first.
    pub fn attach_pane(&self, pane: Arc<dyn Pane>) {
        *self.pane.lock() = Some(pane);
    }

    pub fn detach_pane(&self) {
        *self.pane.lock() = None;
    }

    fn attached_pane(&self) -> Option<Arc<dyn Pane>> {
        self.pane.lock().clone()
    }

    fn display(&self) -> chromium::DisplayMode {
        let mode = self.options.settings.display_mode();
        chromium::resolve_display_mode(mode.as_ref(), self.options.headless, &self.options.platform, &self.options.env)
    }

    fn is_persistent(&self) -> bool {
        self.options.settings.persist() && self.options.data_dir.is_some()
    }

    /// The browser to start: the one given, or the Chrome, Chromium, Edge or Brave on this computer.
    pub fn executable(&self) -> Option<PathBuf> {
        self.options.executable.clone().or_else(|| chromium::find_chromium_executable(&self.options.platform, &self.options.env))
    }

    /// The client of the running browser.
    pub fn cdp(&self) -> Result<CdpClient, Error> {
        self.core.lock().cdp.clone().filter(|cdp| !cdp.is_closed()).ok_or_else(|| Error::new("Built-in Chromium is not running."))
    }

    fn running(&self) -> bool {
        self.core.lock().cdp.as_ref().is_some_and(|cdp| !cdp.is_closed())
    }

    /// How the browser is, for the settings page and the tools.
    pub fn status(&self, enabled: bool) -> Value {
        let executable = self.executable();
        let pane = self.attached_pane();
        let (running, tabs, launch) = {
            let core = self.core.lock();
            let running = core.cdp.as_ref().is_some_and(|cdp| !cdp.is_closed());
            let launch = if running { core.active_launch.as_ref().map(|launch| (launch.display, launch.persistent, launch.pane)) } else { None };
            (running, core.tabs.len(), launch)
        };
        let (display, persistent, in_pane) = launch.unwrap_or_else(|| (self.display(), self.is_persistent(), pane.is_some()));
        json!({
            "id": "native",
            "name": "Built-in Chromium",
            "kind": "native",
            "enabled": enabled,
            "available": executable.is_some() || pane.is_some(),
            "executable": executable.map_or(Value::Null, |path| Value::String(path.to_string_lossy().into_owned())),
            "running": running,
            "tabs": tabs,
            "headless": display.headless,
            "visible": display.visible,
            "persistent": persistent,
            "displayMode": display.mode,
            "transport": if in_pane { "pane" } else { "pipe" },
        })
    }

    /// The process id of the browser Botkins started, and so of its group. Nothing for the pane.
    pub fn browser_pid(&self) -> Option<u32> {
        self.core.lock().child.as_ref().map(|child| child.pid)
    }

    /// Whether the running browser is the app's pane.
    pub fn on_pane(&self) -> bool {
        self.core.lock().active_launch.as_ref().is_some_and(|launch| launch.pane)
    }

    pub fn touch(&self) {
        self.core.lock().last_used = now_ms();
    }

    /// Starts the browser if it isn't running. A stop of the call ends the launch.
    pub async fn ensure_started(&self, cancel: Option<&CancellationToken>) -> Result<(), Error> {
        if self.running() {
            return Ok(());
        }
        let _life = match cancel {
            Some(cancel) => tokio::select! {
                guard = self.life.lock() => guard,
                () = cancel.cancelled() => return Err(Error::new("Built-in browser launch was stopped.")),
            },
            None => self.life.lock().await,
        };
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Built-in browser launch was stopped."));
        }
        if self.running() {
            return Ok(());
        }
        self.launch(cancel).await
    }

    async fn launch(&self, cancel: Option<&CancellationToken>) -> Result<(), Error> {
        if let Some(pane) = self.attached_pane() {
            return self.launch_pane(pane, cancel).await;
        }
        let Some(executable) = self.executable() else {
            return Err(Error::new(
                "No Chromium, Google Chrome, Edge, or Brave executable was found on this computer. Install Chrome or Chromium, or set BOTKINS_CHROMIUM_PATH.",
            ));
        };
        // Chrome now and then closes its connection as it starts. Nothing was asked of a page yet, so a second
        // one repeats nothing that a person or a bot did.
        for again in [true, false] {
            match self.start_chromium(&executable, cancel).await? {
                Started::Running => return Ok(()),
                // Stop may have come while the browser was being put away.
                Started::Closed if cancel.is_some_and(CancellationToken::is_cancelled) => {
                    return Err(Error::new("Built-in browser launch was stopped."));
                }
                Started::Closed if again => tracing::warn!("Starting Chromium once more."),
                Started::Closed => {}
            }
        }
        Err(Error::new("The browser closed while it was starting, also on the second try. Try again in a moment."))
    }

    /// Starts a Chromium and opens its first page.
    async fn start_chromium(&self, executable: &Path, cancel: Option<&CancellationToken>) -> Result<Started, Error> {
        let persistent = self.is_persistent();
        let display = self.display();
        let profile_dir = match (&self.options.data_dir, persistent) {
            (Some(data_dir), true) => {
                let dir = chromium::persistent_profile_dir(data_dir)?;
                chromium::cleanup_stale_singleton_locks(&dir, chromium::is_pid_alive);
                chromium::seed_profile_preferences(&dir)?;
                dir
            }
            _ => chromium::create_private_profile_dir("botkins-chromium-")?,
        };
        let display_mode = Value::String(display.mode.to_owned());
        let user_args = self.options.settings.user_args();
        let args = chromium::build_chromium_args(&LaunchArgs {
            profile_dir: &profile_dir,
            headless: Some(display.headless),
            display_mode: Some(&display_mode),
            platform: &self.options.platform,
            env: &self.options.env,
            extra_args: &self.options.extra_args,
            user_args: &user_args,
        });
        let env = chromium::build_chromium_env(&self.options.env, &self.options.platform);
        let started = process::spawn(executable, &args, &env).await;
        let (child, reader, writer) = match started {
            Ok(started) => started,
            Err(error) => {
                tracing::warn!("Chromium did not start: {error}");
                if !persistent {
                    chromium::remove_private_profile_dir(&profile_dir);
                }
                return Err(Error::new("Built-in Chromium could not be started."));
            }
        };
        let (mut exited, said) = (child.exited.clone(), child.said.clone());
        let cdp = CdpClient::from_pipe(reader, writer, Limits::default());
        {
            let mut core = self.core.lock();
            core.child = Some(child);
            core.cdp = Some(cdp.clone());
            core.profile_dir = Some(profile_dir.clone());
            core.profile_persistent = persistent;
            core.active_launch = Some(Launched { display, persistent, pane: false });
            core.tabs.clear();
            core.tab_by_target.clear();
            core.active_tab = None;
        }
        let _watch = WatchWhenOver { engine: self, cdp: cdp.clone(), private_profile: (!persistent).then(|| profile_dir.clone()) };
        let failed = match self.start_session(&cdp, cancel).await {
            Ok(()) if !cdp.is_closed() => {
                said.forget();
                self.touch();
                self.start_idle_reaper(&cdp);
                return Ok(Started::Running);
            }
            Ok(()) => Error::new("Chromium CDP pipe closed."),
            Err(error) => error,
        };
        // Only a connection that ended is worth a second try, and a stopped call wants none.
        if !cdp.is_closed() || cancel.is_some_and(CancellationToken::is_cancelled) {
            self.close_impl().await;
            return Err(failed);
        }
        // How it ended by itself, before anything here ends it.
        let ended = match tokio::time::timeout(Duration::from_secs(2), exited.wait_for(Option::is_some)).await {
            Ok(Ok(how)) => how.clone(),
            _ => None,
        };
        // Nothing can talk to it any more: end it and whatever it started.
        if let Some(child) = self.core.lock().child.as_ref() {
            child.signal(true);
        }
        let home = self.options.env.get("HOME").or_else(|| self.options.env.get("USERPROFILE")).map_or("", String::as_str);
        let lines = said.last_lines(Duration::from_millis(500), &[(&profile_dir, "<profile>"), (Path::new(home), "~")]).await;
        self.close_impl().await;
        tracing::warn!(
            "Chromium closed while it was starting. {failed} How it ended: {}. Its last lines: {lines}",
            ended.as_deref().unwrap_or("it was still running")
        );
        Ok(Started::Closed)
    }

    /// From here on, a browser that goes away by itself is forgotten, and its private profile removed.
    fn forget_when_closed(&self, cdp: &CdpClient, private_profile: Option<PathBuf>) {
        let (me, closing) = (self.me.clone(), cdp.clone());
        std::mem::forget(cdp.on_close(move |_| {
            if let Some(engine) = me.upgrade() {
                engine.forget_if_current(&closing);
            }
            if let Some(dir) = private_profile.clone() {
                // Removing the folder may wait for the browser to let go of its files.
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    drop(runtime.spawn_blocking(move || chromium::remove_private_profile_dir(&dir)));
                } else {
                    chromium::remove_private_profile_dir(&dir);
                }
            }
        }));
    }

    async fn start_session(&self, cdp: &CdpClient, cancel: Option<&CancellationToken>) -> Result<(), Error> {
        // Deny all file downloads by default.
        let _ = cdp.send("Browser.setDownloadBehavior", json!({"behavior": "deny"}), SendOptions::default().stoppable_by(cancel)).await;
        // Watch targets come and go, so a popup gets the guard at once.
        cdp.send("Target.setDiscoverTargets", json!({"discover": true}), SendOptions::default().stoppable_by(cancel)).await?;
        let me = self.me.clone();
        let hearing = cdp.clone();
        std::mem::forget(cdp.on_event(Filter::Browser, move |method, params, _| {
            let Some(engine) = me.upgrade() else { return };
            if method == "Target.targetDestroyed" {
                if let Some(target) = params.text("targetId") {
                    let tab = engine.core.lock().tab_by_target.get(target).copied();
                    if let Some(tab) = tab {
                        engine.drop_tab(tab);
                    }
                }
            } else if method == "Target.targetCreated" && params.at("targetInfo").text("type") == Some("page") {
                let info = params.at("targetInfo");
                let Some(target) = info.text("targetId").map(str::to_owned) else { return };
                let wanted = {
                    let core = engine.core.lock();
                    !core.tab_by_target.contains_key(&target) && !core.tabs.is_empty()
                };
                if wanted && !hearing.is_closed() {
                    tokio::spawn(async move {
                        let _ = engine.attach_page_target(&target, false, None).await;
                    });
                }
            }
        }));
        // The first blank page.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        let mut initial: Option<String> = None;
        while initial.is_none() && tokio::time::Instant::now() < deadline && !cancel.is_some_and(CancellationToken::is_cancelled) {
            let targets = cdp.send("Target.getTargets", json!({}), SendOptions::default().stoppable_by(cancel)).await?;
            initial = targets
                .list("targetInfos")
                .iter()
                .find(|target| target.text("type") == Some("page"))
                .and_then(|target| target.text("targetId"))
                .map(str::to_owned);
            if initial.is_none() {
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
        }
        let Some(initial) = initial else { return Err(Error::new("Built-in Chromium started without an initial page target.")) };
        self.attach_page_target(&initial, true, cancel).await?;
        Ok(())
    }

    async fn launch_pane(&self, pane: Arc<dyn Pane>, cancel: Option<&CancellationToken>) -> Result<(), Error> {
        pane.open(&OpenParams { url: None, visible: true }).await?;
        let cdp = pane_client(pane);
        {
            let mut core = self.core.lock();
            core.cdp = Some(cdp.clone());
            core.child = None;
            core.profile_dir = None;
            core.profile_persistent = false;
            core.active_launch =
                Some(Launched { display: chromium::DisplayMode { mode: "visible", headless: false, visible: true }, persistent: false, pane: true });
            core.tabs.clear();
            core.tab_by_target.clear();
            core.active_tab = None;
        }
        let (me, closing) = (self.me.clone(), cdp.clone());
        std::mem::forget(cdp.on_close(move |_| {
            if let Some(engine) = me.upgrade() {
                engine.forget_if_current(&closing);
            }
        }));
        let attached = async {
            let frame = cdp.send("Page.getFrameTree", json!({}), SendOptions::default().stoppable_by(cancel)).await?;
            let frame_id = frame.at("frameTree").at("frame").text("id").unwrap_or("pane").to_owned();
            self.build_tab(&cdp, "pane", "", &frame_id, true, cancel).await
        }
        .await;
        match attached {
            Ok(_) => {
                self.touch();
                self.start_idle_reaper(&cdp);
                Ok(())
            }
            Err(error) => {
                self.close_impl().await;
                Err(error)
            }
        }
    }

    /// The browser went away on its own: forget it, if it is the one the engine holds.
    fn forget_if_current(&self, cdp: &CdpClient) {
        let mut core = self.core.lock();
        if core.cdp.as_ref().is_some_and(|held| held.same(cdp)) {
            core.cdp = None;
            core.child = None;
            core.profile_dir = None;
            core.profile_persistent = false;
            core.active_launch = None;
            core.tabs.clear();
            core.tab_by_target.clear();
            core.active_tab = None;
        }
    }

    /// One timer while the browser runs: closes it after the idle time, unless a call is running or
    /// the working tab is pinned.
    fn start_idle_reaper(&self, cdp: &CdpClient) {
        let idle = self.options.idle_ms.unwrap_or(IDLE_REAP_MS);
        if idle == 0 {
            return;
        }
        let (me, cdp) = (self.me.clone(), cdp.clone());
        let tick = Duration::from_millis(idle.min(60_000));
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cdp.closed() => return,
                    () = tokio::time::sleep(tick) => {}
                }
                let Some(engine) = me.upgrade() else { return };
                if !engine.core.lock().cdp.as_ref().is_some_and(|held| held.same(&cdp)) {
                    return;
                }
                let pinned = engine.hooks().working_tab_pinned.is_some_and(|pinned| pinned());
                if engine.in_flight.load(Ordering::SeqCst) > 0 || pinned {
                    continue;
                }
                let last = engine.core.lock().last_used;
                if now_ms() - last >= i64::try_from(idle).unwrap_or(i64::MAX) {
                    engine.close().await;
                    return;
                }
            }
        });
    }

    /// Opens a page target in Chromium and gives it a tab (or gives the tab it already has).
    pub async fn attach_page_target(&self, target_id: &str, make_active: bool, cancel: Option<&CancellationToken>) -> Result<Arc<Tab>, Error> {
        let cdp = self.cdp()?;
        let lock = self.attaching.lock().entry(target_id.to_owned()).or_default().clone();
        let _one = lock.lock().await;
        let existing = {
            let mut core = self.core.lock();
            let found = core.tab_by_target.get(target_id).and_then(|id| core.tabs.get(id).cloned());
            if let Some(tab) = &found
                && make_active
            {
                core.active_tab = Some(tab.id);
            }
            found
        };
        let result = match existing {
            Some(tab) => Ok(tab),
            None => {
                let attached =
                    cdp.send("Target.attachToTarget", json!({"targetId": target_id, "flatten": true}), SendOptions::default().stoppable_by(cancel)).await?;
                let session = attached.text("sessionId").unwrap_or("").to_owned();
                self.build_tab(&cdp, target_id, &session, target_id, make_active, cancel).await
            }
        };
        let mut waiting = self.attaching.lock();
        if waiting.get(target_id).is_some_and(|held| Arc::strong_count(held) <= 2) {
            waiting.remove(target_id);
        }
        result
    }

    async fn build_tab(
        &self,
        cdp: &CdpClient,
        target_id: &str,
        session: &str,
        frame_id: &str,
        make_active: bool,
        cancel: Option<&CancellationToken>,
    ) -> Result<Arc<Tab>, Error> {
        let tab = {
            let mut core = self.core.lock();
            let id = core.next_tab_id;
            core.next_tab_id += 1;
            let tab = Tab::new(id, target_id, session, frame_id);
            core.tabs.insert(id, tab.clone());
            core.tab_by_target.insert(target_id.to_owned(), id);
            if make_active || core.active_tab.is_none() {
                core.active_tab = Some(id);
            }
            tab
        };
        let built = self.prepare_tab(cdp, &tab, cancel).await;
        if let Err(error) = built {
            self.drop_tab(tab.id);
            return Err(error);
        }
        if make_active {
            self.core.lock().active_tab = Some(tab.id);
        }
        Ok(tab)
    }

    async fn prepare_tab(&self, cdp: &CdpClient, tab: &Arc<Tab>, cancel: Option<&CancellationToken>) -> Result<(), Error> {
        let options = || tab.options(cancel, None);
        let (page, script, dom, runtime, network, ax) = tokio::join!(
            cdp.send("Page.enable", json!({}), options()),
            cdp.send("Page.addScriptToEvaluateOnNewDocument", json!({"worldName": SECURE_WORLD_NAME, "source": crate::scripts::EDIT_TRACKER}), options()),
            cdp.send("DOM.enable", json!({}), options()),
            cdp.send("Runtime.enable", json!({}), options()),
            cdp.send("Network.enable", json!({}), options()),
            cdp.send("Accessibility.enable", json!({}), options()),
        );
        let _ = (script, ax);
        page?;
        dom?;
        runtime?;
        network?;

        let (watching, engine) = (Arc::downgrade(tab), self.me.clone());
        let events = cdp.on_event(tab.filter(), move |method, params, _| {
            if let (Some(tab), Some(engine)) = (watching.upgrade(), engine.upgrade()) {
                engine.on_tab_event(&tab, method, params);
            }
        });
        tab.with(|state| state.subs.push(events));

        let blocked = Arc::downgrade(tab);
        let guard = NavigationGuard::install(
            cdp,
            &tab.session_id,
            GuardOptions {
                resolver: self.options.resolver.clone(),
                allow_private: self.options.allow_private,
                on_blocked: Arc::new(move |url, reason| {
                    if let Some(tab) = blocked.upgrade() {
                        tab.with(|state| state.last_blocked = Some(json!({"url": url, "reason": reason, "at": now_ms()})));
                    }
                }),
            },
        )
        .await?;
        tab.with(|state| state.guard = Some(Arc::new(guard)));
        Ok(())
    }

    fn on_tab_event(&self, tab: &Arc<Tab>, method: &str, params: &Value) {
        match method {
            "Page.frameStartedLoading" if params.text("frameId") == Some(&tab.frame_id) => tab.with(|state| state.payment_navigating = true),
            "Page.frameStoppedLoading" if params.text("frameId") == Some(&tab.frame_id) => tab.with(|state| state.payment_navigating = false),
            "Page.frameNavigated" if !json_truthy(params.at("frame").at("parentId")) => {
                let guard = tab.with(|state| {
                    if let Some(url) = params.at("frame").filled("url") {
                        state.url = url.to_owned();
                    }
                    state.ref_map.clear();
                    state.navigation_version += 1;
                    state.pending_dialog = None;
                    state.doc_token = None;
                    state.secret_lock = None;
                    state.guard.clone()
                });
                if let Some(guard) = guard {
                    guard.notify_navigation_complete();
                }
            }
            "Page.navigatedWithinDocument" => {
                tab.with(|state| state.ref_map.clear());
                // A child frame can update its own history. It must never replace the page's
                // address or invalidate the top document's binding.
                if let Some(frame) = params.filled("frameId")
                    && frame != tab.frame_id
                {
                    self.payments().note_frame_history(tab, frame);
                    return;
                }
                tab.with(|state| {
                    if let Some(url) = params.filled("url") {
                        state.url = url.to_owned();
                    }
                    state.navigation_version += 1;
                });
            }
            "Page.javascriptDialogOpening" => tab.with(|state| {
                let mut dialog = json!({
                    "type": params.filled("type").unwrap_or("alert"),
                    "message": js::head(&text_or_empty(params.at("message")), 500),
                });
                if json_truthy(params.at("defaultPrompt")) {
                    dialog["defaultPrompt"] = Value::String(js::head(&js::string(params.at("defaultPrompt")), 200).to_owned());
                }
                dialog["url"] = Value::String(params.filled("url").map_or_else(|| state.url.clone(), str::to_owned));
                state.pending_dialog = Some(dialog);
            }),
            "Page.javascriptDialogClosed" => tab.with(|state| state.pending_dialog = None),
            _ => {}
        }
    }

    /// Forgets a tab: its lock, its guard and its listeners.
    pub fn drop_tab(&self, tab_id: u64) {
        let tab = {
            let mut core = self.core.lock();
            let Some(tab) = core.tabs.remove(&tab_id) else { return };
            core.tab_by_target.remove(&tab.target_id);
            if core.active_tab == Some(tab_id) {
                core.active_tab = core.tabs.keys().next().copied();
            }
            tab
        };
        let (guard, subs) = tab.with(|state| {
            state.secret_lock = None;
            state.doc_token = None;
            (state.guard.take(), std::mem::take(&mut state.subs))
        });
        if let Some(guard) = &guard {
            guard.disarm_submit_guard(None);
        }
        drop(guard);
        drop(subs);
    }

    /// The tab a call names, or the active one, or a new blank one. Starts the browser first.
    pub async fn resolve_tab(&self, tab_id: &Value, cancel: Option<&CancellationToken>) -> Result<Arc<Tab>, Error> {
        self.ensure_started(cancel).await?;
        if !tab_id.is_null() {
            let number = js::to_number(tab_id);
            let found = (number.fract() == 0.0 && number >= 0.0).then(|| self.core.lock().tabs.get(&(number as u64)).cloned()).flatten();
            return found.ok_or_else(|| Error::new(format!("Tab {} is not open in the built-in browser.", js::number(number))));
        }
        {
            let mut core = self.core.lock();
            if let Some(tab) = core.active_tab.and_then(|id| core.tabs.get(&id).cloned()) {
                return Ok(tab);
            }
            if let Some(tab) = core.tabs.values().next().cloned() {
                core.active_tab = Some(tab.id);
                return Ok(tab);
            }
        }
        if self.attached_pane().is_some() {
            return Err(Error::new("The browser pane has no page."));
        }
        let cdp = self.cdp()?;
        let created = cdp.send("Target.createTarget", json!({"url": "about:blank"}), SendOptions::default().stoppable_by(cancel)).await?;
        let target = created.text("targetId").unwrap_or("").to_owned();
        self.attach_page_target(&target, true, cancel).await
    }

    /// The tab with that id, if it is open.
    /// Whether a call is running, or the browser is starting or closing.
    pub fn busy(&self) -> bool {
        self.in_flight.load(Ordering::SeqCst) > 0 || self.life.try_lock().is_err()
    }

    /// How many calls hold the browser now.
    pub fn in_flight(&self) -> usize {
        self.in_flight.load(Ordering::SeqCst)
    }

    /// A number for a new secret lock, to tell it from the one before.
    pub fn new_lock_serial(&self) -> u64 {
        self.serial.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// The tab of a DevTools target, while the engine knows it.
    pub fn tab_by_target(&self, target_id: &str) -> Option<Arc<Tab>> {
        let core = self.core.lock();
        core.tab_by_target.get(target_id).and_then(|id| core.tabs.get(id)).cloned()
    }

    pub fn tab(&self, id: u64) -> Option<Arc<Tab>> {
        self.core.lock().tabs.get(&id).cloned()
    }

    /// The active tab, if there is one.
    pub fn active_tab(&self) -> Option<Arc<Tab>> {
        let core = self.core.lock();
        core.active_tab.and_then(|id| core.tabs.get(&id).cloned())
    }

    pub fn tabs(&self) -> Vec<Arc<Tab>> {
        self.core.lock().tabs.values().cloned().collect()
    }

    pub(crate) fn active_tab_id(&self) -> Option<u64> {
        self.core.lock().active_tab
    }

    /// A call that holds the browser begins: a browser in use is neither closed nor restarted. `check` says whether the call may begin; it runs
    /// with the gate held, so that what it saw is still true when the call is counted. The call ends when the guard is dropped, also when the
    /// future that holds it is.
    pub fn admit<E>(&self, check: impl FnOnce() -> Result<(), E>) -> Result<CallGuard<'_>, E> {
        let _gate = self.gate.lock();
        check()?;
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        self.touch();
        Ok(CallGuard { engine: self })
    }

    /// Closes the browser and removes a private profile. Calls waiting for the browser fail.
    pub async fn close(&self) {
        let _life = self.life.lock().await;
        self.close_impl().await;
    }

    /// Closes the browser, forgets the persistent profile's contents, and gives whether it did.
    pub async fn clear_profile(&self) -> Value {
        self.close().await;
        let Some(data_dir) = &self.options.data_dir else { return json!({"cleared": false, "reason": "no_data_dir"}) };
        chromium::remove_private_profile_dir(&data_dir.join("browser-profile").join("default"));
        json!({"cleared": true})
    }

    async fn close_impl(&self) {
        let (cdp, child, profile, persistent, tabs) = {
            let mut core = self.core.lock();
            let taken = (core.cdp.take(), core.child.take(), core.profile_dir.take(), core.profile_persistent, core.tabs.keys().copied().collect::<Vec<_>>());
            core.profile_persistent = false;
            core.active_launch = None;
            taken
        };
        for tab in tabs {
            self.drop_tab(tab);
        }
        if let Some(pane) = self.attached_pane()
            && cdp.is_some()
            && child.is_none()
        {
            if let Some(cdp) = &cdp {
                cdp.close("Built-in browser closed.");
            }
            let _ = pane.close().await;
            return;
        }
        if let Some(cdp) = &cdp
            && !cdp.is_closed()
        {
            let _ = cdp.send("Browser.close", json!({}), SendOptions::default().millis(2500)).await;
            cdp.close("Built-in browser closed.");
        }
        if let Some(child) = child {
            let gone = |ms: u64| {
                let mut exited = child.exited.clone();
                async move { tokio::time::timeout(Duration::from_millis(ms), exited.wait_for(Option::is_some)).await.is_ok() }
            };
            if !gone(2500).await {
                child.signal(false);
                if !gone(1500).await {
                    child.signal(true);
                    gone(500).await;
                }
            }
        }
        if let (Some(dir), false) = (profile, persistent) {
            chromium::remove_private_profile_dir(&dir);
        }
    }
}

fn json_truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

fn text_or_empty(value: &Value) -> String {
    if json_truthy(value) { js::string(value) } else { String::new() }
}
