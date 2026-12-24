//! The conversation as the frames Claude Code reads on its input (harness/claude.mjs: `frames`,
//! `collectToolReferenceResults`).

use std::sync::LazyLock;

use bk_base::{
    Map, Value, json,
    json::{Json, JsonMut},
};
use regex::Regex;

use crate::{
    error::PlanError,
    references::{extract_tool_references, is_search_tool_name},
    tools::{PREFIX, ToolNames},
    wire::{Names, WS, show, spread},
};

/// What `/^\/\w[\w:-]*(?:\s|$)/` finds: a slash command at the start of a text.
static COMMAND: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^/[0-9A-Za-z_][0-9A-Za-z_:-]*(?:{WS}|\z)")).expect("a fixed pattern"));

/// A message's content as a list of blocks.
fn blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::String(text) if text.is_empty() => Vec::new(),
        Value::String(text) => vec![json!({ "type": "text", "text": text })],
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    }
}

/// A block without its `cache_control`, as `const { cache_control, ...rest } = block` leaves it.
fn without_cache_control(block: &Value) -> Map {
    let mut rest = spread(block);
    rest.shift_remove("cache_control");
    rest
}

/// Whether a content block is a `tool_reference` object.
fn is_reference(sub: &Value) -> bool {
    sub.is_object() && sub.at("type") == "tool_reference"
}

fn text_block(text: String) -> Value {
    json!({ "type": "text", "text": text })
}

/// What the `tool_reference` blocks of a result become when the request offers no deferral:
/// plain text, so Anthropic never rejects an old one with HTTP 400.
fn downgrade(block: &Map, content: &[Value], names: &ToolNames) -> Value {
    let mut texts = Vec::new();
    for sub in content {
        if !sub.is_object() && !sub.is_array() {
            continue;
        }
        let clean = without_cache_control(sub);
        if clean.at("type") == "tool_reference" {
            let name = match clean.text("tool_name") {
                Some(name) if name.starts_with(PREFIX) => names.original(name),
                Some(name) => name.to_owned(),
                None => String::new(),
            };
            if !name.is_empty() {
                texts.push(text_block(format!("[Tool loaded: {name}]")));
            }
        } else {
            texts.push(Value::Object(clean));
        }
    }
    let mut out = block.clone();
    out.put("content", if texts.is_empty() { vec![text_block("[Tools loaded]".to_owned())] } else { texts });
    Value::Object(out)
}

/// Anthropic rejects a `tool_result` that mixes `tool_reference` blocks with text or others
/// (`400 Tool definitions/code execution functions cannot be mixed with other content`), so a
/// result is the references alone, or a plain note of why there are none.
fn references_only(block: &Map, content: &[Value], names: &ToolNames, available: Option<&Names>) -> Value {
    let mut valid = Vec::new();
    let mut unavailable = Vec::new();
    for sub in content {
        if !sub.is_object() && !sub.is_array() {
            continue;
        }
        let mut clean = without_cache_control(sub);
        if clean.at("type") != "tool_reference" {
            continue;
        }
        let Some(tool_name) = clean.text("tool_name").map(str::to_owned) else { continue };
        let raw = if tool_name.starts_with(PREFIX) { names.original(&tool_name) } else { tool_name };
        if available.is_some_and(|available| !available.contains(&raw)) {
            unavailable.push(raw);
            continue;
        }
        clean.put("tool_name", names.native(&raw));
        valid.push(Value::Object(clean));
    }
    let mut out = block.clone();
    let content = if !valid.is_empty() {
        valid
    } else if !unavailable.is_empty() {
        unavailable.into_iter().map(|raw| text_block(format!("[Tool unavailable: {raw}]"))).collect()
    } else {
        vec![text_block("[No matching tools available]".to_owned())]
    };
    out.put("content", content);
    Value::Object(out)
}

fn normalize_tool_result(block: Map, names: &ToolNames, search_ids: &Names, available: Option<&Names>, allow_references: bool) -> Value {
    if let Some(content) = block.at("content").as_array().filter(|content| content.iter().any(is_reference)) {
        // When deferral is off, historical tool_reference blocks become plain text.
        return if allow_references { references_only(&block, content, names, available) } else { downgrade(&block, content, names) };
    }
    if allow_references && block.text("tool_use_id").is_some_and(|id| search_ids.contains(id)) && block.at("is_error") != &Value::Bool(true) {
        let refs: Vec<String> =
            extract_tool_references(block.at("content")).into_iter().filter(|name| available.is_none_or(|available| available.contains(name))).collect();
        if !refs.is_empty() {
            // Pure `tool_reference` array only: Anthropic forbids mixing text and `tool_reference` in one `tool_result`.
            let mut out = block.clone();
            out.put("content", refs.iter().map(|name| json!({ "type": "tool_reference", "tool_name": names.native(name) })).collect::<Vec<_>>());
            return Value::Object(out);
        }
    }
    Value::Object(block)
}

/// The conversation as the frames Claude Code reads on its input: every turn in order, with tool
/// names as Claude Code lists them. Turns of the same speaker in a row become one, as the API
/// wants. Also rewrites native `tool_reference` blocks inside `tool_result.content` to native tool
/// names and materializes `tool_reference` blocks from client-side `tool_search` results (checked
/// against `available` so Anthropic never rejects a missing tool reference).
pub fn frames(messages: &Value, names: &ToolNames, available: Option<&Names>, allow_tool_references: bool) -> Result<Vec<Value>, PlanError> {
    let list = messages.as_array().map_or(&[][..], Vec::as_slice);
    let mut search_ids = Names::new();
    for message in list.iter().filter(|message| message.at("role") == "assistant") {
        for block in blocks(message.at("content")) {
            if block.at("type") == "tool_use"
                && is_search_tool_name(block.at("name"))
                && let Some(id) = block.text("id")
            {
                search_ids.insert(id.to_owned());
            }
        }
    }

    let mut out: Vec<Value> = Vec::new();
    for message in list {
        let role = if message.at("role") == "assistant" { "assistant" } else { "user" };
        let content: Vec<Value> = blocks(message.at("content"))
            .iter()
            .map(|block| {
                // Where the cache breaks is Claude Code's to decide for its own request.
                let mut rest = without_cache_control(block);
                if rest.at("type") == "tool_use"
                    && let Some(name) = rest.text("name").map(|name| names.native(name))
                {
                    rest.put("name", name);
                }
                if rest.at("type") == "tool_result" {
                    return normalize_tool_result(rest, names, &search_ids, available, allow_tool_references);
                }
                Value::Object(rest)
            })
            .collect();
        if content.is_empty() {
            continue;
        }
        match out.last_mut().filter(|last| last.at("type") == role) {
            Some(last) => last.object_mut("message").list_mut("content").extend(content),
            None => out.push(json!({ "type": role, "message": { "role": role, "content": content } })),
        }
    }
    if out.last().is_none_or(|last| last.at("type") != "user") {
        return Err(PlanError::new(400, "invalid_request_error", "A request to a Claude plan has to end with the person's turn or a tool's result."));
    }
    // Even with --disable-slash-commands, Claude Code checks each merged user frame's final block on
    // input and replay. Limit client_composed to command tokens because it also disables the SDK's
    // normal attachment handling.
    for frame in out.iter_mut().filter(|frame| frame.at("type") == "user") {
        let last = frame.at("message").list("content").last().cloned().unwrap_or(Value::Null);
        if last.at("type") == "text" && COMMAND.is_match(&show(Some(last.at("text")))) {
            frame.put("client_composed", true);
        }
    }
    Ok(out)
}

/// Collects `tool_use_id -> content` for every `tool_result` containing `tool_reference` blocks across all turns.
pub fn collect_tool_reference_results(turns: &[Value]) -> Map {
    let mut out = Map::new();
    for frame in turns.iter().filter(|frame| frame.at("type") == "user") {
        for block in frame.at("message").list("content") {
            let content = block.at("content");
            if block.at("type") == "tool_result"
                && content.as_array().is_some_and(|content| content.iter().any(is_reference))
                && let Some(id) = block.text("tool_use_id")
            {
                out.insert(id.to_owned(), content.clone());
            }
        }
    }
    out
}
