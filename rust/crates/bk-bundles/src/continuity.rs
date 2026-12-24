//! What a bot remembers and knows of people, as a bundle carries it: the files of its memory folder,
//! its entries in the owner's bank, and its rows in the owner's people and groups. Follows the
//! continuity part of `node-convert.mjs`.
//!
//! Only what is proven to be this bot's moves. Nothing is read through a link, and nothing is written
//! where a link or a path outside the bot's own folders would lead.

use std::{collections::HashMap, fs, path::Path};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_convert::text::{CONTINUITY_EXCLUDED_TOP, canonical_json, is_safe_id, is_safe_rel_path, is_safe_within_root, locale_compare};
use bk_memory::{
    access::Transfer,
    files::{owner_scope_dir, read_jsonl_file, write_jsonl_file},
    guard::{detect_sensitive_kind, is_child_relation},
};
use regex::Regex;

use crate::fsx::{below, io, mkdirs, read_text, sorted_entries, write_private};

fn failed(text: String) -> Error {
    Error::new(text)
}

/// The ids a move changed, so what points at an old chat, run or bot points at the new one.
#[derive(Default, Clone)]
pub struct IdMaps {
    pub source_bot: String,
    pub target_bot: String,
    pub chats: HashMap<String, String>,
    pub runs: HashMap<String, String>,
}

impl IdMaps {
    fn transfer(&self) -> Transfer<'_> {
        Transfer {
            source_bot_id: (!self.source_bot.is_empty()).then_some(self.source_bot.as_str()),
            target_bot_id: Some(self.target_bot.as_str()),
            chat_ids: Some(&self.chats),
            run_ids: Some(&self.runs),
        }
    }
}

fn jsonl_page() -> &'static Regex {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.-]{1,120}\.jsonl$").expect("a fixed pattern"));
    &RE
}

fn is_provenance_record(value: &Value) -> bool {
    value.is_object() && (value.at("source").is_object() || value.at("bots").is_array())
}

/// The id or slug a row of an index is found by.
pub fn entry_key(entry: &Value) -> String {
    bk_convert::manifest::named_entry_key(entry)
}

fn has_bot(entry: &Value, bot: &str) -> bool {
    entry.at("bots").as_array().is_some_and(|bots| bots.iter().any(|held| held.as_str() == Some(bot)))
}

fn sorted_by_key(map: Map) -> Map {
    let mut pairs: Vec<(String, Value)> = map.into_iter().collect();
    pairs.sort_by(|a, b| locale_compare(&a.0, &b.0));
    pairs.into_iter().collect()
}

// ── the files of the memory folder ───────────────────────────────────────────────────────────────

/// The text files of `memory/<bot>`, by their path in it, in name order. Links, temporary files, files over 4 MiB and what is
/// derived or kept only here are left out.
pub fn collect_files(ws_dir: &Path, bot: &str) -> Map {
    let mut files = Map::new();
    if !is_safe_id(bot) {
        return files;
    }
    let dir = ws_dir.join("memory").join(bot);
    if !dir.exists() || !is_safe_within_root(ws_dir, &dir, false) {
        return files;
    }
    let Ok(root) = bk_base::os::realpath(&dir) else { return files };
    walk(ws_dir, &root, &root, &mut files);
    sorted_by_key(files)
}

fn walk(ws_dir: &Path, root: &Path, current: &Path, files: &mut Map) {
    for entry in sorted_entries(current) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || name.ends_with(".tmp") {
            continue;
        }
        let full = current.join(&name);
        if !is_safe_within_root(ws_dir, &full, false) {
            continue;
        }
        let Ok(real) = bk_base::os::realpath(&full) else { continue };
        let Some(rel) = below(root, &real).filter(|rel| is_safe_rel_path(rel)) else { continue };
        let top = rel.split('/').next().unwrap_or_default();
        if CONTINUITY_EXCLUDED_TOP.contains(&top) {
            continue;
        }
        if kind.is_dir() {
            walk(ws_dir, root, &real, files);
        } else if kind.is_file() {
            let Ok(meta) = fs::symlink_metadata(&real) else { continue };
            if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
                continue;
            }
            if let Ok(text) = read_text(&real) {
                files.insert(rel, Value::String(text));
            }
        }
    }
}

fn remap_jsonl_text(text: &str, maps: &IdMaps) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in text.replace("\r\n", "\n").split('\n') {
        let trimmed = js::trim(line);
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(record) = serde_json::from_str::<Value>(trimmed)
            && is_provenance_record(&record)
            && let Ok(mapped) = bk_memory::access::remap_continuity_entry_provenance(&record, &maps.transfer())
        {
            out.push(js::stringify(&mapped));
            continue;
        }
        out.push(trimmed.to_owned());
    }
    if out.is_empty() { String::new() } else { out.join("\n") + "\n" }
}

/// What `write_files` found in what it wrote.
pub struct Written {
    pub has_premigration: bool,
    pub wrote_daily: bool,
}

/// Writes the memory files of a bundle into `memory/<bot>`, with the ids of the move carried over.
pub fn write_files(ws_dir: &Path, bot: &str, files: &Value, maps: &IdMaps, created: &mut dyn FnMut(&Path)) -> Result<Written> {
    let none = Written { has_premigration: false, wrote_daily: false };
    let Some(files) = files.as_object().filter(|files| !files.is_empty()) else { return Ok(none) };
    if !is_safe_id(bot) {
        return Ok(none);
    }
    let root = ws_dir.join("memory").join(bot);
    if !is_safe_within_root(ws_dir, &root, true) {
        return Err(failed("Refusing out-of-scope bot memory directory.".into()));
    }
    created(&root);
    mkdirs(&root)?;
    let root_real = bk_base::os::realpath(&root).map_err(io)?;
    let mut out = Written { has_premigration: false, wrote_daily: false };
    for (rel, text) in files {
        let Some(text) = text.as_str().filter(|_| is_safe_rel_path(rel)) else { continue };
        let top = rel.split('/').next().unwrap_or_default();
        if CONTINUITY_EXCLUDED_TOP.contains(&top) {
            continue;
        }
        let dest = bk_convert::text::normalize_path(&root_real.join(rel));
        if !dest.starts_with(&root_real) || dest == root_real || !is_safe_within_root(ws_dir, &dest, true) {
            return Err(failed(format!("Refusing out-of-scope continuity file path: {rel}")));
        }
        if let Some(parent) = dest.parent() {
            mkdirs(parent)?;
        }
        let content = if rel.ends_with(".jsonl") && top != ".premigration" { remap_jsonl_text(text, maps) } else { text.to_owned() };
        write_private(&dest, content.as_bytes())?;
        out.has_premigration |= top == ".premigration";
        out.wrote_daily |= top == "daily";
    }
    Ok(out)
}

// ── the owner's people and groups ────────────────────────────────────────────────────────────────

fn read_index(path: &Path) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(path) else { return Vec::new() };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    match &parsed {
        Value::Array(items) => items.clone(),
        Value::Object(_) => ["items", "entries", "people", "groups"].iter().find_map(|key| parsed.at(key).as_array().cloned()).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn write_index(path: &Path, items: &[Value]) -> Result<()> {
    if let Some(parent) = path.parent() {
        mkdirs(parent)?;
    }
    write_private(path, (js::stringify_indented(&Value::Array(items.to_vec()), 2) + "\n").as_bytes())
}

fn meta_signature(entry: &Value) -> String {
    match entry.as_object() {
        Some(fields) => {
            let mut rest = fields.clone();
            rest.shift_remove("bots");
            canonical_json(&Value::Object(rest))
        }
        None => String::new(),
    }
}

fn index_entry_without_bots(entry: &Value, bot: &str) -> Value {
    let mut safe = Map::new();
    for key in ["slug", "id", "name", "label"] {
        if let Some(text) = entry.text(key).filter(|text| !text.is_empty()) {
            safe.insert(key.into(), json!(text));
        }
    }
    safe.insert("bots".into(), json!([bot]));
    Value::Object(safe)
}

fn summary_is_authorized(entry: &Value, store: &str, bot: &str, original_bots: &[Value]) -> bool {
    let is_child = store == "people" && is_child_relation(entry.text("relation"), entry.at("isChild") == &Value::Bool(true));
    let summary = entry.text("summary").unwrap_or_default();
    if is_child || js::trim(summary).is_empty() || detect_sensitive_kind(summary, &json!({})).sensitive {
        return false;
    }
    let bound: Option<Vec<&str>> = entry.at("summaryBots").as_array().map(|bots| bots.iter().filter_map(Value::as_str).filter(|id| !id.is_empty()).collect());
    let alone = original_bots.len() == 1 && original_bots[0].as_str() == Some(bot);
    match bound {
        Some(bound) if !bound.is_empty() => bound.contains(&bot),
        _ => {
            let by = entry.at("summaryBy");
            by.as_str() == Some(bot) || (by.as_str() == Some("owner") && alone) || (!json::truthy(by) && alone)
        }
    }
}

/// The index rows and pages of one store (`people` or `groups`) that belong to the bot alone.
pub fn collect_named_slice(ws_dir: &Path, bot: &str, store: &str) -> Value {
    let empty = || json!({ "index": [], "pages": {} });
    let dir = owner_scope_dir(ws_dir).join(store);
    if !dir.exists() || !is_safe_within_root(ws_dir, &dir, false) {
        return empty();
    }
    let json_index = dir.join("index.json");
    let jsonl_index = dir.join("index.jsonl");
    let all: Vec<Value> = if json_index.exists() && is_safe_within_root(ws_dir, &json_index, false) {
        read_index(&json_index)
    } else if jsonl_index.exists() && is_safe_within_root(ws_dir, &jsonl_index, false) {
        read_jsonl_file(&jsonl_index)
    } else {
        Vec::new()
    };

    // Only records that name the bot are carried, and never a page of the old Markdown kind.
    let mut pages = Map::new();
    let mut matched: Vec<String> = Vec::new();
    for entry in sorted_entries(&dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) || name == "index.jsonl" || !jsonl_page().is_match(&name) {
            continue;
        }
        let full = dir.join(&name);
        if !is_safe_within_root(ws_dir, &full, false) {
            continue;
        }
        let mut records: Vec<Value> = read_jsonl_file(&full)
            .into_iter()
            .filter(|record| record.at("id").is_string() && has_bot(record, bot))
            .map(|mut record| {
                record.put("bots", json!([bot]));
                record
            })
            .collect();
        records.sort_by(|a, b| locale_compare(a.text("id").unwrap_or_default(), b.text("id").unwrap_or_default()));
        if !records.is_empty() {
            pages.insert(name.clone(), json!(records.iter().map(js::stringify).collect::<Vec<_>>().join("\n") + "\n"));
            matched.push(name.trim_end_matches(".jsonl").to_owned());
        }
    }

    let mut index: Vec<Value> = all
        .into_iter()
        .filter(|entry| {
            let key = entry_key(entry);
            !key.is_empty() && if entry.at("bots").is_array() { has_bot(entry, bot) } else { matched.contains(&key) }
        })
        .map(|entry| {
            if !entry.at("bots").is_array() {
                return index_entry_without_bots(&entry, bot);
            }
            let original: Vec<Value> = entry.list("bots").to_vec();
            let authorized = summary_is_authorized(&entry, store, bot, &original);
            let mut copy = entry;
            if authorized {
                copy.put("summaryBots", json!([bot]));
            } else {
                copy.drop_field("summary");
                copy.drop_field("summaryBy");
                copy.drop_field("summaryBots");
            }
            copy.put("bots", json!([bot]));
            copy
        })
        .collect();
    index.sort_by(|a, b| {
        let (ka, kb) = (entry_key(a), entry_key(b));
        if ka != kb { locale_compare(&ka, &kb) } else { locale_compare(&canonical_json(a), &canonical_json(b)) }
    });
    json!({ "index": index, "pages": Value::Object(sorted_by_key(pages)) })
}

fn parse_jsonl(content: &str) -> Vec<Value> {
    content.split('\n').filter_map(|line| serde_json::from_str::<Value>(js::trim(line)).ok()).filter(Value::is_object).collect()
}

/// Checks that a bundle's people or groups would go to places inside this workspace, and not through a link.
pub fn check_named_slice(ws_dir: &Path, store: &str, slice: &Value) -> Result<()> {
    let pages = slice.at("pages").as_object().cloned().unwrap_or_default();
    let dir = owner_scope_dir(ws_dir).join(store);
    let has_index = slice.at("index").as_array().is_some_and(|index| !index.is_empty());
    if has_index || !pages.is_empty() {
        if !is_safe_within_root(ws_dir, &dir, true) {
            return Err(failed(format!("Refusing out-of-scope {store} directory on destination.")));
        }
        if !is_safe_within_root(ws_dir, &dir.join("index.json"), true) {
            return Err(failed(format!("Refusing symlinked destination {store} index.json.")));
        }
    }
    for name in pages.keys() {
        if name == "index.jsonl" || !jsonl_page().is_match(name) {
            return Err(failed(format!("Refusing out-of-scope {store} page: {name}")));
        }
        if !is_safe_within_root(ws_dir, &dir.join(name), true) {
            return Err(failed(format!("Refusing symlinked destination {store} page: {name}")));
        }
    }
    Ok(())
}

/// Puts the rows and pages of a bundle's people or groups in the owner's store, joining a row that is already there, and
/// makes the bot's view of them again. Every file it changes is told to `touched` first.
pub fn import_named_slice(
    ground: &dyn bk_memory::ground::Ground,
    bot: &str,
    store: &str,
    slice: &Value,
    maps: &IdMaps,
    touched: &mut dyn FnMut(&Path),
) -> Result<()> {
    let ws_dir = ground.dir();
    let Some(slice) = slice.as_object() else { return Ok(()) };
    let slice = Value::Object(slice.clone());
    let index = slice.list("index").to_vec();
    let pages = slice.at("pages").as_object().cloned().unwrap_or_default();
    if index.is_empty() && pages.is_empty() {
        return Ok(());
    }
    let dir = owner_scope_dir(ws_dir).join(store);
    if !is_safe_within_root(ws_dir, &dir, true) {
        return Err(failed(format!("Refusing out-of-scope {store} store path.")));
    }
    mkdirs(&dir)?;
    let transfer = maps.transfer();

    if !index.is_empty() {
        let path = dir.join("index.json");
        if !is_safe_within_root(ws_dir, &path, true) {
            return Err(failed(format!("Refusing out-of-scope {store} index path.")));
        }
        let mut existing = read_index(&path);
        let mut dirty = false;
        for raw in &index {
            let key = entry_key(raw);
            if key.is_empty() {
                continue;
            }
            let mut incoming =
                if is_provenance_record(raw) { bk_memory::access::remap_continuity_entry_provenance(raw, &transfer).map_err(failed)? } else { raw.clone() };
            incoming.put("bots", json!([bot]));
            if incoming.text("summaryBy").is_some_and(|by| !by.is_empty() && by != "owner") {
                incoming.put("summaryBy", bot);
            }
            if incoming.text("summary").is_some_and(|summary| !js::trim(summary).is_empty()) {
                incoming.put("summaryBots", json!([bot]));
            } else {
                incoming.drop_field("summaryBots");
            }
            let signature = meta_signature(&incoming);
            match existing.iter().position(|held| entry_key(held) == key && meta_signature(held) == signature) {
                Some(at) => {
                    let mut bots: Vec<Value> = existing[at].at("bots").as_array().cloned().unwrap_or_default();
                    if !bots.iter().any(|held| held.as_str() == Some(bot)) {
                        bots.push(json!(bot));
                        existing[at].put("bots", Value::Array(bots));
                        dirty = true;
                    }
                }
                None => {
                    existing.push(incoming);
                    dirty = true;
                }
            }
        }
        if dirty {
            touched(&path);
            write_index(&path, &existing)?;
        }
    }

    for (name, content) in &pages {
        // A page of the old Markdown kind, or a name that is not a page, never replaces what is here.
        if name == "index.jsonl" || !jsonl_page().is_match(name) {
            continue;
        }
        let Some(content) = content.as_str() else { continue };
        let dest = dir.join(name);
        if !is_safe_within_root(ws_dir, &dest, true) {
            continue;
        }
        let incoming = parse_jsonl(content);
        let mut existing = read_jsonl_file(&dest);
        let mut by_id: HashMap<String, usize> = existing.iter().enumerate().filter_map(|(at, held)| held.text("id").map(|id| (id.to_owned(), at))).collect();
        let mut dirty = false;
        for raw in incoming {
            let Some(id) = raw.text("id").map(str::to_owned) else { continue };
            match by_id.get(&id) {
                Some(&at) => {
                    let mut bots: Vec<Value> = existing[at].at("bots").as_array().cloned().unwrap_or_default();
                    if !bots.iter().any(|held| held.as_str() == Some(bot)) {
                        bots.push(json!(bot));
                        existing[at].put("bots", Value::Array(bots));
                        dirty = true;
                    }
                }
                None => {
                    by_id.insert(id, existing.len());
                    let mut mapped = bk_memory::access::remap_continuity_entry_provenance(&raw, &transfer).map_err(failed)?;
                    mapped.put("bots", json!([bot]));
                    existing.push(mapped);
                    dirty = true;
                }
            }
        }
        if dirty {
            touched(&dest);
            write_jsonl_file(&dest, &existing).map_err(failed)?;
        }
    }
    // The people index is the one view the destination makes from what it was given.
    let _ = bk_memory::people::rebuild_people_index_for_bot(ground, bot, bk_base::now_ms());
    let legacy = ws_dir.join("memory").join(bot).join("derived").join("groups-index.md");
    if legacy.exists() && is_safe_within_root(ws_dir, &legacy, false) {
        let _ = fs::remove_file(legacy);
    }
    Ok(())
}

/// Takes the bot out of the owner's people or groups: its pages and index rows lose it, and what no bot has any more goes.
pub fn remove_bot_from_named_store(ws_dir: &Path, bot: &str, store: &str) {
    let dir = owner_scope_dir(ws_dir).join(store);
    if !dir.exists() || !is_safe_within_root(ws_dir, &dir, false) {
        return;
    }
    let mut emptied: Vec<String> = Vec::new();
    for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) || name == "index.jsonl" || !jsonl_page().is_match(&name) {
            continue;
        }
        let full = dir.join(&name);
        if !is_safe_within_root(ws_dir, &full, false) {
            continue;
        }
        let (next, dirty) = without_bot(read_jsonl_file(&full), bot);
        if !dirty {
            continue;
        }
        if next.is_empty() {
            let _ = fs::remove_file(&full);
            emptied.push(name.trim_end_matches(".jsonl").to_owned());
        } else {
            let _ = write_jsonl_file(&full, &next);
        }
    }
    let json_index = dir.join("index.json");
    if json_index.exists() && is_safe_within_root(ws_dir, &json_index, false) {
        let mut next: Vec<Value> = Vec::new();
        let mut dirty = false;
        for entry in read_index(&json_index) {
            let key = entry_key(&entry);
            if has_bot(&entry, bot) {
                dirty = true;
                let remaining: Vec<Value> = entry.list("bots").iter().filter(|held| held.as_str() != Some(bot)).cloned().collect();
                if !remaining.is_empty() {
                    let mut kept = entry.clone();
                    kept.put("bots", Value::Array(remaining));
                    next.push(kept);
                }
            } else if !key.is_empty() && emptied.contains(&key) && !entry.at("bots").is_array() {
                dirty = true;
            } else {
                next.push(entry);
            }
        }
        if dirty {
            let _ = write_index(&json_index, &next);
        }
    }
    let legacy = dir.join("index.jsonl");
    if legacy.exists() && is_safe_within_root(ws_dir, &legacy, false) {
        let (next, dirty) = without_bot(read_jsonl_file(&legacy), bot);
        if dirty {
            let _ = write_jsonl_file(&legacy, &next);
        }
    }
}

fn without_bot(records: Vec<Value>, bot: &str) -> (Vec<Value>, bool) {
    let mut next = Vec::new();
    let mut dirty = false;
    for record in records {
        if !has_bot(&record, bot) {
            next.push(record);
            continue;
        }
        dirty = true;
        let remaining: Vec<Value> = record.list("bots").iter().filter(|held| held.as_str() != Some(bot)).cloned().collect();
        if !remaining.is_empty() {
            let mut kept = record.clone();
            kept.put("bots", Value::Array(remaining));
            next.push(kept);
        }
    }
    (next, dirty)
}
