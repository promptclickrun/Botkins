//! Changes to JSONL stores as structured operations: appended rows and patched fields, checked
//! strictly, replayed on the live rows, and never able to bring back text that was erased
//! (`validateJsonlOpsStructure`, `applyJsonlOps` and the erase helpers of `upkeep-staging.mjs`).

use std::collections::{HashMap, HashSet};

use bk_base::{Json, Map, Value, js, json};
use bk_memory::guard::continuity_text_hash;

/// Keys that must never be set from a model's output.
pub const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

/// Whether a value is a JSON object (every object read from JSON is a plain one).
pub fn is_plain_object(value: &Value) -> bool {
    value.is_object()
}

/// Whether an object has a key that must never be set.
pub fn has_forbidden_keys(value: &Value) -> bool {
    value.as_object().is_some_and(|map| map.keys().any(|key| FORBIDDEN_KEYS.contains(&key.as_str())))
}

/// `isDeepStrictEqual` for JSON: numbers are equal by value, objects by fields (order apart).
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(key, x)| y.get(key).is_some_and(|y| same(x, y))),
        _ => a == b,
    }
}

/// Reads JSONL text. A line that isn't JSON refuses with its number (the first line is 1).
pub fn parse_jsonl(text: &str) -> Result<Vec<Value>, String> {
    let mut records = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let raw = js::trim(line);
        if raw.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(raw) {
            Ok(value) => records.push(value),
            Err(_) => return Err(format!("invalid-jsonl-line:{}", index + 1)),
        }
    }
    Ok(records)
}

/// Rows as JSONL text: one line each, a newline after every one.
pub fn serialize_jsonl(records: &[Value]) -> String {
    if records.is_empty() {
        return String::new();
    }
    let mut out = records.iter().map(js::stringify).collect::<Vec<_>>().join("\n");
    out.push('\n');
    out
}

/// Checks the shape of the operations of a staged JSONL target. The reason of the first fault.
pub fn validate_ops_structure(op: &str, ops: &Value) -> Result<(), &'static str> {
    if !is_plain_object(ops) || has_forbidden_keys(ops) {
        return Err("invalid-jsonl-ops");
    }
    if ops.as_object().is_some_and(|map| map.keys().any(|key| key != "append" && key != "patch")) {
        return Err("invalid-jsonl-ops-key");
    }
    let present = |key: &str| ops.get(key).is_some_and(|value| !value.is_null());
    if present("append") && !ops.at("append").is_array() {
        return Err("invalid-jsonl-ops-append");
    }
    if present("patch") && !ops.at("patch").is_array() {
        return Err("invalid-jsonl-ops-patch");
    }
    let appends = ops.list("append");
    let patches = ops.list("patch");
    if op == "jsonl-append" {
        if !patches.is_empty() || appends.is_empty() {
            return Err("invalid-jsonl-append-ops");
        }
    } else if op == "jsonl-patch" && patches.is_empty() && appends.is_empty() {
        return Err("empty-jsonl-patch-ops");
    }
    for item in appends {
        if !is_plain_object(item) || has_forbidden_keys(item) {
            return Err("malformed-jsonl-append-item");
        }
    }
    for patch in patches {
        if !is_plain_object(patch) || has_forbidden_keys(patch) {
            return Err("malformed-jsonl-patch-item");
        }
        if patch.text("id").is_none_or(|id| js::trim(id).is_empty()) {
            return Err("malformed-jsonl-patch-id");
        }
        let set = patch.at("set");
        if !is_plain_object(set) || has_forbidden_keys(set) {
            return Err("malformed-jsonl-patch-set");
        }
        let keys: Vec<&String> = set.as_object().map(|map| map.keys().collect()).unwrap_or_default();
        if keys.iter().any(|key| key.as_str() == "tombstone") {
            return Err("patch-cannot-modify-tombstone");
        }
        if !keys.iter().any(|key| !matches!(key.as_str(), "id" | "v" | "createdAt")) {
            return Err("empty-jsonl-patch-set");
        }
    }
    Ok(())
}

/// The keys that erased text is hashed with: the host's, and the one in the erase key file.
pub fn erase_keys(dir: &std::path::Path, host_key: &str) -> Vec<String> {
    let mut keys = vec![host_key.to_owned()];
    let file = bk_memory::files::read_erase_key_if_present(dir);
    if !file.is_empty() && !keys.contains(&file) {
        keys.push(file);
    }
    keys
}

/// Adds the hash of a text under every key.
pub fn add_text_hashes(hashes: &mut HashSet<String>, text: &Value, keys: &[String]) {
    if let Some(text) = text.as_str().filter(|text| !text.is_empty()) {
        for key in keys {
            hashes.insert(continuity_text_hash(text, key));
        }
    }
}

/// Whether a text hashes to one of the erased texts.
pub fn text_matches_erased(text: &Value, hashes: &HashSet<String>, keys: &[String]) -> bool {
    let Some(text) = text.as_str().filter(|text| !text.is_empty()) else { return false };
    if hashes.is_empty() {
        return false;
    }
    keys.iter().any(|key| hashes.contains(&continuity_text_hash(text, key)))
}

/// Whether a row declares, or carries, text that was erased.
pub fn row_is_erased_text(row: &Value, hashes: &HashSet<String>, keys: &[String]) -> bool {
    let declared = row.filled("textHash");
    declared.is_some_and(|hash| hashes.contains(hash)) || text_matches_erased(row.at("text"), hashes, keys)
}

/// The rows after the operations, and what changed.
#[derive(Debug)]
pub struct Applied {
    pub records: Vec<Value>,
    pub added_ids: Vec<String>,
    /// `{ id, prevFields, appliedFields }` of each patch that was applied.
    pub patched_undo: Vec<Value>,
    /// The rows that were added or patched, by place.
    pub touched: HashSet<usize>,
}

/// How the operations are replayed.
#[derive(Default)]
pub struct Replay<'a> {
    pub keys: &'a [String],
    /// Hashes of erased text found elsewhere.
    pub erased: Option<&'a HashSet<String>>,
    /// The live rows changed since staging: what no longer fits is left out instead of refused.
    pub rebase: bool,
}

/// Applies `{ append, patch }` to the live rows.
pub fn apply_ops(live: &[Value], ops: &Value, replay: &Replay) -> Result<Applied, &'static str> {
    let keys = replay.keys;
    let mut next: Vec<Value> = live.to_vec();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut legacy: HashSet<String> = HashSet::new();
    let mut erased: HashSet<String> = replay.erased.cloned().unwrap_or_default();
    for (index, row) in next.iter().enumerate() {
        if let Some(id) = row.filled("id") {
            by_id.insert(id.to_owned(), index);
        }
        if let Some(key) = row.filled("legacyKey") {
            legacy.insert(key.to_owned());
        }
        if row.at("tombstone").text("reason") == Some("erased") {
            if let Some(hash) = row.filled("textHash") {
                erased.insert(hash.to_owned());
            }
            add_text_hashes(&mut erased, row.at("text"), keys);
        }
    }

    let mut added_ids = Vec::new();
    let mut patched_undo = Vec::new();
    let mut touched = HashSet::new();

    for patch in ops.list("patch") {
        let id = patch.text("id").filter(|id| !js::trim(id).is_empty());
        let (Some(id), true) = (id, patch.at("set").is_object()) else { return Err("malformed-jsonl-patch-item") };
        let Some(&index) = by_id.get(id) else {
            if replay.rebase {
                continue;
            }
            return Err("patch-target-missing");
        };
        let existing = &mut next[index];
        if json::truthy(existing.at("tombstone")) {
            if replay.rebase {
                continue;
            }
            return Err("patch-target-tombstoned");
        }
        if replay.rebase && json::truthy(existing.at("supersededBy")) {
            continue;
        }
        let mut previous = Map::new();
        let mut applied = Map::new();
        for (key, value) in patch.at("set").as_object().into_iter().flatten() {
            if matches!(key.as_str(), "id" | "v" | "createdAt" | "tombstone") || FORBIDDEN_KEYS.contains(&key.as_str()) {
                continue;
            }
            if let Some(held) = existing.get(key) {
                previous.insert(key.clone(), held.clone());
            }
            if let Some(fields) = existing.as_object_mut() {
                fields.insert(key.clone(), value.clone());
            }
            applied.insert(key.clone(), value.clone());
        }
        if applied.is_empty() {
            return Err("empty-jsonl-patch-set");
        }
        patched_undo.push(json!({"id": id, "prevFields": previous, "appliedFields": applied}));
        touched.insert(index);
    }

    for raw in ops.list("append") {
        if !is_plain_object(raw) || has_forbidden_keys(raw) {
            return Err("malformed-jsonl-append-item");
        }
        let entry = raw.clone();
        if let Some(id) = entry.filled("id")
            && by_id.contains_key(id)
        {
            if replay.rebase {
                continue;
            }
            return Err("duplicate-entry-id");
        }
        if let Some(key) = entry.filled("legacyKey")
            && legacy.contains(key)
        {
            if replay.rebase {
                continue;
            }
            return Err("duplicate-legacy-key");
        }
        if row_is_erased_text(&entry, &erased, keys) {
            if replay.rebase {
                continue;
            }
            return Err("erased-text-blocked");
        }
        let index = next.len();
        if let Some(id) = entry.filled("id") {
            by_id.insert(id.to_owned(), index);
            added_ids.push(id.to_owned());
        }
        if let Some(key) = entry.filled("legacyKey") {
            legacy.insert(key.to_owned());
        }
        next.push(entry);
        touched.insert(index);
    }

    Ok(Applied { records: next, added_ids, patched_undo, touched })
}

/// The rows of JSONL text that are JSON; a line that isn't is skipped.
pub fn parse_lines_lenient(text: &str) -> Vec<Value> {
    text.split('\n').filter(|line| !js::trim(line).is_empty()).filter_map(|line| serde_json::from_str::<Value>(js::trim(line)).ok()).collect()
}
