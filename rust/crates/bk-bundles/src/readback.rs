//! What the destination reports of a bot that arrived: the manifest of what is really stored, made from the bot, its chats, its
//! files on disk, with the ids of colliding panels put back to the ones the source had. Follows `readBackImportedBot` in
//! `node-convert.mjs`.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_cards::frames::Frames;
use bk_convert::{manifest::compute_bundle_manifest, text::CONVERT_SCHEMA_VERSION};
use bk_state::Doc;

use crate::{
    export::{continuity, traces_raw},
    frames::{self},
    goals,
    skills::{declared_skill_name, files_json, read_skill_files},
    view::View,
};

/// Whether this record's bundle was of the second kind.
fn is_v2(record: &Value) -> bool {
    let manifest = record.at("manifest");
    let given = [record.at("bundleVersion"), record.at("schemaVersion")].into_iter().find(|value| !value.is_null());
    let version = match given {
        Some(value) => js::to_number(value),
        None if !manifest.at("goalCount").is_null() || manifest.at("schemaVersion").as_f64().unwrap_or(1.0) >= 2.0 => 2.0,
        None => 1.0,
    };
    version >= 2.0
}

/// The manifest of the imported bot, as the destination finds it stored.
pub fn read_back(view: &View<'_>, frames_dir: &Frames, record: &Value) -> Result<Value> {
    let bot_id = js::string(record.at("targetBotId"));
    let bot = view.state.bot(&bot_id).ok_or_else(|| Error::new("Imported bot is missing from target workspace."))?;
    let v2 = is_v2(record);
    let chats = view.owned_chats(&bot_id);
    let chat_ids: Vec<&str> = chats.iter().map(|chat| chat.id.as_str()).collect();
    let panels = view.bot_panels(&bot_id);
    let runs: Vec<Value> = view.state.runs().iter().filter(|run| chat_ids.contains(&run.chat_id.as_str())).map(|run| run.whole()).collect();
    let memory = view.memory(&bot_id);
    let feed_taste = bk_upkeep::feed::read_feed_taste(view.dir(), &bot_id);
    let profile = view.profile_map(&bot_id);
    let continuity = if v2 { Some(continuity(view, &bot_id)?) } else { None };
    let goal_list = if v2 { Some(goals::read_for_bundle(view.dir(), view.state, &bot_id)?) } else { None };

    let mut collected = Map::new();
    for entry in view.frame_entries(&bot_id, &panels, &chats) {
        // A panel that cannot be read is simply not in the manifest, so the receipt shows the difference.
        if let Ok(Some(held)) = frames::collect(view.dir(), frames_dir, &entry, v2, None) {
            collected.insert(js::string(entry.at("id")), held);
        }
    }

    let reverse = record.at("frameIdRemaps").as_object().filter(|_| record.at("frameIdRemaps").is_object());
    let manifest_panels: Vec<Value> = match reverse {
        Some(reverse) => panels
            .iter()
            .map(|panel| {
                let mut copy = panel.clone();
                let blocks: Vec<Value> = panel
                    .list("blocks")
                    .iter()
                    .map(|block| {
                        match block
                            .text("type")
                            .filter(|kind| *kind == "html")
                            .and(block.text("frame"))
                            .and_then(|frame| reverse.get(frame))
                            .filter(|old| json::truthy(old))
                        {
                            Some(old) => {
                                let mut mapped = block.clone();
                                mapped.put("frame", old.clone());
                                mapped
                            }
                            None => block.clone(),
                        }
                    })
                    .collect();
                copy.put("blocks", Value::Array(blocks));
                copy
            })
            .collect(),
        None => panels.clone(),
    };

    let mut switches = view.switches();
    let mut skills: Vec<Value> = Vec::new();
    for name in record.list("skillNames") {
        let Some(name) = name.as_str() else { continue };
        let dir = view.dir().join("skills").join(name);
        if !dir.exists() {
            continue;
        }
        let skill_file = dir.join("SKILL.md");
        if std::fs::symlink_metadata(&skill_file).is_ok_and(|meta| meta.is_file()) {
            let declared = declared_skill_name(&std::fs::read_to_string(&skill_file).unwrap_or_default(), name);
            if !declared.is_empty() && switches.is_off(&bot_id, &declared) {
                return Err(Error::new("The imported bot's skill access changed. Review the transfer again."));
            }
        }
        skills.push(json!({ "name": name, "files": files_json(&read_skill_files(&dir)?) }));
    }

    let plugin_enablement = bot.extra.get("migratedPluginEnablement").filter(|held| held.is_array()).cloned().unwrap_or_else(|| json!([]));
    let project_refs = bot.extra.get("migratedProjectRefs").filter(|held| held.is_array()).cloned().unwrap_or_else(|| json!([]));
    let traces = traces_raw(view, &bot_id);

    // The switches this computer added of its own are not the source's, so they are taken out before the comparison.
    let mut source_bot = Value::Object(bot.to_map());
    for field in ["skillsOff", "mcpOff"] {
        let added = record.at("localOff").at(field).as_array().filter(|added| !added.is_empty());
        let Some(added) = added else { continue };
        let held = bot.extra.get(field).and_then(Value::as_array).cloned().unwrap_or_default();
        if !added.iter().all(|key| held.contains(key)) {
            return Err(Error::new("The imported bot's local access changed. Review the transfer again."));
        }
        source_bot.put(field, Value::Array(held.into_iter().filter(|key| !added.contains(key)).collect()));
    }

    let mut bundle = Map::new();
    bundle.insert("version".into(), json!(if v2 { CONVERT_SCHEMA_VERSION } else { 1 }));
    bundle.insert("bot".into(), source_bot);
    bundle.insert("profileFiles".into(), Value::Object(profile));
    bundle.insert("memory".into(), Value::String(memory));
    if !feed_taste.is_empty() {
        bundle.insert("feedTaste".into(), Value::String(feed_taste));
    }
    if !traces.is_empty() {
        bundle.insert("traces".into(), Value::String(traces));
    }
    if let (Some(continuity), Some(goal_list)) = (continuity, goal_list) {
        bundle.insert("continuity".into(), continuity);
        bundle.insert("goals".into(), Value::Array(goal_list));
    }
    bundle.insert("chats".into(), Value::Array(chats.iter().map(|chat| chat.whole()).collect()));
    bundle.insert("runs".into(), Value::Array(runs));
    bundle.insert("panels".into(), Value::Array(manifest_panels));
    bundle.insert("frames".into(), Value::Object(collected));
    bundle.insert("skills".into(), Value::Array(skills));
    bundle.insert("pluginEnablement".into(), plugin_enablement);
    bundle.insert("projectRefs".into(), project_refs);
    Ok(compute_bundle_manifest(&Value::Object(bundle)))
}
