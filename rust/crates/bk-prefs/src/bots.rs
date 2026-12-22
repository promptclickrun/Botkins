//! Bots: made, changed, copied, ordered and deleted.
//!
//! Follows `addBot`, `installBot`, `updateBot` and `mainChat` of workspace.mjs and the bot half of
//! agents.mjs. The checks and changes are functions over the state; [`Bots`] puts them in a
//! workspace and reaches what is beyond the state through [`Neighbours`] and the features.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::{BoxFuture, OWNER, Workspace, rules};
use bk_state::{Bot, Chat, Doc, Docs, State};

use crate::{
    fields::{INSTRUCTIONS_MAX, bubble_color_field, clip, instructions_field, role_from, summary_field},
    looks::{look_field, next_look_among_all},
    neighbours::Neighbours,
    sections::section,
    sessions::{chat_value, conversations, helper_session_id, holder_sessions, member_session_id, sessions_of},
    starters::starter_by_id,
    template_bundle::{current_bot_bundle, template_bundle},
    util::{edit_bot, entries, given},
};

/// How a new bot shows while it is idle, working with code, or searching.
const FACES: [&str; 3] = ["idle", "coding", "searching"];

/// What else making a bot takes.
#[derive(Clone, Debug)]
pub struct AddOptions {
    /// Names of bundle routines that start on (a version 3 template's `active`, left on in its review).
    pub active_routines: Vec<String>,
    /// Whether the default profile files are written; false for a bot that brings its own (an import).
    pub starter_files: bool,
}

impl Default for AddOptions {
    fn default() -> Self {
        Self { active_routines: Vec::new(), starter_files: true }
    }
}

/// What JavaScript says when a field of nothing is read.
fn nothing(data: Option<&Value>, key: &str) -> Error {
    let what = if data.is_some() { "null" } else { "undefined" };
    Error::new(format!("Cannot read properties of {what} (reading '{key}')"))
}

/// Text that is up to 4,000 characters, trimmed (`textFieldOptional`).
fn question_instructions(value: &Value) -> Result<String> {
    match value.as_str() {
        Some(text) if js::len(text) <= 4000 => Ok(js::trim(text).to_owned()),
        _ => refuse!("Use up to 4,000 characters for question instructions."),
    }
}

/// The fields of a new bot, checked in the order the JavaScript checks them.
pub fn bot_map(state: &State, data: Option<&Value>, person: &str, id: &str) -> Result<Map> {
    let Some(data) = data.filter(|data| !data.is_null()) else { return Err(nothing(data, "name")) };
    let mut bot = Map::new();
    bot.put("id", id);
    bot.put("name", rules::text_field(data.at("name"), 48, "name")?);
    bot.put("role", rules::text_field(data.at("role"), 90, "role")?);
    bot.put("instructions", instructions_field(data.at("instructions"))?);
    bot.put("face", data.text("face").filter(|face| FACES.contains(face)).unwrap_or("idle"));
    if data.truthy("summary") {
        bot.put("summary", summary_field(data.at("summary"))?);
    }
    // `avatar` (a silhouette from an earlier version, which a phone or a template may still send) is not kept.
    let look = if data.truthy("look") {
        look_field(data.at("look"))?
    } else {
        let looks: Vec<Value> = state.bots().iter().map(|bot| bot.extra.get("look").cloned().unwrap_or(Value::Null)).collect();
        next_look_among_all(id, &looks)
    };
    bot.put("look", look);
    // Made from a starter (starters.mjs): kept so the Proactive setup can offer itself to it.
    if let Some(starter) = starter_by_id(given(data, "starter")) {
        bot.put("starter", starter.at("id").clone());
        if starter.truthy("suggestProactive") {
            bot.put("suggestProactive", true);
        }
    }
    // A voice of the bot's own: checked here, and kept only when something is set.
    let voice = match given(data, "voice") {
        None => Value::Null,
        Some(voice) => bk_methods::voice::bot_voice_field(Some(voice))?,
    };
    if bk_base::json::truthy(&voice) {
        bot.put("voice", voice);
    }
    if let Some(color) = given(data, "bubbleColor")
        && let Some(color) = bubble_color_field(color)?
    {
        bot.put("bubbleColor", color);
    }
    if person != OWNER {
        bot.put("createdBy", person);
    }
    Ok(bot)
}

/// A bot, its Main chat and its bundle's routine chats, ready to be added.
pub struct Prepared {
    pub bot: Bot,
    pub chats: Vec<Chat>,
    /// Whether the bundle has skills to write for the bot.
    pub skills: bool,
}

/// Brings a bot and what it comes with together, without putting anything in the workspace.
pub fn prepare(ws: &Arc<Workspace>, nb: &dyn Neighbours, mut bot: Map, input: Option<&Value>, active: &[String]) -> Result<Prepared> {
    let bundle = template_bundle(input, false)?;
    match &bundle {
        Some(bundle) => bot.put("bundle", bundle.clone()),
        None => bot.drop_field("bundle"),
    }
    let bot = Bot::from_map(bot);
    let person = bot.created_by.clone().unwrap_or_else(|| OWNER.to_owned());
    let mut chats = vec![rules::new_main_chat(&bot.id, &person)];
    if let Some(bundle) = &bundle {
        let state = ws.read();
        let now = now_ms();
        for routine in bundle.list("routines") {
            let name = routine.text("name").unwrap_or_default();
            let data = json!({"botId": bot.id, "name": name, "prompt": routine.at("instructions"), "cadence": routine.at("cadence"), "notify": false});
            chats.push(nb.routine_chat(ws, &state, &data, now, bot.created_by.as_deref(), active.iter().any(|held| held == name))?);
        }
    }
    let skills = bundle.as_ref().is_some_and(|bundle| bundle.truthy("skills"));
    Ok(Prepared { bot, chats, skills })
}

/// Publishes a bot, its Main chat and its paused routines in one write.
fn place(state: &mut State, prepared: Prepared, index: Option<usize>) -> String {
    let id = prepared.bot.id.clone();
    let bots = state.bots_mut();
    let at = index.map_or(bots.len(), |index| index.min(bots.len()));
    bots.insert(at, prepared.bot);
    for chat in prepared.chats {
        state.push_chat(chat);
    }
    id
}

/// Changes the parts of a bot that the data holds. Each field is optional so the bot page can save
/// one part, such as the look, on its own.
pub fn update_bot(state: &mut State, id: &str, data: Option<&Value>) -> Result<()> {
    rules::bot(state, id)?;
    let Some(data) = data.filter(|data| !data.is_null()) else { return Err(nothing(data, "name")) };
    let mut fields = Map::new();
    if let Some(name) = given(data, "name") {
        fields.put("name", rules::text_field(name, 48, "name")?);
    }
    if let Some(role) = given(data, "role") {
        fields.put("role", rules::text_field(role, 90, "role")?);
    }
    if let Some(instructions) = given(data, "instructions") {
        fields.put("instructions", instructions_field(instructions)?);
    }
    if let Some(summary) = given(data, "summary") {
        fields.put("summary", summary_field(summary)?);
    }
    if let Some(look) = given(data, "look") {
        fields.put("look", look_field(look)?);
    }
    if let Some(text) = given(data, "clarificationInstructions") {
        fields.put("clarificationInstructions", question_instructions(text)?);
    }
    let Some(bot) = state.bot_mut(id) else { refuse!("Unknown bot") };
    edit_bot(bot, |map| map.extend(fields));
    // A voice of the bot's own: null clears it, so the bot follows Settings › Voice again.
    if let Some(voice) = given(data, "voice") {
        let voice = bk_methods::voice::bot_voice_field(Some(voice))?;
        edit_bot(bot, |map| if bk_base::json::truthy(&voice) { map.put("voice", voice) } else { map.drop_field("voice") });
    }
    if let Some(color) = given(data, "bubbleColor") {
        let color = bubble_color_field(color)?;
        edit_bot(bot, |map| match color {
            Some(color) => map.put("bubbleColor", color),
            None => map.drop_field("bubbleColor"),
        });
    }
    Ok(())
}

/// The Main chat of a bot for a person: the one there is, or a new one.
pub fn main_chat(state: &mut State, bot: &str, person: &str) -> Result<String> {
    rules::bot(state, bot)?;
    if let Some(held) = rules::main_chat(state, bot, person) {
        return Ok(held.id.clone());
    }
    let chat = rules::new_main_chat(bot, person);
    let id = chat.id.clone();
    state.push_chat(chat);
    Ok(id)
}

/// Pins, hides or sorts a bot into a section, or keeps it out of its teammates' help.
pub fn set_bot_flags(state: &mut State, id: &str, patch: &Value) -> Result<()> {
    rules::bot(state, id)?;
    let mut next = Map::new();
    for (key, value) in entries(patch) {
        match key.as_str() {
            // teamwork: false keeps a bot out of bot-to-bot help.
            "pinned" | "hidden" | "teamwork" => {
                if !value.is_boolean() {
                    refuse!("Invalid bot flag");
                }
                next.put(&key, value);
            }
            "sectionId" => {
                if !value.is_null() {
                    section(state, &value)?;
                }
                next.put("sectionId", value);
            }
            _ => refuse!("Unknown bot flag"),
        }
    }
    if next.yes("hidden") && state.bots().first().is_some_and(|first| first.id == id) {
        refuse!("The primary bot can't be hidden.");
    }
    if let Some(bot) = state.bot_mut(id) {
        edit_bot(bot, |map| map.extend(next));
    }
    Ok(())
}

/// Puts a bot first. The primary bot always shows.
pub fn make_primary(state: &mut State, id: &str) -> Result<()> {
    rules::bot(state, id)?;
    let bots = state.bots_mut();
    if let Some(at) = bots.iter().position(|bot| bot.id == id) {
        let mut bot = bots.remove(at);
        bot.hidden = Some(false);
        bots.insert(0, bot);
    }
    Ok(())
}

/// Puts the bots in the order of `ids`, which names each of them once.
pub fn reorder_bots(state: &mut State, ids: &Value) -> Result<()> {
    let Some(list) = ids.as_array() else { refuse!("List every bot once to reorder.") };
    let mut distinct: Vec<&Value> = Vec::new();
    for id in list {
        if !distinct.contains(&id) {
            distinct.push(id);
        }
    }
    if list.len() != state.bots().len() || distinct.len() != list.len() {
        refuse!("List every bot once to reorder.");
    }
    let mut ordered = Vec::with_capacity(list.len());
    for id in list {
        let found = id.as_str().and_then(|id| state.bot(id));
        ordered.push(found.ok_or_else(|| Error::new("Unknown bot"))?.clone());
    }
    *state.bots_mut() = ordered;
    if let Some(first) = state.bots_mut().first_mut() {
        first.hidden = Some(false);
    }
    Ok(())
}

/// The bots a person's existing agents would make, as the Create a bot form lists them. `added`
/// marks one that is a bot already.
pub fn importable(state: &State, agents: &[Value]) -> Vec<Value> {
    agents
        .iter()
        .map(|agent| {
            let (provider, name) = (agent.at("provider"), agent.at("name"));
            let description = agent.at("description");
            let instructions = agent.text("instructions").unwrap_or_default();
            let mut row = Map::new();
            row.put("key", format!("{}:{}", js::string(provider), js::string(name)));
            row.put("provider", provider.clone());
            row.put("providerName", agent.at("providerName").clone());
            row.put("agent", name.clone());
            row.put("name", clip(agent.text("title").unwrap_or_default(), 48));
            row.put("role", role_from(description, &format!("{} agent", js::string(agent.at("providerName")))));
            row.put("summary", clip(description.as_str().unwrap_or_default(), 240));
            row.put("instructions", instructions);
            if agent.truthy("model") {
                row.put("model", agent.at("model").clone());
                let shown = if agent.at("modelName").is_null() { agent.at("model").at("model").clone() } else { agent.at("modelName").clone() };
                row.put("modelName", shown);
            }
            if agent.truthy("missingModel") {
                row.put("missingModel", js::head(&js::string(agent.at("missingModel")), 80));
            }
            if agent.truthy("file") {
                row.put("file", agent.at("file").clone());
            }
            row.put("ownTools", agent.truthy("ownTools"));
            let added = state.bots().iter().any(|bot| {
                let origin = bot.extra.get("origin").unwrap_or(&Value::Null);
                origin.at("provider") == provider && origin.at("agent") == name
            });
            row.put("added", added);
            if js::len(instructions) > INSTRUCTIONS_MAX {
                row.put("problem", "Its instructions are longer than 30,000 characters.");
            }
            Value::Object(row)
        })
        .collect()
}

/// Where a bot made from an agent came from. The bot is a copy: later changes to the agent don't reach it.
fn origin(agent: &Value) -> Value {
    let mut origin = Map::new();
    origin.put("provider", agent.at("provider").clone());
    origin.put("agent", agent.at("agent").clone());
    if agent.truthy("file") {
        origin.put("file", agent.at("file").clone());
    }
    Value::Object(origin)
}

/// The bots of the agents `keys` choose, in the order given. Agents that are bots already are
/// skipped. Every bot is made before any is added, so a problem with one agent adds none.
pub fn bots_of_agents(state: &State, offered: &[Value], keys: &Value, person: &str) -> Result<Vec<Bot>> {
    let Some(list) = keys.as_array().filter(|list| !list.is_empty() && list.len() <= 100 && list.iter().all(Value::is_string)) else {
        refuse!("Choose at least one agent.")
    };
    let mut distinct: Vec<&str> = Vec::new();
    for key in list.iter().filter_map(Value::as_str) {
        if !distinct.contains(&key) {
            distinct.push(key);
        }
    }
    let mut chosen = Vec::new();
    for key in distinct {
        let Some(agent) = offered.iter().find(|agent| agent.text("key") == Some(key)) else {
            refuse!("One of those agents is no longer available. Check the list and try again.")
        };
        if let Some(problem) = agent.text("problem") {
            refuse!("{} can't be added. {problem}", agent.text("name").unwrap_or_default());
        }
        chosen.push(agent);
    }
    let mut made: Vec<Bot> = Vec::new();
    for agent in chosen.into_iter().filter(|agent| !agent.truthy("added")) {
        let id = uuid();
        let mut bot = Map::new();
        bot.put("id", id.as_str());
        bot.put("name", rules::text_field(agent.at("name"), 48, "name")?);
        bot.put("role", rules::text_field(agent.at("role"), 90, "role")?);
        bot.put("instructions", instructions_field(agent.at("instructions"))?);
        bot.put("face", "idle");
        if agent.truthy("summary") {
            bot.put("summary", summary_field(agent.at("summary"))?);
        }
        if agent.truthy("model") {
            bot.put("model", agent.at("model").clone());
        }
        let looks: Vec<Value> = state.bots().iter().chain(made.iter()).map(|bot| bot.extra.get("look").cloned().unwrap_or(Value::Null)).collect();
        bot.put("look", next_look_among_all(&id, &looks));
        bot.put("origin", origin(agent));
        if person != OWNER {
            bot.put("createdBy", person);
        }
        made.push(Bot::from_map(bot));
    }
    Ok(made)
}

/// What a bot's copy begins as.
fn copy_of(source: &Bot, person: &str, keep_catalog: bool) -> Map {
    let mut copy = source.to_map();
    copy.put("id", uuid());
    let named = format!("{} copy", source.name);
    copy.put("name", js::head(&named, 48));
    copy.put("pinned", false);
    copy.put("hidden", false);
    // A copy belongs to whoever copied it: the mark of who made the first one is not carried over.
    copy.drop_field("createdBy");
    if person != OWNER {
        copy.put("createdBy", person);
    }
    if !keep_catalog {
        copy.drop_field("catalogSkills");
    }
    // What a bot learned on its own stays with it: a copy starts without its learned skills and their settings.
    copy.drop_field("learnedSkills");
    copy.drop_field("learning");
    copy
}

/// What goes when a bot goes, worked out while the state is held.
pub struct Gone {
    pub bot: Bot,
    pub chats: Vec<String>,
    pub panels: Vec<String>,
    pub sessions: Vec<(String, Option<String>)>,
}

/// Bots in a workspace, and what they reach.
pub struct Bots {
    pub nb: Arc<dyn Neighbours>,
}

impl Bots {
    pub fn new(nb: Arc<dyn Neighbours>) -> Self {
        Self { nb }
    }

    /// Makes a bot from the Create a bot form's data and returns its id.
    pub fn add_bot(&self, ws: &Arc<Workspace>, data: Option<&Value>, person: &str, options: &AddOptions) -> Result<String> {
        let id = uuid();
        let map = bot_map(&ws.read(), data, person, &id)?;
        let id = self.install_bot(ws, map, data.and_then(|data| given(data, "bundle")), None, &options.active_routines)?;
        // A new bot starts with the sections of its proactive preferences, for the person to fill in.
        if options.starter_files
            && let Err(error) = self.nb.write_starter_files(ws, &id)
        {
            tracing::error!("Proactive preferences: {error}");
        }
        Ok(id)
    }

    /// Puts a bot, its Main chat and all its paused routines in the workspace in one write.
    pub fn install_bot(&self, ws: &Arc<Workspace>, bot: Map, input: Option<&Value>, index: Option<usize>, active: &[String]) -> Result<String> {
        let mut prepared = prepare(ws, &*self.nb, bot, input, active)?;
        if prepared.skills {
            self.nb.install_bot_skills(ws, &prepared.bot)?;
        }
        self.nb.initialize_bots(ws, std::slice::from_mut(&mut prepared.bot));
        // The learning policy's projection is in place before the first save.
        self.nb.project_learning(ws, &mut prepared.bot);
        Ok(place(&mut ws.write(), prepared, index))
    }

    /// Creates a bot from the form. `data.agent` names the existing agent the form started from, one of `agents`.
    pub fn create(&self, ws: &Arc<Workspace>, data: Option<&Value>, person: &str, agents: &[Value]) -> Result<String> {
        let key = data.map_or(&Value::Null, |data| data.at("agent"));
        if key.is_null() {
            return self.add_bot(ws, data, person, &AddOptions::default());
        }
        let offered = importable(&ws.read(), agents);
        let Some(agent) = offered.iter().find(|agent| agent.at("key") == key) else { refuse!("That agent is no longer available. Choose it again.") };
        let id = self.add_bot(ws, data, person, &AddOptions::default())?;
        let mut state = ws.write();
        if let Some(bot) = state.bot_mut(&id) {
            edit_bot(bot, |map| {
                map.put("origin", origin(agent));
                if agent.truthy("model") {
                    map.put("model", agent.at("model").clone());
                }
            });
        }
        Ok(id)
    }

    /// The agents the person has with a model provider.
    pub fn agents(&self, ws: &Arc<Workspace>) -> BoxFuture<Vec<Value>> {
        self.nb.agents(ws)
    }

    /// Makes a bot of each chosen one of these agents, in the order given. Returns their ids.
    pub fn import_agents(&self, ws: &Arc<Workspace>, agents: &[Value], keys: &Value, person: &str) -> Result<Vec<String>> {
        let mut made = {
            let state = ws.read();
            let offered = importable(&state, agents);
            bots_of_agents(&state, &offered, keys, person)?
        };
        self.nb.initialize_bots(ws, &mut made);
        for bot in &mut made {
            self.nb.project_learning(ws, bot);
        }
        let ids: Vec<String> = made.iter().map(|bot| bot.id.clone()).collect();
        if !ids.is_empty() {
            let mut state = ws.write();
            let chats: Vec<Chat> = made.iter().map(|bot| rules::new_main_chat(&bot.id, person)).collect();
            state.bots_mut().extend(made);
            for chat in chats {
                state.push_chat(chat);
            }
            drop(state);
            self.nb.clear_catalogs(ws);
        }
        Ok(ids)
    }

    /// Copies a bot with its bundle, its tool policies and its marketplace skills.
    pub fn duplicate_bot(&self, ws: &Arc<Workspace>, id: &str, person: &str) -> Result<String> {
        let source = rules::bot(&ws.read(), id)?.clone();
        let has_catalog = source.extra.get("catalogSkills").and_then(Value::as_array).is_some_and(|skills| !skills.is_empty());
        let keeps = has_catalog && self.nb.has_catalog_skills(ws, &source);
        let copy = copy_of(&source, person, keeps);
        let (bundle, index) = {
            let state = ws.read();
            let bundle = current_bot_bundle(&source, state.chats(), person)?;
            (bundle, state.bots().iter().position(|bot| bot.id == source.id).map_or(0, |at| at + 1))
        };
        let copy_id = self.install_bot(ws, copy.clone(), bundle.as_ref(), Some(index), &[])?;
        if keeps
            && let Some(copy) = ws.read().bot(&copy_id)
            && !self.nb.copy_catalog_skills(ws, &source, copy)
        {
            tracing::warn!("the marketplace skills of {} were not copied", source.id);
        }
        self.nb.copy_tool_policies(ws, &source.id, &copy_id);
        Ok(copy_id)
    }

    /// Takes a bot out of the workspace with everything that is its own: its chats, runs and
    /// panels. Group chats lose it as a member, and a group left with fewer than two bots goes too.
    pub async fn delete_bot(&self, ws: &Arc<Workspace>, id: &str) -> Result<()> {
        self.delete(ws, id, None, &|| ()).await.map(|_| ())
    }

    /// Takes a bot that moved to another computer out of this one: as `delete_bot`, except that the last bot may go, and the
    /// skills the bot kept stay (they are shared files, and the bundle that moved did not hold them). `still_moved` is asked while
    /// the state is held, right before the bot goes; when it says no, nothing is removed and this says `false`. `gone` runs as soon
    /// as the bot is out and the state is free again, before anything is awaited, so what a move must leave behind can be put back.
    pub async fn delete_bot_for_move(
        &self,
        ws: &Arc<Workspace>,
        id: &str,
        still_moved: &(dyn Fn(&State) -> bool + Sync),
        gone: &(dyn Fn() + Sync),
    ) -> Result<bool> {
        self.delete(ws, id, Some(still_moved), gone).await
    }

    async fn delete(&self, ws: &Arc<Workspace>, id: &str, moved: Option<&(dyn Fn(&State) -> bool + Sync)>, after: &(dyn Fn() + Sync)) -> Result<bool> {
        let default = self.nb.default_provider(ws);
        let gone = {
            let mut state = ws.write();
            if let Some(still_moved) = moved
                && !still_moved(&state)
            {
                return Ok(false);
            }
            self.remove_bot(ws, &mut state, id, &default, moved.is_some())?
        };
        let moved = moved.is_some();
        after();
        self.nb.clear_catalogs(ws);
        self.nb.panels_deleted(ws, &gone.panels);
        self.nb.chats_deleted(ws, &gone.chats, Some(id));
        self.nb.bots_changed(ws);
        for feature in ws.every_feature() {
            feature.access_changed(ws);
        }
        if !moved && gone.bot.extra.truthy("bundle") && gone.bot.extra.at("bundle").truthy("skills") {
            self.nb.remove_bot_skills(ws, &gone.bot);
        }
        if !moved && gone.bot.extra.truthy("catalogSkills") {
            self.nb.remove_bot_catalog_skills(ws, &gone.bot);
        }
        if !moved && gone.bot.extra.truthy("learnedSkills") {
            self.nb.remove_learned_skills(ws, &gone.bot);
        }
        self.nb.delete_sessions(ws, gone.sessions).await;
        Ok(true)
    }

    fn busy(&self, ws: &Arc<Workspace>, chat: &str) -> bool {
        ws.active.has(chat) || self.nb.is_compacting(ws, chat)
    }

    fn remove_bot(&self, ws: &Arc<Workspace>, state: &mut State, id: &str, default: &str, moved: bool) -> Result<Gone> {
        let bot = rules::bot(state, id)?.clone();
        if !moved && state.bots().len() == 1 {
            refuse!("Keep at least one bot.");
        }
        // A channel's Lead is replaced by choice, never by whoever is next.
        if let Some(led) = ws.projects().leads_channel(state, id) {
            refuse!("{} leads the channel “{led}”. Choose a new Lead there first.", bot.name);
        }
        // Topic channels can carry on with one bot. Other groups need two.
        let grouped = |chat: &&Chat| chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|held| held == id)) && rules::is_group(chat);
        let groups: Vec<Chat> = state.chats().iter().filter(grouped).cloned().collect();
        let mut chats: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == id && !rules::is_group(chat)).map(|chat| chat.id.clone()).collect();
        if chats.iter().chain(groups.iter().map(|group| &group.id)).any(|chat| self.busy(ws, chat)) {
            refuse!("Stop the running reply before deleting this bot.");
        }
        let too_few = |group: &&Chat| group.bot_ids.as_ref().map_or(0, Vec::len).saturating_sub(1) < bk_talk::groups::group_minimum(group);
        let ended: Vec<String> = groups.iter().filter(too_few).map(|group| group.id.clone()).collect();
        chats.extend(ended.iter().cloned());
        let mut extra: Vec<(String, Option<String>)> = Vec::new();
        for group in groups.iter().filter(|group| !ended.contains(&group.id)) {
            let session = member_session_id(&chat_value(group), id);
            let Some(held) = state.chat_mut(&group.id) else { continue };
            let member = held.extra.at("members").at(id).clone();
            if bk_base::json::truthy(&member) {
                extra.extend(holder_sessions(&member, &session, default).into_iter().map(|(id, provider)| (id, Some(provider))));
            }
            if let Some(bots) = held.bot_ids.as_mut() {
                bots.retain(|held| held != id);
            }
            if let Some(members) = held.extra.get_mut("members").and_then(Value::as_object_mut) {
                members.shift_remove(id);
            }
            if held.bot_id == id {
                held.bot_id = held.bot_ids.as_ref().and_then(|bots| bots.first().cloned()).unwrap_or_default();
            }
        }
        // Sessions this bot kept as a helping teammate in other bots' chats.
        let everyone: Vec<String> = state.chats().iter().map(|chat| chat.id.clone()).collect();
        for chat_id in everyone {
            let deleted = chats.contains(&chat_id);
            let Some(chat) = state.chat(&chat_id) else { continue };
            let whole = chat_value(chat);
            let forks: Vec<String> = whole.at("savedForks").as_object().map(|forks| forks.keys().cloned().collect()).unwrap_or_default();
            let found = conversations(&whole);
            let mut changed = false;
            for (place, conversation) in found.iter().enumerate() {
                let Some(helper) = conversation.at("helpers").get(id).filter(|helper| bk_base::json::truthy(helper)) else { continue };
                // A fork is never one of the chats that go, so its teammate's session always goes.
                if place > 0 || !deleted {
                    extra.extend(holder_sessions(helper, &helper_session_id(conversation, id), default).into_iter().map(|(id, provider)| (id, Some(provider))));
                }
                changed = true;
            }
            if !changed {
                continue;
            }
            if let Some(chat) = state.chat_mut(&chat_id) {
                if let Some(helpers) = chat.extra.get_mut("helpers").and_then(Value::as_object_mut) {
                    helpers.shift_remove(id);
                }
                for fork in forks {
                    if let Some(helpers) = chat
                        .extra
                        .get_mut("savedForks")
                        .and_then(|forks| forks.get_mut(&fork))
                        .and_then(|fork| fork.get_mut("helpers"))
                        .and_then(Value::as_object_mut)
                    {
                        helpers.shift_remove(id);
                    }
                }
            }
        }
        let features = ws.every_feature();
        for feature in &features {
            feature.chats_go(ws, state, &chats);
        }
        let removed_values: Vec<Value> = chats.iter().filter_map(|chat| state.chat(chat)).map(chat_value).collect();
        state.bots_mut().retain(|held| held.id != id);
        forget_bot_switches(state, id);
        for chat in &chats {
            state.remove_chat(chat);
        }
        state.retain_runs(|run| !chats.contains(&run.chat_id));
        let doomed: Vec<String> =
            state.docs(Docs::Panels).iter().filter(|panel| panel.text("botId") == Some(id)).filter_map(|panel| panel.text("id").map(str::to_owned)).collect();
        // The space lost a panel: its count goes up, so whoever shows it (a link's copy too) reads it again.
        let spaces: Vec<String> = state
            .docs(Docs::Panels)
            .iter()
            .filter(|panel| panel.text("botId") == Some(id))
            .filter_map(|panel| panel.text("spaceId").map(str::to_owned))
            .collect();
        for space in spaces {
            touch_space(state, &space);
        }
        state.docs_mut(Docs::Panels).retain(|panel| panel.text("botId") != Some(id));
        for feature in &features {
            feature.bot_goes(ws, state, id);
        }
        if let Some(first) = state.bots_mut().first_mut() {
            first.hidden = Some(false);
        }
        // What the chats kept, then what the bot kept in other chats.
        let mut sessions = sessions_of(&removed_values, default);
        sessions.extend(extra);
        Ok(Gone { bot, chats, panels: doomed, sessions })
    }
}

/// Keeps every existing thread and adds a private Main chat for each bot's creator and previous
/// correspondents (`migrateMainChats`). Runs on every load.
pub fn migrate_main_chats(state: &mut State) {
    let mut missing: Vec<(String, Vec<String>)> =
        state.bots().iter().map(|bot| (bot.id.clone(), vec![bot.created_by.clone().unwrap_or_else(|| OWNER.to_owned())])).collect();
    for chat in state.chats() {
        if chat.bot_ids.is_none()
            && !chat.extra.truthy("temporary")
            && !chat.extra.truthy("helper")
            && let Some((_, people)) = missing.iter_mut().find(|(bot, _)| *bot == chat.bot_id)
        {
            let person = chat.person().to_owned();
            if !people.contains(&person) {
                people.push(person);
            }
        }
    }
    for chat in state.chats().iter().filter(|chat| chat.main == Some(true)) {
        if let Some((_, people)) = missing.iter_mut().find(|(bot, _)| *bot == chat.bot_id) {
            let person = chat.person().to_owned();
            people.retain(|held| *held != person);
        }
    }
    for (bot, people) in missing {
        for person in people {
            state.push_chat(rules::new_main_chat(&bot, &person));
        }
    }
}

/// A change to a space or to anything in it: its time and its count go up.
pub fn touch_space(state: &mut State, id: &str) {
    if let Some(space) = state.doc_mut(Docs::Spaces, id) {
        space.put("updatedAt", now_ms());
        let rev = space.at("rev").as_i64().unwrap_or(0) + 1;
        space.put("rev", rev);
    }
}

/// A bot is deleted: its hidden skill switches go with it.
pub fn forget_bot_switches(state: &mut State, bot: &str) {
    if !state.keys().contains_key("newBotOff") {
        return;
    }
    if let Some(rows) = state.key_mut("newBotOff").get_mut("hiddenSkillsOff").and_then(Value::as_array_mut) {
        rows.retain(|row| row.text("botId") != Some(bot));
    }
}
