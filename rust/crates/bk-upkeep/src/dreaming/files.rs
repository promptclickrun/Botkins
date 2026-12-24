//! Reading the files dreaming works from, never through a link and never outside the data folder
//! (`safeReadUtf8`, `collectErasedHashesForHost`, `collectLiveEntryIdsForBot` of `dreaming.mjs`).

use std::{collections::HashSet, fs, path::Path};

use bk_base::{Json, Value, js};
use bk_memory::{
    files::is_safe_path,
    guard::{OWNER_SCOPE, continuity_text_hash, is_bot_id, is_entry_id},
};

/// The bytes of a file below the data folder, or nothing when it is missing, a link, or not a file.
pub fn safe_read(dir: &Path, rel: &str) -> Option<Vec<u8>> {
    let full = dir.join(rel);
    if !is_safe_path(dir, &full, true) {
        return None;
    }
    let meta = fs::symlink_metadata(&full).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    fs::read(&full).ok()
}

/// [`safe_read`] as text.
pub fn safe_read_text(dir: &Path, rel: &str) -> Option<String> {
    safe_read(dir, rel).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

fn records(dir: &Path, rel: &str) -> Vec<Value> {
    let Some(raw) = safe_read_text(dir, rel) else { return Vec::new() };
    split_lines_loose(&raw).filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(Value::is_object).collect()
}

fn split_lines_loose(raw: &str) -> impl Iterator<Item = &str> {
    raw.split('\n').map(js::trim).filter(|line| !line.is_empty())
}

/// The `.jsonl` files of a folder, as paths relative to the data folder.
fn jsonl_files(dir: &Path, rel: &str) -> Vec<String> {
    let full = dir.join(rel);
    if !is_safe_path(dir, &full, true) || !full.exists() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&full) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file() && !kind.is_symlink()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.ends_with(".jsonl"))
        .collect();
    names.sort();
    names.into_iter().map(|name| format!("{rel}/{name}")).collect()
}

fn bot_folders(dir: &Path) -> Vec<String> {
    let root = dir.join("memory");
    if !is_safe_path(dir, &root, true) || !root.exists() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&root) else { return Vec::new() };
    let mut ids: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name != OWNER_SCOPE && is_bot_id(name))
        .collect();
    ids.sort();
    ids
}

/// Every hash of an erased text across the bank, people, groups, goal leads and every bot's own stores: an erased
/// sentence never comes back through a dream (§4.5).
pub fn erased_hashes(dir: &Path, host_key: &str) -> HashSet<String> {
    let mut erased = HashSet::new();
    let mut add = |rec: &Value| {
        if rec.at("tombstone").text("reason") != Some("erased") {
            return;
        }
        if let Some(hash) = rec.filled("textHash") {
            erased.insert(hash.to_owned());
        }
        if let Some(text) = rec.filled("text") {
            erased.insert(continuity_text_hash(text, host_key));
        }
    };
    let owner = format!("memory/{OWNER_SCOPE}");
    let mut files: Vec<String> = ["bank", "people", "groups"].iter().flat_map(|name| jsonl_files(dir, &format!("{owner}/{name}"))).collect();
    files.push(format!("{owner}/goal-leads.jsonl"));
    for bot in bot_folders(dir) {
        files.extend(jsonl_files(dir, &format!("memory/{bot}/daily")));
        files.extend(["repairs.jsonl"].iter().map(|name| format!("memory/{bot}/alignment/{name}")));
        files.push(format!("memory/{bot}/traces.jsonl"));
        files.push(format!("memory/{bot}/goal-leads.jsonl"));
    }
    for file in &files {
        records(dir, file).iter().for_each(&mut add);
    }
    for bot in bot_folders(dir) {
        if let Some(state) = safe_read_text(dir, &format!("memory/{bot}/alignment/state.json")).and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) {
            state.list("items").iter().for_each(&mut add);
        }
    }
    let goals = dir.join("goals");
    if is_safe_path(dir, &goals, true)
        && let Ok(entries) = fs::read_dir(&goals)
    {
        for goal in entries.flatten().filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())) {
            if let Some(name) = goal.file_name().to_str() {
                records(dir, &format!("goals/{name}/progress.jsonl")).iter().for_each(&mut add);
            }
        }
    }
    erased
}

/// The ids of the live entries a bot's dream may cite.
pub fn live_entry_ids(dir: &Path, bot_id: &str) -> HashSet<String> {
    let mut ids = HashSet::new();
    let mut add = |rec: &Value| {
        if rec.is_object()
            && !bk_base::json::truthy(rec.at("tombstone"))
            && let Some(id) = rec.text("id").filter(|id| is_entry_id(id))
        {
            ids.insert(id.to_owned());
        }
    };
    let owner = format!("memory/{OWNER_SCOPE}");
    let mut files: Vec<String> = ["bank", "people", "groups"].iter().flat_map(|name| jsonl_files(dir, &format!("{owner}/{name}"))).collect();
    files.push(format!("{owner}/goal-leads.jsonl"));
    if is_bot_id(bot_id) {
        files.extend(jsonl_files(dir, &format!("memory/{bot_id}/daily")));
        files.push(format!("memory/{bot_id}/alignment/repairs.jsonl"));
        files.push(format!("memory/{bot_id}/traces.jsonl"));
        files.push(format!("memory/{bot_id}/goal-leads.jsonl"));
    }
    for file in &files {
        records(dir, file).iter().for_each(&mut add);
    }
    if is_bot_id(bot_id)
        && let Some(state) = safe_read_text(dir, &format!("memory/{bot_id}/alignment/state.json")).and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        state.list("items").iter().for_each(&mut add);
    }
    ids
}

/// The daily entries of a day that dreaming may read.
pub fn daily_records(dir: &Path, bot_id: &str, day: &str) -> Vec<Value> {
    records(dir, &format!("memory/{bot_id}/daily/{day}.jsonl"))
}
