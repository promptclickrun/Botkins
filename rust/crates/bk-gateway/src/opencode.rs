//! An OpenCode model as the model behind another harness. Follows `desktop/desktop/harness/opencode.mjs`.
//!
//! OpenCode has no endpoint that answers one model request with tools: its server runs whole agent
//! turns. So each request the gateway gets on `/opencode` (Chat Completions) is answered by one
//! model step of an OpenCode session that can do nothing else. The session is made from the
//! conversation so far ([`transcript`]), the harness's tools are listed to it through a tool server
//! whose calls never finish, and what the model writes comes back from OpenCode's event stream as
//! Chat Completions chunks ([`Follow`]).
//!
//! What is here is what turns one form into the other. Running OpenCode's server and the tool
//! server is the host's, behind [`OpenCodeRelay`].

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, LazyLock},
};

use bk_base::{
    Json, Map, Value, js, json,
    json::{JsonMut, truthy},
};
use indexmap::IndexMap;
use regex::Regex;
use tokio_util::sync::CancellationToken;

use crate::{
    plan_error::PlanError,
    text::{hex, sha256_hex},
};

/// The agent a relay session runs as: one line of its own, so OpenCode's prompt is left out.
pub const RELAY_AGENT: &str = "botkins-model";
/// The prompt of a request that goes on from tool results: OpenCode starts a step only on a prompt.
pub const CONTINUE: &str = "Continue from the tool results above.";
/// The longest tool name the model APIs take.
const MAX_TOOL_NAME: usize = 64;
/// How long a stopped step is waited for to say what it used.
pub const USAGE_WAIT_MS: u64 = 2000;

/// What OpenCode is configured with in the relay's own folder (`opencode.json`).
pub fn relay_config() -> Value {
    json!({
        "$schema": "https://opencode.ai/config.json",
        "agent": {RELAY_AGENT: {"mode": "primary", "description": "Botkins: one model step for another harness. Not for use on its own.", "prompt": "Follow the instructions below."}}
    })
}

/// Wait for room in the client's response stream before accepting another model delta.
pub type Emit = Arc<dyn Fn(Value) -> crate::seams::BoxFuture<Result<(), PlanError>> + Send + Sync>;

/// What the gateway asks of the host's OpenCode: answer one Chat Completions request as chunks.
pub trait OpenCodeRelay: Send + Sync {
    /// Calls `emit` with each chunk of the reply as it comes; resolves when the reply is whole.
    /// Refuses with a [`PlanError`] when OpenCode can't answer. `cancel` stops it.
    fn turn(&self, body: Value, emit: Emit, cancel: CancellationToken) -> Pin<Box<dyn Future<Output = Result<(), PlanError>> + Send>>;
}

/// `slice(0, end)` with a negative `end` counted from the text's end.
fn slice_to(text: &str, end: i64) -> &str {
    let length = js::len(text) as i64;
    let end = if end < 0 { (length + end).max(0) } else { end.min(length) };
    js::head(text, end as usize)
}

/// The names the harness's tools go by in OpenCode, which calls a tool server's tool
/// `<server>_<tool>`. A name that would be too long keeps its start and a mark of its own.
pub struct RelayNames {
    pub prefix: String,
    forward: HashMap<String, String>,
    back: HashMap<String, String>,
}

/// The names of `tools` in OpenCode. Refuses when two would be the same.
pub fn relay_names(server: &str, tools: &[Value]) -> Result<RelayNames, PlanError> {
    let prefix = format!("{server}_");
    let (mut forward, mut back) = (HashMap::new(), HashMap::new());
    for name in tools.iter().filter_map(Value::as_str) {
        if name.is_empty() || forward.contains_key(name) {
            continue;
        }
        let room = MAX_TOOL_NAME as i64 - js::len(&prefix) as i64;
        let listed = if js::len(name) as i64 <= room { name.to_owned() } else { format!("{}_{}", slice_to(name, room - 9), &sha256_hex(name)[..8]) };
        if let Some(other) = back.get(&listed) {
            return Err(PlanError::new(400, "invalid_request_error", format!("Two tools would have the same name in OpenCode: {name} and {other}.")));
        }
        forward.insert(name.to_owned(), listed.clone());
        back.insert(listed, name.to_owned());
    }
    Ok(RelayNames { prefix, forward, back })
}

impl RelayNames {
    /// The name the tool server lists a tool under.
    pub fn listed(&self, name: &str) -> String {
        self.forward.get(name).cloned().unwrap_or_else(|| name.to_owned())
    }

    /// The name OpenCode gives a tool.
    pub fn native(&self, name: &str) -> String {
        format!("{}{}", self.prefix, self.forward.get(name).map_or(name, String::as_str))
    }

    /// The harness's name for a tool. A model that calls a tool by its own name (without the
    /// server's) is taken at its word.
    pub fn original(&self, name: &str) -> String {
        match name.strip_prefix(&self.prefix) {
            Some(rest) => self.back.get(rest).cloned().unwrap_or_else(|| rest.to_owned()),
            None => self.back.get(name).cloned().unwrap_or_else(|| name.to_owned()),
        }
    }
}

/// What OpenCode said of the tool calls it made (a model's signature for its call), given back with
/// them. The oldest are forgotten past 500.
#[derive(Default)]
pub struct Natives {
    kept: IndexMap<String, Value>,
}

impl Natives {
    /// The native call remembered for a relayed call id.
    pub fn get(&self, id: &str) -> Option<&Value> {
        self.kept.get(id)
    }

    /// Remembers the native call a relayed call id stands for.
    pub fn remember(&mut self, id: &str, native: &Value) {
        if !truthy(native) {
            return;
        }
        self.kept.insert(id.to_owned(), native.clone());
        if self.kept.len() > 500 {
            self.kept.shift_remove_index(0);
        }
    }
}

static DATA_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^data:([^;,]+);base64,(.*)$").expect("a fixed pattern"));

/// A picture: its type and its data.
struct File {
    mime: String,
    data: String,
}

/// A message's content (a string or Chat Completions parts) as text and pictures.
fn content_of(content: &Value) -> (String, Vec<File>) {
    if let Some(text) = content.as_str() {
        return (text.to_owned(), Vec::new());
    }
    let (mut text, mut files) = (Vec::new(), Vec::new());
    for part in content.as_array().into_iter().flatten() {
        if part.text("type") == Some("text") && part.at("text").is_string() {
            text.push(part.text("text").unwrap_or_default().to_owned());
        } else if part.text("type") == Some("image_url") {
            let image = part.at("image_url");
            let url = if image.is_string() { image } else { image.at("url") };
            let shown = if url.is_null() { String::new() } else { js::string(url) };
            if let Some(found) = DATA_URL.captures(&shown) {
                files.push(File { mime: found[1].to_owned(), data: found[2].chars().filter(|char| !js::is_space(*char)).collect() });
            } else if truthy(url) {
                text.push(format!("[Picture: {shown}]"));
            }
        }
    }
    (text.join("\n"), files)
}

fn data_uri(file: &File) -> String {
    format!("data:{};base64,{}", file.mime, file.data)
}

/// A Chat Completions request as an OpenCode session.
pub struct Transcript {
    /// Every system and developer message, in order.
    pub system: String,
    /// The conversation up to its last turn, as OpenCode's transcript import takes it.
    pub messages: Vec<Value>,
    /// The last turn: the person's text and pictures, or [`CONTINUE`] after tool results.
    pub prompt: Value,
}

/// What `transcript` takes besides the request.
pub struct TranscriptOptions<'a> {
    /// The model the session runs, given to each assistant message.
    pub model: Option<Value>,
    /// The time the session is made (ms since 1970).
    pub now: i64,
    pub natives: &'a Natives,
    /// Makes a message id.
    pub id: &'a mut dyn FnMut() -> String,
}

/// A fresh message id.
pub fn message_id() -> String {
    format!("msg_{}", hex(&bk_base::random_bytes::<12>()))
}

const ZERO: &str = r#"{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}"#;

/// The request as an OpenCode session: each tool call is named as OpenCode lists it, with the
/// result the request gives it. Refuses a request with no turn.
pub fn transcript(body: &Value, names: &RelayNames, options: TranscriptOptions<'_>) -> Result<Transcript, PlanError> {
    let TranscriptOptions { model, now, natives, id } = options;
    let zero: Value = serde_json::from_str(ZERO).unwrap_or(Value::Null);
    let (mut system, mut turns) = (Vec::new(), Vec::new());
    for message in body.list("messages") {
        match message.text("role") {
            Some("system" | "developer") => {
                let (text, _) = content_of(message.at("content"));
                if !text.is_empty() {
                    system.push(text);
                }
            }
            Some("user" | "assistant" | "tool") => turns.push(message),
            _ => {}
        }
    }
    let Some(last) = turns.last().copied() else {
        return Err(PlanError::new(400, "invalid_request_error", "A request to an OpenCode model needs at least one turn."));
    };
    let head = if last.text("role") == Some("user") { &turns[..turns.len() - 1] } else { &turns[..] };
    let mut messages: Vec<Value> = Vec::new();
    // Where each tool call's part is, to give it its result.
    let mut calls: HashMap<String, (usize, usize)> = HashMap::new();
    let mut clock = now - (head.len() as i64 + 1) * 10;
    let mut tick = || {
        clock += 10;
        clock
    };
    for message in head {
        match message.text("role") {
            Some("user") => {
                let (text, files) = content_of(message.at("content"));
                let mut entry = Map::new();
                entry.insert("id".into(), id().into());
                entry.insert("type".into(), "user".into());
                entry.insert("time".into(), json!({"created": tick()}));
                entry.insert("text".into(), text.into());
                if !files.is_empty() {
                    entry.insert(
                        "files".into(),
                        files.iter().map(|file| json!({"mime": file.mime, "data": file.data, "source": {"type": "inline"}})).collect::<Vec<_>>().into(),
                    );
                }
                messages.push(Value::Object(entry));
            }
            Some("assistant") => {
                let created = tick();
                let mut content: Vec<Value> = Vec::new();
                let (text, _) = content_of(message.at("content"));
                if !text.is_empty() {
                    content.push(json!({"type": "text", "text": text}));
                }
                for call in message.list("tool_calls") {
                    if !truthy(call.at("id")) || !truthy(call.at("function").at("name")) {
                        continue;
                    }
                    let arguments = call.at("function").at("arguments");
                    let said = if truthy(arguments) { js::string(arguments) } else { "{}".to_owned() };
                    let input = match serde_json::from_str::<Value>(&said) {
                        Ok(parsed) if parsed.is_object() => parsed,
                        Ok(_) => json!({}),
                        // Arguments the model wrote badly stay as they were said, for the model to read.
                        Err(_) => json!({"arguments": js::string(arguments)}),
                    };
                    let call_id = call.at("id");
                    let mut part = Map::new();
                    part.insert("type".into(), "tool".into());
                    part.insert("id".into(), call_id.clone());
                    part.insert("name".into(), names.native(&js::string(call.at("function").at("name"))).into());
                    part.insert("executed".into(), false.into());
                    if let Some(native) = call_id.as_str().and_then(|key| natives.get(key)) {
                        part.insert("native".into(), native.clone());
                    }
                    part.insert(
                        "state".into(),
                        json!({"status": "error", "input": input, "error": {"type": "aborted", "message": "No result was given for this call."}}),
                    );
                    part.insert("time".into(), json!({"created": created}));
                    calls.insert(js::stringify(call_id), (messages.len(), content.len()));
                    content.push(Value::Object(part));
                }
                let finish = if content.iter().any(|part| part.text("type") == Some("tool")) { "tool-calls" } else { "stop" };
                let mut entry = Map::new();
                entry.insert("id".into(), id().into());
                entry.insert("type".into(), "assistant".into());
                entry.insert("agent".into(), RELAY_AGENT.into());
                if let Some(model) = model.as_ref().filter(|model| truthy(model)) {
                    entry.insert("model".into(), model.clone());
                }
                entry.insert("time".into(), json!({"created": created, "completed": tick()}));
                entry.insert("cost".into(), 0.into());
                entry.insert("tokens".into(), zero.clone());
                entry.insert("finish".into(), finish.into());
                entry.insert("content".into(), content.into());
                messages.push(Value::Object(entry));
            }
            _ => {
                let Some(&(at, index)) = calls.get(&js::stringify(message.at("tool_call_id"))) else { continue };
                let (text, files) = content_of(message.at("content"));
                let mut content: Vec<Value> = Vec::new();
                if !text.is_empty() {
                    content.push(json!({"type": "text", "text": text}));
                }
                content.extend(files.iter().map(|file| json!({"type": "file", "uri": data_uri(file), "mime": file.mime})));
                let part = &mut messages[at]["content"][index];
                let input = part.at("state").at("input").clone();
                part["state"] = json!({"status": "completed", "input": input, "content": if content.is_empty() { vec![json!({"type": "text", "text": "(no output)"})] } else { content }});
                let created = part.at("time").at("created").clone();
                if let Some(time) = part.get_mut("time").and_then(Value::as_object_mut) {
                    time.insert("ran".into(), created);
                    time.insert("completed".into(), tick().into());
                }
            }
        }
    }
    let (text, files) = if last.text("role") == Some("user") { content_of(last.at("content")) } else { (CONTINUE.to_owned(), Vec::new()) };
    let mut prompt = Map::new();
    prompt.insert("text".into(), text.into());
    if !files.is_empty() {
        prompt.insert(
            "files".into(),
            files.iter().enumerate().map(|(index, file)| json!({"uri": data_uri(file), "name": format!("picture-{}", index + 1)})).collect::<Vec<_>>().into(),
        );
    }
    Ok(Transcript { system: system.join("\n\n"), messages, prompt: Value::Object(prompt) })
}

/// The chunks of a Chat Completions stream put together as one completion (a request with `stream: false`).
#[derive(Default)]
pub struct Completion {
    head: Option<(Value, Value, Value)>,
    content: String,
    reasoning: String,
    calls: Vec<Option<Value>>,
    finish: Option<Value>,
    usage: Option<Value>,
}

impl Completion {
    /// An empty completion.
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes one chunk.
    pub fn take(&mut self, chunk: &Value) {
        if self.head.is_none() {
            self.head = Some((chunk.at("id").clone(), chunk.at("created").clone(), chunk.at("model").clone()));
        }
        if truthy(chunk.at("usage")) {
            self.usage = Some(chunk.at("usage").clone());
        }
        for choice in chunk.list("choices") {
            let delta = choice.at("delta");
            if truthy(delta.at("content")) {
                self.content.push_str(&js::string(delta.at("content")));
            }
            if truthy(delta.at("reasoning_content")) {
                self.reasoning.push_str(&js::string(delta.at("reasoning_content")));
            }
            for call in delta.list("tool_calls") {
                // A call with no index isn't an item of the list.
                let Some(index) = call.at("index").as_u64().filter(|index| *index < 1024).map(|index| index as usize) else { continue };
                if self.calls.len() <= index {
                    self.calls.resize(index + 1, None);
                }
                let entry = self.calls[index].get_or_insert_with(|| {
                    // The id keeps its place at the front even when it comes later; a call that never gets one has none (see `message`).
                    let mut entry = Map::new();
                    entry.insert("id".into(), call.at("id").clone());
                    entry.insert("type".into(), "function".into());
                    entry.insert("function".into(), json!({"name": "", "arguments": ""}));
                    Value::Object(entry)
                });
                if truthy(call.at("id")) {
                    entry["id"] = call.at("id").clone();
                }
                let function = call.at("function");
                if truthy(function.at("name")) {
                    entry["function"]["name"] = function.at("name").clone();
                }
                if truthy(function.at("arguments")) {
                    let so_far = entry["function"].text("arguments").unwrap_or_default().to_owned();
                    entry["function"]["arguments"] = format!("{so_far}{}", js::string(function.at("arguments"))).into();
                }
            }
            if truthy(choice.at("finish_reason")) {
                self.finish = Some(choice.at("finish_reason").clone());
            }
        }
    }

    /// The completion.
    pub fn message(&self) -> Value {
        let mut out = Map::new();
        let (id, created, model) = self.head.clone().unwrap_or((Value::Null, Value::Null, Value::Null));
        let put = |out: &mut Map, key: &str, value: Value| {
            if !value.is_null() {
                out.insert(key.into(), value);
            }
        };
        put(&mut out, "id", id);
        out.insert("object".into(), "chat.completion".into());
        put(&mut out, "created", created);
        put(&mut out, "model", model);
        let mut message = Map::new();
        message.insert("role".into(), "assistant".into());
        message.insert("content".into(), if self.content.is_empty() { Value::Null } else { self.content.clone().into() });
        if !self.reasoning.is_empty() {
            message.insert("reasoning_content".into(), self.reasoning.clone().into());
        }
        if !self.calls.is_empty() {
            let calls: Vec<Value> = self
                .calls
                .iter()
                .flatten()
                .map(|call| {
                    let mut call = call.clone();
                    if call.at("id").is_null() {
                        call.drop_field("id");
                    }
                    call
                })
                .collect();
            message.insert("tool_calls".into(), calls.into());
        }
        let finish = self.finish.clone().unwrap_or_else(|| "stop".into());
        out.insert("choices".into(), json!([{"index": 0, "message": message, "finish_reason": finish}]));
        if let Some(usage) = &self.usage {
            out.insert("usage".into(), usage.clone());
        }
        Value::Object(out)
    }
}

/// OpenCode's tokens as Chat Completions usage.
pub fn usage_of(tokens: &Value) -> Option<Value> {
    if !truthy(tokens) {
        return None;
    }
    let number = |value: &Value| if value.is_null() { 0.0 } else { js::to_number(value) };
    let cache = tokens.at("cache");
    let cached = number(cache.at("read"));
    let prompt = number(tokens.at("input")) + cached + number(cache.at("write"));
    let reasoning = number(tokens.at("reasoning"));
    let reply = number(tokens.at("output")) + reasoning;
    let put = json::number;
    Some(json!({
        "prompt_tokens": put(prompt),
        "completion_tokens": put(reply),
        "total_tokens": put(prompt + reply),
        "prompt_tokens_details": {"cached_tokens": put(cached)},
        "completion_tokens_details": {"reasoning_tokens": put(reasoning)}
    }))
}

static LENGTH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"length|max_tokens|max-tokens").expect("a fixed pattern"));
static FILTERED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"content[-_]filter|safety").expect("a fixed pattern"));

/// The finish reason of a Chat Completions chunk for OpenCode's own.
pub fn finish_of(raw: &Value) -> &'static str {
    let value = if raw.is_null() { String::new() } else { js::string(raw) }.to_lowercase();
    if LENGTH.is_match(&value) {
        "length"
    } else if FILTERED.is_match(&value) {
        "content_filter"
    } else {
        "stop"
    }
}

/// An OpenCode failure as the harness should hear it.
pub fn failure(error: &Value, fallback: &str) -> PlanError {
    let status = error.at("status").as_i64().filter(|status| (400..=599).contains(status)).map_or(502, |status| status as u16);
    let kind = match status {
        429 => "rate_limit_error",
        401 | 403 => "authentication_error",
        400 => "invalid_request_error",
        _ => "api_error",
    };
    let message = error.at("message");
    PlanError::new(status, kind, if truthy(message) { js::string(message) } else { fallback.to_owned() })
}

/// The part of `text` that follows `streamed`, when it starts with it. An end event can hold the
/// last part of a section; a rewrite is never replayed as a suffix.
pub fn missing_text(streamed: &str, text: &Value) -> String {
    text.as_str().and_then(|text| text.strip_prefix(streamed)).unwrap_or_default().to_owned()
}

/// What `Follow` asks of the host after an event.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Taken {
    /// OpenCode is to be stopped before it runs the tools.
    pub stop: bool,
    /// The step is written; wait [`USAGE_WAIT_MS`] for what it used, then call [`Follow::expire`].
    pub wait: bool,
}

struct Called {
    index: usize,
    named: bool,
    argued: bool,
    name: Option<String>,
}

/// Reads one session's events into Chat Completions chunks, for the first step only.
pub struct Follow {
    session: String,
    id: String,
    created: i64,
    model: Value,
    names: RelayNames,
    emit: Box<dyn FnMut(Value) + Send>,
    spent: HashSet<String>,
    natives: Option<Arc<std::sync::Mutex<Natives>>>,
    step: Option<String>,
    began: bool,
    section: String,
    calls: IndexMap<String, Called>,
    streamed: bool,
    outcome: Option<Result<(), PlanError>>,
}

impl Follow {
    /// `id` names the chunks (`chatcmpl-…`); `spent` is the steps earlier requests of the same
    /// session id took, which are never this one's.
    pub fn new(session: &str, id: String, created: i64, model: Value, names: RelayNames, spent: HashSet<String>, emit: Box<dyn FnMut(Value) + Send>) -> Self {
        Self {
            session: session.to_owned(),
            id,
            created,
            model,
            names,
            emit,
            spent,
            natives: None,
            step: None,
            began: false,
            section: String::new(),
            calls: IndexMap::new(),
            streamed: false,
            outcome: None,
        }
    }

    /// Keeps what OpenCode says of each tool call here.
    pub fn remembering(mut self, natives: Arc<std::sync::Mutex<Natives>>) -> Self {
        self.natives = Some(natives);
        self
    }

    /// The first step this request took, for the next request of the same session id to leave alone.
    pub fn steps(&self) -> Vec<String> {
        self.step.iter().cloned().collect()
    }

    /// How it ended: none while it goes on.
    pub fn outcome(&self) -> Option<&Result<(), PlanError>> {
        self.outcome.as_ref()
    }

    fn chunk(&mut self, delta: Value, finish: Value) {
        let chunk = json!({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]});
        (self.emit)(chunk);
    }

    fn say(&mut self, mut delta: Map) {
        if !self.began {
            self.began = true;
            let mut first = Map::new();
            first.insert("role".into(), "assistant".into());
            first.append(&mut delta);
            delta = first;
        }
        self.chunk(Value::Object(delta), Value::Null);
    }

    fn end(&mut self, finish: &Value, tokens: &Value) {
        if self.outcome.is_some() {
            return;
        }
        self.outcome = Some(Ok(()));
        if !self.began {
            self.say(json!({"content": ""}).as_object().cloned().unwrap_or_default());
        }
        let finish = if self.calls.is_empty() { finish_of(finish) } else { "tool_calls" };
        self.chunk(json!({}), finish.into());
        if let Some(usage) = usage_of(tokens) {
            let chunk = json!({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [], "usage": usage});
            (self.emit)(chunk);
        }
    }

    /// Ends the reply with a failure, when it hasn't ended.
    pub fn fail(&mut self, error: PlanError) {
        if self.outcome.is_none() {
            self.outcome = Some(Err(error));
        }
    }

    /// The wait for what a stopped step used is over: the reply ends as it is.
    pub fn expire(&mut self) {
        self.end(&Value::Null, &Value::Null);
    }

    fn call(&mut self, data: &Value, name: Option<&Value>) -> (usize, bool) {
        let key = js::stringify(data.at("id"));
        let count = self.calls.len();
        let entry = self.calls.entry(key).or_insert_with(|| Called { index: count, named: false, argued: false, name: None });
        let wanted = name.filter(|name| truthy(name)).map(js::string);
        if !entry.named && (wanted.is_some() || entry.name.is_some()) {
            entry.named = true;
            entry.name = wanted.or_else(|| entry.name.clone());
            let index = entry.index;
            let original = self.names.original(self.calls.get(&js::stringify(data.at("id"))).and_then(|entry| entry.name.as_deref()).unwrap_or_default());
            let mut delta = Map::new();
            delta.insert(
                "tool_calls".into(),
                json!([{"index": index, "id": data.at("id"), "type": "function", "function": {"name": original, "arguments": ""}}]),
            );
            self.say(delta);
        }
        let entry = &self.calls[&js::stringify(data.at("id"))];
        (entry.index, entry.argued)
    }

    /// Takes one event of the session.
    pub fn take(&mut self, kind: &str, data: &Value) -> Taken {
        let mut taken = Taken::default();
        if self.outcome.is_some() || data.text("sessionID") != Some(self.session.as_str()) {
            return taken;
        }
        // An earlier request's step under the same session id (a late event) is never this one's.
        if let Some(message) = data.text("assistantMessageID").filter(|message| !message.is_empty()) {
            if self.spent.contains(message) {
                return taken;
            }
            // Only the first step is this request's: what OpenCode does after it is never the harness's.
            let step = self.step.get_or_insert_with(|| message.to_owned());
            if step != message {
                return taken;
            }
        }
        match kind {
            "session.text.started" => self.section.clear(),
            "session.text.delta" => {
                if truthy(data.at("delta")) {
                    let delta = js::string(data.at("delta"));
                    self.section.push_str(&delta);
                    self.say(json!({"content": delta}).as_object().cloned().unwrap_or_default());
                }
            }
            "session.text.ended" => {
                let suffix = missing_text(&self.section, data.at("text"));
                self.section.clear();
                if !suffix.is_empty() {
                    self.say(json!({"content": suffix}).as_object().cloned().unwrap_or_default());
                }
            }
            "session.reasoning.delta" => {
                if truthy(data.at("delta")) {
                    self.say(json!({"reasoning_content": js::string(data.at("delta"))}).as_object().cloned().unwrap_or_default());
                }
            }
            "session.tool.input.started" => {
                self.call(data, Some(data.at("name")));
            }
            "session.tool.called" => {
                let known = self.calls.get(&js::stringify(data.at("id"))).and_then(|entry| entry.name.clone());
                let name = if data.at("name").is_null() { known.map(Value::from).unwrap_or(Value::Null) } else { data.at("name").clone() };
                let (index, argued) = self.call(data, Some(&name));
                if let (Some(natives), Some(id)) = (&self.natives, data.text("id")) {
                    natives.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remember(id, data.at("native"));
                }
                if !argued {
                    if let Some(entry) = self.calls.get_mut(&js::stringify(data.at("id"))) {
                        entry.argued = true;
                    }
                    let input = if data.at("input").is_null() { json!({}) } else { data.at("input").clone() };
                    let mut delta = Map::new();
                    delta.insert("tool_calls".into(), json!([{"index": index, "function": {"arguments": js::stringify(&input)}}]));
                    self.say(delta);
                }
            }
            "session.step.streamed" => {
                self.streamed = true;
                if !self.calls.is_empty() {
                    // The step is written and asks for tools: OpenCode is stopped before it runs them.
                    taken = Taken { stop: true, wait: true };
                }
            }
            "session.step.ended" => {
                let finish = if data.at("finish").is_null() { data.at("rawFinish") } else { data.at("finish") };
                self.end(finish, data.at("tokens"));
            }
            "session.step.failed" => {
                if self.streamed && !self.calls.is_empty() {
                    self.end(&Value::Null, data.at("tokens"));
                } else {
                    self.fail(failure(data.at("error"), "OpenCode couldn't finish this reply."));
                }
            }
            "session.execution.failed" => self.fail(failure(data.at("error"), "OpenCode couldn't finish this reply.")),
            "session.execution.succeeded" => self.end(&Value::Null, &Value::Null),
            "session.execution.interrupted" => {
                if self.streamed {
                    self.end(&Value::Null, &Value::Null);
                } else {
                    self.fail(PlanError::new(502, "api_error", "OpenCode stopped before the reply was written."));
                }
            }
            _ => {}
        }
        taken
    }
}
