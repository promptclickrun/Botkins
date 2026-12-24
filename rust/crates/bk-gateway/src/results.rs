//! Tool results of the Botkins harness, on their way to the model. Follows
//! `desktop/desktop/harness/botkins-results.mjs`.
//!
//! The engine runs its own tools (read, shell, grep, file changes) and the person's MCP servers
//! itself, and puts their results in its next model request. Every such request goes through the
//! gateway, so the gateway is where those results get secret scrubbing and the plugins' post-tool
//! hooks. Each Botkins session registers its filter under its bridge name; a request with tool
//! results and no filter is refused.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    pin::Pin,
    sync::{Arc, RwLock},
};

use bk_base::{Json, Value, js, json::truthy};
use serde_json::json;

use crate::request_prompt::Api;

/// The text a result gets when its secrets couldn't be checked: never the original.
pub const WITHHELD: &str = "[Tool output withheld because secrets could not be checked.]";

/// What a request with tool results and no way to check them is refused with.
pub const UNCHECKED_MESSAGE: &str = "The Botkins harness couldn't check this request's tool results, so it wasn't sent.";

/// A request with tool results whose session can't check them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UncheckedResults;

/// The call a result answers, as the request itself holds it.
#[derive(Clone, Debug, PartialEq)]
pub struct HeldCall {
    pub name: String,
    pub input: Value,
}

/// One tool result given to a session's filter.
#[derive(Clone, Debug)]
pub struct ToolResult {
    /// The call's id, as the request has it.
    pub id: Option<Value>,
    pub text: String,
    pub is_last: bool,
    pub call: Option<HeldCall>,
}

/// What a filter answers: the text to send in the result's place, or none when it couldn't check it.
pub type FilterFuture = Pin<Box<dyn Future<Output = Option<String>> + Send>>;

/// A session's result filter.
pub type ResultFilter = Arc<dyn Fn(ToolResult) -> FilterFuture + Send + Sync>;

/// Each open Botkins session's result filter, by its bridge name.
#[derive(Default)]
pub struct ResultFilters {
    by_bridge: RwLock<HashMap<String, ResultFilter>>,
}

impl ResultFilters {
    /// Gives a session its filter.
    pub fn set(&self, bridge: &str, filter: ResultFilter) {
        self.by_bridge.write().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(bridge.to_owned(), filter);
    }

    /// Takes a session's filter away; given `filter`, only while it is still the session's.
    pub fn delete(&self, bridge: &str, filter: Option<&ResultFilter>) {
        let mut held = self.by_bridge.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        if filter.is_none_or(|filter| held.get(bridge).is_some_and(|own| Arc::ptr_eq(own, filter))) {
            held.remove(bridge);
        }
    }

    /// A session's filter, if it has one.
    pub fn get(&self, bridge: &str) -> Option<ResultFilter> {
        self.by_bridge.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(bridge).cloned()
    }
}

pub(crate) fn parsed_args(value: &Value) -> Value {
    if value.is_object() || value.is_array() {
        return value.clone();
    }
    let text = if value.is_null() { String::new() } else { js::string(value) };
    match serde_json::from_str::<Value>(&text) {
        Ok(parsed) if parsed.is_object() || parsed.is_array() => parsed,
        _ => json!({}),
    }
}

/// Each tool call the request itself holds, by its id. Read from the request, not from the
/// session's events, so a result is filtered the same way on every request: after a restart, and
/// before the engine's event for the call has arrived.
fn calls(body: &Value, api: Api) -> BTreeMap<String, HeldCall> {
    let mut out = BTreeMap::new();
    let mut add = |id: &Value, name: &Value, input: &Value| {
        if let (true, Some(name)) = (truthy(id), name.as_str()) {
            out.insert(js::string(id), HeldCall { name: name.to_owned(), input: parsed_args(input) });
        }
    };
    match api {
        Api::Messages => {
            for message in body.list("messages").iter().filter(|message| message.text("role") == Some("assistant")) {
                for part in message.list("content").iter().filter(|part| part.text("type") == Some("tool_use")) {
                    add(part.at("id"), part.at("name"), part.at("input"));
                }
            }
        }
        Api::Responses => {
            for item in body.list("input").iter().filter(|item| item.text("type") == Some("function_call")) {
                add(item.at("call_id"), item.at("name"), item.at("arguments"));
            }
        }
        Api::Chat => {
            for message in body.list("messages").iter().filter(|message| message.text("role") == Some("assistant")) {
                for call in message.list("tool_calls") {
                    add(call.at("id"), call.at("function").at("name"), call.at("function").at("arguments"));
                }
            }
        }
    }
    out
}

#[derive(Clone, Debug)]
pub(crate) enum Step {
    Key(String),
    Index(usize),
}

pub(crate) fn at_path<'a>(root: &'a mut Value, path: &[Step]) -> Option<&'a mut Value> {
    path.iter().try_fold(root, |value, step| match step {
        Step::Key(key) => value.get_mut(key.as_str()),
        Step::Index(index) => value.get_mut(*index),
    })
}

struct Slot {
    id: Option<Value>,
    path: Vec<Step>,
}

fn key(mut path: Vec<Step>, name: &str) -> Vec<Step> {
    path.push(Step::Key(name.to_owned()));
    path
}

fn index(mut path: Vec<Step>, at: usize) -> Vec<Step> {
    path.push(Step::Index(at));
    path
}

/// The texts a result holds: the field itself when it is text, else each part's `text`, its `content`
/// text, or the parts of its `content` list.
fn texts(holder: &Value, path: Vec<Step>, field: &str, id: &Value, out: &mut Vec<Slot>) {
    let slot = |path: Vec<Step>| Slot { id: (!id.is_null()).then(|| id.clone()), path };
    match holder.at(field) {
        Value::String(_) => out.push(slot(key(path, field))),
        Value::Array(parts) => {
            for (at, part) in parts.iter().enumerate() {
                let part_path = index(key(path.clone(), field), at);
                if part.at("text").is_string() {
                    out.push(slot(key(part_path, "text")));
                } else if part.at("content").is_array() {
                    texts(part, part_path, "content", id, out);
                } else if part.at("content").is_string() {
                    out.push(slot(key(part_path, "content")));
                }
            }
        }
        _ => {}
    }
}

/// Every tool result in a request, for the chat, Responses and Messages formats.
fn results(body: &Value, api: Api) -> Vec<Slot> {
    let mut out = Vec::new();
    match api {
        Api::Messages => {
            for (at, message) in body.list("messages").iter().enumerate() {
                for (block_at, block) in message.list("content").iter().enumerate() {
                    if block.text("type") == Some("tool_result") {
                        let path = index(key(index(key(Vec::new(), "messages"), at), "content"), block_at);
                        texts(block, path, "content", block.at("tool_use_id"), &mut out);
                    }
                }
            }
        }
        Api::Responses => {
            for (at, item) in body.list("input").iter().enumerate() {
                if item.text("type") == Some("function_call_output") {
                    texts(item, index(key(Vec::new(), "input"), at), "output", item.at("call_id"), &mut out);
                }
            }
        }
        Api::Chat => {
            for (at, message) in body.list("messages").iter().enumerate() {
                if message.text("role") == Some("tool") {
                    texts(message, index(key(Vec::new(), "messages"), at), "content", message.at("tool_call_id"), &mut out);
                }
            }
        }
    }
    out
}

/// Runs every tool result of a Botkins request through its session's filter, in place, with the
/// call the request holds for it. Refuses a request that has results and no filter. A filter that
/// fails withholds that result (`WITHHELD`), never passing the original on. Returns how many
/// results there were.
pub async fn filter_results(body: &mut Value, api: Api, filter: Option<&ResultFilter>) -> Result<usize, UncheckedResults> {
    let found = results(body, api);
    if found.is_empty() {
        return Ok(0);
    }
    let Some(filter) = filter else { return Err(UncheckedResults) };
    let held = calls(body, api);
    let count = found.len();
    for (at, slot) in found.into_iter().enumerate() {
        let Some(text) = at_path(body, &slot.path).and_then(|value| value.as_str().map(str::to_owned)) else { continue };
        let call = slot.id.as_ref().map_or_else(|| held.get(""), |id| held.get(&js::string(id))).cloned();
        let answer = filter(ToolResult { id: slot.id.clone(), text, is_last: at == count - 1, call }).await;
        if let Some(value) = at_path(body, &slot.path) {
            *value = Value::from(answer.unwrap_or_else(|| WITHHELD.to_owned()));
        }
    }
    Ok(count)
}
