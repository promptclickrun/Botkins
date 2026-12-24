//! The `tool_search` conventions `claude.mjs` relies on when it rewrites a conversation
//! (the few helpers of harness/claude-defer.mjs it imports: `isSearchToolName`, `isAnthropicToolSearch`,
//! `extractToolReferences`; `isServerTool` is in `tools.rs`). The deferral registry itself is not part of
//! this crate: on the Botkins engine a session's tool deferral is never on.

use bk_base::{Value, js, json::Json};

use crate::tools::is_server_tool;

/// Unwraps Pi (`mcp__botkins__<name>`) and MCP (`botkins-<name>`) prefixes for Botkins tools.
pub fn unwrap_botkins_tool_name(name: &str) -> &str {
    if let Some(rest) = name.strip_prefix("mcp__botkins__") {
        rest
    } else if let Some(rest) = name.strip_prefix("botkins-") {
        rest
    } else {
        name
    }
}

/// Whether a tool name refers to Botkins's client-side `tool_search` tool.
pub fn is_search_tool_name(name: &Value) -> bool {
    name.as_str().is_some_and(|name| unwrap_botkins_tool_name(name) == "tool_search")
}

/// Whether a tool definition is Anthropic's built-in server-side tool search tool.
pub fn is_anthropic_tool_search(tool: &Value) -> bool {
    is_server_tool(tool) && tool.text("type").is_some_and(|kind| kind.starts_with("tool_search_tool_"))
}

/// The tool names a `tool_search` result lists, checked: a JSON string or an array of content
/// blocks holding JSON text, with `tool_references` or `matches`.
pub fn extract_tool_references(content: &Value) -> Vec<String> {
    let mut texts: Vec<&str> = Vec::new();
    match content {
        Value::String(text) => texts.push(text),
        Value::Array(blocks) => texts.extend(blocks.iter().filter(|block| block.at("type") == "text").filter_map(|block| block.text("text"))),
        _ => {}
    }
    let mut refs: Vec<String> = Vec::new();
    for text in texts {
        let trimmed = js::trim(text);
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else { continue };
        let list: Vec<Value> = if let Some(list) = parsed.at("tool_references").as_array() {
            list.clone()
        } else if let Some(list) = parsed.at("matches").as_array() {
            list.iter().map(|item| if item.is_string() { item.clone() } else { item.at("name").clone() }).collect()
        } else {
            continue;
        };
        for item in list {
            let Some(name) = item.as_str().map(js::trim).filter(|name| !name.is_empty()) else { continue };
            if !refs.iter().any(|seen| seen == name) {
                refs.push(name.to_owned());
            }
        }
    }
    refs
}
