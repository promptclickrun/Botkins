//! Permanent erase of a memory (§4.5). The text goes from the bank, the people pages, the daily
//! logs, `MEMORY.md`, staging, derived views and undo copies in one operation, and a tombstone with
//! a keyed hash stays so the fact is not learned again. Follows `eraseTieredEntry` and the scrubbers
//! it uses in `memory-tier.mjs`.
//!
//! What the JavaScript also does to the open chats (a restart of their sessions) and to the
//! neighbours (stale prompts, voice digests, derived people) is for the caller, who is given the
//! bots affected.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Json, JsonMut, Map, Value, js, json::json, json::truthy};
use fancy_regex::Regex;

use crate::{
    access::{bots_able_to_see_entry, can_bot_see_entry},
    files::{
        Failure, bot_daily_dir, bot_memory_dir, bot_profile_file_path, get_or_create_erase_key, is_person_slug, is_safe_path, list_dir, list_memory_bot_ids,
        new_bank_id, owner_bank_path, owner_people_dir, owner_people_index_path, owner_scope_dir, read_all_named_entries, read_all_people_entries,
        read_bot_daily_entries, read_jsonl_file, read_people_index, replace_file, write_jsonl_file,
    },
    ground::Ground,
    guard::{BANK_KINDS, GuardOptions, continuity_guard, continuity_text_hash, is_bot_id, normalize_continuity_text},
    jsre::{re, test},
    tier::BANK_CONFIDENCE_MIN,
    val::{finite_at, is_live_entry, str_at, strings_at, text_of},
};

fn index_delete(ws: &dyn Ground, entry_id: &str) {
    if let Some(index) = ws.index() {
        index.delete(entry_id);
    }
}

static EMPHASIS: LazyLock<Regex> = LazyLock::new(|| re(r"[*`]+", "g"));
static UNDERSCORES: LazyLock<Regex> = LazyLock::new(|| re(r"(^|\s)_+|_+($|\s)", "g"));
static TRAILING: LazyLock<Regex> = LazyLock::new(|| re(r"[.!?,;:]+$", "g"));
static LIST_MARK: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:[-*+]|\d+[.)])\s+", ""));
static LABELED: LazyLock<Regex> = LazyLock::new(|| re(r"^[^:|\-\n]{1,60}?(?::|\s[-–]\s)\s*(.+)$", ""));
static HEADING: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(#{1,6})\s+", ""));
static ID_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9._-]+$", "i"));

/// The text as erase compares it: no emphasis marks, then the continuity form.
pub fn normalize_for_erase_compare(text: &str) -> String {
    let plain = EMPHASIS.replace_all(text, "");
    let plain = UNDERSCORES.replace_all(&plain, "${1}${2}");
    normalize_continuity_text(&plain)
}

fn strip_trailing_punct(norm: &str) -> String {
    js::trim(&TRAILING.replace_all(norm, "")).to_owned()
}

fn is_alnum(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit()
}

/// Whether the needle is in the text with no letter or digit next to it.
pub fn contains_normalized_phrase(haystack: &str, needle: &str) -> bool {
    if haystack.is_empty() || needle.is_empty() || js::len(needle) < 4 {
        return false;
    }
    let mut from = 0;
    while let Some(found) = haystack[from..].find(needle) {
        let pos = from + found;
        let before_ok = haystack[..pos].chars().next_back().is_none_or(|c| !is_alnum(c));
        let after_ok = haystack[pos + needle.len()..].chars().next().is_none_or(|c| !is_alnum(c));
        if before_ok && after_ok {
            return true;
        }
        from = pos + haystack[pos..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

/// One thing to erase: its comparison form and the form without ending marks.
#[derive(Clone, Debug)]
pub struct EraseTarget {
    pub norm: String,
    pub core: String,
}

/// The forms of the texts to erase, without repeats.
pub fn build_erase_targets(target_norm: &str, extra: &[String]) -> Vec<EraseTarget> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in std::iter::once(target_norm).chain(extra.iter().map(String::as_str)) {
        let norm = normalize_for_erase_compare(raw);
        let core = strip_trailing_punct(&norm);
        if norm.is_empty() || !seen.insert(norm.clone()) {
            continue;
        }
        out.push(EraseTarget { core: if core.is_empty() { norm.clone() } else { core }, norm });
    }
    out
}

fn heading_level(line: &str) -> usize {
    HEADING.captures(line).ok().flatten().map_or(0, |m| m.get(1).map_or(0, |h| h.as_str().len()))
}

fn line_matches_erase(line: &str, targets: &[EraseTarget], target_id: &str, match_contained: bool) -> bool {
    if !target_id.is_empty() && line.contains(target_id) {
        return true;
    }
    if targets.is_empty() {
        return false;
    }
    let trimmed = js::trim(line);
    if trimmed.is_empty() {
        return false;
    }
    let stripped = js::trim(&LIST_MARK.replace(trimmed, "")).to_owned();
    if stripped.is_empty() {
        return false;
    }
    let mut candidates = vec![stripped.clone()];
    if let Ok(Some(found)) = LABELED.captures(&stripped)
        && let Some(label) = found.get(1).map(|m| js::trim(m.as_str()))
        && !label.is_empty()
    {
        candidates.push(label.to_owned());
    }
    for candidate in candidates {
        let norm = normalize_for_erase_compare(&candidate);
        if norm.is_empty() {
            continue;
        }
        let core = strip_trailing_punct(&norm);
        for target in targets {
            if norm == target.norm || (!core.is_empty() && core == target.core) {
                return true;
            }
            if match_contained && js::len(&target.core) >= 4 && contains_normalized_phrase(&norm, &target.core) {
                return true;
            }
        }
    }
    false
}

fn prune_orphaned_headings(lines: &[&str], removed: &HashSet<usize>) -> Vec<String> {
    if removed.is_empty() {
        return lines.iter().map(|l| (*l).to_owned()).collect();
    }
    let mut gone: Vec<bool> = (0..lines.len()).map(|i| removed.contains(&i)).collect();
    let mut changed = true;
    while changed {
        changed = false;
        for i in 0..lines.len() {
            if gone[i] {
                continue;
            }
            let level = heading_level(lines[i]);
            if level == 0 {
                continue;
            }
            let mut has_body = false;
            let mut j = i + 1;
            while j < lines.len() {
                if gone[j] {
                    j += 1;
                    continue;
                }
                let next = heading_level(lines[j]);
                if next > 0 && next <= level {
                    break;
                }
                if next == 0 && !js::trim(lines[j]).is_empty() {
                    has_body = true;
                    break;
                }
                j += 1;
            }
            if !has_body {
                let end = if j < lines.len() { j } else { usize::MAX };
                if removed.iter().any(|&r| r > i && r < end) {
                    gone[i] = true;
                    changed = true;
                }
            }
        }
    }
    lines.iter().enumerate().filter(|(i, _)| !gone[*i]).map(|(_, l)| (*l).to_owned()).collect()
}

/// How a scrub treats a file or a tree.
#[derive(Clone, Debug, Default)]
pub struct Scrub<'a> {
    pub target_norm: &'a str,
    pub target_id: &'a str,
    pub match_contained: bool,
    pub prune_empty_sections: bool,
    pub unlink_if_empty: bool,
    pub extra_norms: &'a [String],
}

fn remove_file(path: &Path) {
    let _ = fs::remove_file(path);
}

/// Takes the lines of a Markdown file that hold the erased text out of it. Returns how many went.
pub fn scrub_markdown_file(path: &Path, opts: &Scrub) -> usize {
    if !path.exists() {
        return 0;
    }
    let targets = build_erase_targets(opts.target_norm, opts.extra_norms);
    if targets.is_empty() && opts.target_id.is_empty() {
        return 0;
    }
    let Ok(raw) = fs::read_to_string(path) else { return 0 };
    let lines = crate::guard::split_lines(&raw);
    let mut removed = 0;
    let mut kept: Vec<String> = Vec::new();
    let mut removed_at = HashSet::new();
    for (i, line) in lines.iter().enumerate() {
        if line_matches_erase(line, &targets, opts.target_id, opts.match_contained) {
            removed += 1;
            removed_at.insert(i);
            continue;
        }
        kept.push((*line).to_owned());
    }
    if removed > 0 {
        let mut final_lines = kept;
        if opts.prune_empty_sections {
            let pruned = prune_orphaned_headings(&lines, &removed_at);
            final_lines = Vec::new();
            for line in pruned {
                if js::trim(&line).is_empty() && final_lines.last().is_none_or(|last: &String| js::trim(last).is_empty()) {
                    continue;
                }
                final_lines.push(line);
            }
            while final_lines.last().is_some_and(|last| js::trim(last).is_empty()) {
                final_lines.pop();
            }
        }
        let has_content = final_lines.iter().any(|l| !js::trim(l).is_empty() && heading_level(l) == 0);
        if opts.unlink_if_empty && !has_content {
            remove_file(path);
        } else {
            let out = if final_lines.is_empty() { String::new() } else { final_lines.join("\n") + if raw.ends_with('\n') { "\n" } else { "" } };
            let _ = replace_file(path, out.as_bytes(), None);
        }
    }
    removed
}

fn has_source_from(record: &Value, id: &str) -> bool {
    record.at("source").list("from").iter().any(|f| f.as_str() == Some(id))
}

/// Takes the records of a JSONL file out that are the erased entry or hold its text.
pub fn scrub_jsonl_file(path: &Path, target_norm: &str, target_id: &str, extra: &[String], removed_ids: Option<&mut HashSet<String>>) -> usize {
    if !path.exists() {
        return 0;
    }
    let records = read_jsonl_file(path);
    if records.is_empty() {
        return 0;
    }
    let targets = build_erase_targets(target_norm, extra);
    let mut removed = 0;
    let mut kept = Vec::new();
    let mut ids = removed_ids;
    for record in records {
        let id_match = !target_id.is_empty() && (str_at(&record, "id") == Some(target_id) || has_source_from(&record, target_id));
        let text_norm = match str_at(&record, "text") {
            Some(text) if !text.is_empty() => normalize_for_erase_compare(text),
            _ => String::new(),
        };
        let text_core = if text_norm.is_empty() { String::new() } else { strip_trailing_punct(&text_norm) };
        let text_match = !text_norm.is_empty() && targets.iter().any(|t| text_norm == t.norm || (!text_core.is_empty() && text_core == t.core));
        if id_match || text_match {
            removed += 1;
            if let (Some(ids), Some(id)) = (ids.as_deref_mut(), str_at(&record, "id").filter(|id| !id.is_empty())) {
                ids.insert(id.to_owned());
            }
            continue;
        }
        kept.push(record);
    }
    if removed > 0 {
        let _ = write_jsonl_file(path, &kept);
    }
    removed
}

struct Scrubbed {
    changed: bool,
    value: String,
}

fn scrub_multiline_text(text: &str, targets: &[EraseTarget], target_id: &str) -> Scrubbed {
    if targets.is_empty() && target_id.is_empty() {
        return Scrubbed { changed: false, value: text.to_owned() };
    }
    if text.contains('\n') {
        let mut kept = Vec::new();
        let mut changed = false;
        for line in text.split('\n') {
            if line_matches_erase(line, targets, target_id, true) {
                changed = true;
                continue;
            }
            kept.push(line);
        }
        if changed {
            return Scrubbed { changed: true, value: kept.join("\n") };
        }
    }
    if line_matches_erase(text, targets, target_id, true) {
        return Scrubbed { changed: true, value: String::new() };
    }
    Scrubbed { changed: false, value: text.to_owned() }
}

fn walk(dir: &Path, visit: &mut dyn FnMut(&Path, &str, bool)) {
    for entry in list_dir(dir) {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else { continue };
        let full = entry.path();
        if kind.is_dir() {
            walk(&full, visit);
        } else if kind.is_file() {
            visit(&full, &name, false);
        }
    }
}

/// Texts of derived records that hold the erased entry, so they can be erased as well.
pub fn collect_derived_norms_from_state_files(root: &Path, target_norm: &str, target_id: &str) -> Vec<String> {
    let mut collected = Vec::new();
    if !root.exists() {
        return collected;
    }
    let targets = build_erase_targets(target_norm, &[]);
    fn inspect(value: &Value, targets: &[EraseTarget], target_id: &str, out: &mut Vec<String>) {
        match value {
            Value::Array(items) => items.iter().for_each(|item| inspect(item, targets, target_id, out)),
            Value::Object(map) => {
                let serialized = js::stringify(value);
                let hits_id = !target_id.is_empty() && serialized.contains(target_id);
                let norm = normalize_for_erase_compare(&serialized);
                let hits_text = targets.iter().any(|t| contains_normalized_phrase(&norm, &t.core));
                if hits_id || hits_text {
                    for key in ["text", "summary", "line", "belief", "statement"] {
                        if let Some(text) = map.get(key).and_then(Value::as_str).map(js::trim).filter(|t| js::len(t) >= 4) {
                            out.push(text.to_owned());
                        }
                    }
                }
                for v in map.values().filter(|v| v.is_object() || v.is_array()) {
                    inspect(v, targets, target_id, out);
                }
            }
            _ => {}
        }
    }
    walk(root, &mut |full, name, _| {
        if name.ends_with(".json") {
            if let Ok(raw) = fs::read_to_string(full)
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            {
                inspect(&parsed, &targets, target_id, &mut collected);
            }
        } else if name.ends_with(".jsonl") {
            for record in read_jsonl_file(full) {
                let hits = !target_id.is_empty() && (str_at(&record, "id") == Some(target_id) || has_source_from(&record, target_id));
                if hits && let Some(text) = str_at(&record, "text").map(js::trim).filter(|t| !t.is_empty()) {
                    collected.push(text.to_owned());
                }
            }
        }
    });
    collected
}

fn scrub_json_value(value: &mut Value, targets: &[EraseTarget], target_id: &str, modified: &mut bool) {
    match value {
        Value::Array(items) => {
            let mut next: Vec<Value> = Vec::new();
            for mut item in std::mem::take(items) {
                match &mut item {
                    Value::String(text) => {
                        if !target_id.is_empty() && text == target_id {
                            *modified = true;
                            continue;
                        }
                        let res = scrub_multiline_text(text, targets, target_id);
                        if res.changed {
                            *modified = true;
                            if !res.value.is_empty() {
                                next.push(Value::String(res.value));
                            }
                            continue;
                        }
                    }
                    Value::Object(_) | Value::Array(_) => {
                        let text = item
                            .get("text")
                            .filter(|v| !v.is_null())
                            .or_else(|| item.at("entry").get("text").filter(|v| !v.is_null()))
                            .or_else(|| item.get("line").filter(|v| !v.is_null()));
                        if let Some(text) = text.and_then(Value::as_str)
                            && line_matches_erase(text, targets, target_id, true)
                        {
                            *modified = true;
                            continue;
                        }
                        if !target_id.is_empty() && (str_at(&item, "id") == Some(target_id) || str_at(item.at("entry"), "id") == Some(target_id)) {
                            *modified = true;
                            continue;
                        }
                        scrub_json_value(&mut item, targets, target_id, modified);
                    }
                    _ => {}
                }
                next.push(item);
            }
            *items = next;
        }
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                let Some(entry) = map.get_mut(&key) else { continue };
                match entry {
                    Value::String(text) => {
                        if !target_id.is_empty() && text == target_id {
                            *entry = Value::String(String::new());
                            *modified = true;
                        } else if !targets.is_empty() {
                            let res = scrub_multiline_text(text, targets, target_id);
                            if res.changed {
                                *entry = Value::String(res.value);
                                *modified = true;
                            }
                        }
                    }
                    Value::Object(_) | Value::Array(_) => scrub_json_value(entry, targets, target_id, modified),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// Scrubs every file under a folder: JSONL records, Markdown and text lines, and strings in JSON.
pub fn scrub_tree_for_text(root: &Path, opts: &Scrub, removed_ids: Option<&mut HashSet<String>>) -> usize {
    if !root.exists() {
        return 0;
    }
    let targets = build_erase_targets(opts.target_norm, opts.extra_norms);
    let mut count = 0;
    let mut ids = removed_ids;
    walk(root, &mut |full, name, _| {
        if name.ends_with(".jsonl") {
            count += scrub_jsonl_file(full, opts.target_norm, opts.target_id, opts.extra_norms, ids.as_deref_mut());
        } else if name.ends_with(".md") || name.ends_with(".txt") {
            count += scrub_markdown_file(full, opts);
        } else if name.ends_with(".json")
            && let Ok(raw) = fs::read_to_string(full)
        {
            let raw_norm = normalize_for_erase_compare(&raw);
            let has_norm = targets.iter().any(|t| js::len(&t.core) >= 4 && raw_norm.contains(&t.core));
            let has_id = !opts.target_id.is_empty() && raw.contains(opts.target_id);
            if (has_norm || has_id)
                && let Ok(mut parsed) = serde_json::from_str::<Value>(&raw)
            {
                let mut modified = false;
                scrub_json_value(&mut parsed, &targets, opts.target_id, &mut modified);
                if modified && replace_file(full, (js::stringify_indented(&parsed, 2) + "\n").as_bytes(), None).is_ok() {
                    count += 1;
                }
            }
        }
    });
    count
}

/// Scrubs the Markdown and text files directly in a folder, and none of the JSONL pages.
pub fn scrub_legacy_markdown_only(root: &Path, opts: &Scrub) -> usize {
    if !root.exists() {
        return 0;
    }
    let mut count = 0;
    for entry in list_dir(root) {
        let Ok(kind) = entry.file_type() else { continue };
        let Ok(name) = entry.file_name().into_string() else { continue };
        if kind.is_symlink() || !kind.is_file() || !(name.ends_with(".md") || name.ends_with(".txt")) {
            continue;
        }
        count += scrub_markdown_file(&entry.path(), opts);
    }
    count
}

/// Makes the page of a domain again from the entries that are left. Returns whether it was there.
pub fn rebuild_derived_domain_file(ws: &dyn Ground, bot_id: &str, domain: &str) -> bool {
    if domain.is_empty() || !test(&ID_NAME, domain) {
        return false;
    }
    let Ok(bot_dir) = bot_memory_dir(ws.dir(), bot_id) else { return false };
    let path = bot_dir.join("derived").join("domains").join(format!("{domain}.md"));
    if !path.exists() {
        return false;
    }
    let surviving: Vec<Value> = crate::files::read_all_bank_entries(ws.dir())
        .into_iter()
        .filter(|entry| {
            is_live_entry(entry)
                && str_at(entry, "sensitivity") == Some("normal")
                && !finite_at(entry, "confidence").is_some_and(|c| c < BANK_CONFIDENCE_MIN)
                && str_at(entry, "domain") == Some(domain)
                && can_bot_see_entry(ws, bot_id, entry)
        })
        .collect();
    if surviving.is_empty() {
        remove_file(&path);
        return true;
    }
    let mut lines = vec![format!("# {domain}"), String::new()];
    lines.extend(surviving.iter().map(|e| format!("- {}", text_of(e.at("text")))));
    let _ = replace_file(&path, (lines.join("\n") + "\n").as_bytes(), None);
    true
}

/// What an erase did.
#[derive(Clone, Debug)]
pub struct Erased {
    pub erased_id: String,
    pub text_hash: String,
    pub affected_bots: Vec<String>,
    pub removed_from_memory: usize,
    pub removed_from_daily: usize,
    pub scrubbed_staging: usize,
    pub scrubbed_derived: usize,
    pub scrubbed_undo: usize,
    /// How many people or group entries were erased; the caller rebuilds the derived people view when it is not zero.
    pub erased_named: usize,
}

impl Erased {
    /// What the call answers, with how many open chats the caller asked to start again.
    pub fn to_value(&self, restarted_chats: usize) -> Value {
        json!({
            "ok": true,
            "erasedId": self.erased_id,
            "textHash": self.text_hash,
            "affectedBots": self.affected_bots,
            "removedFromMemory": self.removed_from_memory,
            "removedFromDaily": self.removed_from_daily,
            "scrubbedStaging": self.scrubbed_staging,
            "scrubbedDerived": self.scrubbed_derived,
            "scrubbedUndo": self.scrubbed_undo,
            "restartedChats": restarted_chats,
        })
    }
}

/// An ordered set of bot ids.
#[derive(Default)]
struct Bots(Vec<String>);

impl Bots {
    fn add(&mut self, id: &str) {
        if !self.0.iter().any(|b| b == id) {
            self.0.push(id.to_owned());
        }
    }
}

fn mark_erased(rec: &mut Value, now: i64, text_hash: &str) {
    rec.put("text", "");
    rec.put("tombstone", json!({"at": now, "by": "owner", "reason": "erased"}));
    rec.put("textHash", text_hash);
    rec.put("updatedAt", now);
}

/// Erases an entry by id, or a text, for good. `memory_file` says where a bot's `MEMORY.md` is.
pub fn erase_tiered_entry(ws: &dyn Ground, memory_file: &dyn Fn(&str) -> PathBuf, target: &Value, now: i64) -> Result<Erased, Failure> {
    let (entry_id, explicit_text, explicit_bot) = match target {
        Value::String(id) => (js::trim(id).to_owned(), String::new(), String::new()),
        Value::Object(_) => (
            js::trim(&text_of(target.at("id"))).to_owned(),
            str_at(target, "text").map(|t| js::trim(t).to_owned()).unwrap_or_default(),
            str_at(target, "botId").unwrap_or_default().to_owned(),
        ),
        other => (js::trim(&text_of(&Value::String(js::string(other)))).to_owned(), String::new(), String::new()),
    };
    if entry_id.is_empty() && explicit_text.is_empty() {
        return Err("Specify an entry id or text to erase.".to_owned());
    }
    let dir = ws.dir();
    let host_key = get_or_create_erase_key(dir)?;
    let mut primary: Option<Value> = None;
    let mut orig_text = explicit_text;
    let mut affected = Bots::default();
    if is_bot_id(&explicit_bot) {
        affected.add(&explicit_bot);
    }
    if !entry_id.is_empty() {
        for kind in BANK_KINDS {
            let records = read_jsonl_file(&owner_bank_path(dir, kind)?);
            if let Some(found) = records.into_iter().find(|r| str_at(r, "id") == Some(entry_id.as_str())) {
                if let Some(text) = str_at(&found, "text").filter(|t| !t.is_empty()) {
                    orig_text = text.to_owned();
                }
                for b in bots_able_to_see_entry(ws, &found, &[]) {
                    affected.add(&b);
                }
                primary = Some(found);
                break;
            }
        }
        if primary.is_none()
            && let Some(rec) = read_all_people_entries(dir).into_iter().find(|r| str_at(r, "id") == Some(entry_id.as_str()))
        {
            if let Some(text) = str_at(&rec, "text").filter(|t| !t.is_empty())
                && orig_text.is_empty()
            {
                orig_text = text.to_owned();
            }
            for b in bots_able_to_see_entry(ws, &rec, &[]) {
                affected.add(&b);
            }
        }
    }
    if primary.is_none() && !entry_id.is_empty() {
        'stores: for store in ["people", "groups"] {
            for named in read_all_named_entries(dir, store) {
                if str_at(&named.entry, "id") == Some(entry_id.as_str()) {
                    if let Some(text) = str_at(&named.entry, "text").filter(|t| !t.is_empty()) {
                        orig_text = text.to_owned();
                    }
                    for b in bots_able_to_see_entry(ws, &named.entry, &[]) {
                        affected.add(&b);
                    }
                    primary = Some(named.entry);
                    break 'stores;
                }
            }
        }
    }
    let mut matched_daily_bot: Option<String> = None;
    let mut matched_daily: Option<Value> = None;
    if primary.is_none() && !entry_id.is_empty() {
        'bots: for bot_id in list_memory_bot_ids(dir) {
            for rec in read_bot_daily_entries(dir, &bot_id, None, None) {
                if str_at(&rec, "id") == Some(entry_id.as_str()) {
                    if let Some(text) = str_at(&rec, "text").filter(|t| !t.is_empty()) {
                        orig_text = text.to_owned();
                    }
                    affected.add(&bot_id);
                    matched_daily_bot = Some(bot_id);
                    matched_daily = Some(rec);
                    break 'bots;
                }
            }
        }
    }
    if primary.is_none() && matched_daily_bot.is_none() && orig_text.is_empty() {
        return Err(format!("Memory entry not found: {entry_id}"));
    }
    let target_norm = if orig_text.is_empty() { String::new() } else { normalize_continuity_text(&orig_text) };
    let text_hash = if !orig_text.is_empty() {
        continuity_text_hash(&orig_text, &host_key)
    } else {
        primary
            .as_ref()
            .and_then(|p| str_at(p, "textHash").filter(|h| !h.is_empty()).map(str::to_owned))
            .unwrap_or_else(|| continuity_text_hash(&entry_id, &host_key))
    };

    // The bank: the entry, and every entry with the same text.
    let mut erased_bank = 0;
    let mut domains: Vec<String> = Vec::new();
    let add_domain = |domains: &mut Vec<String>, rec: &Value| {
        if let Some(domain) = str_at(rec, "domain").filter(|d| !d.is_empty())
            && !domains.iter().any(|d| d == domain)
        {
            domains.push(domain.to_owned());
        }
    };
    if let Some(primary) = &primary {
        add_domain(&mut domains, primary);
    }
    if let Some(daily) = &matched_daily {
        add_domain(&mut domains, daily);
    }
    for kind in BANK_KINDS {
        let file = owner_bank_path(dir, kind)?;
        let mut records = read_jsonl_file(&file);
        let mut dirty = false;
        for rec in &mut records {
            let is_target = !entry_id.is_empty() && str_at(rec, "id") == Some(entry_id.as_str());
            let is_same_text = !target_norm.is_empty() && str_at(rec, "text").is_some_and(|t| !t.is_empty() && normalize_continuity_text(t) == target_norm);
            if !is_target && !is_same_text {
                continue;
            }
            add_domain(&mut domains, rec);
            for b in bots_able_to_see_entry(ws, rec, &[]) {
                affected.add(&b);
            }
            mark_erased(rec, now, &text_hash);
            dirty = true;
            erased_bank += 1;
            index_delete(ws, str_at(rec, "id").unwrap_or_default());
        }
        if dirty {
            write_jsonl_file(&file, &records)?;
        }
    }
    if !entry_id.is_empty() {
        index_delete(ws, &entry_id);
    }

    // People and groups.
    let mut erased_named = 0;
    let mut erased_people_ids: HashSet<String> = HashSet::new();
    let named_targets = if target_norm.is_empty() { Vec::new() } else { build_erase_targets(&target_norm, &[]) };
    let named_text_matches = |text: &str| -> bool {
        if text.is_empty() || named_targets.is_empty() {
            return false;
        }
        let norm = normalize_for_erase_compare(text);
        let core = if norm.is_empty() { String::new() } else { strip_trailing_punct(&norm) };
        named_targets.iter().any(|t| norm == t.norm || (!core.is_empty() && core == t.core))
    };
    let owner = owner_scope_dir(dir);
    for store in ["people", "groups"] {
        let store_dir = owner.join(store);
        if !store_dir.exists() || !is_safe_path(dir, &store_dir, false) {
            continue;
        }
        let mut touched: HashMap<String, (Vec<Value>, Vec<Value>)> = HashMap::new();
        for d in list_dir(&store_dir) {
            let Ok(kind) = d.file_type() else { continue };
            let Ok(name) = d.file_name().into_string() else { continue };
            if kind.is_symlink() || !kind.is_file() || !name.ends_with(".jsonl") || name == "index.jsonl" {
                continue;
            }
            let full = store_dir.join(&name);
            if !is_safe_path(dir, &full, false) {
                continue;
            }
            let slug = name[..name.len() - 6].to_owned();
            let mut records = read_jsonl_file(&full);
            let mut erased_recs = Vec::new();
            for rec in &mut records {
                if rec.at("tombstone").text("reason") == Some("erased") {
                    continue;
                }
                let is_target = !entry_id.is_empty() && (str_at(rec, "id") == Some(entry_id.as_str()) || has_source_from(rec, &entry_id));
                let is_same_text = !target_norm.is_empty()
                    && str_at(rec, "text").is_some_and(|t| !t.is_empty() && (normalize_continuity_text(t) == target_norm || named_text_matches(t)));
                if !is_target && !is_same_text {
                    continue;
                }
                for b in bots_able_to_see_entry(ws, rec, &[]) {
                    affected.add(&b);
                }
                mark_erased(rec, now, &text_hash);
                erased_recs.push(rec.clone());
                erased_named += 1;
                if store == "people"
                    && let Some(id) = str_at(rec, "id")
                {
                    erased_people_ids.insert(id.to_owned());
                }
                index_delete(ws, str_at(rec, "id").unwrap_or_default());
            }
            if !erased_recs.is_empty() {
                write_jsonl_file(&full, &records)?;
                touched.insert(slug, (records, erased_recs));
            }
        }
        let index_path = store_dir.join("index.json");
        if index_path.exists()
            && is_safe_path(dir, &index_path, false)
            && let Ok(raw) = fs::read_to_string(&index_path)
            && let Ok(Value::Array(parsed)) = serde_json::from_str::<Value>(&raw)
        {
            let slug_of = |item: &Value| js::trim(&text_of(item.at("slug"))).to_lowercase();
            let mut index_changed = false;
            let mut counts: HashMap<String, usize> = HashMap::new();
            for item in &parsed {
                let slug = slug_of(item);
                if !slug.is_empty() {
                    *counts.entry(slug).or_default() += 1;
                }
            }
            let mut next_index: Vec<Value> = Vec::new();
            for mut item in parsed {
                if !item.is_object() {
                    continue;
                }
                let slug = slug_of(&item);
                if !target_norm.is_empty() && str_at(&item, "summary").is_some_and(|s| normalize_continuity_text(s) == target_norm) {
                    for key in ["summary", "summaryBy", "summaryBots"] {
                        item.drop_field(key);
                    }
                    index_changed = true;
                }
                if let Some((records, erased_recs)) = touched.get(&slug) {
                    let colliding = counts.get(&slug).copied().unwrap_or(0) > 1;
                    let item_bots: HashSet<String> = strings_at(&item, "bots").into_iter().collect();
                    let shares = |r: &Value| r.list("bots").iter().any(|b| b.as_str().is_some_and(|b| item_bots.contains(b)));
                    let row_lost =
                        if colliding { erased_recs.iter().any(|r| r.get("bots").is_some_and(Value::is_array) && shares(r)) } else { !erased_recs.is_empty() };
                    if row_lost {
                        let live: Vec<&Value> = if colliding {
                            records.iter().filter(|r| is_live_entry(r) && r.get("bots").is_some_and(Value::is_array) && shares(r)).collect()
                        } else {
                            records.iter().filter(|r| is_live_entry(r)).collect()
                        };
                        if live.is_empty() {
                            for b in item.list("bots") {
                                if let Some(b) = b.as_str().filter(|b| is_bot_id(b)) {
                                    affected.add(b);
                                }
                            }
                            index_changed = true;
                            continue;
                        }
                        let mut live_bots: Vec<String> = Vec::new();
                        for r in &live {
                            for b in r.list("bots") {
                                if let Some(b) = b.as_str().filter(|b| !colliding || item_bots.contains(*b))
                                    && !live_bots.iter().any(|x| x == b)
                                {
                                    live_bots.push(b.to_owned());
                                }
                            }
                        }
                        let live_value = Value::Array(live_bots.iter().cloned().map(Value::String).collect());
                        if item.get("bots") != Some(&live_value) {
                            item.put("bots", live_value);
                            item.put("updatedAt", now);
                            index_changed = true;
                        }
                    }
                }
                next_index.push(item);
            }
            if index_changed {
                let tmp = PathBuf::from(format!("{}.tmp", index_path.display()));
                if fs::write(&tmp, js::stringify_indented(&Value::Array(next_index), 2) + "\n").is_ok() {
                    let _ = fs::rename(&tmp, &index_path);
                }
            }
        }
    }

    // Only in a log or in MEMORY.md: a marker keeps the fact from being learned again.
    let mut primary = primary;
    if erased_bank == 0 && erased_named == 0 && !orig_text.is_empty() {
        let marker_bot = [matched_daily_bot.clone(), Some(explicit_bot.clone()), ws.bots().first().map(|b| b.id.clone()), Some("pip".to_owned())]
            .into_iter()
            .flatten()
            .find(|b| is_bot_id(b))
            .unwrap_or_else(|| "pip".to_owned());
        let mut marker_bots: Vec<String> = affected.0.iter().filter(|b| is_bot_id(b)).cloned().collect();
        if marker_bots.is_empty() {
            marker_bots.push(marker_bot.clone());
        }
        let marker_kind = matched_daily.as_ref().and_then(|d| str_at(d, "kind")).filter(|k| BANK_KINDS.contains(k)).unwrap_or("world").to_owned();
        let mut tombstone_entry: Option<Value> = None;
        if let Some(daily) = matched_daily.as_ref().filter(|d| truthy(d.at("source"))) {
            let from_daily = json!({
                "v": 1, "id": new_bank_id(now), "kind": marker_kind, "text": "",
                "confidence": daily.get("confidence").filter(|c| c.is_number()).cloned().unwrap_or_else(|| Value::from(1)),
                "sensitivity": if str_at(daily, "sensitivity") == Some("sensitive") { "sensitive" } else { "normal" },
                "source": daily.at("source"),
                "by": str_at(daily, "by").unwrap_or("owner"),
                "bots": marker_bots,
                "createdAt": daily.get("createdAt").filter(|c| c.as_f64().is_some_and(f64::is_finite)).cloned().unwrap_or_else(|| Value::from(now)),
                "observedAt": daily.get("observedAt").filter(|c| c.as_f64().is_some_and(f64::is_finite)).cloned().unwrap_or_else(|| Value::from(now)),
                "updatedAt": now,
                "tombstone": {"at": now, "by": "owner", "reason": "erased"},
                "textHash": text_hash
            });
            if continuity_guard(&from_daily, &GuardOptions { ground: Some(ws), ..GuardOptions::default() }).is_ok() {
                tombstone_entry = Some(from_daily);
            }
        }
        let tombstone_entry = tombstone_entry.unwrap_or_else(|| {
            json!({
                "v": 1, "id": new_bank_id(now), "kind": "world", "text": "", "confidence": 1, "sensitivity": "normal",
                "source": {"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": marker_bot},
                "by": "migration", "bots": marker_bots, "createdAt": now, "observedAt": now, "updatedAt": now,
                "tombstone": {"at": now, "by": "owner", "reason": "erased"}, "textHash": text_hash
            })
        });
        let file = owner_bank_path(dir, str_at(&tombstone_entry, "kind").unwrap_or("world"))?;
        let mut records = read_jsonl_file(&file);
        records.push(tombstone_entry.clone());
        write_jsonl_file(&file, &records)?;
        primary = Some(tombstone_entry);
    }

    // The files: logs, MEMORY.md, staging, derived views, undo copies.
    let (mut from_daily, mut from_memory, mut staging, mut derived, mut undo) = (0usize, 0usize, 0usize, 0usize, 0usize);
    let mut all_bots: Vec<String> = list_memory_bot_ids(dir);
    for id in ws.bots().iter().map(|b| b.id.clone()).chain(affected.0.iter().cloned()) {
        if !all_bots.contains(&id) {
            all_bots.push(id);
        }
    }
    let have_target = !target_norm.is_empty() || !entry_id.is_empty();
    let owner_extra: Vec<String> = if have_target {
        ["people", "groups", "domains"].iter().flat_map(|s| collect_derived_norms_from_state_files(&owner.join(s), &target_norm, &entry_id)).collect()
    } else {
        Vec::new()
    };
    for bot_id in &all_bots {
        if !is_bot_id(bot_id) {
            continue;
        }
        if let Ok(daily_dir) = bot_daily_dir(dir, bot_id)
            && daily_dir.exists()
        {
            for name in list_dir(&daily_dir).into_iter().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.ends_with(".jsonl")) {
                let full = daily_dir.join(&name);
                let before = read_jsonl_file(&full);
                let mut kept = Vec::new();
                let mut changed = false;
                for r in before {
                    let hit = (!entry_id.is_empty() && str_at(&r, "id") == Some(entry_id.as_str()))
                        || (!target_norm.is_empty() && str_at(&r, "text").is_some_and(|t| normalize_continuity_text(t) == target_norm));
                    if hit {
                        changed = true;
                        from_daily += 1;
                        affected.add(bot_id);
                        index_delete(ws, str_at(&r, "id").unwrap_or_default());
                    } else {
                        kept.push(r);
                    }
                }
                if changed {
                    write_jsonl_file(&full, &kept)?;
                }
            }
        }
        let Ok(bot_dir) = bot_memory_dir(dir, bot_id) else { continue };
        if !target_norm.is_empty() {
            let plain = Scrub { target_norm: &target_norm, target_id: &entry_id, ..Scrub::default() };
            let removed = scrub_markdown_file(&memory_file(bot_id), &plain);
            if removed > 0 {
                from_memory += removed;
                affected.add(bot_id);
            }
            for file in ["USER.md", "PROACTIVE_PREFERENCES.md", "TOOLS.md"] {
                let removed = scrub_markdown_file(&bot_profile_file_path(dir, bot_id, file), &plain);
                if removed > 0 {
                    derived += removed;
                    affected.add(bot_id);
                }
            }
        }
        if have_target {
            let mut extra = owner_extra.clone();
            extra.extend(collect_derived_norms_from_state_files(&bot_dir.join("alignment"), &target_norm, &entry_id));
            let contained = Scrub { target_norm: &target_norm, target_id: &entry_id, match_contained: true, extra_norms: &extra, ..Scrub::default() };
            let full = Scrub { prune_empty_sections: true, unlink_if_empty: true, ..contained.clone() };
            let stg = scrub_tree_for_text(&bot_dir.join(".staging"), &contained, None);
            let drv = scrub_tree_for_text(&bot_dir.join("derived"), &full, None)
                + scrub_tree_for_text(&bot_dir.join("alignment"), &full, None)
                + scrub_tree_for_text(&bot_dir.join("people"), &full, None)
                + scrub_tree_for_text(&bot_dir.join("dreams"), &full, None)
                + scrub_markdown_file(&bot_dir.join("SYNTHESIS.md"), &full);
            let und = scrub_tree_for_text(&bot_dir.join(".undo"), &contained, None);
            staging += stg;
            derived += drv;
            undo += und;
            if stg > 0 || drv > 0 || und > 0 {
                affected.add(bot_id);
            }
        }
        for domain in &domains {
            if rebuild_derived_domain_file(ws, bot_id, domain) {
                derived += 1;
                affected.add(bot_id);
            }
        }
    }
    if have_target {
        let contained = Scrub { target_norm: &target_norm, target_id: &entry_id, match_contained: true, extra_norms: &owner_extra, ..Scrub::default() };
        staging += scrub_tree_for_text(&dir.join("upkeep").join("staging"), &contained, None);
        let full = Scrub { prune_empty_sections: true, unlink_if_empty: true, ..contained.clone() };
        staging += scrub_tree_for_text(&owner.join(".staging"), &contained, None);
        let owner_derived = scrub_tree_for_text(&owner.join("derived"), &full, None)
            + scrub_legacy_markdown_only(&owner.join("people"), &full)
            + scrub_legacy_markdown_only(&owner.join("groups"), &full)
            + scrub_tree_for_text(&owner.join("domains"), &full, None);
        for pid in &erased_people_ids {
            index_delete(ws, pid);
        }
        prune_people_pages(ws, &erased_people_ids)?;
        derived += owner_derived;
        undo += scrub_tree_for_text(&owner.join(".undo"), &contained, None);
        if owner_derived > 0 || !erased_people_ids.is_empty() {
            for id in &all_bots {
                affected.add(id);
            }
        }
    }
    for bot_id in affected.0.clone() {
        let Ok(bot_dir) = bot_memory_dir(dir, &bot_id) else { continue };
        let voice = bot_dir.join("derived").join("voice-context.md");
        if voice.exists() && fs::remove_file(&voice).is_ok() {
            derived += 1;
        }
    }
    let erased_id = primary.as_ref().and_then(|p| str_at(p, "id")).map_or_else(|| entry_id.clone(), str::to_owned);
    Ok(Erased {
        erased_id,
        text_hash,
        affected_bots: affected.0,
        removed_from_memory: from_memory,
        removed_from_daily: from_daily,
        scrubbed_staging: staging,
        scrubbed_derived: derived,
        scrubbed_undo: undo,
        erased_named,
    })
}

/// Removes people pages with nothing live left (keeping any with an erase tombstone, whose hash
/// blocks learning the fact again) and makes the rows of the index that came from imports match what
/// survives.
fn prune_people_pages(ws: &dyn Ground, erased_people_ids: &HashSet<String>) -> Result<(), Failure> {
    let dir = ws.dir();
    let people_dir = owner_people_dir(dir);
    if !people_dir.exists() || !is_safe_path(dir, &people_dir, false) {
        return Ok(());
    }
    let mut surviving_ids: HashMap<String, HashMap<String, HashSet<String>>> = HashMap::new();
    let mut surviving_bots: HashMap<String, Vec<String>> = HashMap::new();
    for d in list_dir(&people_dir) {
        let Ok(kind) = d.file_type() else { continue };
        let Ok(name) = d.file_name().into_string() else { continue };
        if kind.is_symlink() || !kind.is_file() || !name.ends_with(".jsonl") || name == "index.jsonl" {
            continue;
        }
        let slug = name[..name.len() - 6].to_owned();
        if !is_person_slug(&slug) {
            continue;
        }
        let full = people_dir.join(&name);
        if !is_safe_path(dir, &full, false) {
            continue;
        }
        let page = read_jsonl_file(&full);
        let live: Vec<&Value> = page.iter().filter(|r| is_live_entry(r)).collect();
        if live.is_empty() {
            if !page.iter().any(|r| r.at("tombstone").text("reason") == Some("erased")) {
                remove_file(&full);
            }
            continue;
        }
        let mut bots: Vec<String> = Vec::new();
        let mut by_bot: HashMap<String, HashSet<String>> = HashMap::new();
        for r in live {
            for b in r.list("bots") {
                let Some(b) = b.as_str() else { continue };
                if !bots.iter().any(|x| x == b) {
                    bots.push(b.to_owned());
                }
                let ids = by_bot.entry(b.to_owned()).or_default();
                if let Some(id) = str_at(r, "id").filter(|i| !i.is_empty()) {
                    ids.insert(id.to_owned());
                }
            }
        }
        surviving_bots.insert(slug.clone(), bots);
        surviving_ids.insert(slug, by_bot);
    }
    let idx_path = owner_people_index_path(dir);
    if !(idx_path.exists() && is_safe_path(dir, &idx_path, false)) {
        return Ok(());
    }
    let mut rebuilt: Vec<Value> = Vec::new();
    let mut changed = false;
    for item in read_people_index(dir) {
        let Some(slug) = str_at(&item, "slug").map(str::to_owned) else {
            changed = true;
            continue;
        };
        if !item.get("byEntry").is_some_and(Value::is_object) {
            rebuilt.push(item);
            continue;
        }
        let Some(bots_alive) = surviving_bots.get(&slug).filter(|b| !b.is_empty()) else {
            changed = true;
            continue;
        };
        let kept_bots: Option<Vec<String>> = item
            .get("bots")
            .and_then(Value::as_array)
            .map(|bots| bots.iter().filter_map(Value::as_str).filter(|b| bots_alive.iter().any(|a| a == b)).map(str::to_owned).collect());
        if kept_bots.as_ref().is_some_and(Vec::is_empty) {
            changed = true;
            continue;
        }
        let mut next = item.clone();
        if let Some(kept) = &kept_bots
            && kept.len() != item.list("bots").len()
        {
            next.put("bots", kept.iter().cloned().map(Value::String).collect::<Vec<_>>());
            changed = true;
        }
        let mut live_ids: HashSet<&String> = HashSet::new();
        if let Some(by_bot) = surviving_ids.get(&slug) {
            let row_bots: Vec<&String> = match &kept_bots {
                Some(kept) => kept.iter().collect(),
                None => bots_alive.iter().collect(),
            };
            for b in row_bots {
                if let Some(ids) = by_bot.get(b) {
                    live_ids.extend(ids.iter());
                }
            }
        }
        let by_entry = next.at("byEntry").as_object().cloned().unwrap_or_default();
        let mut next_by_entry = Map::new();
        let mut pruned = false;
        for (eid, meta) in &by_entry {
            if !live_ids.contains(eid) || erased_people_ids.contains(eid) {
                pruned = true;
                continue;
            }
            next_by_entry.insert(eid.clone(), meta.clone());
        }
        if pruned {
            changed = true;
            let (mut name, mut relation, mut aliases) = (String::new(), String::new(), Vec::<String>::new());
            for meta in next_by_entry.values().filter(|m| m.is_object()) {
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
                for a in meta.list("aliases") {
                    if let Some(a) = a.as_str().map(js::trim).filter(|a| !a.is_empty())
                        && !aliases.iter().any(|x| x == a)
                    {
                        aliases.push(a.to_owned());
                    }
                }
            }
            next.put("byEntry", Value::Object(next_by_entry));
            if !name.is_empty() {
                next.put("name", name);
            }
            if relation.is_empty() {
                next.drop_field("relation");
            } else {
                next.put("relation", relation);
            }
            if aliases.is_empty() {
                next.drop_field("aliases");
            } else {
                next.put("aliases", aliases.into_iter().take(8).collect::<Vec<_>>());
            }
        }
        rebuilt.push(next);
    }
    if changed {
        if rebuilt.is_empty() {
            remove_file(&idx_path);
        } else {
            crate::tier::write_people_index_json(dir, &rebuilt)?;
        }
    }
    Ok(())
}
