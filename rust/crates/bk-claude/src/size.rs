//! How much of a model request is tool schemas the model gets in full (desktop/tool-schema-size.mjs:
//! `requestToolSchema`).

use bk_base::{Value, js, json, json::Json};

use crate::wire::stringified_len;

/// Characters per token for the estimate: a JSON schema runs about four characters a token.
const SCHEMA_CHARS_PER_TOKEN: f64 = 4.0;

/// The tool schemas a request's `tools` carry in full: every entry but those marked
/// `defer_loading: true` (the model sees only their names until `tool_search` loads them).
/// `{ tools, chars, tokens }` with `tokens` an estimate, or none when the request has no tool list.
pub fn request_tool_schema(tools: &Value) -> Option<Value> {
    let list = tools.as_array()?;
    let (mut count, mut chars) = (0usize, 0usize);
    for tool in list {
        if !tool.is_object() && !tool.is_array() || tool.yes("defer_loading") {
            continue;
        }
        count += 1;
        chars += stringified_len(tool);
    }
    Some(json!({ "tools": count, "chars": chars, "tokens": js::round(chars as f64 / SCHEMA_CHARS_PER_TOKEN) as i64 }))
}
