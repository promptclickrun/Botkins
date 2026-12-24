//! What the tests of this crate share: the golden file made by the real JavaScript, a destination and
//! a source that live in memory, and the other computer as a recording that answers the way the
//! JavaScript target answered. No real network, no other computer.

#![allow(dead_code)]

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_convert::{
    manifest::compute_bundle_manifest,
    receive::{Destination, ImportRequest},
    source::{ExportOptions, Exported, Remote, RemoteHost, Restored, Source},
    text::sha256_hex,
};
use parking_lot::Mutex;

/// The clock every golden scenario runs at.
pub const FIXED_NOW: i64 = 1_768_480_245_123;

pub fn golden() -> &'static Value {
    static GOLDEN: OnceLock<Value> = OnceLock::new();
    GOLDEN.get_or_init(|| serde_json::from_str(include_str!("../golden/convert.json")).expect("the golden file is JSON"))
}

/// A runtime for a test: one thread, and a clock that only moves when everything waits.
pub fn run<T>(work: impl std::future::Future<Output = T>) -> T {
    bk_base::time::with_now(FIXED_NOW, || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().expect("a runtime");
        runtime.block_on(work)
    })
}

/// A payload of the golden file with its `@fill:<byte>:<length>` data written out again.
pub fn expand(payload: &Value) -> Value {
    let mut out = payload.clone();
    if let Some(data) = payload.text("data").filter(|data| data.starts_with("@fill:")) {
        let mut parts = data.split(':').skip(1);
        let byte: u8 = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
        let length: usize = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
        out.put("data", STANDARD.encode(vec![byte; length]));
    }
    out
}

/// Mutable access to the items of a list field, for the stand-ins.
pub trait ListMut {
    fn at_mut_list(&mut self, key: &str) -> Vec<&mut Value>;
}

impl ListMut for Value {
    fn at_mut_list(&mut self, key: &str) -> Vec<&mut Value> {
        match self.get_mut(key) {
            Some(Value::Array(items)) => items.iter_mut().collect(),
            _ => Vec::new(),
        }
    }
}

/// The destination of a move, in memory: what was imported and what was asked of it.
#[derive(Clone)]
pub struct Mem {
    pub dir: PathBuf,
    pub state: Arc<Mutex<MemState>>,
}

#[derive(Default)]
pub struct MemState {
    pub imports: HashMap<String, Value>,
    pub bundles: HashMap<String, Value>,
    pub closing: bool,
    pub removed: Vec<String>,
    pub forgotten: Vec<String>,
    pub imported_blobs: Vec<(String, Vec<u8>)>,
    pub verified_peers: Vec<String>,
    pub refuse_peer: bool,
}

impl Mem {
    pub fn new(dir: &Path) -> Self {
        Self { dir: dir.to_path_buf(), state: Arc::new(Mutex::new(MemState::default())) }
    }

    pub fn has(&self, bot: &str) -> bool {
        self.state.lock().bundles.contains_key(bot)
    }

    pub fn bots(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.state.lock().bundles.keys().cloned().collect();
        ids.sort();
        ids
    }
}

#[async_trait]
impl Destination for Mem {
    fn dir(&self) -> &Path {
        &self.dir
    }

    fn closing(&self) -> bool {
        self.state.lock().closing
    }

    fn import_record(&self, transfer_id: &str) -> Option<Value> {
        self.state.lock().imports.get(transfer_id).cloned()
    }

    fn forget_import(&self, transfer_id: &str) {
        let mut state = self.state.lock();
        state.imports.remove(transfer_id);
        state.forgotten.push(transfer_id.to_owned());
    }

    fn has_bot(&self, bot_id: &str) -> bool {
        self.state.lock().bundles.contains_key(bot_id)
    }

    fn read_back(&self, record: &Value) -> Result<Value> {
        let state = self.state.lock();
        let bundle = state.bundles.get(record.text("targetBotId").unwrap_or("")).ok_or_else(|| Error::new("The imported bot is missing."))?;
        Ok(compute_bundle_manifest(bundle))
    }

    async fn remove_bot(&self, bot_id: &str) -> Result<bool> {
        let mut state = self.state.lock();
        state.removed.push(bot_id.to_owned());
        Ok(state.bundles.remove(bot_id).is_some())
    }

    async fn verify_peer(&self, peer: &str) -> Result<()> {
        let mut state = self.state.lock();
        state.verified_peers.push(peer.to_owned());
        if state.refuse_peer { Err(Error::new("These computers must both belong to the same Botkins profile.")) } else { Ok(()) }
    }

    fn import_bundle(&self, request: ImportRequest<'_>) -> Result<Value> {
        let mut state = self.state.lock();
        let bot_id = request.bundle.at("bot").text("id").unwrap_or("").to_owned();
        state.imports.insert(
            request.transfer_id.to_owned(),
            json!({ "targetBotId": bot_id, "status": "imported", "routinesActivated": false, "sourceHostId": request.peer, "jobId": request.job_id }),
        );
        for (index, goal) in request.bundle.list("goals").iter().enumerate() {
            let _ = index;
            for att in goal.list("attachments") {
                let key = bk_convert::text::goal_blob_key(goal.at("item").text("id").unwrap_or(""), att.text("relPath").unwrap_or(""));
                if let Some(path) = request.blobs.path(&key) {
                    state.imported_blobs.push((key, std::fs::read(path).map_err(|error| Error::system(error.to_string()))?));
                }
            }
        }
        let mut stored = request.bundle.clone();
        for chat in stored.at_mut_list("chats") {
            for schedule in chat.at_mut_list("schedules") {
                let was = schedule.at("originalEnabled").as_bool().unwrap_or_else(|| !schedule.no("enabled"));
                schedule.put("originalEnabled", was);
                schedule.put("enabled", false);
            }
        }
        state.bundles.insert(bot_id.clone(), stored);
        Ok(json!({ "status": "imported", "targetBotId": bot_id, "verification": compute_bundle_manifest(request.bundle), "alreadyImported": false }))
    }

    fn activate_routines(&self, transfer_id: &str, now: i64) -> Result<u64> {
        let mut state = self.state.lock();
        let record = state.imports.get_mut(transfer_id).ok_or_else(|| Error::new("Unknown migration transfer."))?;
        record.put("status", "committed");
        record.put("routinesActivated", true);
        record.put("activatedAt", now);
        let bot = record.text("targetBotId").unwrap_or("").to_owned();
        let mut count = 0;
        if let Some(bundle) = state.bundles.get_mut(&bot) {
            for chat in bundle.at_mut_list("chats") {
                for schedule in chat.at_mut_list("schedules") {
                    let on = schedule.at("originalEnabled").as_bool() != Some(false);
                    schedule.put("enabled", on);
                    count += u64::from(on);
                }
            }
        }
        Ok(count)
    }

    fn disable_routines(&self, transfer_id: &str) -> Result<u64> {
        let mut state = self.state.lock();
        let record = state.imports.get_mut(transfer_id).ok_or_else(|| Error::new("Unknown migration transfer."))?;
        record.put("status", "rolled_back");
        record.put("routinesActivated", false);
        let bot = record.text("targetBotId").unwrap_or("").to_owned();
        let mut count = 0;
        if let Some(bundle) = state.bundles.get_mut(&bot) {
            for chat in bundle.at_mut_list("chats") {
                for schedule in chat.at_mut_list("schedules") {
                    count += u64::from(!schedule.no("enabled"));
                    schedule.put("enabled", false);
                }
            }
        }
        Ok(count)
    }
}

/// The other computer as the JavaScript target answered, call by call. A call that is not the next
/// recorded one fails the test.
pub struct Replay {
    pub calls: Vec<Value>,
    pub cursor: Mutex<usize>,
    pub job_id: Arc<Mutex<Option<String>>>,
    pub recorded_job_id: String,
    pub hide: Mutex<bool>,
    pub capable: Vec<Value>,
}

impl Replay {
    pub fn new(run: &Value, job_id: Arc<Mutex<Option<String>>>) -> Self {
        let calls: Vec<Value> = run.list("calls").to_vec();
        // The job id the JavaScript made is in every transfer id after `convert-`.
        let recorded = calls.iter().find_map(|call| call.at("p").text("jobId").map(str::to_owned)).unwrap_or_default();
        Self { calls, cursor: Mutex::new(0), job_id, recorded_job_id: recorded, hide: Mutex::new(false), capable: run.at("source").list("hosts").to_vec() }
    }

    pub fn position(&self) -> usize {
        *self.cursor.lock()
    }
}

#[async_trait]
impl Remote for Replay {
    fn available(&self) -> bool {
        true
    }

    async fn hosts(&self) -> Result<Vec<RemoteHost>> {
        if *self.hide.lock() { Ok(Vec::new()) } else { Ok(vec![RemoteHost { server_id: "host-target".into(), pin: Some("pin-target".into()) }]) }
    }

    async fn capable_hosts(&self) -> Result<Vec<Value>> {
        Ok(self.capable.clone())
    }

    async fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Result<Value> {
        let at = {
            let mut cursor = self.cursor.lock();
            let at = *cursor;
            *cursor += 1;
            at
        };
        let Some(recorded) = self.calls.get(at) else { panic!("an unexpected extra call {operation} {}", js::stringify(&payload)) };
        // The ids of this run differ from the recorded run's; they are the same everywhere else.
        let mine = self.job_id.lock().clone();
        let text = match &mine {
            Some(id) => js::stringify(&payload).replace(id.as_str(), &self.recorded_job_id),
            None => js::stringify(&payload),
        };
        assert_eq!(recorded.text("host"), Some(server), "call {at}: the computer asked");
        assert_eq!(recorded.text("op"), Some(operation), "call {at}: the operation");
        assert_eq!(recorded.text("pin"), pin, "call {at}: the pin");
        assert_eq!(js::stringify(recorded.at("p")), text, "call {at} {operation}: the payload sent");
        match recorded.get("e") {
            Some(error) => {
                let message = error.text("message").unwrap_or("");
                Err(match error.text("code") {
                    Some(code) => Error::coded(code, message),
                    None => Error::new(message),
                })
            }
            None => Ok(recorded.at("o").clone()),
        }
    }
}

/// What a run changed here, besides the saved job.
#[derive(Default)]
pub struct Effects {
    pub disabled: Vec<String>,
    pub restored: Vec<Value>,
    pub removed: Vec<String>,
    pub kept: Vec<String>,
    pub node_host: Vec<String>,
    pub shared: Vec<String>,
}

/// The computer that gives bots up, in memory: its bots come from what the JavaScript sent.
pub struct Stand {
    pub dir: PathBuf,
    pub inventory: Value,
    pub node_name: String,
    /// The bundles still to be made for each bot, in the order the JavaScript made them.
    pub queue: Mutex<HashMap<String, Vec<Value>>>,
    pub last: Mutex<HashMap<String, Value>>,
    pub jobs: Mutex<Vec<Value>>,
    pub effects: Mutex<Effects>,
    pub job_id: Arc<Mutex<Option<String>>>,
    pub active_turns: Mutex<usize>,
    pub refuse_remove: Mutex<usize>,
    pub restore_with: Mutex<Option<(usize, usize)>>,
}

/// The bundles of a recorded run, per bot, rebuilt from the chunks it sent.
pub fn recorded_bundles(run: &Value) -> HashMap<String, Vec<Value>> {
    let calls = run.list("calls");
    let mut chunks: HashMap<String, std::collections::BTreeMap<i64, Vec<u8>>> = HashMap::new();
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for (at, call) in calls.iter().enumerate() {
        if call.text("op") != Some("migrate.begin") {
            continue;
        }
        let transfer = call.at("p").text("transferId").unwrap_or("").to_owned();
        for later in &calls[at + 1..] {
            if later.text("op") == Some("migrate.begin") {
                break;
            }
            if later.text("op") == Some("migrate.chunk") && later.at("p").text("transferId") == Some(transfer.as_str()) {
                let index = later.at("p").at("index").as_i64().unwrap_or(0);
                let data = STANDARD.decode(later.at("p").text("data").unwrap_or("")).unwrap_or_default();
                chunks.entry(transfer.clone()).or_default().insert(index, data);
            }
        }
        let mut whole: Vec<u8> = Vec::new();
        for index in 0..call.at("p").at("totalChunks").as_i64().unwrap_or(0) {
            whole.extend(chunks.get(&transfer).and_then(|found| found.get(&index)).cloned().unwrap_or_default());
        }
        assert_eq!(sha256_hex(&whole), call.at("p").text("payloadSha256").unwrap_or(""), "the recorded chunks make the recorded payload");
        let bundle: Value = serde_json::from_slice(&whole).expect("a recorded bundle is JSON");
        out.entry(call.at("p").text("botId").unwrap_or("").to_owned()).or_default().push(bundle);
    }
    out
}

impl Stand {
    pub fn new(dir: &Path, run: &Value, job_id: Arc<Mutex<Option<String>>>) -> Self {
        Self {
            dir: dir.to_path_buf(),
            inventory: run.at("source").at("inventory").clone(),
            node_name: run.at("source").text("nodeName").unwrap_or("").to_owned(),
            queue: Mutex::new(recorded_bundles(run)),
            last: Mutex::new(HashMap::new()),
            jobs: Mutex::new(Vec::new()),
            effects: Mutex::new(Effects::default()),
            job_id,
            active_turns: Mutex::new(0),
            refuse_remove: Mutex::new(0),
            restore_with: Mutex::new(None),
        }
    }
}

#[async_trait]
impl Source for Stand {
    fn dir(&self) -> &Path {
        &self.dir
    }

    fn inventory(&self) -> Value {
        self.inventory.clone()
    }

    fn node_name(&self) -> String {
        self.node_name.clone()
    }

    fn server_id(&self) -> String {
        "host-source".into()
    }

    fn has_bot(&self, bot_id: &str) -> bool {
        !self.effects.lock().removed.iter().any(|removed| removed == bot_id)
    }

    fn bot_has_continuity_data(&self, _bot_id: &str) -> bool {
        false
    }

    fn export_bot(&self, bot_id: &str, _host: &Value, _prior: &Value, options: &ExportOptions) -> Result<Exported> {
        let mut queue = self.queue.lock();
        let mut last = self.last.lock();
        let line = queue.entry(bot_id.to_owned()).or_default();
        let payload = if options.frame_blob_snapshot_dir.is_some() && !line.is_empty() {
            let next = line.remove(0);
            last.insert(bot_id.to_owned(), next.clone());
            next
        } else if options.frame_blob_snapshot_dir.is_none() && !line.is_empty() {
            line[0].clone()
        } else {
            last.get(bot_id).cloned().ok_or_else(|| Error::new("No such bot."))?
        };
        let manifest = compute_bundle_manifest(&payload);
        Ok(Exported { payload, manifest, frame_blob_sources: HashMap::new() })
    }

    fn disable_routines(&self, bot_id: &str) -> Value {
        self.effects.lock().disabled.push(bot_id.to_owned());
        json!([{ "chatId": "chat", "scheduleId": "schedule", "enabled": true }])
    }

    fn restore_routines(&self, prior: &Value) {
        self.effects.lock().restored.push(prior.clone());
    }

    async fn remove_bot(&self, bot_id: &str) -> Result<bool> {
        {
            let mut refuse = self.refuse_remove.lock();
            if *refuse > 0 {
                *refuse -= 1;
                return Err(Error::new("Wait for this bot's chats to finish."));
            }
        }
        self.effects.lock().removed.push(bot_id.to_owned());
        Ok(true)
    }

    fn keep_bot(&self, bot_id: &str) {
        self.effects.lock().kept.push(bot_id.to_owned());
    }

    fn goal_dir(&self, goal_id: &str) -> Result<PathBuf> {
        Ok(self.dir.join("goals").join(goal_id))
    }

    fn assert_no_symlinks(&self, _path: &Path) -> Result<()> {
        Ok(())
    }

    fn find_job(&self, id: &str) -> Option<Value> {
        self.jobs.lock().iter().find(|job| job.text("id") == Some(id)).cloned()
    }

    fn resumable_job(&self) -> Option<Value> {
        self.jobs.lock().iter().rev().find(|job| matches!(job.text("status"), Some("failed" | "paused" | "running"))).cloned()
    }

    fn save_job(&self, job: &Value) {
        let mut jobs = self.jobs.lock();
        *self.job_id.lock() = job.text("id").map(str::to_owned);
        match jobs.iter_mut().find(|known| known.text("id") == job.text("id")) {
            Some(known) => *known = job.clone(),
            None => jobs.push(job.clone()),
        }
    }

    fn node_host_view(&self) -> Value {
        json!({ "enabled": !self.effects.lock().node_host.is_empty() })
    }

    fn setup_node_host(&self, name: &str) {
        self.effects.lock().node_host.push(name.to_owned());
    }

    fn share_project(&self, project_id: &str) -> Result<()> {
        self.effects.lock().shared.push(project_id.to_owned());
        Ok(())
    }

    fn flush_save(&self) {}

    fn export_state_json(&self) -> Option<String> {
        Some("{\"bots\":[]}".into())
    }

    fn onboarded(&self) -> bool {
        true
    }

    fn bot_count(&self) -> usize {
        self.inventory.list("bots").len()
    }

    fn chat_count(&self) -> usize {
        self.inventory.list("bots").iter().map(|bot| bot.at("chatCount").as_u64().unwrap_or(0) as usize).sum()
    }

    fn active_turns(&self) -> usize {
        *self.active_turns.lock()
    }

    fn restore_workspace(&self, _snapshot_dir: &Path, unreachable_bots: &[String], _snapshot_id: &str) -> Result<Restored> {
        let (bots, chats) = (*self.restore_with.lock()).unwrap_or((self.bot_count(), self.chat_count()));
        let paused = unreachable_bots.iter().map(|bot| json!({ "botId": bot, "routineName": "paused" })).collect();
        Ok(Restored { bots, chats, node_host: json!({}), paused_to_prevent_dupes: paused })
    }
}

/// Counts the routines that are on in a bundle.
pub fn routines_on(bundle: &Value) -> usize {
    bundle.list("chats").iter().flat_map(|chat| chat.list("schedules")).filter(|schedule| !schedule.no("enabled")).count()
}

// ---- a whole pair of computers in memory ---------------------------------------------------------

use bk_convert::receive::Receiver;
use bk_convert::source::OFFLINE_CODE;
use std::sync::atomic::{AtomicUsize, Ordering};

/// What a test wants done when the destination has answered.
pub type AfterCall = Box<dyn Fn(&str) + Send + Sync>;

/// What goes wrong at a call.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fault {
    /// The computer cannot be reached (the job pauses).
    Offline,
    /// The call fails for another reason (the job fails).
    Error,
    /// The computer that asks stops here for good, as if the program ended.
    Hang,
    /// The destination restarts before the call: what it staged in memory is lost, what it stored stays.
    Restart,
    /// The destination reports a bot that is not what was sent.
    Tamper,
}

/// The computer that gives a bot up, with its bots as bundles, and the destination behind a [`Remote`]
/// that can fail at any call.
pub struct Live {
    pub dir: PathBuf,
    pub bots: Mutex<HashMap<String, Value>>,
    pub order: Mutex<Vec<String>>,
    pub jobs: Mutex<Vec<Value>>,
    pub node_host: Mutex<Vec<String>>,
    pub hang_after_remove: Mutex<bool>,
    pub refuse_remove: Mutex<usize>,
    pub removed: Mutex<Vec<String>>,
    pub active_turns: Mutex<usize>,
    /// The destination, so a removal here can be checked against what is there.
    pub target: Mutex<Option<Mem>>,
    /// Every time a rule of a move was broken, as it happened.
    pub violations: Mutex<Vec<String>>,
    /// How many times a bot was exported.
    pub exports: AtomicUsize,
    /// A reply that comes in right after the export with this number (counted from 1): the bot, and what it is told.
    pub edit_after_export: Mutex<Option<(usize, String, String)>>,
}

pub fn bundle_of(id: &str, name: &str, routines: &[bool]) -> Value {
    let schedules: Vec<Value> = routines
        .iter()
        .enumerate()
        .map(|(index, on)| json!({ "id": format!("{id}-s{index}"), "name": format!("Routine {index}"), "prompt": "Go", "cron": "0 9 * * *", "timezone": "UTC", "recurring": true, "routine": true, "enabled": on }))
        .collect();
    json!({
        "version": 2,
        "bot": { "id": id, "name": name, "role": "Helper", "instructions": format!("You are {name}."), "summary": "", "skillsOff": [], "mcpOff": [] },
        "profileFiles": { "AGENTS.md": format!("# {name}") },
        "memory": format!("- {name} remembers"),
        "panels": [],
        "frames": {},
        "skills": [],
        "pluginEnablement": [],
        "projectRefs": [],
        "runs": [],
        "continuity": { "files": { "daily/2026-01-01.md": "a day" }, "owner": { "bank": [], "people": { "index": [], "pages": {} }, "groups": { "index": [], "pages": {} } } },
        "goals": [],
        "chats": [{ "id": format!("{id}-chat"), "title": "Main", "main": true, "messages": [{ "role": "user", "text": "Hello", "time": 1 }, { "role": "assistant", "text": "Hi", "time": 2 }], "schedules": schedules }],
    })
}

impl Live {
    pub fn new(dir: &Path, bots: Vec<Value>) -> Self {
        let order = bots.iter().map(|bot| bot.at("bot").text("id").unwrap_or("").to_owned()).collect();
        let map = bots.into_iter().map(|bot| (bot.at("bot").text("id").unwrap_or("").to_owned(), bot)).collect();
        Self {
            dir: dir.to_path_buf(),
            bots: Mutex::new(map),
            order: Mutex::new(order),
            jobs: Mutex::new(Vec::new()),
            node_host: Mutex::new(Vec::new()),
            hang_after_remove: Mutex::new(false),
            refuse_remove: Mutex::new(0),
            removed: Mutex::new(Vec::new()),
            active_turns: Mutex::new(0),
            target: Mutex::new(None),
            violations: Mutex::new(Vec::new()),
            exports: AtomicUsize::new(0),
            edit_after_export: Mutex::new(None),
        }
    }

    pub fn has(&self, bot: &str) -> bool {
        self.bots.lock().contains_key(bot)
    }

    pub fn violations(&self) -> Vec<String> {
        self.violations.lock().clone()
    }

    pub fn routines_on(&self) -> usize {
        self.bots.lock().values().map(routines_on).sum()
    }

    pub fn say(&self, bot: &str, text: &str) {
        if let Some(chat) = self.bots.lock().get_mut(bot).and_then(|bundle| bundle.at_mut_list("chats").into_iter().next())
            && let Some(Value::Array(messages)) = chat.get_mut("messages")
        {
            messages.push(json!({ "role": "user", "text": text, "time": 99 }));
        }
    }

    pub fn job(&self) -> Option<Value> {
        self.jobs.lock().last().cloned()
    }

    pub fn item(&self, bot: &str) -> Option<Value> {
        self.job().and_then(|job| job.list("items").iter().find(|item| item.text("botId") == Some(bot)).cloned())
    }
}

#[async_trait]
impl Source for Live {
    fn dir(&self) -> &Path {
        &self.dir
    }

    fn inventory(&self) -> Value {
        let bots = self.bots.lock();
        let items: Vec<Value> = self
            .order
            .lock()
            .iter()
            .filter_map(|id| bots.get(id))
            .map(|bundle| {
                let chats = bundle.list("chats");
                let schedules: Vec<&Value> = chats.iter().flat_map(|chat| chat.list("schedules")).collect();
                json!({
                    "id": bundle.at("bot").at("id").clone(), "name": bundle.at("bot").at("name").clone(), "role": "Helper",
                    "chatCount": chats.len(), "messageCount": chats.iter().map(|chat| chat.list("messages").len()).sum::<usize>(),
                    "routineCount": schedules.len(), "activeRoutineCount": schedules.iter().filter(|s| !s.no("enabled")).count(),
                    "panelCount": 0, "traceCount": 0, "proactiveCardRefCount": 0, "requiresExtendedReceipt": true, "goalCount": 0,
                    "hasContinuityData": true, "skillCount": 0, "memoryBytes": 10, "profileFiles": ["AGENTS.md"], "plugins": [], "projectRefs": [],
                })
            })
            .collect();
        json!({ "bots": items, "shared": { "projects": { "items": [] }, "vault": { "count": 0 }, "wiki": { "pageCount": 0 }, "groupChats": { "count": 0 } } })
    }

    fn node_name(&self) -> String {
        "Source Node".into()
    }

    fn server_id(&self) -> String {
        "host-source".into()
    }

    fn has_bot(&self, bot_id: &str) -> bool {
        self.bots.lock().contains_key(bot_id)
    }

    fn bot_has_continuity_data(&self, _bot_id: &str) -> bool {
        true
    }

    fn export_bot(&self, bot_id: &str, _host: &Value, prior: &Value, _options: &ExportOptions) -> Result<Exported> {
        let mut payload = self.bots.lock().get(bot_id).cloned().ok_or_else(|| Error::new("No such bot."))?;
        for chat in payload.at_mut_list("chats") {
            for schedule in chat.at_mut_list("schedules") {
                let id = schedule.text("id").unwrap_or("").to_owned();
                let was =
                    prior.as_array().and_then(|list| list.iter().find(|entry| entry.text("scheduleId") == Some(id.as_str()))).map(|entry| !entry.no("enabled"));
                let current = !schedule.no("enabled");
                schedule.put("originalEnabled", was.unwrap_or(current));
                schedule.put("enabled", false);
            }
        }
        let manifest = compute_bundle_manifest(&payload);
        let number = self.exports.fetch_add(1, Ordering::SeqCst) + 1;
        let edit = self.edit_after_export.lock().take_if(|(after, _, _)| *after == number);
        if let Some((_, bot, text)) = edit {
            self.say(&bot, &text);
        }
        Ok(Exported { payload, manifest, frame_blob_sources: HashMap::new() })
    }

    fn disable_routines(&self, bot_id: &str) -> Value {
        let mut prior = Vec::new();
        if let Some(bundle) = self.bots.lock().get_mut(bot_id) {
            for chat in bundle.at_mut_list("chats") {
                let chat_id = chat.text("id").unwrap_or("").to_owned();
                for schedule in chat.at_mut_list("schedules") {
                    prior.push(json!({ "chatId": chat_id, "scheduleId": schedule.at("id").clone(), "enabled": !schedule.no("enabled") }));
                    schedule.put("enabled", false);
                }
            }
        }
        Value::Array(prior)
    }

    fn restore_routines(&self, prior: &Value) {
        let mut bots = self.bots.lock();
        for entry in prior.as_array().into_iter().flatten() {
            for bundle in bots.values_mut() {
                for chat in bundle.at_mut_list("chats") {
                    for schedule in chat.at_mut_list("schedules") {
                        if schedule.at("id") == entry.at("scheduleId") {
                            schedule.put("enabled", entry.at("enabled").clone());
                        }
                    }
                }
            }
        }
    }

    async fn remove_bot(&self, bot_id: &str) -> Result<bool> {
        {
            let mut refuse = self.refuse_remove.lock();
            if *refuse > 0 {
                *refuse -= 1;
                return Err(Error::new("Wait for this bot's chats to finish."));
            }
        }
        if let Some(target) = self.target.lock().as_ref()
            && !target.has_bot(bot_id)
        {
            self.violations.lock().push(format!("{bot_id} was removed before the destination held it"));
        }
        let had = self.bots.lock().remove(bot_id).is_some();
        self.removed.lock().push(bot_id.to_owned());
        if *self.hang_after_remove.lock() {
            std::future::pending::<()>().await;
        }
        Ok(had)
    }

    fn keep_bot(&self, _bot_id: &str) {}

    fn goal_dir(&self, goal_id: &str) -> Result<PathBuf> {
        Ok(self.dir.join("goals").join(goal_id))
    }

    fn assert_no_symlinks(&self, _path: &Path) -> Result<()> {
        Ok(())
    }

    fn find_job(&self, id: &str) -> Option<Value> {
        self.jobs.lock().iter().find(|job| job.text("id") == Some(id)).cloned()
    }

    fn resumable_job(&self) -> Option<Value> {
        self.jobs.lock().iter().rev().find(|job| matches!(job.text("status"), Some("failed" | "paused" | "running"))).cloned()
    }

    fn save_job(&self, job: &Value) {
        let mut jobs = self.jobs.lock();
        match jobs.iter_mut().find(|known| known.text("id") == job.text("id")) {
            Some(known) => *known = job.clone(),
            None => jobs.push(job.clone()),
        }
    }

    fn node_host_view(&self) -> Value {
        json!({ "enabled": !self.node_host.lock().is_empty() })
    }

    fn setup_node_host(&self, name: &str) {
        self.node_host.lock().push(name.to_owned());
    }

    fn share_project(&self, _project_id: &str) -> Result<()> {
        Ok(())
    }

    fn flush_save(&self) {}

    fn export_state_json(&self) -> Option<String> {
        Some(js::stringify(&json!({ "bots": self.bots.lock().values().cloned().collect::<Vec<_>>() })))
    }

    fn onboarded(&self) -> bool {
        true
    }

    fn bot_count(&self) -> usize {
        self.bots.lock().len()
    }

    fn chat_count(&self) -> usize {
        self.bots.lock().len()
    }

    fn active_turns(&self) -> usize {
        *self.active_turns.lock()
    }

    fn restore_workspace(&self, snapshot_dir: &Path, unreachable_bots: &[String], _snapshot_id: &str) -> Result<Restored> {
        let text = std::fs::read_to_string(snapshot_dir.join("workspace.json")).map_err(|error| Error::system(error.to_string()))?;
        let saved: Value = serde_json::from_str(&text).map_err(|error| Error::new(error.to_string()))?;
        let mut bots = self.bots.lock();
        bots.clear();
        let mut paused = Vec::new();
        for mut bundle in saved.list("bots").iter().cloned() {
            let id = bundle.at("bot").text("id").unwrap_or("").to_owned();
            if unreachable_bots.contains(&id) {
                for chat in bundle.at_mut_list("chats") {
                    for schedule in chat.at_mut_list("schedules") {
                        if !schedule.no("enabled") {
                            schedule.put("enabled", false);
                            paused.push(json!({ "botId": id, "routineName": schedule.at("name").clone() }));
                        }
                    }
                }
            }
            bots.insert(id, bundle);
        }
        Ok(Restored { bots: bots.len(), chats: bots.len(), node_host: json!({}), paused_to_prevent_dupes: paused })
    }
}

/// The other computer for real: a receiver on an in-memory destination, with a fault at one call.
pub struct Net {
    pub live: Arc<Live>,
    pub mem: Mem,
    pub receiver: Mutex<Arc<Receiver<Mem>>>,
    pub calls: AtomicUsize,
    pub fault: Mutex<Option<(usize, Fault)>>,
    pub log: Mutex<Vec<String>>,
    pub sent: Mutex<Vec<Value>>,
    pub peer: String,
    pub hidden: Mutex<bool>,
    /// What `Fault::Tamper` changes in the receipt: the field, and its new value (`None` removes it).
    pub tamper: Mutex<(String, Option<Value>)>,
    /// Also leaves the receipt out of the answer to the commit.
    pub strip_commit: Mutex<bool>,
    /// Told the operation after the destination answered it.
    pub after_call: Mutex<Option<AfterCall>>,
    /// The call whose answer is lost on the way back, after the destination did the work.
    pub lose_answer_at: Mutex<Option<usize>>,
}

fn key_is_receipt_gone(tamper: &(String, Option<Value>)) -> bool {
    tamper.0 == "verification" && tamper.1.is_none()
}

impl Net {
    pub fn new(dir: &Path, live: Arc<Live>) -> Self {
        let mem = Mem::new(dir);
        *live.target.lock() = Some(mem.clone());
        Self {
            live,
            mem: mem.clone(),
            receiver: Mutex::new(Arc::new(Receiver::new(mem))),
            calls: AtomicUsize::new(0),
            fault: Mutex::new(None),
            log: Mutex::new(Vec::new()),
            sent: Mutex::new(Vec::new()),
            peer: "host-source".into(),
            hidden: Mutex::new(false),
            tamper: Mutex::new(("contentSha256".into(), Some(json!("tampered")))),
            strip_commit: Mutex::new(false),
            after_call: Mutex::new(None),
            lose_answer_at: Mutex::new(None),
        }
    }

    /// Which call fails, counted from 0 over the life of this value.
    pub fn fail_at(&self, call: usize, fault: Fault) {
        *self.fault.lock() = Some((call, fault));
    }

    pub fn clear(&self) {
        *self.fault.lock() = None;
    }

    pub fn restart(&self) {
        *self.receiver.lock() = Arc::new(Receiver::new(self.mem.clone()));
    }

    pub fn count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    /// Checks the rules that must hold at every call: routines on one computer only, and activation only
    /// once the original is gone.
    fn watch(&self, operation: &str, payload: &Value) {
        let live = self.live.bots.lock();
        let there = self.mem.state.lock();
        for (id, bundle) in live.iter() {
            if let Some(other) = there.bundles.get(id)
                && routines_on(bundle) > 0
                && routines_on(other) > 0
            {
                self.live.violations.lock().push(format!("{id} has routines on at both computers (at {operation})"));
            }
            if operation == "migrate.activate" && payload.text("transferId").is_some_and(|transfer| transfer.ends_with(id.as_str())) {
                self.live.violations.lock().push(format!("{id} was activated while it was still here"));
            }
        }
    }
}

#[async_trait]
impl Remote for Net {
    fn available(&self) -> bool {
        true
    }

    async fn hosts(&self) -> Result<Vec<RemoteHost>> {
        if *self.hidden.lock() { Ok(Vec::new()) } else { Ok(vec![RemoteHost { server_id: "host-target".into(), pin: Some("pin".into()) }]) }
    }

    async fn capable_hosts(&self) -> Result<Vec<Value>> {
        Ok(vec![
            json!({ "serverId": "host-target", "name": "Target Mac", "role": "standard", "online": true, "unavailable": false, "migrationReceiptVersion": 2, "capabilities": ["continuity-v1"], "bots": [] }),
        ])
    }

    async fn call(&self, _server: &str, operation: &str, payload: Value, _pin: Option<&str>) -> Result<Value> {
        let at = self.calls.fetch_add(1, Ordering::SeqCst);
        self.log.lock().push(operation.to_owned());
        self.sent.lock().push(json!({ "op": operation, "p": payload.clone() }));
        let fault = self.fault.lock().filter(|(call, _)| *call == at).map(|(_, fault)| fault);
        match fault {
            Some(Fault::Offline) => return Err(Error::coded(OFFLINE_CODE, "The computer or profile service is temporarily unreachable.")),
            Some(Fault::Error) => return Err(Error::new("The destination said no.")),
            Some(Fault::Hang) => std::future::pending::<()>().await,
            Some(Fault::Restart) => self.restart(),
            _ => {}
        }
        self.watch(operation, &payload);
        let receiver = self.receiver.lock().clone();
        let answer = receiver.receive(&self.peer, operation, &payload).await;
        self.watch(operation, &payload);
        if let Some(after) = self.after_call.lock().as_ref() {
            after(operation);
        }
        if answer.is_ok() && *self.lose_answer_at.lock() == Some(at) {
            return Err(Error::coded(OFFLINE_CODE, "The answer never came."));
        }
        let mut answer = answer?;
        if operation == "migrate.commit" && *self.strip_commit.lock() {
            answer.as_object_mut().map(|fields| fields.shift_remove("verification"));
        }
        if fault == Some(Fault::Tamper) && operation == "migrate.verify" {
            let (key, value) = self.tamper.lock().clone();
            match value {
                Some(value) => answer.at_mut_field("verification").put(&key, value),
                None => {
                    answer.at_mut_field("verification").as_object_mut().map(|fields| fields.shift_remove(&key));
                }
            }
        }
        if fault == Some(Fault::Tamper) && operation == "migrate.verify" && key_is_receipt_gone(&self.tamper.lock()) {
            answer.as_object_mut().map(|fields| fields.shift_remove("verification"));
        }
        Ok(answer)
    }
}

pub trait FieldMut {
    fn at_mut_field(&mut self, key: &str) -> &mut Value;
}

impl FieldMut for Value {
    fn at_mut_field(&mut self, key: &str) -> &mut Value {
        &mut self[key]
    }
}
