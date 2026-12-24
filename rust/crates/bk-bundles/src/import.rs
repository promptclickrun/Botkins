//! A bundle made into a bot on this computer, with its routines off. Follows `importBotBundleOnTarget` in `node-convert.mjs`.
//!
//! The import holds the state from the first change to the last, so nothing else sees half a bot. Every id it adds and every
//! file or folder it makes is noted as it goes; when anything fails, all of it is taken away again, and what was in the
//! owner's memory folders before is put back. The JavaScript only takes back the folders it made and the state.
//!
//! The bot and the record of its transfer are saved in one change, so the database has both or neither. What goes to folders
//! first is named in a note ([`crate::notes`]), so a start takes it away again when the database did not get the bot.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_convert::{
    crash::step,
    receive::ImportRequest,
    text::{CONVERT_SCHEMA_VERSION, STAGING_DIR, is_safe_rel_path, is_safe_within_root, sha256_hex},
};
use bk_core::Workspace;
use bk_memory::{
    access::Transfer,
    files::owner_scope_dir,
    ground::Alone,
    live::{Effects, Live},
    memory::Memory,
    recall::{Stamp, import_owner_bank_slice, rebuild_memory_fts_index, stamp_migrated_marker},
};
use bk_plugins::feature::PluginFeature;
use bk_state::{Bot, Chat, Doc, Docs, Message, Rows, State};
use regex::Regex;

use crate::{
    continuity::{self, IdMaps},
    frames::{self},
    goals,
    local::Local,
    notes::{self, ImportNote},
    profile,
    readback::read_back,
    remove,
    skills::{Written, write_imported_skill},
    view::View,
};

fn bank_kind() -> &'static Regex {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[a-z]{1,20}$").expect("a fixed pattern"));
    &RE
}

fn refused(text: impl Into<String>) -> Error {
    Error::new(text.into())
}

/// Everything an import added, so that a failure can take it away.
#[derive(Default)]
struct Trail {
    paths: Vec<PathBuf>,
    bot: Option<String>,
    chats: Vec<String>,
    runs: Vec<String>,
    panels: Vec<String>,
    frames: Vec<String>,
    board: Vec<String>,
    switches: Option<Value>,
    /// The copy of the owner's memory folder from before, or none when there was no folder. Only for a bundle that may
    /// write there.
    owner: Option<Option<PathBuf>>,
    /// What is also noted on disk, for a stop in the middle.
    note: Option<ImportNote>,
    transfer: String,
}

impl Trail {
    fn created(&mut self, path: &Path) {
        if !path.exists() && !self.paths.iter().any(|held| held == path) {
            if let Some(note) = &mut self.note {
                note.made(path);
            }
            self.paths.push(path.to_path_buf());
        }
    }

    /// Fails when the note on disk is not whole.
    fn noted(&mut self) -> Result<()> {
        self.note.as_mut().map_or(Ok(()), ImportNote::check)
    }

    /// Takes everything back. Never fails: what cannot be removed is left, and the caller still reports the first error.
    fn undo(&mut self, local: &Local, state: &mut State) {
        local.frames().close_all();
        if let Some(bot) = self.bot.take() {
            state.bots_mut().retain(|held| held.id != bot);
        }
        for chat in self.chats.drain(..) {
            state.remove_chat(&chat);
        }
        let runs: Vec<String> = std::mem::take(&mut self.runs);
        state.retain_runs(|run| !runs.contains(&run.id));
        let panels: Vec<String> = std::mem::take(&mut self.panels);
        state.docs_mut(Docs::Panels).retain(|panel| panel.text("id").is_none_or(|id| !panels.iter().any(|made| made == id)));
        let frames: Vec<String> = std::mem::take(&mut self.frames);
        frames::remove_made(state, &frames);
        let board: Vec<String> = std::mem::take(&mut self.board);
        if let Some(items) = state.key_mut("board").as_array_mut() {
            items.retain(|item| item.text("id").is_none_or(|id| !board.iter().any(|made| made == id)));
        }
        if let Some(saved) = self.switches.take() {
            if saved.is_null() {
                state.remove_key("newBotOff");
            } else {
                *state.key_mut("newBotOff") = saved;
            }
        }
        for path in self.paths.drain(..).rev() {
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
        if let Some(backup) = self.owner.take() {
            let restored = notes::restore_owner(local.ws.dir(), backup.as_deref());
            if backup.is_some() {
                rebuild_memory_fts_index(&Live::new(&local.ws, state));
            }
            // The note stays when the folder could not be put back, so the next start does it.
            if let Err(error) = restored {
                tracing::error!("The owner's memory is not yet as it was before the move: {}", error.message());
                return;
            }
        }
        notes::drop_note(local.ws.dir(), &self.transfer);
    }
}

/// The ids in a bundle, checked before anything is written: where each file of the continuity part would go.
fn check_continuity(ws_dir: &Path, bundle: &Value) -> Result<()> {
    let continuity = bundle.at("continuity");
    for rel in continuity.at("files").as_object().into_iter().flat_map(|files| files.keys()) {
        if !is_safe_rel_path(rel) {
            return Err(refused(format!("Refusing out-of-scope continuity file: {rel}")));
        }
    }
    let bank = continuity.at("owner").list("bank");
    if !bank.is_empty() {
        let dir = owner_scope_dir(ws_dir).join("bank");
        if !is_safe_within_root(ws_dir, &dir, true) {
            return Err(refused("Refusing out-of-scope bank directory on destination."));
        }
        for entry in bank {
            if let Some(kind) = entry.text("kind").filter(|kind| bank_kind().is_match(kind))
                && !is_safe_within_root(ws_dir, &dir.join(format!("{kind}.jsonl")), true)
            {
                return Err(refused(format!("Refusing symlinked destination bank file for kind {kind}.")));
            }
        }
    }
    for store in ["people", "groups"] {
        let slice = continuity.at("owner").at(store);
        if slice.is_object() {
            continuity::check_named_slice(ws_dir, store, slice)?;
        }
    }
    Ok(())
}

pub(crate) fn chat_from_json(value: Value) -> Chat {
    let Value::Object(mut map) = value else { return Chat::default() };
    let messages = map.shift_remove("messages");
    let mut chat = Chat::from_map(map);
    if let Some(Value::Array(items)) = messages {
        chat.messages = Rows::from(
            items.into_iter().map(|item| if let Value::Object(map) = item { Message::from_map(map) } else { Message::default() }).collect::<Vec<_>>(),
        );
    }
    chat
}

pub(crate) fn run_from_json(value: Value) -> bk_state::Run {
    let Value::Object(mut map) = value else { return bk_state::Run::default() };
    let steps = map.shift_remove("steps");
    let mut run = bk_state::Run::from_map(map);
    if let Some(Value::Array(items)) = steps {
        run.steps = Rows::from(
            items
                .into_iter()
                .map(|item| if let Value::Object(map) = item { bk_state::Step::from_map(map) } else { bk_state::Step::default() })
                .collect::<Vec<_>>(),
        );
    }
    run
}

fn rebind_runs(messages: &mut Value, map: &HashMap<String, String>) {
    let Some(messages) = messages.as_array_mut() else { return };
    for message in messages {
        if !message.is_object() {
            continue;
        }
        for field in ["runId", "proactiveRunId"] {
            if let Some(new) = message.text(field).and_then(|old| map.get(old)).cloned() {
                message.put(field, new);
            }
        }
        if message.at("alert").is_object()
            && let Some(new) = message.at("alert").text("runId").and_then(|old| map.get(old)).cloned()
        {
            let mut alert = message.at("alert").clone();
            alert.put("runId", new);
            message.put("alert", alert);
        }
    }
}

/// Who sent the bundle.
pub struct Sender<'a> {
    pub server_id: &'a str,
    pub name: &'a str,
}

/// Makes the bot of a bundle here; or says that it already is here, with its read-back.
pub fn import_bundle(local: &Local, sender: &Sender<'_>, request: &ImportRequest<'_>) -> Result<Value> {
    let ws = &local.ws;
    let node = local.node()?;
    let transfer_id = request.transfer_id;
    let bundle = request.bundle;
    let now = now_ms();

    let existing = node.with(|data| data.imports.get(transfer_id).cloned());
    if let Some(record) = existing.filter(|record| ws.read().bot(&js::string(record.at("targetBotId"))).is_some()) {
        let verification = {
            let state = ws.read();
            read_back(&View::new(ws, &state, local.hooks.as_ref()), &local.frames(), &record)?
        };
        return Ok(
            json!({ "status": record.at("status").clone(), "targetBotId": record.at("targetBotId").clone(), "verification": verification, "alreadyImported": true }),
        );
    }

    let v2 = js::to_number(&if bundle.at("version").is_null() { json!(1) } else { bundle.at("version").clone() }) >= 2.0
        || !bundle.at("continuity").is_null()
        || !bundle.at("goals").is_null();
    let incoming_goals: Vec<Value> = if v2 { bundle.list("goals").to_vec() } else { Vec::new() };
    if v2 && bundle.at("continuity").is_object() {
        check_continuity(ws.dir(), bundle)?;
    }
    let verified = goals::check_attachments(&incoming_goals, request.blobs)?;
    let plans = {
        let state = ws.read();
        frames::plan(ws.dir(), &state, bundle.at("frames"), request.blobs)?
    };
    if !bundle.at("bot").is_object() {
        return Err(refused("The bundle has no bot."));
    }

    // The bot is made before the state is held, because the skills code takes the state itself.
    let mut incoming = bundle.at("bot").clone();
    let source_bot = js::string(incoming.at("id"));
    let id_taken = ws.read().bot(&source_bot).is_some();
    // A bot of this id whose removal waits to be finished takes its folders along, so the new one gets another id.
    let id_taken = id_taken || remove::pending(ws.dir(), &source_bot);
    let target = if id_taken { bk_base::uuid() } else { source_bot.clone() };
    incoming.put("id", target.as_str());
    incoming.put("face", "idle");
    incoming
        .put("migratedFrom", json!({ "hostId": sender.server_id, "hostName": sender.name, "sourceBotId": source_bot, "transferId": transfer_id, "at": now }));
    incoming.put("migratedPluginEnablement", if bundle.at("pluginEnablement").is_array() { bundle.at("pluginEnablement").clone() } else { json!([]) });
    incoming.put("migratedProjectRefs", if bundle.at("projectRefs").is_array() { bundle.at("projectRefs").clone() } else { json!([]) });
    let mut made = Bot::from_map(incoming.as_object().cloned().unwrap_or_default());
    let known_skills = match ws.get::<bk_skills::SkillKeeper>() {
        Some(keeper) => keeper.initialize_bots(std::slice::from_mut(&mut made))?,
        None => Vec::new(),
    };

    let mut trail = Trail { note: Some(ImportNote::begin(ws.dir(), transfer_id, now)?), transfer: transfer_id.to_owned(), ..Trail::default() };
    let mut voice: Vec<String> = Vec::new();
    let outcome = {
        let mut state = ws.write();
        let held = Held {
            sender,
            request,
            v2,
            incoming_goals: &incoming_goals,
            verified: &verified,
            made,
            source_bot: &source_bot,
            target: &target,
            id_taken,
            known_skills: &known_skills,
            now,
        };
        let outcome = import_held(local, &mut state, &mut trail, &mut voice, &held, plans).and_then(|record| {
            trail.noted()?;
            let verification = read_back(&View::new(ws, &state, local.hooks.as_ref()), &local.frames(), &record)?;
            Ok((record, verification))
        });
        match &outcome {
            Ok((record, _)) => {
                // The bot and the record of it are saved in one change.
                node.with(|data| data.imports.insert(transfer_id.to_owned(), record.clone()));
                node.save_into(&mut state);
            }
            Err(_) => {
                node.with(|data| data.imports.shift_remove(transfer_id));
                trail.undo(local, &mut state);
            }
        }
        outcome
    };
    let (_, verification) = outcome?;
    ws.mark("nodeHost");
    step("import:memory");
    for bot in voice {
        local.hooks.schedule_voice_context(&bot);
    }
    Ok(json!({ "status": "imported", "targetBotId": target, "verification": verification, "alreadyImported": false }))
}

struct Held<'a> {
    sender: &'a Sender<'a>,
    request: &'a ImportRequest<'a>,
    v2: bool,
    incoming_goals: &'a [Value],
    verified: &'a goals::Verified,
    made: Bot,
    source_bot: &'a str,
    target: &'a str,
    id_taken: bool,
    known_skills: &'a [Value],
    now: i64,
}

fn import_held(local: &Local, state: &mut State, trail: &mut Trail, voice: &mut Vec<String>, held: &Held<'_>, plans: Vec<frames::Plan>) -> Result<Value> {
    let ws: &Workspace = &local.ws;
    let dir = ws.dir().to_path_buf();
    let bundle = held.request.bundle;
    let target = held.target;
    if state.bot(target).is_some() {
        return Err(refused("The bot id was taken while the bundle was being checked. Try the move again."));
    }

    // What an import may leave in these folders is told first, so a failure removes them whole.
    trail.created(&dir.join("memory").join(target));
    trail.created(&dir.join("files").join(target));
    trail.switches = Some(state.keys().get("newBotOff").cloned().unwrap_or(Value::Null));
    if held.v2 {
        let owner = owner_scope_dir(&dir);
        let backup = if owner.exists() {
            let backup = dir.join(STAGING_DIR).join(format!("{}-owner", &sha256_hex(held.request.transfer_id)[..24]));
            let _ = fs::remove_dir_all(&backup);
            notes::copy_tree(&owner, &backup)?;
            Some(backup)
        } else {
            None
        };
        if let Some(note) = &mut trail.note {
            note.owner(backup.as_deref());
        }
        trail.owner = Some(backup);
        trail.noted()?;
    }

    // The bot, and the skills it came with.
    let incoming_bot = held.made.clone();
    state.bots_mut().push(incoming_bot);
    trail.bot = Some(target.to_owned());
    let mut skill_names: Vec<String> = Vec::new();
    let mut switches = crate::skills::Switches::of(state);
    if !bundle.list("skills").is_empty() {
        let mut paths: crate::skills::SkillPaths =
            held.known_skills.iter().filter_map(|skill| Some((skill.text("name")?.to_owned(), PathBuf::from(skill.text("path")?)))).collect();
        for skill in bundle.list("skills") {
            let mut note = |path: &Path| trail.created(path);
            if matches!(write_imported_skill(&dir, skill, target, &mut paths, &mut switches, &mut note)?, Written::Granted) {
                skill_names.push(js::string(skill.at("name")));
            }
        }
    }
    switches.commit(state);
    // Only the exclusions that remain after the bot's transferred grants are the local ones.
    let mut local_off = Map::new();
    for field in ["skillsOff", "mcpOff"] {
        let now_off = state.bot(target).and_then(|bot| bot.extra.get(field)).and_then(Value::as_array).cloned().unwrap_or_default();
        let sent = bundle.at("bot").list(field);
        let additions: Vec<Value> = now_off.into_iter().filter(|key| !sent.contains(key)).collect();
        if !additions.is_empty() {
            local_off.insert(field.to_owned(), Value::Array(additions));
        }
    }

    // Chats, with new ids where they are taken.
    let mut chat_map: HashMap<String, String> = HashMap::new();
    let mut chats: Vec<Value> = Vec::new();
    for raw in bundle.list("chats") {
        let mut chat = raw.clone();
        let old = js::string(chat.at("id"));
        let collision = state.chats().iter().any(|held| held.id == old);
        let new = if collision || (json::truthy(chat.at("main")) && held.id_taken) { bk_base::uuid() } else { old.clone() };
        chat_map.insert(old, new.clone());
        chat.put("id", new);
        chat.put("botId", target);
        chat.put("restartSession", true);
        if let Some(schedules) = chat.at("schedules").as_array().cloned() {
            let routines: Vec<Value> = schedules
                .into_iter()
                .map(|mut schedule| {
                    let original =
                        if schedule.at("originalEnabled").is_null() { json!(!schedule.no("enabled")) } else { schedule.at("originalEnabled").clone() };
                    schedule.put("originalEnabled", original);
                    schedule.put("enabled", false);
                    schedule
                })
                .collect();
            chat.put("schedules", Value::Array(routines));
        }
        chats.push(chat);
    }

    // Runs of those chats.
    let mut run_map: HashMap<String, String> = HashMap::new();
    let mut runs: Vec<Value> = Vec::new();
    for raw in bundle.list("runs") {
        let Some(mapped) = chat_map.get(&js::string(raw.at("chatId"))).cloned() else { continue };
        let mut run = raw.clone();
        let old = js::string(run.at("id"));
        let new = if state.runs().iter().any(|held| held.id == old) { bk_base::uuid() } else { old.clone() };
        if json::truthy(run.at("id")) {
            run_map.insert(old, new.clone());
        }
        run.put("id", new);
        run.put("chatId", mapped);
        if run.text("botId") == Some(held.source_bot) {
            run.put("botId", target);
        }
        if let Some(new_chat) = run.at("delivery").text("chatId").and_then(|old| chat_map.get(old)).cloned() {
            let mut delivery = run.at("delivery").clone();
            delivery.put("chatId", new_chat);
            run.put("delivery", delivery);
        }
        runs.push(run);
    }
    if !run_map.is_empty() {
        for chat in &mut chats {
            if let Some(messages) = chat.as_object_mut().and_then(|fields| fields.get_mut("messages")) {
                rebind_runs(messages, &run_map);
            }
            if let Some(forks) = chat.as_object_mut().and_then(|fields| fields.get_mut("savedForks")).and_then(Value::as_object_mut) {
                for fork in forks.values_mut() {
                    if let Some(messages) = fork.as_object_mut().and_then(|fields| fields.get_mut("messages")) {
                        rebind_runs(messages, &run_map);
                    }
                }
            }
        }
    }
    for chat in chats {
        trail.chats.push(js::string(chat.at("id")));
        state.push_chat(chat_from_json(chat));
    }
    let imported_runs: Vec<String> = runs.iter().map(|run| js::string(run.at("id"))).collect();
    for run in runs.into_iter().rev() {
        trail.runs.push(js::string(run.at("id")));
        state.add_run(run_from_json(run));
    }

    // Panels, with their spaces and chats.
    let mut panel_map: HashMap<String, String> = HashMap::new();
    let mut imported_panels: Vec<String> = Vec::new();
    for raw in bundle.list("panels") {
        let mut panel = raw.clone();
        let old = js::string(panel.at("id"));
        let taken = state.docs(Docs::Panels).iter().any(|held| held.text("id") == Some(old.as_str()));
        let new = if taken { bk_base::uuid() } else { old.clone() };
        panel_map.insert(old, new.clone());
        panel.put("id", new.as_str());
        panel.put("botId", target);
        let space_known =
            panel.text("spaceId").is_some_and(|space| !space.is_empty() && state.docs(Docs::Spaces).iter().any(|held| held.text("id") == Some(space)));
        if !space_known
            && let Some(today) = state
                .docs(Docs::Spaces)
                .iter()
                .find(|space| space.text("builtin") == Some("today") && !json::truthy(space.at("createdBy")))
                .and_then(|space| space.text("id").map(str::to_owned))
        {
            panel.put("spaceId", today);
        }
        if let Some(chat) = panel.text("refreshChatId").and_then(|old| chat_map.get(old)).cloned() {
            panel.put("refreshChatId", chat);
        }
        let space = panel.text("spaceId").filter(|space| !space.is_empty()).map(str::to_owned);
        state.docs_mut(Docs::Panels).push(panel);
        trail.panels.push(new.clone());
        imported_panels.push(new);
        if let Some(space) = space {
            bk_spaces::spaces::touch(state, &space, held.now);
        }
    }

    // Frames.
    let arrived = frames::apply(&dir, state, plans, target, &panel_map, &chat_map, &mut |path| trail.created(path))?;
    trail.frames.extend(arrived.map.values().cloned());
    if !arrived.reverse.is_empty() {
        for id in &imported_panels {
            if let Some(panel) = state.doc_mut(Docs::Panels, id)
                && let Some(blocks) = panel.as_object_mut().and_then(|fields| fields.get_mut("blocks"))
            {
                frames::remap_blocks(blocks, &arrived.map);
            }
        }
        for id in &imported_runs {
            if let Some(run) = state.run_mut(id)
                && let Some(cards) = run.extra.get_mut("cards").and_then(Value::as_array_mut)
            {
                for card in cards {
                    if let Some(blocks) = card.as_object_mut().and_then(|fields| fields.get_mut("blocks")) {
                        frames::remap_blocks(blocks, &arrived.map);
                    }
                }
            }
        }
    }

    // Memory, feed taste, traces and profile files.
    let effects = Effects::new(&Alone);
    if let Some(text) = bundle.text("memory").filter(|text| !js::trim(text).is_empty()) {
        let live = Live::new(ws, state);
        Memory::new(&live, &effects).write(target, text, false).map_err(refused)?;
    }
    let has_taste_file = held.v2 && bundle.at("continuity").at("files").text("feed-taste.md").is_some();
    if !has_taste_file && let Some(text) = bundle.text("feedTaste").filter(|text| !js::trim(text).is_empty()) {
        profile::write_feed_taste(&dir, target, text)?;
    }
    if let Some(raw) = bundle.text("traces").filter(|text| !js::trim(text).is_empty()) {
        let chat_lookup = |id: &str| chat_map.get(id).cloned();
        let run_lookup = |id: &str| run_map.get(id).cloned();
        let clean = bk_proactive::traces::sanitize_traces_raw(target, raw, held.now, Some(&chat_lookup), Some(&run_lookup), false);
        if !clean.is_empty() {
            let known = |id: &str| id == target || state.bot(id).is_some();
            let store = bk_proactive::traces::Store { dir: &dir, known: &known };
            store.write_raw(target, &clean)?;
        }
    }
    for (file, text) in bundle.at("profileFiles").as_object().into_iter().flatten() {
        if let Some(text) = text.as_str().filter(|text| !text.is_empty())
            && profile::write_profile_direct(&dir, target, file, text)?
        {
            voice.push(target.to_owned());
        }
    }

    trail.noted()?;
    step("import:half");

    // The second kind of bundle: the memory folder, the owner's bank, people and groups, and the goals.
    if held.v2 {
        let maps = IdMaps { source_bot: held.source_bot.to_owned(), target_bot: target.to_owned(), chats: chat_map.clone(), runs: run_map.clone() };
        let files = bundle.at("continuity").at("files");
        let written = continuity::write_files(&dir, target, files, &maps, &mut |path| trail.created(path))?;
        let bank = bundle.at("continuity").at("owner").list("bank").to_vec();
        let mut imported_bank = 0usize;
        {
            let live = Live::new(ws, state);
            if !bank.is_empty() {
                let transfer =
                    Transfer { source_bot_id: Some(held.source_bot), target_bot_id: Some(target), chat_ids: Some(&chat_map), run_ids: Some(&run_map) };
                imported_bank = import_owner_bank_slice(&live, target, &bank, Some(&transfer)).map_err(refused)?;
            }
            if imported_bank > 0 {
                let _ = bk_memory::people::rebuild_domains_for_bot(&live, target);
            }
            for store in ["people", "groups"] {
                let slice = bundle.at("continuity").at("owner").at(store);
                if slice.is_object() {
                    continuity::import_named_slice(&live, target, store, slice, &maps, &mut |_| {})?;
                }
            }
            // The index of the people and groups is made from what was just written; the answer of that import is nothing, so
            // only new daily files without a bank ask for the index of memory to be made again.
            if written.wrote_daily && imported_bank == 0 {
                rebuild_memory_fts_index(&live);
            }
            if written.has_premigration || !bank.is_empty() {
                let stamp = Stamp {
                    memory_file: None,
                    memory_text: Some(bundle.text("memory").unwrap_or("")),
                    user_text: Some(bundle.at("profileFiles").text("USER.md").unwrap_or("")),
                    now: None,
                };
                stamp_migrated_marker(&live, target, &stamp, held.now).map_err(refused)?;
            }
        }
        if !held.incoming_goals.is_empty() {
            let team = ws.team();
            let mapped = goals::import_goals(&dir, state, &team, held.incoming_goals, target, held.verified, &mut |path| trail.created(path))?;
            trail.board.extend(mapped.into_values());
        }
        let live = Live::new(ws, state);
        Memory::new(&live, &effects).rebuild_index();
    }

    // The plugins already here that the source had on for the bot.
    if let Some(plugins) = ws.get::<PluginFeature>()
        && bundle.at("pluginEnablement").is_array()
    {
        let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
        plugins.plugins().add_bot_among(target, bundle.list("pluginEnablement"), ids);
    }

    let bot_name = state.bot(target).map(|bot| bot.name.clone()).unwrap_or_default();
    let mut record = json!({
        "transferId": held.request.transfer_id,
        "jobId": held.request.job_id,
        "sourceHostId": held.sender.server_id,
        "sourceHostName": held.sender.name,
        "sourceBotId": held.source_bot,
        "targetBotId": target,
        "botName": bot_name,
        "bundleVersion": js::to_number(&if bundle.at("version").is_null() { json!(1) } else { bundle.at("version").clone() }),
        "skillNames": skill_names,
    });
    if !local_off.is_empty() {
        record.put("localOff", Value::Object(local_off));
    }
    if !arrived.reverse.is_empty() {
        record.put("frameIdRemaps", Value::Object(arrived.reverse.clone()));
    }
    record.put("schemaVersion", if held.v2 { CONVERT_SCHEMA_VERSION } else { 1 });
    record.put("manifest", held.request.manifest.clone());
    record.put("status", "imported");
    record.put("routinesActivated", false);
    record.put("at", held.now);
    Ok(record)
}
