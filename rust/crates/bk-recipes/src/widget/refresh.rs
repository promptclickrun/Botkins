//! How a widget's background read is named and judged: the Botkins name of a connected server's tool,
//! and whether what a read gave back is data. This follows `routedRead` of `home-widgets.mjs`,
//! `proxyName` of `mcp-apps.mjs` and `successfulReadData` of `proactive-verifier.mjs`.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use bk_core::Answer;
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::util::js_regex;

static OTHERS: LazyLock<Regex> = LazyLock::new(|| js_regex(r"[^A-Za-z0-9_-]+", false));

/// A server's or tool's name as one word of letters, digits, `_` and `-`.
fn slug(text: &str) -> String {
    let replaced = OTHERS.replace_all(text, "_");
    let trimmed = replaced.trim_matches('_');
    if trimmed.is_empty() { "x".to_owned() } else { trimmed.to_owned() }
}

/// A Botkins tool's name for a server's tool: letters, digits, `_` and `-`, 64 at most, the same each time.
pub fn proxy_name(server: &str, tool: &str) -> String {
    let name = format!("{}__{}", slug(server), slug(tool));
    if js::len(&name) <= 64 {
        return name;
    }
    let digest = Sha256::digest(format!("{server}\0{tool}").as_bytes());
    let hex: String = digest.iter().take(4).map(|byte| format!("{byte:02x}")).collect();
    format!("{}_{hex}", js::head(&name, 55))
}

/// Background reads use the host proxy, even when a harness called the server directly.
pub fn routed_read(name: &str) -> String {
    let direct = name.strip_prefix("mcp__").filter(|rest| !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']));
    // `(.+?)__(.+)`: the server ends at the first `__` that leaves a tool name after it.
    let split =
        direct.and_then(|rest| rest.char_indices().skip(1).find(|(at, _)| rest[*at..].starts_with("__") && rest.len() > at + 2).map(|(at, _)| (rest, at)));
    match split {
        Some((rest, at)) => proxy_name(&rest[..at], &rest[at + 2..]),
        None => name.to_owned(),
    }
}

/// What a read gave back, as the value a check looks at: the result as one JSON value.
fn as_value(answer: &Answer) -> Value {
    match answer {
        Answer::Text(text) => Value::String(text.clone()),
        Answer::Json(value) | Answer::Whole(value) => value.clone(),
    }
}

/// `resultData`: some transports wrap the same JSON in a single text part. Decodes the envelope, not its meaning.
fn result_data(result: &Value) -> Value {
    if !result.at("structuredContent").is_null() {
        return result.at("structuredContent").clone();
    }
    let parts = result.list("content");
    let value = if let [part] = parts
        && part.text("type") == Some("text")
    {
        part.at("text").clone()
    } else {
        result.clone()
    };
    let Some(text) = value.as_str() else { return value };
    match serde_json::from_str::<Value>(text) {
        Ok(parsed) if parsed.is_object() || parsed.is_array() => parsed,
        _ => value,
    }
}

/// `successfulReadData`: the data a read returned, or nothing when it failed or said nothing.
pub fn read_data(answer: &Answer) -> Option<Value> {
    let result = as_value(answer);
    if result.is_null() || result.truthy("isError") {
        return None;
    }
    let data = result_data(&result);
    let failed = data.is_null() || data.as_str() == Some("") || data.truthy("isError") || data.truthy("error") || data.no("successful") || data.no("ok");
    (!failed).then_some(data)
}

/// Whether the data of a widget's read is something to publish from: not a failure, not "null" or
/// "Done." as text, not an empty list of parts.
pub fn is_usable(data: &Value) -> bool {
    let empty = data.at("content").as_array().is_some_and(Vec::is_empty) && !data.truthy("structuredContent");
    !(data.no("success") || matches!(data.as_str(), Some("null" | "Done.")) || empty)
}
