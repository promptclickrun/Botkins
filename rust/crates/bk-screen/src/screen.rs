//! The computer's screen, for a phone that is allowed to see it (and, in "control" mode, to use it) (`desktop/desktop/link/screen.mjs`).
//!
//! The person chooses on the computer: off, view or control. Pictures come from a [`Capture`] the host gives. A phone asks for frames one
//! after another; each picture has a number that goes up when it changes, so a phone that already has number N asks "after N" and is
//! told "nothing new" instead of being sent the same picture again. A device that asked for a frame in the last 5 seconds is a viewer.
//!
//! Nothing runs while nobody looks: there is no timer without a viewer, a capture is taken only for a phone that asks, and a capture whose
//! last asker has gone is dropped, which stops its tool.
//!
//! A `Screen` starts tasks (a viewer's lease, the input queue), so it must be made, and its methods called, inside a Tokio runtime.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_credentials::tools;
use bk_linkextras::VideoStreams;
use futures_util::future::Shared;
use parking_lot::Mutex;
use tokio::{sync::oneshot, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    capture::{Capture, Display, Granted, NO_VIEWING, Permission},
    failure,
    input::{Event, Inject, Injector, InputTools, injector_for, mac_script},
    mac::{MacScreen, MacTools},
    tab::TabSource,
};

/// The modes of the screen.
pub const MODES: [&str; 3] = ["off", "view", "control"];
pub(crate) const POLL_MS: u64 = 300;
pub(crate) const MAX_POLL_MS: u64 = 1500;
pub(crate) const WAIT_MS: u64 = 1500;
pub(crate) const CONGESTED_WAIT_MS: u64 = 350;
pub(crate) const CONGESTED_STEP_MS: u64 = 50;
/// How long a viewer stays one without asking again.
pub const VIEWER_MS: u64 = 5000;
const DISPLAYS_TTL: Duration = Duration::from_millis(5000);
const LOOKUP_TTL: Duration = Duration::from_millis(5000);
pub(crate) const MAX_PENDING: usize = 8;
pub(crate) const MAX_SIZES: usize = 8;
pub(crate) const MAX_JPEG: usize = 3 * 1024 * 1024;
/// While a phone scrolls or drags, frames are taken at this JPEG quality at most, so they are smaller and come back sooner.
pub const MOTION_QUALITY: u32 = 50;
/// Full quality returns once input has been still for this long.
pub const MOTION_SETTLE_MS: u64 = 200;

/// How loaded the way to a phone is: below 0.35 nothing changes, from there pictures shrink, from 0.7 the route is congested.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Pressure {
    pub level: f64,
    pub congested: bool,
}

impl Pressure {
    /// A level from 0 to 1 that is congested from 0.7. A number that is not one is no pressure.
    pub fn from_level(raw: f64) -> Self {
        let level = if raw.is_finite() { raw.clamp(0.0, 1.0) } else { 0.0 };
        Self { level, congested: level >= 0.7 }
    }
}

/// What the screen needs of the host that runs it. Every method has a default for a host that has nothing to say.
pub trait ScreenHost: Send + Sync {
    /// The person's choice: "off", "view" or "control".
    fn mode(&self) -> String;

    /// The source of pictures, when the app has one.
    fn capture(&self) -> Option<Arc<dyn Capture>> {
        None
    }

    /// Whether the device is still paired.
    fn paired(&self, _device_id: &str) -> bool {
        true
    }

    /// A device started (`true`) or stopped (`false`) viewing.
    fn emit(&self, _device_id: &str, _started: bool) {}

    /// How loaded the route a call came by (`"http"`, `"peer"` or `"relay"`) is.
    fn pressure(&self, _via: &str) -> Pressure {
        Pressure::default()
    }

    /// Where a failure in a timer is written. Timers never fail a caller.
    fn log(&self, _line: &str) {}

    /// Runs before a phone's input is posted (the app takes the computer back from a bot that is using it).
    fn before_input(&self) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }

    /// The bot's browser as a source of its own, when there is one.
    fn tab(&self) -> Option<Arc<dyn TabSource>> {
        None
    }
}

/// Reads one variable of this process's environment.
pub type EnvReader = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// How a `Screen` is set up.
#[derive(Clone)]
pub struct ScreenConfig {
    /// Where tools are looked for.
    pub dirs: Vec<PathBuf>,
    /// "darwin", "linux" or "win32".
    pub platform: String,
    /// How long a viewer stays one without asking again.
    pub idle: Duration,
    /// Replaces the system's input injector (a test uses it, so nothing is clicked).
    pub injector: Option<Arc<dyn Injector>>,
    /// The source used when the host has none: on macOS, the system's own tools.
    pub fallback: Option<Arc<dyn Capture>>,
    /// The programs the injectors start.
    pub tools: InputTools,
    /// This process's environment (`XDG_SESSION_TYPE`, `DISPLAY`, `XAUTHORITY`).
    pub env: EnvReader,
}

impl ScreenConfig {
    /// For `platform`, with the system's tools and this process's environment.
    pub fn for_platform(platform: &str, dirs: Vec<PathBuf>) -> Self {
        let fallback: Option<Arc<dyn Capture>> =
            (platform == "darwin").then(|| Arc::new(MacScreen::new(dirs.clone(), MacTools::default())) as Arc<dyn Capture>);
        Self {
            dirs,
            platform: platform.to_owned(),
            idle: Duration::from_millis(VIEWER_MS),
            injector: None,
            fallback,
            tools: InputTools::default(),
            env: Arc::new(|name| std::env::var(name).ok()),
        }
    }
}

impl Default for ScreenConfig {
    fn default() -> Self {
        Self::for_platform(tools::this_platform(), tools::search_dirs(None))
    }
}

/// A picture the screen took.
pub(crate) struct Frame {
    pub seq: i64,
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

pub(crate) type Grabbed = std::result::Result<Arc<Frame>, Error>;
pub(crate) type GrabFuture = Shared<futures_util::future::BoxFuture<'static, Grabbed>>;

pub(crate) struct Inflight {
    pub id: u64,
    pub key: String,
    pub fut: GrabFuture,
    pub waiters: usize,
}

#[derive(Clone)]
pub(crate) struct Cursor {
    pub hash: String,
    pub seq: i64,
}

/// One capture lane for a display: a cursor per recent size and quality, and the capture in flight.
pub(crate) struct ShotEntry {
    pub seq: i64,
    pub sizes: Vec<(String, Cursor)>,
    pub inflight: Option<Inflight>,
    pub unchanged: u32,
    pub last_width: u32,
    pub last_height: u32,
}

/// Someone who asked for a frame and has not been answered yet.
pub(crate) struct Reader {
    pub id: u64,
    pub device_id: String,
    pub display_key: String,
    pub refresh: bool,
    pub superseded: AtomicBool,
    /// Cancelled when the reader is superseded, its device stops or the screen pauses.
    pub cancel: CancellationToken,
}

pub(crate) struct Viewer {
    pub since: i64,
    pub timer: tokio::task::AbortHandle,
}

/// A button a phone holds down.
#[derive(Clone)]
pub(crate) struct Held {
    pub device_id: String,
    pub display: Display,
    pub x: f64,
    pub y: f64,
}

pub(crate) struct Job {
    pub device_id: String,
    pub stopped: AtomicBool,
}

pub(crate) struct Lookup {
    pub screen_recording: Option<bool>,
    pub accessibility: bool,
}

pub(crate) struct CuaFrame {
    pub seq: i64,
    pub at: Instant,
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

pub(crate) struct Activity {
    pub at: Instant,
    pub value: Value,
}

pub(crate) type Tail = Shared<oneshot::Receiver<()>>;

#[derive(Default)]
pub(crate) struct State {
    pub held: Option<Held>,
    pub inputs: Vec<Arc<Job>>,
    pub lookups: Option<(Instant, Arc<dyn Capture>, Arc<Lookup>)>,
    pub readers: HashMap<u64, Arc<Reader>>,
    pub shots: HashMap<String, ShotEntry>,
    pub motion: HashMap<String, Instant>,
    pub viewing: HashMap<String, Viewer>,
    pub displays: Option<(Instant, Vec<Display>)>,
    pub bot_activity: Option<Activity>,
    pub activity_seq: i64,
    pub cua_frame: Option<CuaFrame>,
    pub tail: Option<Tail>,
}

pub(crate) struct Inner {
    pub host: Arc<dyn ScreenHost>,
    pub config: ScreenConfig,
    pub video: Arc<VideoStreams>,
    pub state: Mutex<State>,
    pub ids: AtomicU64,
    pub runtime: tokio::runtime::Handle,
}

/// The screen. It is cheap to clone; every clone is the same screen.
#[derive(Clone)]
pub struct Screen {
    pub(crate) inner: Arc<Inner>,
}

impl Screen {
    /// A screen for `host`. Needs a Tokio runtime.
    pub fn new(host: Arc<dyn ScreenHost>, config: ScreenConfig) -> Self {
        let inner = Inner {
            host,
            config,
            video: VideoStreams::new(),
            state: Mutex::new(State::default()),
            ids: AtomicU64::new(1),
            runtime: tokio::runtime::Handle::current(),
        };
        Self { inner: Arc::new(inner) }
    }

    /// The person's choice: "off", "view" or "control".
    pub fn mode(&self) -> String {
        self.inner.host.mode()
    }

    /// Whether a device is still paired.
    pub fn paired(&self, device_id: &str) -> bool {
        self.inner.host.paired(device_id)
    }

    /// How long a viewer stays one without asking again.
    pub fn idle_ms(&self) -> u64 {
        self.inner.config.idle.as_millis() as u64
    }

    /// Refuses unless the screen is switched to at least `mode` ("view" or "control").
    pub fn need(&self, mode: &str) -> Result<()> {
        self.inner.need(mode)
    }

    /// The pictures and recordings of a display; the app's source, else the fallback.
    pub fn source(&self) -> Option<Arc<dyn Capture>> {
        self.inner.source()
    }

    /// What posts clicks and keys here, for a bot that uses this computer: the same one a phone's are
    /// posted with. Who may use it, and where, is for the caller to check.
    pub fn injector(&self) -> Result<Arc<dyn Injector>> {
        self.inner.injector()
    }

    /// The displays, reused for 5 seconds.
    pub async fn displays(&self) -> Result<Vec<Display>> {
        self.inner.displays().await
    }

    /// Why a phone can't control the screen, or nothing.
    pub fn control_problem(&self) -> Option<String> {
        self.inner.control_problem()
    }

    /// What the system has allowed so far, for the page of Settings › Phone.
    pub async fn granted(&self) -> Granted {
        match self.source() {
            Some(source) => source.granted().await,
            None => Granted::OPEN,
        }
    }

    /// Asks the system for a permission, and opens the page where it is switched on (`requestScreenPermission`).
    pub async fn request_permission(&self, name: &str) -> Result<Granted> {
        let source = self.source();
        if let Some(refusal) = source.as_ref().and_then(|source| source.refusal()) {
            return Err(refusal);
        }
        let permission = Permission::parse(name)?;
        match source {
            Some(source) => source.request(permission).await,
            None => Err(failure(NO_VIEWING)),
        }
    }
}

impl Inner {
    pub fn source(&self) -> Option<Arc<dyn Capture>> {
        self.host.capture().or_else(|| self.config.fallback.clone())
    }

    pub fn next_id(&self) -> u64 {
        self.ids.fetch_add(1, Ordering::Relaxed)
    }

    pub fn need(&self, mode: &str) -> Result<()> {
        let now = self.host.mode();
        if now == "off" {
            return Err(failure("Screen sharing is off. Turn it on in the app on your computer."));
        }
        if mode == "control" && now != "control" {
            return Err(failure("Controlling the screen is off. Turn it on in the app on your computer."));
        }
        Ok(())
    }

    pub fn log(&self, line: &str) {
        self.host.log(line);
    }

    pub async fn displays(&self) -> Result<Vec<Display>> {
        if let Some((at, list)) = &self.state.lock().displays
            && at.elapsed() < DISPLAYS_TTL
        {
            return Ok(list.clone());
        }
        let Some(source) = self.source() else { return Err(failure(NO_VIEWING)) };
        let raw = source.sources().await?;
        let list: Vec<Display> = raw.into_iter().map(|display| Display { label: js::head(&display.label, 80).to_owned(), ..display }).collect();
        self.state.lock().displays = Some((Instant::now(), list.clone()));
        Ok(list)
    }

    /// The display with `id`, or the main one when none is named.
    pub async fn pick(&self, id: &Value) -> Result<Display> {
        let list = self.displays().await?;
        let found =
            if id.is_null() { list.iter().find(|display| display.primary).or(list.first()) } else { list.iter().find(|display| display.id == js::string(id)) };
        found.cloned().ok_or_else(|| failure("That display isn't available."))
    }

    pub fn control_problem(&self) -> Option<String> {
        if self.config.injector.is_some() {
            return None;
        }
        match injector_for(&self.config.platform, &self.config.dirs, &self.config.tools, &*self.config.env) {
            Inject::Problem(problem) => Some(problem),
            Inject::Ready(_) => None,
        }
    }

    /// What `info` learns about permissions, reused for 5 seconds so a phone asking again and again costs one lookup.
    pub async fn lookup(&self, source: &Arc<dyn Capture>) -> Arc<Lookup> {
        if let Some((at, kept, value)) = &self.state.lock().lookups
            && Arc::ptr_eq(kept, source)
            && at.elapsed() < LOOKUP_TTL
        {
            return value.clone();
        }
        let raw = if source.knows_permissions() { source.permissions().await } else { None };
        let value = Arc::new(Lookup {
            screen_recording: raw.and_then(|permissions| permissions.screen_recording),
            accessibility: self.accessibility(Some(source), Some(raw)).await,
        });
        self.state.lock().lookups = Some((Instant::now(), source.clone(), value.clone()));
        value
    }

    /// Whether this app may post clicks and keys: the source knows, else macOS is asked, else it is assumed.
    pub async fn accessibility(&self, source: Option<&Arc<dyn Capture>>, known: Option<Option<crate::capture::Permissions>>) -> bool {
        let knows = source.is_some_and(|source| source.knows_permissions());
        let raw = match known {
            Some(raw) => raw,
            None if knows => source.expect("a source that knows").permissions().await,
            None => None,
        };
        if let Some(raw) = raw {
            return raw.accessibility != Some(false);
        }
        // A source that can't say is trusted; so is a test's injector.
        if knows || self.config.injector.is_some() {
            return true;
        }
        if self.config.platform == "darwin" {
            let info = mac_script(&json!({ "action": "info" }), &self.config.dirs, &self.config.tools.osascript).await.unwrap_or_else(|_| json!({}));
            return info.flag("accessibility") == Some(true);
        }
        true
    }

    /// The injector in use, or why there is none.
    pub fn injector(&self) -> Result<Arc<dyn Injector>> {
        if let Some(injector) = &self.config.injector {
            return Ok(injector.clone());
        }
        match injector_for(&self.config.platform, &self.config.dirs, &self.config.tools, &*self.config.env) {
            Inject::Ready(injector) => Ok(injector),
            Inject::Problem(problem) => Err(failure(&problem)),
        }
    }
}

pub(crate) fn event_at(events: &[Event]) -> Option<(f64, f64)> {
    events.iter().rev().find_map(Event::at)
}
