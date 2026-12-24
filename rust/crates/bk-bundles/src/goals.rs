//! A bot's goals as a bundle carries them: the board item, the text files of its folder and the checksums of its attachments,
//! and the same put back on the other computer. Follows `botGoalsOf`, `readGoalFolderForBundle` and the goal part of
//! `importBotBundleOnTarget` in `node-convert.mjs`.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_convert::{
    receive::StagedBlobs,
    text::{FILES_MAX_BYTES, goal_blob_key, is_safe_goal_attachment_rel_path, is_safe_goal_id, is_safe_goal_text_rel_path, locale_compare},
};
use bk_spaces::goal_workspaces::{assert_no_symlinks_in_data, goal_dir_path};
use bk_state::State;

use crate::fsx::{copy_private, mkdirs, read_text, sha256_file, sorted_entries, write_private};

fn is_goal(item: &Value) -> bool {
    item.text("kind") == Some("goal")
}

/// The goals of a bot, and the subgoals of its top goals, parents first, then oldest first.
pub fn bot_goals(state: &State, bot: &str) -> Vec<Value> {
    let all: Vec<&Value> = state.key("board").as_array().map(|items| items.iter().filter(|item| is_goal(item)).collect()).unwrap_or_default();
    let top: HashSet<&str> =
        all.iter().filter(|goal| goal.text("botId") == Some(bot) && !json::truthy(goal.at("parentGoalId"))).filter_map(|goal| goal.text("id")).collect();
    let mut owned: Vec<Value> = all
        .into_iter()
        .filter(|goal| goal.text("botId") == Some(bot) || goal.text("parentGoalId").is_some_and(|parent| top.contains(parent)))
        .cloned()
        .collect();
    owned.sort_by(|a, b| {
        let (a_sub, b_sub) = (json::truthy(a.at("parentGoalId")), json::truthy(b.at("parentGoalId")));
        a_sub.cmp(&b_sub).then_with(|| {
            let diff = a.number("createdAt").unwrap_or(0.0) - b.number("createdAt").unwrap_or(0.0);
            if diff != 0.0 { diff.total_cmp(&0.0) } else { locale_compare(&js::string(a.at("id")), &js::string(b.at("id"))) }
        })
    });
    owned
}

/// The text files and the attachments of a goal's folder. A folder with a link on the way gives nothing.
pub fn read_folder(ws_dir: &Path, goal_id: &str) -> Result<(Map, Vec<Value>)> {
    let (mut text_files, mut attachments) = (Map::new(), Vec::<Value>::new());
    if !is_safe_goal_id(goal_id) {
        return Ok((text_files, attachments));
    }
    let Ok(root) = goal_dir_path(ws_dir, goal_id) else { return Ok((text_files, attachments)) };
    if !root.exists() || assert_no_symlinks_in_data(ws_dir, &root).is_err() {
        return Ok((text_files, attachments));
    }
    for top in ["GOAL.md", "progress.jsonl", "study.json"] {
        let path = root.join(top);
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file())
            && let Ok(text) = read_text(&path)
        {
            text_files.insert(top.into(), Value::String(text));
        }
    }
    for sub in ["briefs", "notes"] {
        walk_text(&root.join(sub), sub, &mut text_files);
    }
    let files = root.join("files");
    if files.exists() {
        let mut total = 0u64;
        walk_files(&files, "files", goal_id, &mut total, &mut attachments)?;
    }
    let mut sorted: Vec<(String, Value)> = text_files.into_iter().collect();
    sorted.sort_by(|a, b| locale_compare(&a.0, &b.0));
    attachments.sort_by(|a, b| locale_compare(a.text("relPath").unwrap_or_default(), b.text("relPath").unwrap_or_default()));
    Ok((sorted.into_iter().collect(), attachments))
}

fn walk_text(dir: &Path, prefix: &str, out: &mut Map) {
    for entry in sorted_entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || name.ends_with(".tmp") {
            continue;
        }
        let rel = format!("{prefix}/{name}");
        if kind.is_dir() {
            walk_text(&dir.join(&name), &rel, out);
        } else if kind.is_file()
            && let Ok(text) = read_text(&dir.join(&name))
        {
            out.insert(rel, Value::String(text));
        }
    }
}

fn walk_files(dir: &Path, prefix: &str, goal_id: &str, total: &mut u64, out: &mut Vec<Value>) -> Result<()> {
    for entry in sorted_entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || name.ends_with(".tmp") {
            continue;
        }
        let rel = format!("{prefix}/{name}");
        if kind.is_dir() {
            walk_files(&dir.join(&name), &rel, goal_id, total, out)?;
        } else if kind.is_file() {
            let (sha256, bytes) = sha256_file(&dir.join(&name))?;
            *total += bytes;
            if *total > FILES_MAX_BYTES {
                return Err(Error::new(format!("Goal {goal_id} attachments exceed the {FILES_MAX_BYTES} byte limit.")));
            }
            out.push(json!({ "relPath": rel, "sha256": sha256, "bytes": bytes }));
        }
    }
    Ok(())
}

/// The goals of a bot as the bundle holds them. The letter read state is never carried: the JavaScript looks it up by goal id
/// in a document that is keyed by `version` and `read`, so it never finds it.
pub fn read_for_bundle(ws_dir: &Path, state: &State, bot: &str) -> Result<Vec<Value>> {
    bot_goals(state, bot)
        .into_iter()
        .map(|goal| {
            let (text_files, attachments) = read_folder(ws_dir, goal.text("id").unwrap_or_default())?;
            Ok(json!({ "item": goal, "textFiles": Value::Object(text_files), "attachments": attachments }))
        })
        .collect()
}

/// A goal attachment that arrived and checked out, by its key.
pub type Verified = HashMap<String, PathBuf>;

/// Checks every attachment of every goal against what was staged, before anything is written.
pub fn check_attachments(goals: &[Value], staged: &StagedBlobs) -> Result<Verified> {
    let mut verified = Verified::new();
    for goal in goals {
        let source_id = js::string(goal.at("item").at("id"));
        let mut goal_bytes = 0u64;
        for attachment in goal.list("attachments") {
            let rel = js::string(attachment.at("relPath"));
            if !is_safe_goal_id(&source_id) || !is_safe_goal_attachment_rel_path(&rel) {
                return Err(Error::new(format!("Invalid goal attachment path: {rel}")));
            }
            let key = goal_blob_key(&source_id, &rel);
            let Some(path) = staged.path(&key).filter(|path| path.exists()) else {
                return Err(Error::new(format!("Missing staged goal attachment {rel} for goal {source_id}.")));
            };
            let (sha256, bytes) = sha256_file(path)?;
            if Some(sha256.as_str()) != attachment.text("sha256") || js::to_number(attachment.at("bytes")) != bytes as f64 {
                return Err(Error::new(format!("Goal attachment verification failed for {rel}.")));
            }
            goal_bytes += bytes;
            if goal_bytes > bk_convert::text::MAX_GOAL_ATTACHMENT_BYTES {
                return Err(Error::new(format!("Goal {source_id} attachments exceed {} bytes.", bk_convert::text::MAX_GOAL_ATTACHMENT_BYTES)));
            }
            verified.insert(key, path.to_path_buf());
        }
    }
    Ok(verified)
}

/// Writes a file of a goal's folder: only below the folder, never through a link, in one step.
fn write_below(ws_dir: &Path, folder: &Path, rel: &str, put: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
    let dest = bk_convert::text::normalize_path(&folder.join(rel));
    if !dest.starts_with(folder) || dest == folder {
        return Ok(());
    }
    assert_no_symlinks_in_data(ws_dir, &dest)?;
    if let Some(parent) = dest.parent() {
        mkdirs(parent)?;
    }
    put(&dest)
}

/// Puts the goals of a bundle in the board and in the folders of `goals/`. Ids that are taken, or that are not safe names, get
/// new ones. Every folder made is told to `created`, so a failed import can take it away.
/// Gives each old goal id with the one it has here.
pub fn import_goals(
    ws_dir: &Path,
    state: &mut State,
    team: &Value,
    goals: &[Value],
    bot: &str,
    verified: &Verified,
    created: &mut dyn FnMut(&Path),
) -> Result<HashMap<String, String>> {
    let mut map: HashMap<String, String> = HashMap::new();
    if goals.is_empty() {
        return Ok(map);
    }
    if !state.key("board").is_array() {
        *state.key_mut("board") = Value::Array(Vec::new());
    }
    let fallback = bk_spaces::spaces::for_cards(state, team, "owner", "goal").ok().and_then(|space| space.text("id").map(str::to_owned)).unwrap_or_default();
    let space_ids: HashSet<String> = state.docs(bk_state::Docs::Spaces).iter().filter_map(|space| space.text("id").map(str::to_owned)).collect();
    let mut ordered: Vec<&Value> = goals.iter().collect();
    ordered.sort_by_key(|goal| json::truthy(goal.at("item").at("parentGoalId")));
    let mut touched: Vec<String> = Vec::new();
    for entry in ordered {
        if !entry.at("item").is_object() {
            continue;
        }
        let mut item = entry.at("item").clone();
        let old_id = js::string(item.at("id"));
        let collides = !is_safe_goal_id(&old_id)
            || state.key("board").as_array().is_some_and(|board| board.iter().any(|existing| existing.text("id") == Some(old_id.as_str())))
            || goal_dir_path(ws_dir, &old_id).is_ok_and(|path| path.exists());
        let new_id = if collides { bk_base::uuid() } else { old_id.clone() };
        if !old_id.is_empty() {
            map.insert(old_id.clone(), new_id.clone());
        }
        item.put("id", new_id.as_str());
        item.put("kind", "goal");
        item.put("botId", bot);
        if !json::truthy(item.at("spaceId")) || !space_ids.contains(&js::string(item.at("spaceId"))) {
            let space = if fallback.is_empty() { js::string(item.at("spaceId")) } else { fallback.clone() };
            item.put("spaceId", space);
        }
        if json::truthy(item.at("parentGoalId")) {
            match map.get(&js::string(item.at("parentGoalId"))) {
                Some(parent) => item.put("parentGoalId", parent.as_str()),
                None => item.drop_field("parentGoalId"),
            }
        }
        if let Some(space) = item.text("spaceId").filter(|space| !space.is_empty()) {
            touched.push(space.to_owned());
        }
        if let Some(board) = state.key_mut("board").as_array_mut() {
            board.push(item);
        }

        let folder = goal_dir_path(ws_dir, &new_id)?;
        if !folder.exists() {
            created(&folder);
        }
        for (rel, text) in entry.at("textFiles").as_object().into_iter().flatten() {
            let Some(text) = text.as_str().filter(|_| is_safe_goal_text_rel_path(rel)) else { continue };
            write_below(ws_dir, &folder, rel, |dest| write_private(dest, text.as_bytes()))?;
        }
        for attachment in entry.list("attachments") {
            let rel = js::string(attachment.at("relPath"));
            if !attachment.is_object() || !is_safe_goal_attachment_rel_path(&rel) {
                continue;
            }
            let Some(staged) = verified.get(&goal_blob_key(&old_id, &rel)).filter(|path| path.exists()) else {
                return Err(Error::new(format!("Missing staged attachment {rel} for goal {old_id}.")));
            };
            write_below(ws_dir, &folder, &rel, |dest| copy_private(staged, dest))?;
        }
        // A letter the source had read stays read.
        for (date, read_at) in entry.at("letterReadState").as_object().into_iter().flatten() {
            if let Some(at) = read_at.as_f64().filter(|at| at.is_finite() && *at > 0.0) {
                let _ = bk_spaces::goal_workspaces::mark_goal_letter_read(ws_dir, &new_id, date, true, at as i64);
            }
        }
    }
    let mut seen = HashSet::new();
    for space in touched {
        if seen.insert(space.clone()) {
            bk_spaces::spaces::touch(state, &space, bk_base::now_ms());
        }
    }
    Ok(map)
}
