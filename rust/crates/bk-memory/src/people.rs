//! The owner's people and groups: the index and page files, who may see what of them, how they
//! are drawn for a prompt, and the per-bot views derived from them (the people index and the
//! domain profiles). Follows the first half of `people-graph.mjs`; the changes to them are in
//! `people_ops.rs`. Files keep the names, formats and order of writes the JavaScript host uses.

use std::{
    cell::{OnceCell, RefCell},
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    rc::Rc,
    sync::LazyLock,
};

use bk_base::{Json, JsonMut, Map, Value, js, json::json, time};
use parking_lot::Mutex;
use unicode_normalization::UnicodeNormalization;

use crate::{
    access::can_bot_see_entry,
    files::{
        Failure, bot_memory_dir, is_safe_path, list_dir, list_memory_bot_ids, make_dirs, owner_scope_dir, read_all_bank_entries, read_jsonl_file,
        write_jsonl_file,
    },
    ground::{FtsDoc, Ground},
    guard::{
        BANK_KINDS, ENTRY_MAX, GuardOptions, OWNER_SCOPE, SENSITIVE_CONFIDENCE_MIN, caps, continuity_guard, is_bot_id, is_child_relation, truncate_utf8_bytes,
    },
    jsre::{Regex, re, replace_all, test},
    tier::{HOT_CONFIDENCE_MIN, to_fts_doc},
    val::{finite, locale_cmp, number_or_zero, strings_at, text_of},
};

/// What the link names when the graph is there.
pub const PEOPLE_GRAPH_CAPABILITY: &str = "people-graph-v1";
/// How long a page's fact stays near the top of the closeness: 30 days.
pub const HALF_LIFE_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// Bytes of the people index in a prompt.
pub const PEOPLE_PROMPT_MAX_BYTES: usize = 2 * 1024;
/// Characters of a summary.
pub const PEOPLE_SUMMARY_MAX_CHARS: usize = 80;
/// The confidence a fact needs to be in the prompt's people index.
pub const PEOPLE_INDEX_CONFIDENCE_MIN: f64 = HOT_CONFIDENCE_MIN;
/// Every domain of the profiles.
pub const ALL_DOMAINS: [&str; 9] = ["shopping", "travel", "home", "vehicles", "devices", "food", "work", "health", "finance"];
/// The domains that never appear in a prompt.
pub const SENSITIVE_DOMAINS: [&str; 2] = ["health", "finance"];
/// The domains that do.
pub const PUBLIC_DOMAINS: [&str; 7] = ["shopping", "travel", "home", "vehicles", "devices", "food", "work"];

const MAX_MENTION_TIMESTAMPS: usize = 64;
const MAX_ALIASES: usize = 24;

static SLUG: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,79}$", ""));
static WEIGHT_5: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(spouse|partner|wife|husband|fiance|fiancee|child|kid|son|daughter|mother|mom|mama|father|dad|papa|parent)\b", ""));
static WEIGHT_3: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(sibling|brother|sister|family|grandparent|grandma|grandpa|aunt|uncle|cousin|in-law|best friend|close friend)\b", ""));
static WEIGHT_2: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\b(friend|mentor|manager|boss|cofounder|co-founder|teammate|colleague|coworker|direct report|assistant|therapist|doctor|coach)\b", "")
});
static WEIGHT_1: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(client|vendor|neighbor|acquaintance|contact|contractor|group|team|club|community|organization|org)\b", ""));
static LAST_WORD: LazyLock<Regex> = LazyLock::new(|| re(r"\s+\S*$", ""));

/// Whether a text is a slug of a page.
pub fn is_slug(text: &str) -> bool {
    test(&SLUG, text)
}

/// `"person"` or `"group"` for what a caller names (`undefined` and `null` are a person).
pub fn normalize_entity_type(kind: &Value) -> Result<&'static str, Failure> {
    let text = if kind.is_null() { "person".to_owned() } else { js::string(kind) };
    match js::trim(&text).to_lowercase().as_str() {
        "group" | "groups" => Ok("group"),
        "person" | "people" => Ok("person"),
        _ => Err("Kind must be \"person\" or \"group\".".to_owned()),
    }
}

/// The folder name of a kind.
pub fn store_name(entity_type: &str) -> &'static str {
    if entity_type == "group" { "groups" } else { "people" }
}

/// A slug for a name: its lower case letters and digits, apart by single dashes.
pub fn slugify_name(raw: &Value) -> String {
    let text = if raw.is_null() { String::new() } else { js::string(raw) };
    slugify_text(&text)
}

/// [`slugify_name`] of a text.
pub fn slugify_text(text: &str) -> String {
    let folded: String = text.nfkc().collect::<String>().to_lowercase().replace(['\'', '’'], "");
    let mut dashed = String::new();
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            dashed.push(c);
        } else if !dashed.ends_with('-') {
            dashed.push('-');
        }
    }
    let trimmed = dashed.trim_matches('-');
    let cut: String = trimmed.chars().take(80).collect();
    let base = cut.trim_end_matches('-');
    if !base.is_empty() && is_slug(base) { base.to_owned() } else { "entry".to_owned() }
}

/// How near a relation is by its words: family 5, kin 3.5, a friend or colleague 2, a client 1.
pub fn relation_weight(relation: &Value) -> f64 {
    let text = if relation.is_null() { String::new() } else { js::string(relation) };
    let r = js::trim(&text).to_lowercase();
    if r.is_empty() {
        0.0
    } else if test(&WEIGHT_5, &r) {
        5.0
    } else if test(&WEIGHT_3, &r) {
        3.5
    } else if test(&WEIGHT_2, &r) {
        2.0
    } else if test(&WEIGHT_1, &r) {
        1.0
    } else {
        1.5
    }
}

/// The closeness of a page: each mention counts less as it ages, plus the weight of the relation.
pub fn compute_closeness(record: &Value, now: i64) -> f64 {
    let mentions: Vec<f64> = match record.get("mentions") {
        Some(Value::Array(list)) if !list.is_empty() => list.iter().map(number_or_zero).collect(),
        _ => match record.get("lastSeen").and_then(finite) {
            Some(last) if last > 0.0 => vec![last],
            _ => Vec::new(),
        },
    };
    let mut decayed = 0.0_f64;
    for ts in mentions {
        if !ts.is_finite() || ts <= 0.0 {
            continue;
        }
        let age = (now as f64 - ts).max(0.0);
        decayed += 0.5_f64.powf(age / HALF_LIFE_MS);
    }
    js::parse_number(&js::fixed(decayed + relation_weight(record.at("relation")), 4))
}

/// `Close`, `Regular` or `Occasional`.
pub fn closeness_tier(score: f64) -> &'static str {
    if score >= 4.5 {
        "Close"
    } else if score >= 2.0 {
        "Regular"
    } else {
        "Occasional"
    }
}

/// A line of words: breaks and runs of white space become one space; at most `max` characters.
pub fn clean_single_line(value: &Value, max: usize) -> String {
    let text = if value.is_null() { String::new() } else { js::string(value) };
    clean_line_text(&text, max)
}

/// [`clean_single_line`] of a text.
pub fn clean_line_text(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in text.chars() {
        if js::is_space(c) || c == '\r' || c == '\n' || c == '\t' {
            gap = true;
        } else {
            if gap {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        }
    }
    if gap {
        out.push(' ');
    }
    let trimmed = js::trim(&out);
    js::trim(js::head(trimmed, max)).to_owned()
}

fn first_present<'a>(record: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter().map(|key| record.at(key)).find(|v| !v.is_null()).unwrap_or(&Value::Null)
}

/// The aliases of a page: clean, apart from the name and from each other, at most 24.
pub fn clean_aliases(raw: &Value, name: &str) -> Vec<String> {
    let name_lower = js::trim(name).to_lowercase();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    let list: Vec<Value> = match raw {
        Value::Array(list) => list.clone(),
        Value::String(text) => text.split(',').map(|part| Value::String(part.to_owned())).collect(),
        _ => Vec::new(),
    };
    for item in list {
        let clean = clean_single_line(&item, 80);
        if clean.is_empty() {
            continue;
        }
        let lower = clean.to_lowercase();
        if lower == name_lower || !seen.insert(lower) {
            continue;
        }
        out.push(clean);
        if out.len() >= MAX_ALIASES {
            break;
        }
    }
    out
}

/// The times a page was mentioned: whole, growing, the last 64; the fallback when there are none.
pub fn clean_mentions(raw: &Value, fallback: f64) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    if let Value::Array(list) = raw {
        for item in list {
            let n = js::to_number(item);
            if n.is_finite() && n > 0.0 {
                out.push(n.floor() as i64);
            }
        }
    }
    if out.is_empty() && fallback.is_finite() && fallback > 0.0 {
        out.push(fallback.floor() as i64);
    }
    out.sort_unstable();
    let skip = out.len().saturating_sub(MAX_MENTION_TIMESTAMPS);
    out.split_off(skip)
}

/// The bots of a list that are ids, once each.
pub fn clean_bots(raw: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Value::Array(list) = raw {
        for item in list {
            if let Some(bot) = item.as_str().filter(|b| is_bot_id(b))
                && !out.iter().any(|o| o == bot)
            {
                out.push(bot.to_owned());
            }
        }
    }
    out
}

/// A list of ids as a JSON list.
pub fn ids_value(ids: &[String]) -> Value {
    Value::Array(ids.iter().cloned().map(Value::String).collect())
}

/// Takes a historical copy's readers down to those in the audience. A copy with none inside takes
/// the audience, so it is never ownerless. Returns whether its readers changed.
pub fn narrow_entry_audience(entry: &mut Value, audience: &[String], now: i64) -> bool {
    if !entry.is_object() || audience.is_empty() {
        return false;
    }
    let current: Vec<Value> = entry.list("bots").to_vec();
    let kept: Vec<Value> = current.iter().filter(|b| b.as_str().is_some_and(|b| audience.iter().any(|a| a == b))).cloned().collect();
    let next: Vec<Value> = if kept.is_empty() { audience.iter().cloned().map(Value::String).collect() } else { kept };
    if next == current {
        return false;
    }
    entry.put("bots", Value::Array(next));
    entry.put("updatedAt", now);
    true
}

/// `isSafeNonSymlinkPath` for a path of this workspace.
pub fn safe_path(dir: &Path, target: &Path, allow_missing: bool) -> bool {
    is_safe_path(dir, target, allow_missing)
}

/// A page is live when it has text and was neither forgotten nor replaced.
pub use crate::val::is_live_entry;

// ── Paths ──

/// `memory/@owner/people` or `memory/@owner/groups`.
pub fn entity_dir(dir: &Path, entity_type: &str) -> PathBuf {
    owner_scope_dir(dir).join(store_name(entity_type))
}

/// `index.json` of a kind.
pub fn entity_index_path(dir: &Path, entity_type: &str) -> PathBuf {
    entity_dir(dir, entity_type).join("index.json")
}

/// The page of a slug.
pub fn entity_jsonl_path(dir: &Path, entity_type: &str, slug: &Value) -> Result<PathBuf, Failure> {
    let text = if slug.is_null() { String::new() } else { js::string(slug) };
    let s = js::trim(&text).to_lowercase();
    if !is_slug(&s) {
        return Err(format!("Invalid slug: {}", if slug.is_null() { "undefined".to_owned() } else { js::string(slug) }));
    }
    Ok(entity_dir(dir, entity_type).join(format!("{s}.jsonl")))
}

/// The page of a slug that is known to be one.
pub fn page_path(dir: &Path, entity_type: &str, slug: &str) -> Result<PathBuf, Failure> {
    entity_jsonl_path(dir, entity_type, &Value::String(slug.to_owned()))
}

// ── Index rows ──

/// A row of an index as it is kept: clean, in the order of the file; `None` for what is not a row.
pub fn normalize_index_record(raw: &Value, entity_type: &str) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    let slug_source = first_present(raw, &["slug", "id"]);
    let slug_text = if slug_source.is_null() { String::new() } else { js::string(slug_source) };
    let slug = js::trim(&slug_text).to_lowercase();
    if !is_slug(&slug) {
        return None;
    }
    let name_value = first_present(raw, &["name", "label", "title"]);
    let name = {
        let clean = clean_single_line(if name_value.is_null() { &Value::Null } else { name_value }, 120);
        let clean = if name_value.is_null() { clean_line_text(&slug, 120) } else { clean };
        if clean.is_empty() { slug.clone() } else { clean }
    };
    let relation = clean_single_line(first_present(raw, &["relation", "role"]), 80);
    let is_child = entity_type == "person" && is_child_relation(Some(&relation), raw.at("isChild") == &Value::Bool(true));
    let aliases = clean_aliases(raw.at("aliases"), &name);
    let summary = clean_single_line(raw.at("summary"), PEOPLE_SUMMARY_MAX_CHARS);
    let summary_by = raw.text("summaryBy").filter(|by| *by == "owner" || is_bot_id(by)).map(str::to_owned);
    let summary_bots = if !summary.is_empty() && raw.at("summaryBots").is_array() { Some(clean_bots(raw.at("summaryBots"))) } else { None };
    let positive = |key: &str| -> Option<i64> {
        let n = js::to_number(raw.at(key));
        (n.is_finite() && n > 0.0).then(|| n.floor() as i64)
    };
    let last_seen = positive("lastSeen").or_else(|| positive("updatedAt")).unwrap_or(0);
    let mentions = clean_mentions(raw.at("mentions"), last_seen as f64);
    let count = {
        let n = js::to_number(raw.at("mentionCount"));
        if n.is_finite() && n >= 0.0 { n.floor() as i64 } else { 0 }
    };
    let mention_count = (mentions.len() as i64).max(count);
    let bots = clean_bots(raw.at("bots"));
    let created_at = positive("createdAt").unwrap_or(last_seen);
    let updated_at = positive("updatedAt").unwrap_or(if last_seen != 0 { last_seen } else { created_at });
    let mut out = Map::new();
    out.insert("slug".into(), json!(slug));
    out.insert("name".into(), json!(name));
    out.insert("aliases".into(), json!(aliases));
    out.insert("relation".into(), json!(relation));
    if is_child {
        out.insert("isChild".into(), Value::Bool(true));
    }
    if !summary.is_empty() {
        out.insert("summary".into(), json!(summary));
        if let Some(by) = summary_by {
            out.insert("summaryBy".into(), json!(by));
        }
        if let Some(bots) = summary_bots.filter(|b| !b.is_empty()) {
            out.insert("summaryBots".into(), ids_value(&bots));
        }
    }
    out.insert("lastSeen".into(), json!(last_seen));
    out.insert("mentions".into(), json!(mentions));
    out.insert("mentionCount".into(), json!(mention_count));
    out.insert("bots".into(), ids_value(&bots));
    out.insert("createdAt".into(), json!(created_at));
    out.insert("updatedAt".into(), json!(updated_at));
    Some(Value::Object(out))
}

fn raw_entity_index(dir: &Path, entity_type: &str) -> Vec<Value> {
    let file = entity_index_path(dir, entity_type);
    if !file.exists() || !is_safe_path(dir, &file, false) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(&file) else { return Vec::new() };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { return Vec::new() };
    let rows: Vec<Value> = if let Value::Array(list) = &parsed {
        list.clone()
    } else if let Some(list) = ["items", "people", "groups"].iter().find_map(|key| parsed.get(*key).and_then(Value::as_array)) {
        list.clone()
    } else if let Value::Object(map) = &parsed {
        map.iter()
            .map(|(key, value)| match value {
                Value::Object(fields) => {
                    let mut row = Map::new();
                    row.insert("slug".into(), json!(key));
                    for (k, v) in fields {
                        row.insert(k.clone(), v.clone());
                    }
                    Value::Object(row)
                }
                _ => Value::Null,
            })
            .collect()
    } else {
        Vec::new()
    };
    rows.iter().filter_map(|row| normalize_index_record(row, entity_type)).collect()
}

/// What tells two rows of one slug apart: the slug and the bots that own the row.
pub fn scoped_row_identity(record: &Value) -> String {
    let mut bots: Vec<String> = strings_at(record, "bots");
    bots.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    format!("{}\0{}", record.text("slug").unwrap_or_default(), bots.join(","))
}

/// Whether more than one row has this slug.
pub fn has_colliding_slug(list: &[Value], slug: &str) -> bool {
    list.iter().filter(|r| r.text("slug") == Some(slug)).count() > 1
}

/// The rows of `index.json`, as one list whatever shape the file has. Rows that share a slug and
/// differ in bots stay apart.
pub fn read_entity_index(dir: &Path, entity_type: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for record in raw_entity_index(dir, entity_type) {
        if seen.insert(scoped_row_identity(&record)) {
            out.push(record);
        }
    }
    out
}

/// Whether a row is the bot's own when several rows share a slug.
pub fn is_record_in_bot_scope(ws: &dyn Ground, bot_id: &str, entity_type: &str, record: &Value, all_rows: &[Value], caller: &str) -> Result<bool, Failure> {
    if caller == "owner" || bot_id == OWNER_SCOPE {
        return Ok(true);
    }
    let slug = record.text("slug");
    let same: Vec<&Value> = all_rows.iter().filter(|r| r.text("slug") == slug).collect();
    if same.len() <= 1 {
        return Ok(true);
    }
    let id = crate::files::safe_bot_id(bot_id)?;
    if let Some(owned) = same.iter().find(|r| r.list("bots").iter().any(|b| b.as_str() == Some(id))) {
        return Ok(scoped_row_identity(owned) == scoped_row_identity(record));
    }
    if entity_type == "person" && is_child_relation(record.text("relation"), record.at("isChild") == &Value::Bool(true)) {
        return Ok(false);
    }
    Ok(can_bot_see_entry(ws, id, &meta_entry(entity_type, record, record.at("bots").clone())))
}

/// A stand-in entry for a page row, to ask whether a bot may see it.
fn meta_entry(entity_type: &str, record: &Value, bots: Value) -> Value {
    json!({"bots": if bots.is_array() { bots } else { json!([]) }, "sensitivity": "normal", "subject": {"type": entity_type, "slug": record.at("slug")}})
}

/// The rows a bot may see, each marked when its slug is shared with another row.
fn read_entity_index_for_bot(ws: &dyn Ground, entity_type: &str, bot_id: &str) -> Result<Vec<Value>, Failure> {
    let all = read_entity_index(ws.dir(), entity_type);
    let mut out = Vec::new();
    for record in &all {
        let colliding = has_colliding_slug(&all, record.text("slug").unwrap_or_default());
        if colliding && !is_record_in_bot_scope(ws, bot_id, entity_type, record, &all, "bot")? {
            continue;
        }
        let mut row = record.clone();
        if colliding {
            row.put("_scopedCollision", true);
        }
        out.push(row);
    }
    Ok(out)
}

/// The rows to read for this caller: a bot's own, or all of them.
pub fn rows_for(ws: &dyn Ground, entity_type: &str, caller: &str, bot_id: Option<&str>) -> Result<Vec<Value>, Failure> {
    match bot_id.filter(|b| caller == "bot" && !b.is_empty()) {
        Some(bot) => read_entity_index_for_bot(ws, entity_type, bot),
        None => Ok(read_entity_index(ws.dir(), entity_type)),
    }
}

/// The rows as the file holds them, and the file's text. Fails past the limits.
pub fn serialize_entity_index(items: &[Value], entity_type: &str) -> Result<(Vec<Value>, String), Failure> {
    let group = entity_type == "group";
    let (max_items, max_bytes) = if group { (caps::GROUPS_COUNT, caps::GROUPS_INDEX_BYTES) } else { (caps::PEOPLE_COUNT, caps::PEOPLE_INDEX_BYTES) };
    let mut normalized: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let Some(record) = normalize_index_record(item, entity_type) else { continue };
        if seen.insert(scoped_row_identity(&record)) {
            normalized.push(record);
        }
    }
    if normalized.len() > max_items {
        return Err(if group {
            format!("Groups limit reached ({} groups max).", caps::GROUPS_COUNT)
        } else {
            format!("People limit reached ({} people max).", caps::PEOPLE_COUNT)
        });
    }
    normalized.sort_by(|a, b| {
        locale_cmp(a.text("slug").unwrap_or_default(), b.text("slug").unwrap_or_default())
            .then_with(|| locale_cmp(&scoped_row_identity(a), &scoped_row_identity(b)))
    });
    let json = js::stringify_indented(&Value::Array(normalized.clone()), 2) + "\n";
    if json.len() > max_bytes {
        return Err(format!("{} index exceeded its {} KiB limit.", store_name(entity_type), max_bytes / 1024));
    }
    Ok((normalized, json))
}

/// Writes `index.json` of a kind. Returns the rows as written.
pub fn write_entity_index(dir: &Path, entity_type: &str, items: &[Value]) -> Result<Vec<Value>, Failure> {
    let file = entity_index_path(dir, entity_type);
    if !is_safe_path(dir, &file, true) {
        return Err(format!("Unsafe path for {} index.", store_name(entity_type)));
    }
    let (records, json) = serialize_entity_index(items, entity_type)?;
    make_dirs(&entity_dir(dir, entity_type), None).map_err(|e| e.to_string())?;
    bk_credentials::atomic::write_atomic(&file, json.as_bytes()).map_err(|e| e.to_string())?;
    Ok(records)
}

// ── Pages ──

/// The entries of a page.
pub fn read_entity_entries(dir: &Path, entity_type: &str, slug: &str) -> Result<Vec<Value>, Failure> {
    let file = page_path(dir, entity_type, slug)?;
    if !file.exists() || !is_safe_path(dir, &file, false) {
        return Ok(Vec::new());
    }
    Ok(read_jsonl_file(&file))
}

/// Writes a page, within its limits.
pub fn write_entity_entries(dir: &Path, entity_type: &str, slug: &str, entries: &[Value]) -> Result<(), Failure> {
    let file = page_path(dir, entity_type, slug)?;
    if !is_safe_path(dir, &file, true) {
        return Err(format!("Unsafe path for {entity_type} page: {slug}"));
    }
    let live = entries.iter().filter(|e| is_live_entry(e)).count();
    if live > caps::PERSON_ENTRIES {
        return Err(format!("{entity_type} page \"{slug}\" reached its {} live entry limit.", caps::PERSON_ENTRIES));
    }
    let size: usize = if entries.is_empty() { 0 } else { entries.iter().map(|r| js::stringify(r).len() + 1).sum() };
    if size > caps::PERSON_BYTES {
        return Err(format!("{entity_type} page \"{slug}\" exceeded its 64 KiB size limit."));
    }
    make_dirs(&entity_dir(dir, entity_type), None).map_err(|e| e.to_string())?;
    write_jsonl_file(&file, entries)
}

/// A page's file names, apart from the index.
fn page_files(dir: &Path, folder: &Path) -> Vec<(String, PathBuf)> {
    if !folder.exists() || !is_safe_path(dir, folder, false) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in list_dir(folder) {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || !kind.is_file() || !name.ends_with(".jsonl") || name == "index.jsonl" {
            continue;
        }
        out.push((name[..name.len() - 6].to_owned(), folder.join(&name)));
    }
    out
}

/// One entry of a page, with where it is.
#[derive(Clone, Debug)]
pub struct PageEntry {
    pub entity_type: &'static str,
    pub store: &'static str,
    pub slug: String,
    pub record: Option<Value>,
    pub entry: Value,
}

/// Every entry of every page of people and groups, with the row of its page.
pub fn read_all_people_and_group_entries(dir: &Path) -> Vec<PageEntry> {
    let mut out = Vec::new();
    for entity_type in ["person", "group"] {
        let index = read_entity_index(dir, entity_type);
        for (slug, full) in page_files(dir, &entity_dir(dir, entity_type)) {
            if !is_slug(&slug) || !is_safe_path(dir, &full, false) {
                continue;
            }
            let record = index.iter().find(|r| r.text("slug") == Some(&slug)).cloned();
            for entry in read_jsonl_file(&full) {
                if entry.text("id").is_none() {
                    continue;
                }
                out.push(PageEntry { entity_type, store: store_name(entity_type), slug: slug.clone(), record: record.clone(), entry });
            }
        }
    }
    out
}

/// An entry of a page as a document of the full-text index, with the page's names before its text.
fn named_fts_doc(entry: &Value, entity_type: &str, record: &Value) -> FtsDoc {
    let mut prefix: Vec<String> = Vec::new();
    if let Some(name) = record.filled("name") {
        prefix.push(name.to_owned());
    }
    if !record.list("aliases").is_empty() {
        prefix.push(strings_at(record, "aliases").join(" "));
    }
    if let Some(relation) = record.filled("relation") {
        prefix.push(relation.to_owned());
    }
    let text = entry.at("text");
    let own = if text.is_null() { String::new() } else { js::string(text) };
    let mut doc = to_fts_doc(entry, store_name(entity_type), "", "");
    doc.body = if prefix.is_empty() { own } else { format!("{}: {}", prefix.join(" · "), own) };
    doc
}

/// Puts an entry in the index, or takes it out when it is no longer live.
pub fn upsert_named_fts(ws: &dyn Ground, entry: &Value, entity_type: &str, record: &Value) {
    let Some(index) = ws.index() else { return };
    if is_live_entry(entry) {
        index.upsert(&named_fts_doc(entry, entity_type, record));
    } else if let Some(id) = entry.text("id") {
        index.delete(id);
    }
}

/// Takes entries out of the index.
pub fn delete_named_fts(ws: &dyn Ground, entry_ids: &[String]) {
    let Some(index) = ws.index() else { return };
    for id in entry_ids.iter().filter(|id| !id.is_empty()) {
        index.delete(id);
    }
}

// ── Who sees what ──

/// The entries of a page a bot may see, and whether it sees the page at all.
pub struct Visible {
    pub visible: bool,
    pub entries: Vec<Value>,
}

/// What a caller may see of a page. A child's page is the bot's own facts only (§6.2).
pub fn visible_entries_for_bot(
    ws: &dyn Ground,
    bot_id: &str,
    entity_type: &str,
    record: Option<&Value>,
    entries: &[Value],
    caller: &str,
    scoped: bool,
) -> Result<Visible, Failure> {
    let (visible, entries) = seen_of_page(ws, bot_id, entity_type, record, entries, caller, scoped)?;
    Ok(Visible { visible, entries: entries.into_iter().cloned().collect() })
}

/// [`visible_entries_for_bot`], without copying the entries.
fn seen_of_page<'a>(
    ws: &dyn Ground,
    bot_id: &str,
    entity_type: &str,
    record: Option<&Value>,
    entries: &'a [Value],
    caller: &str,
    scoped: bool,
) -> Result<(bool, Vec<&'a Value>), Failure> {
    let raw_live = entries.iter().filter(|e| is_live_entry(e));
    let is_scoped = scoped || record.is_some_and(|r| r.yes("_scopedCollision"));
    let scope: Option<Vec<String>> = record.filter(|_| is_scoped).map(|r| strings_at(r, "bots")).filter(|b| !b.is_empty());
    let live: Vec<&Value> = match &scope {
        Some(scope) => raw_live.filter(|e| e.list("bots").iter().any(|b| b.as_str().is_some_and(|b| scope.iter().any(|s| s == b)))).collect(),
        None => raw_live.collect(),
    };
    if caller == "owner" || bot_id == OWNER_SCOPE {
        return Ok((true, live));
    }
    let id = crate::files::safe_bot_id(bot_id)?;
    let is_child =
        entity_type == "person" && is_child_relation(record.and_then(|r| r.text("relation")), record.is_some_and(|r| r.at("isChild") == &Value::Bool(true)));
    if is_child {
        let own: Vec<&Value> = live.iter().filter(|e| e.list("bots").iter().any(|b| b.as_str() == Some(id))).copied().collect();
        let has_meta = record.is_some_and(|r| r.list("bots").iter().any(|b| b.as_str() == Some(id)));
        return Ok((!own.is_empty() || (live.is_empty() && has_meta), own));
    }
    let seen: Vec<&Value> = live.iter().filter(|e| can_bot_see_entry(ws, id, e)).copied().collect();
    if !seen.is_empty() {
        return Ok((true, seen));
    }
    if let Some(record) = record.filter(|_| live.is_empty()) {
        return Ok((can_bot_see_entry(ws, id, &meta_entry(entity_type, record, record.at("bots").clone())), Vec::new()));
    }
    Ok((false, Vec::new()))
}

/// Whether a bot sees a page at all.
pub fn can_bot_see_entity(ws: &dyn Ground, bot_id: &str, entity_type: &str, record: &Value, entries: &[Value], scoped: bool) -> Result<bool, Failure> {
    Ok(visible_entries_for_bot(ws, bot_id, entity_type, Some(record), entries, "bot", scoped)?.visible)
}

/// Whether the guard lets a text into a prompt: no secret, no sensitive detail.
pub fn prompt_safe(ws: &dyn Ground, text: &str) -> bool {
    continuity_guard(&Value::String(text.to_owned()), &GuardOptions { ground: Some(ws), forbid_sensitive: true, ..GuardOptions::default() }).is_ok()
}

/// The rows of a page index, and for each whether another row has its slug.
struct Rows {
    all: Vec<Value>,
    shared: Vec<bool>,
}

/// A kind and a slug.
type Page = (&'static str, String);

/// What the views of several bots are made of, read and checked once for all of them: the pages, the bank, and the guard's word on a
/// text. Nothing in here depends on a bot. It lives for one rebuild, as the files may change after it.
pub struct Once<'a> {
    ws: &'a dyn Ground,
    safe: RefCell<HashMap<String, bool>>,
    rows: RefCell<HashMap<&'static str, Rc<Rows>>>,
    slugs: RefCell<HashMap<&'static str, Rc<Vec<String>>>>,
    pages: RefCell<HashMap<Page, Rc<Vec<Value>>>>,
    bank: OnceCell<Vec<Value>>,
}

impl<'a> Once<'a> {
    pub fn new(ws: &'a dyn Ground) -> Self {
        Self { ws, safe: RefCell::default(), rows: RefCell::default(), slugs: RefCell::default(), pages: RefCell::default(), bank: OnceCell::new() }
    }

    /// [`prompt_safe`], which costs dozens of patterns a text.
    fn safe(&self, text: &str) -> bool {
        if let Some(known) = self.safe.borrow().get(text) {
            return *known;
        }
        let safe = prompt_safe(self.ws, text);
        self.safe.borrow_mut().insert(text.to_owned(), safe);
        safe
    }

    fn rows(&self, entity_type: &'static str) -> Rc<Rows> {
        let make = || {
            let all = read_entity_index(self.ws.dir(), entity_type);
            let mut count: HashMap<&str, usize> = HashMap::new();
            for record in &all {
                *count.entry(record.text("slug").unwrap_or_default()).or_default() += 1;
            }
            let shared = all.iter().map(|record| count.get(record.text("slug").unwrap_or_default()).is_some_and(|n| *n > 1)).collect();
            Rc::new(Rows { all, shared })
        };
        self.rows.borrow_mut().entry(entity_type).or_insert_with(make).clone()
    }

    /// The slugs that have a page file.
    fn slugs(&self, entity_type: &'static str) -> Rc<Vec<String>> {
        let make = || Rc::new(page_files(self.ws.dir(), &entity_dir(self.ws.dir(), entity_type)).into_iter().map(|(slug, _)| slug).collect());
        self.slugs.borrow_mut().entry(entity_type).or_insert_with(make).clone()
    }

    fn page(&self, entity_type: &'static str, slug: &str) -> Result<Rc<Vec<Value>>, Failure> {
        let key = (entity_type, slug.to_owned());
        if let Some(known) = self.pages.borrow().get(&key) {
            return Ok(known.clone());
        }
        let page = Rc::new(read_entity_entries(self.ws.dir(), entity_type, slug)?);
        self.pages.borrow_mut().insert(key, page.clone());
        Ok(page)
    }

    /// The entries of the bank that may be in a domain view of some bot.
    fn bank(&self) -> &[Value] {
        self.bank.get_or_init(|| {
            let fits = |entry: &Value| {
                is_live_entry(entry)
                    && entry.text("sensitivity") == Some("normal")
                    && num_of(entry, "confidence") >= PEOPLE_INDEX_CONFIDENCE_MIN
                    && entry.text("domain").is_some_and(|domain| PUBLIC_DOMAINS.contains(&domain))
            };
            read_all_bank_entries(self.ws.dir()).into_iter().filter(fits).collect()
        })
    }
}

/// Whether a bot may read the summary of a page row. Fails closed on a sensitive or unguarded text.
pub fn can_bot_see_record_summary(ws: &dyn Ground, bot_id: &str, entity_type: &str, record: &Value, caller: &str) -> Result<bool, Failure> {
    summary_is_for_bot(&Once::new(ws), bot_id, entity_type, record, caller)
}

fn summary_is_for_bot(once: &Once<'_>, bot_id: &str, entity_type: &str, record: &Value, caller: &str) -> Result<bool, Failure> {
    let ws = once.ws;
    let Some(summary) = record.filled("summary") else { return Ok(false) };
    if entity_type == "person" && is_child_relation(record.text("relation"), record.at("isChild") == &Value::Bool(true)) {
        return Ok(false);
    }
    if caller == "owner" || bot_id == OWNER_SCOPE {
        return Ok(true);
    }
    let id = crate::files::safe_bot_id(bot_id)?;
    // The guard refuses what is sensitive too.
    if !once.safe(summary) {
        return Ok(false);
    }
    let sees = |bots: Vec<String>| can_bot_see_entry(ws, id, &meta_entry(entity_type, record, ids_value(&bots)));
    let summary_bots = strings_at(record, "summaryBots");
    if !summary_bots.is_empty() {
        return Ok(sees(summary_bots));
    }
    if let Some(by) = record.filled("summaryBy").filter(|by| *by != "owner") {
        return Ok(sees(vec![by.to_owned()]));
    }
    let owners = strings_at(record, "bots");
    if owners.is_empty() {
        return Ok(false);
    }
    if owners.len() == 1 {
        return Ok(sees(owners));
    }
    Ok(owners.into_iter().all(|owner| sees(vec![owner])))
}

/// A page row as a bot may read it: only the bots it can see, and the summary when it may.
pub fn sanitize_record_for_bot(ws: &dyn Ground, bot_id: &str, entity_type: &str, record: &Value, visible_entries: &[Value]) -> Result<Value, Failure> {
    let id = crate::files::safe_bot_id(bot_id)?;
    let mut seen_bots: Vec<String> = Vec::new();
    let add = |b: &str, seen: &mut Vec<String>| {
        if (b == id || can_bot_see_entry(ws, id, &meta_entry(entity_type, record, json!([b])))) && !seen.iter().any(|s| s == b) {
            seen.push(b.to_owned());
        }
    };
    for entry in visible_entries {
        for b in entry.list("bots").iter().filter_map(Value::as_str) {
            add(b, &mut seen_bots);
        }
    }
    for b in record.list("bots").iter().filter_map(Value::as_str) {
        add(b, &mut seen_bots);
    }
    let allow_summary = can_bot_see_record_summary(ws, id, entity_type, record, "bot")?;
    let mut out = Map::new();
    out.insert("slug".into(), record.at("slug").clone());
    out.insert("name".into(), record.at("name").clone());
    out.insert("aliases".into(), json!(strings_at(record, "aliases")));
    out.insert("relation".into(), json!(record.text("relation").unwrap_or_default()));
    if record.yes("isChild") {
        out.insert("isChild".into(), Value::Bool(true));
    }
    if let Some(summary) = record.filled("summary").filter(|_| allow_summary) {
        out.insert("summary".into(), json!(summary));
    }
    out.insert("lastSeen".into(), or_zero(record, "lastSeen"));
    out.insert("mentions".into(), record.at("mentions").clone());
    out.insert("mentionCount".into(), or_zero(record, "mentionCount"));
    out.insert("bots".into(), ids_value(&seen_bots));
    out.insert("createdAt".into(), or_zero(record, "createdAt"));
    out.insert("updatedAt".into(), or_zero(record, "updatedAt"));
    Ok(Value::Object(out))
}

fn or_zero(record: &Value, key: &str) -> Value {
    match record.get(key) {
        Some(v) if !v.is_null() => v.clone(),
        _ => json!(0),
    }
}

/// How well a row answers a query: a slug 100, a name 95, an alias 90, a start 70, a part 55, a relation 40.
pub fn entity_matches_query(record: &Value, q_lower: &str) -> i32 {
    if q_lower.is_empty() {
        return 0;
    }
    let slug = record.text("slug").unwrap_or_default().to_lowercase();
    let name = record.text("name").unwrap_or_default().to_lowercase();
    let aliases: Vec<String> = strings_at(record, "aliases").iter().map(|a| a.to_lowercase()).collect();
    if slug == q_lower {
        100
    } else if name == q_lower {
        95
    } else if aliases.iter().any(|a| a == q_lower) {
        90
    } else if name.starts_with(q_lower) || aliases.iter().any(|a| a.starts_with(q_lower)) {
        70
    } else if name.contains(q_lower) || aliases.iter().any(|a| a.contains(q_lower)) {
        55
    } else if record.filled("relation").is_some_and(|r| r.to_lowercase().contains(q_lower)) {
        40
    } else {
        0
    }
}

/// What a page lookup found.
pub struct Match {
    pub entity_type: &'static str,
    pub record: Value,
    pub entries: Vec<Value>,
    pub visible_entries: Vec<Value>,
    pub score: i32,
    pub closeness: f64,
}

/// How a page is looked for.
pub struct Lookup<'a> {
    pub bot_id: Option<&'a str>,
    pub caller: &'a str,
    pub query: &'a str,
    pub slug: &'a str,
    pub kind: &'a Value,
    pub now: i64,
}

fn kinds_of(kind: &Value, all: bool) -> Result<Vec<&'static str>, Failure> {
    let named = !kind.is_null() && !matches!(kind, Value::String(s) if s.is_empty() || (all && s == "all"));
    if named { Ok(vec![normalize_entity_type(kind)?]) } else { Ok(vec!["person", "group"]) }
}

/// Finds a page by slug, name or alias, within what the caller may see; the nearest wins a tie.
pub fn resolve_entity(ws: &dyn Ground, lookup: &Lookup) -> Result<Option<Match>, Failure> {
    let types = kinds_of(lookup.kind, false)?;
    let slug_lower = js::trim(lookup.slug).to_lowercase();
    let query_lower = js::trim(lookup.query).to_lowercase();
    let needle = if slug_lower.is_empty() { query_lower } else { slug_lower.clone() };
    if needle.is_empty() {
        return Ok(None);
    }
    let mut best: Option<Match> = None;
    for entity_type in types {
        for record in rows_for(ws, entity_type, lookup.caller, lookup.bot_id)? {
            let rec_slug = record.text("slug").unwrap_or_default().to_owned();
            let score = if slug_lower.is_empty() {
                entity_matches_query(&record, &needle)
            } else if rec_slug == slug_lower {
                100
            } else {
                0
            };
            if score <= 0 {
                continue;
            }
            let entries = read_entity_entries(ws.dir(), entity_type, &rec_slug)?;
            let vis = visible_entries_for_bot(ws, lookup.bot_id.unwrap_or_default(), entity_type, Some(&record), &entries, lookup.caller, false)?;
            if !vis.visible {
                continue;
            }
            let closeness = compute_closeness(&record, lookup.now);
            let better = match &best {
                None => true,
                Some(b) => {
                    score > b.score
                        || (score == b.score && closeness > b.closeness)
                        || (score == b.score && closeness == b.closeness && rec_slug.as_str() < b.record.text("slug").unwrap_or_default())
                }
            };
            if better {
                best = Some(Match { entity_type, record, entries, visible_entries: vis.entries, score, closeness });
            }
        }
    }
    Ok(best)
}

/// The kinds a list or search asks for (`all` and nothing are both kinds).
pub fn list_kinds(kind: &Value) -> Result<Vec<&'static str>, Failure> {
    kinds_of(kind, true)
}

// ── Drawing ──

/// A summary of at most 80 characters, cut at a word.
pub fn trim_to_summary(raw: &str) -> String {
    let clean = clean_line_text(raw, PEOPLE_SUMMARY_MAX_CHARS + 20);
    if clean.is_empty() {
        return String::new();
    }
    if js::len(&clean) <= PEOPLE_SUMMARY_MAX_CHARS {
        return clean;
    }
    let cut = js::trim(&replace_all(&LAST_WORD, js::head(&clean, PEOPLE_SUMMARY_MAX_CHARS - 1), "")).to_owned();
    let base = if cut.is_empty() { js::head(&clean, PEOPLE_SUMMARY_MAX_CHARS - 1).to_owned() } else { cut };
    format!("{}…", js::trim(&base))
}

fn num_of(entry: &Value, key: &str) -> f64 {
    number_or_zero(entry.at(key))
}

fn updated_or_created(entry: &Value) -> f64 {
    let v = first_present(entry, &["updatedAt", "createdAt"]);
    number_or_zero(v)
}

fn cmp_desc(a: f64, b: f64) -> std::cmp::Ordering {
    b.partial_cmp(&a).unwrap_or(std::cmp::Ordering::Equal)
}

fn format_people_index_line(once: &Once<'_>, entity_type: &str, record: &Value, visible: &[&Value], bot_id: &str) -> Result<String, Failure> {
    let name = clean_single_line(record.at("name"), 80);
    if name.is_empty() {
        return Ok(String::new());
    }
    if entity_type == "person" && is_child_relation(record.text("relation"), record.at("isChild") == &Value::Bool(true)) {
        let relation = match record.filled("relation") {
            Some(r) => clean_line_text(r, 40),
            None => "child".to_owned(),
        };
        let line = format!("- {name} · {relation}");
        return Ok(if once.safe(&line) { line } else { String::new() });
    }
    let mut qualifying: Vec<&Value> =
        visible.iter().filter(|e| e.text("sensitivity") != Some("sensitive") && num_of(e, "confidence") >= PEOPLE_INDEX_CONFIDENCE_MIN).copied().collect();
    qualifying.sort_by(|a, b| cmp_desc(num_of(a, "confidence"), num_of(b, "confidence")).then_with(|| cmp_desc(updated_or_created(a), updated_or_created(b))));
    // Only the best one is told, so the guard looks no further than the first it lets through.
    let best = qualifying.into_iter().find(|e| e.text("text").is_some_and(|t| once.safe(t)));
    let allow_summary = summary_is_for_bot(once, bot_id, entity_type, record, "bot")?;
    let explicit = if allow_summary { record.filled("summary").map(trim_to_summary).unwrap_or_default() } else { String::new() };
    let summary_ok = !explicit.is_empty() && once.safe(&explicit);
    if best.is_none() && !summary_ok {
        return Ok(String::new());
    }
    let summary = if summary_ok { explicit } else { best.map(|e| trim_to_summary(e.text("text").unwrap_or_default())).unwrap_or_default() };
    let safe_aliases: Vec<String> = strings_at(record, "aliases").into_iter().filter(|a| once.safe(a)).collect();
    let alias_part = if safe_aliases.is_empty() { String::new() } else { format!(" ({})", safe_aliases.join(", ")) };
    let fallback = if entity_type == "group" { "group" } else { "" };
    let relation = clean_line_text(record.filled("relation").unwrap_or(fallback), 40);
    let mut parts = vec![format!("- {name}{alias_part}")];
    if !relation.is_empty() {
        parts.push(relation);
    }
    if !summary.is_empty() {
        parts.push(summary);
    }
    let line = parts.join(" · ");
    Ok(if once.safe(&line) { line } else { String::new() })
}

struct Candidate {
    entity_type: &'static str,
    slug: String,
    closeness: f64,
    last_seen: f64,
    line: String,
}

/// The body of a bot's people index: one line a page, the nearest first, within what it may see and
/// within `max_bytes` (the last lines go).
pub fn render_people_index_for_bot(ws: &dyn Ground, bot_id: &str, now: i64, max_bytes: usize) -> Result<String, Failure> {
    render_people_index(&Once::new(ws), bot_id, now, max_bytes)
}

fn render_people_index(once: &Once<'_>, bot_id: &str, now: i64, max_bytes: usize) -> Result<String, Failure> {
    let ws = once.ws;
    let id = crate::files::safe_bot_id(bot_id)?;
    let mut candidates: Vec<Candidate> = Vec::new();
    for entity_type in ["person", "group"] {
        let mut seen: HashSet<String> = HashSet::new();
        let consider = |record: &Value, candidates: &mut Vec<Candidate>| -> Result<(), Failure> {
            let slug = record.text("slug").unwrap_or_default().to_owned();
            let entries = once.page(entity_type, &slug)?;
            let (visible, seen) = seen_of_page(ws, id, entity_type, Some(record), &entries, "bot", false)?;
            if !visible {
                return Ok(());
            }
            if entity_type == "person" && is_child_relation(record.text("relation"), record.at("isChild") == &Value::Bool(true)) {
                let qualifies = seen.iter().any(|e| num_of(e, "confidence") >= SENSITIVE_CONFIDENCE_MIN)
                    || (entries.is_empty() && record.list("bots").iter().any(|b| b.as_str() == Some(id)));
                if !qualifies {
                    return Ok(());
                }
            }
            let line = format_people_index_line(once, entity_type, record, &seen, id)?;
            if line.is_empty() {
                return Ok(());
            }
            candidates.push(Candidate { entity_type, slug, closeness: compute_closeness(record, now), last_seen: num_of(record, "lastSeen"), line });
            Ok(())
        };
        let rows = once.rows(entity_type);
        for (record, shared) in rows.all.iter().zip(&rows.shared) {
            if !*shared {
                seen.insert(record.text("slug").unwrap_or_default().to_owned());
                consider(record, &mut candidates)?;
            } else if is_record_in_bot_scope(ws, id, entity_type, record, &rows.all, "bot")? {
                seen.insert(record.text("slug").unwrap_or_default().to_owned());
                let mut row = record.clone();
                row.put("_scopedCollision", true);
                consider(&row, &mut candidates)?;
            }
        }
        // Pages with no row in the index (migrated ones) count too.
        for slug in once.slugs(entity_type).iter() {
            if !is_slug(slug) || seen.contains(slug) {
                continue;
            }
            let entries = once.page(entity_type, slug)?;
            let live: Vec<&Value> = entries.iter().filter(|e| is_live_entry(e)).collect();
            if live.is_empty() {
                continue;
            }
            let last_seen = live.iter().map(|e| updated_or_created(e)).filter(|n| n.is_finite()).fold(0.0_f64, f64::max);
            let mut bots: Vec<String> = Vec::new();
            for e in &live {
                for b in e.list("bots").iter().filter_map(Value::as_str) {
                    if !bots.iter().any(|x| x == b) {
                        bots.push(b.to_owned());
                    }
                }
            }
            let last = js::number(last_seen);
            let last_value: Value = serde_json::from_str(&last).unwrap_or(json!(0));
            let record = json!({
                "slug": slug, "name": slug, "aliases": [], "relation": "", "lastSeen": last_value,
                "mentions": if last_seen > 0.0 { json!([last_value]) } else { json!([]) },
                "mentionCount": live.len(), "bots": bots, "createdAt": last_value, "updatedAt": last_value,
            });
            consider(&record, &mut candidates)?;
        }
    }
    candidates.sort_by(|a, b| {
        cmp_desc(a.closeness, b.closeness)
            .then_with(|| cmp_desc(a.last_seen, b.last_seen))
            .then_with(|| match (a.entity_type == b.entity_type, a.entity_type == "person") {
                (true, _) => std::cmp::Ordering::Equal,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => std::cmp::Ordering::Greater,
            })
            .then_with(|| locale_cmp(&a.slug, &b.slug))
    });
    let mut lines: Vec<String> = Vec::new();
    let mut bytes = 0;
    for item in &candidates {
        let extra = if lines.is_empty() { item.line.len() } else { 1 + item.line.len() };
        if bytes + extra > max_bytes {
            break;
        }
        lines.push(item.line.clone());
        bytes += extra;
    }
    Ok(lines.join("\n"))
}

/// `memory/<botId>/derived/people-index.md`.
pub fn people_index_derived_path(dir: &Path, bot_id: &str) -> Result<PathBuf, Failure> {
    Ok(bot_memory_dir(dir, bot_id)?.join("derived").join("people-index.md"))
}

/// Writes a bot's people index file, or takes it away when there is nothing to say.
pub fn rebuild_people_index_for_bot(ws: &dyn Ground, bot_id: &str, now: i64) -> Result<bool, Failure> {
    let id = crate::files::safe_bot_id(bot_id)?.to_owned();
    make_views(ws, std::slice::from_ref(&id), Which { people: Some(now), domains: false }).map(|said| said.people)
}

fn write_people_index(dir: &Path, id: &str, content: &str) -> Result<bool, Failure> {
    let out = people_index_derived_path(dir, id)?;
    if !is_safe_path(dir, &out, true) {
        return Ok(false);
    }
    if content.is_empty() {
        if out.exists() {
            let _ = fs::remove_file(&out);
        }
        return Ok(false);
    }
    make_dirs(&bot_memory_dir(dir, id)?.join("derived"), None).map_err(|e| e.to_string())?;
    write_view(&out, content)?;
    Ok(true)
}

/// Writes a file of the views when it says something else than before. Each write is flushed to the disk, which can take longer than
/// everything else, and most views stay as they are.
fn write_view(file: &Path, content: &str) -> Result<(), Failure> {
    let data = format!("{content}\n");
    if fs::read(file).is_ok_and(|held| held == data.as_bytes()) {
        return Ok(());
    }
    bk_credentials::atomic::write_atomic(file, data.as_bytes()).map_err(|e| e.to_string())
}

// ── Making the views ──

/// Which views to make: the people index as of a time, the domain files.
#[derive(Clone, Copy)]
struct Which {
    people: Option<i64>,
    domains: bool,
}

/// Whether there was anything to say in the last bot's people index and domain files.
#[derive(Clone, Copy, Default)]
struct Said {
    people: bool,
    domains: bool,
}

/// One bot's views, not written yet.
struct Views<'a> {
    id: &'a str,
    people: Option<String>,
    domains: Option<Domains>,
}

/// Held while views are written, and while a deleted bot's folder is taken away.
pub(crate) static WRITING: Mutex<()> = Mutex::new(());

/// Makes the views of these bots and writes those that changed.
///
/// It may run while somebody changes the memories, as the state need not be held. Views of what was there before must then not take the
/// place of newer ones: a fact that was erased would be back. So before it writes it looks whether the files it read are still the same.
/// Whoever changes them makes the views again afterwards, and waits here for a write that goes on.
fn make_views(ws: &dyn Ground, ids: &[String], which: Which) -> Result<Said, Failure> {
    for _ in 0..3 {
        let before = stamps(ws.dir());
        let views = draw_views(ws, ids, which)?;
        let _writing = WRITING.lock();
        if stamps(ws.dir()) == before {
            return write_views(ws.dir(), &views);
        }
    }
    let _writing = WRITING.lock();
    write_views(ws.dir(), &draw_views(ws, ids, which)?)
}

fn draw_views<'a>(ws: &dyn Ground, ids: &'a [String], which: Which) -> Result<Vec<Views<'a>>, Failure> {
    let once = Once::new(ws);
    let draw = |id: &'a String| {
        Ok(Views {
            id,
            people: which.people.map(|now| render_people_index(&once, id, now, PEOPLE_PROMPT_MAX_BYTES)).transpose()?,
            domains: which.domains.then(|| render_domains(&once, id, caps::DOMAIN_DIGEST_BYTES, caps::DOMAIN_VIEW_BYTES)).transpose()?,
        })
    };
    ids.iter().map(draw).collect()
}

fn write_views(dir: &Path, views: &[Views<'_>]) -> Result<Said, Failure> {
    let mut said = Said::default();
    for view in views {
        if let Some(content) = &view.people {
            said.people = write_people_index(dir, view.id, content)?;
        }
        if let Some(domains) = &view.domains {
            said.domains = write_domains(dir, view.id, domains)?;
        }
    }
    Ok(said)
}

/// What tells whether a file is still the one that was read: its place, its length, when it was written, and on Unix which file it is.
type Stamp = (PathBuf, u64, Option<std::time::SystemTime>, u64);

/// The stamps of every file the views are made of.
fn stamps(dir: &Path) -> Vec<Stamp> {
    let mut files: Vec<PathBuf> = BANK_KINDS.iter().filter_map(|kind| crate::files::owner_bank_path(dir, kind).ok()).collect();
    for entity_type in ["person", "group"] {
        files.push(entity_index_path(dir, entity_type));
        files.extend(page_files(dir, &entity_dir(dir, entity_type)).into_iter().map(|(_, file)| file));
    }
    files.sort();
    let stamp = |file: PathBuf| {
        let meta = fs::symlink_metadata(&file).ok()?;
        #[cfg(unix)]
        let inode = std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(not(unix))]
        let inode = 0;
        Some((file, meta.len(), meta.modified().ok(), inode))
    };
    files.into_iter().filter_map(stamp).collect()
}

/// The bots to make views for: those named that are ids, or every bot with memory and every bot.
pub fn bots_to_rebuild(ws: &dyn Ground, bot_ids: Option<&[String]>) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let mut add = |id: &str| {
        if is_bot_id(id) && !ids.iter().any(|x| x == id) {
            ids.push(id.to_owned());
        }
    };
    match bot_ids.filter(|b| !b.is_empty()) {
        Some(named) => named.iter().for_each(|id| add(id)),
        None => {
            list_memory_bot_ids(ws.dir()).iter().for_each(|id| add(id));
            ws.bots().iter().for_each(|b| add(&b.id));
        }
    }
    ids
}

/// Makes the people index of these bots (all of them when none are named).
pub fn rebuild_all_people_indexes(ws: &dyn Ground, bot_ids: Option<&[String]>, now: i64) -> Result<Vec<String>, Failure> {
    let ids = bots_to_rebuild(ws, bot_ids);
    make_views(ws, &ids, Which { people: Some(now), domains: false })?;
    Ok(ids)
}

/// Makes the people index and the domain files of these bots (all of them when none are named).
pub fn rebuild_derived(ws: &dyn Ground, bot_ids: Option<&[String]>, now: i64) -> Result<Vec<String>, Failure> {
    let ids = bots_to_rebuild(ws, bot_ids);
    make_views(ws, &ids, Which { people: Some(now), domains: true })?;
    Ok(ids)
}

/// A page as Markdown, for the owner or a bot, within what the caller may see.
pub fn render_entity_markdown(
    ws: &dyn Ground,
    entity_type: &str,
    record: &Value,
    entries: &[Value],
    bot_id: &str,
    caller: &str,
    include_ids: bool,
) -> Result<String, Failure> {
    let vis = visible_entries_for_bot(ws, bot_id, entity_type, Some(record), entries, caller, false)?;
    if !vis.visible {
        return Ok(String::new());
    }
    let mut lines = vec![format!("# {}", js::string(record.at("name"))), format!("Type: {entity_type}"), format!("Slug: {}", js::string(record.at("slug")))];
    if !record.list("aliases").is_empty() {
        lines.push(format!("Aliases: {}", strings_at(record, "aliases").join(", ")));
    }
    if let Some(relation) = record.filled("relation") {
        lines.push(format!("Relation: {relation}"));
    }
    if record.yes("isChild") {
        lines.push("Child: yes".to_owned());
    }
    if let Some(summary) = record.filled("summary")
        && can_bot_see_record_summary(ws, bot_id, entity_type, record, caller)?
    {
        lines.push(format!("Summary: {summary}"));
    }
    let last_seen = num_of(record, "lastSeen");
    if last_seen > 0.0 {
        lines.push(format!("Last seen: {}", time::iso(last_seen as i64).chars().take(10).collect::<String>()));
    }
    lines.push(String::new());
    lines.push("## Facts".to_owned());
    let mut sorted = vis.entries.clone();
    sorted.sort_by(|a, b| cmp_desc(updated_or_created(a), updated_or_created(b)));
    if sorted.is_empty() {
        lines.push("- No facts recorded yet.".to_owned());
    }
    for entry in &sorted {
        let mut tags: Vec<String> = Vec::new();
        if let Some(c) = entry.get("confidence").and_then(finite) {
            tags.push(format!("{}%", js::number(js::round(c * 100.0))));
        }
        if entry.text("sensitivity") == Some("sensitive") {
            tags.push("sensitive".to_owned());
        }
        let meta = if tags.is_empty() { String::new() } else { format!(" ({})", tags.join(", ")) };
        let text = js::string(entry.at("text"));
        lines.push(if include_ids { format!("- [{}] {text}{meta}", js::string(entry.at("id"))) } else { format!("- {text}{meta}") });
    }
    Ok(lines.join("\n"))
}

// ── Domain profiles ──

/// The views of the domains for one bot: the digest line for the prompt and a page for each.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Domains {
    pub digest: String,
    pub pages: Vec<(String, String)>,
}

/// The domain views of a bot from the bank entries it sees. `health` and `finance` never appear.
pub fn render_domains_for_bot(ws: &dyn Ground, bot_id: &str, max_digest_bytes: usize, max_domain_bytes: usize) -> Result<Domains, Failure> {
    render_domains(&Once::new(ws), bot_id, max_digest_bytes, max_domain_bytes)
}

fn render_domains(once: &Once<'_>, bot_id: &str, max_digest_bytes: usize, max_domain_bytes: usize) -> Result<Domains, Failure> {
    let ws = once.ws;
    let id = crate::files::safe_bot_id(bot_id)?;
    let mut by_domain: Vec<(&str, Vec<&Value>)> = PUBLIC_DOMAINS.iter().map(|d| (*d, Vec::new())).collect();
    for entry in once.bank() {
        let Some(domain) = entry.text("domain") else { continue };
        let Some(slot) = by_domain.iter_mut().find(|(d, _)| *d == domain) else { continue };
        if can_bot_see_entry(ws, id, entry) {
            slot.1.push(entry);
        }
    }
    let mut out = Domains::default();
    let mut digest_lines: Vec<String> = Vec::new();
    let mut digest_bytes = 0;
    for (domain, mut list) in by_domain {
        if list.is_empty() {
            continue;
        }
        list.sort_by(|a, b| {
            cmp_desc(num_of(a, "confidence"), num_of(b, "confidence"))
                .then_with(|| cmp_desc(updated_or_created(a), updated_or_created(b)))
                .then_with(|| locale_cmp(&text_of(a.at("id")), &text_of(b.at("id"))))
        });
        let mut page_lines = vec![format!("# {domain}"), String::new()];
        let mut page_bytes = page_lines.join("\n").len();
        let mut included: Vec<String> = Vec::new();
        for entry in list {
            // The page ends long before the entries do, so the guard is asked here and not for all of them.
            if !entry.text("text").is_some_and(|text| once.safe(text)) {
                continue;
            }
            let bullet = format!("- {}", clean_single_line(entry.at("text"), ENTRY_MAX));
            if !once.safe(&bullet) {
                continue;
            }
            let next = page_bytes + 1 + bullet.len();
            if next > max_domain_bytes {
                break;
            }
            page_lines.push(bullet);
            page_bytes = next;
            included.push(clean_single_line(entry.at("text"), 120));
        }
        if included.is_empty() {
            continue;
        }
        out.pages.push((domain.to_owned(), page_lines.join("\n")));
        let summary = included.iter().take(2).cloned().collect::<Vec<_>>().join("; ");
        let line = truncate_utf8_bytes(&format!("- {domain}: {summary}"), 220.min(max_digest_bytes) as i64);
        if !once.safe(&line) {
            continue;
        }
        let extra = if digest_lines.is_empty() { line.len() } else { 1 + line.len() };
        if digest_bytes + extra <= max_digest_bytes {
            digest_bytes += extra;
            digest_lines.push(line);
        }
    }
    out.digest = digest_lines.join("\n");
    Ok(out)
}

/// Makes the domain files of a bot again: a page a domain and the digest. Stale pages go.
pub fn rebuild_domains_for_bot(ws: &dyn Ground, bot_id: &str) -> Result<bool, Failure> {
    let id = crate::files::safe_bot_id(bot_id)?.to_owned();
    make_views(ws, std::slice::from_ref(&id), Which { people: None, domains: true }).map(|said| said.domains)
}

fn write_domains(dir: &Path, id: &str, Domains { digest, pages }: &Domains) -> Result<bool, Failure> {
    let root = bot_memory_dir(dir, id)?.join("derived");
    let digest_path = root.join("domains.md");
    let domains_dir = root.join("domains");
    if !is_safe_path(dir, &digest_path, true) {
        return Ok(false);
    }
    if domains_dir.exists() && is_safe_path(dir, &domains_dir, false) {
        for entry in list_dir(&domains_dir) {
            let Ok(name) = entry.file_name().into_string() else { continue };
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() || !kind.is_file() || !name.ends_with(".md") {
                continue;
            }
            let domain = &name[..name.len() - 3];
            if !pages.iter().any(|(d, _)| d == domain) || SENSITIVE_DOMAINS.contains(&domain) {
                let full = domains_dir.join(&name);
                if is_safe_path(dir, &full, false) {
                    let _ = fs::remove_file(&full);
                }
            }
        }
    }
    if !pages.is_empty() {
        make_dirs(&domains_dir, None).map_err(|e| e.to_string())?;
        for (domain, body) in pages {
            if SENSITIVE_DOMAINS.contains(&domain.as_str()) {
                continue;
            }
            let file = domains_dir.join(format!("{domain}.md"));
            if !is_safe_path(dir, &file, true) {
                continue;
            }
            write_view(&file, body)?;
        }
    }
    if digest.is_empty() {
        if digest_path.exists() {
            let _ = fs::remove_file(&digest_path);
        }
        return Ok(false);
    }
    make_dirs(&root, None).map_err(|e| e.to_string())?;
    write_view(&digest_path, digest)?;
    Ok(true)
}

/// Makes the domain files of these bots (all of them when none are named).
pub fn rebuild_all_domains(ws: &dyn Ground, bot_ids: Option<&[String]>) -> Result<Vec<String>, Failure> {
    let ids = bots_to_rebuild(ws, bot_ids);
    make_views(ws, &ids, Which { people: None, domains: true })?;
    Ok(ids)
}
