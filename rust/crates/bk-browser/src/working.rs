//! The working tab: the one browser tab that bots drive and the person may watch, take over for private entry, and hand back.
//!
//! Follows desktop/desktop/browser/working-tab.mjs and working-page.mjs. There is one lane for the whole workspace: a tool that reads or writes
//! a page runs in it one at a time, and `pause` drains it. A viewer (the phone or the app) sees pictures of the tab, can take control (which
//! pauses every tool) and must hand back with private fields cleared. `WorkingPage` is the built-in browser's tab, `PairedPage` a tab of a paired
//! browser extension reached through a [`Transport`].

use std::{
    collections::{HashSet, VecDeque},
    future::Future,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Value, js, json, json::json as obj, now_ms};
use bk_core::BoxFuture;
use futures_util::future::{FutureExt, Shared};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
use tokio::sync::{oneshot, watch};

use crate::{
    cdp::CdpClient,
    engine::{Hooks, NativeBrowserEngine, Tab},
    input::{MAX_TEXT, clean_events, jpeg_size},
    router::is_native_selector,
    scripts,
};

fn paused() -> Error {
    Error::new("Tools are paused for private entry. Request browser_snapshot on the original tab to resume from chat.")
}
fn checkout_paused() -> Error {
    Error::new("This checkout tab is paused for verification. Other tabs are available.")
}
fn changed() -> Error {
    Error::new("The working tab changed. Show browser again.")
}
fn stopped() -> Error {
    Error::new("This browser viewer has closed.")
}

const OBSERVATIONS: [&str; 4] = ["browser_snapshot", "computer_observe", "computer_desktop", "screen.capture"];
/// These names resolve to a single tab below the router. Arbitrary scripting, restart, computer capture and credential operations can reach
/// beyond a tab.
const ROUTED_TOOLS: [&str; 14] = [
    "browser_open",
    "browser_list",
    "browser_tabs",
    "browser_navigate",
    "browser_close_tab",
    "browser_snapshot",
    "browser_screenshot",
    "browser_click",
    "browser_type",
    "browser_select",
    "browser_press",
    "browser_scroll",
    "browser_wait",
    "browser_batch",
];

fn family(name: &str) -> &'static str {
    if name.starts_with("computer_") || name.starts_with("screen.") { "computer" } else { "browser" }
}

/// `Number.isSafeInteger` on a tab id that is not negative.
fn safe_id(value: &Value) -> Option<u64> {
    json::whole(value).and_then(|id| u64::try_from(id).ok()).filter(|id| *id < 1 << 53)
}

/// A check that a step is still allowed: called before and after each part of a tool's work.
pub type Check = Arc<dyn Fn() -> Result<(), Error> + Send + Sync>;

/// The sha256 of text or bytes, in hex.
fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn pause_for(ms: i64) {
    if ms > 0 {
        tokio::time::sleep(Duration::from_millis(ms as u64)).await;
    }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Pages

/// What a paired browser extension answers, for the pictures and input of its tab.
#[async_trait]
pub trait Transport: Send + Sync {
    /// Whether the paired browser is connected.
    fn available(&self) -> bool;
    /// Sends `{action, ...}` ("frame", "input", "release", "back") and waits for the answer.
    async fn send(&self, message: Value) -> Result<Value, Error>;
}

/// The tab of a paired browser. These live frames belong to the owner, never to the model or the file store.
pub struct PairedPage {
    transport: Arc<dyn Transport>,
    state: Mutex<PairedState>,
}

#[derive(Default)]
struct PairedState {
    seq: u64,
    next_frame: i64,
    hash: Option<String>,
    capturing: bool,
}

impl PairedPage {
    pub fn new(transport: Arc<dyn Transport>) -> Self {
        Self { transport, state: Mutex::new(PairedState::default()) }
    }

    pub fn live(&self) -> bool {
        self.transport.available()
    }

    pub fn check(&self) -> Result<(), Error> {
        if self.live() { Ok(()) } else { Err(Error::new("The paired browser disconnected. Reconnect it and show the browser again.")) }
    }

    async fn frame(&self, after: &Value, check: &Check) -> Result<Value, Error> {
        {
            let mut state = self.state.lock();
            if state.capturing {
                return Err(Error::new("A browser picture is already on the way."));
            }
            state.capturing = true;
        }
        let done = async {
            let wait = self.state.lock().next_frame - now_ms();
            pause_for(wait).await;
            check()?;
            self.check()?;
            let answer = self.transport.send(obj!({"action": "frame"})).await?;
            check()?;
            let jpeg = answer.at("jpeg");
            let hash = hex_digest(js::string(jpeg).as_bytes());
            let mut state = self.state.lock();
            if state.hash.as_deref() != Some(hash.as_str()) {
                state.hash = Some(hash);
                state.seq += 1;
            }
            let seq = state.seq;
            let current = json::whole(after) == Some(seq as i64);
            state.next_frame = now_ms() + if current { 550 } else { 120 };
            let mut out = Map::new();
            out.put("display", "working-tab");
            out.put("seq", seq);
            out.put("width", answer.at("width").clone());
            out.put("height", answer.at("height").clone());
            if !current {
                out.put("jpeg", jpeg.clone());
            }
            Ok(Value::Object(out))
        }
        .await;
        self.state.lock().capturing = false;
        done
    }

    async fn input(&self, events: &[Value], check: &Check) -> Result<(), Error> {
        self.check()?;
        check()?;
        if self.state.lock().seq == 0 {
            return Err(Error::new("Wait for the first picture."));
        }
        self.transport.send(obj!({"action": "input", "events": events})).await?;
        self.state.lock().next_frame = 0;
        Ok(())
    }

    async fn acquire(&self) -> Result<(), Error> {
        self.transport.send(obj!({"action": "input", "events": []})).await.map(|_| ())
    }

    async fn release(&self) -> Result<(), Error> {
        if self.live() {
            self.transport.send(obj!({"action": "release"})).await?;
        }
        Ok(())
    }

    /// Whether the extension says the tab is closed.
    async fn hand_back(&self) -> Result<bool, Error> {
        self.check()?;
        Ok(self.transport.send(obj!({"action": "back"})).await?.yes("closed"))
    }
}

/// The key names a viewer sends, as DevTools names them, with their virtual key codes.
fn named_key(name: &str) -> Option<(&'static str, u32)> {
    Some(match name {
        "enter" => ("Enter", 13),
        "tab" => ("Tab", 9),
        "escape" => ("Escape", 27),
        "backspace" => ("Backspace", 8),
        "delete" => ("Delete", 46),
        "space" => (" ", 32),
        "left" => ("ArrowLeft", 37),
        "up" => ("ArrowUp", 38),
        "right" => ("ArrowRight", 39),
        "down" => ("ArrowDown", 40),
        "home" => ("Home", 36),
        "end" => ("End", 35),
        "pageup" => ("PageUp", 33),
        "pagedown" => ("PageDown", 34),
        _ => return None,
    })
}

fn modifier_mask(name: &str) -> i64 {
    match name {
        "alt" => 1,
        "ctrl" => 2,
        "cmd" | "super" => 4,
        "shift" => 8,
        _ => 0,
    }
}

#[derive(Clone)]
struct Held {
    x: f64,
    y: f64,
    button: &'static str,
    click_count: u32,
}

impl Held {
    fn params(&self) -> Map {
        let mut out = Map::new();
        out.put("x", json::number(self.x));
        out.put("y", json::number(self.y));
        out.put("button", self.button);
        out.put("clickCount", self.click_count);
        out
    }
}

#[derive(Default)]
struct PageState {
    seq: u64,
    hash: Option<String>,
    next_frame: i64,
    capturing: bool,
    held: Option<Held>,
    viewport: Option<(f64, f64, u64)>,
}

/// A tab of the built-in browser, pinned to the pipe and the DevTools session it had when the viewer opened. A viewer never launches, switches
/// or resolves a tab. Neither a display injector nor a bot screenshot is involved.
pub struct WorkingPage {
    engine: Arc<NativeBrowserEngine>,
    cdp: CdpClient,
    /// The tab this page shows.
    pub tab: Arc<Tab>,
    session_id: String,
    state: Mutex<PageState>,
}

impl WorkingPage {
    /// The page of a tab the engine has, or nothing when it has none by that id or the browser isn't running.
    pub fn new(engine: &Arc<NativeBrowserEngine>, tab_id: u64) -> Option<Self> {
        let cdp = engine.cdp().ok()?;
        let tab = engine.tab(tab_id)?;
        let session_id = tab.session().unwrap_or_default().to_owned();
        Some(Self { engine: engine.clone(), cdp, tab, session_id, state: Mutex::new(PageState::default()) })
    }

    /// Whether the page is still the one that was pinned: the same pipe, the same tab, the same session.
    pub fn live(&self) -> bool {
        self.cdp.same(&self.engine.cdp().unwrap_or_else(|_| self.cdp.clone()))
            && !self.cdp.is_closed()
            && self.engine.cdp().is_ok()
            && self.engine.tab(self.tab.id).is_some_and(|tab| Arc::ptr_eq(&tab, &self.tab) && tab.session().unwrap_or_default() == self.session_id)
    }

    pub fn check(&self) -> Result<(), Error> {
        if !self.live() {
            return Err(Error::new("The working tab closed. Open the browser again."));
        }
        let payments = self.engine.payments();
        if payments.busy() || payments.locked() {
            return Err(Error::new("The checkout picture is hidden while payment details are protected."));
        }
        if self.tab.secret_lock().is_some_and(|lock| lock.has_visible_secret) {
            return Err(Error::new("The tab contains a visible private value. Finish entry in the browser first."));
        }
        Ok(())
    }

    /// One DevTools command to the page. A protocol error can carry the arguments, text included, so no error of the browser leaves here.
    async fn send(&self, method: &str, params: Value) -> Result<Value, Error> {
        self.check()?;
        let mut options = self.tab.options(None, Some(5000));
        options.session = Some(self.session_id.clone());
        match self.cdp.send(method, params, options).await {
            Ok(result) => {
                self.check()?;
                Ok(result)
            }
            Err(_) => Err(Error::new("The working tab didn't respond. Try again.")),
        }
    }

    async fn frame(&self, after: &Value, check: &Check) -> Result<Value, Error> {
        {
            let mut state = self.state.lock();
            if state.capturing {
                return Err(Error::new("A browser picture is already on the way."));
            }
            state.capturing = true;
        }
        let done = self.take_frame(after, check).await;
        self.state.lock().capturing = false;
        done
    }

    async fn take_frame(&self, after: &Value, check: &Check) -> Result<Value, Error> {
        let wait = self.state.lock().next_frame - now_ms();
        pause_for(wait).await;
        check()?;
        self.state.lock().next_frame = now_ms() + 250;
        let version = self.tab.navigation_version();
        let metrics = self.send("Page.getLayoutMetrics", obj!({})).await?;
        let view = metrics.at("cssVisualViewport");
        let read = |key: &str| view.at(key).as_f64().filter(|number| number.is_finite());
        let (Some(width), Some(height), Some(x), Some(y)) = (read("clientWidth"), read("clientHeight"), read("pageX"), read("pageY")) else {
            return Err(Error::new("The browser has no picture yet."));
        };
        if width < 1.0 || height < 1.0 {
            return Err(Error::new("The browser has no picture yet."));
        }
        let scale = 1f64.min(1280.0 / width).min(1280.0 / height);
        check()?;
        let shot = self
            .send(
                "Page.captureScreenshot",
                obj!({"format": "jpeg", "quality": 65, "captureBeyondViewport": false, "fromSurface": true,
                    "clip": {"x": json::number(x), "y": json::number(y), "width": json::number(width), "height": json::number(height), "scale": json::number(scale)}}),
            )
            .await?;
        check()?;
        let data = shot.text("data").unwrap_or_default();
        if data.is_empty() || data.len() > 1024 * 1024 || !data.starts_with("/9") {
            return Err(Error::new("Couldn't use the browser picture."));
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).unwrap_or_default();
        let hash = hex_digest(&bytes);
        let mut state = self.state.lock();
        if state.hash.as_deref() != Some(hash.as_str()) {
            state.hash = Some(hash);
            state.seq += 1;
        } else if json::whole(after) == Some(state.seq as i64) {
            state.next_frame = now_ms() + 600;
        }
        state.viewport = Some((width, height, version));
        let (out_width, out_height) = jpeg_size(&bytes).map_or((json::number(width), json::number(height)), |(w, h)| (w.into(), h.into()));
        let mut out = Map::new();
        out.put("display", "working-tab");
        out.put("seq", state.seq);
        out.put("width", out_width);
        out.put("height", out_height);
        if json::whole(after) != Some(state.seq as i64) {
            out.put("jpeg", data);
        }
        Ok(Value::Object(out))
    }

    async fn release(&self) -> Result<(), Error> {
        if !self.live() {
            return Ok(());
        }
        let held = self.state.lock().held.take();
        let Some(held) = held else { return Ok(()) };
        let mut params = held.params();
        params.put("type", "mouseReleased");
        params.put("buttons", 0);
        self.send("Input.dispatchMouseEvent", Value::Object(params)).await.map(|_| ())
    }

    async fn input(&self, events: &[Value], check: &Check) -> Result<(), Error> {
        for event in events {
            check()?;
            let viewport = self.state.lock().viewport;
            let Some((width, height, version)) = viewport.filter(|(_, _, version)| self.tab.navigation_version() == *version) else {
                return Err(Error::new("The page changed. Wait for the new picture."));
            };
            let _ = version;
            let kind = event.text("type").unwrap_or_default();
            if kind == "text" {
                self.send("Input.insertText", obj!({"text": event.at("text")})).await?;
            } else if kind == "key" {
                self.press_key(event).await?;
            } else {
                let x = (width - 1.0).min(event.at("x").as_f64().unwrap_or(0.0) * width);
                let y = (height - 1.0).min(event.at("y").as_f64().unwrap_or(0.0) * height);
                self.pointer(kind, event, x, y, check).await?;
            }
        }
        let mut state = self.state.lock();
        state.next_frame = state.next_frame.min(now_ms() + 250);
        Ok(())
    }

    async fn press_key(&self, event: &Value) -> Result<(), Error> {
        let name = event.text("key").unwrap_or_default();
        let (key, code) = match named_key(name) {
            Some((key, code)) => (key.to_owned(), code),
            None => (name.to_owned(), name.to_uppercase().encode_utf16().next().map_or(0, u32::from)),
        };
        let modifiers = event.list("modifiers").iter().fold(0, |value, modifier| value | modifier_mask(modifier.as_str().unwrap_or_default()));
        let params = |kind: &str, text: Option<&str>| {
            let mut out = Map::new();
            out.put("key", key.as_str());
            out.put("windowsVirtualKeyCode", code);
            out.put("modifiers", modifiers);
            out.put("type", kind);
            if let Some(text) = text {
                out.put("text", text);
            }
            Value::Object(out)
        };
        let text = if modifiers & 7 != 0 {
            None
        } else if key == "Enter" {
            Some("\r")
        } else if js::len(&key) == 1 {
            Some(key.as_str())
        } else {
            None
        };
        self.send("Input.dispatchKeyEvent", params("keyDown", text)).await?;
        self.send("Input.dispatchKeyEvent", params("keyUp", None)).await?;
        Ok(())
    }

    async fn pointer(&self, kind: &str, event: &Value, x: f64, y: f64, check: &Check) -> Result<(), Error> {
        let mouse = |params: Value| {
            let mut out = Map::new();
            out.put("x", json::number(x));
            out.put("y", json::number(y));
            if let Value::Object(more) = params {
                out.extend(more);
            }
            Value::Object(out)
        };
        let hold = |change: &mut Option<Held>| {
            if let Some(held) = change {
                held.x = x;
                held.y = y;
            }
        };
        if kind == "scroll" {
            self.send("Input.dispatchMouseEvent", mouse(obj!({"type": "mouseWheel", "deltaX": event.at("dx"), "deltaY": event.at("dy")}))).await?;
        } else if kind == "move" {
            let held = {
                let mut state = self.state.lock();
                hold(&mut state.held);
                state.held.clone()
            };
            let button = held.as_ref().map_or("none", |held| held.button);
            self.send("Input.dispatchMouseEvent", mouse(obj!({"type": "mouseMoved", "button": button, "buttons": i32::from(held.is_some())}))).await?;
        } else if kind == "up" {
            hold(&mut self.state.lock().held);
            self.release().await?;
        } else {
            self.release().await?;
            let right = kind == "rightClick";
            check()?;
            let held = Held { x, y, button: if right { "right" } else { "left" }, click_count: if kind == "doubleClick" { 2 } else { 1 } };
            self.state.lock().held = Some(held.clone());
            let mut params = held.params();
            params.insert("x".into(), json::number(x));
            params.put("type", "mousePressed");
            params.put("buttons", if right { 2 } else { 1 });
            self.send("Input.dispatchMouseEvent", Value::Object(params)).await?;
            if kind != "down" {
                self.release().await?;
            }
        }
        Ok(())
    }

    /// Checks in the engine's isolated world that no private field has a value, then forgets the tab's references. Only a boolean leaves the
    /// page, never a field value.
    async fn hand_back(&self) -> Result<(), Error> {
        self.check()?;
        let (context, _) = self.engine.get_isolated_world(&self.tab, None).await?;
        let result = self.send("Runtime.evaluate", obj!({"contextId": context, "returnByValue": true, "expression": scripts::HAND_BACK_CHECK})).await?;
        if result.at("result").at("value") != &Value::Bool(true) {
            return Err(Error::new("Finish or clear private fields before handing back."));
        }
        self.tab.with(|state| {
            state.ref_map.clear();
            state.prev_ref_keys.clear();
        });
        Ok(())
    }
}

/// A tab of either kind.
pub enum Page {
    Native(WorkingPage),
    Paired(PairedPage),
}

impl Page {
    pub fn live(&self) -> bool {
        match self {
            Self::Native(page) => page.live(),
            Self::Paired(page) => page.live(),
        }
    }
    pub fn check(&self) -> Result<(), Error> {
        match self {
            Self::Native(page) => page.check(),
            Self::Paired(page) => page.check(),
        }
    }
    async fn frame(&self, after: &Value, check: &Check) -> Result<Value, Error> {
        match self {
            Self::Native(page) => page.frame(after, check).await,
            Self::Paired(page) => page.frame(after, check).await,
        }
    }
    async fn input(&self, events: &[Value], check: &Check) -> Result<(), Error> {
        match self {
            Self::Native(page) => page.input(events, check).await,
            Self::Paired(page) => page.input(events, check).await,
        }
    }
    async fn acquire(&self) -> Result<(), Error> {
        match self {
            Self::Native(_) => Ok(()),
            Self::Paired(page) => page.acquire().await,
        }
    }
    async fn release(&self) -> Result<(), Error> {
        match self {
            Self::Native(page) => page.release().await,
            Self::Paired(page) => page.release().await,
        }
    }
    /// Whether the tab was closed (only a paired browser can say so).
    async fn hand_back(&self) -> Result<bool, Error> {
        match self {
            Self::Native(page) => page.hand_back().await.map(|()| false),
            Self::Paired(page) => page.hand_back().await,
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The lane

static SERIAL: AtomicU64 = AtomicU64::new(1);

tokio::task_local! {
    /// The lane and the job that the running tool belongs to: a tool that calls another guarded one is not queued behind itself.
    static ACTIVE: (u64, u64);
}

#[derive(Default)]
struct LaneState {
    active: Option<u64>,
    queue: VecDeque<(u64, oneshot::Sender<Result<(), Error>>)>,
}

struct Lane {
    id: u64,
    state: Mutex<LaneState>,
    finished: watch::Sender<u64>,
}

/// A place in the lane, kept until the work is done or the caller goes away.
struct Slot {
    lane: Arc<Lane>,
    id: u64,
    grant: Option<oneshot::Receiver<Result<(), Error>>>,
}

impl Lane {
    fn enter(self: &Arc<Self>) -> Result<Slot, Error> {
        let id = SERIAL.fetch_add(1, Ordering::Relaxed);
        let mut state = self.state.lock();
        if state.active.is_none() && state.queue.is_empty() {
            state.active = Some(id);
            return Ok(Slot { lane: self.clone(), id, grant: None });
        }
        if state.queue.len() >= 32 {
            return Err(Error::new("Too many browser actions are waiting."));
        }
        let (send, receive) = oneshot::channel();
        state.queue.push_back((id, send));
        Ok(Slot { lane: self.clone(), id, grant: Some(receive) })
    }

    fn active(&self) -> Option<u64> {
        self.state.lock().active
    }

    /// Refuses every job that waits.
    fn reject_waiting(&self, error: &Error) {
        let waiting: Vec<_> = self.state.lock().queue.drain(..).collect();
        for (_, send) in waiting {
            let _ = send.send(Err(error.clone()));
        }
    }

    /// Ends when the job that is running now has ended.
    fn drained(&self) -> BoxFuture<()> {
        let Some(id) = self.active() else { return Box::pin(async {}) };
        let mut finished = self.finished.subscribe();
        Box::pin(async move {
            let _ = finished.wait_for(|done| *done >= id).await;
        })
    }

    fn release(&self, id: u64) {
        let mut state = self.state.lock();
        if state.active == Some(id) {
            state.active = None;
            self.finished.send_replace(id);
            while let Some((next, send)) = state.queue.pop_front() {
                state.active = Some(next);
                if send.send(Ok(())).is_ok() {
                    break;
                }
                state.active = None;
                self.finished.send_replace(next);
            }
        } else {
            state.queue.retain(|(waiting, _)| *waiting != id);
        }
    }
}

impl Slot {
    /// Waits for the turn in the lane.
    async fn wait(&mut self) -> Result<(), Error> {
        match self.grant.take() {
            None => Ok(()),
            Some(grant) => grant.await.unwrap_or_else(|_| Err(changed())),
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.lane.release(self.id);
    }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The working tab

/// The offer to pay that waits for the person: a checkout tab parked for verification.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    pub id: String,
    pub tab_id: u64,
    pub chat_id: String,
    pub fork_id: Option<String>,
    pub bot_id: String,
    /// The person took control: the offer can no longer be withdrawn.
    pub controlled: bool,
}

/// The chat that last showed the tab, who gets the question to resume it.
#[derive(Clone, Debug, PartialEq)]
pub struct Owner {
    pub bot_id: String,
    pub chat_id: String,
    pub fork_id: Option<String>,
}

struct Source {
    serial: u64,
    browser: String,
    tab_id: u64,
    owner: Option<Owner>,
    page: Option<Arc<Page>>,
    label: Option<String>,
}

struct Viewer {
    serial: u64,
    token: String,
    source: u64,
    recovery: bool,
    lease: Option<String>,
    transition: bool,
}

#[derive(Clone)]
struct PrivateControl {
    device: Option<String>,
    token: String,
    serial: u64,
}

#[derive(Default)]
struct Inner {
    epoch: u64,
    fresh: HashSet<&'static str>,
    checkout_fresh: HashSet<u64>,
    paused: bool,
    checkout: Option<Offer>,
    releasing: Option<watch::Receiver<Option<bool>>>,
    checkout_return: bool,
    source: Option<Source>,
    viewer: Option<Viewer>,
    private_control: Option<PrivateControl>,
    prompting: Option<u64>,
    resuming: bool,
    display_drain: Option<Shared<BoxFuture<()>>>,
    computer_drain: Option<Shared<BoxFuture<()>>>,
}

type Drain = Arc<dyn Fn() -> BoxFuture<()> + Send + Sync>;
/// Told that the person resumed from chat: the device that took control, and the viewer that is open.
pub type ChatResume = Arc<dyn Fn(&str, Option<&str>) + Send + Sync>;
type Finder = Arc<dyn Fn(&str, u64) -> Option<Arc<dyn Transport>> + Send + Sync>;

/// What the working tab asks of its neighbours. The defaults do nothing.
#[derive(Clone, Default)]
pub struct Neighbours {
    /// Stops the computer's own screen work. The future ends when it has stopped.
    pub pause_computer: Option<Drain>,
    pub resume_computer: Option<Drain>,
    /// The screen viewing of the phone stops and gives back when its queue is empty.
    pub on_pause: Option<Drain>,
    /// The person resumed from chat: the device that took control and the viewer that is open.
    pub on_chat_resume: Option<ChatResume>,
    /// The transport of a tab of a paired browser.
    pub paired: Option<Finder>,
}

/// What `pause` was asked to park.
#[derive(Clone, Debug, Default)]
pub struct PauseOptions {
    pub browser: Option<String>,
    pub tab_id: Option<u64>,
    pub checkout: Option<Offer>,
}

/// One lane per workspace, not per chat: a desktop observation can also see a visible browser. A running operation is drained, not raced
/// against a signal that only stops waiting.
pub struct WorkingTab {
    me: Weak<Self>,
    engine: Arc<NativeBrowserEngine>,
    lane: Arc<Lane>,
    inner: Mutex<Inner>,
    /// The chain of input a viewer sent.
    input_tail: tokio::sync::Mutex<()>,
    pending: AtomicUsize,
    neighbours: RwLock<Neighbours>,
}

impl WorkingTab {
    /// The working tab of this engine, which gives the engine its three checks.
    pub fn new(engine: Arc<NativeBrowserEngine>) -> Arc<Self> {
        let working = Arc::new_cyclic(|me| Self {
            me: me.clone(),
            engine: engine.clone(),
            lane: Arc::new(Lane { id: SERIAL.fetch_add(1, Ordering::Relaxed), state: Mutex::default(), finished: watch::channel(0).0 }),
            inner: Mutex::new(Inner::default()),
            input_tail: tokio::sync::Mutex::new(()),
            pending: AtomicUsize::new(0),
            neighbours: RwLock::new(Neighbours::default()),
        });
        let weak = Arc::downgrade(&working);
        let pinned = weak.clone();
        let parked = weak.clone();
        let step = weak;
        engine.set_hooks(Hooks {
            working_tab_pinned: Some(Arc::new(move || pinned.upgrade().is_some_and(|working| working.pinned()))),
            checkout_parked: Some(Arc::new(move |tab_id| parked.upgrade().is_some_and(|working| working.parked(tab_id)))),
            check_working_step: Some(Arc::new(move |tab_id| match step.upgrade() {
                Some(working) => working.check_working_step(&Value::from(tab_id)),
                None => Ok(()),
            })),
        });
        working
    }

    /// Gives what the working tab asks of its neighbours. Each neighbour (the screen, the computer's own control, the paired browsers) sets
    /// its own part when the host starts.
    pub fn connect(&self, change: impl FnOnce(&mut Neighbours)) {
        change(&mut self.neighbours.write());
    }

    fn neighbours(&self) -> Neighbours {
        self.neighbours.read().clone()
    }

    fn me(&self) -> Arc<Self> {
        self.me.upgrade().expect("the working tab is alive while it runs")
    }

    /// The engine this tab belongs to.
    pub fn engine(&self) -> &Arc<NativeBrowserEngine> {
        &self.engine
    }

    /// Counts changes whenever the target or the pause changes, so that a question started earlier can tell.
    pub fn epoch(&self) -> u64 {
        self.inner.lock().epoch
    }

    pub fn is_paused(&self) -> bool {
        self.inner.lock().paused
    }

    /// The offer that waits, if any.
    pub fn checkout(&self) -> Option<Offer> {
        self.inner.lock().checkout.clone()
    }

    /// Whether a person holds the tab for private entry.
    pub fn private_control(&self) -> bool {
        self.inner.lock().private_control.is_some()
    }

    /// `[browser, tabId]` the viewer would show.
    pub fn target_of(&self) -> Option<(String, u64)> {
        self.inner.lock().source.as_ref().map(|source| (source.browser.clone(), source.tab_id))
    }

    /// Whether a viewer or a pause holds a live page of the working tab: the browser stays open.
    pub fn pinned(&self) -> bool {
        let inner = self.inner.lock();
        (inner.viewer.is_some() || inner.paused) && inner.source.as_ref().and_then(|source| source.page.as_ref()).is_some_and(|page| page.live())
    }

    fn parked(&self, tab_id: u64) -> bool {
        let inner = self.inner.lock();
        inner.paused && inner.checkout.as_ref().is_some_and(|offer| offer.tab_id == tab_id)
    }

    fn check_working_step(&self, tab_id: &Value) -> Result<(), Error> {
        let (is_paused, has_checkout) = {
            let inner = self.inner.lock();
            (inner.paused, inner.checkout.is_some())
        };
        if is_paused && !has_checkout {
            return Err(paused());
        }
        if is_paused && safe_id(tab_id).is_none_or(|id| self.parked(id)) {
            return Err(checkout_paused());
        }
        Ok(())
    }

    /// Fails when a tab that was handed back from a checkout hasn't been read again.
    pub fn check_snapshot(&self, name: &str, tab_id: &Value) -> Result<(), Error> {
        if name == "browser_snapshot" {
            return Ok(());
        }
        let id = safe_id(tab_id).or_else(|| self.engine.active_tab().map(|tab| tab.id));
        if id.is_some_and(|id| self.inner.lock().checkout_fresh.contains(&id)) {
            return Err(Error::new("Take a fresh browser_snapshot of the checkout tab before continuing."));
        }
        Ok(())
    }

    /// Runs one tool of the built-in browser, or of a paired one, under the lane, with the tab fixed before the work begins.
    pub async fn browser_step<F, Fut>(&self, browser: &str, label: Option<&str>, name: &str, args: Value, work: F) -> Result<Value, Error>
    where
        F: FnOnce(Value) -> Fut + Send,
        Fut: Future<Output = Result<Value, Error>> + Send,
    {
        let me = self.me();
        let (browser, label, name_owned) = (browser.to_owned(), label.map(str::to_owned), name.to_owned());
        self.run(
            name,
            move |check| async move {
                let mut args = args;
                let native = browser == "native";
                if native && !["browser_open", "browser_tabs", "browser_list"].contains(&name_owned.as_str()) {
                    // Freeze an implicit selection here so a change of the active tab cannot redirect the engine between the guard and its
                    // async tab lookup.
                    if args.at("tabId").is_null() {
                        let tabs = me.engine.tabs();
                        if !tabs.is_empty() {
                            let id = me.engine.active_tab().map_or_else(|| tabs[0].id, |tab| tab.id);
                            args.fields().insert("tabId".into(), id.into());
                        }
                    }
                    me.check_working_step(args.at("tabId"))?;
                    me.check_snapshot(&name_owned, args.at("tabId"))?;
                }
                let tab_arg = args.at("tabId").clone();
                let result = work(args).await?;
                check()?;
                if name_owned != "browser_tabs" && name_owned != "browser_list" {
                    let id = [result.at("tabId"), result.at("id"), &tab_arg].into_iter().find(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
                    let stale = {
                        let inner = me.inner.lock();
                        inner.fresh.contains("browser")
                            && !inner.checkout_return
                            && inner.source.as_ref().is_some_and(|source| source.browser != browser || Some(source.tab_id) != safe_id(&id))
                    };
                    if stale {
                        return Err(changed());
                    }
                    let snapped = native
                        && name_owned == "browser_snapshot"
                        && !result.is_null()
                        && !result.no("ok")
                        && !result.truthy("error")
                        && (tab_arg.is_null() || json::whole(&tab_arg) == json::whole(&id));
                    if snapped && let Some(id) = safe_id(&id) {
                        me.inner.lock().checkout_fresh.remove(&id);
                    }
                    let target = if name_owned == "browser_close_tab" { None } else { safe_id(&id) };
                    me.target(&browser, target, label.as_deref(), None);
                }
                Ok(result)
            },
            None,
            true,
        )
        .await
    }

    /// Points the tab at what a tool just worked on. Nothing changes while the tab is paused.
    pub fn target(&self, browser: &str, tab_id: Option<u64>, label: Option<&str>, owner: Option<Owner>) {
        let mut inner = self.inner.lock();
        if inner.paused {
            return;
        }
        let Some(tab_id) = tab_id.filter(|_| !browser.is_empty()) else {
            inner.source = None;
            return;
        };
        let native = browser == "native";
        if let Some(source) = inner.source.as_mut()
            && source.browser == browser
            && source.tab_id == tab_id
            && (!native || source.page.as_ref().is_some_and(|page| page.live()))
        {
            // Watching is not control. The latest successful route owns the next resume question; a route without a private chat clears it.
            source.owner = owner;
            return;
        }
        let page = if native {
            WorkingPage::new(&self.engine, tab_id).map(|page| Arc::new(Page::Native(page)))
        } else {
            self.neighbours().paired.and_then(|find| find(browser, tab_id)).map(|transport| Arc::new(Page::Paired(PairedPage::new(transport))))
        };
        let label =
            page.is_none().then(|| js::head(&js::string(&Value::from(label.filter(|label| !label.is_empty()).unwrap_or("Paired browser"))), 80).to_owned());
        inner.source = Some(Source { serial: SERIAL.fetch_add(1, Ordering::Relaxed), browser: browser.to_owned(), tab_id, owner, page, label });
    }

    async fn admit(&self, name: &str, epoch: Option<u64>, routed: bool) -> Result<(Option<Slot>, Check), Error> {
        let parent = ACTIVE.try_with(|held| *held).ok().filter(|(lane, _)| *lane == self.lane.id).map(|(_, job)| job);
        let inside = parent.is_some() && parent == self.lane.active();
        let releasing = self.inner.lock().releasing.clone();
        if let Some(mut releasing) = releasing.filter(|_| !inside) {
            let _ = releasing.wait_for(Option::is_some).await;
        }
        let (epoch, restart) = {
            let inner = self.inner.lock();
            (epoch.unwrap_or(inner.epoch), inner.source.is_none() && ["browser_list", "browser_tabs", "browser_open"].contains(&name))
        };
        let me = self.me();
        let owned = name.to_owned();
        let check: Check = Arc::new(move || {
            let inner = me.inner.lock();
            let routed_tool = routed && ROUTED_TOOLS.contains(&owned.as_str());
            if inner.paused && !(inner.checkout.is_some() && routed_tool) {
                return Err(paused());
            }
            if epoch != inner.epoch {
                return Err(changed());
            }
            if routed_tool && inner.checkout_return {
                return Ok(()); // the per-tab fence is in browser_step
            }
            let family = family(&owned);
            if inner.fresh.contains(family) && !OBSERVATIONS.contains(&owned.as_str()) && !restart {
                let tool = if family == "browser" { "browser_snapshot" } else { "computer_observe" };
                return Err(Error::new(format!("Take a fresh {tool} before continuing.")));
            }
            Ok(())
        });
        check()?;
        // A guarded tool can call another guarded primitive. Never queue it behind itself.
        if inside {
            return Ok((None, check));
        }
        let mut slot = self.lane.enter()?;
        slot.wait().await?;
        check()?;
        Ok((Some(slot), check))
    }

    /// Native capture and input share the browser's bounded queue. Dropping the guard
    /// releases the place, including on a stopped turn or a failed capture.
    pub async fn enter_screen(&self, name: &str, epoch: Option<u64>) -> Result<Box<dyn Send>, Error> {
        if !matches!(name, "screen.capture" | "screen.input") {
            return Err(Error::new("Unknown screen action."));
        }
        let (slot, _) = self.admit(name, epoch, false).await?;
        Ok(Box::new(slot))
    }

    /// A failed or superseded capture must not give a later input permission to proceed.
    pub fn captured(&self, epoch: u64) -> Result<(), Error> {
        let mut inner = self.inner.lock();
        if inner.paused || inner.epoch != epoch {
            return Err(changed());
        }
        inner.fresh.remove(family("screen.capture"));
        Ok(())
    }

    /// Runs `work` in the lane. `check` is called around each part of it. `epoch` is the one taken before a wait for the person.
    pub async fn run<F, Fut>(&self, name: &str, work: F, epoch: Option<u64>, routed: bool) -> Result<Value, Error>
    where
        F: FnOnce(Check) -> Fut + Send,
        Fut: Future<Output = Result<Value, Error>> + Send,
    {
        let (slot, check) = self.admit(name, epoch, routed).await?;
        let Some(slot) = slot else { return work(check).await };
        let job = slot.id;
        let lane = self.lane.id;
        let done = ACTIVE
            .scope((lane, job), async {
                check()?;
                let value = work(check.clone()).await?;
                check()?;
                if OBSERVATIONS.contains(&name) && !value.is_null() && !value.no("ok") && !value.truthy("error") {
                    let mut inner = self.inner.lock();
                    if name == "browser_snapshot" {
                        inner.checkout_return = false;
                    }
                    inner.fresh.remove(family(name));
                }
                Ok(value)
            })
            .await;
        drop(slot);
        done
    }

    /// A trusted host can park the current target before displaying an owner-only card. The card receives no transport credentials and can't
    /// take control or resume the bot.
    pub async fn pause(&self, options: PauseOptions) -> Result<Value, Error> {
        let (serial, kind, tab_id) = {
            let inner = self.inner.lock();
            let Some(source) = inner.source.as_ref() else { return Err(changed()) };
            if options.browser.as_ref().is_some_and(|browser| *browser != source.browser) || options.tab_id.is_some_and(|id| id != source.tab_id) {
                return Err(changed());
            }
            (source.serial, if source.page.as_ref().is_some_and(|page| matches!(**page, Page::Native(_))) { "native" } else { "extension" }, source.tab_id)
        };
        let fresh_pause = {
            let mut inner = self.inner.lock();
            if inner.paused {
                false
            } else {
                inner.checkout = options.checkout;
                inner.paused = true;
                inner.epoch += 1;
                true
            }
        };
        if fresh_pause {
            let neighbours = self.neighbours();
            let display = neighbours.on_pause.as_ref().map(|stop| stop().shared());
            let computer = neighbours.pause_computer.as_ref().map(|stop| stop().shared());
            {
                let mut inner = self.inner.lock();
                inner.display_drain = display;
                inner.computer_drain = computer;
            }
            self.lane.reject_waiting(&paused());
        }
        self.drain_all(false).await;
        if self.inner.lock().source.as_ref().map(|source| source.serial) != Some(serial) {
            return Err(changed());
        }
        Ok(obj!({"kind": kind, "tabId": tab_id}))
    }

    /// Waits for the lane, the pictures and the computer to stand still, and for the viewer's input too when asked.
    async fn drain_all(&self, with_input: bool) {
        let (display, computer) = {
            let inner = self.inner.lock();
            (inner.display_drain.clone(), inner.computer_drain.clone())
        };
        let lane = self.lane.drained();
        let wait_display = async {
            if let Some(display) = display {
                display.await;
            }
        };
        let wait_computer = async {
            if let Some(computer) = computer {
                computer.await;
            }
        };
        let wait_input = async {
            if with_input {
                drop(self.input_tail.lock().await);
            }
        };
        tokio::join!(lane, wait_display, wait_computer, wait_input);
    }

    /// An offer is not a control lease. A new instruction, panel dismissal or cancel can withdraw only an unclaimed offer. A disconnected owner
    /// may still be entering private data and must explicitly confirm completion.
    pub async fn release_checkout(&self, id: &str) -> bool {
        let started = {
            let mut inner = self.inner.lock();
            match inner.checkout.clone() {
                None => None,
                Some(offer) => {
                    let busy = inner.viewer.as_ref().is_some_and(|viewer| viewer.lease.is_some() || viewer.transition);
                    if id.is_empty() || offer.id != id || offer.controlled || busy {
                        None
                    } else if let Some(waiting) = inner.releasing.clone() {
                        Some(Err(waiting))
                    } else {
                        let (send, receive) = watch::channel(None);
                        inner.releasing = Some(receive);
                        Some(Ok((offer, inner.source.as_ref().map_or(0, |source| source.serial), send)))
                    }
                }
            }
        };
        let (offer, source_serial, send) = match started {
            None => return false,
            Some(Err(mut waiting)) => return waiting.wait_for(Option::is_some).await.ok().and_then(|done| *done).unwrap_or(false),
            Some(Ok(started)) => started,
        };
        let done = self.release_offer(&offer, source_serial).await;
        send.send_replace(Some(done));
        self.inner.lock().releasing = None;
        done
    }

    async fn release_offer(&self, offer: &Offer, source_serial: u64) -> bool {
        self.drain_all(true).await;
        let page = {
            let inner = self.inner.lock();
            let same = inner.checkout.as_ref() == Some(offer) && inner.source.as_ref().map(|source| source.serial) == Some(source_serial) && inner.paused;
            match inner.source.as_ref() {
                Some(source) if same && source.tab_id == offer.tab_id => source.page.clone(),
                _ => None,
            }
        };
        let Some(page) = page else { return false };
        let closed = !page.live()
            && self.engine.tab(offer.tab_id).is_none()
            && matches!(&*page, Page::Native(native) if self.engine.tab_by_target(&native.tab.target_id).is_none());
        if !closed && page.hand_back().await.is_err() {
            return false;
        }
        if let Some(resume) = self.neighbours().resume_computer {
            resume().await;
        }
        let mut inner = self.inner.lock();
        if closed {
            inner.source = None;
        } else if let Page::Native(native) = &*page {
            inner.checkout_fresh.insert(native.tab.id);
        }
        inner.fresh.insert("computer");
        inner.epoch += 1;
        inner.paused = false;
        inner.checkout = None;
        true
    }

    /// The person said something else, or closed the panel: an offer of this chat that nobody claimed is taken back.
    pub async fn dismiss_checkout(&self, chat_id: &str, fork_id: Option<&str>) -> bool {
        let offer = self.inner.lock().checkout.clone();
        match offer {
            Some(offer) if offer.chat_id == chat_id && offer.fork_id.as_deref() == fork_id => self.release_checkout(&offer.id).await,
            _ => false,
        }
    }

    /// The question is outside the tool lane. Confirmation applies only to this exact pause; a new takeover, later input or different tab
    /// invalidates it. Gives the arguments for the snapshot to run, or nothing when this is not a resume.
    pub async fn resume_for_snapshot<C, Cf, A>(
        &self,
        bot_id: &str,
        chat_id: &str,
        fork_id: Option<&str>,
        input: &Value,
        allowed: A,
        confirm: C,
    ) -> Result<Option<Value>, Error>
    where
        A: Fn() -> bool + Send + Sync,
        C: FnOnce(Option<String>) -> Cf + Send,
        Cf: Future<Output = Result<bool, Error>> + Send,
    {
        let me = self.me();
        let (source_serial, viewer_serial, control, epoch, browser, tab_id, viewer_token) = {
            let inner = self.inner.lock();
            let (Some(source), Some(control)) = (inner.source.as_ref(), inner.private_control.as_ref()) else { return Ok(None) };
            let owner = inner
                .checkout
                .as_ref()
                .map(|offer| Owner { bot_id: offer.bot_id.clone(), chat_id: offer.chat_id.clone(), fork_id: offer.fork_id.clone() })
                .or_else(|| source.owner.clone());
            let viewer = inner.viewer.as_ref();
            let matches_owner = owner.as_ref().is_some_and(|owner| owner.bot_id == bot_id && owner.chat_id == chat_id && owner.fork_id.as_deref() == fork_id);
            let asked_tab = safe_id(input.at("tabId"));
            let wrong_tab = !input.at("tabId").is_null() && asked_tab != Some(source.tab_id);
            let selector = input.text("browser").filter(|browser| !browser.is_empty());
            let wrong_browser =
                selector.is_some_and(|browser| browser != source.browser && !(source.browser == "native" && is_native_selector(&Value::from(browser))));
            if !inner.paused
                || source.page.is_none()
                || viewer.is_some_and(|viewer| viewer.transition)
                || inner.resuming
                || !matches_owner
                || wrong_tab
                || wrong_browser
            {
                return Ok(None);
            }
            (
                source.serial,
                viewer.map(|viewer| viewer.serial),
                control.clone(),
                inner.epoch,
                source.browser.clone(),
                source.tab_id,
                viewer.map(|viewer| viewer.token.clone()),
            )
        };
        let current = {
            let me = me.clone();
            let (control, fork) = (control.clone(), fork_id.map(str::to_owned));
            move |owner_fork: &Option<String>| {
                let inner = me.inner.lock();
                inner.paused
                    && inner.epoch == epoch
                    && inner.source.as_ref().map(|source| source.serial) == Some(source_serial)
                    && inner.viewer.as_ref().map(|viewer| viewer.serial) == viewer_serial
                    && inner.private_control.as_ref().map(|held| held.serial) == Some(control.serial)
                    && *owner_fork == fork
            }
        };
        let owner_fork = fork_id.map(str::to_owned);
        if !current(&owner_fork) || !allowed() || self.inner.lock().prompting == Some(control.serial) {
            return Err(paused());
        }
        self.inner.lock().prompting = Some(control.serial);
        let result = async {
            if !confirm(control.device.clone()).await? {
                return Err(paused());
            }
            if !current(&owner_fork) || !allowed() || self.inner.lock().viewer.as_ref().is_some_and(|viewer| viewer.transition) {
                return Err(changed());
            }
            self.inner.lock().resuming = true;
            let finished =
                self.finish_control(source_serial, viewer_serial, &|| if current(&owner_fork) && allowed() { Ok(()) } else { Err(changed()) }, true).await;
            self.inner.lock().resuming = false;
            finished?;
            // Chat has no Screen `back` response to tear down the host-side viewer. Invalidate both the active viewer and the original device
            // reservation, including when the latter disconnected earlier.
            if let Some(resume) = self.neighbours().on_chat_resume {
                resume(&control.token, viewer_token.as_deref());
            }
            let mut out = input.clone();
            out.put("browser", browser.clone());
            out.put("tabId", tab_id);
            out.put("delta", false);
            Ok(Some(out))
        }
        .await;
        let mut inner = self.inner.lock();
        if inner.prompting == Some(control.serial) {
            inner.prompting = None;
        }
        result
    }

    async fn finish_control(
        &self,
        source_serial: u64,
        viewer_serial: Option<u64>,
        check: &(dyn Fn() -> Result<(), Error> + Send + Sync),
        recovery: bool,
    ) -> Result<bool, Error> {
        let (page, tab_id) = {
            let inner = self.inner.lock();
            match inner.source.as_ref().filter(|source| source.serial == source_serial) {
                Some(source) => (source.page.clone(), source.tab_id),
                None => return Err(changed()),
            }
        };
        self.drain_all(true).await;
        check()?;
        let viewer_open =
            viewer_serial.is_some_and(|serial| self.inner.lock().viewer.as_ref().is_some_and(|viewer| viewer.serial == serial && !viewer.recovery));
        // The closing viewer already released its held input. A recovery-only viewer must not send input commands to a reconnected extension.
        if viewer_open && let Some(page) = &page {
            page.release().await?;
        }
        check()?;
        // A disconnection is not evidence that private input is gone. An extension must confirm closure; a live page must pass its regular
        // private-field check.
        let mut closed = recovery && page.as_ref().is_some_and(|page| matches!(&**page, Page::Native(_)) && !page.live());
        if closed && let Some(Page::Native(native)) = page.as_deref() {
            let registered =
                self.engine.tab(tab_id).is_some_and(|tab| Arc::ptr_eq(&tab, &native.tab)) || self.engine.tab_by_target(&native.tab.target_id).is_some();
            if registered {
                return Err(changed());
            }
        }
        if !closed && let Some(page) = &page {
            closed = page.hand_back().await?;
        }
        check()?;
        let neighbours = self.neighbours();
        if let Some(resume) = &neighbours.resume_computer {
            resume().await;
        }
        if let Err(error) = check() {
            if let Some(stop) = &neighbours.pause_computer {
                let drain = stop().shared();
                self.inner.lock().computer_drain = Some(drain);
            }
            return Err(error);
        }
        let mut inner = self.inner.lock();
        if closed {
            if let Some(Page::Native(native)) = page.as_deref() {
                native.tab.with(|state| {
                    state.ref_map.clear();
                    state.prev_ref_keys.clear();
                });
            }
            inner.source = None;
        }
        inner.epoch += 1;
        inner.fresh = HashSet::from(["browser", "computer"]);
        inner.checkout_return = inner.checkout.is_some();
        if inner.checkout.is_some()
            && !closed
            && let Some(Page::Native(native)) = page.as_deref()
        {
            inner.checkout_fresh.insert(native.tab.id);
        }
        inner.paused = false;
        inner.checkout = None;
        inner.private_control = None;
        if let Some(viewer) = inner.viewer.as_mut().filter(|viewer| Some(viewer.serial) == viewer_serial) {
            viewer.lease = None;
        }
        if recovery || closed {
            inner.viewer = None;
        }
        Ok(closed)
    }

    /// One action of a viewer: "show", "frame", "input", "take", "back" or "stop". `options` has what the viewer sent: `after`, `events`,
    /// `lease`, `recovery`, `confirmed`, `controllerDevice`.
    pub async fn request(&self, action: &str, token: &str, options: &Value) -> Result<Value, Error> {
        if token.is_empty() {
            return Err(stopped());
        }
        if action == "stop" {
            let page = {
                let mut inner = self.inner.lock();
                if inner.viewer.as_ref().map(|viewer| viewer.token.as_str()) != Some(token) {
                    return Ok(Value::Null);
                }
                let viewer = inner.viewer.take();
                viewer
                    .filter(|viewer| !viewer.recovery)
                    .and_then(|viewer| inner.source.as_ref().filter(|source| source.serial == viewer.source).and_then(|source| source.page.clone()))
            };
            let _held = self.input_tail.lock().await;
            if let Some(page) = page {
                let _ = page.release().await;
            }
            return Ok(Value::Null);
        }
        if self.inner.lock().resuming {
            return Err(Error::new("Wait for the browser to resume."));
        }
        if action == "show" {
            let mut inner = self.inner.lock();
            if inner.viewer.is_some() {
                return Err(Error::new("The browser is already open on another viewer."));
            }
            let Some(source) = inner.source.as_ref() else { return Err(Error::new("No working tab yet. Ask a bot to open a page first.")) };
            if options.yes("recovery") && !inner.paused {
                return Err(Error::new("Browser tools are not paused."));
            }
            let viewer = Viewer {
                serial: SERIAL.fetch_add(1, Ordering::Relaxed),
                token: token.to_owned(),
                source: source.serial,
                recovery: options.yes("recovery"),
                lease: None,
                transition: false,
            };
            inner.viewer = Some(viewer);
        }
        let (viewer_serial, source_serial) = {
            let inner = self.inner.lock();
            match inner.viewer.as_ref().filter(|viewer| viewer.token == token) {
                Some(viewer) => (viewer.serial, viewer.source),
                None => return Err(stopped()),
            }
        };
        let me = self.me();
        let check: Check = {
            let me = me.clone();
            let token = token.to_owned();
            Arc::new(move || {
                let inner = me.inner.lock();
                match inner.viewer.as_ref() {
                    Some(viewer) if viewer.serial == viewer_serial && viewer.token == token => {}
                    _ => return Err(stopped()),
                }
                if inner.source.as_ref().map(|source| source.serial) != Some(source_serial) {
                    return Err(changed());
                }
                Ok(())
            })
        };
        check()?;
        let (page, label, tab_id, recovery) = {
            let inner = self.inner.lock();
            let source = inner.source.as_ref().ok_or_else(changed)?;
            (source.page.clone(), source.label.clone(), source.tab_id, inner.viewer.as_ref().is_some_and(|viewer| viewer.recovery))
        };
        let recovery_status = || obj!({"kind": "recovery", "tabId": 0, "phase": if self.inner.lock().paused { "paused" } else { "watch" }});
        if recovery {
            if action == "show" {
                return Ok(recovery_status());
            }
            if action != "back" || !options.yes("recovery") || !self.inner.lock().paused {
                return Err(stopped());
            }
        }
        let status = || {
            let inner = self.inner.lock();
            let lease = inner.viewer.as_ref().and_then(|viewer| viewer.lease.clone());
            let mut out = Map::new();
            out.put("kind", if page.is_some() && matches!(page.as_deref(), Some(Page::Native(_))) { "native" } else { "extension" });
            out.put("tabId", tab_id);
            if !matches!(page.as_deref(), Some(Page::Native(_))) {
                out.put("browser", label.clone());
            }
            out.put(
                "phase",
                if lease.is_some() {
                    "control"
                } else if inner.paused {
                    "paused"
                } else {
                    "watch"
                },
            );
            if let Some(lease) = lease {
                out.put("lease", lease);
            }
            Value::Object(out)
        };
        if action == "show" || action == "frame" {
            let framed = async {
                let frame = match &page {
                    Some(page) => Some(page.frame(options.at("after"), &check).await?),
                    None => None,
                };
                check()?;
                Ok::<_, Error>(frame)
            }
            .await;
            return match framed {
                Ok(frame) => {
                    let mut out = status();
                    if let Some(frame) = frame {
                        out.put("frame", frame);
                    }
                    Ok(out)
                }
                Err(error) => {
                    if action == "show" && self.inner.lock().paused {
                        check()?;
                        if let Some(viewer) = self.inner.lock().viewer.as_mut() {
                            viewer.recovery = true;
                        }
                        return Ok(recovery_status());
                    }
                    if action == "show" {
                        Box::pin(self.request("stop", token, &Value::Null)).await?;
                    }
                    Err(error)
                }
            };
        }
        let control = || -> Result<(), Error> {
            check()?;
            let inner = self.inner.lock();
            let viewer = inner.viewer.as_ref();
            let lease = viewer.and_then(|viewer| viewer.lease.as_deref());
            if lease.is_none() || lease != options.text("lease") || viewer.is_some_and(|viewer| viewer.transition) {
                return Err(Error::new("Take control of this tab first."));
            }
            Ok(())
        };
        if action == "input" {
            control()?;
            let Some(page) = page.clone() else { return Err(Error::new("Use this tab in the paired browser.")) };
            if self.pending.load(Ordering::SeqCst) >= 8 {
                return Err(Error::new("Too many actions are waiting."));
            }
            let (events, _) = clean_events(options.at("events"), false)?;
            let text: usize = events.iter().map(|event| event.text("text").map_or(0, js::len)).sum();
            if events.len() > 64 || text > MAX_TEXT {
                return Err(Error::new("Send less input at once."));
            }
            self.pending.fetch_add(1, Ordering::SeqCst);
            let held: Check = {
                let me = me.clone();
                let (token, options) = (token.to_owned(), options.clone());
                Arc::new(move || me.control_ok(&token, &options, viewer_serial, source_serial))
            };
            let done = async {
                let _turn = self.input_tail.lock().await;
                held()?;
                page.input(&events, &held).await
            }
            .await;
            self.pending.fetch_sub(1, Ordering::SeqCst);
            done?;
            return Ok(status());
        }
        {
            let inner = self.inner.lock();
            if inner.viewer.as_ref().is_some_and(|viewer| viewer.transition) || inner.checkout.is_some() && inner.releasing.is_some() {
                return Err(Error::new("Wait for the handoff to finish."));
            }
        }
        let has_lease = self.inner.lock().viewer.as_ref().is_some_and(|viewer| viewer.lease.is_some());
        if action == "take" && !has_lease {
            self.set_transition(viewer_serial, true);
            let taken = async {
                self.pause(PauseOptions::default()).await?;
                drop(self.input_tail.lock().await);
                check()?;
                if let Some(page) = &page {
                    page.check()?;
                    page.acquire().await?;
                }
                check()?;
                let mut inner = self.inner.lock();
                inner.private_control = Some(PrivateControl {
                    device: options.text("controllerDevice").map(str::to_owned),
                    token: token.to_owned(),
                    serial: SERIAL.fetch_add(1, Ordering::Relaxed),
                });
                if let Some(offer) = inner.checkout.as_mut() {
                    offer.controlled = true;
                }
                if let Some(viewer) = inner.viewer.as_mut() {
                    viewer.lease = Some(bk_base::uuid());
                }
                Ok::<_, Error>(())
            }
            .await;
            self.set_transition(viewer_serial, false);
            taken?;
        } else if action == "back" {
            if !recovery {
                control()?;
            }
            if !options.yes("confirmed") {
                return Err(Error::new("Confirm that private entry is finished first."));
            }
            self.set_transition(viewer_serial, true);
            let finished = self.finish_control(source_serial, Some(viewer_serial), &*check, recovery).await;
            self.set_transition(viewer_serial, false);
            let closed = finished?;
            if recovery || closed {
                return Ok(recovery_status());
            }
        } else {
            return Err(Error::new("Unknown browser viewer action."));
        }
        Ok(status())
    }

    fn set_transition(&self, viewer_serial: u64, on: bool) {
        if let Some(viewer) = self.inner.lock().viewer.as_mut().filter(|viewer| viewer.serial == viewer_serial) {
            viewer.transition = on;
        }
    }

    /// The viewer still holds this lease: what `control` checks, for the input that runs after others.
    fn control_ok(&self, token: &str, options: &Value, viewer_serial: u64, source_serial: u64) -> Result<(), Error> {
        let inner = self.inner.lock();
        match inner.viewer.as_ref() {
            Some(viewer) if viewer.serial == viewer_serial && viewer.token == token => {
                if inner.source.as_ref().map(|source| source.serial) != Some(source_serial) {
                    return Err(changed());
                }
                if viewer.lease.is_none() || viewer.lease.as_deref() != options.text("lease") || viewer.transition {
                    return Err(Error::new("Take control of this tab first."));
                }
                Ok(())
            }
            _ => Err(stopped()),
        }
    }

    /// The viewer of this device went away.
    pub fn viewer_token(&self) -> Option<String> {
        self.inner.lock().viewer.as_ref().map(|viewer| viewer.token.clone())
    }

    /// Whether a viewer is open.
    pub fn has_viewer(&self) -> bool {
        self.inner.lock().viewer.is_some()
    }

    /// `checkPage(working.source)` of `checkout-handoff.mjs`: fails when the page the working tab shows is gone or protected.
    pub fn check_source(&self) -> Result<(), Error> {
        let page = self.inner.lock().source.as_ref().and_then(|source| source.page.clone());
        match page {
            Some(page) => page.check(),
            None => Ok(()),
        }
    }

    /// Whether an offer of a checkout is being taken back right now.
    pub fn releasing(&self) -> bool {
        self.inner.lock().releasing.is_some()
    }

    /// `isNativeTabReady` of `checkout-handoff.mjs`: the tab of the built-in browser may be parked for the person. Not from inside a tool of
    /// the lane, not while another tab is paused or viewed, and not while a payment or a secret holds the browser.
    pub fn native_tab_ready(&self, tab_id: u64) -> bool {
        let parent = ACTIVE.try_with(|held| *held).ok().filter(|(lane, _)| *lane == self.lane.id).map(|(_, job)| job);
        if parent.is_some() && parent == self.lane.active() {
            return false;
        }
        {
            let inner = self.inner.lock();
            let here = |source: &Source| source.browser == "native" && source.tab_id == tab_id;
            if inner.paused && !inner.source.as_ref().is_some_and(here) {
                return false;
            }
            if let Some(viewer) = &inner.viewer
                && !inner.source.as_ref().is_some_and(|source| here(source) && source.serial == viewer.source)
            {
                return false;
            }
        }
        let engine = &self.engine;
        let Ok(cdp) = engine.cdp() else { return false };
        let Some(tab) = engine.tab(tab_id) else { return false };
        let payments = engine.payments();
        !cdp.is_closed()
            && !tab.session_id.is_empty()
            && engine.tab_by_target(&tab.target_id).is_some_and(|held| held.id == tab_id)
            && !payments.busy()
            && !payments.locked()
            && !tab.secret_lock().is_some_and(|lock| lock.has_visible_secret)
    }

    /// Whether the tab is paused and has no checkout (the screen tab's "paused" test).
    pub fn paused_for_private_entry(&self) -> bool {
        self.inner.lock().paused
    }
}
