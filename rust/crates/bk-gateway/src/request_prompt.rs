//! Botkins' own system text in a model request, whatever format it is in. Follows
//! `desktop/desktop/harness/request-prompt.mjs`.
//!
//! A fresh system field is built from Botkins' text. No other field of an SDK's system messages
//! (names, metadata, extra parts or instructions) belongs to the bot.

use std::sync::LazyLock;

use bk_base::{
    Json, Map, Result, Value,
    json::{JsonMut, truthy},
    refuse,
};
use regex::Regex;
use serde_json::json;

/// The three formats a model is spoken to in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Api {
    /// Anthropic Messages.
    Messages,
    /// OpenAI Responses.
    Responses,
    /// OpenAI Chat Completions.
    Chat,
}

impl Api {
    /// The format a gateway path ends in.
    pub fn of_path(path: &str) -> Api {
        if path.ends_with("/messages") {
            Api::Messages
        } else if path.ends_with("/responses") {
            Api::Responses
        } else {
            Api::Chat
        }
    }
}

pub(crate) fn is_system(item: &Value) -> bool {
    matches!(item.text("role"), Some("system" | "developer"))
}

/// The text of the first part of a content value, or of the content when it is a text.
fn first_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.first().and_then(|part| part.text("text")).unwrap_or_default().to_owned(),
        _ => String::new(),
    }
}

/// The leading prompt identifies a compaction request. Never search user or tool data.
pub fn leading_system_text(body: &Value, api: Api) -> String {
    let content = match api {
        Api::Messages => body.at("system"),
        Api::Responses if body.at("instructions").is_string() => body.at("instructions"),
        _ => {
            let items = if api == Api::Responses { body.at("input") } else { body.at("messages") };
            items.as_array().and_then(|items| items.iter().find(|item| is_system(item))).map_or(&Value::Null, |item| item.at("content"))
        }
    };
    first_text(content)
}

// OpenCode 2.3.2 represents a date change as a synthetic user frame on the two protocols without
// developer updates. Never search or replace inside a real message.
static DATE_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^<system-update>\nToday's date is now: [A-Z][a-z]{2} [A-Z][a-z]{2} [0-9]{2} [0-9]{4}\n</system-update>$").expect("a fixed pattern")
});

fn engine_date_frame(item: &Value, next: Option<&Value>) -> bool {
    if item.text("role") != Some("user") || next.and_then(|next| next.text("role")) != Some("user") {
        return false;
    }
    let content = item.at("content");
    let text = match content.as_array() {
        Some(parts) if parts.len() == 1 && parts[0].text("type") == Some("text") => parts[0].at("text"),
        _ => content,
    };
    text.as_str().is_some_and(|text| DATE_FRAME.is_match(text))
}

/// Replaces system content at the final model boundary, keeping the protocol and cache settings.
/// A Chat request whose messages can't be spread into a list is refused, as JavaScript's spread does.
pub fn set_request_prompt(body: &mut Value, api: Api, prompt: &str, remove_date_frames: bool) -> Result<()> {
    let responses = api == Api::Responses;
    let key = if responses { "input" } else { "messages" };
    let items = body.get(key).cloned();
    // `history` is what the request keeps: not a system message, and not an engine date frame.
    let history: Option<Value> = match &items {
        Some(Value::Array(items)) => Some(Value::Array(
            items
                .iter()
                .enumerate()
                .filter(|(at, item)| !(is_system(item) || remove_date_frames && !responses && engine_date_frame(item, items.get(at + 1))))
                .map(|(_, item)| item.clone())
                .collect(),
        )),
        other => other.clone(),
    };
    let instructions = body.at("instructions").is_string();
    let system = body.get("system").cloned();
    body.drop_field("system");
    body.drop_field("instructions");
    if responses {
        body.drop_field("messages");
        body.drop_field("prompt"); // A Responses prompt template could supply another set of instructions.
        let history_list = history.as_ref().and_then(Value::as_array);
        if instructions || history_list.is_none() {
            body.put("instructions", prompt);
            if let Some(history) = history {
                body.put("input", history);
            }
        } else {
            let role = if items
                .as_ref()
                .and_then(Value::as_array)
                .and_then(|items| items.iter().find(|item| is_system(item)))
                .is_some_and(|item| item.text("role") == Some("system"))
            {
                "system"
            } else {
                "developer"
            };
            let mut input = vec![json!({"type": "message", "role": role, "content": prompt})];
            input.extend(history_list.cloned().unwrap_or_default());
            body.put("input", input);
        }
        return Ok(());
    }
    body.drop_field("input");
    if api == Api::Messages {
        // Collapse just the SDK's own marks. A request may already use all four Anthropic
        // breakpoints on its tools and history.
        let marks: Vec<&Value> = system
            .as_ref()
            .and_then(Value::as_array)
            .map(|parts| parts.iter().filter(|part| part.at("cache_control").text("type") == Some("ephemeral")).collect())
            .unwrap_or_default();
        let long = marks.iter().any(|part| part.at("cache_control").text("ttl") == Some("1h"));
        let mut part = json!({"type": "text", "text": prompt});
        if !marks.is_empty() {
            let mut mark = json!({"type": "ephemeral"});
            if long {
                mark.put("ttl", "1h");
            }
            part.put("cache_control", mark);
        }
        body.put("system", if system.as_ref().is_some_and(Value::is_string) { Value::from(prompt) } else { json!([part]) });
        if let Some(history) = history {
            body.put("messages", history);
        }
    } else {
        let mut messages = vec![json!({"role": "system", "content": prompt})];
        match history.as_ref() {
            Some(Value::Array(list)) => messages.extend(list.iter().cloned()),
            Some(Value::String(text)) => messages.extend(text.chars().map(|char| Value::from(char.to_string()))),
            _ => refuse!("history is not iterable"),
        }
        body.put("messages", messages);
    }
    Ok(())
}

/// `{...value}`: the fields a value spreads into an object.
pub(crate) fn spread(value: &Value) -> Map {
    match value {
        Value::Object(fields) => fields.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect(),
        Value::String(text) => text.chars().enumerate().map(|(at, char)| (at.to_string(), Value::from(char.to_string()))).collect(),
        _ => Map::new(),
    }
}

/// A session can request one structured answer. Select by protocol, never by model name.
pub fn set_output_schema(body: &mut Value, api: Api, schema: Option<&Value>) {
    let Some(schema) = schema.filter(|schema| truthy(schema)) else { return };
    let format = json!({"name": "answer", "schema": schema, "strict": true});
    match api {
        Api::Messages => {
            let mut config = spread(body.at("output_config"));
            config.insert("format".into(), json!({"type": "json_schema", "schema": schema}));
            body.put("output_config", config);
        }
        Api::Responses => {
            let mut text = spread(body.at("text"));
            let mut each = Map::new();
            each.insert("type".into(), "json_schema".into());
            each.extend(format.as_object().cloned().unwrap_or_default());
            text.insert("format".into(), each.into());
            body.put("text", text);
        }
        Api::Chat => body.put("response_format", json!({"type": "json_schema", "json_schema": format})),
    }
}
