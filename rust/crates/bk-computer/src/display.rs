//! The screen and the input of one display, for live computer use, without the accessibility driver.
//!
//! Checks a display's size, the permissions and the injector when it is opened, and again before every picture and every input, so stale
//! coordinates or a permission that was taken back never reach the system. Follows computer-display.mjs.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

use bk_base::{Error, Json, Result, Value, js};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::Mutex as Queue;

use crate::{
    Abort, Screen, Signal,
    events::{MAX_EXPANDED, NEED_ACCESSIBILITY, clean_events, jpeg_size},
    neighbours::{Bounds, DisplayInfo, Injection, Injector},
};

const NEED_RECORDING: &str = "Allow screen recording for this app in System Settings › Privacy & Security.";
const CLOSED_ERROR: &str = "Computer display is closed.";
const DEFAULT_MAX_WIDTH: f64 = 1280.0;
const DEFAULT_QUALITY: f64 = 60.0;
const MAX_JPEG_BYTES: usize = 3 * 1024 * 1024;

static X11_DISPLAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]*:[0-9]+(\.[0-9]+)?$").expect("a fixed pattern"));
static NUMERIC_DISPLAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[1-9][0-9]?$").expect("a fixed pattern"));

/// One picture of a display.
#[derive(Clone, Debug)]
pub struct Capture {
    pub jpeg: Vec<u8>,
    pub width: f64,
    pub height: f64,
}

/// What is checked before a batch of input is posted: the display must still be what the commands were made for.
pub type Validate = Arc<dyn Fn() -> Result<()> + Send + Sync>;

/// A display a live task sees and gives input to.
pub trait LiveDisplay: Send + Sync {
    fn id(&self) -> String;
    fn width(&self) -> f64;
    fn height(&self) -> f64;
    /// A picture, after the display was checked again.
    fn capture(&self, signal: Option<Signal>) -> BoxFuture<Result<Capture>>;
    /// Posts tidied input, one batch at a time in the order given. `validate` is asked right before it is posted.
    fn send(&self, events: Vec<Value>, signal: Option<Signal>, validate: Option<Validate>) -> BoxFuture<Result<()>>;
    /// Ends the display. Gives back when a batch that was already posted has settled, so the person has control again.
    fn close(&self) -> BoxFuture<()>;
}

/// How a display is opened.
#[derive(Clone, Default)]
pub struct OpenOptions {
    /// The id the person chose: text, or a positive integer. None for the primary one.
    pub display: Option<Value>,
    pub signal: Option<Signal>,
    pub max_width: Option<f64>,
    pub quality: Option<f64>,
    /// Posts input instead of the shell's own injector.
    pub inject: Option<Arc<dyn Injector>>,
}

/// What the display is opened against: the shell, the system and its environment.
#[derive(Clone)]
pub struct Surface {
    pub screen: Arc<dyn Screen>,
    pub platform: String,
    /// The environment of a session that is not this process's own.
    pub env: Option<HashMap<String, String>>,
}

fn failure(text: impl Into<String>) -> Error {
    Error::new(text)
}

fn clamp(value: Option<f64>, low: f64, high: f64, fallback: f64) -> f64 {
    match value {
        Some(value) if value.is_finite() => js::round(value).clamp(low, high),
        _ => fallback,
    }
}

fn var(env: &Option<HashMap<String, String>>, key: &str) -> String {
    match env {
        Some(env) => env.get(key).cloned().unwrap_or_default(),
        None => std::env::var(key).unwrap_or_default(),
    }
}

fn is_wayland(env: &Option<HashMap<String, String>>) -> bool {
    let kind = js::trim(&var(env, "XDG_SESSION_TYPE")).to_lowercase();
    if kind == "wayland" {
        return true;
    }
    kind.is_empty() && !var(env, "WAYLAND_DISPLAY").is_empty() && var(env, "DISPLAY").is_empty()
}

fn resolve_injector(surface: &Surface, custom: &Option<Arc<dyn Injector>>) -> Result<Arc<dyn Injector>> {
    if !["darwin", "win32", "linux"].contains(&surface.platform.as_str()) {
        return Err(failure("Controlling the screen isn't available on this system yet."));
    }
    let linux = surface.platform == "linux";
    if linux {
        let session: Option<Option<HashMap<String, String>>> = if custom.is_some() { surface.env.clone().map(Some) } else { Some(surface.env.clone()) };
        if let Some(env) = session
            && is_wayland(&env)
        {
            return Err(failure("Controlling the screen needs an X11 session. It doesn't work on Wayland yet."));
        }
    }
    if let Some(custom) = custom {
        return Ok(custom.clone());
    }
    let inject = surface.screen.injector().map_err(failure)?;
    if linux {
        let display = var(&surface.env, "DISPLAY");
        if !X11_DISPLAY.is_match(&display) {
            return Err(failure("No X11 display (DISPLAY) is available for screen control."));
        }
        // The injector reads DISPLAY and XAUTHORITY from this process. Refuse mismatched values so input can never go to another X display.
        if display != std::env::var("DISPLAY").unwrap_or_default() || var(&surface.env, "XAUTHORITY") != std::env::var("XAUTHORITY").unwrap_or_default() {
            return Err(failure("Linux screen control requires DISPLAY and XAUTHORITY to match the process environment."));
        }
    }
    Ok(inject)
}

async fn check_permissions(screen: &Arc<dyn Screen>, recording: bool, accessibility: bool, signal: Option<&Signal>) -> Result<()> {
    check(signal)?;
    let (mut rec, mut acc) = (None, None);
    if let Some(granted) = screen.granted() {
        rec = granted.screen_recording;
        acc = granted.accessibility;
    }
    if let Some(asking) = screen.permissions() {
        let perms = match signal {
            Some(signal) => signal.race(asking).await?,
            None => asking.await?,
        };
        check(signal)?;
        if !perms.is_object() {
            return Err(failure("Screen permissions could not be verified."));
        }
        if let Some(now) = perms.at("screenRecording").as_bool() {
            rec = Some(if rec == Some(false) { false } else { now });
        }
        if let Some(now) = perms.at("accessibility").as_bool() {
            acc = Some(if acc == Some(false) { false } else { now });
        }
    }
    if recording && rec == Some(false) {
        return Err(failure(NEED_RECORDING));
    }
    if accessibility && acc == Some(false) {
        return Err(failure(NEED_ACCESSIBILITY));
    }
    Ok(())
}

fn check(signal: Option<&Signal>) -> Result<()> {
    signal.map_or(Ok(()), Signal::check)
}

async fn raced<T>(signal: Option<&Signal>, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    match signal {
        Some(signal) => signal.race(work).await,
        None => work.await,
    }
}

fn requested(display: Option<&Value>) -> Result<Option<String>> {
    let Some(display) = display.filter(|display| !display.is_null()) else { return Ok(None) };
    match display {
        Value::String(text) => {
            let text = js::trim(text);
            if text.is_empty() { Err(failure("That display isn't available.")) } else { Ok(Some(text.to_owned())) }
        }
        Value::Number(number) => match number.as_f64() {
            Some(n) if n.fract() == 0.0 && n > 0.0 => Ok(Some(js::number(n))),
            _ => Err(failure("That display isn't available.")),
        },
        _ => Err(failure("That display isn't available.")),
    }
}

fn valid_size(entry: &DisplayInfo) -> bool {
    entry.width.is_finite() && entry.width > 0.0 && entry.height.is_finite() && entry.height > 0.0
}

fn normalize(raw: &Value) -> Option<DisplayInfo> {
    if !raw.is_object() {
        return None;
    }
    let id = if raw.at("id").is_null() { String::new() } else { js::trim(&js::string(raw.at("id"))).to_owned() };
    if id.is_empty() {
        return None;
    }
    let label = raw.text("label").map(js::trim).filter(|label| !label.is_empty()).map(str::to_owned);
    let size = |key: &str| raw.at(key).as_f64().filter(|n| n.is_finite()).unwrap_or(0.0);
    Some(DisplayInfo { id, label, width: size("width"), height: size("height"), primary: raw.at("primary") == &Value::Bool(true) })
}

async fn list_displays(screen: &Arc<dyn Screen>, signal: Option<&Signal>) -> Result<Vec<DisplayInfo>> {
    check(signal)?;
    let raw = raced(signal, screen.displays()).await?;
    check(signal)?;
    let mut displays: Vec<DisplayInfo> = Vec::new();
    for item in &raw {
        let Some(entry) = normalize(item) else { continue };
        if displays.iter().any(|seen| seen.id == entry.id) {
            return Err(failure("The computer's display list is inconsistent."));
        }
        displays.push(entry);
    }
    Ok(displays)
}

fn read_bounds(screen: &Arc<dyn Screen>, platform: &str, display: &DisplayInfo, displays: &[DisplayInfo]) -> Result<Option<Bounds>> {
    if platform != "linux" {
        return Ok(None);
    }
    if let Some(answer) = screen.input_bounds(&display.id) {
        let bounds = answer.map_err(|_| failure("The coordinates for that display are unavailable."))?;
        let ok = [bounds.x, bounds.y].iter().all(|n| n.is_finite()) && [bounds.width, bounds.height].iter().all(|n| n.is_finite() && *n > 0.0);
        if !ok {
            return Err(failure("The coordinates for that display are unavailable."));
        }
        return Ok(Some(bounds));
    }
    // A managed or headless X11 screen has one display and no bounds; the injector wants them when there are several monitors.
    if displays.len() != 1 {
        return Err(failure("The selected X11 monitor could not be located."));
    }
    Ok(None)
}

fn check_numeric_id(platform: &str, custom: bool, display: &DisplayInfo, displays: &[DisplayInfo]) -> Result<()> {
    if custom || (platform != "darwin" && platform != "win32") || displays.len() <= 1 {
        return Ok(());
    }
    if !NUMERIC_DISPLAY.is_match(&display.id) {
        return Err(failure("That display ID is not supported by the input injector."));
    }
    Ok(())
}

#[derive(Clone, Debug)]
struct Opened {
    info: DisplayInfo,
    count: usize,
    bounds: Option<Bounds>,
}

async fn verify(screen: &Arc<dyn Screen>, platform: &str, opened: &Opened, signal: Option<&Signal>) -> Result<(DisplayInfo, Vec<DisplayInfo>, Option<Bounds>)> {
    let displays = list_displays(screen, signal).await?;
    let id = &opened.info.id;
    let Some(current) = displays.iter().find(|display| display.id == *id).cloned() else {
        return Err(failure(format!("Display \"{id}\" is no longer available.")));
    };
    if !valid_size(&current) {
        return Err(failure(format!("Display \"{id}\" has invalid dimensions.")));
    }
    if current.width != opened.info.width || current.height != opened.info.height {
        return Err(failure(format!(
            "Display \"{id}\" dimensions changed ({}x{} -> {}x{}). Reopen the display.",
            js::number(opened.info.width),
            js::number(opened.info.height),
            js::number(current.width),
            js::number(current.height)
        )));
    }
    if current.primary != opened.info.primary || current.label != opened.info.label {
        return Err(failure(format!("Display \"{id}\" changed. Reopen the display.")));
    }
    if !opened.info.primary && displays.len() != opened.count {
        return Err(failure(format!("Display topology changed while using display \"{id}\". Reopen the display.")));
    }
    let bounds = read_bounds(screen, platform, &current, &displays)?;
    if bounds != opened.bounds {
        return Err(failure(format!("Display \"{id}\" input bounds changed. Reopen the display.")));
    }
    Ok((current, displays, bounds))
}

/// Marks which moves are drags, from the state of the pointer button across batches.
pub fn apply_pressed(events: &[Value], initial: bool) -> (Vec<Value>, bool) {
    let mut pressed = initial;
    let out = events
        .iter()
        .map(|event| match event.text("type") {
            Some("move") => {
                let mut moved = bk_base::Map::new();
                moved.insert("type".into(), "move".into());
                moved.insert("x".into(), event.at("x").clone());
                moved.insert("y".into(), event.at("y").clone());
                if pressed {
                    moved.insert("drag".into(), true.into());
                }
                Value::Object(moved)
            }
            kind => {
                match kind {
                    Some("down") => pressed = true,
                    Some("up" | "click" | "doubleClick" | "rightClick") => pressed = false,
                    _ => {}
                }
                event.clone()
            }
        })
        .collect();
    (out, pressed)
}

struct Shared {
    surface: Surface,
    opened: Opened,
    max_width: u32,
    quality: u8,
    custom: Option<Arc<dyn Injector>>,
    session: Abort,
    open_signal: Option<Signal>,
    pressed: Mutex<bool>,
    queue: Arc<Queue<()>>,
}

/// A display of this computer. Made by [`open_computer_display`].
pub struct ComputerDisplay {
    shared: Arc<Shared>,
}

/// Opens one display of the computer's screen. Validates its geometry, the permissions and the injector now, and again before each picture
/// and each input.
pub async fn open_computer_display(surface: Surface, options: OpenOptions) -> Result<ComputerDisplay> {
    let OpenOptions { display, signal, max_width, quality, inject } = options;
    check(signal.as_ref())?;
    let wanted = requested(display.as_ref())?;
    let max_width = clamp(max_width, 320.0, 1920.0, DEFAULT_MAX_WIDTH) as u32;
    let quality = clamp(quality, 25.0, 90.0, DEFAULT_QUALITY) as u8;
    let screen = surface.screen.clone();
    let displays = list_displays(&screen, signal.as_ref()).await?;
    if displays.is_empty() {
        return Err(failure("No display was found."));
    }
    let picked = match &wanted {
        None => displays.iter().find(|display| display.primary).or(displays.first()),
        Some(id) => displays.iter().find(|display| display.id == *id),
    };
    let Some(picked) = picked.cloned() else { return Err(failure("That display isn't available.")) };
    if !valid_size(&picked) {
        return Err(failure(format!("Display \"{}\" has invalid dimensions.", picked.id)));
    }
    check_permissions(&screen, true, true, signal.as_ref()).await?;
    resolve_injector(&surface, &inject)?;
    check_numeric_id(&surface.platform, inject.is_some(), &picked, &displays)?;
    let bounds = read_bounds(&screen, &surface.platform, &picked, &displays)?;
    check(signal.as_ref())?;
    let opened = Opened { info: picked, count: displays.len(), bounds };
    if screen.permissions().is_some() {
        verify(&screen, &surface.platform, &opened, signal.as_ref()).await?;
    }
    check(signal.as_ref())?;
    Ok(ComputerDisplay {
        shared: Arc::new(Shared {
            surface,
            opened,
            max_width,
            quality,
            custom: inject,
            session: Abort::new(),
            open_signal: signal,
            pressed: Mutex::new(false),
            queue: Arc::new(Queue::new(())),
        }),
    })
}

impl Shared {
    /// The call's own end, then the display's.
    fn active(&self, call: Option<&Signal>) -> Result<Signal> {
        check(call)?;
        let session = self.session.signal();
        session.check()?;
        let mut all = vec![&session];
        if let Some(call) = call {
            all.push(call);
        }
        if let Some(open) = &self.open_signal {
            all.push(open);
        }
        let any = Signal::any(&all);
        any.check()?;
        Ok(any)
    }
}

impl LiveDisplay for ComputerDisplay {
    fn id(&self) -> String {
        self.shared.opened.info.id.clone()
    }

    fn width(&self) -> f64 {
        self.shared.opened.info.width
    }

    fn height(&self) -> f64 {
        self.shared.opened.info.height
    }

    fn capture(&self, signal: Option<Signal>) -> BoxFuture<Result<Capture>> {
        let shared = self.shared.clone();
        Box::pin(async move {
            let active = shared.active(signal.as_ref())?;
            let (screen, platform) = (shared.surface.screen.clone(), shared.surface.platform.clone());
            check_permissions(&screen, true, false, Some(&active)).await?;
            verify(&screen, &platform, &shared.opened, Some(&active)).await?;
            check(Some(&active))?;
            let shot = active.race(screen.capture(&shared.opened.info.id, shared.max_width, shared.quality)).await?;
            active.check()?;
            verify(&screen, &platform, &shared.opened, Some(&active)).await?;
            active.check()?;
            let jpeg = shot.jpeg;
            if jpeg.len() <= 2 || jpeg[0] != 0xff || jpeg[1] != 0xd8 {
                return Err(failure("The screen couldn't be captured."));
            }
            if jpeg.len() > MAX_JPEG_BYTES {
                return Err(failure("The screen's picture is too large."));
            }
            let header = jpeg_size(&jpeg);
            let pick = |given: Option<f64>, from: Option<u32>| match given {
                Some(n) if n.is_finite() && n > 0.0 => js::round(n),
                _ => from.map_or(0.0, f64::from),
            };
            let (width, height) = (pick(shot.width, header.map(|size| size.0)), pick(shot.height, header.map(|size| size.1)));
            if !(width > 0.0 && height > 0.0) {
                return Err(failure("Screen capture returned invalid frame dimensions."));
            }
            Ok(Capture { jpeg, width, height })
        })
    }

    fn send(&self, events: Vec<Value>, signal: Option<Signal>, validate: Option<Validate>) -> BoxFuture<Result<()>> {
        let shared = self.shared.clone();
        Box::pin(async move {
            let active = shared.active(signal.as_ref())?;
            let (preview, _) = clean_events(&Value::Array(events), false)?;
            if preview.len() > MAX_EXPANDED {
                return Err(failure("Too much to type at once."));
            }
            // One batch at a time, in the order asked. A batch that was given to the system finishes whatever happens to the caller.
            let turn = active.race(async { Ok(shared.queue.clone().lock_owned().await) }).await?;
            let screen = shared.surface.screen.clone();
            active.check()?;
            let inject = resolve_injector(&shared.surface, &shared.custom)?;
            check_permissions(&screen, false, true, Some(&active)).await?;
            let (current, displays, bounds) = verify(&screen, &shared.surface.platform, &shared.opened, Some(&active)).await?;
            check_numeric_id(&shared.surface.platform, shared.custom.is_some(), &current, &displays)?;
            active.check()?;
            let (batch, pressed) = apply_pressed(&preview, *shared.pressed.lock());
            if batch.is_empty() {
                return Ok(());
            }
            active.check()?;
            if let Some(validate) = &validate {
                validate()?;
            }
            let injection = Injection { display: current, displays, bounds, events: batch };
            let done = shared.clone();
            let task = tokio::spawn(async move {
                let _turn = turn;
                let result = inject.inject(injection).await;
                if result.is_ok() {
                    *done.pressed.lock() = pressed;
                }
                result
            });
            let result = active.race(async { task.await.map_err(|_| Error::new("The input was interrupted."))? }).await;
            active.check()?;
            result
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let shared = self.shared.clone();
        Box::pin(async move {
            shared.session.abort(failure(CLOSED_ERROR));
            // The queue is free again when a batch that was already submitted has settled.
            let _ = shared.queue.lock().await;
        })
    }
}
