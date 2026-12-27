//! The memory passes: `consolidate` turns what the owner said into daily notes and bank entries, and
//! `bank-curate` keeps the bank, MEMORY.md and the daily logs within their budgets (`upkeep-memory.mjs`).
//!
//! Neither pass asks a model. They read the files of `bk-memory` and give a change set; nothing is
//! written here except by staging.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, LazyLock},
};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::{Workspace, aside};
use bk_learning::text::{READ_OF_A_RUN, RULE};
use bk_memory::{
    access::{Suppression, build_forgotten_suppression_index, is_daily_entry_suppressed},
    files::{new_bank_id, read_all_bank_entries, read_bot_daily_entries, read_erase_key_if_present},
    ground::Ground,
    guard::{BANK_KINDS, ENTRY_MAX, GuardOptions, continuity_guard, continuity_text_hash, is_bot_id, normalize_continuity_text},
    live::Live,
    memory::Memory,
    tier::collect_erased_hashes,
};
use fancy_regex::Regex;

use crate::{
    jsre::{re, test},
    links::Links,
    runner::Upkeep,
};

mod consolidate;
mod curate;
mod evidence;

pub use consolidate::Consolidate;
pub use curate::BankCurate;
use evidence::{holds_up, lasting_sentences};
pub(crate) use evidence::{owner_lines, owner_typed};

/// How many candidates one run takes from the chats.
const MAX_CHAT_CANDIDATES_PER_RUN: usize = 12;
/// A daily log is kept this long once its notes are in the bank.
pub const DAILY_RETAIN_CONSOLIDATED_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// And this long when they are not.
pub const DAILY_RETAIN_MAX_MS: i64 = 180 * 24 * 60 * 60 * 1000;

static OPINION: LazyLock<Regex> = LazyLock::new(|| re(r"\b(prefer|prefers|preferring|likes?|loves?|hates?|dislikes?|favorite|favourite|rather)\b", "i"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| re(r"\s+", ""));

/// Both passes, for the host to register.
pub fn passes() -> Vec<Arc<dyn crate::passes::Pass>> {
    vec![Arc::new(Consolidate), Arc::new(BankCurate)]
}

/// What the passes read: the workspace as memory sees it, and what upkeep knows.
pub(crate) struct Env<'a> {
    pub ground: &'a dyn Ground,
    pub state: &'a bk_state::State,
    pub upkeep: &'a Upkeep,
    pub links: &'a Links,
    pub cursors: &'a Map,
}

impl Env<'_> {
    /// The folder of the workspace, for a pass that reads the files of memory. There can be hundreds of them, so nobody may
    /// wait for that: a pass that needs them works [`with_copy`].
    pub(crate) fn dir(&self) -> PathBuf {
        debug_assert!(!bk_state::Store::is_held(), "a pass reads files while the state is held: give it a copy");
        self.ground.dir().to_path_buf()
    }

    /// `ws.learningPolicy?.enabled`.
    pub(crate) fn policy_on(&self) -> bool {
        self.links.policy.enabled()
    }

    /// The hash keys an erased text may have been written under: the host's and the key file's.
    pub(crate) fn erase_keys(&self) -> Vec<String> {
        let mut keys = vec![self.ground.host_id().to_owned()];
        let file = read_erase_key_if_present(&self.dir());
        if !file.is_empty() && !keys.contains(&file) {
            keys.push(file);
        }
        keys
    }

    pub(crate) fn is_erased(&self, text: &str, erased: &HashSet<String>) -> bool {
        if erased.is_empty() || text.is_empty() {
            return false;
        }
        self.erase_keys().iter().any(|key| erased.contains(&continuity_text_hash(text, key)))
    }

    pub(crate) fn erased_hashes(&self) -> HashSet<String> {
        collect_erased_hashes(&self.dir(), self.ground.host_id(), "")
    }

    pub(crate) fn guard_ok(&self, candidate: &Value, forbid_sensitive: bool) -> bool {
        continuity_guard(candidate, &GuardOptions { ground: Some(self.ground), forbid_sensitive, ..GuardOptions::default() }).is_ok()
    }
}

/// Runs `work` on the state as it is now, as memory sees it. It reads the files of memory, so not on a thread that answers.
#[track_caller]
pub(crate) fn with_env<T>(upkeep: &Arc<Upkeep>, work: impl FnOnce(&Env) -> Result<T>) -> Result<T> {
    let ws: Arc<Workspace> = upkeep.workspace()?;
    let cursors = upkeep.saved.lock().chat_cursors.clone();
    let state = ws.snapshot();
    let live = Live::new(&ws, &state);
    let env = Env { ground: &live, state: &state, upkeep, links: &upkeep.links, cursors: &cursors };
    aside(|| work(&env))
}

/// The state as it was a moment ago, for a pass that reads the files of memory or a long history.
pub(crate) struct Past {
    ws: Arc<Workspace>,
    state: bk_state::State,
    cursors: Map,
}

impl Past {
    /// How everything is now. The state must not be held.
    pub(crate) fn of(upkeep: &Arc<Upkeep>) -> Result<Self> {
        let ws = upkeep.workspace()?;
        let cursors = upkeep.saved.lock().chat_cursors.clone();
        let state = aside(|| ws.store().copy(&READ_OF_A_RUN));
        Ok(Self { ws, state, cursors })
    }

    /// Runs `work` as memory sees it. Nobody waits.
    pub(crate) fn env<T>(&self, upkeep: &Arc<Upkeep>, work: impl FnOnce(&Env) -> T) -> T {
        let live = Live::new(&self.ws, &self.state);
        aside(|| work(&Env { ground: &live, state: &self.state, upkeep, links: &upkeep.links, cursors: &self.cursors }))
    }
}

/// Runs `work` on a copy of the state, as memory sees it: [`with_env`] for a pass that takes its time.
pub(crate) fn with_copy<T>(upkeep: &Arc<Upkeep>, work: impl FnOnce(&Env) -> Result<T>) -> Result<T> {
    Past::of(upkeep)?.env(upkeep, work)
}

pub(crate) fn valid_bot(bot_id: Option<&str>) -> Option<&str> {
    bot_id.filter(|id| is_bot_id(id))
}

/// `Number.isInteger(value)` of a JSON number.
fn integer(value: &Value) -> Option<String> {
    let number = value.as_f64().filter(|number| number.is_finite() && number.fract() == 0.0)?;
    Some(js::number(number))
}

/// What the bank holds, by kind and all together.
pub(crate) struct Bank {
    pub all: Vec<Value>,
    pub by_kind: HashMap<&'static str, Vec<Value>>,
}

pub(crate) fn bank_entries(env: &Env) -> Bank {
    let all = read_all_bank_entries(&env.dir());
    let mut by_kind: HashMap<&'static str, Vec<Value>> = BANK_KINDS.iter().map(|kind| (*kind, Vec::new())).collect();
    for rec in &all {
        if let Some(list) = rec.text("kind").and_then(|kind| BANK_KINDS.iter().find(|known| **known == kind)).and_then(|kind| by_kind.get_mut(kind)) {
            list.push(rec.clone());
        }
    }
    Bank { all, by_kind }
}

fn live_text(rec: &Value) -> Option<&str> {
    rec.text("text").filter(|text| !text.is_empty())
}

fn includes_bot(rec: &Value, bot_id: &str) -> bool {
    rec.list("bots").iter().any(|bot| bot.as_str() == Some(bot_id))
}

/// The bank without what upkeep took on its own and can no longer stand behind: that must not stand in for a fresh statement.
pub(crate) fn sound_entries(env: &Env, all_bank: &[Value]) -> Vec<Value> {
    all_bank.iter().filter(|entry| bk_base::json::truthy(entry.at("tombstone")) || holds_up(env, entry)).cloned().collect()
}

/// What of the bank a bot's notes were already taken from.
pub(crate) struct BankIndex {
    pub norms: HashSet<String>,
    pub by_daily_source: HashSet<String>,
    /// Live normal entries of another bot, by normalised text: the newest of them.
    pub other_bot: HashMap<String, Value>,
}

pub(crate) fn bank_index(all_bank: &[Value], bot_id: &str) -> BankIndex {
    let mut index = BankIndex { norms: HashSet::new(), by_daily_source: HashSet::new(), other_bot: HashMap::new() };
    for rec in all_bank {
        if !rec.is_object() || bk_base::json::truthy(rec.at("tombstone")) {
            continue;
        }
        let norm = live_text(rec).map(normalize_continuity_text).unwrap_or_default();
        if includes_bot(rec, bot_id) && !norm.is_empty() {
            index.norms.insert(norm.clone());
        } else if !norm.is_empty()
            && !bk_base::json::truthy(rec.at("supersededBy"))
            && rec.text("sensitivity") == Some("normal")
            && rec.at("bots").is_array()
            && !includes_bot(rec, bot_id)
        {
            let newer = index.other_bot.get(&norm).is_none_or(|prev| rec.number("updatedAt").unwrap_or(0.0) > prev.number("updatedAt").unwrap_or(0.0));
            if newer {
                index.other_bot.insert(norm.clone(), rec.clone());
            }
        }
        let source = rec.at("source");
        if source.text("type") == Some("derived") {
            for reference in source.list("from") {
                if let Some(reference) = reference.as_str() {
                    index.by_daily_source.insert(reference.to_owned());
                }
            }
        }
        if source.text("type") == Some("chat")
            && let (Some(chat), Some(message)) = (source.filled("chatId"), integer(source.at("message")))
        {
            index.by_daily_source.insert(format!("chat:{chat}:{message}:{norm}"));
        }
    }
    index
}

/// The key under which the bank remembers that a note was taken from a chat message.
pub(crate) fn daily_source_key(entry: &Value) -> Option<String> {
    let source = entry.at("source");
    if source.text("type") != Some("chat") {
        return None;
    }
    let (chat, message) = (source.filled("chatId")?, integer(source.at("message"))?);
    Some(format!("chat:{chat}:{message}:{}", normalize_continuity_text(entry.text("text").unwrap_or_default())))
}

pub(crate) fn is_daily_consolidated(entry: &Value, norms: &HashSet<String>, by_source: &HashSet<String>) -> bool {
    if !entry.is_object() || bk_base::json::truthy(entry.at("tombstone")) || live_text(entry).is_none() {
        return true;
    }
    if entry.text("id").is_some_and(|id| by_source.contains(id)) {
        return true;
    }
    if daily_source_key(entry).is_some_and(|key| by_source.contains(&key)) {
        return true;
    }
    norms.contains(&normalize_continuity_text(entry.text("text").unwrap_or_default()))
}

/// The kind a sentence is about (`inferMemoryKind`).
pub(crate) fn infer_memory_kind(text: &str) -> &'static str {
    let lower = text.to_lowercase();
    if test(&RULE, &lower) {
        "rule"
    } else if test(&OPINION, &lower) {
        "opinion"
    } else {
        "world"
    }
}

fn clean_sentence(raw: &str) -> String {
    let cleaned = js::trim(&SPACES.replace_all(raw, " ")).to_owned();
    if js::len(&cleaned) < 8 || js::len(&cleaned) > ENTRY_MAX { String::new() } else { cleaned }
}

fn chat_includes_bot(chat: &bk_state::Chat, bot_id: &str) -> bool {
    chat.bot_id == bot_id || chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot_id))
}

/// A sentence the owner said that is worth keeping, with where it was said.
pub(crate) struct Candidate {
    pub text: String,
    pub kind: &'static str,
    pub confidence: f64,
    pub source: Value,
    pub observed_at: i64,
}

fn set(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Lasting sentences of the owner's own words in the owner-only chats of a bot that were not looked at yet.
/// Assistant replies, what other bots, routines, tasks, workflows, panels and members wrote, task updates, quoted text
/// and tool results never count.
pub(crate) fn extract_chat_candidates(env: &Env, bot_id: &str, chat_id: Option<&str>, now: i64) -> Vec<Candidate> {
    let mut candidates = Vec::new();
    let review = env.links.hill.review_filter(env.state, bot_id);
    for chat in env.ground.chats() {
        if !chat_includes_bot(chat, bot_id) || chat_id.is_some_and(|id| chat.id != id) {
            continue;
        }
        if !bk_memory::guard::is_owner_only_chat(env.ground, chat) {
            continue;
        }
        if ["taskId", "scheduleId", "panelId", "workflowId", "temporary", "helper", "subagent", "hostDispatch", "channel"]
            .iter()
            .any(|key| set(&chat.field(key)))
        {
            continue;
        }
        let cursor = env.cursors.get(&chat.id);
        let since_time = cursor.and_then(|cursor| cursor.number("lastConsolidatedTime")).filter(|time| !time.is_nan()).unwrap_or(0.0) as i64;
        let since_index = cursor.and_then(|cursor| cursor.number("lastConsolidatedIndex")).filter(|index| !index.is_nan()).unwrap_or(0.0).max(0.0) as usize;
        let rows = chat.messages.clone();
        let total = rows.len();
        let is_new = |index: usize, time: i64| if since_time > 0 && time > 0 { time > since_time } else { index >= since_index };
        // The new messages are at the end: look from the back, then read forward.
        let mut start = total;
        while start > 0 && rows.get(start - 1).is_some_and(|message| is_new(start - 1, message.time.unwrap_or(0))) {
            start -= 1;
        }
        let reviewable = |message: &bk_state::Message| review(chat, message);
        for (offset, message) in rows.since(start).enumerate() {
            let index = start + offset;
            if message.role != "user" || !reviewable(message) {
                continue;
            }
            let time = message.time.unwrap_or(0);
            if !is_new(index, time) {
                continue;
            }
            if !owner_typed(message) {
                continue;
            }
            if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
                continue;
            }
            let other = |key: &str, allowed: &[&str]| {
                let value = message.field(key);
                set(&value) && !value.as_str().is_some_and(|text| allowed.contains(&text))
            };
            if other("sender", &["owner", "local", "me"]) || other("from", &["owner"]) {
                continue;
            }
            let run = message
                .run_id
                .as_deref()
                .and_then(|id| env.ground.run(id))
                .cloned()
                .unwrap_or_else(|| bk_state::Run { id: message.run_id.clone().unwrap_or_else(|| "msg".into()), ..bk_state::Run::default() });
            if crate::runner::bot_written(chat, &run, message, false).is_some() {
                continue;
            }
            let said = if time > 0 { time } else { now };
            let raw = message.text.clone().or_else(|| message.extra.text("content").map(str::to_owned)).unwrap_or_default();
            for sentence in lasting_sentences(&raw) {
                let text = clean_sentence(&sentence);
                if text.is_empty() {
                    continue;
                }
                candidates.push(Candidate {
                    kind: infer_memory_kind(&text),
                    text,
                    confidence: 0.9,
                    source: json!({"type": "chat", "chatId": chat.id.as_str(), "message": index, "messageTime": said, "botId": bot_id}),
                    observed_at: said,
                });
                if candidates.len() >= MAX_CHAT_CANDIDATES_PER_RUN {
                    return candidates;
                }
            }
        }
    }
    candidates
}

/// A patch of a bank entry that another bot also wants to share.
pub(crate) type Patches = HashMap<&'static str, Vec<Value>>;
pub(crate) type Adds = HashMap<&'static str, Vec<Value>>;

fn kind_key(kind: &str) -> Option<&'static str> {
    BANK_KINDS.iter().find(|known| **known == kind).copied()
}

fn share_patch(existing: &Value, bot_id: &str, now: i64) -> Value {
    let mut bots: Vec<Value> = existing.list("bots").to_vec();
    if !bots.iter().any(|bot| bot.as_str() == Some(bot_id)) {
        bots.push(bot_id.into());
    }
    // `Array.from(new Set(...))` drops repeats.
    let mut seen = HashSet::new();
    bots.retain(|bot| seen.insert(js::stringify(bot)));
    json!({"id": existing.at("id").clone(), "set": {"bots": bots, "updatedAt": now}})
}

/// Daily notes that are ready for the bank (`confidence >= 0.5`). Another bot's identical live entry gets this bot added
/// instead of a copy; weak notes stay in the daily logs.
pub(crate) fn promotable_daily_entries(env: &Env, bot_id: &str, all_bank: &[Value], erased: &HashSet<String>, now: i64) -> (Adds, Patches) {
    let index = bank_index(&sound_entries(env, all_bank), bot_id);
    let suppression = build_forgotten_suppression_index(all_bank, bot_id, Some(env.ground));
    let daily = read_bot_daily_entries(&env.dir(), bot_id, None, None);
    let (mut adds, mut patches): (Adds, Patches) = (HashMap::new(), HashMap::new());
    let mut seen = index.norms.clone();
    for note in &daily {
        if env.policy_on() && note.number("learningEpoch") != Some(env.links.policy.epoch() as f64) {
            continue;
        }
        if !note.is_object() || set(note.at("tombstone")) || live_text(note).is_none() {
            continue;
        }
        let Some(confidence) = note.at("confidence").as_f64().filter(|confidence| *confidence >= 0.5) else { continue };
        if is_daily_consolidated(note, &seen, &index.by_daily_source) || is_daily_entry_suppressed(note, Some(&suppression)) {
            continue;
        }
        let text = note.text("text").unwrap_or_default();
        if env.is_erased(text, erased) || !holds_up(env, note) {
            continue;
        }
        let kind = note.text("kind").and_then(kind_key).unwrap_or_else(|| infer_memory_kind(text));
        let meta = json!({"sensitivity": note.at("sensitivity").clone()});
        let detected = bk_memory::guard::detect_sensitive_kind(text, &meta);
        if detected.sensitive && confidence < bk_memory::guard::SENSITIVE_CONFIDENCE_MIN {
            continue;
        }
        let norm = normalize_continuity_text(text);
        let other = if !env.policy_on() && !detected.sensitive { index.other_bot.get(&norm) } else { None };
        if let Some(other) = other
            && let Some(other_kind) = other.text("kind").and_then(kind_key)
        {
            patches.entry(other_kind).or_default().push(share_patch(other, bot_id, now));
            seen.insert(norm);
            continue;
        }
        let entry = json!({
            "v": 1,
            "id": new_bank_id(bk_base::now_ms()),
            "kind": kind,
            "text": text,
            "confidence": confidence,
            "sensitivity": detected.sensitivity,
            "source": note.at("source").clone(),
            // A note someone saved on purpose stays theirs in the bank, so it is not judged like one upkeep cut out itself.
            "by": note.filled("by").unwrap_or("upkeep:consolidate"),
            "bots": [bot_id],
            "createdAt": now,
            "observedAt": note.get("observedAt").or_else(|| note.get("createdAt")).filter(|value| !value.is_null()).cloned().unwrap_or_else(|| now.into()),
            "updatedAt": now,
        });
        if !env.guard_ok(&entry, false) {
            continue;
        }
        seen.insert(norm);
        adds.entry(kind).or_default().push(entry);
    }
    (adds, patches)
}

/// The bank's own view of daily files that may go: old enough, and not holding notes that are still waiting for the bank.
pub(crate) fn prunable_daily_logs(env: &Env, bot_id: &str, all_bank: &[Value], now: i64) -> Vec<PathBuf> {
    if !is_bot_id(bot_id) {
        return Vec::new();
    }
    let dir = env.dir().join("memory").join(bot_id).join("daily");
    let Ok(meta) = std::fs::symlink_metadata(&dir) else { return Vec::new() };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Vec::new();
    }
    let index = bank_index(all_bank, bot_id);
    let suppression: Suppression = build_forgotten_suppression_index(all_bank, bot_id, Some(env.ground));
    let all_daily = read_bot_daily_entries(&env.dir(), bot_id, None, None);
    let mut files: Vec<_> = std::fs::read_dir(&dir).map(|entries| entries.flatten().collect()).unwrap_or_default();
    files.sort_by_key(std::fs::DirEntry::file_name);
    let mut prunable = Vec::new();
    for file in files {
        let Ok(kind) = file.file_type() else { continue };
        if kind.is_symlink() || !kind.is_file() {
            continue;
        }
        let name = file.file_name().to_string_lossy().into_owned();
        let Some(day) = name.strip_suffix(".jsonl").filter(|day| is_day(day)) else { continue };
        let Some(day_ms) = bk_base::time::parse(&format!("{day}T00:00:00.000Z")) else { continue };
        let age = now - day_ms;
        if age < DAILY_RETAIN_CONSOLIDATED_MS {
            continue;
        }
        let waiting = all_daily.iter().filter(|entry| entry.text("day") == Some(day)).any(|entry| {
            !set(entry.at("tombstone"))
                && entry.at("confidence").as_f64().is_some_and(|confidence| confidence >= 0.5)
                && !is_daily_consolidated(entry, &index.norms, &index.by_daily_source)
                && !is_daily_entry_suppressed(entry, Some(&suppression))
        });
        if waiting && age < DAILY_RETAIN_MAX_MS {
            continue;
        }
        prunable.push(file.path());
    }
    prunable
}

fn is_day(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10 && bytes.iter().enumerate().all(|(at, byte)| if at == 4 || at == 7 { *byte == b'-' } else { byte.is_ascii_digit() })
}

/// Reads a bot's MEMORY.md through memory's own rules (an unknown bot refuses).
pub(crate) fn read_memory(env: &Env, bot_id: &str) -> Result<String> {
    Memory { ws: env.ground, nb: &*env.links.neighbours }.read(bot_id).map_err(Error::new)
}

/// [`bk_memory::live::bring_over`], before a pass works on a copy: that one writes nothing.
pub(crate) fn bring_over(upkeep: &Upkeep, bot_id: &str) -> Result<()> {
    let ws = upkeep.workspace()?;
    aside(|| bk_memory::live::bring_over(&ws, bot_id)).map_err(Error::new)
}

/// A target that appends lines to a file.
pub(crate) fn append_target(path: String, entries: Vec<Value>) -> Value {
    json!({"path": path, "op": "jsonl-append", "ops": {"append": entries}})
}
