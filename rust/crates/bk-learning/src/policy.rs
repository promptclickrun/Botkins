//! The computer's learning policy ("learning-policy-v1"): the owner's one answer to "Should your
//! agents learn as you go?", whether learning updates are shown, and per-agent opt-outs, with
//! versioned content-free receipts. One authoritative record on the host, in `learning/policy.json`,
//! written atomically.
//!
//! Follows `learning-policy.mjs`; the write rules are in [`crate::rules`].
//!
//! A record that exists but can't be read, doesn't parse or is from a newer version is never
//! migrated or overwritten: its bytes stay as they are, learning and policy writes are held, and
//! the view reports `recovery`. Only a record that is absent is migrated.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{
    Error, Json, Map, Result, Value, js,
    json::{self, json},
    time,
};
use bk_core::Workspace;
use bk_state::{Bot, State};
use parking_lot::Mutex;

use crate::{
    files,
    rules::{self, CONSENT_STATES, Decision, POLICY_VERSION, REQUESTS_MAX, bot_id_ok, host_allows, int_ok, normalize_fields, owner_bot},
};

/// What the policy's capability is called to the apps.
pub const LEARNING_POLICY_CAP: &str = "learning-policy-v1";
/// The kinds of receipt.
pub const RECEIPT_KINDS: [&str; 6] = ["migrate", "setup", "learn", "showUpdates", "agent", "quiet-update"];
/// What an older client is told when it tries to change learning.
pub const UPGRADE_REQUIRED: &str = "Update Botkins on this device to change learning.";
/// Why a record can't be used.
pub const RECOVERY_REASONS: [&str; 3] = ["unreadable", "malformed", "unsupported"];
const RECEIPTS_MAX: usize = 500;

/// What the owner is told when the record can't be used.
pub fn recovery_message(reason: &str) -> String {
    let why = match reason {
        "unsupported" => "is from a newer Botkins. Update Botkins on this computer.",
        "unreadable" => "can't be read. Check the data folder's permissions.",
        _ => "is damaged. Restore learning/policy.json from a backup.",
    };
    format!("Learning is paused: this computer's learning record {why} Nothing was changed.")
}

/// Whether the environment turns the policy on.
pub fn policy_enabled() -> bool {
    std::env::var("BOTKINS_ENABLE_LEARNING_POLICY").is_ok_and(|value| value == "1")
}

/// What stops when learning turns off. The hill climber implements it: it drops the queued review of
/// a bot and never catches up the turns before it later.
pub trait Stops: Send + Sync {
    /// Called with the state held.
    fn stop_bot(&self, state: &mut State, bot_id: &str, now: i64);
}

/// A replacement for the atomic write of the policy file.
pub type Writer = Arc<dyn Fn(&Path, &str) -> Result<()> + Send + Sync>;

/// How the policy is opened.
#[derive(Clone, Default)]
pub struct Options {
    /// Overrides the environment gate.
    pub enabled: Option<bool>,
    /// Whether the state as loaded was in use, decided before this start made anything (main chats,
    /// defaults); else it is read from the state (`onboarded`, or any chat).
    pub loaded_in_use: Option<bool>,
    /// The clock, for tests.
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    /// Replaces the atomic write, for tests (a shutdown mid-write).
    pub write: Option<Writer>,
}

type Listener = Arc<dyn Fn(&Value) + Send + Sync>;

#[derive(Default)]
struct Inner {
    record: Option<Value>,
    recovery: Option<Value>,
    listeners: Vec<(u64, Listener)>,
    listener_seq: u64,
}

/// The learning policy of this computer.
pub struct LearningPolicy {
    file: PathBuf,
    dir: PathBuf,
    enabled: bool,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    write: Writer,
    inner: Mutex<Inner>,
    stops: OnceLock<Arc<dyn Stops>>,
}

static SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn base36(mut number: u64) -> String {
    if number == 0 {
        return "0".into();
    }
    let mut digits = Vec::new();
    while number > 0 {
        digits.push(char::from_digit((number % 36) as u32, 36).unwrap_or('0'));
        number /= 36;
    }
    digits.iter().rev().collect()
}

fn receipt_id(now: i64) -> String {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed) % 1296;
    let rest = base36(seq);
    let uuid = bk_base::uuid();
    format!("lrc_{}_{}{}{}", base36(now.max(0) as u64), if rest.len() < 2 { "0" } else { "" }, rest, js::head(&uuid, 6))
}

fn fresh(now: i64) -> Value {
    json!({"v": POLICY_VERSION, "revision": 0, "epoch": 0, "consent": {"state": "unset"}, "showUpdates": false, "optedOut": [], "fields": {}, "floor": 0, "requests": [], "receipts": [], "createdAt": time::iso(now)})
}

fn last_n(items: &[Value], count: usize) -> Vec<Value> {
    items[items.len().saturating_sub(count)..].to_vec()
}

/// Reads a saved v1 record strictly, or none when any field is not what this version writes.
pub fn normalize_record(raw: &Value) -> Option<Value> {
    if !raw.is_object() || json::whole(raw.at("v")) != Some(POLICY_VERSION) {
        return None;
    }
    let consent = raw.at("consent");
    let state = consent.text("state")?;
    if !consent.is_object() || !CONSENT_STATES.contains(&state) || (state == "legacy" && consent.flag("legacyOn").is_none()) {
        return None;
    }
    if !int_ok(raw.at("revision")) || !int_ok(raw.at("epoch")) || raw.flag("showUpdates").is_none() {
        return None;
    }
    let opted = raw.at("optedOut").as_array()?;
    if !opted.iter().all(|id| id.as_str().is_some_and(bot_id_ok)) {
        return None;
    }
    let requests = raw.at("requests").as_array()?;
    if !requests.iter().all(|r| r.text("id").is_some() && r.text("hash").is_some() && int_ok(r.at("revision"))) {
        return None;
    }
    let receipts = raw.at("receipts").as_array()?;
    if !receipts.iter().all(|r| r.text("id").is_some()) {
        return None;
    }
    let fields = normalize_fields(raw.has("fields").then(|| raw.at("fields")))?;
    let revision = json::whole(raw.at("revision"))?;
    if raw.has("floor") && (!int_ok(raw.at("floor")) || json::whole(raw.at("floor"))? > revision) {
        return None;
    }
    let floor = if raw.has("floor") {
        json::whole(raw.at("floor"))?
    } else if raw.has("fields") {
        0
    } else {
        revision
    };
    let mut out = Map::new();
    out.insert("v".into(), POLICY_VERSION.into());
    out.insert("revision".into(), raw.at("revision").clone());
    out.insert("epoch".into(), raw.at("epoch").clone());
    out.insert("consent".into(), consent.clone());
    out.insert("showUpdates".into(), raw.at("showUpdates").clone());
    let mut ids: Vec<String> = opted.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect();
    ids.sort();
    ids.dedup();
    out.insert("optedOut".into(), ids.into_iter().map(Value::from).collect());
    out.insert("fields".into(), Value::Object(fields));
    out.insert("floor".into(), floor.into());
    out.insert("requests".into(), Value::Array(last_n(requests, REQUESTS_MAX)));
    out.insert("receipts".into(), Value::Array(last_n(receipts, RECEIPTS_MAX)));
    if let Some(created) = raw.text("createdAt") {
        out.insert("createdAt".into(), created.into());
    }
    Some(Value::Object(out))
}

/// Why an existing record can't be used: "unsupported" for a newer version, else "malformed".
pub fn recovery_reason(raw: &Value) -> &'static str {
    if json::whole(raw.at("v")).is_some_and(|v| v > POLICY_VERSION) { "unsupported" } else { "malformed" }
}

/// What a receipt shows outside the host: no request hashes, no text.
pub fn public_receipt(receipt: &Value) -> Value {
    let mut out = Map::new();
    for key in ["id", "at", "kind", "from", "to", "on"] {
        if receipt.has(key) {
            out.insert(key.into(), receipt.at(key).clone());
        }
    }
    if receipt.truthy("botId") {
        out.insert("botId".into(), receipt.at("botId").clone());
    }
    if receipt.has("revision") {
        out.insert("revision".into(), receipt.at("revision").clone());
    }
    if receipt.truthy("update") {
        out.insert("update".into(), receipt.at("update").clone());
    }
    if receipt.has("count") {
        out.insert("count".into(), receipt.at("count").clone());
    }
    if !receipt.list("changeIds").is_empty() {
        out.insert("changeIds".into(), receipt.at("changeIds").clone());
    }
    if receipt.truthy("source") {
        out.insert("source".into(), receipt.at("source").clone());
    }
    Value::Object(out)
}

/// What a quiet update says of itself.
#[derive(Clone, Debug, Default)]
pub struct Quiet {
    /// What kind of update ("update" when none is given).
    pub kind: Option<String>,
    /// How many (1 when none is given).
    pub count: Option<f64>,
    pub change_ids: Vec<Value>,
}

impl LearningPolicy {
    /// Opens the policy: reads its record (migrating an install that has none), and writes the projection.
    pub fn open(ws: &Workspace, state: &mut State, options: Options) -> Self {
        let enabled = options.enabled.unwrap_or_else(policy_enabled);
        let dir = ws.dir().to_path_buf();
        let policy = Self {
            file: dir.join("learning").join("policy.json"),
            dir,
            enabled,
            now: options.now.clone().unwrap_or_else(|| Arc::new(time::now_ms)),
            write: options.write.clone().unwrap_or_else(|| Arc::new(|file, text| files::write_atomic(file, text.as_bytes()))),
            inner: Mutex::new(Inner::default()),
            stops: OnceLock::new(),
        };
        if enabled {
            policy.load(state, options.loaded_in_use);
        }
        policy
    }

    /// Whether the policy is in force.
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// Where the hill climber looks for the policy's folder.
    pub fn data_dir(&self) -> &Path {
        &self.dir
    }

    /// Tells the policy what to stop when learning turns off.
    pub fn set_stops(&self, stops: Arc<dyn Stops>) {
        let _ = self.stops.set(stops);
    }

    fn read<T>(&self, work: impl FnOnce(Option<&Value>) -> T) -> T {
        work(self.inner.lock().record.as_ref())
    }

    fn load(&self, state: &mut State, loaded_in_use: Option<bool>) {
        let text = match std::fs::read(&self.file) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            // Only a record that was never written is migrated.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match self.migrate(state, loaded_in_use) {
                    Ok(record) => {
                        let mut inner = self.inner.lock();
                        inner.record = Some(record);
                        inner.recovery = None;
                        drop(inner);
                        self.project(state);
                    }
                    Err(error) => {
                        tracing::error!("Learning policy: {error}");
                        self.hold(state, "unreadable");
                    }
                }
                return;
            }
            Err(_) => return self.hold(state, "unreadable"),
        };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else { return self.hold(state, "malformed") };
        let Some(record) = normalize_record(&raw) else { return self.hold(state, recovery_reason(&raw)) };
        {
            let mut inner = self.inner.lock();
            inner.record = Some(record);
            inner.recovery = None;
        }
        // The record wins over whatever the projection says, including a write lost to a crash after the commit.
        self.project(state);
    }

    /// An existing record that can't be used: keep its bytes, hold learning and writes, and say so.
    fn hold(&self, state: &mut State, reason: &str) {
        let message = recovery_message(reason);
        {
            let mut inner = self.inner.lock();
            inner.record = None;
            inner.recovery = Some(json!({"reason": reason, "at": time::iso((self.now)()), "message": message}));
        }
        tracing::error!("Learning policy: {message}");
        // Older paths read the projection (Upkeep, a rollback build): never leave a stale on there.
        // The owner-only marker reads -1, so open Learning screens read the view again and show the recovery.
        let settings = state.settings();
        if settings.is_object() && (settings.at("selfImprovement") != &Value::Bool(false) || json::whole(settings.at("learningRevision")) != Some(-1)) {
            let settings = state.settings_mut();
            settings["selfImprovement"] = false.into();
            settings["learningRevision"] = (-1).into();
        }
    }

    fn commit(&self, next: Value) -> Result<()> {
        files::private_dir(&self.dir.join("learning"))?;
        (self.write)(&self.file, &js::stringify(&next))?;
        self.inner.lock().record = Some(next);
        Ok(())
    }

    /// First run of this record: an existing install keeps its effective switch and opt-outs as "legacy"; a new one is "unset".
    fn migrate(&self, state: &State, loaded_in_use: Option<bool>) -> Result<Value> {
        let now = (self.now)();
        let settings = state.settings();
        // Decided on the state as it was saved, before this start made anything (main chats, defaults).
        let existing = loaded_in_use.unwrap_or_else(|| settings.yes("onboarded") || !state.chats().is_empty());
        let mut next = fresh(now);
        if existing {
            next["consent"] =
                json!({"state": "legacy", "legacyOn": settings.at("selfImprovement") != &Value::Bool(false), "at": time::iso(now), "source": "migration"});
            let mut out: Vec<String> = state
                .bots()
                .iter()
                .filter(|bot| owner_bot(bot.created_by.as_deref()) && bot.extra.get("learning").is_some_and(|learning| learning.no("on")))
                .map(|bot| bot.id.clone())
                .collect();
            out.sort();
            next["optedOut"] = out.into_iter().map(Value::from).collect();
        }
        let receipt = self.receipt(now, json!({"kind": "migrate", "requestId": format!("migration-v{POLICY_VERSION}"), "revision": 0, "to": next.at("consent").at("state"), "on": host_allows(&next)}));
        if let Some(receipts) = next["receipts"].as_array_mut() {
            receipts.push(receipt);
        }
        self.commit(next.clone())?;
        Ok(next)
    }

    /// Writes the projection older clients and a rollback build read: `settings.selfImprovement` is the host
    /// switch; an owner agent's `learning.on` is off when opted out and `learning.report` follows
    /// `showUpdates`; a member's agent is off. Saves only when something moved. Answers whether it did.
    pub fn project(&self, state: &mut State) -> bool {
        let Some(record) = self.inner.lock().record.clone() else { return self.project_held(state) };
        let mut moved = false;
        if state.settings().is_object() {
            let allows = host_allows(&record);
            if state.settings().at("selfImprovement") != &Value::Bool(allows) {
                state.settings_mut()["selfImprovement"] = allows.into();
                moved = true;
            }
            // The one owner-only marker devices watch (`settings.learningRevision`): it moves with every applied
            // change. A member's settings never carry it.
            if state.settings().at("learningRevision") != record.at("revision") {
                state.settings_mut()["learningRevision"] = record.at("revision").clone();
                moved = true;
            }
        }
        moved |= self.project_bots(state, Some(&record));
        moved
    }

    fn project_held(&self, state: &mut State) -> bool {
        self.project_bots(state, None)
    }

    fn project_bots(&self, state: &mut State, record: Option<&Value>) -> bool {
        let changes: Vec<(String, Option<Value>)> =
            state.bots().iter().filter_map(|bot| self.projected(record, bot).map(|learning| (bot.id.clone(), learning))).collect();
        let moved = !changes.is_empty();
        for (id, learning) in changes {
            if let Some(bot) = state.bot_mut(&id) {
                match learning {
                    Some(learning) => {
                        bot.extra.insert("learning".into(), learning);
                    }
                    None => {
                        bot.extra.shift_remove("learning");
                    }
                }
            }
        }
        moved
    }

    /// What one agent's `learning` becomes in the projection: none when it stays as it is, `Some(None)`
    /// when it goes. For a new or imported agent before its first save, so a rollback build never reads
    /// its old defaults (learning on, reports on). Held for recovery, a member's agent is still kept off.
    fn projected(&self, record: Option<&Value>, bot: &Bot) -> Option<Option<Value>> {
        if !self.enabled {
            return None;
        }
        let owner = owner_bot(bot.created_by.as_deref());
        if record.is_none() && owner {
            return None;
        }
        let on = record.is_some_and(|r| owner && !strings(r.at("optedOut")).contains(&bot.id.as_str()));
        let report = record.is_some_and(|r| owner && r.yes("showUpdates"));
        let before = bot.extra.get("learning");
        let mut learning = before.and_then(Value::as_object).cloned().unwrap_or_default();
        if on {
            learning.shift_remove("on");
        } else {
            learning.insert("on".into(), false.into());
        }
        if report {
            learning.shift_remove("report");
        } else {
            learning.insert("report".into(), false.into());
        }
        let learning = Value::Object(learning);
        if Some(&learning) == before || (before.is_none() && learning.as_object().is_some_and(Map::is_empty)) {
            return None;
        }
        Some(if learning.as_object().is_some_and(Map::is_empty) { None } else { Some(learning) })
    }

    /// The projection of one agent that isn't in the state yet.
    pub fn project_new_bot(&self, bot: &mut Bot) -> bool {
        let record = self.inner.lock().record.clone();
        match self.projected(record.as_ref(), bot) {
            None => false,
            Some(Some(learning)) => {
                bot.extra.insert("learning".into(), learning);
                true
            }
            Some(None) => {
                bot.extra.shift_remove("learning");
                true
            }
        }
    }

    fn receipt(&self, now: i64, fields: Value) -> Value {
        let mut out = Map::new();
        out.insert("v".into(), POLICY_VERSION.into());
        out.insert("id".into(), receipt_id(now).into());
        out.insert("at".into(), time::iso(now).into());
        out.insert("actor".into(), "owner".into());
        for (key, value) in fields.as_object().into_iter().flatten() {
            out.insert(key.clone(), value.clone());
        }
        Value::Object(out)
    }

    // ── Checks the learning paths call ──

    /// Whether automatic learning may collect, review or write for this bot right now: none when the
    /// policy is not in force (callers keep their earlier checks), false when held for recovery.
    /// Recheck before each commit.
    pub fn allows(&self, state: &State, bot_id: &str) -> Option<bool> {
        if !self.enabled {
            return None;
        }
        Some(self.read(|record| {
            let Some(record) = record else { return false };
            let owner = state.bot(bot_id).is_some_and(|bot| owner_bot(bot.created_by.as_deref()));
            owner && host_allows(record) && !strings(record.at("optedOut")).contains(&bot_id)
        }))
    }

    /// The epoch moves on whenever learning turns off anywhere; a review started in an older epoch must not write.
    pub fn epoch(&self) -> i64 {
        self.read(|record| record.and_then(|record| json::whole(record.at("epoch"))).unwrap_or(0))
    }

    /// Whether a learning update for this bot is shown (Feed, Ideas). Quiet by default. None when not in force.
    pub fn shows_updates(&self, state: &State, bot_id: &str) -> Option<bool> {
        if !self.enabled {
            return None;
        }
        Some(
            self.read(|record| {
                record.is_some_and(|record| state.bot(bot_id).is_some_and(|bot| owner_bot(bot.created_by.as_deref())) && record.yes("showUpdates"))
            }),
        )
    }

    /// The revision of the record, when there is one.
    pub fn revision(&self) -> Option<i64> {
        self.read(|record| record.and_then(|record| json::whole(record.at("revision"))))
    }

    /// Whether the host's learning switch is on: the record allows it. False when held or not in force.
    pub fn host_on(&self) -> bool {
        self.read(|record| record.is_some_and(host_allows))
    }

    /// Records a learning update kept quiet, content-free: what kind and how many, never the text.
    pub fn quiet_update(&self, bot_id: &str, quiet: &Quiet) -> Result<Option<Value>> {
        if !self.enabled || !bot_id_ok(bot_id) {
            return Ok(None);
        }
        let Some(record) = self.inner.lock().record.clone() else { return Ok(None) };
        let now = (self.now)();
        let count = quiet.count.unwrap_or(1.0);
        let count = if count.is_nan() { 0.0 } else { count.floor().max(0.0) };
        let ids: Vec<Value> = quiet.change_ids.iter().filter(|id| id.is_string()).take(20).cloned().collect();
        let receipt = self.receipt(
            now,
            json!({"kind": "quiet-update", "botId": bot_id, "update": js::head(quiet.kind.as_deref().unwrap_or("update"), 40), "count": json::number(count), "changeIds": ids}),
        );
        let mut next = record;
        let mut receipts = next.list("receipts").to_vec();
        receipts.push(receipt.clone());
        next["receipts"] = Value::Array(last_n(&receipts, RECEIPTS_MAX));
        self.commit(next)?;
        Ok(Some(receipt))
    }

    /// An unversioned edit from an older client (the reference's legacyEdit): `setPreferences` with
    /// `selfImprovement`, `setBotLearning` with `on` or `report`. Never consent, an opt-out reset or a
    /// visibility change. A value that matches the record is dropped quietly (a full-form save); a
    /// different value is dropped from a form that changes other things, and refused when it is the whole
    /// edit, so the older app says to update.
    pub fn legacy_patch(&self, state: &State, method: &str, patch: &Value, bot_id: Option<&str>) -> Result<Value> {
        if !self.enabled || !patch.is_object() {
            return Ok(patch.clone());
        }
        let record = self.inner.lock().record.clone().unwrap_or_else(|| json!({"consent": {"state": "unset"}, "optedOut": [], "showUpdates": false}));
        let bot = bot_id.and_then(|id| state.bot(id));
        let owner = bot.is_some_and(|bot| owner_bot(bot.created_by.as_deref()));
        let current: Vec<(&str, bool)> = match method {
            "setPreferences" => vec![("selfImprovement", host_allows(&record))],
            "setBotLearning" => {
                vec![("on", owner && !bot_id.is_some_and(|id| strings(record.at("optedOut")).contains(&id))), ("report", owner && record.yes("showUpdates"))]
            }
            _ => Vec::new(),
        };
        let fields: Vec<(&str, bool)> = current.into_iter().filter(|(key, _)| patch.has(key)).collect();
        if fields.is_empty() {
            return Ok(patch.clone());
        }
        let mut rest = patch.as_object().cloned().unwrap_or_default();
        for (key, _) in &fields {
            rest.shift_remove(*key);
        }
        if fields.iter().any(|(key, value)| patch.at(key) != &Value::Bool(*value)) && rest.is_empty() {
            return Err(Error::new(UPGRADE_REQUIRED));
        }
        Ok(Value::Object(rest))
    }

    // ── What the apps read ──

    /// What the apps read: the record as they may see it, or why there is none.
    pub fn view(&self, state: &State) -> Value {
        if !self.enabled {
            return json!({"v": POLICY_VERSION, "available": false});
        }
        let inner = self.inner.lock();
        let Some(record) = &inner.record else {
            return json!({"v": POLICY_VERSION, "available": false, "recovery": inner.recovery.clone().unwrap_or(Value::Null)});
        };
        let consent = record.at("consent");
        let mut shown = Map::new();
        shown.insert("state".into(), consent.at("state").clone());
        if consent.truthy("at") {
            shown.insert("at".into(), consent.at("at").clone());
        }
        if consent.truthy("source") {
            shown.insert("source".into(), consent.at("source").clone());
        }
        let on = host_allows(record);
        let opted = strings(record.at("optedOut"));
        let agents: Vec<Value> = state
            .bots()
            .iter()
            .filter(|bot| owner_bot(bot.created_by.as_deref()))
            .map(|bot| json!({"id": bot.id, "on": !opted.contains(&bot.id.as_str()), "learning": on && !opted.contains(&bot.id.as_str())}))
            .collect();
        let receipts = record.list("receipts");
        json!({
            "v": POLICY_VERSION,
            "available": true,
            "revision": record.at("revision"),
            "consent": shown,
            // The setup question is shown only while nobody has answered it on any device.
            "needsAnswer": consent.text("state") == Some("unset"),
            "on": on,
            "showUpdates": record.at("showUpdates"),
            "agents": agents,
            "receipts": receipts[receipts.len().saturating_sub(50)..].iter().rev().map(public_receipt).collect::<Vec<_>>(),
        })
    }

    // ── The one write ──

    /// `{ requestId, expectedRevision, setup?: "yes"|"no"|"skip", botId?, learn?, showUpdates?, agent?: { botId, on } }`.
    /// Answers `{ applied, view, reason? }`: applied false with reason "retry" (same request id), "answered"
    /// (setup already answered on some device) or "conflict" (a field it touches moved since `expectedRevision`).
    /// Runs with the state held; listeners are called with it held and must not ask for it.
    pub fn set(&self, ws: &Workspace, state: &mut State, change: &Value) -> Result<Value> {
        if !self.enabled {
            return Err(Error::new("Learning settings aren't available on this computer yet."));
        }
        let Some(record) = self.inner.lock().record.clone() else {
            let message = self.inner.lock().recovery.as_ref().and_then(|recovery| recovery.text("message").map(str::to_owned)).unwrap_or_default();
            return Err(Error::new(message));
        };
        let decision = rules::decide(&record, change, &|id| state.bot(id).map(|bot| owner_bot(bot.created_by.as_deref())))?;
        let answer = |applied: bool, reason: Option<&str>, revision: Value, view: Value| {
            let mut out = Map::new();
            out.insert("applied".into(), applied.into());
            if let Some(reason) = reason {
                out.insert("reason".into(), reason.into());
            }
            out.insert("revision".into(), revision);
            out.insert("view".into(), view);
            Value::Object(out)
        };
        let (next, changes) = match decision {
            Decision::Retry { revision } => return Ok(answer(false, Some("retry"), revision.into(), self.view(state))),
            Decision::Answered => return Ok(answer(false, Some("answered"), record.at("revision").clone(), self.view(state))),
            Decision::Conflict { .. } => return Ok(answer(false, Some("conflict"), record.at("revision").clone(), self.view(state))),
            // Nothing changed (already so): nothing is written and the revision stays, so a retry answers the same.
            Decision::Noop => return Ok(answer(true, None, record.at("revision").clone(), self.view(state))),
            Decision::Apply { next, changes } => (next, changes),
        };

        let now = (self.now)();
        let at = time::iso(now);
        let was_on = host_allows(&record);
        let mut out = record.clone();
        out["updatedAt"] = at.clone().into();
        if let (Some(target), Some(source)) = (out.as_object_mut(), next.as_object()) {
            for (key, value) in source {
                target.insert(key.clone(), value.clone());
            }
        }
        out["receipts"] = record.at("receipts").clone();
        out["updatedAt"] = at.clone().into();
        if out.at("consent").text("state") != record.at("consent").text("state") {
            out["consent"]["at"] = at.clone().into();
        }
        let is_on = host_allows(&out);
        let agent_off = changes.iter().find(|c| c.text("kind") == Some("agent") && c.no("to")).and_then(|c| c.text("botId")).map(str::to_owned);
        if (was_on && !is_on) || agent_off.is_some() {
            out["epoch"] = (json::whole(out.at("epoch")).unwrap_or(0) + 1).into();
        }
        let request_id = change.at("requestId").clone();
        let mut receipts = out.list("receipts").to_vec();
        for item in changes.iter().filter(|c| !c.yes("silent")) {
            let mut fields = item.as_object().cloned().unwrap_or_default();
            fields.insert("requestId".into(), request_id.clone());
            fields.insert("revision".into(), out.at("revision").clone());
            fields.insert("on".into(), is_on.into());
            receipts.push(self.receipt(now, Value::Object(fields)));
        }
        out["receipts"] = Value::Array(last_n(&receipts, RECEIPTS_MAX));
        let requests: Vec<Value> = out
            .list("requests")
            .iter()
            .map(|r| {
                let mut r = r.clone();
                if r.at("id") == &request_id && !r.truthy("at") {
                    r["at"] = at.clone().into();
                }
                r
            })
            .collect();
        out["requests"] = Value::Array(requests);
        let revision = out.at("revision").clone();
        // The commit point: the record with its receipts and the request id, in one atomic write.
        self.commit(out)?;
        // Every effective change reaches the local window and paired devices once, through the snapshot's marker:
        // the projection's save tells them, or a mark does when nothing was saved.
        if !self.project(state) {
            ws.mark("learning");
        }
        if let Some(stops) = self.stops.get() {
            if was_on && !is_on {
                let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
                for id in ids {
                    stops.stop_bot(state, &id, now);
                }
            } else if let Some(id) = &agent_off {
                stops.stop_bot(state, id, now);
            }
        }
        let view = self.view(state);
        let listeners: Vec<Listener> = self.inner.lock().listeners.iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            listener(&view);
        }
        Ok(answer(true, None, revision, view))
    }

    /// Learning turned off: drop queued reviews, and never catch up the turns before it later.
    pub fn stop_all(&self, state: &mut State, now: i64) {
        let Some(stops) = self.stops.get() else { return };
        let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
        for id in ids {
            stops.stop_bot(state, &id, now);
        }
    }

    /// Calls `listener` with the view after every applied write. Returns what to give `off_change`.
    pub fn on_change(&self, listener: impl Fn(&Value) + Send + Sync + 'static) -> u64 {
        let mut inner = self.inner.lock();
        inner.listener_seq += 1;
        let id = inner.listener_seq;
        inner.listeners.push((id, Arc::new(listener)));
        id
    }

    /// Stops calling a listener.
    pub fn off_change(&self, id: u64) {
        self.inner.lock().listeners.retain(|(listener, _)| *listener != id);
    }
}

fn strings(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}
