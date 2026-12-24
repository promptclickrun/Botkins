//! The workspace's state as portable JSON for the backup, and put back from it on undo. Follows the state parts of
//! `createConversionSnapshot` and `undoConversion` in `node-convert.mjs`; the folders are put back by `bk-convert`.
//!
//! Differences from the JavaScript: the state lives in a database here, so it is written as one JSON file of the same shape the
//! JavaScript's `workspace.json` has, and read back into the rows by hand.

use std::{fs, path::Path};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
use bk_convert::source::Restored;
use bk_memory::{live::Live, recall::rebuild_memory_fts_index};
use bk_node::host::Data;
use bk_plugins::feature::PluginFeature;
use bk_state::{Bot, Doc, Docs, State};

use crate::{
    import::{chat_from_json, run_from_json},
    local::Local,
    remove,
};

/// How the error of a job begins while its undo is not done.
pub(crate) const UNFINISHED: &str = "Undoing the conversion did not finish";

/// Keys the node host or a running app owns; they are not brought back from a backup.
const LEFT_OUT: [&str; 6] = ["hostDispatch", "pendingMessages", "detachedQuestions", "interactionGroups", "outgoingDispatches", "mcpTasks"];

/// The state as one JSON value of the shape `workspace.json` had.
pub fn state_value(state: &State) -> Value {
    let mut map = Map::new();
    for (key, value) in state.keys().iter() {
        map.insert(key.to_owned(), value.clone());
    }
    map.insert("bots".into(), Value::Array(state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect()));
    map.insert("chats".into(), Value::Array(state.chats().iter().map(|chat| chat.whole()).collect()));
    map.insert("runs".into(), Value::Array(state.runs().iter().map(|run| run.whole()).collect()));
    for docs in Docs::ALL {
        map.insert(docs.key().into(), Value::Array(state.docs(docs).to_vec()));
    }
    Value::Object(map)
}

/// The state as one JSON text: the other keys, then bots, chats with messages, runs with steps and the six document lists.
pub fn state_json(state: &State) -> String {
    state_value(state).to_string()
}

/// Puts the state of a backup in place of this one and does what an undo does around it.
pub fn restore_workspace(local: &Local, snapshot_dir: &Path, unreachable: &[String], snapshot_id: &str) -> Result<Restored> {
    let text = fs::read_to_string(snapshot_dir.join("workspace.json")).map_err(|_| Error::new("Conversion snapshot is missing workspace backup."))?;
    let Value::Object(mut saved) = serde_json::from_str::<Value>(&text).map_err(|_| Error::new("Conversion snapshot is missing workspace backup."))? else {
        return Err(Error::new("Conversion snapshot is missing workspace backup."));
    };
    let node_saved = saved.shift_remove("nodeHost").unwrap_or(Value::Null);
    let ws = &local.ws;
    let restored = Data::open(&node_saved);
    let node = local.node()?;
    let now = now_ms();
    // The bots come back, so a removal that waits to be finished is given up.
    remove::drop_pending(local);
    let (bot_count, chat_count, paused) = {
        let mut state = ws.write();
        let counts = put_state(&mut state, saved, unreachable);
        node.with(|data| {
            data.enabled = restored.enabled;
            data.name = restored.name;
            data.paused = restored.paused;
            data.shared = restored.shared;
            data.grants = restored.grants;
            data.last_completed = restored.last_completed;
            for job in &mut data.jobs {
                if job.text("snapshotId") == Some(snapshot_id) {
                    job.put("status", "undone");
                    job.put("updatedAt", now);
                    if job.text("error").is_some_and(|error| error.starts_with(UNFINISHED)) {
                        job.put("error", Value::Null);
                    }
                }
            }
        });
        // The workspace and what the node keeps are saved in one change.
        node.save_into(&mut state);
        counts
    };
    ws.mark("nodeHost");
    if let Some(plugins) = ws.get::<PluginFeature>() {
        plugins.plugins().reload();
    }
    {
        let state = ws.read();
        rebuild_memory_fts_index(&Live::new(ws, &state));
    }
    Ok(Restored { bots: bot_count, chats: chat_count, node_host: node.view_now(), paused_to_prevent_dupes: paused })
}

fn take_list(saved: &mut Map, key: &str) -> Vec<Value> {
    match saved.shift_remove(key) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// Puts a saved state in the place of the one held: bots, chats, runs, the document lists and the other keys. The routines of
/// the chats of `unreachable` bots are paused; those are given back with their names. The node host's own key stays as it is.
pub fn put_state(state: &mut State, mut saved: Map, unreachable: &[String]) -> (usize, usize, Vec<Value>) {
    for key in LEFT_OUT {
        saved.shift_remove(key);
    }
    saved.shift_remove("nodeHost");
    let bots: Vec<Bot> = take_list(&mut saved, "bots").into_iter().map(|item| Bot::from_map(item.as_object().cloned().unwrap_or_default())).collect();
    let mut chats: Vec<_> = take_list(&mut saved, "chats").into_iter().map(chat_from_json).collect();
    let runs: Vec<_> = take_list(&mut saved, "runs").into_iter().map(run_from_json).collect();
    let docs: Vec<(Docs, Vec<Value>)> = Docs::ALL.into_iter().map(|docs| (docs, take_list(&mut saved, docs.key()))).collect();
    let (bot_count, chat_count) = (bots.len(), chats.len());
    let mut paused: Vec<Value> = Vec::new();
    for chat in &mut chats {
        if unreachable.contains(&chat.bot_id) {
            for schedule in chat.schedules.iter_mut().flatten() {
                if !schedule.no("enabled") {
                    schedule.put("enabled", false);
                    let name = schedule
                        .text("name")
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .or_else(|| chat.title.clone().filter(|title| !title.is_empty()));
                    paused.push(json!({ "botId": chat.bot_id, "routineName": name.map_or(Value::Null, Value::from) }));
                }
            }
        }
    }
    *state.bots_mut() = bots;
    let old: Vec<String> = state.chats().iter().map(|chat| chat.id.clone()).collect();
    for id in old {
        state.remove_chat(&id);
    }
    for chat in chats {
        state.push_chat(chat);
    }
    state.retain_runs(|_| false);
    // `add_run` puts a run first, so the last of the backup goes in first.
    for run in runs.into_iter().rev() {
        state.add_run(run);
    }
    for (docs, items) in docs {
        *state.docs_mut(docs) = items;
    }
    let old_keys: Vec<String> =
        state.keys().iter().map(|(key, _)| key).filter(|key| *key != "nodeHost" && !saved.contains_key(*key)).map(str::to_owned).collect();
    for key in old_keys {
        state.remove_key(&key);
    }
    for (key, value) in saved {
        *state.key_mut(&key) = value;
    }
    (bot_count, chat_count, paused)
}
