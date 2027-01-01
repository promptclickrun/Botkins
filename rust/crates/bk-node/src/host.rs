//! The node host: this computer as a node for the owner's other computers. Follows node-host.mjs.
//!
//! Policy and grants live here, on the node, keyed by the computer that asks, its bot, the operation
//! and the resource. They are independent of the permission to send messages between the owner's
//! computers. What another computer asks arrives as a job; a job that needs the person is shown as an
//! approval, here or on the computer that asked.
//!
//! Everything the host keeps is in [`Data`], behind one lock that is never held across a wait, and
//! never while the state is asked for (the state may ask for it, to show the node).

use std::{
    collections::HashMap,
    sync::{Arc, Weak, atomic::AtomicBool},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms, refuse, uuid};
use bk_computer::node_display::NodeView;
use bk_core::Workspace;
use bk_state::{Docs, State};
use bk_teamwork::peers::Peers;
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{
    approvals::{COMPUTER_OPERATIONS, LIST_FILES_OPERATION, SCREEN_OPERATIONS, safe_text, summarize_args},
    exec::{Binding, DEFAULT_EXEC_MODE, EXEC_MODES, Killer},
    ports::{Adapters, Bound, Watching},
};

pub const CAPABILITIES_VERSION: i64 = 1;
pub const LIST_FILES_VERSION: i64 = 1;
pub const MAX_AUDIT_ENTRIES: usize = 250;
pub const WEEK: i64 = 7 * 24 * 60 * 60 * 1000;
/// How long the output of a job is kept after its end for the computer that asked, which reads it at once or when it is
/// back from a restart. All of what is kept is written again whenever a job moves on, so it can't be a week of outputs.
pub const OUTPUT_KEPT: i64 = 60 * 60 * 1000;
/// The same once it was given to that computer: long enough to ask again after an answer that got lost.
pub const OUTPUT_READ: i64 = 5 * 60 * 1000;
/// What is left of an older job: the guard against doing it twice.
const GUARD: [&str; 10] = ["id", "host", "kind", "operation", "controlAction", "fingerprint", "createdAt", "finishedAt", "status", "_audited"];
/// The state's key for what the node keeps.
pub const KEY: &str = "nodeHost";

/// Whether a job row waits or works.
pub fn active(row: &Value) -> bool {
    matches!(row.text("status"), Some("pending" | "working"))
}

/// The SHA-256 of the JSON a list of values is written as, in hex.
pub fn digest(values: &Value) -> String {
    crate::exec::sha256_json(values)
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// A rule of the allowlist, tidied: nothing when it has no pattern.
pub fn clean_allowlist_rule(rule: &Value) -> Option<Value> {
    if !rule.is_object() {
        return None;
    }
    let pattern = safe_text(rule.at("pattern"), 240);
    if pattern.is_empty() {
        return None;
    }
    let bot = safe_text(rule.at("botId"), 160);
    let id = rule.filled("id").map_or_else(uuid, str::to_owned);
    Some(
        json!({"id": id, "botId": if bot.is_empty() { "*".to_owned() } else { bot }, "pattern": pattern, "createdAt": finite(rule.at("createdAt")).map_or_else(now_ms, |at| at as i64)}),
    )
}

/// A line of the audit log, tidied: nothing when it has no id.
pub fn clean_audit_entry(entry: &Value) -> Option<Value> {
    if !entry.is_object() || !entry.at("id").is_string() {
        return None;
    }
    let mut out = Map::new();
    out.insert("id".into(), entry.at("id").clone());
    out.insert("time".into(), finite(entry.at("time")).map_or_else(|| json!(now_ms()), |_| entry.at("time").clone()));
    for (key, max) in [
        ("operation", 80),
        ("sourceHostName", 160),
        ("sourceBotId", 160),
        ("sourceBotName", 160),
        ("resourceId", 160),
        ("resourceName", 160),
        ("argsSummary", 240),
        ("status", 32),
    ] {
        out.insert(key.into(), json!(safe_text(entry.at(key), max)));
    }
    if !entry.at("exitCode").is_null() {
        out.insert("exitCode".into(), entry.at("exitCode").clone());
    }
    if truthy(entry.at("error")) {
        out.insert("error".into(), json!(safe_text(entry.at("error"), 240)));
    }
    if finite(entry.at("durationMs")).is_some() {
        out.insert("durationMs".into(), entry.at("durationMs").clone());
    }
    Some(Value::Object(out))
}

fn clean_grant(grant: &Value) -> Option<Value> {
    let scope = grant.text("scope")?;
    if !(grant.at("until").is_null() && grant.has("until") || finite(grant.at("until")).is_some()) {
        return None;
    }
    let or = |key: &str, max: usize, fallback: &str| {
        let text = safe_text(grant.at(key), max);
        if text.is_empty() { fallback.to_owned() } else { text }
    };
    Some(json!({
        "id": grant.filled("id").map_or_else(uuid, str::to_owned),
        "scope": scope,
        "sourceHostName": or("sourceHostName", 160, "Other computer"),
        "sourceBotId": safe_text(grant.at("sourceBotId"), 160),
        "sourceBotName": or("sourceBotName", 160, "Bot"),
        "operation": or("operation", 80, LIST_FILES_OPERATION),
        "resourceId": safe_text(grant.at("resourceId"), 160),
        "resourceName": or("resourceName", 160, "Project"),
        "until": grant.at("until").clone(),
        "createdAt": finite(grant.at("createdAt")).map_or_else(|| json!(now_ms()), |_| grant.at("createdAt").clone()),
    }))
}

fn clean_last_completed(item: &Value) -> Value {
    if !item.is_object() || !item.at("id").is_string() {
        return Value::Null;
    }
    json!({
        "id": item.at("id"),
        "operation": safe_text(item.at("operation"), 80),
        "resourceId": safe_text(item.at("resourceId"), 160),
        "resourceName": safe_text(item.at("resourceName"), 160),
        "sourceBotId": safe_text(item.at("sourceBotId"), 160),
        "sourceBotName": safe_text(item.at("sourceBotName"), 160),
        "sourceHostName": safe_text(item.at("sourceHostName"), 160),
        "status": safe_text(item.at("status"), 32),
        "finishedAt": finite(item.at("finishedAt")).map_or_else(|| json!(0), |_| item.at("finishedAt").clone()),
    })
}

/// Everything the node host keeps.
#[derive(Default)]
pub struct Data {
    pub enabled: bool,
    pub name: String,
    pub paused: bool,
    pub whole_computer: bool,
    pub mode: String,
    pub allowlist: Vec<Value>,
    pub shared: Vec<String>,
    pub last_completed: Value,
    pub audit: Vec<Value>,
    pub grants: Vec<Value>,
    pub records: Vec<Value>,
    /// What conversion keeps here (node-convert.mjs).
    pub jobs: Vec<Value>,
    pub imports: Map,
}

impl Data {
    /// What was kept, read as the original reads it. A job that was working when the host closed is
    /// failed, so it never runs twice, and an approval handed to the asking computer belonged to a wait
    /// that is gone.
    pub fn open(saved: &Value) -> Self {
        let mode = saved.at("execPolicy").text("mode").filter(|mode| EXEC_MODES.contains(mode)).unwrap_or(DEFAULT_EXEC_MODE);
        let mut shared: Vec<String> = Vec::new();
        for id in saved.at("sharedProjects").as_array().into_iter().flatten() {
            if let Some(id) = id.as_str().filter(|id| !js::trim(id).is_empty())
                && !shared.iter().any(|held| held == id)
            {
                shared.push(id.to_owned());
            }
        }
        let audit: Vec<Value> = saved.list("auditLog").iter().filter_map(clean_audit_entry).collect();
        let skip = audit.len().saturating_sub(MAX_AUDIT_ENTRIES);
        let jobs: Vec<Value> = saved.list("conversionJobs").iter().filter(|job| job.at("id").is_string()).cloned().collect();
        let skip_jobs = jobs.len().saturating_sub(20);
        let mut data = Self {
            enabled: saved.yes("enabled"),
            name: safe_text(saved.at("name"), 80),
            paused: saved.yes("paused"),
            whole_computer: saved.yes("wholeComputer"),
            mode: mode.to_owned(),
            allowlist: saved.at("execPolicy").list("allowlist").iter().filter_map(clean_allowlist_rule).collect(),
            shared,
            last_completed: clean_last_completed(saved.at("lastCompleted")),
            audit: audit.into_iter().skip(skip).collect(),
            grants: saved.list("grants").iter().filter_map(clean_grant).collect(),
            records: saved.list("records").iter().filter(|row| row.at("id").is_string()).cloned().collect(),
            jobs: jobs.into_iter().skip(skip_jobs).collect(),
            imports: saved.object("imports").cloned().unwrap_or_default(),
        };
        let Data { records, audit, .. } = &mut data;
        for row in records.iter_mut() {
            let operation = row.text("operation").unwrap_or_default().to_owned();
            if row.text("status") == Some("working") || (row.text("status") == Some("pending") && COMPUTER_OPERATIONS.contains(&operation.as_str())) {
                row.put("status", "failed");
                row.put("error", "The node host closed during this request.");
                // A job that had started leaves its line in the audit log, even when the host stopped before it could write one.
                if row.text("operation").is_some_and(|operation| !operation.is_empty()) {
                    record_audit(audit, row, Closing::default());
                }
            }
            row.drop_field("ask");
            if !active(row) && row.has("fingerprint") && !row.has("finishedAt") {
                let created = row.at("createdAt").clone();
                row.put("finishedAt", created);
            }
        }
        for job in &mut data.jobs {
            if job.text("status") == Some("running") {
                job.put("status", "paused");
                if !truthy(job.at("error")) {
                    job.put("error", "Conversion stopped because Botkins closed. Resume to continue cleanly.");
                }
            }
        }
        data
    }

    /// Adds a job, and lets go of what is no longer needed of the others.
    pub fn add_record(&mut self, row: Value, now: i64) {
        let since = |row: &Value, key: &str| row.number(key).map(|at| now as f64 - at);
        // A channel's watch asks every few seconds and only reads: its rows are not kept for the week.
        let kept = |row: &Value| if row.text("operation") == Some("channel.imessage.watch") { OUTPUT_READ } else { WEEK };
        self.records.retain(|row| active(row) || since(row, "createdAt").is_some_and(|age| age <= kept(row) as f64));
        for row in &mut self.records {
            // One that ended before its end was noted counts from its beginning.
            let ended = since(row, "finishedAt").or_else(|| since(row, "createdAt")).unwrap_or(f64::MAX);
            let needed = ended < OUTPUT_KEPT as f64 && since(row, "readAt").is_none_or(|read| read < OUTPUT_READ as f64);
            if active(row) || needed || !(row.has("result") || row.has("params")) {
                continue;
            }
            let mut kept: Map = GUARD.iter().filter(|key| row.has(key)).map(|key| ((*key).to_owned(), row.at(key).clone())).collect();
            kept.set("error", Some(row.at("error").clone()).filter(truthy));
            if row.text("status") == Some("completed") {
                kept.put("result", json!({"note": "This was done before. Its output is no longer kept."}));
            }
            *row = Value::Object(kept);
        }
        self.records.push(row);
    }

    /// What is written to the state, or nothing when the node was never set up.
    pub fn persisted(&mut self) -> Option<Value> {
        // Each change of a job is written down at once, so this is when it ended.
        for row in self.records.iter_mut().filter(|row| !active(row) && row.has("fingerprint") && !row.has("finishedAt")) {
            row.put("finishedAt", now_ms());
        }
        if self.imports.len() > 100 {
            let mut keys: Vec<String> = self.imports.keys().cloned().collect();
            keys.sort_by(|a, b| {
                let at = |key: &String| self.imports.get(key).and_then(|held| held.number("at")).unwrap_or(0.0);
                at(a).partial_cmp(&at(b)).unwrap_or(std::cmp::Ordering::Equal)
            });
            for key in keys.iter().take(keys.len() - 100) {
                self.imports.shift_remove(key);
            }
        }
        let skip = self.jobs.len().saturating_sub(20);
        let jobs: Vec<Value> = self.jobs.iter().skip(skip).cloned().collect();
        let custom = self.mode != DEFAULT_EXEC_MODE || !self.allowlist.is_empty();
        if !self.enabled
            && self.name.is_empty()
            && !self.paused
            && !self.whole_computer
            && !custom
            && self.shared.is_empty()
            && self.last_completed.is_null()
            && self.audit.is_empty()
            && self.grants.is_empty()
            && self.records.is_empty()
            && jobs.is_empty()
            && self.imports.is_empty()
        {
            return None;
        }
        let audit_skip = self.audit.len().saturating_sub(MAX_AUDIT_ENTRIES);
        // What the other computer typed, a picture or what the screen held is never kept, only the guard against doing it twice.
        let records: Vec<Value> = self
            .records
            .iter()
            .map(|row| {
                let operation = row.text("operation").unwrap_or_default();
                if !COMPUTER_OPERATIONS.contains(&operation) && !SCREEN_OPERATIONS.contains(&operation) {
                    return row.clone();
                }
                let mut kept = Map::new();
                for key in ["id", "host", "operation", "fingerprint", "createdAt"] {
                    if row.has(key) {
                        kept.insert(key.into(), row.at(key).clone());
                    }
                }
                if matches!(row.text("status"), Some("denied" | "cancelled")) {
                    kept.insert("status".into(), row.at("status").clone());
                } else {
                    kept.insert("status".into(), json!("failed"));
                    kept.insert("error".into(), json!("The native job is no longer available. Observe again before retrying."));
                }
                Value::Object(kept)
            })
            .collect();
        let mut out = json!({
            "enabled": self.enabled,
            "name": self.name,
            "paused": self.paused,
            "wholeComputer": self.whole_computer,
            "execPolicy": {"mode": self.mode, "allowlist": self.allowlist},
            "sharedProjects": self.shared,
            "lastCompleted": self.last_completed,
            "auditLog": self.audit.iter().skip(audit_skip).cloned().collect::<Vec<_>>(),
            "grants": self.grants,
            "records": records,
        });
        if !jobs.is_empty() {
            out["conversionJobs"] = Value::Array(jobs);
        }
        if !self.imports.is_empty() {
            out["imports"] = Value::Object(self.imports.clone());
        }
        Some(out)
    }

    /// The row of a job from a computer, by its id.
    pub fn row_mut(&mut self, host: &str, id: &str) -> Option<&mut Value> {
        self.records.iter_mut().find(|row| row.text("id") == Some(id) && row.text("host") == Some(host))
    }

    pub fn row(&self, host: &str, id: &str) -> Option<&Value> {
        self.records.iter().find(|row| row.text("id") == Some(id) && row.text("host") == Some(host))
    }

    /// Grants that are still good.
    pub fn active_grants(&self, now: i64) -> Vec<&Value> {
        self.grants.iter().filter(|grant| grant.at("until").is_null() || grant.number("until").is_some_and(|until| until > now as f64)).collect()
    }

    pub fn has_grant(&self, scope: &str, now: i64) -> bool {
        self.active_grants(now).iter().any(|grant| grant.text("scope") == Some(scope))
    }
}

/// What may be changed in an audit line when it is made.
#[derive(Default)]
pub struct Closing {
    pub status: Option<String>,
    pub exit_code: Option<Value>,
    pub error: Option<String>,
    pub duration_ms: Option<i64>,
}

/// Adds a line to the audit log for a job, once. A secret never gets in: the line has the command and
/// its arguments as asked, never the environment.
pub fn record_audit(audit: &mut Vec<Value>, row: &mut Value, closing: Closing) {
    if row.text("operation").is_none_or(str::is_empty) || row.yes("_audited") {
        return;
    }
    row.put("_audited", true);
    let operation = row.filled("grantOperation").or(row.text("operation")).unwrap_or_default().to_owned();
    let params = if truthy(row.at("params")) { row.at("params").clone() } else { json!({"path": row.at("path")}) };
    let binding = Binding::from_json(row.at("execBinding"));
    let summary = if COMPUTER_OPERATIONS.contains(&operation.as_str()) || COMPUTER_OPERATIONS.contains(&row.text("operation").unwrap_or_default()) {
        if truthy(params.at("action")) { js::string(params.at("action")) } else { row.text("operation").unwrap_or_default().to_owned() }
    } else {
        summarize_args(row.text("operation").unwrap_or_default(), &params, binding.as_ref())
    };
    let or = |key: &str, fallback: &str| if truthy(row.at(key)) { js::string(row.at(key)) } else { fallback.to_owned() };
    let resource_id = or("resourceId", "");
    let mut entry = json!({
        "id": if truthy(row.at("id")) { row.at("id").clone() } else { json!(uuid()) },
        "time": now_ms(),
        "operation": operation,
        "sourceHostName": or("sourceHostName", "Other computer"),
        "sourceBotId": or("sourceBotId", ""),
        "sourceBotName": or("sourceBotName", "Bot"),
        "resourceId": resource_id,
        "resourceName": or("resourceName", &resource_id),
        "argsSummary": summary,
        "status": closing.status.clone().unwrap_or_else(|| row.text("status").unwrap_or_default().to_owned()),
    });
    if let Some(code) = closing.exit_code {
        entry["exitCode"] = code;
    }
    let error = closing.error.or_else(|| row.filled("error").map(str::to_owned));
    if let Some(error) = error {
        entry["error"] = json!(error);
    }
    if let Some(duration) = closing.duration_ms {
        entry["durationMs"] = json!(duration);
    }
    if let Some(clean) = clean_audit_entry(&entry) {
        audit.push(clean);
        if audit.len() > MAX_AUDIT_ENTRIES {
            let drop = audit.len() - MAX_AUDIT_ENTRIES;
            audit.drain(..drop);
        }
    }
}

/// What a job that runs here is doing, and how to stop it. Held in memory only.
#[derive(Default)]
pub struct Task {
    pub stopped: AtomicBool,
    pub controller: CancellationToken,
    pub grants_cleared: AtomicBool,
    pub wake: Mutex<Option<oneshot::Sender<()>>>,
    pub source_ready: Mutex<Option<oneshot::Sender<()>>>,
    pub answer: Mutex<Option<oneshot::Sender<String>>>,
    pub kill: Mutex<Option<Killer>>,
    /// The output the asking computer was last given, so it is held back until something changes.
    pub sent_output: Mutex<Option<Value>>,
    /// What the native computer tied the action to when it was checked.
    pub bound: Mutex<Option<Bound>>,
}

impl Task {
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Lets a poll that waits for a change answer now.
    pub fn wake(&self) {
        if let Some(wake) = self.wake.lock().take() {
            let _ = wake.send(());
        }
    }

    /// Lets the job go on: the asking computer asked again, so it is still there.
    pub fn source_is_ready(&self) {
        if let Some(ready) = self.source_ready.lock().take() {
            let _ = ready.send(());
        }
    }
}

/// An iMessage watcher the node runs for one connection: what it saw, in order, and whether macOS waits
/// for the person.
pub struct Watcher {
    pub inner: Mutex<WatchState>,
    pub handle: Mutex<Option<Arc<dyn Watching>>>,
}

#[derive(Default)]
pub struct WatchState {
    pub seq: u64,
    /// The last number the channel has said that it has.
    pub read: u64,
    pub buffer: Vec<(u64, Value)>,
    pub waiting_for_permission: bool,
    pub detail: String,
}

/// A plan that is being made, so a second request for the same job joins it.
pub struct Planning {
    pub controller: CancellationToken,
    pub fingerprint: String,
    pub future: futures_util::future::Shared<bk_core::BoxFuture<std::result::Result<Arc<crate::jobs::Planned>, Error>>>,
}

/// The node host.
pub struct NodeHost {
    pub(crate) shared: Mutex<HashMap<String, Arc<NodeHost>>>,
    pub(crate) consent: Option<crate::sharing::Consent>,
    // The registry, feature list and peer responders all retain the node host.
    pub(crate) ws: Weak<Workspace>,
    pub(crate) peers: Arc<dyn Peers>,
    pub(crate) adapters: Adapters,
    pub(crate) data: Mutex<Data>,
    pub(crate) live: Mutex<HashMap<String, Arc<Task>>>,
    pub(crate) plans: Mutex<HashMap<String, Arc<Planning>>>,
    pub(crate) watchers: Mutex<HashMap<String, Arc<Watcher>>>,
    pub(crate) view: Mutex<Option<Arc<NodeView>>>,
    /// The id of the job that owns the live display.
    pub(crate) view_row: Mutex<Option<crate::jobs::LiveRow>>,
    /// What the native computer tied a request to, kept until its job starts.
    pub(crate) bounds: Mutex<HashMap<String, Bound>>,
}

impl NodeHost {
    /// Opens what the state holds. Nothing is started.
    pub fn open(ws: &Arc<Workspace>, peers: Arc<dyn Peers>, adapters: Adapters) -> Arc<Self> {
        let data = Data::open(ws.read().key(KEY));
        Self::from_data(ws, peers, adapters, data, None)
    }

    pub(crate) fn from_data(ws: &Arc<Workspace>, peers: Arc<dyn Peers>, adapters: Adapters, data: Data, consent: Option<crate::sharing::Consent>) -> Arc<Self> {
        Arc::new(Self {
            shared: Mutex::default(),
            consent,
            ws: Arc::downgrade(ws),
            peers,
            adapters,
            data: Mutex::new(data),
            live: Mutex::new(HashMap::new()),
            plans: Mutex::new(HashMap::new()),
            watchers: Mutex::new(HashMap::new()),
            view: Mutex::new(None),
            view_row: Mutex::new(None),
            bounds: Mutex::new(HashMap::new()),
        })
    }

    pub fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("The destination is closing."))
    }

    pub(crate) fn closing(&self) -> bool {
        self.ws.upgrade().is_none_or(|ws| ws.is_closing())
    }

    pub fn adapters(&self) -> &Adapters {
        &self.adapters
    }

    /// Writes what the node keeps to the state, and so to disk and to the apps.
    pub fn save(&self) {
        if self.consent.is_some() {
            return;
        }
        let Some(ws) = self.ws.upgrade() else { return };
        self.save_into(&mut ws.write());
        ws.mark("nodeHost");
    }

    /// The same, for who has the state in hand: what it keeps is then saved together with what else is changed there, or not
    /// at all. Call `mark("nodeHost")` on the workspace when the state is free again.
    pub fn save_into(&self, state: &mut State) {
        let persisted = self.data.lock().persisted();
        match persisted {
            Some(value) => *state.key_mut(KEY) = value,
            None => {
                state.remove_key(KEY);
            }
        }
    }

    /// Works on what the node keeps.
    pub fn with<T>(&self, work: impl FnOnce(&mut Data) -> T) -> T {
        work(&mut self.data.lock())
    }

    /// Whether node hosting is on.
    pub fn enabled(&self) -> bool {
        self.data.lock().enabled
    }

    pub fn paused(&self) -> bool {
        self.data.lock().paused
    }

    pub fn name(&self) -> String {
        self.data.lock().name.clone()
    }

    /// The projects that have a folder.
    fn project_records(state: &State) -> Vec<Value> {
        state.docs(Docs::Projects).iter().filter(|project| project.text("folder").is_some_and(|folder| !js::trim(folder).is_empty())).cloned().collect()
    }

    /// The shared projects that still have a folder, in the order they were shared.
    pub fn shared_project_records(&self, state: &State) -> Vec<Value> {
        let shared = self.data.lock().shared.clone();
        shared.iter().filter_map(|id| Self::project_records(state).into_iter().rev().find(|project| project.text("id") == Some(id))).collect()
    }

    /// The shared folders as file operations know them.
    pub fn shared_folders(&self, state: &State) -> Vec<crate::files::SharedFolder> {
        self.shared_project_records(state)
            .iter()
            .map(|project| crate::files::SharedFolder {
                id: project.text("id").unwrap_or_default().to_owned(),
                name: js::string(project.at("name")),
                path: project.text("folder").unwrap_or_default().to_owned(),
            })
            .collect()
    }

    /// What the apps show of the node.
    pub fn view(&self, state: &State) -> Value {
        let shared = self.shared_project_records(state);
        let shared_ids: Vec<&str> = shared.iter().filter_map(|project| project.text("id")).collect();
        let available: Vec<Value> = Self::project_records(state)
            .iter()
            .map(|project| json!({"id": project.at("id"), "name": project.at("name"), "folder": project.at("folder"), "shared": project.text("id").is_some_and(|id| shared_ids.contains(&id))}))
            .collect();
        let conversions = self.adapters.conversions.as_ref();
        let snapshots = conversions.map(|conversions| conversions.snapshots()).unwrap_or_default();
        let snapshot = snapshots.iter().find(|item| item.text("status") == Some("active"));
        let pending: Vec<Value> = self
            .ws
            .upgrade()
            .map(|ws| ws.asks.views())
            .unwrap_or_default()
            .iter()
            .filter(|entry| entry.yes("nodeJob"))
            .map(|entry| {
                json!({
                    "id": entry.at("id"), "chatId": entry.at("chatId"), "title": entry.at("title"), "operation": entry.at("operation"),
                    "resourceId": entry.at("resourceId"), "resourceName": entry.at("resourceName"), "sourceBotName": entry.at("sourceBotName"),
                    "sourceHostName": entry.at("sourceHostName"), "time": entry.at("time"),
                })
            })
            .collect();
        let data = self.data.lock();
        let last_job = data.jobs.last().map(|job| conversions.map_or_else(|| job.clone(), |conversions| conversions.summarize_job(job)));
        let rules: Vec<Value> = data.allowlist.clone();
        json!({
            "enabled": data.enabled,
            "role": if data.enabled { "node" } else { "standard" },
            "name": data.name,
            "paused": data.paused,
            "online": data.enabled && !data.paused,
            "capabilitiesVersion": CAPABILITIES_VERSION,
            "remoteControlSupported": true,
            "hasLocalData": !state.bots().is_empty() || !state.chats().is_empty(),
            "wholeComputer": data.whole_computer,
            "execPolicy": {"mode": data.mode, "allowlist": rules},
            "sharedProjects": shared.iter().map(|project| json!({"id": project.at("id"), "name": project.at("name"), "folder": project.at("folder")})).collect::<Vec<_>>(),
            "availableProjects": available,
            "grants": data.active_grants(now_ms()).iter().map(|grant| summarize_grant(grant)).collect::<Vec<_>>(),
            "pendingApprovals": pending,
            "auditLog": data.audit.iter().rev().take(50).cloned().collect::<Vec<_>>(),
            "lastCompleted": data.last_completed,
            "conversion": {
                "activeJob": last_job.unwrap_or(Value::Null),
                "snapshot": snapshot.map_or(Value::Null, |item| json!({
                    "id": item.at("id"), "path": item.at("path"), "createdAt": item.at("createdAt"),
                    "botCount": item.at("botCount"), "chatCount": item.at("chatCount"), "nodeName": item.at("nodeName"),
                })),
            },
        })
    }

    /// The same, asked for by whoever has no state in hand.
    pub fn view_now(&self) -> Value {
        self.ws.upgrade().map(|ws| self.view(&ws.read())).unwrap_or(Value::Null)
    }

    /// Whether the settings say that every approval is allowed.
    pub fn allow_all_approvals(&self, state: &State) -> bool {
        state.settings().text("approval") == Some("all")
    }

    /// The mode that counts: "ask" becomes "full" when the person allows every approval.
    pub fn effective_exec_mode(&self, state: &State) -> String {
        let mode = self.data.lock().mode.clone();
        if self.allow_all_approvals(state) && mode == "ask" { "full".into() } else { mode }
    }

    /// The native computer that answers, when there is one and nothing else holds the screen.
    pub fn computer_use(&self) -> Option<Arc<dyn crate::ports::NativeComputer>> {
        let ws = self.ws.upgrade()?;
        let state = ws.read();
        self.computer_use_in(&state)
    }

    /// The bots another computer may ask: those that take part in teamwork.
    fn roster(state: &State) -> Vec<Value> {
        if state.settings().no("teamwork") {
            return Vec::new();
        }
        state
            .bots()
            .iter()
            .filter(|bot| bot.hidden != Some(true) && bot.extra.at("teamwork") != &Value::Bool(false) && bot.created_by.as_deref().is_none_or(str::is_empty))
            .map(|bot| json!({"id": bot.id, "name": bot.name, "role": bot.role}))
            .collect()
    }

    /// The document of what this node offers the owner's other computers.
    pub fn capabilities(&self) -> Value {
        let Some(ws) = self.ws.upgrade() else { return json!({}) };
        let state = ws.read();
        let bots = Self::roster(&state);
        let projects: Vec<Value> = if self.enabled() {
            self.shared_project_records(&state).iter().map(|project| json!({"id": project.at("id"), "name": project.at("name")})).collect()
        } else {
            Vec::new()
        };
        let (enabled, paused, whole, mode, name) = {
            let data = self.data.lock();
            (data.enabled, data.paused, data.whole_computer, data.mode.clone(), data.name.clone())
        };
        let op = |id: &str, read_only: bool| json!({"id": id, "version": 1, "readOnly": read_only});
        let mut operations: Vec<Value> = Vec::new();
        let mut imessage = None;
        let simulators = self.adapters.simulators.as_ref().filter(|simulators| enabled && simulators.enabled_in(state.settings()));
        if enabled {
            if !projects.is_empty() {
                operations.push(json!({"id": LIST_FILES_OPERATION, "version": LIST_FILES_VERSION, "readOnly": true}));
            }
            if !projects.is_empty() || whole {
                operations.extend([
                    op("fs.read", true),
                    op("fs.stat", true),
                    op("fs.search", true),
                    op("fs.write", false),
                    op("fs.mkdir", false),
                    op("fs.move", false),
                    op("fs.delete", false),
                ]);
            }
            if mode != "deny" {
                operations.extend([op("system.run", false), op("system.which", true)]);
            }
            if self.adapters.screen.is_some() {
                operations.extend([op("screen.info", true), op("screen.capture", true)]);
                if truthy(state.settings().at("computerUse")) {
                    operations.push(op("screen.live", true));
                }
                operations.push(op("screen.input", false));
            }
            if let Some(computer) = self.computer_use_in(&state) {
                operations.extend([op("computer.apps", true), op("computer.observe", true), op("computer.act", false)]);
                if computer.can_preflight() {
                    // Version 2 takes a control by role and label, drags, and `expect: delivered`.
                    operations.push(json!({"id": "computer.step", "version": bk_computer::sequence::STEP_VERSION, "readOnly": false}));
                }
            }
            if simulators.is_some() {
                operations.extend([
                    op("simulator.list", true),
                    op("simulator.boot", false),
                    op("simulator.shutdown", false),
                    op("simulator.frame", true),
                    op("simulator.input", false),
                ]);
            }
            operations.push(op("node.notify", false));
            if let Some(messages) = self.adapters.messages.as_ref().filter(|messages| mode != "deny" && messages.available()) {
                operations.extend([op("channel.imessage.watch", true), op("channel.imessage.send", false)]);
                // Typing bubbles and read receipts only where imsg's IMCore bridge can send them.
                let described = bk_channels::imsg::describe_capabilities(Some(&messages.status()));
                if described.list("commands").iter().any(|command| matches!(command.as_str(), Some("typing" | "read"))) {
                    operations.push(op("channel.imessage.presence", false));
                }
                imessage = Some(described);
            }
        }
        let simulator_caps = simulators.map(|simulators| {
            let environment = simulators.environment();
            let known = |key: &str| environment.as_ref().is_some_and(|environment| truthy(environment.at(key)));
            let ios = if environment.as_ref().is_some_and(|environment| environment.has("ios")) { known("ios") } else { simulators.platform() == "darwin" };
            json!({"enabled": true, "platform": simulators.platform(), "ios": ios, "android": known("android") || known("emulator")})
        });
        let receipt = self.adapters.conversions.as_ref().map_or(2, |conversions| conversions.receipt_version());
        let mut out = Map::new();
        out.insert("version".into(), json!(CAPABILITIES_VERSION));
        out.insert("migrationReceiptVersion".into(), json!(receipt));
        out.insert("capabilities".into(), json!(["continuity-v1"]));
        out.insert("role".into(), json!(if enabled { "node" } else { "standard" }));
        if enabled && !name.is_empty() {
            out.insert("name".into(), json!(name));
        }
        out.insert("online".into(), json!(if enabled { !paused } else { true }));
        out.insert("paused".into(), json!(enabled && paused));
        out.insert("remoteControl".into(), json!(enabled));
        out.insert("wholeComputer".into(), json!(enabled && whole));
        if enabled {
            out.insert("execPolicy".into(), json!({"mode": mode}));
        }
        out.insert("bots".into(), Value::Array(bots));
        out.insert("operations".into(), Value::Array(operations));
        out.insert("projects".into(), Value::Array(projects));
        if let Some(imessage) = imessage {
            out.insert("imessage".into(), imessage);
        }
        if let Some(caps) = simulator_caps {
            out.insert("simulators".into(), caps);
        }
        Value::Object(out)
    }

    /// The same as [`computer_use`](Self::computer_use), for who already has the state.
    fn computer_use_in(&self, state: &State) -> Option<Arc<dyn crate::ports::NativeComputer>> {
        if truthy(state.settings().at("realtimeComputerUse")) || self.view.lock().is_some() {
            return None;
        }
        self.adapters.computer.clone().filter(|computer| computer.enabled_in(state.settings()))
    }

    // ── what the owner changes ──────────────────────────────────────────────────────────────────

    /// Turns node hosting on with a name, and finishes the first run without making a bot.
    pub fn setup(&self, name: &Value) -> Result<Value> {
        self.stop_sharing();
        let ws = self.workspace()?;
        let clean = safe_text(name, 80);
        if clean.is_empty() {
            refuse!("Give this node host a name.");
        }
        {
            let mut data = self.data.lock();
            data.enabled = true;
            data.name = clean;
            data.paused = false;
        }
        ws.write().settings_mut().put("onboarded", true);
        self.save();
        Ok(self.view_now())
    }

    pub fn rename(&self, name: &Value) -> Result<Value> {
        let clean = safe_text(name, 80);
        if clean.is_empty() {
            refuse!("Give this node host a name.");
        }
        self.data.lock().name = clean;
        self.save();
        Ok(self.view_now())
    }

    /// Whether files of the whole computer may be reached. Turning it off ends the jobs that wait or
    /// work on it.
    pub fn set_whole_computer(&self, on: bool) -> Value {
        self.data.lock().whole_computer = on;
        if !on {
            self.cancel_where(
                |row| row.text("resourceId") == Some(crate::files::WHOLE_COMPUTER_RESOURCE) && active(row),
                "Whole-computer access was turned off.",
            );
        }
        self.save();
        self.view_now()
    }

    pub fn set_exec_mode(&self, mode: &str) -> Result<Value> {
        if !EXEC_MODES.contains(&mode) {
            refuse!("Invalid exec policy mode. Choose one of: {}.", EXEC_MODES.join(", "));
        }
        self.data.lock().mode = mode.to_owned();
        if mode == "deny" {
            let sharing = self.shared.lock().clone();
            for node in sharing.values() {
                if node.consent.as_ref().is_some_and(|consent| consent.scopes.iter().any(|s| s == "imessage")) {
                    node.close();
                }
            }
            self.cancel_where(|row| row.text("operation") == Some("system.run") && active(row), "Exec policy was changed to deny.");
        }
        self.save();
        Ok(self.view_now())
    }

    /// Adds a rule to the allowlist of `system.run`, for the whole node or for one bot.
    pub fn add_allowlist_rule(&self, rule: &Value) -> Result<Value> {
        let pattern = safe_text(rule.at("pattern"), 240);
        if pattern.is_empty() {
            refuse!("Provide a command or executable path pattern.");
        }
        let bot = safe_text(rule.at("botId"), 160);
        let bot = if bot.is_empty() { "*".to_owned() } else { bot };
        let added = {
            let mut data = self.data.lock();
            let known = data.allowlist.iter().any(|held| held.text("botId") == Some(bot.as_str()) && held.text("pattern") == Some(pattern.as_str()));
            if !known {
                data.allowlist.push(json!({"id": uuid(), "botId": bot, "pattern": pattern, "createdAt": now_ms()}));
            }
            !known
        };
        if added {
            self.save();
        }
        Ok(self.view_now())
    }

    /// Takes away one rule, or all of them when no id is given.
    pub fn remove_allowlist_rule(&self, id: Option<&str>) -> Result<Value> {
        {
            let mut data = self.data.lock();
            match id.filter(|id| !id.is_empty()) {
                Some(id) => {
                    let before = data.allowlist.len();
                    data.allowlist.retain(|rule| rule.text("id") != Some(id));
                    if data.allowlist.len() == before {
                        refuse!("Unknown allowlist rule.");
                    }
                }
                None => data.allowlist.clear(),
            }
        }
        self.save();
        Ok(self.view_now())
    }

    /// The kill switch: stops what waits or runs, shell processes included.
    pub fn set_paused(&self, paused: bool) -> Value {
        if paused {
            self.cancel_computer_jobs();
        }
        self.data.lock().paused = paused;
        if paused {
            self.cancel_where(|row| active(row) && row.text("kind") != Some("control"), "Node host paused.");
        }
        self.save();
        self.view_now()
    }

    /// Shares a project folder, or stops sharing it (and ends what waits or runs on it).
    pub fn share_project(&self, project_id: &str, shared: bool) -> Result<Value> {
        if js::trim(project_id).is_empty() {
            refuse!("Choose a project.");
        }
        let project = self.workspace()?.read().docs(Docs::Projects).iter().find(|item| item.text("id") == Some(project_id)).cloned();
        if shared {
            let Some(project) = project else { refuse!("Unknown project.") };
            if !truthy(project.at("folder")) {
                refuse!("That project has no folder to share.");
            }
            let mut data = self.data.lock();
            if !data.shared.iter().any(|id| id == project_id) {
                data.shared.push(project_id.to_owned());
            }
        } else {
            self.data.lock().shared.retain(|id| id != project_id);
            self.cancel_where(|row| row.text("resourceId") == Some(project_id) && active(row), "Folder was unshared.");
        }
        self.save();
        Ok(self.view_now())
    }

    /// Takes back one grant by its id, or every grant. A job that already works under it, or only
    /// waits for the other computer, is told that the grant is gone.
    pub fn revoke_grant(&self, grant_id: Option<&str>) -> Result<Value> {
        let grant_id = grant_id.filter(|id| !id.is_empty());
        let (scope, screen) = {
            let data = self.data.lock();
            let found = grant_id.and_then(|id| data.grants.iter().find(|grant| grant.text("id") == Some(id)));
            if grant_id.is_some() && found.is_none() {
                refuse!("Unknown node grant.");
            }
            let scope = found.and_then(|grant| grant.text("scope")).map(str::to_owned);
            let screen = grant_id.is_none()
                || data
                    .grants
                    .iter()
                    .any(|grant| grant.text("scope") == scope.as_deref() && SCREEN_OPERATIONS.contains(&grant.text("operation").unwrap_or_default()));
            (scope, screen)
        };
        if screen {
            self.cancel_computer_jobs();
        }
        let tasks: Vec<(String, Arc<Task>)> = self.live.lock().iter().map(|(key, task)| (key.clone(), task.clone())).collect();
        {
            let data = self.data.lock();
            for (key, task) in tasks {
                let Some(row) = data.records.iter().find(|row| row_key(row) == key) else { continue };
                let waiting = task.source_ready.lock().is_some();
                if (scope.is_none() || row.text("scope") == scope.as_deref()) && (row.text("status") == Some("working") || waiting) {
                    task.grants_cleared.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
        {
            let mut data = self.data.lock();
            match grant_id {
                Some(id) => data.grants.retain(|grant| grant.text("id") != Some(id)),
                None => data.grants.clear(),
            }
        }
        self.save();
        Ok(self.view_now())
    }

    /// The newest entries of the audit log first.
    pub fn audit_log(&self, limit: &Value) -> Value {
        let count = limit.as_f64().filter(|limit| limit.is_finite() && *limit > 0.0).map_or(50, |limit| (limit.floor() as usize).min(MAX_AUDIT_ENTRIES));
        Value::Array(self.data.lock().audit.iter().rev().take(count).cloned().collect())
    }

    /// Ends node hosting: what waits or runs is cancelled, shell processes killed.
    pub fn disconnect(&self, keep: Option<&str>) -> Value {
        self.cancel_computer_jobs();
        self.cancel_where(|row| active(row) && keep.is_none_or(|keep| row_key(row) != keep), "Node host disconnected.");
        self.stop_watchers();
        {
            let mut data = self.data.lock();
            data.enabled = false;
            data.paused = false;
        }
        self.save();
        self.view_now()
    }

    /// The host stops.
    pub fn close(&self) {
        self.stop_sharing();
        if self.consent.is_some() {
            self.data.lock().enabled = false;
        }
        self.cancel_computer_jobs();
        self.cancel_where(active, "Node host closed.");
        self.stop_watchers();
    }

    pub(crate) fn stop_watchers(&self) {
        let watchers: Vec<Arc<Watcher>> = self.watchers.lock().drain().map(|(_, watcher)| watcher).collect();
        for watcher in watchers {
            if let Some(handle) = watcher.handle.lock().take() {
                handle.stop();
            }
        }
    }

    /// Ends the screen and the native computer jobs, and the live display.
    pub fn cancel_computer_jobs(&self) {
        for shared in self.shared.lock().clone().values() {
            shared.cancel_computer_jobs();
        }
        if let Some(view) = self.view.lock().clone() {
            tokio::spawn(async move { view.close().await });
        }
        let plans: Vec<Arc<Planning>> = self.plans.lock().values().cloned().collect();
        for plan in plans {
            plan.controller.cancel();
        }
        self.cancel_where(
            |row| {
                active(row)
                    && (COMPUTER_OPERATIONS.contains(&row.text("operation").unwrap_or_default())
                        || SCREEN_OPERATIONS.contains(&row.text("operation").unwrap_or_default()))
            },
            "Computer use paused.",
        );
    }

    /// Cancels every job that the test holds for, with this reason.
    pub(crate) fn cancel_where(&self, test: impl Fn(&Value) -> bool, reason: &str) {
        let keys: Vec<String> = self.data.lock().records.iter().filter(|row| test(row)).map(row_key).collect();
        for key in keys {
            self.cancel(&key, reason);
        }
    }

    /// Cancels one job: it stops where it is, a process is killed with its children, and what waits
    /// for the person is closed.
    pub fn cancel(&self, key: &str, reason: &str) {
        let task = self.live.lock().get(key).cloned();
        let id = {
            let mut data = self.data.lock();
            let Data { records, audit, .. } = &mut *data;
            let Some(row) = records.iter_mut().find(|row| row_key(row) == key) else { return };
            let was_active = active(row);
            row.put("status", "cancelled");
            if !reason.is_empty() && !truthy(row.at("error")) {
                row.put("error", reason);
            }
            if task.is_some() {
                row.drop_field("ask");
            }
            if was_active && row.text("operation").is_some_and(|operation| !operation.is_empty()) {
                record_audit(audit, row, Closing { status: Some("cancelled".into()), error: Some(reason.to_owned()), ..Closing::default() });
            }
            row.text("id").unwrap_or_default().to_owned()
        };
        if let Some(task) = task {
            task.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
            task.controller.cancel();
            task.wake();
            if let Some(killer) = task.kill.lock().take() {
                killer.kill(reason);
            }
            task.source_is_ready();
            if let Some(answer) = task.answer.lock().take() {
                let _ = answer.send("cancel".into());
            }
            if let Some(ws) = self.ws.upgrade() {
                ws.asks.cancel(&ws, Some(&format!("node-job-{id}")), false);
            }
        }
        self.save();
    }

    /// Writes down that a job ended: the last one that completed, and its line in the audit log.
    pub fn record_completion(&self, key: &str, closing: Closing) {
        let mut data = self.data.lock();
        let Data { records, audit, last_completed, .. } = &mut *data;
        let Some(row) = records.iter_mut().find(|row| row_key(row) == key) else { return };
        if row.text("operation").is_none_or(str::is_empty) || !truthy(row.at("resourceId")) {
            return;
        }
        // Nor is each poll of a watch a line in the log, which would push everything else out of it.
        if row.text("operation") == Some("channel.imessage.watch") && row.text("status") == Some("completed") && row.at("params").text("action") == Some("poll")
        {
            return;
        }
        let or = |key: &str, fallback: &str| if truthy(row.at(key)) { js::string(row.at(key)) } else { fallback.to_owned() };
        *last_completed = json!({
            "id": row.at("id"),
            "operation": row.filled("grantOperation").or(row.text("operation")).unwrap_or_default(),
            "resourceId": row.at("resourceId"),
            "resourceName": or("resourceName", &or("resourceId", "")),
            "sourceBotId": or("sourceBotId", ""),
            "sourceBotName": or("sourceBotName", "Bot"),
            "sourceHostName": or("sourceHostName", "Other computer"),
            "status": row.at("status"),
            "finishedAt": now_ms(),
        });
        let status = row.text("status").map(str::to_owned);
        record_audit(audit, row, Closing { status, ..closing });
    }

    /// Where a job's working folder is: the shared project folder, or a place on the computer.
    pub fn resolve_exec_cwd(&self, params: &Value) -> Result<String> {
        use crate::{jspath, listing::normalize_relative_path};
        let project = params.text("project").map(js::trim).filter(|project| !project.is_empty() && *project != crate::files::WHOLE_COMPUTER_RESOURCE);
        if let (Some(_), Some(id)) = (project, params.text("project")) {
            let found = {
                let ws = self.workspace()?;
                let state = ws.read();
                self.shared_project_records(&state).into_iter().find(|item| item.text("id") == Some(id))
            };
            let Some(found) = found else { refuse!("That project folder is not shared by this node host.") };
            let folder = found.text("folder").unwrap_or_default();
            let root = jspath::real(folder).map_err(|error| jspath::failed(&error, "realpath", folder))?;
            if let Some(cwd) = params.text("cwd").filter(|cwd| !js::trim(cwd).is_empty()) {
                let sub = normalize_relative_path(&json!(cwd))?;
                let candidate = if sub.is_empty() { root.clone() } else { jspath::resolve(&[&root, &sub]) };
                let real = jspath::real(&candidate).map_err(|error| jspath::failed(&error, "realpath", &candidate))?;
                if !jspath::is_inside(&root, &real) {
                    refuse!("Working directory cannot escape the shared folder.");
                }
                return Ok(real);
            }
            return Ok(root);
        }
        let raw = params.text("cwd").map(js::trim).filter(|cwd| !cwd.is_empty()).map_or_else(jspath::home, str::to_owned);
        let expanded = if raw == "~" {
            jspath::home()
        } else if let Some(rest) = raw.strip_prefix("~/") {
            jspath::join(&[&jspath::home(), rest])
        } else {
            raw
        };
        if !jspath::exists(&expanded) {
            refuse!("Working directory does not exist on this node.");
        }
        jspath::real(&expanded).map_err(|error| jspath::failed(&error, "realpath", &expanded))
    }
}

/// What names a job among the node's records: the computer that asked and the id it gave.
pub fn row_key(row: &Value) -> String {
    format!("{}:{}", row.text("host").unwrap_or_default(), row.text("id").unwrap_or_default())
}

/// A grant as the apps show it.
pub fn summarize_grant(grant: &Value) -> Value {
    json!({
        "id": grant.at("id"),
        "sourceHostName": grant.at("sourceHostName"),
        "sourceBotId": grant.at("sourceBotId"),
        "sourceBotName": grant.at("sourceBotName"),
        "operation": grant.at("operation"),
        "resourceId": grant.at("resourceId"),
        "resourceName": grant.at("resourceName"),
        "scope": if grant.at("until").is_null() { "always" } else { "today" },
        "until": grant.at("until"),
        "createdAt": grant.at("createdAt"),
    })
}

/// The next midnight of this computer's clock: when "Allow for today" ends.
pub fn next_midnight() -> i64 {
    let now = bk_base::time::in_zone(now_ms(), None);
    now.tomorrow().and_then(|next| next.start_of_day()).map_or_else(|_| now_ms() + 24 * 60 * 60 * 1000, |midnight| midnight.timestamp().as_millisecond())
}
