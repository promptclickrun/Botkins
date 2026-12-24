//! Usage and diagnostics from this computer to telemetry.botkins.app (telemetry.mjs). What may be
//! sent is `contracts/telemetry-v1.json` ([`crate::contract`]).
//!
//! Ids, in `<data>/telemetry.json`, readable by this user only:
//!   objectId  the person's Object ID: a random UUIDv4, one per workspace. Never derived from an
//!             account, an email, the OS user, a serial number or the link's keys.
//!   deviceId  this install's Device ID: a random UUIDv4, independent of the link's.
//!   enabled   the person's choice (Settings, the phone, `botkins telemetry on|off`). On by default.
//!
//! Off, for good, when any of these says so: the saved choice, BOTKINS_TELEMETRY=0, DO_NOT_TRACK=1,
//! or the host's config (`telemetry.enabled: false`). The environment and the config win over the
//! phone: a phone that turns telemetry on can't turn on a host its owner switched off there.
//!
//! Sending never blocks anything: events wait in a small queue in memory (at most `MAX_QUEUE`; the
//! oldest go first), a batch leaves every `FLUSH` or when `BATCH_SIZE` are waiting, and a failure
//! backs off up to `MAX_BACKOFF`. Turning it off drops what is queued at once and sends nothing more.
//! There is no timer while the queue is empty or telemetry is off.

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_state::{Chat, Run};
use parking_lot::Mutex;
use regex::Regex;
use tokio::{sync::watch, task::JoinHandle};

use crate::{
    contract, files,
    web::{Web, WebRequest},
};

pub const TELEMETRY_URL: &str = "https://telemetry.botkins.app/v1/batch";
pub const TELEMETRY_CAPABILITY: &str = "telemetry-v1";
pub const BATCH_SIZE: usize = 50;
pub const MAX_QUEUE: usize = 500;
pub const FLUSH: Duration = Duration::from_secs(60);
pub const MAX_BACKOFF: Duration = Duration::from_secs(30 * 60);
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// A stall of the runtime this long is a hang.
pub const HANG: Duration = Duration::from_secs(2);
const DAY_MS: i64 = 86_400_000;

/// The harnesses the Worker may hear by name. Any other becomes "custom".
pub const KNOWN_HARNESSES: [&str; 13] =
    ["botkins", "legacy", "copilot", "claude", "codex", "opencode", "pi", "gemini", "goose", "keyed", "acp", "hermes", "openclaw"];
/// Standard POSIX/Node/JS error codes; anything else becomes "unknown" before leaving this computer.
pub const KNOWN_ERROR_CODES: &[&str] = &[
    "econnreset",
    "econnrefused",
    "etimedout",
    "enotfound",
    "ehostunreach",
    "enetunreach",
    "eai_again",
    "epipe",
    "enoent",
    "eacces",
    "eperm",
    "enospc",
    "ebusy",
    "eexist",
    "emfile",
    "enfile",
    "eisdir",
    "enotdir",
    "einval",
    "erofs",
    "ecanceled",
    "err_invalid_arg_type",
    "err_invalid_url",
    "err_network",
    "aborterror",
    "timeouterror",
    "typeerror",
    "rangeerror",
    "syntaxerror",
    "referenceerror",
    "urierror",
    "domexception",
    "error",
    "unknown",
];
pub const KNOWN_ERROR_STAGES: [&str; 10] = ["unhandled_rejection", "save", "load", "connect", "sync", "turn", "render", "startup", "shutdown", "other"];

/// The environment, as telemetry reads it.
pub trait Env: Send + Sync {
    fn var(&self, key: &str) -> Option<String>;
}

/// This process's environment.
pub struct ProcessEnv;

impl Env for ProcessEnv {
    fn var(&self, key: &str) -> Option<String> {
        std::env::var(key).ok()
    }
}

/// An environment of a few made-up values, for tests.
#[derive(Default)]
pub struct MapEnv(pub std::collections::BTreeMap<String, String>);

impl Env for MapEnv {
    fn var(&self, key: &str) -> Option<String> {
        self.0.get(key).cloned()
    }
}

/// Why telemetry is off and can't be turned on from the app or a phone, or nothing. `config` is
/// the host's `telemetry.enabled`, when it has one.
pub fn locked_off(env: &dyn Env, config: Option<bool>) -> Option<&'static str> {
    let said = |key: &str| env.var(key).map(|text| js::trim(&text).to_owned()).unwrap_or_default();
    if matches!(said("DO_NOT_TRACK").to_lowercase().as_str(), "1" | "true" | "yes") {
        return Some("DO_NOT_TRACK");
    }
    if matches!(said("BOTKINS_TELEMETRY").to_lowercase().as_str(), "0" | "false" | "no" | "off") {
        return Some("BOTKINS_TELEMETRY");
    }
    (config == Some(false)).then_some("config")
}

/// The leading version of a text ("25.1.0-generic" → "25.1.0"), when it has one.
pub fn version_of(value: &str) -> Option<String> {
    let found = Regex::new(r"^([0-9]{1,4}(?:\.[0-9]{1,4}){0,3})").expect("a fixed pattern").captures(value)?;
    Some(found[1].to_owned())
}

fn os_of(platform: &str) -> &'static str {
    match platform {
        "darwin" => "macos",
        "win32" => "windows",
        "linux" => "linux",
        _ => "other",
    }
}

fn arch_of(arch: &str) -> &'static str {
    match arch {
        "arm64" | "aarch64" => "arm64",
        "x64" | "x86_64" => "x64",
        _ => "other",
    }
}

/// A code for an error: only known standard codes or names, else "unknown". Never its message or
/// arbitrary strings. `code` is the error's own code and `name` its kind, as JavaScript has them.
pub fn error_code(code: Option<&str>, name: Option<&str>) -> &'static str {
    let raw = code.or(name).unwrap_or("");
    let cleaned: String = raw.to_lowercase().chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' { c } else { '_' }).collect();
    let cleaned = js::head(&cleaned, 64);
    KNOWN_ERROR_CODES.iter().find(|known| **known == cleaned).copied().unwrap_or("unknown")
}

/// The code of an error of the system.
pub fn io_error_code(error: &std::io::Error) -> &'static str {
    use std::io::ErrorKind;
    match (error.raw_os_error(), error.kind()) {
        (Some(28), _) => "enospc",
        (Some(1), _) => "eperm",
        (Some(16), _) => "ebusy",
        (_, ErrorKind::NotFound) => "enoent",
        (_, ErrorKind::PermissionDenied) => "eacces",
        (_, ErrorKind::ConnectionRefused) => "econnrefused",
        (_, ErrorKind::ConnectionReset) => "econnreset",
        (_, ErrorKind::TimedOut) => "etimedout",
        (_, ErrorKind::BrokenPipe) => "epipe",
        (_, ErrorKind::AlreadyExists) => "eexist",
        (_, ErrorKind::InvalidInput) => "einval",
        _ => "unknown",
    }
}

/// The harness as the Worker may hear it.
pub fn harness_name(value: &Value) -> Option<String> {
    let raw = if value.is_null() { String::new() } else { js::string(value).to_lowercase() };
    let id = bk_models::engines::normalize_harness_engine(&raw).map_or(raw.clone(), str::to_owned);
    if KNOWN_HARNESSES.contains(&id.as_str()) {
        Some(id)
    } else if id.starts_with("acp") {
        Some("acp".into())
    } else if !id.is_empty() {
        Some("custom".into())
    } else {
        None
    }
}

/// A run's kind, from the same rule turn-timing uses.
pub fn run_kind(run: &Run, group: bool) -> &'static str {
    let set = |key: &str| json::truthy(&run.field(key));
    if !run.field("scheduleId").is_null() {
        "routine"
    } else if set("taskId") {
        "task"
    } else if set("panelId") {
        "panel"
    } else if set("workflowRunId") {
        "workflow"
    } else if group {
        "group"
    } else {
        "chat"
    }
}

/// How a run ended, in the contract's words.
pub fn run_outcome(run: &Run) -> &'static str {
    match run.status.as_str() {
        "Completed" => "ok",
        "Stopped" => "stopped",
        "Interrupted" => "interrupted",
        _ => "failed",
    }
}

/// Who a telemetry object is: "desktop" for the app, "host" for the terminal host.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Desktop,
    Host,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Host => "host",
        }
    }
}

/// What a telemetry object is made from.
pub struct TelemetryOptions {
    /// Where `telemetry.json` lives.
    pub data_dir: PathBuf,
    pub source: Source,
    /// The app's version.
    pub version: String,
    /// "dev" or "release".
    pub channel: String,
    pub env: Arc<dyn Env>,
    /// The host's config: `telemetry.enabled`.
    pub config: Arc<dyn Fn() -> Option<bool> + Send + Sync>,
    pub web: Arc<dyn Web>,
    /// A trial run (its own data folder) never sends.
    pub trial: bool,
    /// "darwin", "win32" or "linux".
    pub platform: String,
    /// The kernel's release, which is what the Worker hears as the OS version.
    pub os_release: String,
    pub arch: String,
}

#[derive(Clone)]
struct Saved {
    object_id: String,
    device_id: String,
    enabled: bool,
    off_by: Option<String>,
}

impl Saved {
    fn to_json(&self) -> Value {
        let mut state = Map::new();
        state.put("objectId", self.object_id.as_str());
        state.put("deviceId", self.device_id.as_str());
        state.put("enabled", self.enabled);
        if let Some(off_by) = &self.off_by {
            state.put("offBy", off_by.as_str());
        }
        Value::Object(state)
    }
}

struct Inner {
    saved: Saved,
    queue: Vec<Value>,
    /// Goes up on every opt-out. A batch that was in flight then and fails later is never put back.
    epoch: u64,
    backoff: Duration,
    timer: Option<JoinHandle<()>>,
    sending: Option<watch::Receiver<bool>>,
    /// A send of a full batch is on its way to start (one is enough, however many events come meanwhile).
    starting: bool,
    closed: bool,
}

pub struct Telemetry {
    file: PathBuf,
    source: Source,
    env: Arc<dyn Env>,
    config: Arc<dyn Fn() -> Option<bool> + Send + Sync>,
    web: Arc<dyn Web>,
    trial: bool,
    url: String,
    session: String,
    started_at: i64,
    context: Value,
    inner: Mutex<Inner>,
}

fn uuid_shaped(value: &Value) -> Option<String> {
    let re = Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").expect("a fixed pattern");
    value.as_str().filter(|text| re.is_match(text)).map(str::to_owned)
}

impl Telemetry {
    pub fn new(options: TelemetryOptions) -> Arc<Self> {
        let TelemetryOptions { data_dir, source, version, channel, env, config, web, trial, platform, os_release, arch } = options;
        let url = env
            .var("BOTKINS_TELEMETRY_URL")
            .filter(|url| Regex::new(r"^https?://[^\s]+$").expect("a fixed pattern").is_match(url))
            .unwrap_or_else(|| TELEMETRY_URL.to_owned());
        let mut context = Map::new();
        if let Some(version) = version_of(&version) {
            context.put("appVersion", version);
        }
        context.put("os", os_of(&platform));
        if let Some(release) = version_of(&os_release) {
            context.put("osVersion", release);
        }
        context.put("arch", arch_of(&arch));
        context.put("deviceClass", if source == Source::Host { "server" } else { "desktop" });
        context.put("channel", if channel == "dev" { "dev" } else { "release" });
        let file = data_dir.join("telemetry.json");
        let saved = Self::read(&file);
        Arc::new(Self {
            file,
            source,
            env,
            config,
            web,
            trial,
            url,
            session: bk_base::uuid(),
            started_at: now_ms(),
            context: Value::Object(context),
            inner: Mutex::new(Inner {
                saved,
                queue: Vec::new(),
                epoch: 0,
                backoff: Duration::ZERO,
                timer: None,
                sending: None,
                starting: false,
                closed: false,
            }),
        })
    }

    /// The ids and the choice from the file. Whatever is missing or damaged is made new, and the
    /// file says so at once.
    fn read(file: &std::path::Path) -> Saved {
        let saved: Value =
            std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str(&text).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let object_id = uuid_shaped(saved.at("objectId")).unwrap_or_else(bk_base::uuid);
        let device_id = uuid_shaped(saved.at("deviceId")).unwrap_or_else(bk_base::uuid);
        let enabled = !saved.no("enabled");
        let off_by = if enabled { None } else { saved.text("offBy").map(str::to_owned) };
        let state = Saved { object_id, device_id, enabled, off_by };
        if Some(state.object_id.as_str()) != saved.text("objectId") || Some(state.device_id.as_str()) != saved.text("deviceId") {
            Self::save_to(file, &state);
        }
        state
    }

    fn save_to(file: &std::path::Path, state: &Saved) {
        // A folder that can't be written keeps the ids for this run only.
        if let Some(folder) = file.parent() {
            let _ = files::private_dir(folder);
        }
        let _ = files::write_atomic(file, (js::stringify_indented(&state.to_json(), 2) + "\n").as_bytes());
    }

    /// Why it is off for good, or nothing.
    pub fn locked(&self) -> Option<&'static str> {
        locked_off(&*self.env, (self.config)())
    }

    /// Whether events are recorded and sent now.
    pub fn active(&self) -> bool {
        let locked = self.locked();
        let inner = self.inner.lock();
        self.is_active(&inner, locked)
    }

    fn is_active(&self, inner: &Inner, locked: Option<&str>) -> bool {
        !self.trial && inner.saved.enabled && locked.is_none()
    }

    /// What Settings, About, the phone and `botkins telemetry status` show.
    pub fn status(&self) -> Value {
        let locked = self.locked();
        let inner = self.inner.lock();
        let mut status = Map::new();
        status.put("enabled", inner.saved.enabled && locked.is_none());
        status.put("chosen", inner.saved.enabled);
        status.put("locked", locked);
        status.put("objectId", inner.saved.object_id.as_str());
        status.put("deviceId", inner.saved.device_id.as_str());
        status.put("source", self.source.name());
        if self.trial {
            status.put("trial", true);
        }
        Value::Object(status)
    }

    /// The ids, for About and `botkins ids`.
    pub fn ids(&self) -> Value {
        let inner = self.inner.lock();
        json!({"objectId": inner.saved.object_id, "deviceId": inner.saved.device_id})
    }

    /// The person's choice. `by` is "phone" when a paired phone asked: a phone may turn it off, and
    /// may turn it back on only if a phone turned it off (never over a choice made here or a lock).
    pub fn set_enabled(self: &Arc<Self>, on: bool, by: &str) -> Value {
        let actor = if by == "phone" { "phone" } else { "here" };
        {
            let mut inner = self.inner.lock();
            if on && actor == "phone" && !inner.saved.enabled && inner.saved.off_by.as_deref().is_some_and(|off| off != "phone") {
                drop(inner);
                return self.status();
            }
            if !on {
                // Off is off at once: what waits is dropped, and the off event itself is not sent.
                // An explicit local off upgrades an earlier phone off to "here" so a phone can no
                // longer re-enable it.
                Self::drop_waiting(&mut inner);
                let next = if inner.saved.enabled {
                    actor
                } else if inner.saved.off_by.as_deref() == Some("here") || actor == "here" {
                    "here"
                } else {
                    "phone"
                };
                if !inner.saved.enabled && inner.saved.off_by.as_deref() == Some(next) {
                    drop(inner);
                    return self.status();
                }
                inner.saved.enabled = false;
                inner.saved.off_by = Some(next.to_owned());
            } else {
                if inner.saved.enabled {
                    drop(inner);
                    return self.status();
                }
                inner.saved.enabled = true;
                inner.saved.off_by = None;
            }
            Self::save_to(&self.file, &inner.saved);
        }
        if on {
            self.record("telemetry.toggled", json!({"enabled": true}), None);
        }
        self.status()
    }

    /// Queues one event. Names and properties the contract does not have are left out; nothing
    /// here throws.
    pub fn record(self: &Arc<Self>, name: &str, props: Value, at: Option<i64>) {
        let locked = self.locked();
        let mut inner = self.inner.lock();
        if !self.is_active(&inner, locked) || inner.closed {
            return;
        }
        let props: Map = props
            .as_object()
            .map(|props| props.iter().filter(|(_, value)| !value.is_null()).map(|(key, value)| (key.clone(), value.clone())).collect())
            .unwrap_or_default();
        let Some(props) = contract::shape(name, &props) else { return };
        inner.queue.push(json!({"name": name, "t": at.unwrap_or_else(now_ms), "p": props}));
        if inner.queue.len() > MAX_QUEUE {
            let extra = inner.queue.len() - MAX_QUEUE;
            inner.queue.drain(..extra);
        }
        let full = inner.queue.len() >= BATCH_SIZE;
        drop(inner);
        if full {
            self.spawn_flush();
        } else {
            self.schedule(FLUSH);
        }
    }

    fn spawn_flush(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        if std::mem::replace(&mut self.inner.lock().starting, true) {
            return;
        }
        let this = self.clone();
        runtime.spawn(async move {
            this.inner.lock().starting = false;
            this.flush().await;
        });
    }

    /// A named place in the app was used (the contract's fixed list of features).
    pub fn feature(self: &Arc<Self>, feature: &str) {
        self.record("feature.used", json!({"feature": feature}), None);
    }

    /// An error, as a code and the stage it met it in.
    pub fn error(self: &Arc<Self>, code: &str, stage: Option<&str>) {
        let mut props = Map::new();
        props.put("code", code);
        if let Some(stage) = stage {
            props.put("stage", if KNOWN_ERROR_STAGES.contains(&stage) { stage } else { "other" });
        }
        self.record("error", Value::Object(props), None);
    }

    /// A finished turn: only its timings, counts, outcome, harness and kind.
    pub fn turn(self: &Arc<Self>, chat: Option<&Chat>, run: &Run) {
        if bk_base::json::truthy(&run.field("reaction")) || bk_base::json::truthy(&run.field("noOutput")) {
            return;
        }
        let steps: Vec<&bk_state::Step> = run.steps.iter().filter(|step| step.name.as_deref() != Some("Botkins")).collect();
        let finished = run.finished.unwrap_or_else(now_ms);
        let mut props = Map::new();
        if finished >= run.time {
            props.put("durationMs", (finished - run.time).clamp(0, DAY_MS));
        }
        if let Some(first) = run.first_token_ms.filter(|first| first.fract() == 0.0 && *first >= 0.0) {
            props.put("firstTokenMs", first.min(DAY_MS as f64) as i64);
        }
        props.put("toolCalls", steps.len().min(100_000));
        props.put("toolFailures", steps.iter().filter(|step| matches!(step.status.as_deref(), Some("Failed" | "Error"))).count().min(100_000));
        props.put("outcome", run_outcome(run));
        let harness = run
            .model
            .as_ref()
            .map(|model| model.at("harness"))
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| chat.and_then(|chat| chat.session_provider.clone().map(Value::from)));
        if let Some(harness) = harness.as_ref().and_then(harness_name) {
            props.put("harness", harness);
        }
        let group = chat.is_some_and(|chat| chat.extra.list("members").len() > 1);
        props.put("kind", run_kind(run, group));
        self.record("turn.completed", Value::Object(props), None);
    }

    /// Sets the one timer that sends what waits. None while there is nothing waiting.
    fn schedule(self: &Arc<Self>, wait: Duration) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let mut inner = self.inner.lock();
        if inner.timer.is_some() || inner.queue.is_empty() {
            return;
        }
        let delay = wait.max(inner.backoff);
        let this = self.clone();
        inner.timer = Some(runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            this.inner.lock().timer = None;
            this.flush().await;
        }));
    }

    fn clear_timer(inner: &mut Inner) {
        if let Some(timer) = inner.timer.take() {
            timer.abort();
        }
    }

    /// Sends what waits, one batch. Never fails.
    pub async fn flush(self: &Arc<Self>) {
        let locked = self.locked();
        let batch = {
            let mut inner = self.inner.lock();
            if let Some(sending) = inner.sending.clone() {
                Err(sending)
            } else {
                // The timer that called this is the one that ends here; any other is not needed now.
                if inner.timer.as_ref().is_some_and(|timer| !timer.is_finished()) {
                    Self::clear_timer(&mut inner);
                }
                if !self.is_active(&inner, locked) {
                    Self::drop_waiting(&mut inner);
                    return;
                }
                if inner.queue.is_empty() {
                    return;
                }
                let count = inner.queue.len().min(BATCH_SIZE);
                let events: Vec<Value> = inner.queue.drain(..count).collect();
                let (done, receive) = watch::channel(false);
                inner.sending = Some(receive);
                Ok((events, inner.epoch, done))
            }
        };
        let (events, epoch, done) = match batch {
            Ok(batch) => batch,
            Err(mut sending) => {
                let _ = sending.wait_for(|done| *done).await;
                return;
            }
        };
        let body = json!({"version": 1, "source": self.source.name(), "object": self.ids().at("objectId"), "device": self.ids().at("deviceId"), "session": self.session, "context": self.context, "events": events});
        let mut request = WebRequest::new("POST", self.url.clone(), SEND_TIMEOUT);
        request.headers.push(("content-type".into(), "application/json".into()));
        request.body = Some(js::stringify(&body).into_bytes());
        let (ok, retry) = match self.web.send(request).await {
            Ok(response) => (response.status == 202 || response.ok(), !matches!(response.status, 400 | 413 | 415)),
            Err(_) => (false, true),
        };
        let locked = self.locked();
        let again = {
            let mut inner = self.inner.lock();
            if ok || !retry {
                inner.backoff = Duration::ZERO;
            } else {
                inner.backoff = if inner.backoff.is_zero() { FLUSH } else { (inner.backoff * 2).min(MAX_BACKOFF) }.min(MAX_BACKOFF);
                // Put them back in front, if it is still on and there is room. Only if sharing stayed
                // on the whole time: an off since then (even one turned back on) drops them.
                if self.is_active(&inner, locked) && inner.epoch == epoch {
                    let mut queue = events;
                    queue.append(&mut inner.queue);
                    let extra = queue.len().saturating_sub(MAX_QUEUE);
                    queue.drain(..extra);
                    inner.queue = queue;
                }
            }
            inner.sending = None;
            inner.queue.len()
        };
        let _ = done.send(true);
        if again > 0 {
            self.schedule(if again >= BATCH_SIZE { Duration::ZERO } else { FLUSH });
        }
    }

    /// Something outside the saved choice changed (the host's config, the environment): when that
    /// turned it off, what waits is dropped and the timer stops now, not at the next flush.
    pub fn recheck(&self) {
        let locked = self.locked();
        let mut inner = self.inner.lock();
        if !self.is_active(&inner, locked) {
            Self::drop_waiting(&mut inner);
        }
    }

    /// Sharing went off: drop what waits, stop the timer, and void any retry of a batch already on its way.
    pub fn discard(&self) {
        Self::drop_waiting(&mut self.inner.lock());
    }

    fn drop_waiting(inner: &mut Inner) {
        inner.queue.clear();
        Self::clear_timer(inner);
        inner.epoch += 1;
        inner.backoff = Duration::ZERO;
    }

    /// How many events wait, and how long the next failure waits before it tries again.
    pub fn waiting(&self) -> (usize, Duration) {
        let inner = self.inner.lock();
        (inner.queue.len(), inner.backoff)
    }

    /// Whether a timer is set, for the host's own health and for tests of "no timer when off".
    pub fn has_timer(&self) -> bool {
        self.inner.lock().timer.is_some()
    }

    /// The app is closing: say how long it was open and send what waits. Gives up after `cap`
    /// whatever the network does, so quitting never waits on telemetry.
    pub async fn close(self: &Arc<Self>, cap: Duration) {
        self.record("session.ended", json!({"durationMs": (now_ms() - self.started_at).clamp(0, DAY_MS)}), None);
        let _ = tokio::time::timeout(cap, self.flush()).await;
        let mut inner = self.inner.lock();
        inner.closed = true;
        Self::clear_timer(&mut inner);
    }
}

/// How often the worst stall seen is looked at (the JS host's check interval).
const HANG_WINDOW: Duration = Duration::from_secs(10);
/// The longest stall that is reported, in milliseconds.
const HANG_MOST_MS: i64 = 86_400_000;

/// What `watch` set up. Dropping it stops the reports.
pub struct Watching {
    on: Arc<std::sync::atomic::AtomicBool>,
    _beat: crate::beat::Listening,
}

impl Drop for Watching {
    fn drop(&mut self) {
        self.on.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

impl Telemetry {
    /// Starts listening for what goes wrong in this process: a panic and a stall of the runtime of
    /// [`HANG`] or more, as codes and counts (never the message or where it was).
    ///
    /// A panic on a thread that isn't the runtime's is a crash of the host. One in a task of the
    /// runtime is the counterpart of JavaScript's unhandled rejection: an error, as such. A stall
    /// is the worst lateness of the shared heartbeat in each [`HANG_WINDOW`].
    pub fn watch(self: &Arc<Self>, beat: &crate::beat::Beat) -> Watching {
        use std::sync::atomic::{AtomicBool, Ordering};
        let on = Arc::new(AtomicBool::new(true));
        let (weak, flag) = (Arc::downgrade(self), on.clone());
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if flag.load(Ordering::SeqCst)
                && let Some(telemetry) = weak.upgrade()
            {
                if tokio::runtime::Handle::try_current().is_ok() {
                    telemetry.error("error", Some("unhandled_rejection"));
                } else {
                    telemetry.record("crash", json!({"kind": telemetry.source.crash_kind(), "reason": error_code(None, Some("Error"))}), None);
                }
            }
            before(info);
        }));
        let (weak, window) = (Arc::downgrade(self), Mutex::new((std::time::Instant::now(), 0.0_f64)));
        let listening = beat.listen(move |tick| {
            let late = tick.late.as_secs_f64() * 1000.0;
            let worst = {
                let mut window = window.lock();
                window.1 = window.1.max(late);
                if window.0.elapsed() < HANG_WINDOW {
                    return;
                }
                let worst = window.1;
                *window = (std::time::Instant::now(), 0.0);
                worst
            };
            if worst >= HANG.as_secs_f64() * 1000.0
                && let Some(telemetry) = weak.upgrade()
            {
                telemetry.record("hang", json!({"kind": "event_loop", "durationMs": (worst.round() as i64).min(HANG_MOST_MS)}), None);
            }
        });
        Watching { on, _beat: listening }
    }
}

impl Source {
    /// What a crash of this process is called.
    fn crash_kind(self) -> &'static str {
        match self {
            Self::Desktop => "main",
            Self::Host => "host",
        }
    }
}
