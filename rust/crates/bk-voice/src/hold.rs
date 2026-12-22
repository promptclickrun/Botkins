//! Global hold-to-dictate: a key held anywhere on the computer starts a dictation, and the words are
//! typed where the cursor is. Off by default, macOS only.
//!
//! Follows `hold-dictate.mjs`. What only the app shell can do sits behind small traits: the
//! system's permission checks and prompts ([`Prefs`]), the key monitor ([`Monitors`]; the default
//! one runs the same `osascript` program as the JavaScript host), the typing ([`Typer`]) and the
//! listeners ([`Hooks`]).

use std::{
    process::Stdio,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use bk_base::{Error, Json, Result, Value, js, json::json};
use bk_core::BoxFuture;
use parking_lot::{Mutex, MutexGuard};
use tokio::{
    io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader},
    process::Command,
    runtime::Handle,
};
use tokio_util::sync::CancellationToken;

/// The key held when none is chosen.
pub const DEFAULT_HOLD_KEY: &str = "right-option";
/// What the apps are told when the computer is not a Mac.
pub const UNSUPPORTED_PLATFORM_MESSAGE: &str = "Global hold-to-dictate is currently available on macOS.";

const ACCESSIBILITY_BODY: &str =
    "Botkins needs Accessibility access to hear when you hold your dictation key in other apps and type your words where your cursor is.";
const MICROPHONE_BODY: &str = "Botkins needs Microphone access to hear your voice while you hold the dictation key.";
const BOTH_MISSING: &str = "Allow Accessibility and Microphone access so Botkins can listen while you hold the key and type into other apps.";
const ACCESSIBILITY_URL: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const MICROPHONE_URL: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
/// The most characters typed in one go.
const CHUNK: usize = 1500;

/// A key (or keys held together) that can start a dictation.
pub struct KeyChoice {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub key_codes: &'static [u32],
    pub alt_key_codes: Option<&'static [u32]>,
}

/// The keys to choose from.
pub const HOLD_KEY_CHOICES: [KeyChoice; 7] = [
    KeyChoice {
        id: "right-option",
        label: "Right Option (⌥)",
        description: "Hold the right Option key to dictate into any app.",
        key_codes: &[61],
        alt_key_codes: None,
    },
    KeyChoice {
        id: "left-option",
        label: "Left Option (⌥)",
        description: "Hold the left Option key to dictate into any app.",
        key_codes: &[58],
        alt_key_codes: None,
    },
    KeyChoice { id: "fn", label: "Fn / Globe (🌐)", description: "Hold the Fn / Globe key to dictate into any app.", key_codes: &[63], alt_key_codes: None },
    KeyChoice {
        id: "right-command",
        label: "Right Command (⌘)",
        description: "Hold the right Command key to dictate into any app.",
        key_codes: &[54],
        alt_key_codes: None,
    },
    KeyChoice {
        id: "right-control",
        label: "Right Control (⌃)",
        description: "Hold the right Control key to dictate into any app.",
        key_codes: &[62],
        alt_key_codes: None,
    },
    KeyChoice { id: "f5", label: "F5", description: "Hold the F5 key to dictate into any app.", key_codes: &[96], alt_key_codes: None },
    KeyChoice {
        id: "option-space",
        label: "Option+Space",
        description: "Hold Option and Space together to dictate into any app.",
        key_codes: &[58, 49],
        alt_key_codes: Some(&[61, 49]),
    },
];

/// The choice with this id, or the default one.
pub fn hold_key_choice(id: &str) -> &'static KeyChoice {
    HOLD_KEY_CHOICES.iter().find(|choice| choice.id == id).unwrap_or(&HOLD_KEY_CHOICES[0])
}

fn is_key(id: &str) -> bool {
    HOLD_KEY_CHOICES.iter().any(|choice| choice.id == id)
}

/// The prompts for each permission, as the apps show them.
pub fn permission_prompts() -> Value {
    json!({
        "accessibility": {
            "title": "Allow Accessibility",
            "body": ACCESSIBILITY_BODY,
            "reason": ACCESSIBILITY_BODY,
            "settingsLabel": "Open Accessibility settings",
            "settingsUrl": ACCESSIBILITY_URL,
        },
        "microphone": {
            "title": "Allow Microphone",
            "body": MICROPHONE_BODY,
            "reason": MICROPHONE_BODY,
            "settingsLabel": "Open Microphone settings",
            "settingsUrl": MICROPHONE_URL,
        },
    })
}

fn settings_urls() -> Value {
    json!({"accessibility": ACCESSIBILITY_URL, "microphone": MICROPHONE_URL})
}

/// What is saved of the feature on this computer.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub enabled: bool,
    pub key: String,
}

impl Default for Config {
    fn default() -> Self {
        Self { enabled: false, key: DEFAULT_HOLD_KEY.to_owned() }
    }
}

impl Config {
    /// As the apps hold it.
    pub fn to_value(&self) -> Value {
        json!({"enabled": self.enabled, "key": self.key})
    }
}

/// The settings with a patch put in, or the sentence for what in it is wrong. Without a patch, the
/// settings as they are, with what is not valid put right.
pub fn hold_dictate_field(value: Option<&Value>, current: Option<&Value>) -> Result<Config> {
    let current_key = current.and_then(|current| current.filled("key").or_else(|| current.filled("holdKey")));
    let base = Config {
        enabled: current.and_then(|current| current.at("enabled").as_bool()).unwrap_or(false),
        key: current_key.filter(|key| is_key(key)).unwrap_or(DEFAULT_HOLD_KEY).to_owned(),
    };
    let Some(value) = value else { return Ok(base) };
    let Some(fields) = value.as_object() else { return Err(Error::new("Hold-to-dictate settings must be an object.")) };
    if let Some(unknown) = fields.keys().find(|field| !matches!(field.as_str(), "enabled" | "key" | "holdKey")) {
        return Err(Error::new(format!("Unknown hold-to-dictate setting \"{unknown}\".")));
    }
    let enabled = match fields.get("enabled") {
        None => base.enabled,
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err(Error::new("Hold-to-dictate enabled must be true or false.")),
    };
    let raw = fields.get("key").or_else(|| fields.get("holdKey"));
    let key = match raw {
        None => base.key,
        Some(Value::String(key)) if is_key(key) => key.clone(),
        Some(_) => return Err(Error::new("Choose one of the supported hold keys.")),
    };
    Ok(Config { enabled, key })
}

// ── Outside the host ──

/// What the system says of the permissions, and what it can be asked to open or prompt.
pub trait Prefs: Send + Sync {
    /// Whether the app may control the computer. `prompt` asks the system to show its prompt.
    /// Nothing when the system can't say.
    fn accessibility_trusted(&self, _prompt: bool) -> Option<bool> {
        None
    }
    /// The state of the microphone permission: `true`, `false` or a word such as "granted",
    /// "denied", "restricted" or "not-determined". Nothing when the system can't say.
    fn microphone_status(&self) -> Option<Value> {
        None
    }
    /// Asks for the microphone. Nothing when the system can't.
    fn ask_microphone(&self) -> Option<BoxFuture<bool>> {
        None
    }
    /// Opens a page of the system's settings. Nothing when this host can't.
    fn open_external(&self, _url: &str) -> Option<BoxFuture<Result<()>>> {
        None
    }
}

/// What a key monitor reports.
#[derive(Clone, Debug)]
pub enum MonitorEvent {
    Ready,
    Down,
    Up,
    /// `accessibility` (not allowed), or `spawn` (could not start).
    Error {
        kind: &'static str,
        message: String,
    },
    /// The program ended. `signal` is true when something stopped it.
    Exit {
        code: Option<i32>,
        signal: bool,
        stderr: String,
    },
}

/// A running key monitor.
pub trait Monitor: Send {
    /// Stops it. Nothing is reported after.
    fn stop(&mut self);
}

/// Starts key monitors.
pub trait Monitors: Send + Sync {
    /// Starts watching the keys. Events come from the monitor's own task, never from inside this call.
    fn spawn(&self, choice: &KeyChoice, events: Arc<dyn Fn(MonitorEvent) + Send + Sync>) -> Result<Box<dyn Monitor>>;
}

/// The reply of typing: whether it went in, and why not.
#[derive(Clone, Debug, Default)]
pub struct TypeReply {
    pub ok: bool,
    /// `accessibility` when the permission is missing.
    pub error: Option<String>,
}

/// Types text into the app that has the focus.
pub trait Typer: Send + Sync {
    fn type_text(&self, text: &str) -> BoxFuture<TypeReply>;
}

/// Who is told what happens. All of it is optional.
pub trait Hooks: Send + Sync {
    /// The quick chat's settings, when this host has one (`enabled`, `shortcut`).
    fn quick_chat(&self) -> Option<Value> {
        None
    }
    fn key_down(&self, _key: &str) {}
    fn key_up(&self, _key: &str) {}
    fn error(&self, _message: &str) {}
    fn status_changed(&self, _status: &Value) {}
}

/// The JXA program of the monitor: checks the permission once, then looks at the keys every 25 ms
/// and says `ready`, `down` and `up`.
pub const MAC_HOLD_MONITOR_SCRIPT: &str = r#"
ObjC.import("ApplicationServices");
ObjC.import("CoreGraphics");
ObjC.import("Foundation");

var stdout = $.NSFileHandle.fileHandleWithStandardOutput;
function emit(line) {
  var data = $.NSString.stringWithString(line + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
  stdout.writeData(data);
}

function allDown(codes) {
  for (var i = 0; i < codes.length; i++) {
    if (!$.CGEventSourceKeyState(1, codes[i])) return false;
  }
  return true;
}

function run(argv) {
  var spec = JSON.parse(argv[0]);
  if (!$.AXIsProcessTrusted()) {
    emit("error:accessibility");
    return;
  }
  emit("ready");
  var pressed = false;
  while (true) {
    var now = allDown(spec.keyCodes) || (spec.altKeyCodes ? allDown(spec.altKeyCodes) : false);
    if (now && !pressed) {
      pressed = true;
      emit("down");
    } else if (!now && pressed) {
      pressed = false;
      emit("up");
    }
    $.NSThread.sleepForTimeInterval(0.025);
  }
}
"#;

/// The default monitor: `/usr/bin/osascript -l JavaScript` running [`MAC_HOLD_MONITOR_SCRIPT`].
pub struct OsascriptMonitors {
    program: String,
    runtime: Handle,
}

impl OsascriptMonitors {
    /// The system's `osascript`. Made inside the runtime.
    pub fn new() -> Self {
        Self::with_program("/usr/bin/osascript")
    }

    /// Another program that is run in its place (for a test).
    pub fn with_program(program: &str) -> Self {
        Self { program: program.to_owned(), runtime: Handle::current() }
    }
}

impl Default for OsascriptMonitors {
    fn default() -> Self {
        Self::new()
    }
}

struct Running {
    stop: CancellationToken,
    stopped: Arc<AtomicBool>,
}

impl Monitor for Running {
    fn stop(&mut self) {
        if !self.stopped.swap(true, Ordering::SeqCst) {
            self.stop.cancel();
        }
    }
}

impl Monitors for OsascriptMonitors {
    fn spawn(&self, choice: &KeyChoice, events: Arc<dyn Fn(MonitorEvent) + Send + Sync>) -> Result<Box<dyn Monitor>> {
        let payload = js::stringify(&json!({"keyCodes": choice.key_codes, "altKeyCodes": choice.alt_key_codes}));
        let (stop, stopped) = (CancellationToken::new(), Arc::new(AtomicBool::new(false)));
        let running = Running { stop: stop.clone(), stopped: stopped.clone() };
        let spawned = {
            let _inside = self.runtime.enter();
            Command::new(&self.program)
                .args(["-l", "JavaScript", "-e", MAC_HOLD_MONITOR_SCRIPT, &payload])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
        };
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => {
                let message = format!("Could not start the hold-to-dictate listener: {error}");
                self.runtime.spawn(async move { events(MonitorEvent::Error { kind: "spawn", message }) });
                return Ok(Box::new(running));
            }
        };
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        self.runtime.spawn(async move {
            let said = Arc::new(Mutex::new(String::new()));
            let collect = stderr.map(|mut stderr| {
                let said = said.clone();
                tokio::spawn(async move {
                    let mut text = Vec::new();
                    let _ = stderr.read_to_end(&mut text).await;
                    said.lock().push_str(&String::from_utf8_lossy(&text));
                })
            });
            let tell = |event: MonitorEvent| {
                if !stopped.load(Ordering::SeqCst) {
                    events(event);
                }
            };
            let reading = async {
                let Some(stdout) = stdout else { return };
                let mut lines = BufReader::new(stdout).split(b'\n');
                while let Ok(Some(line)) = lines.next_segment().await {
                    match js::trim(&String::from_utf8_lossy(&line)) {
                        "ready" => tell(MonitorEvent::Ready),
                        "down" => tell(MonitorEvent::Down),
                        "up" => tell(MonitorEvent::Up),
                        "error:accessibility" => tell(MonitorEvent::Error {
                            kind: "accessibility",
                            message: "Accessibility permission is turned off. Allow Botkins in System Settings › Privacy & Security › Accessibility."
                                .to_owned(),
                        }),
                        _ => {}
                    }
                }
            };
            tokio::select! {
                () = stop.cancelled() => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                }
                () = reading => {
                    let status = child.wait().await;
                    if let Some(collect) = collect {
                        let _ = collect.await;
                    }
                    let (code, signal) = match &status {
                        Ok(status) => (status.code(), status.code().is_none()),
                        Err(_) => (None, false),
                    };
                    tell(MonitorEvent::Exit { code, signal, stderr: js::trim(&said.lock()).to_owned() });
                }
            }
        });
        Ok(Box::new(running))
    }
}

/// Types dictated text into the focused app, in pieces of at most 1500 characters.
/// Returns `{ok, inserted, chars?, permission?, error?}`.
pub async fn insert_focused_text(typer: &dyn Typer, text: &str) -> Value {
    let clean = js::trim(text);
    if clean.is_empty() {
        return json!({"ok": true, "inserted": false, "chars": 0});
    }
    let total = js::len(clean);
    let mut offset = 0;
    while offset < total {
        let piece = js::slice(clean, offset, offset + CHUNK);
        let reply = typer.type_text(piece).await;
        if reply.error.as_deref() == Some("accessibility") {
            return json!({"ok": false, "inserted": false, "permission": "accessibility", "error": "Accessibility permission is needed to type dictated text into other apps."});
        }
        if !reply.ok {
            return json!({"ok": false, "inserted": false, "error": "Could not insert the dictated text into the focused app."});
        }
        offset += CHUNK;
    }
    json!({"ok": true, "inserted": true, "chars": total})
}

// ── The manager ──

fn permission_state(value: Option<&Value>) -> &'static str {
    match value {
        Some(Value::Bool(true)) => "granted",
        Some(Value::Bool(false)) => "denied",
        Some(Value::String(word)) => match word.as_str() {
            "granted" => "granted",
            "not-determined" => "not-determined",
            "restricted" => "restricted",
            "denied" => "denied",
            _ => "unknown",
        },
        _ => "unknown",
    }
}

fn missing_text(missing: &[&str]) -> Option<&'static str> {
    match (missing.contains(&"accessibility"), missing.contains(&"microphone")) {
        (true, true) => Some(BOTH_MISSING),
        (true, false) => Some(ACCESSIBILITY_BODY),
        (false, true) => Some(MICROPHONE_BODY),
        (false, false) => None,
    }
}

struct State {
    config: Config,
    monitor: Option<Box<dyn Monitor>>,
    monitor_id: Option<u64>,
    armed: bool,
    holding: bool,
    error: Option<String>,
    conflict: bool,
    disposed: bool,
}

/// What a manager is made with.
pub struct Options {
    /// `darwin` for a Mac; the feature works nowhere else.
    pub platform: String,
    pub prefs: Arc<dyn Prefs>,
    pub monitors: Arc<dyn Monitors>,
    pub typer: Arc<dyn Typer>,
    pub hooks: Arc<dyn Hooks>,
}

/// Permissions, the key monitor and the typing of global hold-to-dictate.
pub struct HoldDictate {
    supported: bool,
    platform: String,
    prefs: Arc<dyn Prefs>,
    monitors: Arc<dyn Monitors>,
    typer: Arc<dyn Typer>,
    hooks: Arc<dyn Hooks>,
    state: Mutex<State>,
    tickets: AtomicU64,
    me: Weak<HoldDictate>,
}

impl HoldDictate {
    pub fn new(options: Options) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            supported: options.platform == "darwin",
            platform: options.platform,
            prefs: options.prefs,
            monitors: options.monitors,
            typer: options.typer,
            hooks: options.hooks,
            state: Mutex::new(State {
                config: Config::default(),
                monitor: None,
                monitor_id: None,
                armed: false,
                holding: false,
                error: None,
                conflict: false,
                disposed: false,
            }),
            tickets: AtomicU64::new(0),
            me: me.clone(),
        })
    }

    /// Whether this computer can do it.
    pub fn supported(&self) -> bool {
        self.supported
    }

    /// The settings now.
    pub fn config(&self) -> Config {
        self.state.lock().config.clone()
    }

    /// What the system says of Accessibility and Microphone. Checking never opens a prompt.
    pub fn check_permissions(&self) -> Value {
        if !self.supported {
            return json!({"accessibility": "unsupported", "microphone": "unsupported"});
        }
        let accessibility = self.prefs.accessibility_trusted(false).map_or("unknown", |trusted| if trusted { "granted" } else { "denied" });
        let microphone = permission_state(self.prefs.microphone_status().as_ref());
        json!({"accessibility": accessibility, "microphone": microphone})
    }

    fn missing(permissions: &Value) -> Vec<&'static str> {
        let mut missing = Vec::new();
        if permissions.text("accessibility") != Some("granted") {
            missing.push("accessibility");
        }
        if permissions.text("microphone") != Some("granted") {
            missing.push("microphone");
        }
        missing
    }

    fn status_of(&self, state: &State) -> Value {
        let choice = hold_key_choice(&state.config.key);
        let active = self.supported && state.holding && !state.disposed;
        let choices: Vec<Value> =
            HOLD_KEY_CHOICES.iter().map(|choice| json!({"id": choice.id, "label": choice.label, "description": choice.description})).collect();
        json!({
            "supported": self.supported,
            "platform": self.platform,
            "enabled": self.supported && state.config.enabled,
            "key": state.config.key,
            "keyLabel": choice.label,
            "armed": self.supported && state.armed && !state.disposed,
            "active": active,
            "holding": active,
            "permissions": self.check_permissions(),
            "prompts": permission_prompts(),
            "settingsUrls": settings_urls(),
            "choices": choices,
            "conflict": state.conflict,
            "error": state.error.clone().unwrap_or_default(),
            "unsupportedReason": if self.supported { Value::Null } else { json!(UNSUPPORTED_PLATFORM_MESSAGE) },
        })
    }

    /// What the apps show now.
    pub fn status(&self) -> Value {
        let state = self.state.lock();
        self.status_of(&state)
    }

    /// Lets the state go, tells the listeners (when `emit`), and gives the result built from the status.
    fn settle(&self, state: MutexGuard<'_, State>, emit: bool, build: impl FnOnce(Value) -> Value) -> Value {
        let status = self.status_of(&state);
        drop(state);
        if emit {
            self.hooks.status_changed(&status);
        }
        build(status)
    }

    fn stop_monitor(&self, state: &mut State) {
        if let Some(mut monitor) = state.monitor.take() {
            monitor.stop();
        }
        state.monitor_id = None;
        state.armed = false;
        state.holding = false;
    }

    fn arm(&self, state: &mut State) -> Result<()> {
        self.stop_monitor(state);
        let id = self.tickets.fetch_add(1, Ordering::Relaxed);
        state.monitor_id = Some(id);
        let me = self.me.clone();
        let events: Arc<dyn Fn(MonitorEvent) + Send + Sync> = Arc::new(move |event| {
            if let Some(manager) = me.upgrade() {
                manager.on_event(id, event);
            }
        });
        state.monitor = Some(self.monitors.spawn(hold_key_choice(&state.config.key), events)?);
        Ok(())
    }

    fn on_event(&self, id: u64, event: MonitorEvent) {
        let mut state = self.state.lock();
        if state.monitor_id != Some(id) || state.disposed {
            return;
        }
        match event {
            MonitorEvent::Ready => {
                state.armed = true;
                state.error = None;
                state.conflict = false;
                self.settle(state, true, |status| status);
            }
            MonitorEvent::Down => {
                // The permissions are looked at again: they may have been taken back in System Settings.
                let missing = Self::missing(&self.check_permissions());
                if !missing.is_empty() {
                    self.stop_monitor(&mut state);
                    let message = missing_text(&missing).map(str::to_owned);
                    state.error = message.clone();
                    self.settle(state, true, |status| status);
                    self.hooks.error(message.as_deref().unwrap_or(""));
                    return;
                }
                state.holding = true;
                let key = state.config.key.clone();
                self.settle(state, true, |status| status);
                self.hooks.key_down(&key);
            }
            MonitorEvent::Up => {
                if !state.holding {
                    return;
                }
                state.holding = false;
                let key = state.config.key.clone();
                self.settle(state, true, |status| status);
                self.hooks.key_up(&key);
            }
            MonitorEvent::Error { kind, message } => {
                self.stop_monitor(&mut state);
                let said = if kind == "accessibility" { ACCESSIBILITY_BODY.to_owned() } else { message };
                state.error = Some(said.clone());
                self.settle(state, true, |status| status);
                self.hooks.error(&said);
            }
            MonitorEvent::Exit { code, signal, stderr } => {
                self.stop_monitor(&mut state);
                if code != Some(0) && !signal {
                    let said = if stderr.is_empty() {
                        "Hold-to-dictate listener stopped unexpectedly. Turn it off and back on to retry.".to_owned()
                    } else {
                        format!("Hold-to-dictate listener stopped unexpectedly: {stderr}")
                    };
                    state.error = Some(said.clone());
                    self.settle(state, true, |status| status);
                    self.hooks.error(&said);
                    return;
                }
                self.settle(state, true, |status| status);
            }
        }
    }

    fn quick_chat_conflict(&self, key: &str, over: Option<&Value>) -> bool {
        if key != "option-space" {
            return false;
        }
        let quick = over.cloned().or_else(|| self.hooks.quick_chat());
        quick.is_some_and(|quick| quick.truthy("enabled") && quick.text("shortcut") == Some("Alt+Space"))
    }

    /// Puts new settings in (a patch of `enabled` and `key`; nothing re-applies the ones held), turns
    /// the key monitor on or off to match and says how it went: `{ok, error?, status, …}`.
    pub fn apply(&self, input: Option<&Value>, quick_chat: Option<&Value>) -> Value {
        let mut state = self.state.lock();
        if state.disposed {
            return self.settle(state, false, |status| json!({"ok": false, "error": "Hold-to-dictate is shutting down.", "status": status}));
        }
        let held = state.config.to_value();
        let next = match hold_dictate_field(input, Some(&held)) {
            Ok(next) => next,
            Err(error) => {
                let message = if error.message().is_empty() { "Hold-to-dictate settings couldn't be saved.".to_owned() } else { error.message().to_owned() };
                state.error = Some(message.clone());
                state.conflict = false;
                return self.settle(state, true, |status| json!({"ok": false, "error": message, "status": status}));
            }
        };
        if !self.supported {
            self.stop_monitor(&mut state);
            state.config = Config { enabled: false, key: next.key.clone() };
            state.conflict = false;
            state.error = next.enabled.then(|| UNSUPPORTED_PLATFORM_MESSAGE.to_owned());
            let error = state.error.clone();
            return self.settle(state, true, |status| json!({"ok": !next.enabled, "unsupported": next.enabled, "error": error, "status": status}));
        }
        if !next.enabled {
            self.stop_monitor(&mut state);
            state.config = next;
            state.conflict = false;
            state.error = None;
            return self.settle(state, true, |status| json!({"ok": true, "error": null, "status": status}));
        }
        if self.quick_chat_conflict(&next.key, quick_chat) {
            self.stop_monitor(&mut state);
            state.config = next;
            state.conflict = true;
            let message = "Option+Space is already used by Quick Chat. Pick a different hold key or change Quick Chat's shortcut.";
            state.error = Some(message.to_owned());
            return self.settle(state, true, |status| json!({"ok": false, "conflict": true, "error": message, "status": status}));
        }
        let missing = Self::missing(&self.check_permissions());
        if !missing.is_empty() {
            self.stop_monitor(&mut state);
            state.config = next;
            state.conflict = false;
            let message = missing_text(&missing).map(str::to_owned);
            state.error = message.clone();
            return self.settle(state, true, |status| json!({"ok": false, "missingPermissions": missing, "error": message, "status": status}));
        }
        let key_changed = next.key != state.config.key;
        state.config = next;
        state.conflict = false;
        state.error = None;
        if state.monitor.is_none() || key_changed {
            if let Err(error) = self.arm(&mut state) {
                self.stop_monitor(&mut state);
                let message = if error.message().is_empty() { "Could not arm global hold-to-dictate.".to_owned() } else { error.message().to_owned() };
                state.error = Some(message.clone());
                return self.settle(state, true, |status| json!({"ok": false, "error": message, "status": status}));
            }
            return self.settle(state, false, |status| json!({"ok": true, "error": null, "status": status}));
        }
        self.settle(state, true, |status| json!({"ok": true, "error": null, "status": status}))
    }

    /// Applies the settings as they are held: after a permission came in.
    fn reapply(&self) {
        let held = self.config().to_value();
        self.apply(Some(&held), None);
    }

    fn rearm_if_needed(&self) -> bool {
        let state = self.state.lock();
        state.config.enabled && !state.armed
    }

    fn emit(&self) {
        let status = self.status();
        self.hooks.status_changed(&status);
    }

    /// Opens a page of the system's settings: `{ok, url?, error?}`.
    pub async fn open_permission_settings(&self, kind: &str) -> Value {
        if !self.supported {
            return json!({"ok": false, "error": UNSUPPORTED_PLATFORM_MESSAGE});
        }
        let url = match kind {
            "accessibility" => ACCESSIBILITY_URL,
            "microphone" => MICROPHONE_URL,
            _ => return json!({"ok": false, "error": "Unknown permission pane."}),
        };
        let Some(open) = self.prefs.open_external(url) else { return json!({"ok": false, "error": "Could not open System Settings from here.", "url": url}) };
        match open.await {
            Ok(()) => json!({"ok": true, "url": url}),
            Err(error) => {
                json!({"ok": false, "error": if error.message().is_empty() { "Could not open System Settings." } else { error.message() }, "url": url})
            }
        }
    }

    /// Asks for a permission, the way the system allows: `{ok, status, …}`.
    pub async fn request_permission(&self, kind: &str) -> Value {
        if !self.supported {
            return json!({"ok": false, "status": "unsupported", "error": UNSUPPORTED_PLATFORM_MESSAGE});
        }
        let prompts = permission_prompts();
        match kind {
            "accessibility" => {
                let granted = self.prefs.accessibility_trusted(true).unwrap_or(false);
                let result = json!({
                    "ok": granted,
                    "status": if granted { "granted" } else { "denied" },
                    "prompt": prompts.at("accessibility"),
                    "settingsUrl": ACCESSIBILITY_URL,
                });
                // Someone who had it on and has just allowed it needs not turn it on again.
                if granted && self.rearm_if_needed() {
                    self.reapply();
                } else {
                    self.emit();
                }
                result
            }
            "microphone" => {
                let current = self.check_permissions().text("microphone").unwrap_or("unknown").to_owned();
                if current == "granted" {
                    if self.rearm_if_needed() {
                        self.reapply();
                    }
                    return json!({"ok": true, "status": "granted", "prompt": prompts.at("microphone"), "settingsUrl": MICROPHONE_URL});
                }
                // Once the system has said no, nothing is asked again: the person is sent to Settings.
                if current == "denied" || current == "restricted" {
                    self.emit();
                    return json!({"ok": false, "status": current, "needsSettings": true, "prompt": prompts.at("microphone"), "settingsUrl": MICROPHONE_URL});
                }
                let granted = match self.prefs.ask_microphone() {
                    Some(asking) => asking.await,
                    None => false,
                };
                let status = if granted { "granted".to_owned() } else { self.check_permissions().text("microphone").unwrap_or("unknown").to_owned() };
                if granted && self.rearm_if_needed() {
                    self.reapply();
                } else {
                    self.emit();
                }
                json!({"ok": granted, "status": status, "needsSettings": !granted, "prompt": prompts.at("microphone"), "settingsUrl": MICROPHONE_URL})
            }
            _ => json!({"ok": false, "status": "unknown", "error": "Unknown permission."}),
        }
    }

    /// Types what was dictated into the focused app: `{ok, inserted, …}`.
    pub async fn deliver_transcript(&self, text: &str) -> Value {
        if !self.supported {
            return json!({"ok": false, "inserted": false, "error": UNSUPPORTED_PLATFORM_MESSAGE});
        }
        if self.check_permissions().text("accessibility") != Some("granted") {
            self.state.lock().error = Some(ACCESSIBILITY_BODY.to_owned());
            self.emit();
            return json!({"ok": false, "inserted": false, "permission": "accessibility", "error": ACCESSIBILITY_BODY});
        }
        let result = insert_focused_text(self.typer.as_ref(), text).await;
        if !result.truthy("ok")
            && let Some(error) = result.filled("error")
        {
            self.state.lock().error = Some(error.to_owned());
            self.emit();
        }
        result
    }

    /// Stops the monitor for good.
    pub fn dispose(&self) {
        let mut state = self.state.lock();
        state.disposed = true;
        self.stop_monitor(&mut state);
        state.conflict = false;
        state.error = None;
    }
}
