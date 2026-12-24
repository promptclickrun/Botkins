//! The bundle of one bot: everything a move carries, made from the workspace, and the fingerprint-ready manifest of it. Follows
//! `exportBotBundle`, `collectBotContinuity` and `botHasContinuityData` in `node-convert.mjs`.
//!
//! The vault is never read for values: only its labels are counted, and the bundle says that its secrets stayed behind.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_cards::frames::Frames;
use bk_convert::{
    manifest::{compute_bundle_manifest, continuity_has_data},
    source::Exported,
    text::CONVERT_SCHEMA_VERSION,
};
use bk_state::{Chat, Doc};

use crate::{
    continuity::{collect_files, collect_named_slice},
    frames::{self, Copies},
    goals,
    view::View,
};

fn failed(text: String) -> Error {
    Error::new(text)
}

/// The retained traces of a bot as text for a bundle (older ones are dropped first).
pub fn traces(view: &View<'_>, bot: &str, now: i64) -> String {
    let known = |id: &str| view.state.bot(id).is_some();
    let store = bk_proactive::traces::Store { dir: view.dir(), known: &known };
    bk_proactive::traces::read_retained_traces_raw(&store, bot, now).unwrap_or_default()
}

/// The traces as they are stored, for the read-back.
pub fn traces_raw(view: &View<'_>, bot: &str) -> String {
    let known = |id: &str| view.state.bot(id).is_some();
    let store = bk_proactive::traces::Store { dir: view.dir(), known: &known };
    store.read_raw(bot).unwrap_or_default()
}

/// What a bot knows beyond its chats: its memory files, its entries in the owner's bank, and its people and groups.
pub fn continuity(view: &View<'_>, bot: &str) -> Result<Value> {
    let live = bk_memory::live::Live::new(view.ws, view.state);
    let bank = bk_memory::recall::export_owner_bank_slice(&live, bot).map_err(failed)?;
    Ok(json!({
        "files": Value::Object(collect_files(view.dir(), bot)),
        "owner": {
            "bank": bank,
            "people": collect_named_slice(view.dir(), bot, "people"),
            "groups": collect_named_slice(view.dir(), bot, "groups"),
        },
    }))
}

/// Whether the bot has anything that only a destination that understands bundles of the second kind can take.
pub fn has_continuity_data(view: &View<'_>, bot: &str) -> bool {
    let goals = goals::read_for_bundle(view.dir(), view.state, bot).unwrap_or_default();
    if continuity(view, bot).is_ok_and(|held| continuity_has_data(&held, &Value::Array(goals))) {
        return true;
    }
    let panels = view.bot_panels(bot);
    let owner_of = |entry: &Value| entry.text("owner").unwrap_or_default().to_owned();
    Frames::all(view.state)
        .iter()
        .filter(|entry| entry.text("botId") == Some(bot) || panels.iter().any(|panel| owner_of(entry) == format!("panel:{}", js::string(panel.at("id")))))
        .any(|entry| {
            let id = js::string(entry.at("id"));
            entry.yes("sqlite")
                || view.dir().join("frames").join(format!("{id}.db")).exists()
                || view.dir().join("frames").join(format!("{id}.versions")).exists()
        })
}

/// The chat as a bundle carries it: no sessions of its own, restarted on arrival, and with every routine off and what it was
/// before remembered.
fn exported_chat(chat: &Chat, prior: &std::collections::HashMap<String, bool>) -> Value {
    let mut copy = chat.whole();
    for field in ["helpers", "sessionId", "sessions"] {
        copy.drop_field(field);
    }
    copy.put("restartSession", true);
    if let Some(schedules) = copy.at("schedules").as_array().cloned() {
        let routines: Vec<Value> = schedules
            .into_iter()
            .map(|mut schedule| {
                let original = prior.get(&format!("{}:{}", chat.id, js::string(schedule.at("id")))).copied().unwrap_or(!schedule.no("enabled"));
                schedule.put("originalEnabled", original);
                schedule.put("enabled", false);
                schedule
            })
            .collect();
        copy.put("schedules", Value::Array(routines));
    }
    copy
}

/// What the vault left behind: how many entries, never a value.
pub fn vault_note(view: &View<'_>) -> Value {
    json!({ "leftBehindCount": view.hooks.vault().entries.len(), "message": "Vault secrets stay encrypted on the source computer and were not transmitted." })
}

/// The bundle of a bot, with its manifest.
pub struct Request<'a> {
    pub bot: &'a str,
    pub host: &'a Value,
    pub prior_routines: &'a Value,
    pub schema_version: i64,
    /// This computer's node name, for the project references when the host meta has none.
    pub node_name: &'a str,
    pub now: i64,
}

pub fn export_bot(view: &View<'_>, frames: &Frames, request: &Request<'_>, copies: Option<Copies<'_>>) -> Result<Exported> {
    let bot = view.state.bot(request.bot).ok_or_else(|| Error::new(format!("Bot not found: {}", request.bot)))?;
    let version = if request.schema_version >= 2 { CONVERT_SCHEMA_VERSION } else { 1 };
    let continuity = continuity(view, request.bot)?;
    let goal_list = goals::read_for_bundle(view.dir(), view.state, request.bot)?;
    if version < 2 && (continuity_has_data(&continuity, &Value::Array(goal_list.clone())) || has_continuity_data(view, request.bot)) {
        return Err(Error::new("Update the destination host to move this bot."));
    }

    let mut prior: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    for entry in request.prior_routines.as_array().into_iter().flatten() {
        if json::truthy(entry.at("chatId")) && json::truthy(entry.at("scheduleId")) {
            prior.insert(format!("{}:{}", js::string(entry.at("chatId")), js::string(entry.at("scheduleId"))), !entry.no("enabled"));
        }
    }

    let chats = view.owned_chats(request.bot);
    let chat_ids: Vec<&str> = chats.iter().map(|chat| chat.id.as_str()).collect();
    let panels = view.bot_panels(request.bot);
    let runs: Vec<Value> = view.state.runs().iter().filter(|run| chat_ids.contains(&run.chat_id.as_str())).map(|run| run.whole()).collect();
    let memory = view.memory(request.bot);
    let feed_taste = bk_upkeep::feed::read_feed_taste(view.dir(), request.bot);
    let profile = view.profile_map(request.bot);

    let mut collected = Map::new();
    let mut copies = copies;
    for entry in view.frame_entries(request.bot, &panels, &chats) {
        let held =
            frames::collect(view.dir(), frames, &entry, version >= 2, copies.as_mut().map(|copies| Copies { dir: copies.dir, sources: &mut *copies.sources }))?;
        if let Some(held) = held {
            collected.insert(js::string(entry.at("id")), held);
        }
    }

    let exported_chats: Vec<Value> = chats.iter().map(|chat| exported_chat(chat, &prior)).collect();

    let mut switches = view.switches();
    let skills: Vec<Value> = crate::skills::list_custom_skill_dirs(view.dir())
        .into_iter()
        .filter(|(name, _)| !switches.is_off(request.bot, name))
        .map(|(_, dir)| {
            let files = crate::skills::read_skill_files(&dir)?;
            Ok((dir, files))
        })
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .map(|(dir, files)| json!({ "name": dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(), "files": crate::skills::files_json(&files) }))
        .filter(|skill| !skill.list("files").is_empty())
        .collect();

    let enablement: Vec<Value> = view
        .bot_plugins(request.bot)
        .into_iter()
        .map(|row| {
            let name = row.filled("name").map(Value::from).unwrap_or_else(|| row.at("id").clone());
            json!({
                "id": row.at("id").clone(),
                "name": name,
                "marketplace": if row.at("marketplace").is_null() { Value::Null } else { row.at("marketplace").clone() },
                "source": if row.at("source").is_null() { Value::Null } else { row.at("source").clone() },
                "scope": if row.text("bots") == Some("all") { "all" } else { "selected" },
            })
        })
        .collect();

    let shared = shared_projects(view);
    let host_id = request.host.text("serverId").unwrap_or_default().to_owned();
    let host_name = request.host.text("name").map(str::to_owned).unwrap_or_else(|| request.node_name.to_owned());
    let project_refs: Vec<Value> = view
        .project_refs(request.bot, &chats, &panels, &shared)
        .into_iter()
        .map(|mut reference| {
            reference.put("sourceHostId", host_id.as_str());
            reference.put("sourceHostName", host_name.as_str());
            reference
        })
        .collect();

    let traces = traces(view, request.bot, request.now);
    let mut payload = Map::new();
    payload.insert("version".into(), json!(version));
    payload.insert("bot".into(), Value::Object(bot.to_map()));
    payload.insert("profileFiles".into(), Value::Object(profile));
    payload.insert("memory".into(), Value::String(memory));
    if !feed_taste.is_empty() {
        payload.insert("feedTaste".into(), Value::String(feed_taste));
    }
    if !traces.is_empty() {
        payload.insert("traces".into(), Value::String(traces));
    }
    if version >= 2 {
        payload.insert("continuity".into(), continuity);
        payload.insert("goals".into(), Value::Array(goal_list));
    }
    payload.insert("chats".into(), Value::Array(exported_chats));
    payload.insert("runs".into(), Value::Array(runs));
    payload.insert("panels".into(), Value::Array(panels));
    payload.insert("frames".into(), Value::Object(collected));
    payload.insert("skills".into(), Value::Array(skills));
    payload.insert("pluginEnablement".into(), Value::Array(enablement));
    payload.insert("projectRefs".into(), Value::Array(project_refs));
    payload.insert("vaultNote".into(), vault_note(view));
    let payload = Value::Object(payload);
    let manifest = compute_bundle_manifest(&payload);
    let sources = copies.map(|copies| std::mem::take(copies.sources)).unwrap_or_default();
    Ok(Exported { payload, manifest, frame_blob_sources: sources })
}

/// The project folders this computer shares as a node host, kept by the node host.
fn shared_projects(view: &View<'_>) -> Vec<String> {
    view.state.key("nodeHost").list("sharedProjects").iter().filter_map(|id| id.as_str().map(str::to_owned)).collect()
}
