//! Undoes a promoted change by its id, never bringing back what the person erased
//! (`undoPromote` of `upkeep-staging.mjs`).

use std::collections::HashMap;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_memory::{
    guard::{OWNER_SCOPE, continuity_text_hash},
    live::{Effects, Live},
};

use super::jsonl::erase_keys;
use super::{
    Cx,
    jsonl::{parse_jsonl, same, serialize_jsonl, text_matches_erased},
    ledger::{append_ledger_row, read_ledger},
    locks::Locks,
    ops::{MAX_ACTIVE_SKILLS, OpOpts, View, active_skills, apply_mutation, is_retired_skill, skill_bots, validate_op},
    paths::{Scopes, assert_no_symlinks, assert_valid_scope, is_safe_id, read_bytes, resolve_data_path, safe_rm, safe_write, sha256, undo_dir},
    promote::{lock_keys, stale_sessions},
    scan::{collect_all_erased_hashes, strip_bullet},
};

struct Planned {
    target: Value,
    live_path: std::path::PathBuf,
    live: Option<Vec<u8>>,
    backup: Option<Vec<u8>>,
}

fn erased_text(row: &Value, hashes: &std::collections::HashSet<String>, keys: &[String]) -> bool {
    let declared = row.filled("textHash");
    declared.is_some_and(|hash| hashes.contains(hash)) || text_matches_erased(row.at("text"), hashes, keys)
}

/// Undoes the promote with this id, in this scope. The locks of the run are taken first.
pub async fn undo_promote(cx: &Cx<'_>, locks: &Locks, scope: Option<&str>, promote_id: &Value, now: i64) -> Result<Value> {
    let Some(promote_id) = promote_id.as_str().filter(|id| !id.is_empty() && is_safe_id(id)) else { return Err(Error::new("Give a valid promoteId to undo.")) };
    let dir = cx.ws.dir();
    let search = assert_valid_scope(&Value::from(scope.filter(|scope| !scope.is_empty()).unwrap_or(OWNER_SCOPE)))?.to_owned();
    let rows = read_ledger(dir, &search, 0, true)?;
    let Some(row) = rows.iter().find(|row| row.text("promoteId") == Some(promote_id) && row.text("status") == Some("promoted")).cloned() else {
        return Err(Error::new("That upkeep run was not found."));
    };
    let default = Value::from(search.as_str());
    let primary = assert_valid_scope(row.get("primaryScope").filter(|scope| !scope.is_null()).unwrap_or(&default))?.to_owned();
    let is_undone = |rows: &[Value]| rows.iter().any(|held| held.text("status") == Some("undone") && held.text("undonePromoteId") == Some(promote_id));
    let primary_rows = if primary == search { rows } else { read_ledger(dir, &primary, 0, true)? };
    if is_undone(&primary_rows) {
        return Err(Error::new("That upkeep run was already undone."));
    }
    let keys = lock_keys(&row);
    locks.with(&keys, || run_undo(cx, &row, &primary, promote_id, now)).await
}

fn run_undo(cx: &Cx, row: &Value, primary: &str, promote_id: &str, now: i64) -> Result<Value> {
    let dir = cx.ws.dir();
    let fresh = read_ledger(dir, primary, 0, true)?;
    if fresh.iter().any(|held| held.text("status") == Some("undone") && held.text("undonePromoteId") == Some(promote_id)) {
        return Err(Error::new("That upkeep run was already undone."));
    }
    let undo_root = undo_dir(dir, primary, promote_id)?;
    let keys = erase_keys(dir, cx.host_key);
    let erased = collect_all_erased_hashes(dir, cx.host_key);
    let names: Vec<&str> = row.list("scopes").iter().map(|scope| scope.as_str().unwrap_or("")).collect();
    let scopes = Scopes::of(&names, row.text("botId"));
    let fx = Effects::new(&*cx.links.neighbours);
    let mut state = cx.ws.write();

    // Nothing is changed until every target and operation has been checked.
    let mut planned: Vec<Planned> = Vec::new();
    for target in row.list("targets") {
        let path = target.text("path").unwrap_or_default();
        let live_path = resolve_data_path(dir, &Value::from(path))?.full;
        let live = read_bytes(&live_path, Some(dir));
        let mut backup = None;
        if target.text("op") == Some("replace") {
            let live_hash = live.as_ref().map(|bytes| sha256(bytes));
            if live_hash.as_deref() != target.text("newHash") {
                return Err(Error::new("A later change touched this file. Undo that first."));
            }
            if !bk_base::json::truthy(target.at("created")) {
                let file = assert_no_symlinks(dir, &undo_root.join(path))?;
                if !file.exists() {
                    return Err(Error::new("Undo copy is no longer available for this file."));
                }
                let bytes = std::fs::read(&file).map_err(|error| Error::system(error.to_string()))?;
                if path.ends_with(".md") && !erased.is_empty() {
                    let live_text = live.as_ref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).unwrap_or_default();
                    let held: std::collections::HashSet<&str> = live_text.split('\n').map(js::trim).filter(|line| !line.is_empty()).collect();
                    for line in String::from_utf8_lossy(&bytes).split('\n') {
                        let trimmed = js::trim(line);
                        if trimmed.is_empty() || held.contains(trimmed) {
                            continue;
                        }
                        let stripped = js::trim(strip_bullet(trimmed));
                        if text_matches_erased(&Value::from(trimmed), &erased, &keys)
                            || (!stripped.is_empty() && text_matches_erased(&Value::from(stripped), &erased, &keys))
                        {
                            return Err(Error::new("Cannot restore erased content."));
                        }
                    }
                } else if path.ends_with("/alignment/state.json")
                    && !erased.is_empty()
                    && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
                {
                    for item in parsed.list("items") {
                        if !item.is_object() || bk_base::json::truthy(item.at("tombstone")) {
                            continue;
                        }
                        let declared = item.filled("textHash");
                        let computed = item.filled("text").map(|text| continuity_text_hash(text, cx.host_key));
                        if declared.is_some_and(|hash| erased.contains(hash)) || computed.as_ref().is_some_and(|hash| erased.contains(hash)) {
                            return Err(Error::new("Cannot restore erased content."));
                        }
                    }
                }
                backup = Some(bytes);
            }
        }
        planned.push(Planned { target: target.clone(), live_path, live, backup });
    }

    let mut deltas: HashMap<String, i64> = HashMap::new();
    {
        let live = Live::new(cx.ws, &state);
        let view = View { state: &state, ground: &live, links: cx.links };
        for op in row.list("workspaceOps") {
            let opts = OpOpts { bot_id: row.text("botId"), scopes, mode: "inverse", require_target: true };
            let current = match validate_op(&view, op, &opts) {
                Ok(current) => current,
                Err(reason) => return Err(Error::new(format!("Invalid workspace undo operation ({reason})."))),
            };
            let Some(current) = current.filter(|current| same(&current.token, op.at("promotedUpdatedAt"))) else {
                return Err(Error::new("A later change touched this item. Undo that first."));
            };
            if op.text("kind") == Some("skill-measure")
                && op.at("inverse").has("measure")
                && let Some(skill) = current.skill
            {
                let was = i64::from(!is_retired_skill(skill));
                let will = i64::from(op.at("inverse").at("measure").text("status") != Some("retired"));
                if will != was
                    && let Some(bot) = &current.bot_id
                {
                    *deltas.entry(bot.clone()).or_default() += will - was;
                }
            }
        }
    }
    for (bot_id, delta) in &deltas {
        if *delta > 0
            && let Some(bot) = state.bot(bot_id)
            && active_skills(bot) as i64 + delta > MAX_ACTIVE_SKILLS as i64
        {
            return Err(Error::new("Restoring these learned skills would exceed the 20 active learned-skill limit."));
        }
    }

    for step in &planned {
        let path = step.target.text("path").unwrap_or_default();
        let op = step.target.text("op").unwrap_or_default();
        let created = bk_base::json::truthy(step.target.at("created"));
        if op == "replace" {
            let jsonl = path.ends_with(".jsonl");
            let live_erased: Vec<Value> = if jsonl {
                step.live
                    .as_ref()
                    .and_then(|bytes| parse_jsonl(&String::from_utf8_lossy(bytes)).ok())
                    .map(|rows| rows.into_iter().filter(|row| row.at("tombstone").text("reason") == Some("erased")).collect())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            if created {
                if live_erased.is_empty() {
                    safe_rm(dir, &step.live_path)?;
                } else {
                    safe_write(dir, &step.live_path, serialize_jsonl(&live_erased).as_bytes())?;
                }
            } else if jsonl {
                let backup = step.backup.as_deref().unwrap_or_default();
                match parse_jsonl(&String::from_utf8_lossy(backup)) {
                    Ok(records) => {
                        let mut merged: Vec<Value> = Vec::new();
                        for record in records {
                            if !bk_base::json::truthy(record.at("tombstone")) && !erased.is_empty() && erased_text(&record, &erased, &keys) {
                                continue;
                            }
                            merged.push(record);
                        }
                        for held in live_erased {
                            if merged.iter().any(|row| same(row, &held)) {
                                continue;
                            }
                            let at = held.filled("id").and_then(|id| merged.iter().position(|row| row.text("id") == Some(id)));
                            match at {
                                Some(index) => merged[index] = held,
                                None => merged.push(held),
                            }
                        }
                        safe_write(dir, &step.live_path, serialize_jsonl(&merged).as_bytes())?;
                    }
                    Err(_) => {
                        safe_write(dir, &step.live_path, backup)?;
                    }
                }
            } else {
                safe_write(dir, &step.live_path, step.backup.as_deref().unwrap_or_default())?;
            }
        } else if op == "jsonl-append" || op == "jsonl-patch" {
            let Some(live) = &step.live else { continue };
            let Ok(records) = parse_jsonl(&String::from_utf8_lossy(live)) else { continue };
            let added: Vec<&str> = step.target.list("addedIds").iter().filter_map(Value::as_str).collect();
            let patched: HashMap<&str, &Value> = step.target.list("patchedUndo").iter().filter_map(|patch| patch.text("id").map(|id| (id, patch))).collect();
            let next: Vec<Value> = records
                .into_iter()
                .map(|record| {
                    if record.at("tombstone").text("reason") == Some("erased") {
                        return record;
                    }
                    let id = record.filled("id");
                    if let Some(id) = id.filter(|id| added.contains(id)) {
                        let _ = id;
                        let mut out = record.clone();
                        out.put("updatedAt", now);
                        out.put("tombstone", json!({"at": now, "by": "owner", "reason": "undone"}));
                        return out;
                    }
                    if let Some(patch) = id.and_then(|id| patched.get(id)) {
                        let mut copy = record.clone();
                        for (key, applied) in patch.at("appliedFields").as_object().into_iter().flatten() {
                            if same(copy.at(key), applied) && js::stringify(copy.at(key)) == js::stringify(applied) {
                                match patch.at("prevFields").get(key) {
                                    Some(previous) => copy.put(key, previous.clone()),
                                    None => copy.drop_field(key),
                                }
                            }
                        }
                        if !bk_base::json::truthy(copy.at("tombstone")) && !erased.is_empty() && erased_text(&copy, &erased, &keys) {
                            return record;
                        }
                        copy.put("updatedAt", now);
                        return copy;
                    }
                    if let Some(by) = record.filled("supersededBy").filter(|by| added.contains(by)) {
                        let _ = by;
                        if erased_text(&record, &erased, &keys) {
                            return record;
                        }
                        let mut copy = record.clone();
                        copy.drop_field("supersededBy");
                        copy.put("updatedAt", now);
                        return copy;
                    }
                    record
                })
                .collect();
            let has_live = next.iter().any(|record| !bk_base::json::truthy(record.at("tombstone")));
            let has_erased = next.iter().any(|record| record.at("tombstone").text("reason") == Some("erased"));
            if created && !has_live && !has_erased {
                safe_rm(dir, &step.live_path)?;
            } else {
                safe_write(dir, &step.live_path, serialize_jsonl(&next).as_bytes())?;
            }
        }
    }

    let ops = row.list("workspaceOps");
    if !ops.is_empty() {
        for op in ops {
            apply_mutation(&mut state, cx.links, op, row.text("botId"), op.at("inverse"), op.at("expectedUpdatedAt"));
        }
        for bot in skill_bots(ops, row.text("botId")) {
            if state.bot(&bot).is_some() {
                cx.links.hill.skills_changed(&bot);
                bk_memory::ground::Neighbours::release_bot_sessions(&fx, &bot, true);
                bk_memory::ground::Neighbours::stale_for_bot(&fx, &bot);
            }
        }
    }
    let undo_row = json!({
        "promoteId": format!("undo_{promote_id}"),
        "undonePromoteId": promote_id,
        "runId": row.at("runId"),
        "passId": row.at("passId"),
        "scopes": row.at("scopes"),
        "primaryScope": primary,
        "botId": row.at("botId").clone(),
        "at": now,
        "status": "undone",
        "summary": js::trim(&format!("Undid {}: {}", js::string(row.at("passId")), row.text("summary").unwrap_or(""))),
        "targets": row.get("targets").cloned().unwrap_or_else(|| json!([])),
        "workspaceOps": row.get("workspaceOps").cloned().unwrap_or_else(|| json!([])),
    });
    append_ledger_row(dir, primary, &undo_row)?;
    if row.list("scopes").iter().any(|scope| scope.as_str() == Some("owner")) && primary != OWNER_SCOPE {
        append_ledger_row(dir, OWNER_SCOPE, &undo_row)?;
    }
    stale_sessions(&state, &fx, row.list("targets"), true);
    bk_memory::ground::Neighbours::changed(&fx);
    drop(state);
    fx.replay();
    Ok(json!({"ok": true, "status": "undone", "promoteId": promote_id, "undoRow": undo_row}))
}
