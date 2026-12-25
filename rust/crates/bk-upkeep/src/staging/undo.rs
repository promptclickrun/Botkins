//! Undoes a promoted change by its id, never bringing back what the person erased
//! (`undoPromote` of `upkeep-staging.mjs`).

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_memory::{
    guard::{OWNER_SCOPE, continuity_text_hash},
    live::{Effects, Live},
};

use super::{
    Cx,
    jsonl::{parse_jsonl, row_is_erased_text, same, serialize_jsonl, text_matches_erased},
    ledger::read_ledger,
    locks::Locks,
    ops::{MAX_ACTIVE_SKILLS, OpOpts, View, active_skills, apply_mutation, is_retired_skill, skill_bots, validate_op},
    paths::{Scopes, assert_no_symlinks, assert_valid_scope, is_safe_id, read_bytes, resolve_data_path, safe_rm, sha256, undo_dir},
    promote::{lock_keys, scopes_of, stale_sessions},
    ready::Ready,
    scan::{Stores, strip_bullet},
};

struct Planned {
    target: Value,
    live_path: PathBuf,
    live: Option<Vec<u8>>,
    backup: Option<Vec<u8>>,
}

/// What was erased anywhere, which no undo brings back.
struct Gone<'a> {
    hashes: HashSet<String>,
    keys: Vec<String>,
    host_key: &'a str,
}

impl Gone<'_> {
    fn has(&self, row: &Value) -> bool {
        !self.hashes.is_empty() && row_is_erased_text(row, &self.hashes, &self.keys)
    }
}

/// What becomes of the file of a target.
enum After {
    AsItIs,
    Removed,
    Text(Vec<u8>),
}

fn is_erased(row: &Value) -> bool {
    row.at("tombstone").text("reason") == Some("erased")
}

/// The targets of a run with what is there now and what was there before. Refuses when a later change touched one, when its copy is
/// gone, and when the copy holds what was erased since.
fn plan(dir: &Path, row: &Value, undo_root: &Path, gone: &Gone) -> Result<Vec<Planned>> {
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
                if path.ends_with(".md") && !gone.hashes.is_empty() {
                    let live_text = live.as_ref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).unwrap_or_default();
                    let held: HashSet<&str> = live_text.split('\n').map(js::trim).filter(|line| !line.is_empty()).collect();
                    for line in String::from_utf8_lossy(&bytes).split('\n') {
                        let trimmed = js::trim(line);
                        if trimmed.is_empty() || held.contains(trimmed) {
                            continue;
                        }
                        let stripped = js::trim(strip_bullet(trimmed));
                        if text_matches_erased(&Value::from(trimmed), &gone.hashes, &gone.keys)
                            || (!stripped.is_empty() && text_matches_erased(&Value::from(stripped), &gone.hashes, &gone.keys))
                        {
                            return Err(Error::new("Cannot restore erased content."));
                        }
                    }
                } else if path.ends_with("/alignment/state.json")
                    && !gone.hashes.is_empty()
                    && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
                {
                    for item in parsed.list("items") {
                        if !item.is_object() || bk_base::json::truthy(item.at("tombstone")) {
                            continue;
                        }
                        let declared = item.filled("textHash");
                        let computed = item.filled("text").map(|text| continuity_text_hash(text, gone.host_key));
                        if declared.is_some_and(|hash| gone.hashes.contains(hash)) || computed.as_ref().is_some_and(|hash| gone.hashes.contains(hash)) {
                            return Err(Error::new("Cannot restore erased content."));
                        }
                    }
                }
                backup = Some(bytes);
            }
        }
        planned.push(Planned { target: target.clone(), live_path, live, backup });
    }
    Ok(planned)
}

/// What the file of a target is without the run.
fn after(step: &Planned, gone: &Gone, now: i64) -> After {
    let path = step.target.text("path").unwrap_or_default();
    let created = bk_base::json::truthy(step.target.at("created"));
    match step.target.text("op") {
        Some("replace") if path.ends_with(".jsonl") => {
            // What the person erased since stays erased.
            let live = step.live.as_ref().and_then(|bytes| parse_jsonl(&String::from_utf8_lossy(bytes)).ok()).unwrap_or_default();
            let live_erased = live.into_iter().filter(is_erased);
            if created {
                let left: Vec<Value> = live_erased.collect();
                return if left.is_empty() { After::Removed } else { After::Text(serialize_jsonl(&left).into_bytes()) };
            }
            let backup = step.backup.as_deref().unwrap_or_default();
            let Ok(records) = parse_jsonl(&String::from_utf8_lossy(backup)) else { return After::Text(backup.to_vec()) };
            let mut merged: Vec<Value> = records.into_iter().filter(|record| bk_base::json::truthy(record.at("tombstone")) || !gone.has(record)).collect();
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
            After::Text(serialize_jsonl(&merged).into_bytes())
        }
        Some("replace") if created => After::Removed,
        Some("replace") => After::Text(step.backup.clone().unwrap_or_default()),
        Some("jsonl-append" | "jsonl-patch") => {
            let Some(live) = &step.live else { return After::AsItIs };
            let Ok(records) = parse_jsonl(&String::from_utf8_lossy(live)) else { return After::AsItIs };
            let added: Vec<&str> = step.target.list("addedIds").iter().filter_map(Value::as_str).collect();
            let patched: HashMap<&str, &Value> = step.target.list("patchedUndo").iter().filter_map(|patch| patch.text("id").map(|id| (id, patch))).collect();
            let next: Vec<Value> = records.into_iter().map(|record| without_run(record, &added, &patched, gone, now)).collect();
            let has_live = next.iter().any(|record| !bk_base::json::truthy(record.at("tombstone")));
            if created && !has_live && !next.iter().any(is_erased) { After::Removed } else { After::Text(serialize_jsonl(&next).into_bytes()) }
        }
        _ => After::AsItIs,
    }
}

/// An entry without what a run did to it: one that it added is put aside, one that it changed has its fields back.
fn without_run(record: Value, added: &[&str], patched: &HashMap<&str, &Value>, gone: &Gone, now: i64) -> Value {
    if is_erased(&record) {
        return record;
    }
    let id = record.filled("id");
    if id.is_some_and(|id| added.contains(&id)) {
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
        if !bk_base::json::truthy(copy.at("tombstone")) && gone.has(&copy) {
            return record;
        }
        copy.put("updatedAt", now);
        return copy;
    }
    if record.filled("supersededBy").is_some_and(|by| added.contains(&by)) && !gone.has(&record) {
        let mut copy = record.clone();
        copy.drop_field("supersededBy");
        copy.put("updatedAt", now);
        return copy;
    }
    record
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
    let names: Vec<&str> = row.list("scopes").iter().map(|scope| scope.as_str().unwrap_or("")).collect();
    let scopes = Scopes::of(&names, row.text("botId"));
    let owner_too = names.contains(&"owner");

    // What takes long, while the state is free: the stores are read, and what will most likely be written is written beside its place.
    let mut stores = Stores::read(dir, cx.host_key, false);
    let mut ready = Ready::new(dir, &format!("undo_{promote_id}"));
    let gone = Gone { hashes: stores.erased(), keys: stores.keys.clone(), host_key: cx.host_key };
    for step in plan(dir, row, &undo_root, &gone).iter().flatten() {
        if let After::Text(text) = after(step, &gone, now) {
            ready.make(&step.live_path, &text);
        }
    }
    scopes_of(primary, owner_too).for_each(|scope| ready.make_row(scope, &undo_row));

    let fx = Effects::new(&*cx.links.neighbours);
    let mut state = cx.ws.write();

    // Nothing is changed until every target and operation has been checked.
    stores.refresh();
    let gone = Gone { hashes: stores.erased(), keys: stores.keys.clone(), host_key: cx.host_key };
    let planned = plan(dir, row, &undo_root, &gone)?;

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
        match after(step, &gone, now) {
            After::AsItIs => {}
            After::Removed => safe_rm(dir, &step.live_path)?,
            After::Text(text) => ready.write(&step.live_path, &text)?,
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
    for scope in scopes_of(primary, owner_too) {
        ready.append(scope, &undo_row)?;
    }
    stale_sessions(&state, &fx, row.list("targets"), true);
    bk_memory::ground::Neighbours::changed(&fx);
    drop(state);
    ready.settle();
    fx.replay();
    Ok(json!({"ok": true, "status": "undone", "promoteId": promote_id, "undoRow": undo_row}))
}
