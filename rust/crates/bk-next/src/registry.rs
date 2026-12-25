//! The registries by which the gateway and the sessions talk to each other
//! (`harness/botkins-sessions.mjs`, `botkins-timing.mjs`, `botkins-results.mjs`).
//!
//! The engine's config holds one provider per connection and one agent whose system text is a
//! placeholder, so it never changes per chat or turn. The gateway finds a request's session here
//! by the engine's session id, puts the session's prompt in place of the placeholder, filters the
//! tool results the request carries, and reports when a request went out and when the answer began.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex, MutexGuard},
};

use bk_ipc::BoxFuture;
use serde_json::{Map, Value};

/// The header the engine names its session in, on every model request.
pub const SESSION_HEADER: &str = "x-opencode-session-id";
/// The stable agent's system text in the engine's config.
pub const PROMPT_PLACEHOLDER: &str = "<<botkins-session-prompt>>";
/// What the native warmer appends as a transient user message, in all three protocols.
pub const WARMING_PROMPT: &str = "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK.";
/// What a tool result becomes when its secrets couldn't be checked: never the original.
pub const WITHHELD: &str = "[Tool output withheld because secrets could not be checked.]";
/// Said when a request has tool results and their session has no filter.
pub const UNCHECKED: &str = "The Botkins harness couldn't check this request's tool results, so it wasn't sent.";

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether a request is the native warmer's keep-alive. `api` is "responses", "messages" or "chat".
pub fn is_warming_request(body: &Value, api: &str) -> bool {
    let history = if api == "responses" { body.get("input") } else { body.get("messages") };
    let Some(last) = history.and_then(Value::as_array).and_then(|history| history.last()) else {
        return false;
    };
    if last.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    match last.get("content") {
        Some(Value::String(text)) => text == WARMING_PROMPT,
        Some(Value::Array(parts)) => {
            parts.len() == 1
                && matches!(parts[0].get("type").and_then(Value::as_str), Some("text" | "input_text"))
                && parts[0].get("text").and_then(Value::as_str) == Some(WARMING_PROMPT)
        }
        _ => false,
    }
}

/// Whether one frame of a model's reply ends the generation a steer could still interrupt: a tool
/// call, a terminal frame or an error. Once a call reaches the engine it may start at once, before
/// its tool event reaches the host.
pub fn generation_ends(event: &Value) -> bool {
    const ENDINGS: [&str; 6] = ["error", "message_stop", "message_delta", "response.completed", "response.incomplete", "response.failed"];
    if !event.is_object() || event.get("error").is_some_and(bk_base::json::truthy) {
        return true;
    }
    let kind = event.get("type").and_then(Value::as_str).unwrap_or_default();
    if ENDINGS.contains(&kind) || kind.contains("call") {
        return true;
    }
    if event.pointer("/content_block/type").and_then(Value::as_str).is_some_and(|kind| kind.contains("tool")) {
        return true;
    }
    if event.pointer("/item/type").and_then(Value::as_str).is_some_and(|kind| kind.contains("call")) {
        return true;
    }
    event.get("choices").and_then(Value::as_array).is_some_and(|choices| {
        choices.iter().any(|choice| {
            choice.get("finish_reason").is_some_and(bk_base::json::truthy)
                || choice.pointer("/delta/tool_calls").is_some_and(bk_base::json::truthy)
                || choice.pointer("/delta/function_call").is_some_and(bk_base::json::truthy)
        })
    })
}

/// What the gateway needs of one engine session.
#[derive(Clone)]
pub struct SessionEntry {
    /// Which session owns this entry; a newer one may have taken it over.
    pub owner: u64,
    /// The session's bridge name, which its route carries.
    pub bridge: String,
    pub prompt: String,
    pub compaction_prompt: String,
    pub code_mode: bool,
    /// Each connection's name to the session's own gateway path for it.
    pub routes: BTreeMap<String, String>,
    pub max_output_tokens: Option<u64>,
    /// In plan mode, the only tools a request may carry.
    pub allowed_plan_tools: Option<Vec<String>>,
    pub output_schema: Option<Value>,
    /// Native tools a plugin profile leaves out.
    pub denied_native_tools: Option<Vec<String>>,
    /// Whether a keep-alive may spend tokens now.
    pub can_warm: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Told what a finished keep-alive used.
    pub on_warm: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    /// Says what a compacted conversation starts with.
    pub history: Option<HistoryHook>,
}

/// The newest thing a summary has read (`bk_gateway::history::Covers`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Covers {
    /// The result of this tool call.
    Call(String),
    /// A message with this text.
    Text(String),
}

/// What the gateway asks a session about the history in one request (`bk_gateway::history::HistoryAsk`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryAsk {
    /// The message a compacted conversation starts with, as the engine wrote it.
    pub checkpoint: Option<String>,
    /// Whether the request asks for a summary, and how far that will reach.
    pub summary: bool,
    pub covers: Option<Covers>,
    /// The bytes of text the model reads in it.
    pub bytes: usize,
    /// The most the reply may be, in tokens.
    pub reply: u64,
}

/// What the session answers.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryAnswer {
    /// What the first message is to be instead.
    pub checkpoint: Option<String>,
    /// The summary asked for, when there is one already.
    pub summary: Option<String>,
    /// The session's system prompt from this request on, when it changes.
    pub prompt: Option<String>,
}

pub type HistoryHook = Arc<dyn Fn(HistoryAsk) -> BoxFuture<HistoryAnswer> + Send + Sync>;

/// The engine's session ids and what the gateway knows of each.
#[derive(Default)]
pub struct Sessions {
    by_engine_id: Mutex<HashMap<String, SessionEntry>>,
}

impl Sessions {
    pub fn set(&self, engine_id: &str, entry: SessionEntry) {
        if !engine_id.is_empty() {
            locked(&self.by_engine_id).insert(engine_id.to_owned(), entry);
        }
    }

    pub fn get(&self, engine_id: &str) -> Option<SessionEntry> {
        locked(&self.by_engine_id).get(engine_id).cloned()
    }

    /// Removes an entry; given an `owner`, only while that session still owns it.
    pub fn delete(&self, engine_id: &str, owner: Option<u64>) -> bool {
        let mut entries = locked(&self.by_engine_id);
        if entries.get(engine_id).is_some_and(|entry| owner.is_none_or(|owner| entry.owner == owner)) {
            entries.remove(engine_id);
            return true;
        }
        false
    }

    pub fn clear(&self) {
        locked(&self.by_engine_id).clear();
    }
}

/// The gateway route a connection's provider entry points at: `/botkins/c/<name>`, as `(name, rest)`.
pub fn connection_route(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/c/")?;
    let (name, after) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    (!name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')))
        .then(|| (name.to_owned(), after.to_owned()))
}

/// One tool result the gateway asks a session to check.
#[derive(Clone, Debug, PartialEq)]
pub struct ResultCall {
    pub id: Option<String>,
    pub text: String,
    /// Whether it is the newest result of the request.
    pub last: bool,
    /// The call the request itself holds for it: its name and input.
    pub call: Option<(String, Value)>,
}

pub type ResultFilter = Arc<dyn Fn(ResultCall) -> BoxFuture<Result<String, crate::failure::Failure>> + Send + Sync>;
/// `(phase, at)`: "request", "response", "cacheWrites", "toolSchema" or "contextBreakdown", with its value.
pub type TimingHook = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Every registry the gateway reads.
#[derive(Default)]
pub struct Registries {
    pub sessions: Sessions,
    results: Mutex<HashMap<String, (u64, ResultFilter)>>,
    timings: Mutex<HashMap<String, (u64, TimingHook)>>,
    retention: Mutex<HashMap<String, String>>,
}

impl Registries {
    pub fn set_filter(&self, bridge: &str, owner: u64, filter: ResultFilter) {
        locked(&self.results).insert(bridge.to_owned(), (owner, filter));
    }

    pub fn delete_filter(&self, bridge: &str, owner: u64) {
        let mut filters = locked(&self.results);
        if filters.get(bridge).is_some_and(|(held, _)| *held == owner) {
            filters.remove(bridge);
        }
    }

    pub fn filter(&self, bridge: &str) -> Option<ResultFilter> {
        locked(&self.results).get(bridge).map(|(_, filter)| filter.clone())
    }

    pub fn set_timing(&self, bridge: &str, owner: u64, hook: TimingHook) {
        locked(&self.timings).insert(bridge.to_owned(), (owner, hook));
    }

    pub fn delete_timing(&self, bridge: &str, owner: u64) {
        let mut hooks = locked(&self.timings);
        if hooks.get(bridge).is_some_and(|(held, _)| *held == owner) {
            hooks.remove(bridge);
            self.delete_retention(bridge);
        }
    }

    pub fn timing(&self, bridge: &str) -> Option<TimingHook> {
        locked(&self.timings).get(bridge).map(|(_, hook)| hook.clone())
    }

    pub fn set_retention(&self, bridge: &str, retention: &str) {
        if !bridge.is_empty() {
            locked(&self.retention).insert(bridge.to_owned(), retention.to_owned());
        }
    }

    pub fn retention(&self, bridge: &str) -> Option<String> {
        locked(&self.retention).get(bridge).cloned()
    }

    pub fn delete_retention(&self, bridge: &str) {
        locked(&self.retention).remove(bridge);
    }
}

fn arguments_of(value: &Value) -> Value {
    match value {
        Value::Object(_) => value.clone(),
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(parsed @ Value::Object(_)) => parsed,
            _ => Value::Object(Map::new()),
        },
        _ => Value::Object(Map::new()),
    }
}

/// Each tool call the request itself holds, by its id. Read from the request, not from the
/// session's events, so a result is filtered the same way on every request: after a restart, and
/// before the engine's event for the call has arrived.
fn calls(body: &Value, api: &str) -> HashMap<String, (String, Value)> {
    let mut out = HashMap::new();
    let mut add = |id: Option<&Value>, name: Option<&Value>, input: &Value| {
        let (Some(id), Some(Value::String(name))) = (id, name) else { return };
        let id = match id {
            Value::String(text) if !text.is_empty() => text.clone(),
            Value::Number(number) => number.to_string(),
            _ => return,
        };
        out.insert(id, (name.clone(), arguments_of(input)));
    };
    let list = |key: &str| body.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let null = Value::Null;
    match api {
        "messages" => {
            for message in list("messages") {
                if message.get("role").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                for part in message.get("content").and_then(Value::as_array).into_iter().flatten() {
                    if part.get("type").and_then(Value::as_str) == Some("tool_use") {
                        add(part.get("id"), part.get("name"), part.get("input").unwrap_or(&null));
                    }
                }
            }
        }
        "responses" => {
            for item in list("input") {
                if item.get("type").and_then(Value::as_str) == Some("function_call") {
                    add(item.get("call_id"), item.get("name"), item.get("arguments").unwrap_or(&null));
                }
            }
        }
        _ => {
            for message in list("messages") {
                if message.get("role").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                for call in message.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
                    add(call.get("id"), call.pointer("/function/name"), call.pointer("/function/arguments").unwrap_or(&null));
                }
            }
        }
    }
    out
}

/// Where each tool result of a request is: its id and the JSON pointer of its text.
fn results(body: &Value, api: &str) -> Vec<(Option<String>, String)> {
    fn id_text(value: Option<&Value>) -> Option<String> {
        match value {
            Some(Value::String(text)) => Some(text.clone()),
            Some(Value::Number(number)) => Some(number.to_string()),
            _ => None,
        }
    }
    fn texts(holder: &Value, at: &str, key: &str, id: &Option<String>, out: &mut Vec<(Option<String>, String)>) {
        match holder.get(key) {
            Some(Value::String(_)) => out.push((id.clone(), format!("{at}/{key}"))),
            Some(Value::Array(parts)) => {
                for (index, part) in parts.iter().enumerate() {
                    let here = format!("{at}/{key}/{index}");
                    if part.get("text").is_some_and(Value::is_string) {
                        out.push((id.clone(), format!("{here}/text")));
                    } else if part.get("content").is_some_and(Value::is_array) {
                        texts(part, &here, "content", id, out);
                    } else if part.get("content").is_some_and(Value::is_string) {
                        out.push((id.clone(), format!("{here}/content")));
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    let items = |key: &str| body.get(key).and_then(Value::as_array);
    match api {
        "messages" => {
            for (m, message) in items("messages").into_iter().flatten().enumerate() {
                for (b, block) in message.get("content").and_then(Value::as_array).into_iter().flatten().enumerate() {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        texts(block, &format!("/messages/{m}/content/{b}"), "content", &id_text(block.get("tool_use_id")), &mut out);
                    }
                }
            }
        }
        "responses" => {
            for (i, item) in items("input").into_iter().flatten().enumerate() {
                if item.get("type").and_then(Value::as_str) == Some("function_call_output") {
                    texts(item, &format!("/input/{i}"), "output", &id_text(item.get("call_id")), &mut out);
                }
            }
        }
        _ => {
            for (m, message) in items("messages").into_iter().flatten().enumerate() {
                if message.get("role").and_then(Value::as_str) == Some("tool") {
                    texts(message, &format!("/messages/{m}"), "content", &id_text(message.get("tool_call_id")), &mut out);
                }
            }
        }
    }
    out
}

/// Runs every tool result of a request through its session's filter, in place, with the call the
/// request holds for it. Fails when the request has results and no filter. A filter that fails
/// withholds that result: the original is never passed on. Answers how many results there were.
pub async fn filter_results(body: &mut Value, api: &str, filter: Option<&ResultFilter>) -> Result<usize, String> {
    let found = results(body, api);
    if found.is_empty() {
        return Ok(0);
    }
    let Some(filter) = filter else { return Err(UNCHECKED.to_owned()) };
    let held = calls(body, api);
    for (index, (id, pointer)) in found.iter().enumerate() {
        let text = body.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_owned();
        let call = held.get(id.as_deref().unwrap_or_default()).cloned();
        let checked = filter(ResultCall { id: id.clone(), text, last: index == found.len() - 1, call }).await.unwrap_or_else(|_| WITHHELD.to_owned());
        if let Some(slot) = body.pointer_mut(pointer) {
            *slot = Value::String(checked);
        }
    }
    Ok(found.len())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn upper() -> ResultFilter {
        Arc::new(|call: ResultCall| {
            Box::pin(async move {
                let name = call.call.map(|(name, _)| name).unwrap_or_default();
                Ok(format!("{}:{name}:{}", call.text, call.last))
            })
        })
    }

    #[tokio::test]
    async fn every_result_of_every_format_is_filtered_with_its_call() {
        let mut chat = json!({"messages": [
            {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "read", "arguments": "{\"path\":\"a\"}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "one"},
            {"role": "tool", "tool_call_id": "c2", "content": [{"type": "text", "text": "two"}]}
        ]});
        assert_eq!(filter_results(&mut chat, "chat", Some(&upper())).await, Ok(2));
        assert_eq!(chat["messages"][1]["content"], "one:read:false");
        assert_eq!(chat["messages"][2]["content"][0]["text"], "two::true");

        let mut responses = json!({"input": [
            {"type": "function_call", "call_id": "x", "name": "shell", "arguments": {"command": "ls"}},
            {"type": "function_call_output", "call_id": "x", "output": "out"}
        ]});
        assert_eq!(filter_results(&mut responses, "responses", Some(&upper())).await, Ok(1));
        assert_eq!(responses["input"][1]["output"], "out:shell:true");

        let mut messages = json!({"messages": [
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t", "name": "grep", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": [{"type": "text", "text": "hit"}]}]}
        ]});
        assert_eq!(filter_results(&mut messages, "messages", Some(&upper())).await, Ok(1));
        assert_eq!(messages["messages"][1]["content"][0]["content"][0]["text"], "hit:grep:true");
    }

    #[tokio::test]
    async fn a_request_with_results_and_no_filter_is_refused_and_a_failing_filter_withholds() {
        let mut body = json!({"messages": [{"role": "tool", "tool_call_id": "c", "content": "secret"}]});
        assert_eq!(filter_results(&mut body, "chat", None).await, Err(UNCHECKED.to_owned()));
        let failing: ResultFilter = Arc::new(|_| Box::pin(async { Err(crate::failure::Failure::new("no")) }));
        assert_eq!(filter_results(&mut body, "chat", Some(&failing)).await, Ok(1));
        assert_eq!(body["messages"][0]["content"], WITHHELD);
        let mut none = json!({"messages": []});
        assert_eq!(filter_results(&mut none, "chat", None).await, Ok(0));
    }

    #[test]
    fn a_keep_alive_and_the_end_of_a_generation_are_told_apart() {
        let body = json!({"input": [{"role": "user", "content": [{"type": "input_text", "text": WARMING_PROMPT}]}]});
        assert!(is_warming_request(&body, "responses") && !is_warming_request(&body, "chat"));
        assert!(generation_ends(&json!({"type": "response.completed"})));
        assert!(generation_ends(&json!({"type": "content_block_start", "content_block": {"type": "tool_use"}})));
        assert!(generation_ends(&json!({"choices": [{"delta": {"tool_calls": [{}]}}]})));
        assert!(!generation_ends(&json!({"type": "content_block_delta", "delta": {"text": "x"}})));
    }

    #[test]
    fn a_route_names_its_connection() {
        assert_eq!(connection_route("/c/claude/v1/messages"), Some(("claude".into(), "/v1/messages".into())));
        assert_eq!(connection_route("/c/chatgpt"), Some(("chatgpt".into(), String::new())));
        assert_eq!(connection_route("/c/bad name"), None);
        assert_eq!(connection_route("/x"), None);
    }

    #[test]
    fn an_entry_is_removed_only_by_its_owner() {
        let sessions = Sessions::default();
        let entry = SessionEntry {
            owner: 1,
            bridge: "botkins-a".into(),
            prompt: "p".into(),
            compaction_prompt: String::new(),
            code_mode: false,
            routes: BTreeMap::new(),
            max_output_tokens: None,
            allowed_plan_tools: None,
            output_schema: None,
            denied_native_tools: None,
            can_warm: Arc::new(|| false),
            on_warm: None,
            history: None,
        };
        sessions.set("ses_1", entry.clone());
        sessions.delete("ses_1", Some(2));
        assert!(sessions.get("ses_1").is_some());
        sessions.set("ses_1", SessionEntry { owner: 2, ..entry });
        sessions.delete("ses_1", Some(1));
        assert!(sessions.get("ses_1").is_some());
        sessions.delete("ses_1", Some(2));
        assert!(sessions.get("ses_1").is_none());
    }
}
