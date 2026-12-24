//! Moving the pointer, clicking and typing on this computer, for a phone that may control the screen (`desktop/desktop/link/input.mjs`).
//!
//! [`clean_events`] checks and tidies what a phone sent; nothing else here sees raw input. The injectors post the tidied events: macOS
//! (osascript), Windows (PowerShell) and Linux (xdotool). Each runs a FIXED script. The events travel to it as data, one JSON argument,
//! and no phone text is ever put into a script or a command line that a shell reads.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_credentials::tools::{self, ToolOptions};

use crate::{
    capture::{Bounds, Display},
    failure,
};

/// Most actions in one call.
pub const MAX_EVENTS: usize = 64;
/// What 64 actions may grow to once text is split at new lines and tabs.
pub const MAX_EXPANDED: usize = 256;
/// Most characters of one text action.
pub const MAX_TEXT: usize = 2000;
/// The named keys a phone may press.
pub const KEYS: [&str; 14] = ["enter", "tab", "escape", "backspace", "delete", "space", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"];
/// The modifiers a key may be pressed with.
pub const MODIFIERS: [&str; 5] = ["cmd", "ctrl", "alt", "shift", "super"];
/// Said when macOS has not allowed this app to post input.
pub const NEED_ACCESSIBILITY: &str = "Allow accessibility for this app in System Settings › Privacy & Security.";

const SCROLL_MAX: f64 = 1000.0;
const TOOL: &str = "Mouse and keyboard control";

/// The macOS script: JavaScript for Automation that posts CGEvents. It reads one JSON argument.
pub const MAC_SCRIPT: &str = include_str!("scripts/mac.js");
/// The C# the Windows script compiles.
pub const WIN_TYPES: &str = include_str!("scripts/win-types.cs");
/// The Windows script: PowerShell with user32.
pub const WIN_SCRIPT: &str = concat!(include_str!("scripts/win-head.ps1"), include_str!("scripts/win-types.cs"), include_str!("scripts/win-tail.ps1"));

/// A pointer action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pointer {
    Move,
    Down,
    Up,
    Click,
    DoubleClick,
    RightClick,
}

impl Pointer {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "move" => Self::Move,
            "down" => Self::Down,
            "up" => Self::Up,
            "click" => Self::Click,
            "doubleClick" => Self::DoubleClick,
            "rightClick" => Self::RightClick,
            _ => return None,
        })
    }

    /// The name a phone and the scripts use.
    pub fn name(self) -> &'static str {
        match self {
            Self::Move => "move",
            Self::Down => "down",
            Self::Up => "up",
            Self::Click => "click",
            Self::DoubleClick => "doubleClick",
            Self::RightClick => "rightClick",
        }
    }
}

/// One tidied action. Positions are fractions of a display, from 0 to 1.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// A pointer action; `drag` is a move while the button is held.
    Pointer { kind: Pointer, x: f64, y: f64, drag: bool },
    /// A scroll, positive to the right and down.
    Scroll { x: f64, y: f64, dx: i64, dy: i64 },
    /// Text to type, with no new line and no tab.
    Text(String),
    /// A named key or one printable character, with modifiers held.
    Key { key: String, modifiers: Vec<String> },
}

impl Event {
    /// The event as the scripts read it.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Pointer { kind, x, y, drag } => {
                let mut out = json!({ "type": kind.name(), "x": bk_base::json::number(*x), "y": bk_base::json::number(*y) });
                if *drag {
                    out["drag"] = Value::Bool(true);
                }
                out
            }
            Self::Scroll { x, y, dx, dy } => json!({ "type": "scroll", "x": bk_base::json::number(*x), "y": bk_base::json::number(*y), "dx": dx, "dy": dy }),
            Self::Text(text) => json!({ "type": "text", "text": text }),
            Self::Key { key, modifiers } if modifiers.is_empty() => json!({ "type": "key", "key": key }),
            Self::Key { key, modifiers } => json!({ "type": "key", "key": key, "modifiers": modifiers }),
        }
    }

    /// Where the event is on the display, when it has a place.
    pub fn at(&self) -> Option<(f64, f64)> {
        match self {
            Self::Pointer { x, y, .. } | Self::Scroll { x, y, .. } => Some((*x, *y)),
            _ => None,
        }
    }
}

/// What [`clean_events`] gives back.
#[derive(Debug, PartialEq)]
pub struct Cleaned {
    pub events: Vec<Event>,
    /// Whether a button is held after the last event.
    pub pressed: bool,
}

fn bad() -> Error {
    failure("That screen action isn't valid.")
}

fn fraction(value: &Value) -> Result<f64> {
    value.as_f64().map(|number| number.clamp(0.0, 1.0)).ok_or_else(bad)
}

fn distance(value: &Value) -> Result<i64> {
    value.as_f64().map(|number| js::round(number.clamp(-SCROLL_MAX, SCROLL_MAX)) as i64).ok_or_else(bad)
}

/// A key as the injectors take it: a name from [`KEYS`], or one printable character.
fn clean_key(key: &Value) -> Result<String> {
    let key = key.as_str().ok_or_else(bad)?;
    let lower = key.to_lowercase();
    if KEYS.contains(&lower.as_str()) {
        return Ok(lower);
    }
    let mut chars = key.chars();
    let (Some(only), None) = (chars.next(), chars.next()) else { return Err(bad()) };
    let code = u32::from(only);
    if code < 32 || code == 127 || (0x80..=0x9f).contains(&code) {
        return Err(bad());
    }
    Ok(key.to_owned())
}

/// Checks what a phone sent and returns the events to post. Numbers are held to their range, a key must be from the list, and
/// anything else is refused whole, so a call either runs fully or not at all. Text with a new line becomes text, Enter, text.
/// `pressed` says whether a button is held from an earlier call, so a move while it is down is a drag.
pub fn clean_events(events: &Value, mut pressed: bool) -> Result<Cleaned> {
    let Some(list) = events.as_array() else { return Err(bad()) };
    if list.len() > MAX_EVENTS {
        return Err(failure(&format!("Send up to {MAX_EVENTS} screen actions at a time.")));
    }
    let mut out = Vec::new();
    for event in list {
        let Some(fields) = event.as_object() else { return Err(bad()) };
        let kind = fields.get("type").and_then(Value::as_str).unwrap_or_default();
        if let Some(pointer) = Pointer::parse(kind) {
            let (x, y) = (fraction(event.at("x"))?, fraction(event.at("y"))?);
            out.push(Event::Pointer { kind: pointer, x, y, drag: pointer == Pointer::Move && pressed });
            match pointer {
                Pointer::Down => pressed = true,
                Pointer::Move => {}
                _ => pressed = false,
            }
        } else if kind == "scroll" {
            out.push(Event::Scroll { x: fraction(event.at("x"))?, y: fraction(event.at("y"))?, dx: distance(event.at("dx"))?, dy: distance(event.at("dy"))? });
        } else if kind == "text" {
            let Some(text) = event.text("text").filter(|text| js::len(text) <= MAX_TEXT) else {
                return Err(failure(&format!("Type up to {} characters at a time.", js::grouped(MAX_TEXT as f64))));
            };
            let unified = text.replace("\r\n", "\n").replace('\r', "\n");
            let kept: String = unified.chars().filter(|c| !matches!(*c, '\u{0}'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{7f}')).collect();
            for (index, line) in kept.split('\n').enumerate() {
                if index > 0 {
                    out.push(Event::Key { key: "enter".into(), modifiers: Vec::new() });
                }
                // A tab inside a line is its own key too.
                for (at, piece) in line.split('\t').enumerate() {
                    if at > 0 {
                        out.push(Event::Key { key: "tab".into(), modifiers: Vec::new() });
                    }
                    if !piece.is_empty() {
                        out.push(Event::Text(piece.to_owned()));
                    }
                }
            }
        } else if kind == "key" {
            let modifiers: Vec<&str> = match fields.get("modifiers") {
                None => Vec::new(),
                Some(Value::Array(items)) if items.len() <= MODIFIERS.len() => {
                    let mut names = Vec::new();
                    for item in items {
                        match item.as_str().filter(|name| MODIFIERS.contains(name)) {
                            Some(name) => names.push(name),
                            None => return Err(bad()),
                        }
                    }
                    names
                }
                Some(_) => return Err(bad()),
            };
            let key = clean_key(event.at("key"))?;
            let mut unique: Vec<String> = Vec::new();
            for name in modifiers {
                if !unique.iter().any(|seen| seen == name) {
                    unique.push(name.to_owned());
                }
            }
            out.push(Event::Key { key, modifiers: unique });
        } else {
            return Err(bad());
        }
    }
    Ok(Cleaned { events: out, pressed })
}

fn xdotool_key(key: &str) -> Option<&'static str> {
    Some(match key {
        "enter" => "Return",
        "tab" => "Tab",
        "escape" => "Escape",
        "backspace" => "BackSpace",
        "delete" => "Delete",
        "space" => "space",
        "up" => "Up",
        "down" => "Down",
        "left" => "Left",
        "right" => "Right",
        "home" => "Home",
        "end" => "End",
        "pageup" => "Prior",
        "pagedown" => "Next",
        _ => return None,
    })
}

fn xdotool_punct(key: &str) -> Option<&'static str> {
    Some(match key {
        "." => "period",
        "," => "comma",
        "-" => "minus",
        "=" => "equal",
        "/" => "slash",
        ";" => "semicolon",
        "'" => "apostrophe",
        "`" => "grave",
        "[" => "bracketleft",
        "]" => "bracketright",
        "\\" => "backslash",
        _ => return None,
    })
}

fn xdotool_modifier(name: &str) -> &'static str {
    match name {
        "super" => "Super_L",
        "cmd" | "ctrl" => "ctrl",
        "alt" => "alt",
        _ => "shift",
    }
}

/// The xdotool commands (argument lists) for tidied events on a screen at `bounds`.
pub fn xdotool_commands(events: &[Event], bounds: &Bounds) -> Vec<Vec<String>> {
    let point = |x: f64, y: f64| -> [String; 2] {
        let across = js::round(x * (bounds.width - 1) as f64) as i64;
        let down = js::round(y * (bounds.height - 1) as f64) as i64;
        [(bounds.x + across).to_string(), (bounds.y + down).to_string()]
    };
    let words = |list: &[&str]| list.iter().map(|word| (*word).to_owned()).collect::<Vec<_>>();
    let mut commands = Vec::new();
    for event in events {
        match event {
            Event::Pointer { kind, x, y, .. } => {
                let [px, py] = point(*x, *y);
                let mut command = vec!["mousemove".to_owned(), px, py];
                match kind {
                    Pointer::Move => {}
                    Pointer::Down => command.extend(words(&["mousedown", "1"])),
                    Pointer::Up => command.extend(words(&["mouseup", "1"])),
                    // The phone sends a click first, so one more press here makes the pair the desktop reads as a double click.
                    Pointer::Click | Pointer::DoubleClick => command.extend(words(&["click", "1"])),
                    Pointer::RightClick => command.extend(words(&["click", "3"])),
                }
                commands.push(command);
            }
            Event::Scroll { x, y, dx, dy } => {
                let [px, py] = point(*x, *y);
                commands.push(vec!["mousemove".to_owned(), px, py]);
                // One wheel click is about 40 pixels. Buttons 4 to 7 are up, down, left and right.
                for (amount, back, forward) in [(*dy, "4", "5"), (*dx, "6", "7")] {
                    if amount != 0 {
                        let repeat = ((amount.unsigned_abs() as f64 / 40.0).ceil() as u64).min(20);
                        commands.push(
                            words(&["click", "--repeat"])
                                .into_iter()
                                .chain([repeat.to_string(), (if amount < 0 { back } else { forward }).to_owned()])
                                .collect(),
                        );
                    }
                }
            }
            Event::Text(text) => commands.push(words(&["type", "--delay", "0", "--clearmodifiers", "--"]).into_iter().chain([text.clone()]).collect()),
            Event::Key { key, modifiers } => {
                let single = key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric();
                let name = xdotool_key(key).map(str::to_owned).or_else(|| single.then(|| key.clone())).or_else(|| xdotool_punct(key).map(str::to_owned));
                match name {
                    None => commands.push(words(&["type", "--delay", "0", "--clearmodifiers", "--"]).into_iter().chain([key.clone()]).collect()),
                    Some(name) => {
                        let mut parts: Vec<&str> = Vec::new();
                        for modifier in modifiers {
                            let mapped = xdotool_modifier(modifier);
                            if !parts.contains(&mapped) {
                                parts.push(mapped);
                            }
                        }
                        parts.push(&name);
                        commands.push(vec!["key".to_owned(), "--clearmodifiers".to_owned(), parts.join("+")]);
                    }
                }
            }
        }
    }
    commands
}

/// What an injector is asked to do.
#[derive(Clone, Debug)]
pub struct InjectJob {
    /// The display the events are for.
    pub display: Display,
    /// All displays (X11 may aim at the only one when it has no bounds).
    pub displays: Vec<Display>,
    /// Where on the system's own screen the display is, when the source says.
    pub bounds: Option<Bounds>,
    pub events: Vec<Event>,
    /// Only lets go of the left button; it must work after the display was unplugged.
    pub release: bool,
}

/// Posts a phone's events.
pub trait Injector: Send + Sync {
    fn inject(&self, job: InjectJob) -> BoxFuture<Result<()>>;
}

/// What can post input here.
pub enum Inject {
    /// An injector that is there.
    Ready(Arc<dyn Injector>),
    /// One line for a person: why nothing can.
    Problem(String),
}

/// The paths of the programs the injectors start. A test points them at its own.
#[derive(Clone, Debug)]
pub struct InputTools {
    pub osascript: PathBuf,
    pub powershell: Option<PathBuf>,
}

impl Default for InputTools {
    fn default() -> Self {
        let root = std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from("C:\\Windows"), PathBuf::from);
        Self { osascript: "/usr/bin/osascript".into(), powershell: Some(root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe")) }
    }
}

fn tool_options(dirs: &[PathBuf], extra: &[(String, String)], timeout: Duration) -> ToolOptions {
    ToolOptions { env: tools::tool_env(dirs, extra), timeout, ..ToolOptions::default() }
}

/// Runs the macOS script with one job: `{ action: "info" }` or `{ action: "input", display, events }`.
pub async fn mac_script(job: &Value, dirs: &[PathBuf], osascript: &Path) -> Result<Value> {
    let args = ["-l".to_owned(), "JavaScript".to_owned(), "-e".to_owned(), MAC_SCRIPT.to_owned(), js::stringify(job)];
    let out = tools::run_tool(TOOL, Some(osascript), &args, &tool_options(dirs, &[], Duration::from_secs(20))).await?;
    serde_json::from_str(js::trim(&out)).map_err(|_| failure("Mouse and keyboard control sent back something unexpected."))
}

/// The display number the scripts count from, or 1.
fn display_number(display: &Display) -> u64 {
    let id = &display.id;
    if (1..=2).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) { id.parse().unwrap_or(1) } else { 1 }
}

struct MacInjector {
    dirs: Vec<PathBuf>,
    tools: InputTools,
}

impl Injector for MacInjector {
    fn inject(&self, job: InjectJob) -> BoxFuture<Result<()>> {
        let (dirs, osascript) = (self.dirs.clone(), self.tools.osascript.clone());
        Box::pin(async move {
            let events: Vec<Value> = job.events.iter().map(Event::to_json).collect();
            let answer = mac_script(&json!({ "action": "input", "display": display_number(&job.display), "events": events }), &dirs, &osascript).await?;
            if answer.text("error") == Some("accessibility") {
                return Err(failure(NEED_ACCESSIBILITY));
            }
            if answer.yes("ok") { Ok(()) } else { Err(failure("Mouse and keyboard control didn't work.")) }
        })
    }
}

struct WindowsInjector {
    dirs: Vec<PathBuf>,
    tools: InputTools,
}

impl Injector for WindowsInjector {
    fn inject(&self, job: InjectJob) -> BoxFuture<Result<()>> {
        let (dirs, shell) = (self.dirs.clone(), self.tools.powershell.clone());
        Box::pin(async move {
            // The script is saved to a private temporary folder and started with -File; the events are its one argument, base64 of JSON.
            let folder = tempfile::Builder::new().prefix("botkins-input-").tempdir().map_err(|_| failure("Mouse and keyboard control didn't work."))?;
            let file = folder.path().join("input.ps1");
            std::fs::write(&file, WIN_SCRIPT).map_err(|_| failure("Mouse and keyboard control didn't work."))?;
            let events: Vec<Value> = job.events.iter().map(Event::to_json).collect();
            let argument = STANDARD.encode(js::stringify(&json!({ "display": display_number(&job.display), "events": events })));
            let args: Vec<String> = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]
                .into_iter()
                .map(str::to_owned)
                .chain([file.to_string_lossy().into_owned(), argument])
                .collect();
            let out = tools::run_tool(TOOL, shell.as_deref(), &args, &tool_options(&dirs, &[], Duration::from_secs(20))).await?;
            if out.contains("ok") { Ok(()) } else { Err(failure("Mouse and keyboard control didn't work.")) }
        })
    }
}

struct LinuxInjector {
    dirs: Vec<PathBuf>,
    /// The `DISPLAY` and `XAUTHORITY` of this process.
    env: Vec<(String, String)>,
}

impl Injector for LinuxInjector {
    fn inject(&self, job: InjectJob) -> BoxFuture<Result<()>> {
        let (dirs, env) = (self.dirs.clone(), self.env.clone());
        Box::pin(async move {
            let xdotool = tools::find_tool("xdotool", &dirs, "linux");
            let options = tool_options(&dirs, &env, Duration::from_secs(10));
            // Forced release must also work after the display was unplugged.
            if job.release {
                let options = ToolOptions { timeout: Duration::from_secs(5), ..options };
                tools::run_tool("xdotool", xdotool.as_deref(), &["mouseup".to_owned(), "1".to_owned()], &options).await?;
                return Ok(());
            }
            let target = job.bounds.or_else(|| {
                (job.displays.len() == 1).then(|| Bounds { x: 0, y: 0, width: i64::from(job.display.width), height: i64::from(job.display.height) })
            });
            let Some(target) = target.filter(|target| target.width > 0 && target.height > 0) else {
                return Err(failure("The selected X11 monitor could not be located."));
            };
            for args in xdotool_commands(&job.events, &target) {
                tools::run_tool("xdotool", xdotool.as_deref(), &args, &options).await?;
            }
            Ok(())
        })
    }
}

/// What can post input on `platform` ("darwin", "win32" or "linux"). `env` reads this process's environment.
pub fn injector_for(platform: &str, dirs: &[PathBuf], tools_at: &InputTools, env: &dyn Fn(&str) -> Option<String>) -> Inject {
    match platform {
        "darwin" => Inject::Ready(Arc::new(MacInjector { dirs: dirs.to_vec(), tools: tools_at.clone() })),
        "win32" => Inject::Ready(Arc::new(WindowsInjector { dirs: dirs.to_vec(), tools: tools_at.clone() })),
        "linux" => {
            if env("XDG_SESSION_TYPE").as_deref() == Some("wayland") {
                return Inject::Problem("Controlling the screen needs an X11 session. It doesn't work on Wayland yet.".into());
            }
            if tools::find_tool("xdotool", dirs, "linux").is_none() {
                return Inject::Problem("Install xdotool on your computer to control its screen.".into());
            }
            let kept = ["DISPLAY", "XAUTHORITY"]
                .into_iter()
                .filter_map(|name| env(name).filter(|value| !value.is_empty()).map(|value| (name.to_owned(), value)))
                .collect();
            Inject::Ready(Arc::new(LinuxInjector { dirs: dirs.to_vec(), env: kept }))
        }
        _ => Inject::Problem("Controlling the screen isn't available on this system yet.".into()),
    }
}
