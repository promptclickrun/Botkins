//! What is read out of chats, and a chat's goal (`chats.search`, `chats.messages`, `chats.export` and `chats.goal` of
//! `control-chats.mjs`).
//!
//! Someone who isn't part of a chat never reads the alerts a bot sent its people, and only the owner manages the goals of
//! the chats that are theirs.

use std::{ops::Range, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms};
use bk_core::{OWNER, rules};
use bk_fleet::parse_scoped_id;
use bk_linkextras::{ChatInput, ExportAlerts, ExportContext, RunInfo, export_options, render, transcript_of};
use bk_state::{Chat, Message, Rows, State};
use regex::Regex;

use crate::{
    api::{Api, Req, bad, coded, text, truth, view, when},
    chat::sent_from,
    chatmore::{Found, There, chat, resolve},
    lookup::bot,
    remote::{Remote, chat_count, chat_working},
};

const ACTIONS: [&str; 5] = ["start", "edit", "pause", "resume", "stop"];

pub fn add(api: &mut Api) {
    api.add("chats.search", search);
    api.add("chats.messages", messages);
    api.add("chats.export", export_chat);
    api.add("chats.goalLook", |req| async move {
        let remote = Remote::of(&req)?;
        let found = resolve(&req, &remote, req.arg(0)).await?;
        goal_view(&req, &found)
    });
    api.add("chats.goal", goal);
}

fn id_of(chat: &Value) -> String {
    chat.text("id").unwrap_or_default().to_owned()
}

/// The chat as the workspace keeps it, or the sentence that says it is gone.
fn record<'a>(state: &'a State, id: &str) -> Result<&'a Chat> {
    state.chat(id).ok_or_else(|| Error::new("This chat no longer exists."))
}

fn as_value<T: serde::Serialize>(item: &T) -> Value {
    serde_json::to_value(item).unwrap_or(Value::Null)
}

/// Messages of every chat that hold the words, best first, as the owner sees them: `(words, { bot?, chat?, limit?, since?, before?, role? })`.
async fn search(req: Req) -> Result<Value> {
    let elsewhere = |host: &str| coded("UNSUPPORTED", format!("Searching chat messages on {host} isn't supported from this terminal yet."));
    if let Some(focused) = Remote::of(&req)?.focused() {
        return Err(elsewhere(&js::string(focused.at("name"))));
    }
    let options = if req.arg(1).is_object() { req.arg(1).clone() } else { json!({}) };
    for key in ["chat", "bot"] {
        if truth(options.at(key)) && parse_scoped_id(js::trim(&js::string(options.at(key)))).is_some() {
            return Err(elsewhere("another computer"));
        }
    }
    let words = text(req.arg(0), 500, "some words to search for")?;
    let mut asked = Map::new();
    let author = if truth(options.at("bot")) {
        let found = bot(&req.ws, options.at("bot"))?;
        req.ws.read().bot(found.text("id").unwrap_or_default()).cloned()
    } else {
        None
    };
    if truth(options.at("chat")) {
        asked.insert("chatId".into(), chat(&req, options.at("chat"))?.at("id").clone());
    }
    if options.at("limit").as_f64().is_some_and(|limit| limit.fract() == 0.0) {
        asked.insert("limit".into(), options.at("limit").clone());
    }
    for key in ["since", "before", "role"] {
        if truth(options.at(key)) {
            asked.insert(key.into(), options.at(key).clone());
        }
    }
    req.ws.store().flush().await?;
    let scope = bk_wiki::search::Scope { bot: author, ..Default::default() };
    let ws = req.ws.clone();
    let found = tokio::task::spawn_blocking(move || bk_wiki::search::search(&ws, &json!(words), &scope, &Value::Object(asked), None, now_ms())).await;
    found.map_err(|_| Error::system("a search ended without an answer"))?.map_err(|error| bad(error.message()))
}

/// The steps and tools of a turn that did something, by name, each once.
fn tools_of(state: &State, chat: &str, run: &Value) -> Vec<Value> {
    let Some(run) = run.as_str().filter(|id| !id.is_empty()).and_then(|id| state.run(id)).filter(|run| run.chat_id == chat) else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    let mut keep = |name: &str| {
        let name = js::trim(name).to_owned();
        if !name.is_empty() && bk_talk::tool_kind::tool_kind(&name).is_some() && !names.contains(&name) {
            names.push(name);
        }
    };
    for step in run.steps.iter() {
        keep(step.name.as_deref().unwrap_or_default());
    }
    if run.steps.iter().all(|step| bk_talk::tool_kind::tool_kind(js::trim(step.name.as_deref().unwrap_or_default())).is_none()) {
        for used in run.extra.get("usedTools").and_then(Value::as_array).into_iter().flatten() {
            keep(&if used.is_null() { String::new() } else { js::string(used) });
        }
    }
    names.into_iter().map(Value::String).collect()
}

/// How far back `chats.messages` looks with the state held. Further back is read from a copy of the
/// rows, with the state let go.
const NEAR: usize = 512;

/// A message as `chats.messages` lists it, or nothing for one it passes over. `hidden` is the chat's
/// routines, for someone who doesn't read the alerts its bots sent their people.
fn listed(message: &Message, hidden: Option<&Value>, role: Option<&str>) -> Option<Value> {
    let mut row = as_value(message);
    if let Some(schedules) = hidden {
        let one = json!({"schedules": schedules, "messages": [row]});
        row = bk_team::filter::without_proactive_alerts(&one, None).list("messages").first()?.clone();
    }
    let said = row.text("role");
    let other = !matches!(said, Some("user" | "assistant")) || role.is_some_and(|role| said != Some(role));
    (!other && !truth(row.at("interim")) && !bk_team::silent_reply::is_silent_message(&row)).then_some(row)
}

/// Adds the wanted messages among these rows, newest first, until there are enough. A row before the
/// last one needed isn't read.
fn look_back(rows: &Rows<Message>, within: Range<usize>, last: usize, kept: &mut Vec<(usize, Value)>, hidden: Option<&Value>, role: Option<&str>) {
    for index in within.rev() {
        if kept.len() >= last {
            return;
        }
        if let Some(row) = rows.get(index).and_then(|message| listed(message, hidden, role)) {
            kept.push((index, row));
        }
    }
}

/// One message as it is shown, with the tools of the turn that wrote a reply.
fn shown_message(state: &State, chat: &str, index: usize, message: &Value) -> Value {
    let mut shown = Map::new();
    shown.insert("index".into(), json!(index));
    shown.insert("role".into(), message.at("role").clone());
    shown.insert("text".into(), if message.at("text").is_null() { json!("") } else { message.at("text").clone() });
    if truth(message.at("time")) {
        shown.insert("time".into(), when(message.at("time")));
    }
    if message.text("role") == Some("assistant") {
        let tools = tools_of(state, chat, message.at("runId"));
        if !tools.is_empty() {
            shown.insert("tools".into(), Value::Array(tools));
        }
    }
    // `router` is how a reply was made ("model-router-v1").
    for key in ["router", "from", "author"] {
        if truth(message.at(key)) {
            shown.insert(key.into(), message.at(key).clone());
        }
    }
    Value::Object(shown)
}

fn part_of(req: &Req, state: &State, id: &str) -> bool {
    req.ws.people(state).in_chat(id, OWNER)
}

/// A chat's latest messages, oldest first: `{ last?: 1 to 100 (10), role?: "user" | "assistant" }`.
async fn messages(req: Req) -> Result<Value> {
    let options = req.options(1);
    let wanted = js::to_number(options.at("last")).floor();
    let last = if wanted.is_finite() && wanted != 0.0 { wanted.clamp(1.0, 100.0) as usize } else { 10 };
    let role = if options.has("role") {
        match options.text("role") {
            Some(role @ ("user" | "assistant")) => Some(role.to_owned()),
            _ => return Err(bad("A role is user or assistant.")),
        }
    } else {
        None
    };
    let remote = Remote::of(&req)?;
    let id = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let (count, messages) = remote.messages(there.entry.id(), &there.raw, last, role.as_deref()).await?;
            return Ok(view([
                ("chatId", Some(json!(there.id))),
                ("hostId", Some(json!(there.entry.id()))),
                ("hostName", Some(there.entry.host.at("name").clone())),
                ("title", there.chat.get("title").cloned()),
                ("working", Some(json!(chat_working(&there.entry.snapshot, &there.raw)))),
                ("count", Some(count)),
                ("messages", Some(Value::Array(messages))),
            ]));
        }
        Found::Here(found) => id_of(&found),
    };
    let working = req.ws.active.has(&id);
    let role = role.as_deref();
    let mut kept = Vec::new();
    let (count, title, hidden, earlier) = {
        let state = req.ws.read();
        let found = record(&state, &id)?;
        let hidden = (!part_of(&req, &state, &id)).then(|| found.field("schedules"));
        let near = found.messages.len().saturating_sub(NEAR);
        look_back(&found.messages, near..found.messages.len(), last, &mut kept, hidden.as_ref(), role);
        let earlier = (kept.len() < last && near > 0).then(|| (found.messages.clone(), near));
        (found.messages.len(), found.field("title"), hidden, earlier)
    };
    if let Some((rows, near)) = earlier {
        look_back(&rows, 0..near, last, &mut kept, hidden.as_ref(), role);
    }
    let state = req.ws.read();
    let messages: Vec<Value> = kept.iter().rev().map(|(index, message)| shown_message(&state, &id, *index, message)).collect();
    let mut out = Map::new();
    out.insert("chatId".into(), json!(id));
    if !title.is_null() {
        out.insert("title".into(), title);
    }
    out.insert("working".into(), json!(working));
    out.insert("count".into(), json!(count));
    out.insert("messages".into(), Value::Array(messages));
    Ok(Value::Object(out))
}

/// A chat's transcript ("chat-export-v1"): `{ name, format, text, transcript }`, from `{ format?, fork?, includeTools?, timeZone? }`.
async fn export_chat(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let id = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => return export_there(&req, &remote, &there).await,
        Found::Here(found) => id_of(&found),
    };
    let team = req.ws.team();
    let state = req.ws.read();
    let written = || -> Result<Value> {
        let found = record(&state, &id)?;
        if truth(&found.field("temporary")) || truth(&found.field("helper")) {
            return Err(Error::new("This chat no longer exists."));
        }
        let checked = export_options(req.options(1))?;
        let routine = found.schedules.iter().flatten().any(|entry| truth(entry.at("proactive")));
        let bot_name = |id: &str| state.bot(id).map(|bot| bot.name.clone()).unwrap_or_default();
        let person_name = |id: &str| bk_core::people::person_name(&team, id);
        let runs = state.runs().iter().filter(|run| run.chat_id == id).filter_map(|run| {
            let mut whole = as_value(run);
            if let Some(map) = whole.as_object_mut() {
                map.insert("steps".into(), run.steps.iter().map(as_value).collect());
            }
            RunInfo::from_value(&whole)
        });
        let context = ExportContext {
            bot_name: &bot_name,
            person_name: &person_name,
            runs: runs.collect(),
            time_zone: checked.time_zone.as_deref(),
            include_tools: checked.include_tools,
            fork: checked.fork.as_deref(),
            now: now_ms() as f64,
            hide_alerts: (!part_of(&req, &state, &id)).then_some(ExportAlerts { routine }),
        };
        let chat = ChatInput::of(found);
        let (head, words) = render(&chat, &context, &checked.format)?;
        let transcript = transcript_of(&chat, &context)?;
        Ok(json!({"name": head.name, "format": checked.format, "text": words, "transcript": transcript}))
    };
    written().map_err(|error| bad(error.message()))
}

/// Whether a chat can have a goal: the owner's own, and not one that runs a task, a routine or a channel.
fn supports_goal(chat: &Chat) -> bool {
    let special = ["temporary", "channel", "isolated", "helper", "hostDispatch"].iter().any(|key| truth(&chat.field(key)));
    let own = chat.person() == OWNER && !truth(&chat.field("taskId")) && !truth(&chat.field("workflowId")) && !rules::is_routine_chat(chat);
    !special && own && (!rules::is_group(chat) || chat.field("projectChat") == json!(true))
}

/// A transcript of a chat of another computer, which writes it.
async fn export_there(req: &Req, remote: &Remote<'_>, there: &There) -> Result<Value> {
    static UNAVAILABLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)not connected|can't be reached|offline|no longer knows|doesn't support").expect("a fixed pattern"));
    let options = if req.has(1) { req.arg(1).clone() } else { json!({}) };
    let file = remote.call(there.entry.id(), "exportChatText", vec![json!(there.raw), options.clone()]).await.map_err(|error| {
        if error.code().is_some() {
            return error;
        }
        coded(if UNAVAILABLE.is_match(error.message()) { "UNAVAILABLE" } else { "BAD_ARGUMENT" }, error.message())
    })?;
    let format = if options.at("format").is_null() { json!("md") } else { options.at("format").clone() };
    let bot = there.entry.bot_name(there.chat.at("botId"));
    let transcript = view([
        ("id", Some(json!(there.id))),
        ("title", there.chat.get("title").cloned()),
        ("bot", Some(if bot.is_null() { json!("") } else { bot })),
        ("hostId", Some(json!(there.entry.id()))),
        ("hostName", Some(there.entry.host.at("name").clone())),
        ("count", Some(json!(chat_count(&there.chat)))),
        ("format", Some(format.clone())),
        ("text", file.get("text").cloned()),
    ]);
    Ok(view([("name", file.get("name").cloned()), ("format", Some(format)), ("text", file.get("text").cloned()), ("transcript", Some(transcript))]))
}

/// A chat's goal as `chats.goalLook` says it.
fn goal_shown(goal: &Value) -> Value {
    if !truth(goal) {
        return Value::Null;
    }
    let mut shown = Map::new();
    for key in ["id", "revision", "title", "description", "links", "status", "reason"] {
        if goal.has(key) {
            shown.insert(key.into(), goal.at(key).clone());
        }
    }
    Value::Object(shown)
}

fn goal_view(req: &Req, found: &Found) -> Result<Value> {
    let owners = || coded("FORBIDDEN", "Only the owner can manage goals in their own chats.");
    let id = match found {
        Found::There(there) => {
            if there.entry.host.truthy("member") {
                return Err(owners());
            }
            if !there.entry.host.list("capabilities").iter().any(|held| held.as_str() == Some("chat-goal-v1")) {
                return Err(coded("UNSUPPORTED", format!("Update {} to do this from here.", there.entry.name())));
            }
            return Ok(view([
                ("id", Some(json!(there.id))),
                ("title", there.chat.get("title").cloned()),
                ("hostId", Some(json!(there.entry.id()))),
                ("canGoal", Some(json!(there.chat.yes("canGoal")))),
                ("chatGoal", Some(goal_shown(there.chat.at("chatGoal")))),
            ]));
        }
        Found::Here(chat) => id_of(chat),
    };
    let state = req.ws.read();
    let found = record(&state, &id)?;
    if !part_of(req, &state, &id) {
        return Err(owners());
    }
    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    if !found.field("title").is_null() {
        out.insert("title".into(), found.field("title"));
    }
    out.insert("hostId".into(), json!("local"));
    out.insert("canGoal".into(), json!(supports_goal(found)));
    out.insert("chatGoal".into(), goal_shown(&found.field("chatGoal")));
    Ok(Value::Object(out))
}

/// A link a goal may carry: HTTP or HTTPS, with no name or password in it.
fn good_link(link: &str) -> bool {
    url::Url::parse(link).is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none())
}

/// Starts, changes, pauses, resumes or stops a chat's goal: `(chat, hostId, { action, expected?, title?, … }, mark)`.
/// The caller gives what it looked at, so a goal that changed since is left alone.
async fn goal(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    if sent_from(&req, &Value::Null)?.is_some() {
        return Err(coded("FORBIDDEN", "An agent identity cannot change a chat goal."));
    }
    let current = goal_view(&req, &found)?;
    let goal = current.at("chatGoal");
    let change = req.arg(2);
    if req.arg(0) != current.at("id")
        || req.arg(1) != current.at("hostId")
        || change.get("expected") != goal.get("revision")
        || (truth(goal) && !truth(goal.at("revision")))
    {
        return Err(coded("STALE", "The chat or goal changed. Check it and try again."));
    }
    if !truth(current.at("canGoal")) {
        return Err(coded("UNSUPPORTED", "This chat doesn't support goals."));
    }
    let Some(action) = change.text("action").filter(|action| ACTIONS.contains(action)) else {
        return Err(bad("Choose start, edit, pause, resume or stop."));
    };
    if action == "start" && truth(goal) && goal.text("status") != Some("complete") {
        return Err(bad("This chat already has a goal. Edit or stop it first."));
    }
    if action != "start" && !truth(goal) {
        return Err(bad("This chat has no goal."));
    }
    if action == "stop" && !req.agreed(3) {
        return Err(coded("NEEDS_YES", "Stopping a chat goal needs a yes."));
    }
    let mut request = Map::new();
    request.insert("action".into(), json!(action));
    if truth(goal) && goal.has("revision") {
        request.insert("expected".into(), goal.at("revision").clone());
    }
    if action == "start" || action == "edit" {
        let title = change.text("title").map(js::trim).filter(|title| !title.is_empty());
        let links = change.get("links").and_then(Value::as_array).filter(|links| links.iter().all(Value::is_string));
        let (Some(title), Some(description), Some(links)) = (title, change.text("description"), links) else {
            return Err(bad("Give a goal title, description and list of links."));
        };
        if !links.iter().filter_map(Value::as_str).all(good_link) {
            return Err(bad("Use an HTTP or HTTPS link without credentials."));
        }
        request.insert("title".into(), json!(title));
        request.insert("description".into(), json!(js::trim(description)));
        request.insert("links".into(), Value::Array(links.clone()));
    }
    match &found {
        Found::There(there) => remote.call(there.entry.id(), "changeChatGoal", vec![json!(there.raw), Value::Object(request)]).await?,
        Found::Here(_) => req.handler("changeChatGoal", vec![req.arg(0).clone(), Value::Object(request)]).await?,
    };
    Ok(json!({"id": req.arg(0), "hostId": req.arg(1), "action": action, "accepted": true}))
}
