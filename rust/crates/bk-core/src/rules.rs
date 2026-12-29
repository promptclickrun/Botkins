//! Facts about a chat that many features go by: what kind of chat it is, which bots answer in it,
//! its project and folder, and whether its bots may use that project.
//!
//! Follows access.mjs, groups.mjs, link/main-chat.mjs, link/project-folders.mjs and the first
//! questions projects.mjs answers.

use std::path::{Path, PathBuf};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms, refuse, uuid};
use bk_state::{Bot, Chat, Docs, Message, Run, State};

pub use crate::people::{is_routine_chat, is_unread, mark_interrupted, mark_read};
use crate::{OWNER, Sender};

/// A chat of two to six bots, a channel about one topic, or a project's own chat, whose members are the
/// bots the person has picked there. All keep a session for each member.
pub fn is_group(chat: &Chat) -> bool {
    let least = if chat.extra.truthy("topicChannel") { 1 } else { 2 };
    chat.extra.yes("projectChat") || chat.bot_ids.as_ref().is_some_and(|bots| bots.len() >= least)
}

/// A channel's own conversation: a topic channel's or a project's, in the chat itself or in one member's view of it. What a bot knows
/// from its private chats, its memory and what it learned about the person among it, stays out of it, whoever is in it.
pub fn is_channel_chat(chat: &Chat) -> bool {
    // `inTopicChannel` marks a member's view. It isn't `topicChannel` itself, which also says whose default model the chat runs on.
    ["topicChannel", "inTopicChannel", "projectChat"].iter().any(|key| chat.extra.truthy(key))
}

/// A topic channel was edited, by any route: the project it grew into keeps the same name and description.
pub fn channel_synced(state: &mut State, chat_id: &str) {
    let Some(chat) = state.chat(chat_id) else { return };
    let (name, description) = (chat.title.clone(), chat.extra.at("topicChannel").at("purpose").clone());
    let held = state.docs(Docs::Projects).iter().find(|project| project.at("channel").text("chatId") == Some(chat_id));
    let Some(id) = held.and_then(|project| project.text("id")).map(str::to_owned) else { return };
    if let Some(project) = state.doc_mut(Docs::Projects, &id) {
        if let Some(name) = name {
            project.put("name", name);
        }
        project.put("description", description);
    }
}

/// A chat's Connect card as clients are sent it ("connect-dismiss-v1"). An app from before that would offer Connect again for a state it
/// doesn't know. So a card that the person dismissed or its bot took back goes out as "unavailable", which every app draws as its note
/// with no button, and `closed` holds the real state. Follows `connectPart` of link/parts.mjs.
pub fn connect_part(card: &Value) -> Value {
    let mut shown = card.clone();
    shown.drop_field("told");
    if let Some(state) = card.text("status").filter(|state| ["dismissed", "withdrawn"].contains(state)) {
        shown.put("status", "unavailable");
        shown.put("closed", state);
    }
    shown
}

/// The session of one member of a group chat. A bot that came to a channel later has one of its own.
pub fn member_session(chat: &Chat, bot: &str) -> String {
    let own = || chat.extra.at("members").at(bot).filled("sessionId");
    match own().filter(|_| chat.extra.truthy("topicChannel")) {
        Some(own) => own.to_owned(),
        None => format!("{}-{bot}", chat.id),
    }
}

/// The project a chat belongs to: its own, or its panel's.
pub fn project_of<'a>(state: &'a State, chat: &Chat) -> Option<&'a Value> {
    let panel = || chat.panel_id.as_deref().and_then(|id| state.doc(Docs::Panels, id)).and_then(|panel| panel.text("projectId"));
    let id = chat.project_id.as_deref().or_else(panel).filter(|id| !id.is_empty())?;
    state.doc(Docs::Projects, id)
}

fn is_folder(path: &str) -> bool {
    !path.is_empty() && Path::new(path).is_dir()
}

/// The folder a chat works in: its job's worktree, its task's, one of the project's folders, or the
/// project's first.
pub fn folder_in(project: Option<&Value>, chat: &Chat) -> Option<PathBuf> {
    let there = |path: Option<&str>| path.filter(|path| is_folder(path)).map(PathBuf::from);
    let job = chat.extra.at("job");
    if job.text("where") == Some("worktree")
        && job.text("state") == Some("open")
        && let Some(path) = there(job.text("path"))
    {
        return Some(path);
    }
    if let Some(path) = there(chat.extra.at("worktree").text("path")) {
        return Some(path);
    }
    let project = project?;
    let chosen = chat.extra.text("folder").filter(|folder| project.texts("folders").contains(folder));
    there(chosen).or_else(|| there(project.text("folder")))
}

/// The folder of a chat with one bot. A group chat has none of its own.
pub fn folder_for(state: &State, chat: &Chat) -> Option<PathBuf> {
    if is_group(chat) || chat.extra.truthy("group") {
        return None;
    }
    folder_in(chat.project_id.as_deref().and_then(|id| state.doc(Docs::Projects, id)), chat)
}

/// A bot, or the sentence that says there is none.
pub fn bot<'a>(state: &'a State, id: &str) -> Result<&'a Bot> {
    state.bot(id).ok_or_else(|| Error::new("Unknown bot"))
}

/// A chat, or the sentence that says there is none.
pub fn chat<'a>(state: &'a State, id: &str) -> Result<&'a Chat> {
    state.chat(id).ok_or_else(|| Error::new("Unknown chat"))
}

/// The place from which on a chat's messages can belong to something that began at this time. It is
/// looked for from the end, so that a long history isn't read.
pub fn place_since(chat: &Chat, began: i64) -> usize {
    /// A spoken line is there some time before the turn that answers it begins.
    const BEFORE: i64 = 10 * 60_000;
    /// A clock that was set back makes a message look older than it is.
    const OLDER: usize = 4;
    let (mut from, mut older) = (chat.messages.len(), 0);
    for (at, message) in chat.messages.iter().enumerate().rev() {
        if message.time.is_some_and(|time| time < began - BEFORE) {
            older += 1;
            if older > OLDER {
                break;
            }
        } else {
            older = 0;
            from = at;
        }
    }
    from
}

/// Where the message is that a run answers, when it has one.
pub fn message_of_run(chat: &Chat, run: &Run) -> Option<usize> {
    let from = place_since(chat, run.time);
    let own = |message: &Message| message.role == "user" && message.run_id.as_deref() == Some(&run.id);
    chat.messages.since(from).position(own).map(|offset| from + offset)
}

/// Where a run's answer is: the last thing it said that stays, not an interim line. It is found by the run, whatever the
/// clock said, and without reading the history around it, also when the run said nothing.
pub fn answer_of_run(chat: &Chat, run: &str) -> Option<usize> {
    chat.messages.rposition_filed(run, |message| message.run_id.as_deref() == Some(run) && message.role == "assistant" && message.interim != Some(true))
}

/// The last answer, including any adjacent parts finalized together. An older
/// transcript without a group retains its original single-message meaning.
pub struct RunAnswer {
    pub first: usize,
    pub text: String,
    pub has_card: bool,
}

pub fn run_answer(chat: &Chat, run: &str) -> Option<RunAnswer> {
    answer_at(chat, answer_of_run(chat, run)?)
}

/// Start from the particular message chosen by the caller (e.g. Copy Reply).
pub fn answer_at(chat: &Chat, last: usize) -> Option<RunAnswer> {
    let first = answer_start(chat, last)?;
    let mut has_card = false;
    let mut text = String::new();
    for part in chat.messages.range(first, last + 1) {
        has_card |= part.extra.truthy("actionCard") || !part.extra.list("a2uiSurfaces").is_empty();
        if !part.words().is_empty() {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(part.words());
        }
    }
    Some(RunAnswer { first, text, has_card })
}

/// Walk only the adjacent parts of the same speaker's answer.
pub fn answer_start(chat: &Chat, last: usize) -> Option<usize> {
    let end = chat.messages.get(last)?;
    let mut first = last;
    if end.run_id.is_some()
        && end.role == "assistant"
        && end.interim != Some(true)
        && let Some(group) = end.extra.filled("answerGroup")
    {
        while first > 0
            && chat.messages.get(first - 1).is_some_and(|m| {
                m.role == "assistant"
                    && m.interim != Some(true)
                    && m.run_id == end.run_id
                    && m.bot_id == end.bot_id
                    && m.extra.filled("answerGroup") == Some(group)
            })
        {
            first -= 1;
        }
    }
    Some(first)
}

/// The bots that answer in a chat.
pub fn bots_of<'a>(state: &'a State, chat: &Chat) -> Result<Vec<&'a Bot>> {
    if is_group(chat) {
        return chat.bot_ids.iter().flatten().map(|id| bot(state, id)).collect();
    }
    Ok(vec![bot(state, &chat.bot_id)?])
}

/// A bot's grant, filled in for a bot from before there were grants.
pub fn bot_access(bot: &Bot) -> Value {
    let access = bot.extra.at("access");
    json!({"all": access.yes("all"), "projects": access.list("projects")})
}

/// Whether every bot may use every project.
pub fn all_access(state: &State) -> bool {
    !state.settings().at("access").no("allBots")
}

pub fn can_use_project(state: &State, bot: &Bot, project: &Value) -> bool {
    let access = bot.extra.at("access");
    all_access(state) || access.yes("all") || project.text("id").is_some_and(|id| access.texts("projects").contains(&id))
}

/// Why a bot can't use a project, or nothing when it can.
pub fn project_refusal(state: &State, bot: &Bot, project: Option<&Value>) -> Option<String> {
    let Some(project) = project else { return Some("This project no longer exists.".into()) };
    if can_use_project(state, bot, project) {
        return None;
    }
    Some(format!(
        "{name} doesn't have access to the project “{}”. Give access in Edit bot › Channel access, or turn on access for all bots in Settings › Bot access.",
        project.text("name").unwrap_or_default(),
        name = bot.name,
    ))
}

/// Refuses when a bot that answers in this chat can't use the chat's project.
pub fn assert_access<'a>(state: &State, chat: &Chat, bots: impl IntoIterator<Item = &'a Bot>) -> Result<()> {
    let Some(project) = project_of(state, chat) else { return Ok(()) };
    match bots.into_iter().find_map(|bot| project_refusal(state, bot, Some(project))) {
        Some(refusal) => Err(Error::new(refusal)),
        None => Ok(()),
    }
}

/// Checks a grant from the app: known projects only.
pub fn access_field(state: &State, value: &Value) -> Result<Value> {
    if !value.is_object() || !(value.at("all").is_null() || value.at("all").is_boolean()) {
        refuse!("Invalid access");
    }
    let projects = match value.at("projects") {
        Value::Null => Vec::new(),
        Value::Array(list) if list.len() <= 1000 => {
            let mut held: Vec<Value> = Vec::new();
            for id in list {
                if !held.contains(id) {
                    held.push(id.clone());
                }
            }
            if held.iter().any(|id| id.as_str().is_none_or(|id| state.doc(Docs::Projects, id).is_none())) {
                refuse!("Unknown project");
            }
            held
        }
        _ => refuse!("Invalid projects"),
    };
    Ok(json!({"all": value.yes("all"), "projects": projects}))
}

/// A person's Main chat with a bot.
pub fn main_chat<'a>(state: &'a State, bot: &str, person: &str) -> Option<&'a Chat> {
    state.chats().iter().find(|chat| chat.is_main() && chat.bot_id == bot && chat.person() == person)
}

/// A new Main chat, not yet in the state.
pub fn new_main_chat(bot: &str, person: &str) -> Chat {
    Chat {
        id: uuid(),
        bot_id: bot.into(),
        created_by: (person != OWNER).then(|| person.into()),
        main: Some(true),
        title: Some("Main chat".into()),
        time: 0,
        created_at: Some(now_ms()),
        established: Some(false),
        ..Chat::default()
    }
}

/// How freely a chat's bot acts in a turn of `sender`: the chat's own level, its Main chat's for a
/// proactive check of the person's, else the default. In a chat from an outside channel only the
/// person's own message gets all of it, on the "standard" tool profile; anybody else's gets no more
/// than "read".
pub fn approval(state: &State, chat: &Chat, sender: &Sender, channel_profile: impl FnOnce(&Chat) -> &'static str) -> String {
    let own = |chat: &Chat| chat.approval.clone();
    let proactive = chat.schedules.iter().flatten().any(|entry| entry.truthy("routine") && entry.truthy("proactive"));
    let main = || if proactive { main_chat(state, &chat.bot_id, chat.person()).and_then(own) } else { None };
    let level = own(chat).or_else(main).or_else(|| state.settings().text("approval").map(str::to_owned)).unwrap_or_default();
    if !chat.extra.truthy("channel") {
        return level;
    }
    if channel_profile(chat) != "restricted" && (sender.channel_owner || level == "read") { level } else { "ask".into() }
}

/// Text from the app that has to be there, trimmed: `Invalid name` when it isn't, or is too long.
pub fn text_field(value: &Value, max: usize, label: &str) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => refuse!("Invalid {label}"),
    }
}
