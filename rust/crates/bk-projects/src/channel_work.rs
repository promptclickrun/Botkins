//! What a channel holds beyond its conversation ("channel-work-v1"): its members and Lead, its goals, its Brief and what
//! they were before, with the calls and the bots' goal tools (desktop/channel-work.mjs).
//!
//! A channel is one of two records that already exist, and nothing is copied between them: a project, whose channel id is
//! the project's and whose conversation is the project's own chat, or a topic channel, a chat. A topic channel that
//! takes on shared work grows: it gets a project that points back at it (`project.channel.chatId`), and with it the
//! chats, folders, tasks, notebook and wiki a project has.
//!
//! Added to a project, all optional: `channel`, `goals`, `channelHistory` and `repo` (`channel_repo`). The Lead is the
//! project's coordinator, or a topic channel's first bot.
//!
//! Two people can edit at once. A change says what it started from (`base`). When that is no longer what is there,
//! nothing is written and the answer is `{ conflict: { current } }`, for the person to choose.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, rules};
use bk_state::{Chat, Docs, State};

use crate::{
    channel_repo::ChannelRepos,
    coordinator::{self, coordinator_bot_id},
    others::Others,
    projects,
    util::member_turn,
};

pub const MAX_GOALS: usize = 100;
const MAX_MEMBERS: usize = 32;
const HISTORY: usize = 100;
const BRIEFS_KEPT: usize = 20;
const GONE: &str = "This channel no longer exists.";

/// The conversation of a project's channel: the topic channel it grew from, else the project's own chat.
pub fn channel_chat<'a>(state: &'a State, project: &Value) -> Option<&'a Chat> {
    let grown = project.at("channel").filled("chatId").and_then(|id| state.chat(id)).filter(|chat| chat.extra.truthy("topicChannel"));
    let id = project.text("id")?;
    grown.or_else(|| state.chats().iter().find(|chat| chat.extra.truthy("projectChat") && chat.project_id.as_deref() == Some(id)))
}

/// A channel's two records: its project and its conversation, either of which may be missing.
struct Found {
    project: Option<String>,
    chat: Option<String>,
}

/// The records of a channel, by the id of a project, a topic channel or a project's chat.
fn find(state: &State, reference: &str) -> Result<Found> {
    if let Some(project) = state.doc(Docs::Projects, reference) {
        return Ok(Found { project: Some(reference.to_owned()), chat: channel_chat(state, project).map(|chat| chat.id.clone()) });
    }
    let chat = state.chat(reference).filter(|chat| chat.extra.truthy("topicChannel") || chat.extra.truthy("projectChat")).ok_or_else(|| Error::new(GONE))?;
    let own = rules::project_of(state, chat).filter(|own| channel_chat(state, own).is_some_and(|found| found.id == chat.id));
    Ok(Found { project: own.and_then(|own| own.text("id")).map(str::to_owned), chat: Some(chat.id.clone()) })
}

/// The project that holds a channel's goals and repository, when it has one. An error when there is no such channel.
pub fn project_of(state: &State, reference: &str) -> Result<Option<String>> {
    Ok(find(state, reference)?.project)
}

/// A channel's name, description, bots and Lead, wherever they are kept: `{ title, purpose, botIds, leadId }`.
pub fn view(state: &State, reference: &str) -> Result<Value> {
    let found = find(state, reference)?;
    let chat = found.chat.as_deref().and_then(|id| state.chat(id));
    if let Some(chat) = chat.filter(|chat| chat.extra.truthy("topicChannel")) {
        let bots = chat.bot_ids.clone().unwrap_or_default();
        let lead = bots.first().cloned();
        let purpose = chat.extra.at("topicChannel").at("purpose").clone();
        return Ok(json!({ "title": chat.title, "purpose": purpose, "botIds": bots, "leadId": lead }));
    }
    let project = projects::get(state, found.project.as_deref().ok_or_else(|| Error::new(GONE))?)?;
    let bots = members(state, project);
    let lead = coordinator_bot_id(project).filter(|lead| bots.contains(lead)).or_else(|| bots.first().cloned());
    let title = project.at("name").clone();
    let purpose = project.at("description").as_str().unwrap_or_default();
    Ok(json!({ "title": title, "purpose": purpose, "botIds": bots, "leadId": lead }))
}

/// A project's bots: the ones chosen for its channel, else its coordinator and every bot that has worked in it.
pub fn members(state: &State, project: &Value) -> Vec<String> {
    let usable = |id: &str| state.bot(id).is_some_and(|bot| bot.hidden != Some(true) && rules::can_use_project(state, bot, project));
    let ids: Vec<String> = match project.at("channel").at("botIds").as_array() {
        Some(chosen) => chosen.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        None => {
            let id = project.text("id").unwrap_or_default();
            let chats: Vec<&Chat> = projects::chats_of(state, id).collect();
            let own = chats.iter().filter(|chat| chat.extra.truthy("projectChat"));
            let worked = own.chain(chats.iter()).flat_map(|chat| match &chat.bot_ids {
                Some(bots) if !bots.is_empty() => bots.clone(),
                _ => vec![chat.bot_id.clone()],
            });
            coordinator_bot_id(project).into_iter().chain(worked).collect()
        }
    };
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if !out.contains(&id) && usable(&id) {
            out.push(id);
        }
    }
    out
}

/// A person as the author of a change: the owner or a team member.
pub fn person(team: &Value, id: &str) -> Value {
    let name =
        if id == "owner" { "You" } else { bk_base::json::by_id(team.list("members"), id).and_then(|member| member.filled("name")).unwrap_or("A member") };
    json!({ "kind": "person", "id": id, "name": name })
}

/// Why a bot can't be deleted yet: the channel it leads. A channel's Lead is replaced by choice, never by whoever is next.
pub fn leads(state: &State, bot: &str) -> Option<String> {
    let topic = state.chats().iter().find(|chat| {
        chat.extra.truthy("topicChannel") && chat.bot_ids.as_ref().is_some_and(|bots| bots.len() > 1 && bots.first().is_some_and(|first| first == bot))
    });
    if let Some(chat) = topic {
        return chat.title.clone().filter(|title| !title.is_empty());
    }
    let led = state.docs(Docs::Projects).iter().find(|project| coordinator_bot_id(project).as_deref() == Some(bot) && members(state, project).len() > 1);
    led.and_then(|project| project.filled("name")).map(str::to_owned)
}

/// The conversation was deleted. What the channel holds stays, and its next chat is a new one.
pub fn forget_chat(state: &mut State, chat: &str) {
    let held = state.docs(Docs::Projects).iter().find(|project| project.at("channel").text("chatId") == Some(chat));
    let Some(id) = held.and_then(|project| project.text("id")).map(str::to_owned) else { return };
    if let Some(Value::Object(channel)) = state.doc_mut(Docs::Projects, &id).and_then(|project| project.get_mut("channel")) {
        channel.shift_remove("chatId");
    }
}

/// Keeps what a change replaced, newest first. `entry` is `{ what, key?, author, before, after }`.
pub(crate) fn record(holder: &mut Map, entry: Value, now: i64) {
    if entry.at("before") == entry.at("after") {
        return;
    }
    let mut kept = Map::new();
    kept.insert("id".into(), uuid().into());
    kept.insert("at".into(), now.into());
    if let Value::Object(entry) = entry {
        kept.extend(entry);
    }
    let held = holder.get("channelHistory").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut briefs = 0;
    let list: Vec<Value> = std::iter::once(Value::Object(kept))
        .chain(held)
        .take(HISTORY)
        .filter(|entry| {
            if entry.text("what") != Some("brief") {
                return true;
            }
            briefs += 1;
            briefs <= BRIEFS_KEPT
        })
        .collect();
    holder.insert("channelHistory".into(), Value::Array(list));
}

fn record_on_project(state: &mut State, project: &str, entry: Value) {
    if let Some(Value::Object(holder)) = state.doc_mut(Docs::Projects, project) {
        record(holder, entry, now_ms());
    }
}

/// Earlier states of a channel, newest first. A topic channel's from before it grew are included.
pub fn history(state: &State, reference: &str) -> Result<Vec<Value>> {
    let found = find(state, reference)?;
    let mut all = Vec::new();
    if let Some(project) = found.project.as_deref().and_then(|id| state.doc(Docs::Projects, id)) {
        all.extend(project.list("channelHistory").iter().cloned());
    }
    if let Some(chat) = found.chat.as_deref().and_then(|id| state.chat(id)) {
        all.extend(chat.extra.at("channelHistory").as_array().cloned().unwrap_or_default());
    }
    all.sort_by(|a, b| b.at("at").as_f64().partial_cmp(&a.at("at").as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    Ok(all)
}

/// Text of at most `max`, trimmed, else the sentence that asks for it.
fn words(value: &Value, max: usize, what: &str) -> Result<String> {
    match value.as_str().map(js::trim) {
        Some(text) if !text.is_empty() && js::len(text) <= max => Ok(text.to_owned()),
        _ => Err(Error::new(format!("Give {what} of up to {max} characters."))),
    }
}

/// A time later than the one before it, so two changes in one millisecond still differ.
fn after(time: &Value) -> i64 {
    now_ms().max(time.as_i64().unwrap_or_default() + 1)
}

/// Gives the channel's bots access to the project it grew into: it is new and holds only what this channel puts there.
fn grant(state: &mut State, project_id: &str, bots: &[Value]) -> Result<()> {
    if rules::all_access(state) {
        return Ok(());
    }
    for id in bots {
        let id = id.as_str().unwrap_or_default();
        let bot = rules::bot(state, id)?;
        if rules::can_use_project(state, bot, projects::get(state, project_id)?) {
            continue;
        }
        let mut access = rules::bot_access(bot);
        access.list_mut("projects").push(project_id.into());
        if let Some(bot) = state.bot_mut(id) {
            bot.extra.put("access", access);
        }
    }
    Ok(())
}

/// The project of a channel. A topic channel gets one the first time, and keeps it.
fn grow(state: &mut State, others: &Others, reference: &str) -> Result<String> {
    let found = find(state, reference)?;
    if let Some(project) = found.project {
        return Ok(project);
    }
    let chat_id = found.chat.ok_or_else(|| Error::new(GONE))?;
    let chat = state.chat(&chat_id).filter(|chat| chat.extra.truthy("topicChannel")).ok_or_else(|| Error::new(GONE))?;
    let (title, bots) = (chat.title.clone().unwrap_or_default(), chat.bot_ids.clone().unwrap_or_default());
    let description = chat.extra.at("topicChannel").at("purpose").clone();
    let id = projects::create(state, Some(&json!({ "name": js::head(&title, 60), "description": description })), now_ms())?;
    if let Some(made) = state.doc_mut(Docs::Projects, &id) {
        made.put("name", title);
        made.put("channel", json!({ "chatId": chat_id }));
    }
    grant(state, &id, &bots.into_iter().map(Value::from).collect::<Vec<_>>())?;
    if let Some(chat) = state.chat_mut(&chat_id) {
        chat.project_id = Some(id.clone());
        projects::restart(chat, others);
    }
    Ok(id)
}

/// The channels' shared work: what the calls and the bots' tools run on.
pub struct ChannelWork {
    others: Others,
    /// The repositories the channels follow.
    pub repos: Arc<ChannelRepos>,
}

/// What an edit of a channel's details needs outside the state, once the state is let go.
struct Left {
    chat: String,
    bots: Vec<String>,
    records: Vec<(Value, String)>,
}

impl ChannelWork {
    pub fn new(others: Others, repos: Arc<ChannelRepos>) -> Arc<Self> {
        Arc::new(Self { others, repos })
    }

    /// Gives a topic channel its project, once, and returns the project's id.
    pub fn grow(&self, ws: &Workspace, reference: &str) -> Result<String> {
        grow(&mut ws.write(), &self.others, reference)
    }

    /// Changes a channel's name, description, bots or Lead. `patch` holds any of `title`, `purpose`, `botIds` and
    /// `leadId`, and `base` the same keys as they were when the edit began.
    pub fn update(&self, ws: &Arc<Workspace>, reference: &str, patch: &Value, base: &Value, by: &str) -> Result<Value> {
        let team = ws.team();
        let (found, now, next, changed) = {
            let state = ws.read();
            let found = find(&state, reference)?;
            let now = view(&state, reference)?;
            let mut next = now.clone();
            for key in ["title", "purpose", "botIds", "leadId"] {
                if let Some(value) = patch.as_object().and_then(|patch| patch.get(key)) {
                    next.put(key, value.clone());
                }
            }
            let changed: Vec<&str> = ["title", "purpose", "botIds", "leadId"].into_iter().filter(|key| next.at(key) != now.at(key)).collect();
            if changed.is_empty() {
                return Ok(now);
            }
            let topic = found.chat.as_deref().and_then(|id| state.chat(id)).is_some_and(|chat| chat.extra.truthy("topicChannel"));
            let project = found.project.as_deref().and_then(|id| state.doc(Docs::Projects, id));
            // Bots and a Lead that nobody chose yet are worked out from who took part, and an app may count that a
            // little differently. That is no one else's edit. The order the bots are named in is none either.
            let chosen = |key: &str| match key {
                "botIds" => topic || project.is_some_and(|project| project.at("channel").truthy("botIds")),
                "leadId" => topic || project.is_some_and(|project| project.truthy("coordinator")),
                _ => true,
            };
            let sorted = |key: &str, value: &Value| match value.as_array() {
                Some(items) if key == "botIds" => {
                    let mut items = items.clone();
                    items.sort_by_cached_key(js::string);
                    Value::Array(items)
                }
                _ => value.clone(),
            };
            let moved =
                |key: &&str| base.as_object().and_then(|base| base.get(*key)).is_some_and(|was| chosen(key) && sorted(key, was) != sorted(key, now.at(key)));
            if changed.iter().any(moved) {
                return Ok(json!({ "conflict": { "current": now } }));
            }
            let bots = next
                .at("botIds")
                .as_array()
                .filter(|bots| !bots.is_empty() && bots.iter().enumerate().all(|(at, bot)| bot.is_string() && !bots[..at].contains(bot)));
            let Some(bots) = bots else { return Err(Error::new("Choose at least one bot for this channel.")) };
            if let Some(lead) = now.filled("leadId")
                && !bots.iter().any(|bot| bot.as_str() == Some(lead))
                && patch.as_object().and_then(|patch| patch.get("leadId")).is_none_or(|chosen| chosen.as_str() == Some(lead))
            {
                return Err(Error::new(format!("Choose a new Lead before you remove {}.", rules::bot(&state, lead)?.name)));
            }
            if next.truthy("leadId") && !bots.contains(next.at("leadId")) {
                return Err(Error::new("The Lead has to be one of the channel's bots."));
            }
            (found, now, next, changed)
        };
        let pick = |from: &Value| {
            let mut out = Map::new();
            for key in &changed {
                out.insert((*key).to_owned(), from.at(key).clone());
            }
            Value::Object(out)
        };
        let entry = json!({ "what": "details", "author": person(&team, by), "before": pick(&now), "after": pick(&next) });
        let topic = {
            let state = ws.read();
            found.chat.as_deref().filter(|id| state.chat(id).is_some_and(|chat| chat.extra.truthy("topicChannel"))).map(str::to_owned)
        };
        if let Some(chat) = &topic {
            let lead = next.at("leadId");
            let rest = next.list("botIds").iter().filter(|bot| *bot != lead).cloned();
            let ordered: Vec<Value> = std::iter::once(lead.clone()).chain(rest).collect();
            let bots = Value::Array(ordered.clone());
            bk_talk::groups::validate_topic_channel(&bots, next.at("title"), next.at("purpose"))?;
            if let Some(project) = &found.project
                && by == "owner"
            {
                grant(&mut ws.write(), project, &ordered)?;
            }
            self.others.conversations.update_topic_channel(ws, chat, &bots, next.at("title"), next.at("purpose"))?;
        } else {
            let project = found.project.clone().ok_or_else(|| Error::new(GONE))?;
            let left = self.update_project(ws, &project, found.chat.as_deref(), &now, &next, &changed)?;
            if let Some(left) = left {
                self.others.conversations.members_left(ws, &left.chat, &left.bots, left.records);
            }
        }
        let mut state = ws.write();
        match (&found.project, &topic) {
            (Some(project), _) => record_on_project(&mut state, project, entry),
            (None, Some(chat)) => {
                if let Some(chat) = state.chat_mut(chat) {
                    record(&mut chat.extra, entry, now_ms());
                }
            }
            (None, None) => {}
        }
        view(&state, reference)
    }

    fn update_project(&self, ws: &Workspace, project_id: &str, chat_id: Option<&str>, now: &Value, next: &Value, changed: &[&str]) -> Result<Option<Left>> {
        let mut state = ws.write();
        let bots: Vec<String> = next.list("botIds").iter().filter_map(Value::as_str).map(str::to_owned).collect();
        if bots.len() > MAX_MEMBERS {
            return Err(Error::new(format!("A channel holds up to {MAX_MEMBERS} bots.")));
        }
        let title = words(next.at("title"), 120, "the channel a name")?;
        let Some(purpose) = next.at("purpose").as_str().filter(|purpose| js::len(purpose) <= 2000) else {
            return Err(Error::new("Keep the description to 2,000 characters or fewer."));
        };
        for id in &bots {
            let bot = rules::bot(&state, id)?;
            if bot.hidden == Some(true) {
                return Err(Error::new("Choose one of your bots."));
            }
            if let Some(refusal) = rules::project_refusal(&state, bot, Some(projects::get(&state, project_id)?)) {
                return Err(Error::new(refusal));
            }
        }
        let removed: Vec<String> =
            now.list("botIds").iter().filter_map(Value::as_str).filter(|id| !bots.iter().any(|bot| bot == id)).map(str::to_owned).collect();
        let chat_id = chat_id.filter(|id| state.chat(id).is_some());
        if !removed.is_empty() && chat_id.is_some_and(|chat| ws.active.has(chat)) {
            return Err(Error::new("Finish the reply before removing a bot from this channel."));
        }
        let project = state.doc_mut(Docs::Projects, project_id).ok_or_else(|| Error::new(GONE))?;
        if changed.contains(&"title") {
            project.put("name", title.clone());
        }
        if changed.contains(&"purpose") {
            project.put("description", js::trim(purpose));
        }
        if changed.contains(&"botIds") {
            let mut channel = project.at("channel").as_object().cloned().unwrap_or_default();
            channel.insert("botIds".into(), json!(bots));
            project.put("channel", Value::Object(channel));
        }
        if changed.contains(&"title")
            && let Some(chat) = chat_id.and_then(|id| state.chat_mut(id))
        {
            chat.title = Some(title);
        }
        let mut left = None;
        if changed.contains(&"botIds")
            && !removed.is_empty()
            && let Some(chat) = chat_id.and_then(|id| state.chat_mut(id))
        {
            let records = removed
                .iter()
                .filter_map(|bot| chat.extra.at("members").as_object()?.get(bot).map(|held| (held.clone(), rules::member_session(chat, bot))))
                .collect();
            if let Some(Value::Object(members)) = chat.extra.get_mut("members") {
                for bot in &removed {
                    members.shift_remove(bot);
                }
            }
            let mut held = chat.bot_ids.clone().unwrap_or_default();
            held.retain(|id| !removed.contains(id));
            chat.bot_ids = Some(held);
            if removed.contains(&chat.bot_id) {
                chat.bot_id = next.text("leadId").map_or_else(|| bots[0].clone(), str::to_owned);
            }
            if chat.extra.text("lastAgent").is_some_and(|last| removed.iter().any(|bot| bot == last)) {
                chat.extra.shift_remove("lastAgent");
            }
            left = Some(Left { chat: chat.id.clone(), bots: removed.clone(), records });
        }
        if changed.contains(&"leadId") && next.truthy("leadId") {
            let mut coordinator = projects::get(&state, project_id)?.at("coordinator").as_object().cloned().unwrap_or_default();
            coordinator.insert("botId".into(), next.at("leadId").clone());
            coordinator::set(&mut state, &self.others, project_id, &Value::Object(coordinator))?;
        }
        Ok(left)
    }

    /// Adds a goal, or changes the one with `id`. `base` in the input is the `updatedAt` the edit started from.
    pub fn save_goal(&self, ws: &Workspace, reference: &str, input: &Value, author: Value) -> Result<Value> {
        let mut state = ws.write();
        let project_id = grow(&mut state, &self.others, reference)?;
        let given = |key: &str| input.as_object().and_then(|input| input.get(key));
        let project = state.doc_mut(Docs::Projects, &project_id).ok_or_else(|| Error::new(GONE))?;
        let goals = project.list_mut("goals");
        if !input.truthy("id") {
            if goals.len() >= MAX_GOALS {
                return Err(Error::new(format!("A channel holds up to {MAX_GOALS} goals.")));
            }
            let id = uuid();
            let text = words(input.at("text"), 500, "a goal")?;
            let done = input.at("done") == &Value::Bool(true);
            let now = now_ms();
            let goal = json!({ "id": id, "text": text, "done": done, "author": author, "createdAt": now, "updatedAt": now });
            goals.push(goal.clone());
            record_on_project(
                &mut state,
                &project_id,
                json!({ "what": "goal", "key": id, "author": author, "before": null, "after": { "text": text, "done": done } }),
            );
            return Ok(goal);
        }
        let Some(goal) = goals.iter_mut().find(|goal| goal.at("id") == input.at("id")) else { return Ok(json!({ "conflict": { "current": null } })) };
        let text = match given("text") {
            None => goal.at("text").clone(),
            Some(text) => Value::from(words(text, 500, "a goal")?),
        };
        let done = given("done").map_or_else(|| goal.at("done").clone(), |done| Value::Bool(done == &Value::Bool(true)));
        let before = json!({ "text": goal.at("text"), "done": goal.at("done") });
        let next = json!({ "text": text, "done": done });
        if before == next {
            return Ok(goal.clone());
        }
        if given("base").is_some_and(|base| base.as_f64() != goal.at("updatedAt").as_f64()) {
            return Ok(json!({ "conflict": { "current": goal } }));
        }
        let updated = after(goal.at("updatedAt"));
        goal.put("text", text);
        goal.put("done", done);
        goal.put("updatedAt", updated);
        goal.put("updatedBy", author.clone());
        let goal = goal.clone();
        record_on_project(&mut state, &project_id, json!({ "what": "goal", "key": input.at("id"), "author": author, "before": before, "after": next }));
        Ok(goal)
    }

    /// Takes a goal away. Gives nothing, or the conflict when it changed since `base`.
    pub fn remove_goal(&self, ws: &Workspace, reference: &str, id: &Value, base: Option<&Value>, by: &str) -> Result<Value> {
        let team = ws.team();
        let mut state = ws.write();
        let Some(project_id) = find(&state, reference)?.project else { return Ok(Value::Null) };
        let goals = projects::get(&state, &project_id)?.list("goals");
        let Some(goal) = goals.iter().find(|goal| goal.at("id") == id).cloned() else { return Ok(Value::Null) };
        if base.is_some_and(|base| base.as_f64() != goal.at("updatedAt").as_f64()) {
            return Ok(json!({ "conflict": { "current": goal } }));
        }
        let project = state.doc_mut(Docs::Projects, &project_id).ok_or_else(|| Error::new(GONE))?;
        let left = project.list_mut("goals");
        left.retain(|held| held.at("id") != id);
        if left.is_empty()
            && let Value::Object(project) = project
        {
            project.shift_remove("goals");
        }
        let mut before = Map::new();
        for key in ["text", "done", "author", "createdAt"] {
            if let Some(value) = goal.as_object().and_then(|goal| goal.get(key)) {
                before.insert(key.to_owned(), value.clone());
            }
        }
        record_on_project(&mut state, &project_id, json!({ "what": "goal", "key": id, "author": person(&team, by), "before": before, "after": null }));
        Ok(Value::Null)
    }

    /// The Brief, from a person who had it open: `base` is the `updatedAt` they read, or null for none.
    pub fn save_brief(&self, ws: &Workspace, reference: &str, text: &Value, base: Option<&Value>) -> Result<Value> {
        let team = ws.team();
        let mut state = ws.write();
        let project_id = grow(&mut state, &self.others, reference)?;
        if text.as_str().is_none_or(|text| js::len(text) > coordinator::MAX_BRIEF) {
            return Err(Error::new(format!("A brief holds up to {} characters.", js::grouped(coordinator::MAX_BRIEF as f64))));
        }
        let held = projects::get(&state, &project_id)?.at("brief").at("updatedAt").as_f64();
        // Null says there was none. Anything but a time or that was never read here.
        if base.is_some_and(|base| if base.is_null() { held.is_some() } else { base.as_f64().is_none_or(|read| Some(read) != held) }) {
            return Ok(json!({ "conflict": { "current": coordinator::brief(&state, &project_id)? } }));
        }
        coordinator::set_brief(&mut state, &team, &project_id, text, "person", now_ms())
    }

    /// Puts back what an entry replaced. That is a change of its own, so it can be undone too.
    pub fn restore(&self, ws: &Arc<Workspace>, reference: &str, entry: &Value) -> Result<Value> {
        let team = ws.team();
        let entry =
            history(&ws.read(), reference)?.into_iter().find(|held| held.at("id") == entry).ok_or_else(|| Error::new("That version is no longer kept."))?;
        let before = entry.at("before");
        if entry.text("what") == Some("details") {
            return self.update(ws, reference, before, &Value::Null, "owner");
        }
        let project_id = grow(&mut ws.write(), &self.others, reference)?;
        if entry.text("what") == Some("brief") {
            let text = if before.is_null() { Value::from("") } else { before.clone() };
            return coordinator::set_brief(&mut ws.write(), &team, &project_id, &text, "person", now_ms());
        }
        let key = entry.at("key");
        let goal = projects::get(&ws.read(), &project_id)?.list("goals").iter().find(|goal| goal.at("id") == key).cloned();
        if !bk_base::json::truthy(before) {
            return self.remove_goal(ws, reference, key, None, "owner");
        }
        let held = |name: &str| before.as_object().and_then(|before| before.get(name));
        if let Some(goal) = goal {
            let mut input = Map::new();
            input.insert("id".into(), goal.at("id").clone());
            for name in ["text", "done"] {
                if let Some(value) = held(name) {
                    input.insert(name.to_owned(), value.clone());
                }
            }
            return self.save_goal(ws, reference, &Value::Object(input), person(&team, "owner"));
        }
        let mut state = ws.write();
        let project = state.doc_mut(Docs::Projects, &project_id).ok_or_else(|| Error::new(GONE))?;
        if project.list("goals").len() >= MAX_GOALS {
            return Err(Error::new(format!("A channel holds up to {MAX_GOALS} goals.")));
        }
        let mut back = Map::new();
        back.insert("id".into(), key.clone());
        let mut after = Map::new();
        for name in ["text", "done"] {
            if let Some(value) = held(name) {
                back.insert(name.to_owned(), value.clone());
                after.insert(name.to_owned(), value.clone());
            }
        }
        back.insert("author".into(), held("author").filter(|value| !value.is_null()).unwrap_or(entry.at("author")).clone());
        back.insert("createdAt".into(), held("createdAt").filter(|value| !value.is_null()).unwrap_or(entry.at("at")).clone());
        back.insert("updatedAt".into(), now_ms().into());
        back.insert("updatedBy".into(), person(&team, "owner"));
        let back = Value::Object(back);
        project.list_mut("goals").push(back.clone());
        record_on_project(&mut state, &project_id, json!({ "what": "goal", "key": key, "author": person(&team, "owner"), "before": null, "after": after }));
        Ok(back)
    }

    /// Attaches a repository and answers at once: the first fetch goes on.
    pub async fn attach_repo(&self, ws: &Arc<Workspace>, reference: &str, input: &Value) -> Result<Value> {
        let project = grow(&mut ws.write(), &self.others, reference)?;
        self.repos.attach(ws, &project, input, false).await
    }

    pub fn detach_repo(&self, ws: &Arc<Workspace>, reference: &str) -> Result<Value> {
        let project = grow(&mut ws.write(), &self.others, reference)?;
        self.repos.detach(ws, &project)
    }

    /// Starts a sync and answers with the channel as it is: a fetch can take longer than a phone waits for an answer.
    pub fn sync_repo(&self, ws: &Arc<Workspace>, reference: &str, accept: bool) -> Result<Value> {
        let project = grow(&mut ws.write(), &self.others, reference)?;
        if !projects::get(&ws.read(), &project)?.truthy("repo") {
            return Err(Error::new("This channel has no repository."));
        }
        self.repos.sync_later(ws, &project, None, accept);
        Ok(self.repos.view(&ws.read(), &project))
    }

    pub fn resolve_conflict(&self, ws: &Arc<Workspace>, reference: &str, chat: &str) -> Result<Value> {
        let project = grow(&mut ws.write(), &self.others, reference)?;
        let lead = view(&ws.read(), reference)?;
        let Some(lead) = lead.filled("leadId") else { return Err(Error::new("Choose a Lead for this channel first.")) };
        self.repos.ask_lead(ws, &project, chat, lead).map(Value::from)
    }
}

/// `channel_goals` and `channel_goal`, for a bot in a channel or one of its threads. A member's turn has none.
pub struct ChannelTools(pub Arc<ChannelWork>);

fn shown(goal: &Value) -> Value {
    let mut out = Map::new();
    for key in ["id", "text", "done"] {
        if let Some(value) = goal.as_object().and_then(|goal| goal.get(key)) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    if let Some(name) = goal.at("author").as_object().and_then(|author| author.get("name")) {
        out.insert("by".into(), name.clone());
    }
    if let Some(value) = goal.as_object().and_then(|goal| goal.get("updatedAt")) {
        out.insert("updatedAt".into(), value.clone());
    }
    Value::Object(out)
}

/// The channel this turn is in: its project's id, while the bot may still use it, else the chat's own.
fn here(used: &Use) -> Result<String> {
    let state = used.ws.read();
    let project = match state.chat(&used.turn.chat_id) {
        Some(chat) => rules::project_of(&state, chat),
        None => used.turn.see(&state, |chat| rules::project_of(&state, chat)),
    };
    let Some(project) = project else { return Ok(used.turn.chat_id.clone()) };
    let bot = rules::bot(&state, &used.turn.speaking())?;
    if let Some(refusal) = rules::project_refusal(&state, bot, Some(project)) {
        return Err(Error::new(refusal));
    }
    Ok(project.text("id").unwrap_or_default().to_owned())
}

fn guard(used: &Use) -> Result<()> {
    if !used.turn.is_live() || used.ws.is_closing() || used.turn.run(&used.ws.read(), |_| ()).is_none() {
        return Err(Error::new("This turn is no longer active"));
    }
    Ok(())
}

impl ToolSource for ChannelTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        // The catalog never lists these two, so a search ranks them as tools of the turn and not by its index.
        if turn.state().more.yes("catalog") {
            return Vec::new();
        }
        {
            let state = ws.read();
            let topic = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.truthy("topicChannel"));
            let in_project = turn.see(&state, |chat| rules::project_of(&state, chat).is_some());
            if !(topic || in_project) || member_turn(ws, turn, &state) {
                return Vec::new();
            }
        }
        let work = self.0.clone();
        let changes = Arc::new(AtomicUsize::new(0));
        let goals = Tool::new(
            "channel_goals",
            "List this channel's goals: what it is for, and which are reached.",
            json!({ "type": "object", "properties": {}, "required": [], "additionalProperties": false }),
            move |used| async move {
                guard(&used)?;
                let reference = here(&used)?;
                let state = used.ws.read();
                let project = find(&state, &reference)?.project;
                let goals =
                    project.as_deref().and_then(|id| state.doc(Docs::Projects, id)).map(|project| project.list("goals").iter().map(shown).collect::<Vec<_>>());
                Ok(Answer::Text(js::stringify(&Value::Array(goals.unwrap_or_default()))))
            },
        );
        let change = Tool::new(
            "channel_goal",
            "Add a goal to this channel, or change one by its id from channel_goals. Give the updatedAt you read, so a change someone else made meanwhile is not lost.",
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "text": { "type": "string" }, "done": { "type": "boolean" }, "updatedAt": { "type": "number" } },
                "required": [],
                "additionalProperties": false,
            }),
            move |used| {
                let (work, changes) = (work.clone(), changes.clone());
                async move {
                    guard(&used)?;
                    if changes.fetch_add(1, Ordering::SeqCst) + 1 > 20 {
                        return Err(Error::new("Change at most 20 goals per reply."));
                    }
                    let reference = here(&used)?;
                    let mut input = Map::new();
                    for (from, to) in [("id", "id"), ("text", "text"), ("done", "done"), ("updatedAt", "base")] {
                        if let Some(value) = used.args.as_object().and_then(|args| args.get(from)) {
                            input.insert(to.to_owned(), value.clone());
                        }
                    }
                    let author = {
                        let state = used.ws.read();
                        let bot = rules::bot(&state, &used.turn.speaking())?;
                        json!({ "kind": "bot", "id": bot.id, "name": bot.name })
                    };
                    let saved = work.save_goal(&used.ws, &reference, &Value::Object(input), author)?;
                    let answer = if saved.truthy("conflict") {
                        let current = saved.at("conflict").at("current");
                        let current = if current.is_null() { Value::Null } else { shown(current) };
                        json!({ "changed": false, "reason": "Someone changed this goal meanwhile. Read it and decide again.", "current": current })
                    } else {
                        shown(&saved)
                    };
                    Ok(Answer::Text(js::stringify(&answer)))
                }
            },
        );
        vec![goals.family("projects"), change.family("projects")]
    }
}
