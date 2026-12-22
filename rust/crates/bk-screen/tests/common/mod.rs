//! Stand-ins for the tests: a source of pictures that does what it is told and says what it was asked, a host with a mode a test can change,
//! and an injector that only writes down what it was given. Nothing here touches a real screen or posts a real click.
#![allow(dead_code)]

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Result, Value};
use bk_core::BoxFuture;
use bk_linkextras::VideoMedia;
use bk_screen::{
    Bounds, Capture, Display, FrameRequest, Granted, InjectJob, Injector, Permissions, PointerAt, Pressure, Recording, Screen, ScreenConfig, ScreenHost, Shot,
};
use parking_lot::Mutex;
use tokio::sync::Notify;

/// A JPEG header that says `width` by `height`, followed by `fill` bytes: two pictures with different `fill` are different pictures.
pub fn jpeg(width: u16, height: u16, fill: u8) -> Vec<u8> {
    let mut bytes = vec![0xff, 0xd8, 0xff, 0xc0, 0, 17, 8];
    bytes.extend(height.to_be_bytes());
    bytes.extend(width.to_be_bytes());
    bytes.extend([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    bytes.extend([fill; 8]);
    bytes
}

/// A 640 by 480 picture that looks like `fill`.
pub fn shot(fill: u8) -> Shot {
    Shot { jpeg: jpeg(640, 480, fill), width: 640, height: 480 }
}

pub fn display(id: &str, width: u32, height: u32, primary: bool) -> Display {
    Display { id: id.into(), label: format!("Display {id}"), width, height, primary }
}

/// What a source was asked, and what is still running.
#[derive(Default)]
pub struct Counts {
    /// Captures begun.
    pub started: AtomicUsize,
    /// Captures that gave a picture or an error.
    pub finished: AtomicUsize,
    /// Captures dropped before they finished: the tool was stopped.
    pub dropped: AtomicUsize,
}

impl Counts {
    pub fn running(&self) -> usize {
        self.started.load(Ordering::SeqCst) - self.finished.load(Ordering::SeqCst) - self.dropped.load(Ordering::SeqCst)
    }
}

/// Counts a capture as dropped when it is dropped before it ended.
struct Running {
    counts: Arc<Counts>,
    done: bool,
}

impl Drop for Running {
    fn drop(&mut self) {
        if !self.done {
            self.counts.dropped.fetch_add(1, Ordering::SeqCst);
        }
    }
}

/// A source of pictures a test scripts. Set the fields before it is shared; change the `Mutex` ones whenever.
pub struct ScriptedCapture {
    pub displays: Mutex<std::result::Result<Vec<Display>, String>>,
    /// The next pictures (or failures). When it is empty the picture is `default_shot`.
    pub shots: Mutex<VecDeque<std::result::Result<Shot, String>>>,
    pub default_shot: Mutex<Shot>,
    /// Every capture waits this long (in the test's clock) before it answers.
    pub delay: Mutex<Duration>,
    pub asked: Mutex<Vec<FrameRequest>>,
    pub counts: Arc<Counts>,
    pub permissions: Mutex<Option<Permissions>>,
    pub knows_permissions: bool,
    pub pointer: Mutex<Option<PointerAt>>,
    pub has_pointer: bool,
    pub super_key: bool,
    pub can_record: bool,
    pub bounds: HashMap<String, Bounds>,
    pub granted: Mutex<Granted>,
    pub requested: Mutex<Vec<String>>,
    /// What it was asked to record, and the recordings it made.
    pub recordings: Mutex<Vec<(Recording, Arc<ScriptedVideo>)>>,
    /// A recording takes this long to start.
    pub record_delay: Mutex<Duration>,
}

impl ScriptedCapture {
    pub fn new(displays: Vec<Display>) -> Self {
        Self {
            displays: Mutex::new(Ok(displays)),
            shots: Mutex::default(),
            default_shot: Mutex::new(shot(1)),
            delay: Mutex::default(),
            asked: Mutex::default(),
            counts: Arc::default(),
            permissions: Mutex::default(),
            knows_permissions: false,
            pointer: Mutex::default(),
            has_pointer: false,
            super_key: false,
            can_record: false,
            bounds: HashMap::new(),
            granted: Mutex::new(Granted::OPEN),
            requested: Mutex::default(),
            recordings: Mutex::default(),
            record_delay: Mutex::default(),
        }
    }

    /// One 1920 by 1080 display, and one 800 by 600 display.
    pub fn two() -> Self {
        Self::new(vec![display("1", 1920, 1080, true), display("2", 800, 600, false)])
    }

    /// Every later picture that has nothing planned looks like `fill`.
    pub fn set_fill(&self, fill: u8) {
        *self.default_shot.lock() = shot(fill);
    }

    pub fn qualities(&self) -> Vec<u32> {
        self.asked.lock().iter().map(|request| request.quality).collect()
    }

    pub fn widths(&self) -> Vec<u32> {
        self.asked.lock().iter().map(|request| request.max_width).collect()
    }
}

impl Capture for ScriptedCapture {
    fn sources(&self) -> BoxFuture<Result<Vec<Display>>> {
        let answer = self.displays.lock().clone();
        Box::pin(async move { answer.map_err(Error::new) })
    }

    fn frame(&self, request: FrameRequest) -> BoxFuture<Result<Shot>> {
        self.asked.lock().push(request);
        let counts = self.counts.clone();
        counts.started.fetch_add(1, Ordering::SeqCst);
        let delay = *self.delay.lock();
        let next = self.shots.lock().pop_front();
        let fallback = self.default_shot.lock().clone();
        Box::pin(async move {
            let mut running = Running { counts: counts.clone(), done: false };
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            running.done = true;
            counts.finished.fetch_add(1, Ordering::SeqCst);
            match next {
                Some(Ok(shot)) => Ok(shot),
                Some(Err(sentence)) => Err(Error::new(sentence)),
                None => Ok(fallback),
            }
        })
    }

    fn record(&self, request: Recording) -> BoxFuture<Result<Arc<dyn VideoMedia>>> {
        let video = Arc::new(ScriptedVideo::new(request.formats.first().cloned().unwrap_or_default()));
        self.recordings.lock().push((request, video.clone()));
        let delay = *self.record_delay.lock();
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            Ok(video as Arc<dyn VideoMedia>)
        })
    }

    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        let answer = *self.permissions.lock();
        Box::pin(async move { answer })
    }

    fn knows_permissions(&self) -> bool {
        self.knows_permissions
    }

    fn pointer(&self) -> BoxFuture<Option<PointerAt>> {
        let answer = self.pointer.lock().clone();
        Box::pin(async move { answer })
    }

    fn has_pointer(&self) -> bool {
        self.has_pointer
    }

    /// With no bounds at all the source has none to give; with some, a display that is not among them is an error, as it can be on X11.
    fn input_bounds(&self, display: &str) -> Result<Option<Bounds>> {
        if self.bounds.is_empty() {
            return Ok(None);
        }
        self.bounds.get(display).copied().map(Some).ok_or_else(|| Error::new("The coordinates for that display are unavailable."))
    }

    fn super_key(&self) -> bool {
        self.super_key
    }

    fn can_record(&self) -> bool {
        self.can_record
    }

    fn granted(&self) -> BoxFuture<Granted> {
        let answer = *self.granted.lock();
        Box::pin(async move { answer })
    }

    fn request(&self, permission: bk_screen::Permission) -> BoxFuture<Result<Granted>> {
        self.requested.lock().push(permission.name().to_owned());
        let answer = *self.granted.lock();
        Box::pin(async move { Ok(answer) })
    }
}

/// A recording a test feeds by hand.
pub struct ScriptedVideo {
    mime: String,
    pieces: Mutex<VecDeque<Vec<u8>>>,
    more: Notify,
    pub closed: AtomicUsize,
}

impl ScriptedVideo {
    pub fn new(mime: String) -> Self {
        Self { mime, pieces: Mutex::default(), more: Notify::new(), closed: AtomicUsize::new(0) }
    }

    /// The next thing a read gives.
    pub fn feed(&self, bytes: &[u8]) {
        self.pieces.lock().push_back(bytes.to_vec());
        self.more.notify_waiters();
        self.more.notify_one();
    }
}

impl VideoMedia for ScriptedVideo {
    fn mime_type(&self) -> String {
        self.mime.clone()
    }

    fn read(&self) -> futures_util::future::BoxFuture<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            loop {
                if let Some(piece) = self.pieces.lock().pop_front() {
                    return Ok(piece);
                }
                if self.closed.load(Ordering::SeqCst) > 0 {
                    return Err(Error::new("closed"));
                }
                self.more.notified().await;
            }
        })
    }

    fn close(&self) {
        self.closed.fetch_add(1, Ordering::SeqCst);
        self.more.notify_waiters();
        self.more.notify_one();
    }
}

/// The host a test controls.
pub struct TestHost {
    pub mode: Mutex<String>,
    pub capture: Mutex<Option<Arc<dyn Capture>>>,
    pub unpaired: Mutex<HashSet<String>>,
    pub emitted: Mutex<Vec<(String, bool)>>,
    pub pressure: Mutex<Pressure>,
    pub logs: Mutex<Vec<String>>,
    /// The routes pressure was asked about.
    pub vias: Mutex<Vec<String>>,
    /// How many times the app was told to take the computer back for a person.
    pub takebacks: AtomicUsize,
}

impl TestHost {
    pub fn new(mode: &str, capture: Option<Arc<dyn Capture>>) -> Arc<Self> {
        Arc::new(Self {
            mode: Mutex::new(mode.into()),
            capture: Mutex::new(capture),
            unpaired: Mutex::default(),
            emitted: Mutex::default(),
            pressure: Mutex::default(),
            logs: Mutex::default(),
            vias: Mutex::default(),
            takebacks: AtomicUsize::new(0),
        })
    }

    pub fn set_mode(&self, mode: &str) {
        *self.mode.lock() = mode.into();
    }

    pub fn unpair(&self, device: &str) {
        self.unpaired.lock().insert(device.into());
    }
}

impl ScreenHost for TestHost {
    fn mode(&self) -> String {
        self.mode.lock().clone()
    }

    fn capture(&self) -> Option<Arc<dyn Capture>> {
        self.capture.lock().clone()
    }

    fn paired(&self, device_id: &str) -> bool {
        !self.unpaired.lock().contains(device_id)
    }

    fn emit(&self, device_id: &str, started: bool) {
        self.emitted.lock().push((device_id.into(), started));
    }

    fn pressure(&self, via: &str) -> Pressure {
        self.vias.lock().push(via.to_owned());
        *self.pressure.lock()
    }

    fn log(&self, line: &str) {
        self.logs.lock().push(line.into());
    }

    fn before_input(&self) -> BoxFuture<Result<()>> {
        self.takebacks.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }
}

/// What a recording injector keeps; the futures it returns hold it too.
#[derive(Default)]
pub struct Posted {
    /// Jobs that began, in the order the screen handed them over.
    pub begun: Mutex<Vec<InjectJob>>,
    /// Jobs that ended well, in the order they ended.
    pub ended: Mutex<Vec<InjectJob>>,
    /// Each job takes this long of the test's clock.
    pub delay: Mutex<Duration>,
    /// Fails the next job with this sentence.
    pub fail: Mutex<Option<String>>,
}

/// Writes down every job: when it began and when it ended.
#[derive(Default)]
pub struct RecordingInjector {
    pub posted: Arc<Posted>,
}

impl RecordingInjector {
    pub fn new() -> Arc<Self> {
        Arc::default()
    }

    /// The events of every job that ended, as the scripts read them, in the order they were posted.
    pub fn posted_json(&self) -> Vec<Vec<Value>> {
        self.posted.ended.lock().iter().map(|job| job.events.iter().map(|event| event.to_json()).collect()).collect()
    }

    /// The kind of each event that ended, flat: `["down", "move", "up"]`.
    pub fn kinds(&self) -> Vec<String> {
        self.posted.ended.lock().iter().flat_map(|job| job.events.iter().map(|event| event.to_json()["type"].as_str().unwrap_or_default().to_owned())).collect()
    }

    /// How many jobs ended.
    pub fn ended(&self) -> usize {
        self.posted.ended.lock().len()
    }

    /// How many jobs began.
    pub fn begun(&self) -> usize {
        self.posted.begun.lock().len()
    }
}

impl Injector for RecordingInjector {
    fn inject(&self, job: InjectJob) -> BoxFuture<Result<()>> {
        let posted = self.posted.clone();
        posted.begun.lock().push(job.clone());
        Box::pin(async move {
            let delay = *posted.delay.lock();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if let Some(sentence) = posted.fail.lock().take() {
                return Err(Error::coded("failure", sentence));
            }
            posted.ended.lock().push(job);
            Ok(())
        })
    }
}

/// A screen for `host` that posts input to `injector`, on a Linux that needs no tools.
pub fn screen_with(host: &Arc<TestHost>, injector: &Arc<RecordingInjector>) -> Screen {
    let mut config = ScreenConfig::for_platform("linux", Vec::new());
    config.injector = Some(injector.clone());
    Screen::new(host.clone(), config)
}
