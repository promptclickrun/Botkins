//! Chats, runs and the requests that wait (`chat.*`, `runs.list`, `interactions.list` of `control.mjs`),
//! on this computer and, through [`Remote`], on the person's others.

use std::{collections::HashSet, slice};

use bk_base::{Json, Result, Value, js, json};
use bk_core::Scripts;
use bk_fleet::{parse_scoped_id, scope_id};

use crate::{
    api::{Api, Req, coded, text, truth, typed, view, when_set},
    lookup::{bot, bots, chat_head},
    remote::{Entry, Outgoing, Remote, chat_count, chat_working},
    service::identity,
};

const SILENT: &str = "[SILENT]";

fn is_silent(message: &Value) -> bool {
    message.text("role") == Some("assistant") && message.text("text").is_some_and(|text| js::trim(text) == SILENT)
}

/// Whether a request is a permission that an outside agent's turn asked for.
fn external_permission(req: &Req, request: &Value) -> bool {
    if request.text("kind") != Some("permission") {
        return false;
    }
    let Some(turn) = request.text("chatId").and_then(|id| req.ws.active.get(id)) else { return false };
    turn.sender.agent().is_some()
}

/// The fingerprint of a chat view that `chat.read` waits on (`chatViewMark`).
pub(crate) fn mark(view: &Value) -> String {
    let stream = view.text("stream").map_or(0, js::len);
    let count = js::string(view.at("count"));
    let messages = view.at("messages").as_array().map_or(0, Vec::len);
    let part = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
    [
        stream.to_string(),
        count,
        messages.to_string(),
        js::string(view.at("working")),
        part(view.at("compaction").at("status")),
        part(view.at("compaction").at("startedAt")),
        part(view.at("request").at("id")),
        part(view.at("run").at("id")),
        part(view.at("run").at("status")),
    ]
    .join(":")
}

/// A chat as `chat.read` shows it (`chatView`).
fn chat_view(req: &Req, id: &str, after: &Value) -> Result<Value> {
    let (chat_id, total, messages, run) = {
        let state = req.ws.read();
        let Some(found) = state.chat(id) else { return Err(bk_base::Error::new("Unknown chat")) };
        // `after = 0` of the JavaScript: nothing given is 0 (a JSON null is not nothing: it reads as 0 too).
        let from = js::to_number(after);
        // Nothing before the first one asked for is read.
        let count = found.messages.len();
        let start = if from.is_nan() { count } else { from.ceil().clamp(0.0, count as f64) as usize };
        let messages: Vec<Value> = found
            .messages
            .since(start)
            .enumerate()
            .map(|(offset, message)| (start + offset, Value::Object(bk_state::Doc::to_map(message))))
            .filter(|(_, message)| !message.yes("interim") && !is_silent(message))
            .map(|(index, message)| {
                view([
                    ("index", Some(json!(index))),
                    ("role", Some(message.at("role").clone())),
                    ("text", Some(json!(message.text("text").unwrap_or("")))),
                    ("from", when_set(message.at("from"))),
                    ("interim", None),
                ])
            })
            .collect();
        let (chat_main, active_fork) = (found.is_main(), found.field("activeFork"));
        let run = state
            .runs()
            .iter()
            .find(|run| run.chat_id == found.id && (!chat_main || run.field("forkId") == active_fork))
            .map(|run| Value::Object(bk_state::Doc::to_map(run)))
            .unwrap_or(Value::Null);
        (found.id.clone(), found.messages.len(), messages, run)
    };
    let task = req.ws.active.get(&chat_id);
    let compaction = req.terminal.compaction(&chat_id).map(|entry| {
        view([
            ("status", Some(entry.at("status").clone())),
            ("startedAt", Some(entry.at("startedAt").clone())),
            ("finishedAt", entry.get("finishedAt").cloned()),
            ("error", when_set(entry.at("error"))),
        ])
    });
    // The CLI follows a send from just after its user row. It may answer
    // (including deny) a card automatically. A delegated worker can outlive
    // that send, so only its original prompt can pick up its card this way.
    // A full chat read and interactions.list still show every open request.
    let prompt = (js::to_number(after).ceil() as usize).checked_sub(1);
    let request = req.ws.asks.views_in_chat(&chat_id).into_iter().find_map(|(entry, owner)| {
        if entry.has("worker") && !bk_core::Asks::visible_to_chat(&req.ws, &req.ws.read(), &entry, owner.as_ref()) {
            return None;
        }
        if let (Some(index), Some(owner)) = (prompt, owner)
            && let Some(child) = owner.child_id.as_deref()
        {
            let state = req.ws.read();
            let delegated =
                state.run(&owner.run_id).is_some_and(|run| run.extra.list("teamwork").iter().any(|job| job.yes("delegated") && job.text("id") == Some(child)));
            if delegated
                && !state
                    .chat(&chat_id)
                    .and_then(|chat| chat.messages.get(index))
                    .is_some_and(|row| row.role == "user" && row.run_id.as_deref() == Some(owner.run_id.as_str()))
            {
                return None;
            }
        }
        Some(entry)
    });
    let (stream, intent) = match &task {
        Some(task) => {
            let state = task.state();
            (state.live.stream.clone(), state.intent.clone())
        }
        None => (String::new(), String::new()),
    };
    let stream = bk_talk::silent_reply::visible_stream(&stream).into_owned();
    let request_view = request.as_ref().map(|request| {
        let private = request.has("worker") && app_only(request);
        let held = !private && (request.yes("dispatch") || request.yes("review"));
        view([
            ("id", Some(request.at("id").clone())),
            ("kind", Some(request.at("kind").clone())),
            ("title", Some(if private { json!("Open in Botkins") } else { request.at("title").clone() })),
            ("group", when_set(request.at("group")).filter(|_| !private)),
            ("worker", request.get("worker").cloned()),
            ("appOnly", private.then(|| json!(true))),
            ("choices", request.get("choices").filter(|_| request.has("worker") && !app_only(request)).cloned()),
            ("freeform", request.get("freeform").filter(|_| request.has("worker")).cloned()),
            ("preview", request.get("preview").filter(|_| request.has("worker") && !app_only(request)).cloned()),
            ("external", external_permission(req, request).then(|| json!(true))),
            ("dispatch", when_set(request.at("dispatch")).map(|_| json!(true))),
            ("review", when_set(request.at("review")).map(|_| json!(true))),
            ("detail", held.then(|| request.at("detail").clone())),
            ("label", held.then(|| request.at("label").clone())),
        ])
    });
    let compacting = compaction.as_ref().is_some_and(|entry| entry.text("status") == Some("compacting"));
    Ok(view([
        ("chatId", Some(json!(chat_id))),
        ("working", Some(json!(task.is_some() || compacting))),
        ("stream", Some(json!(stream))),
        // A live view can replace a draft. A terminal pipe cannot retract it once written.
        ("provisional", (!stream.is_empty()).then(|| json!(true))),
        ("intent", Some(intent).filter(|intent| !intent.is_empty()).map(|intent| json!(intent))),
        ("compaction", compaction),
        ("messages", Some(Value::Array(messages))),
        ("count", Some(json!(total))),
        ("request", request_view),
        ("run", Some(run)),
    ]))
}

/// Who this command line sends as: an agent outside Botkins, or nobody (the person). Never taken from the caller.
pub fn sent_from(req: &Req, given: &Value) -> Result<Option<Value>> {
    if given.get("noIdentity") == Some(&json!(true)) && given.is_object() {
        return Ok(None);
    }
    let Some(known) = identity(&req.terminal).get()? else { return Ok(None) };
    let host = req.terminal.host_name();
    let bots = bots(&req.ws);
    let team = req.ws.team();
    let raw = crate::identity::external_agent_from(&known, host.as_deref()).unwrap_or(Value::Null);
    match crate::identity::agent_from(&raw, &bots, &team) {
        Some(from) => Ok(Some(from)),
        None => Err(coded(
            "IDENTITY_INVALID",
            "The agent identity is invalid or its id is already in use. Nothing was sent. Use --no-identity to send as yourself.",
        )),
    }
}

pub(crate) fn script_in(req: &Req, chat_id: &str, message: &Value) -> Option<Value> {
    let message = message.as_str()?;
    let scripts = req.ws.get::<dyn Scripts>()?;
    let state = req.ws.read();
    let chat = state.chat(chat_id)?;
    scripts.command_in(&state, chat, message)
}

async fn send(req: Req) -> Result<Value> {
    let (chat_id, message, given) = (req.arg(0), req.arg(1), req.arg(2));
    // Read before the chat is looked up, so a refusal about who sent it comes first.
    let from = sent_from(&req, given)?;
    let remote = Remote::of(&req)?;
    if let Some(target) = remote.target(chat_id).await? {
        let existing = target.entry.chat(&target.raw_id);
        let before = existing.map_or(0, chat_count);
        let body = text(message, 200_000, "a message")?;
        // Fails closed: a host that doesn't keep an agent's mark would show this message as the owner's.
        let keeps = target.entry.host.list("capabilities").iter().any(|held| held.as_str() == Some(bk_methods::methods::AGENT_SENDER_CAPABILITY));
        if from.is_some() && !keeps {
            return Err(coded(
                "IDENTITY_UNSUPPORTED",
                format!(
                    "{} runs an older Botkins that doesn't keep an agent identity on a message, so this one would land as the owner's. Nothing was sent. Update Botkins there, or send it with --no-identity to send it as yourself.",
                    target.entry.name()
                ),
            ));
        }
        let id = Remote::new_message_id();
        remote.follow(&target.host_id, &target.raw_id);
        let options = view([("delivery", Some(json!("queue"))), ("clientMessageId", Some(json!(id))), ("from", from.clone())]);
        remote.call(&target.host_id, "send", vec![json!(target.raw_id), json!(body), options]).await?;
        let main = existing.is_some_and(|chat| chat.yes("main"));
        remote.record_send(&target, Outgoing { id: &id, text: &body, before, main, from: from.is_some() });
        return Ok(view([("chatId", Some(json!(target.chat_id))), ("after", Some(json!(before))), ("clientMessageId", Some(json!(id))), ("from", from)]));
    }
    let found = chat_head(&req.ws, &js::string(chat_id))?;
    let id = found.at("id").clone();
    let chat_id = found.text("id").unwrap_or("");
    let before = req.ws.read().chat(chat_id).map_or(0, |chat| chat.messages.len());
    let script = script_in(&req, chat_id, message);
    if let (Some(script), Some(from)) = (&script, &from) {
        return Err(coded(
            "IDENTITY_SCRIPT_COMMAND",
            format!(
                "/{} is a script command, and this message would go out as {}, the agent identity set here. A message from an agent never runs a script on this computer, so nothing was sent. To run it as yourself, send it again with --no-identity (or give `{{ \"noIdentity\": true }}` as the last argument). To say the words to the bot instead, put something before the slash.",
                js::string(script.at("name")),
                js::string(from.at("name"))
            ),
        ));
    }
    if let Some(script) = &script
        && !req.agreed(2)
    {
        let via = script.text("via").filter(|via| !via.is_empty());
        return Err(coded(
            "NEEDS_YES",
            format!(
                "/{} is a script command{}: it runs a script on this computer with the words after its name. Show the person the command and its words, and give `{{ \"agreed\": true }}` as the last argument (on the command line, `botkins chat` asks at a terminal, or takes --yes).",
                js::string(script.at("name")),
                via.map(|via| format!(", and /{via} would run it again and again")).unwrap_or_default()
            ),
        ));
    }
    let hook_chain = given.text("hookChain").filter(|chain| js::len(chain) <= 64).map(str::to_owned);
    let body = text(message, 200_000, "a message")?;
    let options = view([
        ("delivery", Some(json!("queue"))),
        ("allowScript", script.as_ref().map(|_| json!(true))),
        ("from", from.clone()),
        ("hookChain", hook_chain.map(|chain| json!(chain))),
    ]);
    req.handler("send", vec![id.clone(), json!(body), options]).await?;
    Ok(view([("chatId", Some(id)), ("after", Some(json!(before))), ("from", from)]))
}

async fn read(req: Req) -> Result<Value> {
    let chat_id = req.arg(0);
    let remote = Remote::of(&req)?;
    if let Some(target) = remote.target(chat_id).await? {
        return remote.read(&target.host_id, &target.raw_id, req.options(1), target.entry.scoped).await;
    }
    let id = js::string(chat_id);
    let options = req.options(1).clone();
    let after = options.at("after").clone();
    let mut shown = chat_view(&req, &id, &after)?;
    if truth(options.at("wait"))
        && let Some(seen) = options.text("seen")
    {
        let until = tokio::time::Instant::now() + crate::control::WAIT;
        let mut revision = req.counter.revision();
        while mark(&shown) == seen && tokio::time::Instant::now() < until && !req.cancel.is_cancelled() {
            let remaining = until.saturating_duration_since(tokio::time::Instant::now()).max(std::time::Duration::from_millis(1));
            revision = req.counter.wait_for_change(revision, remaining, &req.cancel).await;
            shown = chat_view(&req, &id, &after)?;
        }
    }
    let seen = mark(&shown);
    if let Some(map) = shown.as_object_mut() {
        map.insert("seen".into(), json!(seen));
    }
    Ok(shown)
}

/// A run as `runs.list` shows it, of a chat of this computer or (with its host) of another.
fn run_row(run: &Value, id: &Value, chat: &Value, bot: Value, host: Option<(&str, &Value)>) -> Value {
    let time = run.number("time").filter(|time| *time != 0.0).map_or(Value::Null, |time| json!(bk_base::time::iso(time as i64)));
    view([
        ("id", Some(id.clone())),
        ("chatId", Some(chat.clone())),
        ("title", run.get("title").cloned()),
        ("status", run.get("status").cloned()),
        ("detail", run.truthy("detail").then(|| json!(js::head(&js::string(run.at("detail")), 300)))),
        ("time", Some(time)),
        ("bot", Some(bot)),
        ("routine", (!run.at("scheduleId").is_null()).then(|| json!(true))),
        ("hostId", host.map(|(id, _)| json!(id))),
        ("hostName", host.map(|(_, name)| name.clone())),
    ])
}

/// The newest runs of another computer.
fn runs_there(entry: &Entry, cap: usize) -> impl Iterator<Item = (f64, Value)> {
    entry.snapshot.list("runs").iter().take(cap).map(move |run| {
        let bot = entry.chat(run.text("chatId").unwrap_or("")).map_or(Value::Null, |chat| entry.bot_name(chat.at("botId")));
        let row = run_row(run, &entry.scope(run.at("id")), &entry.scope(run.at("chatId")), bot, Some((entry.id(), entry.host.at("name"))));
        (run.number("time").unwrap_or(0.0), row)
    })
}

async fn runs(req: Req) -> Result<Value> {
    let asked = if req.has(0) { js::to_number(req.arg(0)) } else { 20.0 };
    let cap = if asked.is_nan() || asked == 0.0 { 20.0 } else { asked }.clamp(1.0, 200.0) as usize;
    let remote = Remote::of(&req)?;
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        return Ok(Value::Array(runs_there(&entry, cap).map(|(_, row)| row).collect()));
    }
    let unified = remote.unified();
    let here = unified.then(|| json!(remote.local_name()));
    let held: Vec<Value> = req.ws.read().runs().iter().take(cap).map(|run| Value::Object(bk_state::Doc::to_map(run))).collect();
    let mut rows: Vec<(f64, Value)> = held
        .iter()
        .map(|run| {
            let owner = {
                let state = req.ws.read();
                let chat = state.chat(run.text("chatId").unwrap_or(""));
                chat.and_then(|chat| state.bot(&chat.bot_id).map(|bot| json!(bot.name))).unwrap_or(Value::Null)
            };
            let row = run_row(run, run.at("id"), run.at("chatId"), owner, here.as_ref().map(|name| ("local", name)));
            (run.number("time").unwrap_or(0.0), row)
        })
        .collect();
    if unified {
        for entry in &remote.entries() {
            rows.extend(runs_there(entry, cap));
        }
        rows.sort_by(|a, b| b.0.total_cmp(&a.0));
        rows.truncate(cap);
    }
    Ok(Value::Array(rows.into_iter().map(|(_, row)| row).collect()))
}

// The CLI can review ordinary approvals and answer simple questions.
// Never flatten a group, device challenge or secure form to a yes/no.
fn app_only(entry: &Value) -> bool {
    !matches!(entry.text("kind"), Some("question" | "permission"))
        || ["group", "recheck", "credentialGrant", "otpGrant", "himalayaSend", "orchestration", "mcpTask"].iter().any(|k| entry.truthy(k))
        || (entry.text("kind") == Some("question")
            && (!entry.list("questions").is_empty() || entry.yes("multiSelect") || bk_talk::ask::private_question(entry)))
}

/// A request that waits, as `interactions.list` shows it.
fn request_row(entry: &Value, there: Option<&Entry>, external: bool, host: Option<(&str, &Value)>) -> Value {
    let private = entry.has("worker") && app_only(entry);
    let scoped = |value: &Value| match there {
        Some(there) if truth(value) => there.scope(value),
        _ => value.clone(),
    };
    view([
        ("id", Some(there.map_or_else(|| entry.at("id").clone(), |there| there.scope(entry.at("id"))))),
        ("kind", entry.get("kind").cloned()),
        ("title", if private { Some(json!("Open in Botkins")) } else { entry.get("title").cloned() }),
        ("external", external.then(|| json!(true))),
        ("label", when_set(entry.at("label")).filter(|_| !private)),
        ("preview", when_set(entry.at("preview")).filter(|_| !private)),
        ("detail", when_set(entry.at("detail")).filter(|_| !private)),
        ("chatId", entry.get("chatId").map(scoped)),
        ("botId", entry.get("botId").map(scoped)),
        (
            "worker",
            entry.get("worker").map(|worker| {
                let mut worker = worker.clone();
                worker["parentBotId"] = scoped(worker.at("parentBotId"));
                worker
            }),
        ),
        ("appOnly", app_only(entry).then(|| json!(true))),
        ("nodeJob", when_set(entry.at("nodeJob")).map(|_| json!(true))),
        ("dispatch", when_set(entry.at("dispatch")).map(|_| json!(true))),
        ("review", when_set(entry.at("review")).map(|_| json!(true))),
        ("operation", when_set(entry.at("operation"))),
        ("resourceId", when_set(entry.at("resourceId"))),
        ("resourceName", when_set(entry.at("resourceName"))),
        ("sourceBotName", when_set(entry.at("sourceBotName"))),
        ("sourceHostName", when_set(entry.at("sourceHostName"))),
        ("targetHostName", when_set(entry.at("targetHostName"))),
        ("remember", when_set(entry.at("remember"))),
        ("choices", when_set(entry.at("choices")).filter(|_| !private)),
        ("freeform", entry.get("freeform").cloned()),
        ("time", entry.get("time").cloned()),
        ("hostId", host.map(|(id, _)| json!(id))),
        ("hostName", host.map(|(_, name)| name.clone())),
    ])
}

/// The requests of another computer that `interactions.list` shows.
fn requests_there<'e>(entry: &'e Entry, only_node: bool) -> impl Iterator<Item = Value> + 'e {
    entry
        .snapshot
        .list("requests")
        .iter()
        .filter(move |request| !only_node || request.yes("nodeJob"))
        .map(move |request| request_row(request, Some(entry), request.yes("external"), Some((entry.id(), entry.host.at("name")))))
}

fn oldest_first(rows: &mut [Value]) {
    let time = |row: &Value| row.number("time").unwrap_or(0.0);
    rows.sort_by(|a, b| time(a).total_cmp(&time(b)));
}

async fn interactions(req: Req) -> Result<Value> {
    let only_node = req.options(0).yes("nodeJob");
    let remote = Remote::of(&req)?;
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        let mut rows: Vec<Value> = requests_there(&entry, only_node).collect();
        oldest_first(&mut rows);
        return Ok(Value::Array(rows));
    }
    let unified = remote.unified();
    let here = unified.then(|| json!(remote.local_name()));
    let mut rows: Vec<Value> = req
        .ws
        .asks
        .visible(&req.ws, &req.ws.read())
        .iter()
        .filter(|entry| !only_node || entry.yes("nodeJob"))
        .map(|entry| request_row(entry, None, external_permission(&req, entry), here.as_ref().map(|name| ("local", name))))
        .collect();
    if unified {
        for entry in &remote.entries() {
            rows.extend(requests_there(entry, only_node));
        }
        oldest_first(&mut rows);
    }
    Ok(Value::Array(rows))
}

fn no_bot(named: &str) -> bk_base::Error {
    coded("NOT_FOUND", format!("There is no bot called {named}. See `botkins bots list`."))
}

/// Opens or makes a chat with a bot of another computer.
async fn chat_there(remote: &Remote<'_>, handler: &str, entry: &Entry, found: &Value) -> Result<Value> {
    let chat_id = remote.call(entry.id(), handler, vec![found.at("id").clone()]).await?;
    remote.follow(entry.id(), chat_id.as_str().unwrap_or(""));
    Ok(json!({
        "chatId": entry.scope(&chat_id),
        "bot": {"id": entry.scope(found.at("id")), "name": found.at("name"), "hostId": entry.id(), "hostName": entry.host.at("name")},
    }))
}

/// `chat.main` and `chat.open`: a bot's chat, on the computer the words name.
async fn bot_chat(req: Req, handler: &'static str) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let reference = req.arg(0);
    let parsed = parse_scoped_id(&typed(reference));
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        if parsed.is_some_and(|parsed| parsed.host_id != entry.id()) {
            remote.refuse_inactive(reference, "bot")?;
        }
        let Some((entry, found)) = remote.find_bot(reference, slice::from_ref(&entry))? else { return Err(no_bot(&typed(reference))) };
        return chat_there(&remote, handler, entry, &found).await;
    }
    if remote.unified() {
        let entries = remote.entries();
        if parsed.is_some()
            && let Some((entry, found)) = remote.find_bot(reference, &entries)?
        {
            return chat_there(&remote, handler, entry, &found).await;
        }
        return match bot(&req.ws, reference) {
            Ok(found) => {
                let id = req.handler(handler, vec![found.at("id").clone()]).await?;
                Ok(json!({"chatId": id, "bot": {"id": found.at("id"), "name": found.at("name"), "hostId": "local", "hostName": remote.local_name()}}))
            }
            Err(error) if error.code() == Some("NOT_FOUND") => match remote.find_bot(reference, &entries)? {
                Some((entry, found)) => chat_there(&remote, handler, entry, &found).await,
                None => Err(error),
            },
            Err(error) => Err(error),
        };
    }
    remote.refuse_inactive(reference, "bot")?;
    let found = bot(&req.ws, reference)?;
    let id = req.handler(handler, vec![found.at("id").clone()]).await?;
    Ok(json!({"chatId": id, "bot": {"id": found.at("id"), "name": found.at("name")}}))
}

/// The chats of another computer as `chat.list` shows them.
fn chats_there<'e>(entry: &'e Entry, only: Option<&'e Value>) -> impl Iterator<Item = Value> + 'e {
    let waiting: HashSet<&str> = entry.snapshot.list("requests").iter().filter_map(|request| request.text("chatId")).collect();
    entry.chats().iter().filter(move |chat| !chat.truthy("temporary") && only.is_none_or(|only| chat.at("botId") == only)).map(move |chat| {
        let id = chat.text("id").unwrap_or("");
        view([
            ("id", Some(entry.scope(chat.at("id")))),
            ("title", chat.get("title").cloned()),
            ("botId", chat.get("botId").map(|bot| entry.scope(bot))),
            ("bot", Some(entry.bot_name(chat.at("botId")))),
            ("messages", Some(json!(chat_count(chat)))),
            ("working", Some(json!(chat_working(&entry.snapshot, id)))),
            ("waiting", waiting.contains(id).then(|| json!(true))),
            ("hostId", Some(json!(entry.id()))),
            ("hostName", Some(entry.host.at("name").clone())),
        ])
    })
}

/// The chats of this computer as `chat.list` shows them; with `here`, as the unified view does.
fn chats_here(req: &Req, only: Option<&str>, here: Option<&str>) -> Vec<Value> {
    let waiting: HashSet<String> = match here {
        Some(_) => req.ws.asks.views().iter().filter_map(|request| request.text("chatId").map(str::to_owned)).collect(),
        None => HashSet::new(),
    };
    let state = req.ws.read();
    state
        .chats()
        .iter()
        .filter(|chat| !truth(&chat.field("temporary")) && only.is_none_or(|only| chat.bot_id == only))
        .map(|chat| {
            view([
                ("id", Some(json!(chat.id))),
                ("title", chat.title.as_ref().map(|title| json!(title))),
                ("botId", Some(json!(chat.bot_id))),
                ("bot", Some(state.bot(&chat.bot_id).map_or(Value::Null, |bot| json!(bot.name)))),
                ("messages", Some(json!(chat.messages.len()))),
                ("working", Some(json!(req.ws.active.has(&chat.id)))),
                ("waiting", waiting.contains(&chat.id).then(|| json!(true))),
                ("hostId", here.map(|_| json!("local"))),
                ("hostName", here.map(|name| json!(name))),
            ])
        })
        .collect()
}

async fn list(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let reference = req.arg(0);
    let named = truth(reference);
    let parsed = parse_scoped_id(&typed(reference)).filter(|_| named);
    let unknown = || no_bot(&js::string(reference));
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        let mut only = None;
        if named {
            if parsed.is_some_and(|parsed| parsed.host_id != entry.id()) {
                remote.refuse_inactive(reference, "bot")?;
            }
            let (_, found) = remote.find_bot(reference, slice::from_ref(&entry))?.ok_or_else(unknown)?;
            only = Some(found.at("id").clone());
        }
        return Ok(Value::Array(chats_there(&entry, only.as_ref()).collect()));
    }
    if !remote.unified() {
        remote.refuse_inactive(reference, "bot")?;
        let only = if named { Some(bot(&req.ws, reference)?.text("id").unwrap_or("").to_owned()) } else { None };
        return Ok(Value::Array(chats_here(&req, only.as_deref(), None)));
    }
    let entries = remote.entries();
    let (mut only_here, mut only_there) = (None, None);
    let there = || -> Result<Option<(String, Value)>> {
        Ok(remote.find_bot(reference, &entries)?.map(|(entry, found)| (entry.id().to_owned(), found.at("id").clone())))
    };
    if named && parsed.is_some() {
        only_there = Some(there()?.ok_or_else(unknown)?);
    } else if named {
        match bot(&req.ws, reference) {
            Ok(found) => only_here = Some(found.text("id").unwrap_or("").to_owned()),
            Err(error) if error.code() == Some("NOT_FOUND") => only_there = Some(there()?.ok_or(error)?),
            Err(error) => return Err(error),
        }
    }
    let mut rows = match &only_there {
        Some(_) => Vec::new(),
        None => chats_here(&req, only_here.as_deref(), Some(&remote.local_name())),
    };
    if only_here.is_none() {
        for entry in &entries {
            if only_there.as_ref().is_none_or(|(host, _)| host == entry.id()) {
                rows.extend(chats_there(entry, only_there.as_ref().map(|(_, bot)| bot)));
            }
        }
    }
    Ok(Value::Array(rows))
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("chat.main", |req| bot_chat(req, "mainChat"));
    api.add("chat.open", |req| bot_chat(req, "createChat"));
    api.add("chat.list", list);
    api.now("chat.scriptCommand", |req| {
        if Remote::of(req)?.focused().is_some() || parse_scoped_id(&js::string(req.arg(0))).is_some() {
            return Ok(Value::Null);
        }
        let found = chat_head(&req.ws, &js::string(req.arg(0)))?;
        Ok(script_in(req, found.text("id").unwrap_or(""), req.arg(1)).unwrap_or(Value::Null))
    });
    api.add("chat.send", send);
    api.add("chat.read", read);
    api.add("chat.stop", |req| async move {
        let remote = Remote::of(&req)?;
        if let Some(target) = remote.target(req.arg(0)).await? {
            remote.call(&target.host_id, "stop", vec![json!(target.raw_id)]).await?;
            return Ok(Value::Null);
        }
        req.handler("stop", vec![json!(js::string(req.arg(0)))]).await?;
        Ok(Value::Null)
    });
    api.add("chat.respond", respond);
    api.add("runs.list", runs);
    api.add("interactions.list", interactions);
}

async fn respond(req: Req) -> Result<Value> {
    let (request_id, answer) = (req.arg(0), req.arg(1));
    let action = answer.get("action").and_then(Value::as_str).unwrap_or("");
    if action == "submitGroup" && !req.agreed(2) {
        return Err(coded("NEEDS_YES", "Review every decision and confirm Send before responding."));
    }
    let yes = ["approve", "today", "remember"].contains(&action);
    if yes && !req.agreed(2) {
        return Err(coded(
            "NEEDS_YES",
            "A yes to a request that waits in a chat needs a yes of the person. Show the request to the person, and give `{ \"agreed\": true }` as the last argument (on the command line, `botkins chat` asks the person at a terminal; no flag gives it).",
        ));
    }
    let said = if action == "deny" || action == "cancel" { "no" } else { "yes" };
    let id = js::string(request_id);
    let parsed = parse_scoped_id(&id);
    let remote = Remote::of(&req)?;
    let here = |id: &str| req.ws.asks.visible(&req.ws, &req.ws.read()).into_iter().find(|entry| entry.text("id") == Some(id));
    let focused = remote.focused().is_some() && (parsed.is_some() || here(&id).is_none());
    if focused || (parsed.is_some() && remote.unified()) {
        let entry = if focused {
            let entry = remote.ready().await?;
            if parsed.as_ref().is_some_and(|parsed| parsed.host_id != entry.id()) {
                remote.refuse_inactive(request_id, "request")?;
            }
            Some(entry)
        } else {
            parsed.as_ref().and_then(|parsed| remote.entry(&parsed.host_id))
        };
        let host = entry.as_ref().map(Entry::id).or(parsed.as_ref().map(|parsed| parsed.host_id.as_str())).unwrap_or("").to_owned();
        let raw = parsed.as_ref().map_or(id.as_str(), |parsed| parsed.raw_id.as_str());
        let asked = entry.as_ref().and_then(|entry| entry.snapshot.list("requests").iter().find(|request| request.text("id") == Some(raw)));
        may_answer(&req, asked, yes)?;
        let sent = if yes { reviewed(answer, asked.is_some_and(|asked| asked.yes("review"))) } else { answer.clone() };
        remote.call(&host, "respond", vec![json!(raw), sent]).await?;
        let chat = asked.map(|asked| asked.at("chatId").clone()).filter(|chat| !chat.is_null()).unwrap_or(Value::Null);
        let chat = match chat.as_str() {
            Some(raw) if !focused && !raw.is_empty() => json!(scope_id(&host, raw)),
            _ => chat,
        };
        let kind = asked.map_or(Value::Null, |asked| asked.at("kind").clone());
        return Ok(json!({"chatId": chat, "kind": kind, "answered": said}));
    }
    if parsed.is_some() {
        remote.refuse_inactive(request_id, "request")?;
    }
    let asked = here(&id);
    may_answer(&req, asked.as_ref(), yes)?;
    let sent = if yes && asked.as_ref().is_some_and(|asked| truth(asked.at("review"))) { reviewed(answer, true) } else { answer.clone() };
    req.handler("respond", vec![json!(id), sent]).await?;
    Ok(json!({
        "chatId": asked.as_ref().map_or(Value::Null, |asked| asked.at("chatId").clone()),
        "kind": asked.as_ref().map_or(Value::Null, |asked| asked.at("kind").clone()),
        "answered": said,
    }))
}

/// The yeses the command line may not give, by what the request holds.
fn may_answer(req: &Req, asked: Option<&Value>, yes: bool) -> Result<()> {
    let held = |name: &str| yes && asked.is_some_and(|asked| truth(asked.at(name)));
    if held("himalayaSend") {
        return Err(coded("NEEDS_YES", "Review this Himalaya Mail send in the app."));
    }
    if held("orchestration") {
        return Err(coded("NEEDS_YES", "Review this delegation change in the app."));
    }
    // A request that holds a script (`review`) is answered with a yes only by a caller that showed all of it.
    if held("review") && req.arg(2).get("reviewed") != Some(&json!(true)) {
        return Err(coded(
            "NEEDS_YES",
            "This request holds a script. Show all of it to the person, and give `{ \"agreed\": true, \"reviewed\": true }` as the last argument (`botkins chats approve` shows it and asks at a terminal).",
        ));
    }
    Ok(())
}

/// An answer with `reviewed` set.
fn reviewed(answer: &Value, whole: bool) -> Value {
    let mut sent = answer.clone();
    if let Some(map) = sent.as_object_mut() {
        map.insert("reviewed".into(), json!(whole));
    }
    sent
}
