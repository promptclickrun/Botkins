//! The Agent2Agent door to the Inbox (JSON-RPC over HTTP, protocol 0.3.0): an agent card that lists
//! the bots it may call as skills, and `message/send`, `message/stream`, `tasks/get`, `tasks/cancel` and
//! `tasks/resubscribe`. Follows `external-agents/a2a.mjs`. A task is a request of the Inbox; its
//! history is the events of the request's thread.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, Map, Value, js, json, time};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use url::Url;

use crate::{
    api::{self, Calls, Scoped},
    bindings::{Binding, Round},
    contract::{self, is_ref, is_uuid},
    fault::{Done, Fault},
    reply::{Answer, Call, sse},
    service::mentioned,
    util::{hex, js_number, safe_int},
};

/// The protocol version.
pub const VERSION: &str = "0.3.0";

fn task_state(state: &str) -> &'static str {
    match state {
        "pending" => "submitted",
        "claimed" | "acknowledged" | "in_progress" => "working",
        "completed" => "completed",
        "failed" => "failed",
        "declined" => "rejected",
        _ => "canceled",
    }
}

fn is_final(state: &str) -> bool {
    !matches!(state, "submitted" | "working")
}

fn invalid_input() -> Fault {
    contract::invalid()
}

/// A bot the caller may send to and receive from.
#[derive(Clone, Debug)]
pub struct Callable {
    pub id: String,
    pub name: String,
}

/// The bots the caller may call.
pub fn callable(api: &Scoped) -> Done<Vec<Callable>> {
    let mut out = Vec::new();
    for (id, name) in api.bot_list()? {
        let context = json!({"botId": id});
        if api.authorize("bot.send", &context)?.ok && api.authorize("bot.receive", &context)?.ok {
            out.push(Callable { id, name });
        }
    }
    Ok(out)
}

fn card(call: &Call) -> Done<Answer> {
    let bots = callable(&call.api)?;
    if bots.is_empty() {
        return Err(Fault::inbox("FORBIDDEN", "No callable bots."));
    }
    let given = std::env::var("BOTKINS_A2A_ORIGIN").ok();
    let origin = Url::parse(&given.unwrap_or_else(|| format!("http://127.0.0.1:{}", call.local_port)))
        .map_err(|_| Fault::Internal("Invalid BOTKINS_A2A_ORIGIN.".into()))?;
    let local_http = origin.scheme() == "http" && origin.host_str() == Some("127.0.0.1");
    if !origin.username().is_empty()
        || origin.password().is_some_and(|password| !password.is_empty())
        || origin.path() != "/"
        || origin.query().is_some_and(|query| !query.is_empty())
        || origin.fragment().is_some_and(|fragment| !fragment.is_empty())
        || !(origin.scheme() == "https" || local_http)
    {
        return Err(Fault::Internal("Invalid BOTKINS_A2A_ORIGIN.".into()));
    }
    let skills: Vec<Value> =
        bots.iter().map(|bot| json!({"id": bot.id, "name": bot.name, "tags": ["inbox"], "description": format!("Ask @{} in the Inbox.", bot.name)})).collect();
    let body = json!({
        "name": "Botkins", "description": "Send a request to a bot by skill ID in params.metadata.botId.", "version": "1.0.0",
        "protocolVersion": VERSION, "url": format!("{}/a2a", origin.origin().ascii_serialization()), "preferredTransport": "JSONRPC",
        "capabilities": {"streaming": true, "pushNotifications": false},
        "securitySchemes": {"inbox": {"type": "http", "scheme": "bearer"}}, "security": [{"inbox": []}],
        "defaultInputModes": ["text/plain"], "defaultOutputModes": ["text/plain"],
        "skills": skills,
    });
    Ok(Answer::Json { status: 200, body, headers: vec![("vary", "Authorization".into())] })
}

/// The agent card route (`GET /.well-known/agent-card.json`).
pub fn agent_card(call: Call) -> Done<Answer> {
    card(&call)
}

struct Found {
    bot: Callable,
    rounds: Vec<Round>,
    current: Round,
}

fn unknown_task() -> Fault {
    Fault::inbox("NOT_FOUND", "Unknown task.")
}

fn lookup(api: &Scoped, task_id: &str) -> Done<Found> {
    for bot in callable(api)? {
        let mut rounds = api.rounds(&bot.id, task_id)?;
        if let Some(current) = rounds.last().cloned() {
            return Ok(Found { bot, rounds: std::mem::take(&mut rounds), current });
        }
    }
    Err(unknown_task())
}

/// A message of `message/send`, as far as the schema lets it through.
struct Message {
    message_id: String,
    context_id: Option<String>,
    task_id: Option<String>,
    parts: Vec<Part>,
}

enum Part {
    Text(String),
    File { bytes: String, name: String, mime_type: String },
}

struct Send {
    message: Message,
    bot_id: Option<String>,
    accepted_output_modes: Option<Vec<String>>,
    history_length: Option<i64>,
    blocking: Option<bool>,
}

fn optional_uuid(map: &Map, key: &str) -> Option<Option<String>> {
    match map.get(key) {
        None => Some(None),
        Some(value) => value.as_str().filter(|text| is_uuid(text)).map(|text| Some(text.to_owned())),
    }
}

fn history_length(map: &Map) -> Option<Option<i64>> {
    match map.get("historyLength") {
        None => Some(None),
        Some(value) => safe_int(value).then(|| value.as_f64().unwrap_or(0.0) as i64).filter(|length| *length >= 0).map(Some),
    }
}

fn part(value: &Value) -> Option<Part> {
    let map = value.as_object()?;
    match map.get("kind")?.as_str()? {
        "text" => Some(Part::Text(map.get("text")?.as_str()?.to_owned())),
        "file" => {
            let file = map.get("file")?.as_object()?;
            if file.contains_key("uri") {
                return None;
            }
            Some(Part::File {
                bytes: file.get("bytes")?.as_str()?.to_owned(),
                name: file.get("name")?.as_str()?.to_owned(),
                mime_type: file.get("mimeType")?.as_str()?.to_owned(),
            })
        }
        _ => None,
    }
}

/// `parse(send, params)`.
fn parse_send(params: &Value) -> Done<Send> {
    let parsed = (|| -> Option<Send> {
        let map = params.as_object()?;
        let message = map.get("message")?.as_object()?;
        if message.get("kind")?.as_str()? != "message" || message.get("role")?.as_str()? != "user" {
            return None;
        }
        let message_id = message.get("messageId")?.as_str().filter(|id| is_ref(id, 256))?.to_owned();
        let context_id = optional_uuid(message, "contextId")?;
        let task_id = optional_uuid(message, "taskId")?;
        let parts: Vec<Part> = message.get("parts")?.as_array()?.iter().map(part).collect::<Option<_>>()?;
        if parts.is_empty() {
            return None;
        }
        let bot_id = match map.get("metadata") {
            None => None,
            Some(metadata) => match metadata.as_object()?.get("botId") {
                None => None,
                Some(id) => Some(id.as_str().filter(|id| is_ref(id, 256))?.to_owned()),
            },
        };
        let (mut length, mut blocking, mut modes) = (None, None, None);
        if let Some(configuration) = map.get("configuration") {
            let configuration = configuration.as_object()?;
            length = history_length(configuration)?;
            blocking = match configuration.get("blocking") {
                None => None,
                Some(flag) => Some(flag.as_bool()?),
            };
            modes = match configuration.get("acceptedOutputModes") {
                None => None,
                Some(list) => Some(list.as_array()?.iter().map(|mode| mode.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()?),
            };
        }
        Some(Send { message: Message { message_id, context_id, task_id, parts }, bot_id, accepted_output_modes: modes, history_length: length, blocking })
    })();
    parsed.ok_or_else(invalid_input)
}

fn submit(api: &Scoped, input: &Send) -> Done<String> {
    let message = &input.message;
    let prior = message.task_id.as_deref().map(|task| lookup(api, task)).transpose()?;
    let bots = callable(api)?;
    let bot = match (&prior, &input.bot_id) {
        (Some(prior), _) => Some(prior.bot.clone()),
        (None, Some(id)) => bots.iter().find(|bot| bot.id == *id).cloned(),
        (None, None) => (bots.len() == 1).then(|| bots[0].clone()),
    };
    let wrong_context = prior.as_ref().is_some_and(|prior| message.context_id.as_deref().is_some_and(|context| context != prior.current.thread_id));
    let Some(bot) = bot.filter(|bot| input.bot_id.as_deref().is_none_or(|id| id == bot.id) && !wrong_context) else {
        return Err(Fault::inbox("INVALID_INPUT", "Select one skill."));
    };
    let thread_id = message.context_id.clone().or_else(|| prior.as_ref().map(|prior| prior.current.thread_id.clone()));
    let text: Vec<&str> = message.parts.iter().filter_map(|part| if let Part::Text(text) = part { Some(text.as_str()) } else { None }).collect();
    let text = text.join("\n");
    let files: Vec<&Part> = message.parts.iter().filter(|part| matches!(part, Part::File { .. })).collect();
    if files.len() > 8 || (files.is_empty() && js::trim(&text).is_empty()) {
        return Err(Fault::inbox("INVALID_INPUT", "Invalid parts."));
    }
    let mut attachments = Vec::new();
    for file in files {
        let Part::File { bytes, name, mime_type } = file else { continue };
        let uploaded = api::invoke(api, "upload", &json!({"botId": bot.id, "base64": bytes}))?;
        attachments.push(json!({"name": name, "mediaType": mime_type, "sha256": uploaded.at("sha256"), "sizeBytes": uploaded.at("sizeBytes")}));
    }
    let key = format!("a2a:{}", hex(&Sha256::digest(message.message_id.as_bytes())));
    let mut request = Map::new();
    request.insert("type".into(), json!("request"));
    request.insert("version".into(), json!(1));
    request.insert("idempotencyKey".into(), json!(key));
    if let Some(thread) = thread_id.filter(|thread| !thread.is_empty()) {
        request.insert("threadId".into(), json!(thread));
    }
    request.insert("text".into(), json!(if mentioned(&text, &bot.name) { text.clone() } else { format!("@{} {}", bot.name, text) }));
    request.insert("attachments".into(), Value::Array(attachments));
    api.a2a_request(&bot.id, &Value::Object(request), &Binding { message_id: message.message_id.clone(), task_id: message.task_id.clone() })
}

/// What one reading of a task's thread found.
struct Projection {
    task: Value,
    updates: Vec<Value>,
    cursor: Value,
    bot: Callable,
    prompt: Option<Value>,
}

fn project(api: &Scoped, task_id: &str, length: Option<i64>, cursor: Option<Value>, prompt: Option<Value>) -> Done<Projection> {
    let Found { bot, rounds, current } = lookup(api, task_id)?;
    let context_id = current.thread_id.clone();
    let by_request: HashMap<&str, &Round> = rounds.iter().map(|round| (round.request_id.as_str(), round)).collect();
    let (mut history, mut artifacts, mut updates): (Vec<Value>, Vec<Value>, Vec<Value>) = (Vec::new(), Vec::new(), Vec::new());
    let mut status: Option<Value> = None;
    let mut prompt = prompt;
    let mut cursor = cursor.unwrap_or(Value::Null);
    loop {
        let options = json!({"threadId": context_id, "cursor": cursor, "limit": 100});
        let page = api.read(&bot.id, &options)?;
        cursor = page.at("cursor").clone();
        for event in page.list("events") {
            let Some(round) = event.text("requestId").and_then(|id| by_request.get(id)).copied() else { continue };
            let kind = event.text("type").unwrap_or_default();
            if kind == "renew" {
                continue;
            }
            let user = kind == "request";
            let event_state = event.text("state").unwrap_or_default();
            let state = match (event_state, round.outcome.as_deref()) {
                ("completed", Some(outcome)) => outcome,
                _ => task_state(event_state),
            };
            let at = event.whole("at").unwrap_or(0);
            let mut this = Map::new();
            this.insert("state".into(), json!(state));
            this.insert("timestamp".into(), json!(time::iso(at)));
            let message = event.get("message");
            if let Some(message) = message {
                let text = message.text("text").unwrap_or_default();
                let mut parts: Vec<Value> = if text.is_empty() { Vec::new() } else { vec![json!({"kind": "text", "text": text})] };
                for meta in message.list("attachments") {
                    let attachment_id = meta.text("attachmentId").unwrap_or_default();
                    let sha = meta.text("sha256").unwrap_or_default();
                    let mut readable = true;
                    for id in [attachment_id, sha] {
                        if !api.authorize("attachment.read", &json!({"id": id}))?.ok {
                            readable = false;
                            break;
                        }
                    }
                    if !readable {
                        continue;
                    }
                    let event_id = event.text("eventId").unwrap_or_default();
                    let fetched = api::invoke(api, "attachment", &json!({"botId": bot.id, "eventId": event_id, "attachmentId": attachment_id}))?;
                    let file =
                        json!({"kind": "file", "file": {"name": fetched.at("name"), "mimeType": fetched.at("mediaType"), "bytes": fetched.at("base64")}});
                    if user {
                        parts.push(file);
                    } else {
                        let artifact = json!({"artifactId": attachment_id, "name": fetched.at("name"), "parts": [file]});
                        artifacts.push(artifact.clone());
                        updates.push(json!({"kind": "artifact-update", "taskId": task_id, "contextId": context_id, "artifact": artifact, "append": false, "lastChunk": true}));
                    }
                }
                if !parts.is_empty() {
                    let message_id = if user { json!(round.message_id) } else { message.at("messageId").clone() };
                    let item = json!({
                        "kind": "message", "role": if user { "user" } else { "agent" }, "taskId": task_id, "contextId": context_id, "parts": parts,
                        "metadata": {"botkins.type": kind}, "messageId": message_id,
                    });
                    history.push(item.clone());
                    if !user {
                        this.insert("message".into(), item.clone());
                    }
                    if event.text("eventId") == round.answer.as_deref() && round.request_id == current.request_id {
                        prompt = Some(item);
                    }
                }
            }
            let is_current = round.request_id == current.request_id;
            if is_current
                && let Some(prompt) = &prompt
                && (state == "input-required" || state == "rejected")
            {
                this.insert("message".into(), prompt.clone());
            }
            let this = Value::Object(this);
            if is_current {
                updates.push(json!({"kind": "status-update", "taskId": task_id, "contextId": context_id, "status": this, "final": is_final(state)}));
            }
            status = Some(this);
        }
        if !page.yes("hasMore") {
            break;
        }
    }
    let kept: Vec<Value> = match length {
        Some(0) => Vec::new(),
        Some(count) => history.iter().skip(history.len().saturating_sub(count as usize)).cloned().collect(),
        None => history,
    };
    let mut task = Map::new();
    task.insert("kind".into(), json!("task"));
    task.insert("id".into(), json!(task_id));
    task.insert("contextId".into(), json!(context_id));
    if let Some(status) = status {
        task.insert("status".into(), status);
    }
    task.insert("artifacts".into(), Value::Array(artifacts));
    task.insert("history".into(), Value::Array(kept));
    Ok(Projection { task: Value::Object(task), updates, cursor, bot, prompt })
}

fn final_state(task: &Value) -> bool {
    task.get("status").and_then(|status| status.text("state")).is_some_and(is_final)
}

fn wrap(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

/// Follows a task: until it ends (and then answers with the task), or as a stream of events.
async fn watch(call: &Call, id: &Value, task_id: &str, length: Option<i64>, streaming: bool) -> Done<Answer> {
    let api = call.api.clone();
    let first = project(&api, task_id, length, None, None)?;
    let Projection { mut task, mut cursor, bot, mut prompt, .. } = first;
    let wake = Arc::new(Notify::new());
    let (wake_a, wake_b) = (wake.clone(), wake.clone());
    let _subscription = api.subscribe(&bot.id, move || wake_a.notify_one())?;
    let _access = api.on_access_change(move || wake_b.notify_one());
    let (id, task_id, signal) = (id.clone(), task_id.to_owned(), call.signal.clone());
    if !streaming {
        loop {
            if final_state(&task) {
                return Ok(Answer::json(wrap(&id, task)));
            }
            tokio::select! {
                () = wake.notified() => {
                    let next = project(&api, &task_id, length, None, prompt.clone())?;
                    prompt = next.prompt;
                    task = next.task;
                }
                () = signal.cancelled() => return Ok(Answer::Empty(499)),
            }
        }
    }
    let (sender, body) = sse();
    let write = {
        let sender = sender.clone();
        move |value: Value| sender.write(format!("data: {}\n\n", wrap(&id, value)))
    };
    write(task.clone());
    tokio::spawn(async move {
        // The subscriptions live as long as the stream does.
        let (_subscription, _access) = (_subscription, _access);
        loop {
            if final_state(&task) {
                return;
            }
            tokio::select! {
                () = wake.notified() => {
                    let next = match project(&api, &task_id, length, Some(cursor.clone()), prompt.clone()) {
                        Ok(next) => next,
                        Err(_) => {
                            sender.abort();
                            return;
                        }
                    };
                    prompt = next.prompt;
                    cursor = next.cursor;
                    task = next.task;
                    for update in next.updates {
                        if !write(update) {
                            return;
                        }
                    }
                }
                () = sender.closed() => return,
                () = signal.cancelled() => return,
            }
        }
    });
    Ok(Answer::Stream(body))
}

/// The JSON-RPC route (`POST /a2a`).
pub async fn handle(call: Call) -> Done<Answer> {
    let body = call.body.clone();
    let valid = body.as_object().is_some_and(|map| {
        map.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
            && map.get("id").is_some_and(|id| id.is_string() || safe_int(id))
            && map.get("method").is_some_and(Value::is_string)
    });
    let id = if valid { js_number(body.at("id")) } else { Value::Null };
    let error = |code: i64, message: &str| Ok(Answer::json(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})));
    if !valid {
        return error(-32600, "Invalid request.");
    }
    let method = body.text("method").unwrap_or_default().to_owned();
    let params = body.at("params").clone();
    let requested = call.headers.get("a2a-version").and_then(|value| value.to_str().ok()).filter(|value| !value.is_empty());
    if requested.is_some_and(|version| version != VERSION && version != "0.3") {
        return error(-32004, "Use A2A 0.3.0.");
    }
    let push = params.get("configuration").and_then(|configuration| configuration.get("pushNotificationConfig")).is_some_and(bk_base::json::truthy);
    if method.starts_with("tasks/pushNotificationConfig/") || push {
        return error(-32003, "Push notifications are not supported.");
    }
    let outcome = async {
        let (task_id, length, blocking);
        if method == "message/send" || method == "message/stream" {
            let input = parse_send(&params)?;
            if let Some(modes) = &input.accepted_output_modes
                && !modes.iter().any(|mode| ["text/plain", "text/*", "*/*"].contains(&mode.as_str()))
            {
                return Ok(Err((-32005, "Use text/plain.".to_owned())));
            }
            length = input.history_length;
            blocking = input.blocking;
            task_id = submit(&call.api, &input)?;
        } else if ["tasks/get", "tasks/cancel", "tasks/resubscribe"].contains(&method.as_str()) {
            let query = params.as_object().and_then(|map| {
                let id = map.get("id")?.as_str().filter(|id| is_uuid(id))?.to_owned();
                Some((id, history_length(map)?))
            });
            let (id, asked) = query.ok_or_else(invalid_input)?;
            (task_id, length, blocking) = (id, asked, None);
            if method == "tasks/cancel" {
                let found = lookup(&call.api, &task_id)?;
                let current = &found.current;
                if current.state == "completed" && current.outcome.as_deref() == Some("input-required") {
                    call.api.cancel_input(&found.bot.id, &current.request_id)?;
                } else if current.outcome.as_deref() != Some("canceled") {
                    let command = json!({"version": 1, "type": "cancel", "requestId": current.request_id, "idempotencyKey": format!("a2a-cancel:{}", current.request_id)});
                    call.api.mutate(&found.bot.id, &command)?;
                }
            }
        } else {
            return Ok(Err((-32601, "Method not found.".to_owned())));
        }
        let streaming = method == "message/stream" || method == "tasks/resubscribe";
        if streaming || blocking == Some(true) {
            return Ok(Ok(watch(&call, &id, &task_id, length, streaming).await?));
        }
        Ok(Ok(Answer::json(wrap(&id, project(&call.api, &task_id, length, None, None)?.task))))
    }
    .await;
    match outcome {
        Ok(Ok(answer)) => Ok(answer),
        Ok(Err((code, message))) => error(code, &message),
        Err(cause) => {
            let cause: Fault = cause;
            let (code, _) = api::failure(&cause);
            match code {
                "NOT_FOUND" | "FORBIDDEN" => error(-32001, "Task unavailable."),
                "INVALID_STATE" if method == "tasks/cancel" => error(-32002, "Task is not cancelable."),
                "INTERNAL" | "UNAVAILABLE" => error(-32603, "Inbox unavailable."),
                other => error(-32602, other),
            }
        }
    }
}
