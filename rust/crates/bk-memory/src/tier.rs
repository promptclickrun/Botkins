//! The tiered store of personal memory: daily logs of a bot, the owner's typed bank and the people
//! pages; one-time migration of the old `MEMORY.md`; saving with supersede chains; forgetting and
//! undoing it. Follows the first two thirds of `memory-tier.mjs`. Files keep the names, formats and
//! order of writes the JavaScript host uses.

use std::{collections::HashSet, fs, path::Path};

use bk_base::{Json, JsonMut, Map, Value, js, json::json, time};
use bk_state::Doc as _;

use crate::{
    access::{
        Joining, bots_able_to_see_entry, build_forgotten_suppression_index, can_bot_mutate_entry, can_bot_see_entry, can_grant_co_ownership,
        is_daily_entry_suppressed,
    },
    files::{
        Failure, Named, bot_daily_path, bot_memory_dir, bot_profile_file_path, is_day, is_person_slug, is_safe_path, list_memory_bot_ids, make_dirs,
        migrated_marker_path, new_bank_id, new_daily_id, new_person_id, owner_bank_path, owner_people_dir, owner_people_index_path, owner_person_path,
        person_slug_of, premigration_dir, read_all_bank_entries, read_all_named_entries, read_bot_daily_entries, read_erase_key_if_present, read_jsonl_file,
        read_people_index, replace_file, safe_bank_kind, safe_bot_id, utc_day_string, write_jsonl_file,
    },
    ground::{FtsDoc, Ground},
    guard::{
        BANK_KINDS, ENTRY_MAX, GuardOptions, SENSITIVE_CONFIDENCE_MIN, caps, continuity_guard, continuity_text_hash, detect_sensitive_kind,
        normalize_continuity_text, sha256_hex, validate_entry_schema,
    },
    hill::{RULE, bot_written},
    jsre::test,
    val::{finite, finite_at, flat_line, greater, is_live_entry, list_has, map_of, str_at, strings_at, text_of},
};

/// A bank entry at or above this confidence goes in the always-seen view.
pub const HOT_CONFIDENCE_MIN: f64 = 0.7;
/// Below this confidence a fact goes in the daily log, never the bank.
pub const BANK_CONFIDENCE_MIN: f64 = 0.5;
/// How long a forgotten entry can be restored.
pub const FORGET_UNDO_WINDOW_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How long a daily log is kept.
pub const DAILY_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// How long an unconsolidated daily log is kept.
pub const DAILY_UNCONSOLIDATED_MAX_MS: i64 = 180 * 24 * 60 * 60 * 1000;
/// What the link names when the store is there.
pub const CONTINUITY_CAPABILITY: &str = "continuity-v1";

/// The words of the guard, when it refuses an entry: its detail, or the reason after this lead.
pub fn guard_error(lead: &str, guarded: &crate::guard::Guarded) -> Failure {
    guarded.refusal(lead)
}

// ── Erased text ──

/// Every `textHash` of an erased entry in the bank, people and groups, plus the hashes of the text
/// of one that still has it.
pub fn collect_erased_hashes(dir: &Path, host_key: &str, fallback_key: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    let mut add = |entry: &Value| {
        if entry.at("tombstone").text("reason") != Some("erased") {
            return;
        }
        if let Some(hash) = str_at(entry, "textHash").filter(|h| !h.is_empty()) {
            set.insert(hash.to_owned());
        }
        if let Some(text) = str_at(entry, "text").filter(|t| !t.is_empty()) {
            set.insert(continuity_text_hash(text, host_key));
            if fallback_key != host_key {
                set.insert(continuity_text_hash(text, fallback_key));
            }
        }
    };
    for entry in read_all_bank_entries(dir) {
        add(&entry);
    }
    for store in ["people", "groups"] {
        for Named { entry, .. } in read_all_named_entries(dir, store) {
            add(&entry);
        }
    }
    set
}

/// Whether a text was erased, under any key it could have been hashed with.
pub fn matches_erased_text(text: &str, erased: &HashSet<String>, host_key: &str, fallback_key: &str) -> bool {
    if erased.is_empty() || js::trim(text).is_empty() {
        return false;
    }
    if erased.contains(&continuity_text_hash(text, host_key)) {
        return true;
    }
    if fallback_key != host_key && erased.contains(&continuity_text_hash(text, fallback_key)) {
        return true;
    }
    !host_key.is_empty() && erased.contains(&continuity_text_hash(text, ""))
}

/// Whether the text was erased, with the keys of this host.
pub fn is_erased_here(ws: &dyn Ground, text: &str) -> bool {
    let host_key = read_erase_key_if_present(ws.dir());
    let fallback = ws.host_id();
    let erased = collect_erased_hashes(ws.dir(), &host_key, fallback);
    matches_erased_text(text, &erased, &host_key, fallback)
}

// ── The search index ──

/// An entry as a document of the full-text index.
pub fn to_fts_doc(entry: &Value, store: &str, bot_id: &str, day: &str) -> FtsDoc {
    let daily = store == "daily";
    let created = finite_at(entry, "createdAt");
    let bots = match entry.get("bots") {
        Some(Value::Array(bots)) => bots.clone(),
        _ if !bot_id.is_empty() => vec![Value::String(bot_id.to_owned())],
        _ => Vec::new(),
    };
    FtsDoc {
        entry_id: str_at(entry, "id").unwrap_or_default().to_owned(),
        store: store.to_owned(),
        kind: str_at(entry, "kind").unwrap_or_default().to_owned(),
        bot_id: if daily { bot_id.to_owned() } else { String::new() },
        bots,
        sensitivity: str_at(entry, "sensitivity").unwrap_or("normal").to_owned(),
        confidence: finite_at(entry, "confidence").unwrap_or(0.8),
        created_at: created.unwrap_or(0.0) as i64,
        updated_at: finite_at(entry, "updatedAt").or_else(|| Some(js::to_number(entry.at("createdAt"))).filter(|n| !n.is_nan())).unwrap_or(0.0) as i64,
        day: if daily { if day.is_empty() { utc_day_string(created.map_or_else(time::now_ms, |c| c as i64)) } else { day.to_owned() } } else { String::new() },
        body: str_at(entry, "text").unwrap_or_default().to_owned(),
    }
}

fn index_upsert(ws: &dyn Ground, doc: &FtsDoc) {
    if let Some(index) = ws.index() {
        index.upsert(doc);
    }
}

fn index_delete(ws: &dyn Ground, entry_id: &str) {
    if let Some(index) = ws.index() {
        index.delete(entry_id);
    }
}

/// Puts the log lines of these bots in the index again, or takes them out when something hides them.
pub fn sync_daily_fts(ws: &dyn Ground, bot_ids: &[String], all_bank: Option<&[Value]>) {
    let Some(index) = ws.index() else { return };
    let owned;
    let bank = match all_bank {
        Some(bank) => bank,
        None => {
            owned = read_all_bank_entries(ws.dir());
            &owned
        }
    };
    for bot_id in bot_ids {
        if !crate::guard::is_bot_id(bot_id) {
            continue;
        }
        let suppression = build_forgotten_suppression_index(bank, bot_id, Some(ws));
        for entry in read_bot_daily_entries(ws.dir(), bot_id, None, None) {
            if is_live_entry(&entry) && !is_daily_entry_suppressed(&entry, Some(&suppression)) {
                index.upsert(&to_fts_doc(&entry, "daily", bot_id, str_at(&entry, "day").unwrap_or_default()));
            } else {
                index.delete(str_at(&entry, "id").unwrap_or_default());
            }
        }
    }
}

// ── Migration of the old files ──

/// Keeps untouched copies of the files migration reads in `memory/<botId>/.premigration/v1/`.
pub fn ensure_premigration_backup(ws: &dyn Ground, bot_id: &str, memory_file: Option<&Path>) -> Result<bool, Failure> {
    let id = safe_bot_id(bot_id)?;
    let backup = premigration_dir(ws.dir(), id)?;
    if backup.exists() {
        return Ok(false);
    }
    make_dirs(&backup, None).map_err(|e| e.to_string())?;
    if let Some(file) = memory_file.filter(|f| f.exists()) {
        let _ = fs::copy(file, backup.join("MEMORY.md"));
    }
    for file in crate::profile_files::PROFILE_FILES {
        let src = bot_profile_file_path(ws.dir(), id, file);
        if src.exists() {
            let _ = fs::copy(&src, backup.join(file));
        }
    }
    let config = ws
        .settings()
        .at("proactive")
        .at("bots")
        .get(id)
        .filter(|v| !v.is_null())
        .cloned()
        .or_else(|| ws.bot(id).map(|bot| bot.field("proactive")).filter(|v| !v.is_null()));
    if let Some(config) = config.filter(Value::is_object) {
        let _ = fs::write(backup.join("proactive.json"), js::stringify_indented(&config, 2) + "\n");
    }
    Ok(true)
}

struct Line {
    line: usize,
    text: String,
}

fn bullet_lines(raw: &str) -> Vec<Line> {
    let mut out = Vec::new();
    for (i, line) in crate::guard::split_lines(raw).into_iter().enumerate() {
        let trimmed = js::trim(line);
        let Some(rest) = trimmed.strip_prefix("- ") else { continue };
        let text = js::trim(rest);
        if !text.is_empty() {
            out.push(Line { line: i + 1, text: text.to_owned() });
        }
    }
    out
}

fn user_profile_lines(raw: &str) -> Vec<Line> {
    let mut out = Vec::new();
    for (i, line) in crate::guard::split_lines(raw).into_iter().enumerate() {
        let trimmed = js::trim(line);
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("<!--") {
            continue;
        }
        let text = js::trim(trimmed.strip_prefix("- ").unwrap_or(trimmed));
        if !text.is_empty() {
            out.push(Line { line: i + 1, text: text.to_owned() });
        }
    }
    out
}

/// What migration did.
#[derive(Clone, Debug)]
pub struct Migration {
    pub migrated: bool,
    pub already_migrated: bool,
    pub marker: Value,
}

impl Migration {
    /// As the JavaScript answers it.
    pub fn to_value(&self) -> Value {
        json!({"migrated": self.migrated, "alreadyMigrated": self.already_migrated, "marker": self.marker})
    }
}

/// The one-time import (§8) of `MEMORY.md` and `USER.md` into the owner's bank. It backs up the
/// originals first, skips what was erased or is already there, and writes `.migrated.json` last, so
/// a crash in between repeats safely.
pub fn migrate_bot_phase2(ws: &dyn Ground, bot_id: &str, memory_file: Option<&Path>, now: i64) -> Result<Migration, Failure> {
    let id = safe_bot_id(bot_id)?;
    let marker_path = migrated_marker_path(ws.dir(), id)?;
    if marker_path.exists()
        && let Ok(raw) = fs::read_to_string(&marker_path)
        && let Ok(marker) = serde_json::from_str::<Value>(&raw)
        && marker.is_object()
        && js::to_number(marker.at("version")) >= 1.0
    {
        return Ok(Migration { migrated: false, already_migrated: true, marker });
    }
    ensure_premigration_backup(ws, id, memory_file)?;
    let memory_raw = match memory_file.filter(|f| f.exists()) {
        Some(file) => fs::read_to_string(file).map_err(|e| e.to_string())?,
        None => String::new(),
    };
    let user_path = bot_profile_file_path(ws.dir(), id, "USER.md");
    let user_raw = if user_path.exists() { fs::read_to_string(&user_path).map_err(|e| e.to_string())? } else { String::new() };
    let host_key = read_erase_key_if_present(ws.dir());
    let fallback = ws.host_id();
    let erased = collect_erased_hashes(ws.dir(), &host_key, fallback);

    let mut by_kind: Vec<(&str, Vec<Value>)> = Vec::new();
    let mut legacy_keys: HashSet<String> = HashSet::new();
    let mut norms_of_bot: HashSet<String> = HashSet::new();
    for kind in BANK_KINDS {
        let recs = read_jsonl_file(&owner_bank_path(ws.dir(), kind)?);
        for r in &recs {
            if let Some(key) = str_at(r, "legacyKey").filter(|k| !k.is_empty()) {
                legacy_keys.insert(key.to_owned());
            }
            if list_has(r, "bots", id) && str_at(r, "text").is_some_and(|t| !t.is_empty()) && !js_truthy(r, "supersededBy") {
                norms_of_bot.insert(normalize_continuity_text(text_field(r)));
            }
        }
        by_kind.push((kind, recs));
    }
    let (mut memory_count, mut user_count, mut skipped) = (0u32, 0u32, 0u32);
    let mut dirty: Vec<&str> = Vec::new();
    let mut added: Vec<FtsDoc> = Vec::new();

    let items =
        bullet_lines(&memory_raw).into_iter().map(|l| (l, "MEMORY.md", false)).chain(user_profile_lines(&user_raw).into_iter().map(|l| (l, "USER.md", true)));
    for (item, file, is_user) in items {
        let clean = js::trim(js::head(&item.text.replace("\r\n", " ").replace('\n', " "), ENTRY_MAX)).to_owned();
        if clean.is_empty() {
            continue;
        }
        let norm = normalize_continuity_text(&clean);
        let legacy_key = sha256_hex(&format!("{id}\0{}{norm}", if is_user { "USER.md\0" } else { "" }));
        if legacy_keys.contains(&legacy_key) || norms_of_bot.contains(&norm) || matches_erased_text(&clean, &erased, &host_key, fallback) {
            skipped += 1;
            continue;
        }
        let kind = if is_user {
            "world"
        } else if test(&RULE, &clean.to_lowercase()) {
            "rule"
        } else {
            "world"
        };
        let detected = detect_sensitive_kind(&clean, &Value::Null);
        let confidence = if detected.sensitive { 0.9 } else { 0.8 };
        let entry = json!({
            "v": 1, "id": new_bank_id(now), "kind": kind, "text": clean, "confidence": confidence, "sensitivity": detected.sensitivity,
            "source": {"type": "legacy", "file": file, "line": item.line, "botId": id},
            "by": "migration", "bots": [id], "createdAt": now, "observedAt": now, "updatedAt": now, "legacyKey": legacy_key
        });
        if !continuity_guard(&entry, &GuardOptions { ground: Some(ws), ..GuardOptions::default() }).is_ok() {
            skipped += 1;
            continue;
        }
        let Some((_, list)) = by_kind.iter_mut().find(|(k, _)| *k == kind) else { continue };
        let live = list.iter().filter(|r| !js_truthy(r, "tombstone") && !js_truthy(r, "supersededBy")).count();
        let cap = if kind == "reflection" { caps::BANK_REFLECTION_ENTRIES } else { caps::BANK_ENTRIES };
        if live >= cap {
            skipped += 1;
            continue;
        }
        added.push(to_fts_doc(&entry, "bank", "", ""));
        list.push(entry);
        if !dirty.contains(&kind) {
            dirty.push(kind);
        }
        legacy_keys.insert(legacy_key);
        norms_of_bot.insert(norm);
        if is_user {
            user_count += 1;
        } else {
            memory_count += 1;
        }
    }
    for kind in dirty {
        if let Some((_, list)) = by_kind.iter().find(|(k, _)| *k == kind) {
            write_jsonl_file(&owner_bank_path(ws.dir(), kind)?, list)?;
        }
    }
    if let Some(index) = ws.index() {
        for doc in &added {
            index.upsert(doc);
        }
    }
    let marker = json!({
        "version": 1, "at": now, "memoryHash": sha256_hex(&memory_raw), "userHash": sha256_hex(&user_raw),
        "counts": {"memory": memory_count, "user": user_count, "skipped": skipped}
    });
    make_dirs(&bot_memory_dir(ws.dir(), id)?, None).map_err(|e| e.to_string())?;
    replace_file(&marker_path, (js::stringify_indented(&marker, 2) + "\n").as_bytes(), None).map_err(|e| e.to_string())?;
    Ok(Migration { migrated: true, already_migrated: false, marker })
}

fn js_truthy(record: &Value, key: &str) -> bool {
    bk_base::json::truthy(record.at(key))
}

fn text_field(record: &Value) -> &str {
    str_at(record, "text").unwrap_or_default()
}

// ── The message a memory came from ──

/// The message a save is tied to.
#[derive(Clone, Debug, Default)]
pub struct OwnerSource {
    pub matched: bool,
    pub rejected: bool,
    pub source: Option<Value>,
}

/// The latest message of the owner's in a chat, for the source of a save (§4.2). A turn a bot or an
/// outside agent wrote the message for has none: that is refused rather than falling back to an
/// older line of the owner's.
pub fn resolve_active_owner_message_source(ws: &dyn Ground, chat: &bk_state::Chat, bot_id: &str, run: Option<&bk_state::Run>) -> Result<OwnerSource, Failure> {
    let id = safe_bot_id(bot_id)?;
    let messages = &chat.messages;
    let is_owner_user_message = |msg: &bk_state::Message| -> bool {
        if msg.role != "user" {
            return false;
        }
        let author = msg.field("author");
        if let Some(member) = author.text("memberId").filter(|m| !m.is_empty())
            && member != "owner"
        {
            return false;
        }
        let msg_run: bk_state::Run = match msg.run_id.as_deref().filter(|r| !r.is_empty()).and_then(|r| ws.run(r)).or(run) {
            Some(run) => run.clone(),
            None => bk_state::Run::from_map(Map::from_iter([("id".to_owned(), Value::String(msg.run_id.clone().unwrap_or_else(|| "live".to_owned())))])),
        };
        let proactive = bk_bool(msg_run.field("recovery").at("proactiveCheck"));
        bot_written(Some(chat), Some(&msg_run), Some(msg), proactive).is_none()
    };
    let source_of = |index: usize, msg: &bk_state::Message, run_id: Option<&str>| -> Value {
        let mut source = json!({"type": "chat", "chatId": chat.id, "message": index});
        if let Some(time) = msg.time {
            source.put("messageTime", time);
        }
        source.put("botId", id);
        if let Some(run_id) = run_id {
            source.put("runId", run_id);
        }
        source
    };
    if let Some(run) = run.filter(|r| !r.id.is_empty()) {
        if messages.iter().any(|m| m.role == "user" && m.run_id.as_deref() == Some(&run.id) && bk_base::json::truthy(&m.field("from"))) {
            return Ok(OwnerSource { matched: false, rejected: true, source: None });
        }
        for (i, msg) in messages.iter().enumerate().rev() {
            if msg.run_id.as_deref() == Some(&run.id) && is_owner_user_message(msg) {
                return Ok(OwnerSource { matched: true, rejected: false, source: Some(source_of(i, msg, Some(&run.id))) });
            }
        }
    }
    for (i, msg) in messages.iter().enumerate().rev() {
        if is_owner_user_message(msg) {
            return Ok(OwnerSource { matched: true, rejected: false, source: Some(source_of(i, msg, run.map(|r| r.id.as_str()).filter(|r| !r.is_empty()))) });
        }
    }
    if messages.iter().any(|m| m.role == "user") {
        return Ok(OwnerSource { matched: false, rejected: true, source: None });
    }
    let mut source = json!({"type": "chat", "chatId": if chat.id.is_empty() { "direct".to_owned() } else { chat.id.clone() }, "message": 0, "botId": id});
    if let Some(run) = run.filter(|r| !r.id.is_empty()) {
        source.put("runId", run.id.clone());
    }
    Ok(OwnerSource { matched: false, rejected: false, source: Some(source) })
}

fn bk_bool(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

// ── Daily logs ──

/// The line a daily save wrote.
#[derive(Clone, Debug)]
pub struct Daily {
    pub entry: Value,
    pub day: String,
    pub file_path: std::path::PathBuf,
}

/// How a save is asked.
#[derive(Clone, Copy, Debug)]
pub struct SaveOptions {
    pub now: i64,
    pub skip_source_check: bool,
    pub require_replace_match: bool,
}

impl SaveOptions {
    /// At this time, with every check.
    pub fn at(now: i64) -> Self {
        Self { now, skip_source_check: false, require_replace_match: false }
    }
}

fn is_daily_id(id: &str) -> bool {
    id.strip_prefix("day_")
        .is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !matches!(b, b'I' | b'L' | b'O' | b'U'))))
}

fn clamp01(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

fn sensitivity_meta(input: &Value, with_domain: bool) -> Value {
    let mut meta = json!({"sensitivity": input.at("sensitivity"), "sensitiveKind": input.at("sensitiveKind")});
    if with_domain {
        meta.put("domain", input.at("domain").clone());
    }
    meta
}

fn entry_text_checks(ws: &dyn Ground, entry: &Value, skip_source_check: bool, lead: &str) -> Result<(), Failure> {
    let options = GuardOptions { ground: Some(ws), ..GuardOptions::default() };
    if skip_source_check {
        validate_entry_schema(entry).map_err(|reason| format!("{lead}{reason}"))?;
        let md = json!({"kind": "markdown", "text": entry.at("text"), "sensitivity": entry.at("sensitivity"), "confidence": entry.at("confidence")});
        let guarded = continuity_guard(&md, &options);
        if !guarded.is_ok() {
            return Err(guarded.refusal("Entry rejected by continuity guard: "));
        }
    } else {
        let guarded = continuity_guard(entry, &options);
        if !guarded.is_ok() {
            return Err(guarded.refusal("Entry rejected by continuity guard: "));
        }
    }
    Ok(())
}

/// Appends one entry to a bot's daily log, within the caps (64 KiB, 400 entries a day) and the guard.
pub fn append_daily_log_entry(ws: &dyn Ground, bot_id: &str, input: &Value, options: &SaveOptions) -> Result<Daily, Failure> {
    let now = options.now;
    let id = safe_bot_id(bot_id)?;
    let text = flat_line(input.at("text"));
    if text.is_empty() {
        return Err("Give a daily log entry.".to_owned());
    }
    if js::len(&text) > ENTRY_MAX {
        return Err(format!("Daily log entry must be under {ENTRY_MAX} characters."));
    }
    let kind = match str_at(input, "kind") {
        Some(kind) if kind == "episode" || BANK_KINDS.contains(&kind) => kind.to_owned(),
        _ => "episode".to_owned(),
    };
    let confidence = input.get("confidence").and_then(finite).map_or(0.6, clamp01);
    let detected = detect_sensitive_kind(&text, &sensitivity_meta(input, true));
    if detected.sensitive && confidence < SENSITIVE_CONFIDENCE_MIN {
        return Err("Sensitive entries require confidence 0.9 or higher.".to_owned());
    }
    let day = match str_at(input, "day") {
        Some(day) if is_day(day) => day.to_owned(),
        _ => utc_day_string(now),
    };
    let entry_id = match str_at(input, "id") {
        Some(given) if is_daily_id(given) => given.to_owned(),
        _ => new_daily_id(now),
    };
    let time_of = |key: &str| input.get(key).and_then(finite).map_or_else(|| Value::from(now), bk_base::json::number);
    let mut entry = json!({"v": 1, "id": entry_id, "kind": kind, "text": text, "confidence": confidence, "sensitivity": detected.sensitivity});
    if let Some(source) = input.get("source") {
        entry.put("source", source.clone());
    }
    entry.put("by", input.get("by").filter(|b| !b.is_null()).cloned().unwrap_or_else(|| Value::String("bot".to_owned())));
    entry.put("bots", vec![Value::String(id.to_owned())]);
    entry.put("createdAt", time_of("createdAt"));
    entry.put("observedAt", time_of("observedAt"));
    entry.put("updatedAt", time_of("updatedAt"));
    for key in ["subject", "domain"] {
        if bk_base::json::truthy(input.at(key)) {
            entry.put(key, input.at(key).clone());
        }
    }
    entry_text_checks(ws, &entry, options.skip_source_check, "Invalid daily log entry: ")?;
    if is_erased_here(ws, text_field(&entry)) {
        return Err("That fact was previously erased and cannot be saved again.".to_owned());
    }
    let file_path = bot_daily_path(ws.dir(), id, &day)?;
    let existing = read_jsonl_file(&file_path);
    if existing.len() >= caps::DAILY_ENTRIES {
        return Err(format!("Daily log reached its {} entry limit for {day}.", caps::DAILY_ENTRIES));
    }
    let mut next = existing;
    next.push(entry.clone());
    let serialized = next.iter().map(js::stringify).collect::<Vec<_>>().join("\n") + "\n";
    if serialized.len() > caps::DAILY_BYTES {
        return Err(format!("Daily log reached its 64 KiB limit for {day}."));
    }
    write_jsonl_file(&file_path, &next)?;
    index_upsert(ws, &to_fts_doc(&entry, "daily", id, &day));
    Ok(Daily { entry, day, file_path })
}

// ── The bank ──

fn hot_eligible(entry: &Value) -> bool {
    str_at(entry, "sensitivity") == Some("normal") && finite_at(entry, "confidence").is_some_and(|c| c >= HOT_CONFIDENCE_MIN)
}

fn confidence_of(input: &Value, absent: f64) -> f64 {
    match input.get("confidence") {
        None | Some(Value::Null) => absent,
        Some(raw) => {
            let n = js::to_number(raw);
            if n.is_finite() { clamp01(n) } else { absent }
        }
    }
}

fn kind_of(input: &Value, text: &str) -> Result<String, Failure> {
    match input.get("kind") {
        Some(kind) if kind.as_str() != Some("") => safe_bank_kind(&if kind.is_null() { "world".to_owned() } else { js::string(kind) }).map(str::to_owned),
        _ => Ok(if test(&RULE, &text.to_lowercase()) { "rule".to_owned() } else { "world".to_owned() }),
    }
}

fn serialized_len(records: &[Value]) -> usize {
    records.iter().map(|r| js::stringify(r).len() + 1).sum()
}

/// Saves a fact to the owner's bank, or to the log when the confidence is under 0.5. It handles
/// `replaces`, the sensitive rules, erased text, the caps and the index. The answer is the object the
/// JavaScript gives: `storedIn`, `entry`, `duplicate`, `hotEligible`, `supersededIds`, …
pub fn save_tiered_entry(ws: &dyn Ground, bot_id: &str, input: &Value, options: &SaveOptions) -> Result<Value, Failure> {
    let now = options.now;
    let id = safe_bot_id(bot_id)?;
    let text = flat_line(input.at("text"));
    if text.is_empty() {
        return Err("Give a memory to save.".to_owned());
    }
    if js::len(&text) > ENTRY_MAX {
        return Err(format!("Keep each memory under {ENTRY_MAX} characters."));
    }
    let confidence = confidence_of(input, 0.95);
    if confidence < BANK_CONFIDENCE_MIN {
        let given = crate::val::with_fields(input, &[("text", Value::String(text)), ("confidence", bk_base::json::number(confidence))]);
        let daily = append_daily_log_entry(ws, id, &given, options)?;
        return Ok(json!({"storedIn": "daily", "entry": daily.entry, "day": daily.day, "hotEligible": false, "supersededIds": []}));
    }
    let kind = kind_of(input, &text)?;
    let detected = detect_sensitive_kind(&text, &sensitivity_meta(input, true));
    if detected.sensitive && confidence < SENSITIVE_CONFIDENCE_MIN {
        return Err("Sensitive facts require confidence 0.9 or higher.".to_owned());
    }
    if is_erased_here(ws, &text) {
        return Err("That fact was previously erased and cannot be saved again.".to_owned());
    }
    let actor_value = input.get("by").filter(|b| !b.is_null()).cloned().unwrap_or_else(|| Value::String("bot".to_owned()));
    let actor_by = actor_value.as_str().unwrap_or_default().to_owned();
    let replaces = str_at(input, "replaces").map(|r| js::trim(r).to_owned()).unwrap_or_default();
    let mut matches: Vec<(&str, Value)> = Vec::new();
    if !replaces.is_empty() {
        let needle = replaces.to_lowercase();
        for bank_kind in BANK_KINDS {
            for rec in read_jsonl_file(&owner_bank_path(ws.dir(), bank_kind)?) {
                if !is_live_entry(&rec) || !can_bot_mutate_entry(ws, id, &rec, &actor_by) {
                    continue;
                }
                if str_at(&rec, "id") == Some(replaces.as_str()) || text_field(&rec).to_lowercase().contains(&needle) {
                    matches.push((bank_kind, rec));
                }
            }
        }
        if options.require_replace_match && matches.is_empty() {
            return Err(format!("No memory matches “{}”. Use memory_read to see what is saved.", js::head(&replaces, 80)));
        }
    }
    let superseded_ids: Vec<Value> = matches.iter().map(|(_, e)| e.at("id").clone()).collect();
    let mut entry = json!({"v": 1, "id": new_bank_id(now), "kind": kind, "text": text, "confidence": confidence, "sensitivity": detected.sensitivity});
    if let Some(source) = input.get("source") {
        entry.put("source", source.clone());
    }
    entry.put("by", actor_value);
    entry.put("bots", vec![Value::String(id.to_owned())]);
    entry.put("createdAt", now);
    entry.put("observedAt", now);
    entry.put("updatedAt", now);
    for key in ["subject", "domain"] {
        if bk_base::json::truthy(input.at(key)) {
            entry.put(key, input.at(key).clone());
        }
    }
    if !superseded_ids.is_empty() {
        entry.put("supersedes", superseded_ids.clone());
    }
    entry_text_checks(ws, &entry, options.skip_source_check, "Invalid memory entry: ")?;

    let kind_path = owner_bank_path(ws.dir(), &kind)?;
    let mut kind_records = read_jsonl_file(&kind_path);
    let norm = normalize_continuity_text(&text);
    if replaces.is_empty() {
        let matching: Vec<usize> =
            (0..kind_records.len()).filter(|&i| is_live_entry(&kind_records[i]) && normalize_continuity_text(text_field(&kind_records[i])) == norm).collect();
        if let Some(&at) = matching.iter().find(|&&i| list_has(&kind_records[i], "bots", id)) {
            if greater(confidence, finite_at(&kind_records[at], "confidence")) {
                kind_records[at].put("confidence", bk_base::json::number(confidence));
                kind_records[at].put("updatedAt", now);
                write_jsonl_file(&kind_path, &kind_records)?;
                index_upsert(ws, &to_fts_doc(&kind_records[at], "bank", "", ""));
            }
            let existing = kind_records[at].clone();
            return Ok(json!({"storedIn": "bank", "entry": existing, "duplicate": true, "hotEligible": hot_eligible(&existing), "supersededIds": []}));
        }
        if let Some(&at) = matching.iter().find(|&&i| str_at(&kind_records[i], "sensitivity") != Some("sensitive")) {
            let joining = Joining { actor_by: &actor_by, skip_source_check: options.skip_source_check };
            if can_grant_co_ownership(ws, id, &kind_records[at], &entry, &joining) {
                let record = &mut kind_records[at];
                if !record.get("bots").is_some_and(Value::is_array) {
                    record.put("bots", Vec::<Value>::new());
                }
                record.list_mut("bots").push(Value::String(id.to_owned()));
                if greater(confidence, finite_at(record, "confidence")) {
                    record.put("confidence", bk_base::json::number(confidence));
                }
                record.put("updatedAt", now);
                write_jsonl_file(&kind_path, &kind_records)?;
                index_upsert(ws, &to_fts_doc(&kind_records[at], "bank", "", ""));
                let existing = kind_records[at].clone();
                return Ok(
                    json!({"storedIn": "bank", "entry": existing, "duplicate": true, "coOwned": true, "hotEligible": hot_eligible(&existing), "supersededIds": []}),
                );
            }
            if can_bot_see_entry(ws, id, &kind_records[at]) {
                return Ok(
                    json!({"storedIn": "bank", "entry": kind_records[at], "duplicate": true, "readOnly": true, "hotEligible": false, "supersededIds": []}),
                );
            }
        }
    }
    let live = kind_records.iter().filter(|r| is_live_entry(r)).count() as i64 - matches.iter().filter(|(k, _)| *k == kind).count() as i64;
    let max_entries = if kind == "reflection" { caps::BANK_REFLECTION_ENTRIES } else { caps::BANK_ENTRIES };
    if live >= max_entries as i64 {
        return Err(format!("The {kind} memory bank reached its {max_entries} live entry limit."));
    }
    let entry_id = text_of(entry.at("id"));
    let mut other_kinds: Vec<(&str, Vec<Value>)> = Vec::new();
    for (match_kind, found) in &matches {
        let target_id = found.at("id");
        let list: &mut Vec<Value> = if *match_kind == kind {
            &mut kind_records
        } else {
            if !other_kinds.iter().any(|(k, _)| k == match_kind) {
                other_kinds.push((match_kind, read_jsonl_file(&owner_bank_path(ws.dir(), match_kind)?)));
            }
            match other_kinds.iter_mut().find(|(k, _)| k == match_kind) {
                Some((_, list)) => list,
                None => continue,
            }
        };
        if let Some(target) = list.iter_mut().find(|r| r.at("id") == target_id) {
            target.put("supersededBy", entry_id.clone());
            target.put("updatedAt", now);
        }
    }
    kind_records.push(entry.clone());
    if serialized_len(&kind_records) > caps::BANK_BYTES {
        return Err(format!("The {kind} memory bank reached its 1 MiB size limit."));
    }
    for (other, list) in &other_kinds {
        write_jsonl_file(&owner_bank_path(ws.dir(), other)?, list)?;
    }
    write_jsonl_file(&kind_path, &kind_records)?;
    for old in &superseded_ids {
        index_delete(ws, old.as_str().unwrap_or_default());
    }
    index_upsert(ws, &to_fts_doc(&entry, "bank", "", ""));
    let mut superseded_bots: Vec<String> = Vec::new();
    for (_, found) in &matches {
        for bot in strings_at(found, "bots") {
            if crate::guard::is_bot_id(&bot) && !superseded_bots.contains(&bot) {
                superseded_bots.push(bot);
            }
        }
    }
    let hot = str_at(&entry, "sensitivity") == Some("normal") && confidence >= HOT_CONFIDENCE_MIN;
    let texts: Vec<Value> = matches.iter().map(|(_, e)| e.at("text").clone()).collect();
    Ok(json!({
        "storedIn": "bank", "entry": entry, "duplicate": false, "hotEligible": hot, "supersededIds": superseded_ids,
        "supersededTexts": texts, "supersededBots": superseded_bots
    }))
}

// ── People pages ──

pub(crate) fn write_people_index_json(dir: &Path, items: &[Value]) -> Result<(), Failure> {
    let index_path = owner_people_index_path(dir);
    if !is_safe_path(dir, &index_path, true) {
        return Err("Refusing to write out-of-scope people index.".to_owned());
    }
    let serialized = js::stringify_indented(&Value::Array(items.to_vec()), 2) + "\n";
    if serialized.len() > caps::PEOPLE_INDEX_BYTES {
        return Err("People index reached its 128 KiB limit.".to_owned());
    }
    if let Some(parent) = index_path.parent() {
        make_dirs(parent, Some(0o700)).map_err(|e| e.to_string())?;
    }
    replace_file(&index_path, serialized.as_bytes(), Some(0o600)).map_err(|e| e.to_string())
}

fn derive_index_meta(by_entry: &Map, fallback_name: &str) -> Value {
    let mut name = String::new();
    let mut relation = String::new();
    let mut aliases: Vec<String> = Vec::new();
    for meta in by_entry.values().filter(|v| v.is_object()) {
        if name.is_empty()
            && let Some(n) = str_at(meta, "name").map(js::trim).filter(|n| !n.is_empty())
        {
            name = n.to_owned();
        }
        if relation.is_empty()
            && let Some(r) = str_at(meta, "relation").map(js::trim).filter(|r| !r.is_empty())
        {
            relation = r.to_owned();
        }
        for alias in meta.list("aliases") {
            if let Some(a) = alias.as_str().map(js::trim).filter(|a| !a.is_empty())
                && !aliases.iter().any(|x| x == a)
            {
                aliases.push(a.to_owned());
            }
        }
    }
    let mut out = Map::new();
    out.insert("name".to_owned(), Value::String(if name.is_empty() { fallback_name.to_owned() } else { name }));
    if !relation.is_empty() {
        out.insert("relation".to_owned(), Value::String(relation));
    }
    if !aliases.is_empty() {
        out.insert("aliases".to_owned(), aliases.into_iter().take(8).map(Value::String).collect());
    }
    Value::Object(out)
}

/// What a person page save is about.
struct Person<'a> {
    slug: &'a str,
    name: &'a str,
    relation: &'a str,
    aliases: &'a [String],
}

fn meta_of(person: &Person) -> Value {
    let mut meta = json!({"name": person.name});
    if !person.relation.is_empty() {
        meta.put("relation", person.relation);
    }
    if !person.aliases.is_empty() {
        meta.put("aliases", person.aliases.to_vec());
    }
    meta
}

fn ensure_index_updated(dir: &Path, bot_id: &str, person: &Person, supporting: &str, now: i64) -> Result<(), Failure> {
    let mut index: Vec<Value> = read_people_index(dir).into_iter().filter(Value::is_object).collect();
    let own = index.iter().position(|item| {
        str_at(item, "slug") == Some(person.slug)
            && item.get("bots").and_then(Value::as_array).is_some_and(|bots| bots.len() == 1 && bots[0].as_str() == Some(bot_id))
    });
    let entry_meta = meta_of(person);
    if let Some(at) = own {
        let cur = index[at].clone();
        let mut by_entry = cur.get("byEntry").and_then(Value::as_object).cloned().unwrap_or_default();
        if !supporting.is_empty() {
            by_entry.insert(supporting.to_owned(), entry_meta);
        }
        let cur_name = str_at(&cur, "name").filter(|n| !n.is_empty()).unwrap_or(person.name).to_owned();
        let derived = if by_entry.is_empty() {
            let mut out = json!({"name": cur_name});
            let relation = str_at(&cur, "relation").filter(|r| !r.is_empty()).unwrap_or(person.relation);
            if !relation.is_empty() {
                out.put("relation", relation);
            }
            if cur.get("aliases").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
                out.put("aliases", cur.at("aliases").clone());
            }
            out
        } else {
            derive_index_meta(&by_entry, &cur_name)
        };
        let mut row = json!({"slug": person.slug, "name": derived.at("name")});
        for key in ["relation", "aliases"] {
            if bk_base::json::truthy(derived.at(key)) {
                row.put(key, derived.at(key).clone());
            }
        }
        row.put("byEntry", Value::Object(by_entry));
        row.put("bots", vec![Value::String(bot_id.to_owned())]);
        row.put("createdAt", cur.get("createdAt").filter(|c| !c.is_null()).cloned().unwrap_or_else(|| Value::from(now)));
        row.put("updatedAt", now);
        index[at] = row;
    } else {
        let mut slugs: HashSet<&str> = index.iter().filter_map(|i| str_at(i, "slug")).filter(|s| !s.is_empty()).collect();
        if !slugs.contains(person.slug) && slugs.len() >= caps::PEOPLE_COUNT {
            return Err(format!("People store reached its {} people limit.", caps::PEOPLE_COUNT));
        }
        slugs.clear();
        let mut by_entry = Map::new();
        if !supporting.is_empty() {
            by_entry.insert(supporting.to_owned(), entry_meta);
        }
        let mut row = json!({"slug": person.slug, "name": person.name});
        if !person.relation.is_empty() {
            row.put("relation", person.relation);
        }
        if !person.aliases.is_empty() {
            row.put("aliases", person.aliases.to_vec());
        }
        row.put("byEntry", Value::Object(by_entry));
        row.put("bots", vec![Value::String(bot_id.to_owned())]);
        row.put("createdAt", now);
        row.put("updatedAt", now);
        index.push(row);
    }
    write_people_index_json(dir, &index)
}

fn markdown_ok(ws: &dyn Ground, text: &str) -> Result<(), crate::guard::Guarded> {
    let guarded =
        continuity_guard(&json!({"kind": "markdown", "text": text}), &GuardOptions { ground: Some(ws), forbid_sensitive: true, ..GuardOptions::default() });
    if guarded.is_ok() { Ok(()) } else { Err(guarded) }
}

/// Saves a fact about a person on the owner's people pages and in the index of them.
pub fn save_person_entry(ws: &dyn Ground, bot_id: &str, input: &Value, now: i64) -> Result<Value, Failure> {
    let id = safe_bot_id(bot_id)?;
    let text = flat_line(input.at("text"));
    if text.is_empty() {
        return Err("Give a person fact to save.".to_owned());
    }
    if js::len(&text) > ENTRY_MAX {
        return Err(format!("Keep each memory under {ENTRY_MAX} characters."));
    }
    let empty = Value::Object(Map::new());
    let raw_person = input.get("person").filter(|p| p.is_object()).unwrap_or(&empty);
    let name = js::head(&flat_line(raw_person.at("name")), 120).to_owned();
    let name = js::trim(&name).to_owned();
    let name = flat_line(&Value::String(name));
    if name.is_empty() {
        return Err("Give the person's name.".to_owned());
    }
    if let Err(guarded) = markdown_ok(ws, &name) {
        return Err(guarded.refusal("Person name rejected by continuity guard: "));
    }
    let mut relation = match str_at(raw_person, "relation") {
        Some(r) => js::trim(js::head(js::trim(&r.replace("\r\n", " ").replace('\n', " ")), 80)).to_owned(),
        None => String::new(),
    };
    if !relation.is_empty() && markdown_ok(ws, &relation).is_err() {
        relation.clear();
    }
    let mut aliases: Vec<String> = Vec::new();
    for raw in raw_person.list("aliases").iter().take(8) {
        let alias = js::trim(js::head(&flat_line(raw), 80)).to_owned();
        if alias.is_empty() || alias.to_lowercase() == name.to_lowercase() {
            continue;
        }
        if markdown_ok(ws, &alias).is_ok() && !aliases.contains(&alias) {
            aliases.push(alias);
        }
    }
    let slug = match str_at(raw_person, "slug") {
        Some(slug) if is_person_slug(slug) => slug.to_owned(),
        _ => person_slug_of(&name),
    };
    let confidence = confidence_of(input, 0.8);
    let detected = detect_sensitive_kind(&text, &sensitivity_meta(input, false));
    if detected.sensitive && confidence < SENSITIVE_CONFIDENCE_MIN {
        return Err("Sensitive facts require confidence 0.9 or higher.".to_owned());
    }
    if is_erased_here(ws, &text) {
        return Err("That fact was previously erased and cannot be saved again.".to_owned());
    }
    let actor_value = input.get("by").filter(|b| !b.is_null()).cloned().unwrap_or_else(|| Value::String("import".to_owned()));
    let actor_by = actor_value.as_str().unwrap_or_default().to_owned();
    let mut entry = json!({"v": 1, "id": new_person_id(now), "kind": "person", "text": text, "confidence": confidence, "sensitivity": detected.sensitivity});
    if let Some(source) = input.get("source") {
        entry.put("source", source.clone());
    }
    entry.put("by", actor_value);
    entry.put("bots", vec![Value::String(id.to_owned())]);
    entry.put("createdAt", now);
    entry.put("observedAt", now);
    entry.put("updatedAt", now);
    entry.put("subject", json!({"type": "person", "slug": slug}));
    let guarded = continuity_guard(&entry, &GuardOptions { ground: Some(ws), ..GuardOptions::default() });
    if !guarded.is_ok() {
        return Err(guarded.refusal("Entry rejected by continuity guard: "));
    }
    let people_dir = owner_people_dir(ws.dir());
    let person_file = owner_person_path(ws.dir(), &slug)?;
    if !is_safe_path(ws.dir(), &people_dir, true) || !is_safe_path(ws.dir(), &person_file, true) {
        return Err("Refusing to write out-of-scope person file.".to_owned());
    }
    let person = Person { slug: &slug, name: &name, relation: &relation, aliases: &aliases };
    let mut records = read_jsonl_file(&person_file);
    let norm = normalize_continuity_text(&text);
    let matching: Vec<usize> =
        (0..records.len()).filter(|&i| is_live_entry(&records[i]) && normalize_continuity_text(text_field(&records[i])) == norm).collect();
    if let Some(&at) = matching.iter().find(|&&i| list_has(&records[i], "bots", id)) {
        if greater(confidence, finite_at(&records[at], "confidence")) {
            records[at].put("confidence", bk_base::json::number(confidence));
            records[at].put("updatedAt", now);
            write_jsonl_file(&person_file, &records)?;
            index_upsert(ws, &to_fts_doc(&records[at], "people", "", ""));
        }
        ensure_index_updated(ws.dir(), id, &person, text_of(records[at].at("id")).as_str(), now)?;
        return Ok(json!({"storedIn": "people", "slug": slug, "entry": records[at], "duplicate": true}));
    }
    if let Some(&at) = matching.iter().find(|&&i| str_at(&records[i], "sensitivity") != Some("sensitive"))
        && can_grant_co_ownership(ws, id, &records[at], &entry, &Joining { actor_by: &actor_by, skip_source_check: false })
    {
        let record = &mut records[at];
        if !record.get("bots").is_some_and(Value::is_array) {
            record.put("bots", Vec::<Value>::new());
        }
        record.list_mut("bots").push(Value::String(id.to_owned()));
        if greater(confidence, finite_at(record, "confidence")) {
            record.put("confidence", bk_base::json::number(confidence));
        }
        record.put("updatedAt", now);
        write_jsonl_file(&person_file, &records)?;
        index_upsert(ws, &to_fts_doc(&records[at], "people", "", ""));
        ensure_index_updated(ws.dir(), id, &person, text_of(records[at].at("id")).as_str(), now)?;
        return Ok(json!({"storedIn": "people", "slug": slug, "entry": records[at], "duplicate": true, "coOwned": true}));
    }
    if records.iter().filter(|r| is_live_entry(r)).count() >= caps::PERSON_ENTRIES {
        return Err(format!("Person page \"{slug}\" reached its {} live entry limit.", caps::PERSON_ENTRIES));
    }
    records.push(entry.clone());
    if serialized_len(&records) > caps::PERSON_BYTES {
        return Err(format!("Person page \"{slug}\" reached its 64 KiB limit."));
    }
    ensure_index_updated(ws.dir(), id, &person, &text_of(entry.at("id")), now)?;
    write_jsonl_file(&person_file, &records)?;
    index_upsert(ws, &to_fts_doc(&entry, "people", "", ""));
    Ok(json!({"storedIn": "people", "slug": slug, "entry": entry, "duplicate": false}))
}

// ── Forgetting ──

/// What forgetting an entry by id did.
#[derive(Clone, Debug, Default)]
pub struct Forgotten {
    pub found: bool,
    pub forbidden: bool,
    pub already_erased: bool,
    pub already_forgotten: bool,
    pub entry: Option<Value>,
    pub affected_bots: Vec<String>,
}

/// Marks a bank entry as forgotten with a tombstone, without deleting it. It leaves the index at once.
pub fn forget_bank_entry_by_id(ws: &dyn Ground, entry_id: &str, by: &str, bot_id: Option<&str>, now: i64) -> Result<Forgotten, Failure> {
    for kind in BANK_KINDS {
        let file = owner_bank_path(ws.dir(), kind)?;
        let mut records = read_jsonl_file(&file);
        let Some(at) = records.iter().position(|r| str_at(r, "id") == Some(entry_id)) else { continue };
        if by != "owner" {
            let allowed = match bot_id.filter(|b| !b.is_empty()) {
                Some(bot) => can_bot_mutate_entry(ws, safe_bot_id(bot)?, &records[at], by),
                None => false,
            };
            if !allowed {
                return Ok(Forgotten { forbidden: true, ..Forgotten::default() });
            }
        }
        match records[at].at("tombstone").text("reason") {
            Some("erased") => return Ok(Forgotten { found: true, already_erased: true, entry: Some(records[at].clone()), ..Forgotten::default() }),
            Some("forget") => return Ok(Forgotten { found: true, already_forgotten: true, entry: Some(records[at].clone()), ..Forgotten::default() }),
            _ => {}
        }
        records[at].put("tombstone", json!({"at": now, "by": by, "reason": "forget"}));
        records[at].put("updatedAt", now);
        write_jsonl_file(&file, &records)?;
        let target = records[at].clone();
        let affected = bots_able_to_see_entry(ws, &target, &[]);
        if ws.index().is_some() {
            index_delete(ws, entry_id);
            sync_daily_fts(ws, &affected, None);
        }
        return Ok(Forgotten { found: true, entry: Some(target), affected_bots: affected, ..Forgotten::default() });
    }
    Ok(Forgotten::default())
}

/// Marks the bank entries that hold some text as forgotten, for a bot. More than `max_matches` is
/// refused so a short phrase can't take away more than was meant.
pub fn forget_bank_entries_by_text(
    ws: &dyn Ground,
    bot_id: &str,
    text: &str,
    by: Option<&str>,
    now: i64,
    max_matches: usize,
) -> Result<(Vec<Value>, Vec<String>), Failure> {
    let id = safe_bot_id(bot_id)?;
    let actor = by.unwrap_or("bot");
    let needle = js::trim(text).to_lowercase();
    if needle.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let mut matches: Vec<(&str, String)> = Vec::new();
    for kind in BANK_KINDS {
        for rec in read_jsonl_file(&owner_bank_path(ws.dir(), kind)?) {
            if is_live_entry(&rec) && can_bot_mutate_entry(ws, id, &rec, actor) && text_field(&rec).to_lowercase().contains(&needle) {
                matches.push((kind, text_of(rec.at("id"))));
            }
        }
    }
    if matches.len() > max_matches {
        return Err(format!("That matches {} memories. Narrow the text so you don't erase more than you meant to.", matches.len()));
    }
    let mut forgotten = Vec::new();
    let mut affected: Vec<String> = vec![id.to_owned()];
    for kind in BANK_KINDS {
        let ids: Vec<&String> = matches.iter().filter(|(k, _)| *k == kind).map(|(_, id)| id).collect();
        if ids.is_empty() {
            continue;
        }
        let file = owner_bank_path(ws.dir(), kind)?;
        let mut records = read_jsonl_file(&file);
        let mut dirty = false;
        for rec in &mut records {
            if !ids.iter().any(|i| str_at(rec, "id") == Some(i.as_str())) {
                continue;
            }
            rec.put("tombstone", json!({"at": now, "by": actor, "reason": "forget"}));
            rec.put("updatedAt", now);
            dirty = true;
            forgotten.push(rec.clone());
            for bot in bots_able_to_see_entry(ws, rec, &[id]) {
                if !affected.contains(&bot) {
                    affected.push(bot);
                }
            }
            index_delete(ws, str_at(rec, "id").unwrap_or_default());
        }
        if dirty {
            write_jsonl_file(&file, &records)?;
        }
    }
    if !forgotten.is_empty() && ws.index().is_some() {
        sync_daily_fts(ws, &affected, None);
    }
    Ok((forgotten, affected))
}

/// What undoing a forget did.
#[derive(Clone, Debug)]
pub struct Undone {
    pub ok: bool,
    pub reason: &'static str,
    pub detail: &'static str,
    pub entry: Option<Value>,
    pub hot_eligible: bool,
    pub affected_bots: Vec<String>,
}

impl Undone {
    fn no(reason: &'static str, detail: &'static str) -> Self {
        Self { ok: false, reason, detail, entry: None, hot_eligible: false, affected_bots: Vec::new() }
    }
}

/// Takes a forget tombstone off within 30 days while the text is still there (§4.5).
pub fn undo_forget_bank_entry(ws: &dyn Ground, entry_id: &str, now: i64) -> Result<Undone, Failure> {
    for kind in BANK_KINDS {
        let file = owner_bank_path(ws.dir(), kind)?;
        let mut records = read_jsonl_file(&file);
        let Some(at) = records.iter().position(|r| str_at(r, "id") == Some(entry_id)) else { continue };
        let target = &records[at];
        if !bk_base::json::truthy(target.at("tombstone")) {
            return Ok(Undone::no("not-forgotten", "Entry is not forgotten."));
        }
        if target.at("tombstone").text("reason") == Some("erased") {
            return Ok(Undone::no("erased", "Erased entries cannot be restored."));
        }
        if str_at(target, "text").is_none_or(|t| js::trim(t).is_empty()) {
            return Ok(Undone::no("purged", "This entry's text has already been purged."));
        }
        let tomb_at = js::to_number(target.at("tombstone").at("at"));
        if (now as f64 - tomb_at) > FORGET_UNDO_WINDOW_MS as f64 {
            return Ok(Undone::no("expired", "The 30-day undo window has expired."));
        }
        records[at].drop_field("tombstone");
        records[at].put("updatedAt", now);
        write_jsonl_file(&file, &records)?;
        let target = records[at].clone();
        let affected = bots_able_to_see_entry(ws, &target, &[]);
        if ws.index().is_some() && is_live_entry(&target) {
            index_upsert(ws, &to_fts_doc(&target, "bank", "", ""));
            sync_daily_fts(ws, &affected, None);
        }
        let hot = is_live_entry(&target) && hot_eligible(&target) && target.at("source").text("file") != Some("USER.md");
        return Ok(Undone { ok: true, reason: "", detail: "", entry: Some(target), hot_eligible: hot, affected_bots: affected });
    }
    Ok(Undone::no("not-found", "Memory entry not found."))
}

/// All bots with a memory folder, for callers that sweep them.
pub fn all_bot_ids(ws: &dyn Ground) -> Vec<String> {
    list_memory_bot_ids(ws.dir())
}

/// A copy of an entry as a map.
pub fn entry_map(entry: &Value) -> Map {
    map_of(entry)
}
