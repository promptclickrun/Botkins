//! What the stores hold across the whole data folder: texts that were erased, ids of live entries
//! (so a derived source can name them), and the bank for curation (`upkeep-staging.mjs`).

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Json, Value, js};
use bk_memory::{
    guard::{OWNER_SCOPE, continuity_text_hash, is_bot_id, normalize_continuity_text},
    memory::MEMORY_MAX,
};

use super::{
    jsonl::{add_text_hashes, erase_keys, parse_lines_lenient},
    paths::{assert_no_symlinks, read_bytes},
};

const BANK_FILES: [&str; 5] = ["world.jsonl", "experience.jsonl", "opinion.jsonl", "rule.jsonl", "reflection.jsonl"];

/// The entries of a folder that are not links, with their names, or none when it can't be listed.
fn entries(dir: &Path, folder: &Path) -> Vec<(String, PathBuf, fs::FileType)> {
    let Ok(safe) = assert_no_symlinks(dir, folder) else { return Vec::new() };
    let Ok(read) = fs::read_dir(&safe) else { return Vec::new() };
    read.flatten()
        .filter_map(|entry| {
            let kind = entry.file_type().ok()?;
            (!kind.is_symlink()).then(|| (entry.file_name().to_string_lossy().into_owned(), entry.path(), kind))
        })
        .collect()
}

fn each_jsonl_in(dir: &Path, folder: &Path, visit: &mut dyn FnMut(&[u8])) {
    for (name, path, kind) in entries(dir, folder) {
        if kind.is_file()
            && name.ends_with(".jsonl")
            && let Some(bytes) = read_bytes(&path, None)
        {
            visit(&bytes);
        }
    }
}

fn each_jsonl_file(dir: &Path, file: &Path, visit: &mut dyn FnMut(&[u8])) {
    if let Ok(safe) = assert_no_symlinks(dir, file)
        && let Some(bytes) = read_bytes(&safe, None)
    {
        visit(&bytes);
    }
}

/// The bot folders of `memory/`: names that are bot ids, not the owner's.
fn bot_folders(dir: &Path) -> Vec<(String, PathBuf)> {
    entries(dir, &dir.join("memory"))
        .into_iter()
        .filter(|(name, _, kind)| kind.is_dir() && name != OWNER_SCOPE && is_bot_id(name))
        .map(|(name, path, _)| (name, path))
        .collect()
}

fn goal_folders(dir: &Path) -> Vec<PathBuf> {
    entries(dir, &dir.join("goals")).into_iter().filter(|(_, _, kind)| kind.is_dir()).map(|(_, path, _)| path).collect()
}

/// Every continuity JSONL store on the host.
fn for_each_continuity_jsonl(dir: &Path, visit: &mut dyn FnMut(&[u8])) {
    let owner = dir.join("memory").join(OWNER_SCOPE);
    each_jsonl_in(dir, &owner.join("bank"), visit);
    each_jsonl_in(dir, &owner.join("people"), visit);
    each_jsonl_in(dir, &owner.join("groups"), visit);
    each_jsonl_file(dir, &owner.join("goal-leads.jsonl"), visit);
    for (_, bot) in bot_folders(dir) {
        each_jsonl_in(dir, &bot.join("daily"), visit);
        each_jsonl_file(dir, &bot.join("alignment").join("repairs.jsonl"), visit);
        each_jsonl_file(dir, &bot.join("traces.jsonl"), visit);
        each_jsonl_file(dir, &bot.join("goal-leads.jsonl"), visit);
    }
    for goal in goal_folders(dir) {
        each_jsonl_file(dir, &goal.join("progress.jsonl"), visit);
    }
}

/// The hashes of every text that was erased, anywhere (§4.5).
pub fn collect_all_erased_hashes(dir: &Path, host_key: &str) -> HashSet<String> {
    let keys = erase_keys(dir, host_key);
    let mut hashes = HashSet::new();
    for_each_continuity_jsonl(dir, &mut |bytes| {
        for row in parse_lines_lenient(&String::from_utf8_lossy(bytes)) {
            if row.at("tombstone").text("reason") != Some("erased") {
                continue;
            }
            if let Some(hash) = row.filled("textHash") {
                hashes.insert(hash.to_owned());
            }
            add_text_hashes(&mut hashes, row.at("text"), &keys);
        }
    });
    for (_, bot) in bot_folders(dir) {
        let Some(bytes) = read_bytes(&bot.join("alignment").join("state.json"), Some(dir)) else { continue };
        let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else { continue };
        for row in parsed.list("items") {
            if row.at("tombstone").text("reason") != Some("erased") {
                continue;
            }
            if let Some(hash) = row.filled("textHash") {
                hashes.insert(hash.to_owned());
            }
            add_text_hashes(&mut hashes, row.at("text"), &keys);
        }
    }
    hashes
}

/// The ids of every live entry a derived source may name.
pub fn collect_live_entry_ids(dir: &Path, bot_id: Option<&str>) -> HashSet<String> {
    let mut ids = HashSet::new();
    let mut scan = |bytes: &[u8]| {
        for row in parse_lines_lenient(&String::from_utf8_lossy(bytes)) {
            if let Some(id) = row.filled("id")
                && !bk_base::json::truthy(row.at("tombstone"))
            {
                ids.insert(id.to_owned());
            }
        }
    };
    let owner = dir.join("memory").join(OWNER_SCOPE);
    each_jsonl_in(dir, &owner.join("bank"), &mut scan);
    each_jsonl_in(dir, &owner.join("people"), &mut scan);
    each_jsonl_in(dir, &owner.join("groups"), &mut scan);
    each_jsonl_file(dir, &owner.join("goal-leads.jsonl"), &mut scan);
    match bot_id.filter(|id| is_bot_id(id)) {
        Some(bot) => {
            let folder = dir.join("memory").join(bot);
            each_jsonl_in(dir, &folder.join("daily"), &mut scan);
            each_jsonl_file(dir, &folder.join("alignment").join("repairs.jsonl"), &mut scan);
            each_jsonl_file(dir, &folder.join("traces.jsonl"), &mut scan);
            each_jsonl_file(dir, &folder.join("goal-leads.jsonl"), &mut scan);
            let state = read_bytes(&folder.join("alignment").join("state.json"), Some(dir));
            if let Some(bytes) = state
                && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
            {
                for row in parsed.list("items") {
                    if let Some(id) = row.filled("id")
                        && !bk_base::json::truthy(row.at("tombstone"))
                    {
                        ids.insert(id.to_owned());
                    }
                }
            }
        }
        None => {
            for (_, folder) in bot_folders(dir) {
                each_jsonl_in(dir, &folder.join("daily"), &mut scan);
            }
        }
    }
    let mut goals = Vec::new();
    for goal in goal_folders(dir) {
        each_jsonl_file(dir, &goal.join("progress.jsonl"), &mut |bytes| goals.push(bytes.to_vec()));
    }
    for bytes in goals {
        for row in parse_lines_lenient(&String::from_utf8_lossy(&bytes)) {
            if let Some(id) = row.filled("id")
                && !bk_base::json::truthy(row.at("tombstone"))
            {
                ids.insert(id.to_owned());
            }
        }
    }
    ids
}

/// The owner's bank entries, for the demotion check of the curation pass.
pub fn read_owner_bank_entries(dir: &Path) -> Vec<Value> {
    let folder = dir.join("memory").join(OWNER_SCOPE).join("bank");
    let Ok(safe) = assert_no_symlinks(dir, &folder) else { return Vec::new() };
    if !safe.exists() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for file in BANK_FILES {
        if let Some(bytes) = read_bytes(&safe.join(file), Some(dir)) {
            out.extend(parse_lines_lenient(&String::from_utf8_lossy(&bytes)));
        }
    }
    out
}

/// Whether the curation pass may take a line out of MEMORY.md: only when a live bank entry says the same
/// and (the file is over 80% full, or the entry was superseded).
pub fn can_bank_curate_demote(line: &str, live_memory_length: usize, bank: &[Value], keys: &[String]) -> bool {
    let norm = normalize_continuity_text(line);
    if norm.is_empty() {
        return true;
    }
    let stripped = js::trim(strip_bullet(line));
    let norm_stripped = if stripped.is_empty() { norm.clone() } else { normalize_continuity_text(stripped) };
    let mut hashes = HashSet::new();
    for key in keys {
        hashes.insert(continuity_text_hash(line, key));
        if !stripped.is_empty() {
            hashes.insert(continuity_text_hash(stripped, key));
        }
    }
    let matching: Vec<&Value> = bank
        .iter()
        .filter(|entry| {
            if !bk_base::json::truthy(entry) || bk_base::json::truthy(entry.at("tombstone")) {
                return false;
            }
            if let Some(text) = entry.text("text") {
                let folded = normalize_continuity_text(text);
                if folded == norm || folded == norm_stripped {
                    return true;
                }
            }
            entry.filled("textHash").is_some_and(|hash| hashes.contains(hash))
        })
        .collect();
    if matching.is_empty() {
        return false;
    }
    let over = live_memory_length as f64 > MEMORY_MAX as f64 * 0.8;
    matching.iter().any(|entry| bk_base::json::truthy(entry.at("supersededBy")) || over)
}

/// `text.replace(/^[-*]\s+/, "")`.
pub fn strip_bullet(text: &str) -> &str {
    if let Some(rest) = text.strip_prefix(['-', '*'])
        && rest.chars().next().is_some_and(js::is_space)
    {
        return js::trim_start(rest);
    }
    text
}
