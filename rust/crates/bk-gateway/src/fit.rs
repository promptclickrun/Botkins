//! The conversation the Botkins harness sends, as it goes to the model: whole, with only the newest
//! images. The engine keeps every image; only what is sent changes, for the three formats the
//! `/botkins` routes carry. Which images were left out is remembered (`ContextState`), so every later
//! request carries the same prefix until the next batch.
//!
//! Nothing else is taken out here. When a chat's context is reduced is the person's setting
//! (Settings: when to compact, how much to keep, after how long a rest), and the engine and
//! `bk-engine` do it. Up to 0.18.4 the gateway also cleared tool results by itself. A chat from then
//! has stubs in their place (`ContextState::cleared`): it gets the results back as soon as that is
//! safe ([`give_back_cleared`]).

use std::collections::HashMap;

use bk_base::{Json, Value, js, json::JsonMut, json::truthy};
use indexmap::IndexMap;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    context::ContextState,
    images::{IMAGE_LEFT_OUT, ImageCapState, ImageSlots, KEEP_IMAGES, MAX_IMAGES, cap_images},
    request_prompt::Api,
    results::{Step, at_path},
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
    let kind = image_type(api);
    let mut add = |value: &Value, path: Vec<Step>, id: Option<&Value>| {
        // Only lists with actual image slots need a stable key. In particular, don't serialize
        // and hash the entire text history every time a tool returns.
        if value.as_array().is_some_and(|parts| parts.iter().any(|part| part.text("type") == Some(kind))) {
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
        let content = at_path(body, &holder.path).map_or(&Value::Null, |value| &*value);
        let key = holder.tool_call_id.clone().unwrap_or_else(|| {
            let digest = Sha256::digest(js::stringify(&without_marks(content)).as_bytes());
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
            *part = text_part(api, IMAGE_LEFT_OUT, Some(part));
            count += 1;
        }
    }
    count
}

/// Where a tool result's content is: the block, item or message that holds it, and the field.
struct Slot {
    path: Vec<Step>,
    field: &'static str,
}

/// The tool results of a request that are in `ids`, by their place.
fn results_named(body: &Value, api: Api, ids: &IndexMap<String, String>) -> Vec<(String, Slot)> {
    let mut found = Vec::new();
    let mut add = |id: &Value, path: Vec<Step>, field: &'static str| {
        if let Some((id, _)) = id.as_str().and_then(|id| ids.get_key_value(id)) {
            found.push((id.clone(), Slot { path, field }));
        }
    };
    let list = if api == Api::Responses { "input" } else { "messages" };
    for (at, item) in body.list(list).iter().enumerate() {
        let path = step_index(step_key(Vec::new(), list), at);
        match api {
            Api::Messages => {
                for (k, block) in item.list("content").iter().enumerate() {
                    if block.text("type") == Some("tool_result") {
                        add(block.at("tool_use_id"), step_index(step_key(path.clone(), "content"), k), "content");
                    }
                }
            }
            Api::Responses if item.text("type") == Some("function_call_output") => add(item.at("call_id"), path, "output"),
            Api::Chat if item.text("role") == Some("tool") => add(item.at("tool_call_id"), path, "content"),
            _ => {}
        }
    }
    found
}

fn set_result(body: &mut Value, api: Api, slot: &Slot, stub: &str) {
    let Some(holder) = at_path(body, &slot.path) else { return };
    let content = holder.at(slot.field).clone();
    let value = if content.is_string() {
        Value::from(stub)
    } else {
        // Only Anthropic's format has cache marks inside a result.
        let parts = content.as_array().filter(|_| api == Api::Messages);
        let marked = parts.and_then(|parts| parts.iter().rev().find(|part| truthy(part.at("cache_control"))));
        json!([text_part(api, stub, marked)])
    };
    holder.put(slot.field, value);
}

/// The window the engine is told of a model that names none (`bk-next`'s `engine_model`).
const UNKNOWN_WINDOW: f64 = 128_000.0;
/// Bytes of a request for one token: about what English and code come to, and the least that dense
/// text (hashes, numbers) comes to.
const BYTES_PER_TOKEN: f64 = 3.5;
const BYTES_PER_TOKEN_DENSE: f64 = 2.5;
/// An image's place in the count: about 1,400 tokens, whatever its file's size.
const IMAGE_BYTES: usize = 4_800;

/// The bytes a model reads of a value, an image counted as one.
fn weight(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(weight).sum(),
        Value::Object(_) if matches!(value.text("type"), Some("image" | "image_url" | "input_image")) => IMAGE_BYTES,
        Value::Object(fields) => fields.iter().map(|(key, field)| key.len() + 4 + weight(field)).sum(),
        _ => 4,
    }
}

/// Whether a request fits as it is: below the point where the chat is compacted, so that getting its
/// results back doesn't have it summarized, and with its reply inside the window even when its text
/// is dense. The engine can't tell: it goes by the size of the last request, which had the stubs.
fn fits_whole(body: &Value, settings: &Value) -> bool {
    let window = settings.number("contextWindow").filter(|window| window.is_finite() && *window > 0.0).unwrap_or(UNKNOWN_WINDOW);
    let percent = settings.at("compaction").number("triggerPercent").filter(|percent| percent.is_finite()).map_or(50.0, |percent| percent.clamp(25.0, 95.0));
    let bytes = weight(body) as f64;
    let reply = ["max_tokens", "max_output_tokens", "max_completion_tokens"].iter().find_map(|key| body.number(key)).unwrap_or(0.0);
    bytes / BYTES_PER_TOKEN < window * percent / 100.0 && bytes / BYTES_PER_TOKEN_DENSE + reply < window
}

/// A chat whose results were cleared by an earlier release gets them back, all at once, when its
/// request fits with them: the cached prefix is written anew one time. Until then the stubs stay
/// where they were, so the prefix holds, and the next compaction takes them away with the results
/// they stand for. A keep-alive repeats the last request, so it changes nothing. Returns how many
/// stubs this request has.
fn give_back_cleared(body: &mut Value, api: Api, state: &mut ContextState, warming: bool) -> usize {
    if state.cleared.is_empty() {
        return 0;
    }
    let found = results_named(body, api, &state.cleared);
    // A request with none of them (a title, a side question) says nothing about the conversation.
    if found.is_empty() {
        return 0;
    }
    if !warming && fits_whole(body, state.settings.as_ref().unwrap_or(&Value::Null)) {
        state.cleared.clear();
        return 0;
    }
    for (id, slot) in &found {
        set_result(body, api, slot, &state.cleared[id]);
    }
    found.len()
}

/// What fitting one request came to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fitted {
    /// Results an earlier release cleared that this request still has a stub for.
    pub stubs: usize,
    pub images_left_out: usize,
    /// The session's state now says to send something other than before: it is to be kept.
    pub changed: bool,
}

/// Fits one Botkins request: only the newest images are sent. A stub's images are gone, so they never
/// count toward the limit.
pub fn fit_botkins_request(body: &mut Value, api: Api, state: Option<&mut ContextState>, now: i64, warming: bool) -> Fitted {
    let Some(state) = state else {
        return Fitted { images_left_out: cap_botkins_images(body, api, None), ..Fitted::default() };
    };
    let mark = |state: &ContextState| (state.cleared.len(), state.images.evicted.len());
    let before = mark(state);
    let stubs = give_back_cleared(body, api, state, warming);
    let images_left_out = cap_botkins_images(body, api, Some(&mut state.images));
    state.last_at = now;
    Fitted { stubs, images_left_out, changed: mark(state) != before }
}
