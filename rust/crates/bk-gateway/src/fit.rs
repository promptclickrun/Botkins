//! The conversation the Botkins harness sends, fitted the way the legacy Botkins harness fits its
//! own before each model request. Follows the functions of
//! `desktop/desktop/harness/botkins-context.mjs`: only the newest images are kept and stale tool
//! output is cleared. The engine keeps the whole conversation; only what is sent changes, for the
//! three formats the `/botkins` routes carry. Tool output is cleared before images are counted.
//!
//! Both stay cache-safe: each session remembers which images it left out and which tool results it
//! cleared (`ContextState`), so every later request carries the same prefix until the next batch.

use std::collections::HashMap;

use bk_base::{Json, Value, js, json::JsonMut, json::truthy};
use indexmap::IndexMap;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    context::ContextState,
    images::{IMAGE_LEFT_OUT, ImageCapState, ImageSlots, KEEP_IMAGES, MAX_IMAGES, cap_images},
    micro_compaction::{Block, Projected, Role, options_for_window, plan},
    request_prompt::Api,
    results::{Step, at_path, parsed_args},
};

fn image_type(api: Api) -> &'static str {
    match api {
        Api::Messages => "image",
        Api::Chat => "image_url",
        Api::Responses => "input_image",
    }
}

fn text_type(api: Api) -> &'static str {
    match api {
        Api::Responses => "input_text",
        _ => "text",
    }
}

/// A text part in the request's own format, keeping a cache marker the replaced part had.
fn text_part(api: Api, text: &str, replaced: Option<&Value>) -> Value {
    let mut part = json!({"type": text_type(api), "text": text});
    if let Some(mark) = replaced.map(|replaced| replaced.at("cache_control")).filter(|mark| truthy(mark)) {
        part.put("cache_control", mark.clone());
    }
    part
}

fn step_key(mut path: Vec<Step>, key: &str) -> Vec<Step> {
    path.push(Step::Key(key.to_owned()));
    path
}

fn step_index(mut path: Vec<Step>, at: usize) -> Vec<Step> {
    path.push(Step::Index(at));
    path
}

/// A content list that can hold an image: where it is, and the tool call it belongs to.
struct Holder {
    path: Vec<Step>,
    tool_call_id: Option<String>,
}

fn holders(body: &Value, api: Api) -> Vec<Holder> {
    let mut out = Vec::new();
    let mut add = |value: &Value, path: Vec<Step>, id: Option<&Value>| {
        if value.is_array() {
            out.push(Holder { path, tool_call_id: id.filter(|id| truthy(id)).map(js::string) });
        }
    };
    match api {
        Api::Messages => {
            for (at, message) in body.list("messages").iter().enumerate() {
                let content_path = step_key(step_index(step_key(Vec::new(), "messages"), at), "content");
                add(message.at("content"), content_path.clone(), None);
                for (k, block) in message.list("content").iter().enumerate() {
                    if block.text("type") == Some("tool_result") {
                        add(block.at("content"), step_key(step_index(content_path.clone(), k), "content"), Some(block.at("tool_use_id")));
                    }
                }
            }
        }
        Api::Responses => {
            for (at, item) in body.list("input").iter().enumerate() {
                let base = step_index(step_key(Vec::new(), "input"), at);
                if item.text("type") == Some("function_call_output") {
                    add(item.at("output"), step_key(base, "output"), Some(item.at("call_id")));
                } else {
                    add(item.at("content"), step_key(base, "content"), None);
                }
            }
        }
        Api::Chat => {
            for (at, message) in body.list("messages").iter().enumerate() {
                let id = (message.text("role") == Some("tool")).then(|| message.at("tool_call_id"));
                add(message.at("content"), step_key(step_index(step_key(Vec::new(), "messages"), at), "content"), id);
            }
        }
    }
    out
}

/// `JSON.stringify(content, ...)` with every `cache_control` left out: the engine moves its cache
/// marks from request to request, so they are no part of an image's name.
fn without_marks(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(without_marks).collect()),
        Value::Object(fields) => {
            Value::Object(fields.iter().filter(|(key, _)| *key != "cache_control").map(|(key, field)| (key.clone(), without_marks(field))).collect())
        }
        other => other.clone(),
    }
}

/// Leaves out older images past the limit, in place. With a session's `state`, images are left out
/// in batches and stay left out. Returns how many images were left out of this request.
pub fn cap_botkins_images(body: &mut Value, api: Api, state: Option<&mut ImageCapState>) -> usize {
    let found = holders(body, api);
    let kind = image_type(api);
    // Each image is known by its tool call, or by what its message holds: never by its place,
    // which moves when the engine compacts the conversation.
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut lists = Vec::new();
    for holder in &found {
        let content = at_path(body, &holder.path).map(|value| value.clone()).unwrap_or(Value::Null);
        let key = holder.tool_call_id.clone().unwrap_or_else(|| {
            let digest = Sha256::digest(js::stringify(&without_marks(&content)).as_bytes());
            let hash: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
            let count = seen.entry(hash.clone()).or_insert(0);
            *count += 1;
            format!("m:{hash}:{count}")
        });
        let images = content.as_array().map(|parts| parts.iter().map(|part| part.text("type") == Some(kind)).collect()).unwrap_or_default();
        lists.push(ImageSlots { key, images });
    }
    let Some(left_out) = cap_images(&lists, MAX_IMAGES, KEEP_IMAGES.min(MAX_IMAGES), state) else { return 0 };
    let mut count = 0;
    for (i, j) in left_out {
        if let Some(part) = at_path(body, &step_index(found[i].path.clone(), j)) {
            *part = text_part(api, IMAGE_LEFT_OUT, Some(&part.clone()));
            count += 1;
        }
    }
    count
}

/// How one result is put back in the request.
enum Setter {
    /// A Messages `tool_result` block: its `content`.
    Block,
    /// A Responses `function_call_output`: its `output`.
    Output,
    /// A Chat tool message: its `content`.
    Message,
}

struct Slot {
    entry: usize,
    path: Vec<Step>,
    setter: Setter,
}

fn set_result(body: &mut Value, api: Api, slot: &Slot, stub: &str) {
    let Some(holder) = at_path(body, &slot.path) else { return };
    let (field, marked_part) = match slot.setter {
        Setter::Block => ("content", true),
        Setter::Output => ("output", false),
        Setter::Message => ("content", false),
    };
    let content = holder.at(field).clone();
    let value = if content.is_string() {
        Value::from(stub)
    } else {
        let marked = if marked_part { content.as_array().and_then(|parts| parts.iter().rev().find(|part| truthy(part.at("cache_control")))) } else { None };
        json!([text_part(api, stub, marked)])
    };
    holder.put(field, value);
}

fn pi_content(content: &Value) -> Vec<Block> {
    if let Some(text) = content.as_str() {
        return vec![Block::Text(text.to_owned())];
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| {
            if matches!(part.text("type"), Some("image" | "image_url" | "input_image")) {
                Some(Block::Image)
            } else {
                part.text("text").map(|text| Block::Text(text.to_owned()))
            }
        })
        .collect()
}

/// The engine's `read` names its file `filePath`; the planner reads `path`.
fn call_args(args: Value) -> Value {
    if args.at("filePath").is_string() && args.at("path").is_null() {
        let mut args = args;
        let file = args.at("filePath").clone();
        args.put("path", file);
        args
    } else {
        args
    }
}

struct Conversation {
    entries: Vec<Projected>,
    results: IndexMap<String, Slot>,
}

/// The request as the planner reads it, and each tool result by its call id.
fn conversation(body: &Value, api: Api) -> Conversation {
    let mut conversation = Conversation { entries: Vec::new(), results: IndexMap::new() };
    let mut names: HashMap<String, String> = HashMap::new();
    let mut pushed = 0usize;
    let mut push = |conversation: &mut Conversation, role: Role, content: Vec<Block>| {
        conversation.entries.push(Projected { role, content, tool_call_id: String::new(), tool_name: None, entry_id: format!("m{pushed}"), is_message: false });
        pushed += 1;
    };
    let call = |names: &mut HashMap<String, String>, id: &Value, name: &Value, args: &Value| {
        let id = if id.is_null() { "undefined".to_owned() } else { js::string(id) };
        names.insert(id.clone(), if name.is_null() { String::new() } else { js::string(name) });
        Block::ToolCall { id, name: if name.is_null() { String::new() } else { js::string(name) }, arguments: call_args(parsed_args(args)) }
    };
    let assistant = |names: &mut HashMap<String, String>, content: &Value| -> Vec<Block> {
        if let Some(text) = content.as_str() {
            return vec![Block::Text(text.to_owned())];
        }
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| {
                if part.text("type") == Some("tool_use") {
                    Some(call(names, part.at("id"), part.at("name"), part.at("input")))
                } else if part.text("type") == Some("thinking") && part.at("thinking").is_string() {
                    Some(Block::Thinking(part.text("thinking").unwrap_or_default().to_owned()))
                } else {
                    part.text("text").map(|text| Block::Text(text.to_owned()))
                }
            })
            .collect()
    };
    let result = |conversation: &mut Conversation, names: &HashMap<String, String>, id: &Value, content: &Value, path: Vec<Step>, setter: Setter| {
        let key = if id.is_null() { String::new() } else { js::string(id) };
        if key.is_empty() {
            return;
        }
        let entry = conversation.entries.len();
        conversation.entries.push(Projected {
            role: Role::ToolResult,
            content: pi_content(content),
            tool_call_id: key.clone(),
            tool_name: names.get(&key).cloned(),
            entry_id: key.clone(),
            is_message: true,
        });
        conversation.results.insert(key, Slot { entry, path, setter });
    };
    match api {
        Api::Messages => {
            let system = match body.at("system") {
                Value::String(text) => text.clone(),
                other => other
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|part| if part.at("text").is_null() { String::new() } else { js::string(part.at("text")) })
                    .collect::<Vec<_>>()
                    .join("\n"),
            };
            if !system.is_empty() {
                push(&mut conversation, Role::User, vec![Block::Text(system)]);
            }
            for (at, message) in body.list("messages").iter().enumerate() {
                if message.text("role") == Some("assistant") {
                    let blocks = assistant(&mut names, message.at("content"));
                    push(&mut conversation, Role::Assistant, blocks);
                    continue;
                }
                let own = match message.at("content") {
                    Value::String(text) => Value::from(text.clone()),
                    other => Value::Array(other.as_array().into_iter().flatten().filter(|part| part.text("type") != Some("tool_result")).cloned().collect()),
                };
                push(&mut conversation, Role::User, pi_content(&own));
                for (k, block) in message.list("content").iter().enumerate() {
                    if block.text("type") == Some("tool_result") {
                        let path = step_index(step_key(step_index(step_key(Vec::new(), "messages"), at), "content"), k);
                        result(&mut conversation, &names, block.at("tool_use_id"), block.at("content"), path, Setter::Block);
                    }
                }
            }
        }
        Api::Responses => {
            if body.text("instructions").is_some_and(|text| !text.is_empty()) {
                push(&mut conversation, Role::User, vec![Block::Text(body.text("instructions").unwrap_or_default().to_owned())]);
            }
            for (at, item) in body.list("input").iter().enumerate() {
                let path = step_index(step_key(Vec::new(), "input"), at);
                match item.text("type") {
                    Some("function_call") => {
                        let block = call(&mut names, item.at("call_id"), item.at("name"), item.at("arguments"));
                        push(&mut conversation, Role::Assistant, vec![block]);
                    }
                    Some("function_call_output") => result(&mut conversation, &names, item.at("call_id"), item.at("output"), path, Setter::Output),
                    Some("reasoning") => {
                        let blocks = item
                            .list("summary")
                            .iter()
                            .map(|part| Block::Thinking(if part.at("text").is_null() { String::new() } else { js::string(part.at("text")) }))
                            .collect();
                        push(&mut conversation, Role::Assistant, blocks);
                    }
                    _ if item.text("role") == Some("assistant") => {
                        let blocks = assistant(&mut names, item.at("content"));
                        push(&mut conversation, Role::Assistant, blocks);
                    }
                    _ => push(&mut conversation, Role::User, pi_content(item.at("content"))),
                }
            }
        }
        Api::Chat => {
            for (at, message) in body.list("messages").iter().enumerate() {
                let path = step_index(step_key(Vec::new(), "messages"), at);
                if message.text("role") == Some("assistant") {
                    let mut blocks = assistant(&mut names, message.at("content"));
                    for each in message.list("tool_calls") {
                        blocks.push(call(&mut names, each.at("id"), each.at("function").at("name"), each.at("function").at("arguments")));
                    }
                    push(&mut conversation, Role::Assistant, blocks);
                } else if message.text("role") == Some("tool") {
                    result(&mut conversation, &names, message.at("tool_call_id"), message.at("content"), path, Setter::Message);
                } else {
                    push(&mut conversation, Role::User, pi_content(message.at("content")));
                }
            }
        }
    }
    conversation
}

/// What clearing stale tool output came to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Compacted {
    /// Results the session had cleared before, cleared again.
    pub reapplied: usize,
    /// Results cleared by this request's batch.
    pub cleared: usize,
    pub reason: Option<&'static str>,
}

/// Clears stale tool output, in place: results the session cleared before are cleared again (the
/// cached prefix holds), and when the cache is cold or the conversation is past its trigger the next
/// batch is picked. A keep-alive only replays earlier edits: at five minutes a short cache already
/// looks cold, and a new sweep would lose the prefix.
pub fn compact_botkins_results(body: &mut Value, api: Api, state: &mut ContextState, long_cache: bool, now: i64, warming: bool) -> Compacted {
    let mut conversation = conversation(body, api);
    let mut reapplied = 0;
    for (id, stub) in &state.cleared {
        let Some(slot) = conversation.results.get(id) else { continue };
        set_result(body, api, slot, stub);
        conversation.entries[slot.entry].content = vec![Block::Text(stub.clone())];
        reapplied += 1;
    }
    if warming {
        return Compacted { reapplied, cleared: 0, reason: None };
    }
    // Fewer results than at the last sweep: the engine compacted or the chat was rebuilt. The prefix
    // is new (its cache cold), so it may be swept at once, as a fresh session.
    if state.results_at_sweep.is_some_and(|at| conversation.results.len() < at) {
        state.results_at_sweep = None;
    }
    let settings = state.settings.clone().unwrap_or(Value::Null);
    let options = options_for_window(settings.at("contextWindow"), settings.at("compaction")).unwrap_or_default();
    let idle = if state.last_at > 0 { (now - state.last_at).max(0) as f64 } else { 0.0 };
    let since = state.results_at_sweep.map_or(f64::INFINITY, |at| conversation.results.len() as f64 - at as f64);
    let picked = plan(&conversation.entries, 0.0, idle, long_cache, since, &options);
    for draft in &picked.drafts {
        state.cleared.insert(draft.target_id.clone(), draft.stub.clone());
        if let Some(slot) = conversation.results.get(&draft.target_id) {
            set_result(body, api, slot, &draft.stub);
        }
    }
    if !picked.drafts.is_empty() {
        state.results_at_sweep = Some(conversation.results.len());
    }
    Compacted { reapplied, cleared: picked.drafts.len(), reason: picked.reason }
}

/// What fitting one request came to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fitted {
    pub compacted: Compacted,
    pub images_left_out: usize,
    /// The session's state now says to send something other than before: it is to be kept.
    pub changed: bool,
}

/// Fits one Botkins request as the legacy harness fits its own: stale tool output cleared first
/// (the session's earlier stubs, then any new batch), then only the newest images. A cleared
/// result's images are gone, so they never count toward the limit. Without a session's state
/// nothing is cleared: a sweep that isn't remembered would bust the cache each time.
pub fn fit_botkins_request(body: &mut Value, api: Api, state: Option<&mut ContextState>, long_cache: bool, now: i64, warming: bool) -> Fitted {
    let Some(state) = state else {
        return Fitted { images_left_out: cap_botkins_images(body, api, None), ..Fitted::default() };
    };
    let mark = |state: &ContextState| (state.cleared.len(), state.images.evicted.len(), state.results_at_sweep);
    let before = mark(state);
    let compacted = compact_botkins_results(body, api, state, long_cache, now, warming);
    let images_left_out = cap_botkins_images(body, api, Some(&mut state.images));
    state.last_at = now;
    Fitted { compacted, images_left_out, changed: mark(state) != before }
}
