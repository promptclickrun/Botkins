//! What the relay does to a `POST /v1/messages` body so that prompt cache prefixes recur across
//! turns (harness/claude-relay.mjs: the transforms and `mainRequestSchema`; harness/request-prompt.mjs:
//! `setRequestPrompt` for the Messages protocol).
//!
//! Every transform takes the body as the bytes Claude Code sent and gives the bytes to forward, or
//! nothing when the body stays as it is. A body that can't be read, or isn't shaped as expected, is
//! forwarded untouched: a transform never fails a request. Rewritten bodies are encoded the way
//! `JSON.stringify` writes them, so equal inputs give byte-equal bodies and the prompt cache holds.

use std::{borrow::Cow, sync::LazyLock};

use bk_base::{
    Map, Value, json,
    json::{Json, JsonMut},
};
use regex::Regex;

use crate::wire::{deep_equal, stringify};

/// How far back from a cache mark Anthropic looks for an earlier one that matches.
pub const LOOKBACK: usize = 20;
/// The most cache marks one request may carry.
pub const MAX_BREAKPOINTS: usize = 4;

const UNCACHEABLE: [&str; 2] = ["thinking", "redacted_thinking"];

/// The date reminder Claude Code adds. JavaScript's `$` without the multiline flag means the very end, as `\z`.
static DATE_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:<system-reminder>\n)?Today's date is [0-9]{4}-[0-9]{2}-[0-9]{2}\.(?:\n</system-reminder>)?\z").expect("a fixed pattern"));

/// The native request does not match the turn that was queried, so it can't be restored without loss.
#[derive(Debug, PartialEq, Eq)]
pub struct QueriedTurnMismatch;

/// A block or message that is an object (and not a list).
fn is_plain(value: &Value) -> bool {
    value.is_object()
}

/// A block without its `cache_control`; a value that isn't an object stays as it is.
fn plain(block: &Value) -> Value {
    match block {
        Value::Object(fields) => {
            let mut rest = fields.clone();
            rest.shift_remove("cache_control");
            Value::Object(rest)
        }
        other => other.clone(),
    }
}

fn is_plain_text_block(block: &Value) -> bool {
    is_plain(block)
        && block.at("type") == "text"
        && block.at("text").is_string()
        && block.as_object().is_some_and(|fields| fields.keys().all(|key| matches!(key.as_str(), "type" | "text" | "cache_control")))
}

fn is_bare_text_block(block: &Value) -> bool {
    is_plain(block) && block.at("type") == "text" && block.at("text").is_string() && block.as_object().is_some_and(|fields| fields.len() == 2)
}

fn marked(block: &Value) -> bool {
    is_plain(block) && block.has("cache_control")
}

fn is_uncacheable(block: &Value) -> bool {
    block.text("type").is_some_and(|kind| UNCACHEABLE.contains(&kind))
}

/// Gives a block a copy of the mark when it has none of its own (`setDefaultMark`); a null mark gives nothing.
fn set_default_mark(block: Option<&mut Value>, mark: Option<&Value>) {
    if let (Some(block), Some(mark)) = (block, mark.filter(|mark| !mark.is_null()))
        && is_plain(block)
        && !block.has("cache_control")
    {
        block.put("cache_control", mark.clone());
    }
}

/// The body as JSON; none when it isn't UTF-8 text or isn't JSON (the JavaScript rejects both: one by
/// returning null, one by throwing, and every caller then leaves the body alone).
fn decode(payload: &[u8]) -> Option<Value> {
    serde_json::from_str(std::str::from_utf8(payload).ok()?).ok()
}

fn encode(body: &Value) -> Vec<u8> {
    stringify(body).into_bytes()
}

/// How many cache marks a value carries, nested ones included.
pub fn breakpoints(value: &Value) -> usize {
    let mut count = 0;
    let mut pending = vec![value];
    while let Some(node) = pending.pop() {
        match node {
            Value::Object(fields) => {
                if fields.contains_key("cache_control") {
                    count += 1;
                }
                pending.extend(fields.iter().filter(|(key, _)| key.as_str() != "cache_control").map(|(_, child)| child));
            }
            Value::Array(items) => pending.extend(items),
            _ => {}
        }
    }
    count
}

/// JavaScript's `===` for two values that may be absent.
fn strictly_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(a), Some(b)) if !a.is_object() && !a.is_array() => a == b,
        _ => false,
    }
}

/// Whether a request holds the queried turn: the one Claude Code sends the model, as opposed to its
/// own side requests on the run's route. Native reminders and cache marks can surround it.
fn matches_main_request(payload: &Value, queried: &Value) -> bool {
    let Some(messages) = payload.at("messages").as_array() else { return false };
    let content = messages.iter().rev().find(|message| message.at("role") == "user").map_or(&Value::Null, |message| message.at("content"));
    let blocks: Vec<Value> = match content {
        Value::String(text) => vec![json!({ "type": "text", "text": text })],
        Value::Array(blocks) => blocks.clone(),
        _ => return false,
    };
    let Some(queried) = queried.as_array().filter(|queried| !queried.is_empty()) else { return false };
    let matches = |block: Option<&Value>, wanted: &Value| {
        if wanted.at("type") == "tool_result" {
            block.is_some_and(|block| block.at("type") == "tool_result")
                && strictly_equal(block.and_then(|block| block.get("tool_use_id")), wanted.get("tool_use_id"))
        } else {
            block.is_some_and(|block| deep_equal(&plain(block), &plain(wanted)))
        }
    };
    (0..blocks.len()).any(|i| queried.iter().enumerate().all(|(j, wanted)| matches(blocks.get(i + j), wanted)))
}

/// The tool-schema size of the request that holds the queried turn (`mainRequestSchema`). The outer
/// none means the body can't be read or is some other request; the inner one, a request without a tool list.
pub fn main_request_schema(wire: &[u8], queried: &Value) -> Option<Option<Value>> {
    let payload = decode(wire)?;
    matches_main_request(&payload, queried).then(|| crate::size::request_tool_schema(payload.at("tools")))
}

fn text_of_content(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Array(blocks) if blocks.iter().all(is_bare_text_block) => Some(blocks.iter().filter_map(|block| block.text("text")).collect()),
        _ => None,
    }
}

fn restore_content(sent: &Value, host: &Value) -> Result<Value, QueriedTurnMismatch> {
    if host.is_string() || sent.is_string() {
        return match (text_of_content(sent), text_of_content(host)) {
            (Some(left), Some(right)) if left.starts_with(&right) => Ok(host.clone()),
            _ => Err(QueriedTurnMismatch),
        };
    }
    if let (Some(sent), Some(host)) = (sent.as_array(), host.as_array()) {
        return restore_sequence(sent, host).map(Value::Array);
    }
    if deep_equal(sent, host) { Ok(host.clone()) } else { Err(QueriedTurnMismatch) }
}

fn without_ignored(block: &Value) -> Value {
    let mut out = Map::new();
    for (key, value) in block.as_object().into_iter().flatten() {
        if !matches!(key.as_str(), "content" | "is_error" | "cache_control") {
            out.insert(key.clone(), value.clone());
        }
    }
    Value::Object(out)
}

fn restore_block(sent: &Value, host: &Value) -> Result<Value, QueriedTurnMismatch> {
    if !is_plain(sent) || !is_plain(host) {
        return Err(QueriedTurnMismatch);
    }
    let mut restored = host.clone();
    if host.at("type") == "tool_result" {
        let failed = |block: &Value| if block.has("is_error") { block.at("is_error").as_bool() } else { Some(false) };
        match (failed(sent), failed(host)) {
            (Some(left), Some(right)) if left == right => {}
            _ => return Err(QueriedTurnMismatch),
        }
        if !deep_equal(&without_ignored(sent), &without_ignored(host)) || sent.has("content") != host.has("content") {
            return Err(QueriedTurnMismatch);
        }
        if host.has("content") {
            restored.put("content", restore_content(sent.at("content"), host.at("content"))?);
        }
    } else if !deep_equal(&plain(sent), &plain(host)) {
        return Err(QueriedTurnMismatch);
    }
    if sent.has("cache_control") {
        if host.has("cache_control") && !deep_equal(sent.at("cache_control"), host.at("cache_control")) {
            return Err(QueriedTurnMismatch);
        }
        restored.put("cache_control", sent.at("cache_control").clone());
    }
    Ok(restored)
}

fn restore_sequence(sent: &[Value], host: &[Value]) -> Result<Vec<Value>, QueriedTurnMismatch> {
    let mut restored = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < host.len() {
        if j >= sent.len() {
            return Err(QueriedTurnMismatch);
        }
        if is_bare_text_block(&host[i]) && is_bare_text_block(&sent[j]) {
            let host_end = (i + 1..host.len()).find(|k| !is_bare_text_block(&host[*k])).unwrap_or(host.len());
            let sent_end = (j + 1..sent.len()).find(|k| !is_bare_text_block(&sent[*k])).unwrap_or(sent.len());
            let original: String = host[i..host_end].iter().filter_map(|block| block.text("text")).collect();
            let actual: String = sent[j..sent_end].iter().filter_map(|block| block.text("text")).collect();
            // Only the last run of text may have grown: a reminder Claude Code attached after it.
            let fits = if host_end == host.len() { actual.starts_with(&original) } else { actual == original };
            if !fits {
                return Err(QueriedTurnMismatch);
            }
            restored.extend(host[i..host_end].iter().cloned());
            i = host_end;
            j = sent_end;
        } else {
            restored.push(restore_block(&sent[j], &host[i])?);
            i += 1;
            j += 1;
        }
    }
    if sent[j..].iter().any(|block| !is_bare_text_block(block)) {
        return Err(QueriedTurnMismatch);
    }
    Ok(restored)
}

/// Restores a uniquely anchored tool-result turn to what the engine sent, without dropping protected
/// content: it strips only appended bare plain-text suffixes (such as Claude Code's account-email
/// reminder attached inside the last tool result) and keeps the cache marks that map to one block.
/// A turn that can't be proved lossless is a mismatch; a turn that holds no tool result is left alone.
pub fn restore_queried_turn(payload: &[u8], queried: &Value) -> Result<Option<Vec<u8>>, QueriedTurnMismatch> {
    let Some(queried) = queried.as_array().filter(|queried| !queried.is_empty()) else { return Ok(None) };
    if !queried.iter().any(|block| is_plain(block) && block.at("type") == "tool_result") {
        return Ok(None);
    }
    let mut body = decode(payload).filter(is_plain).ok_or(QueriedTurnMismatch)?;
    let messages = body.get_mut("messages").and_then(Value::as_array_mut).ok_or(QueriedTurnMismatch)?;
    let last_assistant = messages.iter().rposition(|message| is_plain(message) && message.at("role") == "assistant");
    let newest_at = last_assistant.map_or(0, |at| at + 1);
    let native = match messages.get(newest_at) {
        Some(newest) if is_plain(newest) && newest.at("role") == "user" => newest.at("content").as_array().ok_or(QueriedTurnMismatch)?.clone(),
        _ => return Err(QueriedTurnMismatch),
    };

    let result_ids: Vec<&Value> =
        queried.iter().filter(|block| is_plain(block) && block.at("type") == "tool_result").map(|block| block.at("tool_use_id")).collect();
    let distinct = result_ids.iter().enumerate().all(|(at, id)| result_ids[..at].iter().all(|other| id != other));
    if result_ids.iter().any(|id| id.as_str().is_none_or(str::is_empty)) || !distinct {
        return Err(QueriedTurnMismatch);
    }
    let native_ids: Vec<&Value> =
        native.iter().filter(|block| is_plain(block) && block.at("type") == "tool_result").map(|block| block.at("tool_use_id")).collect();
    if result_ids.len() != native_ids.len() || result_ids.iter().zip(&native_ids).any(|(a, b)| a != b) {
        return Err(QueriedTurnMismatch);
    }

    let restored = restore_sequence(&native, queried)?;
    if deep_equal(&Value::Array(native), &Value::Array(restored.clone())) {
        return Ok(None);
    }
    messages[newest_at].put("content", restored);
    Ok(Some(encode(&body)))
}

/// The last block's text of a system message when text can be added to it: the message's own text, or
/// its last block when that is a text block.
fn appendable_text(content: &Value) -> Option<&str> {
    match content {
        Value::String(text) => Some(text),
        Value::Array(blocks) => blocks.last().filter(|block| block.at("type") == "text").and_then(|block| block.text("text")),
        _ => None,
    }
}

fn append_text(content: &mut Value, extra: &str) {
    match content {
        Value::String(text) => text.push_str(extra),
        Value::Array(blocks) => {
            if let Some(block) = blocks.last_mut() {
                let text = format!("{}{extra}", block.text("text").unwrap_or_default());
                block.put("text", text);
            }
        }
        _ => {}
    }
}

/// Whether every message is one the context transform understands (a role it knows, string or block content of known shape).
fn understood(messages: &[Value]) -> bool {
    messages.iter().all(|message| {
        if !is_plain(message) || !matches!(message.text("role"), Some("system" | "user" | "assistant")) {
            return false;
        }
        match message.at("content") {
            Value::String(_) => true,
            Value::Array(blocks) => {
                blocks.iter().all(|block| is_plain(block) && block.at("type").is_string() && (block.at("type") != "text" || block.at("text").is_string()))
            }
            _ => false,
        }
    })
}

/// The last block of a message's content, to give a mark to.
fn last_block_of(message: Option<&mut Value>) -> Option<&mut Value> {
    message?.get_mut("content")?.as_array_mut()?.last_mut()
}

/// Moves the text of the date line into the Environment message `env`; whether it could be moved.
fn move_date_line(messages: &mut [Value], env: usize, text: &str) -> bool {
    if appendable_text(messages[env].at("content")).is_none_or(|held| held.ends_with(text)) {
        return false;
    }
    if let Some(content) = messages[env].get_mut("content") {
        append_text(content, &format!("\n\n{text}"));
    }
    true
}

/// Keeps Claude Code's per-request context in the stable prefix that later calls replay: moves a
/// trailing date-line system message (or the leading date block of a multi-block trailing system
/// message) into the first earlier system (Environment) message, passing any cache mark it had to the
/// message before; and on turns that aren't the first, drops plain-text blocks Claude Code put before
/// the queried frame in the newest user turn, passing their mark to the block that follows.
pub fn stable_request_context(payload: &[u8], queried: &Value) -> Option<Vec<u8>> {
    let mut body = decode(payload).filter(is_plain)?;
    let messages = body.get_mut("messages")?.as_array_mut()?;
    if !understood(messages) || (!queried.is_null() && !queried.as_array().is_some_and(|queried| queried.iter().all(is_plain))) {
        return None;
    }
    let mut changed = false;
    if let Some(last) = messages.len().checked_sub(1) {
        let env = messages[..last].iter().position(|message| message.at("role") == "system");
        let content = messages[last].at("content").clone();
        let single = match &content {
            Value::String(text) => Some(json!({ "type": "text", "text": text })),
            Value::Array(blocks) if blocks.len() == 1 => Some(blocks[0].clone()),
            _ => None,
        };
        let is_date = |block: &Value| block.at("type") == "text" && block.text("text").is_some_and(|text| DATE_LINE.is_match(text));
        if let (true, Some(env)) = (messages[last].at("role") == "system", env) {
            if let Some(tail) = single.as_ref().filter(|tail| is_date(tail)) {
                let text = tail.text("text").unwrap_or_default();
                if move_date_line(messages, env, text) {
                    let mark = if tail.has("cache_control") { tail.get("cache_control").cloned() } else { messages[last].get("cache_control").cloned() };
                    messages.pop();
                    set_default_mark(last_block_of(messages.last_mut()), mark.as_ref());
                    changed = true;
                }
            } else if let Some(first) = content.as_array().filter(|blocks| blocks.len() > 1).map(|blocks| &blocks[0]).filter(|first| is_date(first))
                && move_date_line(messages, env, first.text("text").unwrap_or_default())
            {
                if let Some(blocks) = messages[last].get_mut("content").and_then(Value::as_array_mut) {
                    blocks.remove(0);
                }
                let previous = messages.len().checked_sub(2);
                set_default_mark(last_block_of(previous.and_then(|at| messages.get_mut(at))), first.get("cache_control"));
                changed = true;
            }
        }
    }

    let newest = messages.iter().rposition(|message| message.at("role") == "user");
    let has_assistant = messages.iter().any(|message| message.at("role") == "assistant");
    if let (Some(newest), Some(queried), true) = (newest, queried.as_array().filter(|queried| !queried.is_empty()), has_assistant)
        && queried.iter().any(|block| block.at("type") != "tool_result")
        && let Some(blocks) = messages[newest].get_mut("content").and_then(Value::as_array_mut)
    {
        let frame: Vec<Value> = queried.iter().map(plain).collect();
        let hits: Vec<usize> = (0..=blocks.len().saturating_sub(frame.len()))
            .filter(|i| blocks.len() >= frame.len() && blocks[*i..*i + frame.len()].iter().zip(&frame).all(|(block, wanted)| deep_equal(&plain(block), wanted)))
            .collect();
        if let [k] = hits[..]
            && k > 0
            && blocks[..k].iter().all(is_plain_text_block)
        {
            let mark = blocks[..k].iter().find(|block| block.has("cache_control")).map(|block| block.at("cache_control").clone());
            blocks.drain(..k);
            set_default_mark(blocks.first_mut(), mark.as_ref());
            changed = true;
        }
    }
    changed.then(|| encode(&body))
}

/// Drops plain-text blocks Claude Code put before the queried frame on the opening user turn.
fn frame_first(messages: &mut [Value], queried: &[Value]) -> bool {
    if messages.iter().any(|message| is_plain(message) && message.at("role") == "assistant") {
        return false;
    }
    let Some(first) = messages.iter_mut().find(|message| is_plain(message) && message.at("role") == "user") else { return false };
    let Some(content) = first.get_mut("content").and_then(Value::as_array_mut) else { return false };
    if queried.is_empty() || content.len() <= queried.len() {
        return false;
    }
    let want: Vec<Value> = queried.iter().map(plain).collect();
    let starts: Vec<usize> = (0..=content.len() - queried.len())
        .filter(|k| content[*k..*k + queried.len()].iter().zip(&want).all(|(block, wanted)| deep_equal(&plain(block), wanted)))
        .collect();
    let [k] = starts[..] else { return false };
    if k == 0 || !content[..k].iter().all(is_plain_text_block) {
        return false;
    }
    let mark = content[..k].iter().find(|block| block.has("cache_control")).map(|block| block.at("cache_control").clone());
    content.drain(..k);
    set_default_mark(content.first_mut(), mark.as_ref());
    true
}

/// Whether a message starts a turn: the person speaks, and not only with tool results.
fn opens_turn(message: &Value) -> bool {
    if !is_plain(message) || message.at("role") != "user" {
        return false;
    }
    match message.at("content") {
        Value::String(_) => true,
        Value::Array(blocks) => blocks.iter().any(|block| !is_plain(block) || block.at("type") != "tool_result"),
        _ => false,
    }
}

/// A block's place: the message, then the block in its content.
type Pos = (usize, usize);

fn messages_of(body: &Value) -> &[Value] {
    body.at("messages").as_array().map_or(&[][..], Vec::as_slice)
}

fn blocks_of(message: &Value) -> &[Value] {
    message.get("content").and_then(Value::as_array).map_or(&[][..], Vec::as_slice)
}

fn block_at(body: &Value, (i, j): Pos) -> Option<&Value> {
    blocks_of(messages_of(body).get(i)?).get(j)
}

fn block_at_mut(body: &mut Value, (i, j): Pos) -> Option<&mut Value> {
    body.get_mut("messages")?.as_array_mut()?.get_mut(i)?.get_mut("content")?.as_array_mut()?.get_mut(j)
}

/// What `keepTurnMark` found worth doing.
enum Mark {
    /// Copy the mark of the first later block onto the block at the position.
    Copy(Pos, Pos),
    /// Move the mark of a spare block onto the block at the position.
    Move(Pos, Pos),
}

/// Looks for a turn-start block to carry a mark when a tool loop runs longer than the look-back.
fn turn_mark(body: &Value, last: Option<usize>, target: Pos) -> Option<Mark> {
    let messages = messages_of(body);
    let last_at = last.unwrap_or(0);
    let opening = (0..last_at).rev().find(|i| opens_turn(&messages[*i]))?;
    // The first assistant turn after it that holds thinking: thinking can't carry a mark.
    let thought = (opening + 1..=last_at).find(|i| {
        let message = &messages[*i];
        is_plain(message)
            && message.at("role") == "assistant"
            && message.at("content").as_array().is_some_and(|blocks| blocks.iter().any(|block| is_plain(block) && is_uncacheable(block)))
    })?;
    let frame = (opening + 1..thought).rev().find(|i| is_plain(&messages[*i]) && messages[*i].at("role") == "user").unwrap_or(opening);
    let content = messages[frame].at("content").as_array()?;
    let j = content.iter().rposition(|block| is_plain(block) && !is_uncacheable(block))?;
    if marked(&content[j]) || (frame, j) >= target {
        return None;
    }
    let span: usize = (frame..target.0).map(|i| messages.get(i).and_then(|message| message.at("content").as_array()).map_or(1, Vec::len)).sum();
    if span + target.1 < LOOKBACK + j {
        return None;
    }
    let later: Vec<Pos> = messages
        .iter()
        .enumerate()
        .flat_map(|(i, message)| blocks_of(message).iter().enumerate().filter(|(_, block)| marked(block)).map(move |(k, _)| (i, k)))
        .filter(|pos| (frame, j) < *pos)
        .collect();
    let first = *later.first()?;
    if breakpoints(body) < MAX_BREAKPOINTS {
        return Some(Mark::Copy((frame, j), first));
    }
    let spare = later.iter().find(|pos| **pos < target).copied()?;
    block_at(body, target).is_some_and(marked).then_some(Mark::Move((frame, j), spare))
}

/// Strips prepended context on the opening turn, folds any message breakpoints after the stable
/// prefix onto the last cacheable stable block, and keeps a turn-start breakpoint after tool loops
/// longer than the look-back while staying within the most marks and leaving system and tools alone.
pub fn pin_message_breakpoint(payload: &[u8], queried: &Value) -> Option<Vec<u8>> {
    let queried = queried.as_array().filter(|queried| !queried.is_empty())?;
    let mut body = decode(payload).filter(is_plain)?;
    let reordered = frame_first(body.get_mut("messages")?.as_array_mut()?, queried);

    let messages = messages_of(&body);
    let blocks: Vec<Pos> = messages.iter().enumerate().flat_map(|(i, message)| (0..blocks_of(message).len()).map(move |j| (i, j))).collect();
    let marked_blocks: Vec<Pos> = blocks.iter().copied().filter(|pos| block_at(&body, *pos).is_some_and(marked)).collect();
    if marked_blocks.is_empty() && !reordered {
        return None;
    }
    let last = messages.iter().rposition(|message| is_plain(message) && message.at("role") == "assistant");
    let mut stable: Vec<Pos> = blocks.iter().copied().filter(|(i, _)| last.is_some_and(|last| *i <= last)).collect();
    let boundary = last.map_or(0, |last| last + 1);
    if let Some(newest) = messages.get(boundary).filter(|message| is_plain(message) && message.at("role") == "user")
        && let Some(content) = newest.at("content").as_array()
    {
        let prefix = content.iter().zip(queried).take_while(|(block, wanted)| deep_equal(&plain(block), &plain(wanted))).count();
        let rest_is_result = content.get(prefix).is_some_and(|block| is_plain(block) && block.at("type") == "tool_result");
        if !rest_is_result {
            stable.extend((0..prefix).map(|j| (boundary, j)));
        }
    }
    let target = stable.iter().rev().copied().find(|pos| block_at(&body, *pos).is_some_and(|block| is_plain(block) && !is_uncacheable(block)));
    let after: Vec<Pos> = target.map_or_else(Vec::new, |target| marked_blocks.iter().copied().filter(|pos| target < *pos).collect());
    let folded = !after.is_empty();
    if let (Some(target), Some(first)) = (target, after.first()) {
        let moved = block_at(&body, *first).map(|block| block.at("cache_control").clone());
        for pos in &after {
            if let Some(fields) = block_at_mut(&mut body, *pos).and_then(Value::as_object_mut) {
                fields.shift_remove("cache_control");
            }
        }
        set_default_mark(block_at_mut(&mut body, target), moved.as_ref());
    }
    let turn = match target.and_then(|target| turn_mark(&body, last, target)) {
        Some(Mark::Copy(at, from)) => {
            let mark = block_at(&body, from).map(|block| block.at("cache_control").clone());
            if let (Some(block), Some(mark)) = (block_at_mut(&mut body, at), mark) {
                block.put("cache_control", mark);
            }
            true
        }
        Some(Mark::Move(at, from)) => {
            let mark = block_at_mut(&mut body, from).and_then(|block| block.as_object_mut()?.shift_remove("cache_control"));
            if let (Some(block), Some(mark)) = (block_at_mut(&mut body, at), mark) {
                block.put("cache_control", mark);
            }
            true
        }
        None => false,
    };
    (reordered || folded || turn).then(|| encode(&body))
}

/// Removes message cache marks, leaving the marks of `system` and `tools`.
pub fn drop_message_breakpoints(payload: &[u8]) -> Option<Vec<u8>> {
    let mut body = decode(payload).filter(is_plain)?;
    let mut dropped = false;
    for message in body.get_mut("messages")?.as_array_mut()? {
        for block in message.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(fields) = block.as_object_mut().filter(|fields| fields.contains_key("cache_control")) {
                fields.shift_remove("cache_control");
                dropped = true;
            }
        }
    }
    dropped.then(|| encode(&body))
}

/// Restores `{ type: "tool_reference", tool_name }` blocks in the `tool_result` blocks of the
/// messages. Claude Code replaces them with plain placeholder text when its own tool search is off;
/// restoring them keeps Anthropic's on-demand tool expansion working across every turn without
/// changing an earlier turn's cache prefix. `references` maps a tool use's id to what its result held.
pub fn restore_tool_references(payload: &[u8], references: &Map) -> Option<Vec<u8>> {
    if references.is_empty() {
        return None;
    }
    let mut body = decode(payload).filter(is_plain)?;
    let mut changed = false;
    for message in body.get_mut("messages")?.as_array_mut()? {
        if !is_plain(message) || message.at("role") != "user" {
            continue;
        }
        for block in message.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
            if !is_plain(block) || block.at("type") != "tool_result" {
                continue;
            }
            let Some(id) = block.text("tool_use_id") else { continue };
            let Some(expected) = references.get(id).and_then(Value::as_array).filter(|expected| !expected.is_empty()) else { continue };
            let wanted: Vec<Value> = expected.iter().filter(|item| is_plain(item) && item.at("type") == "tool_reference").cloned().collect();
            if wanted.is_empty() {
                continue;
            }
            let current: Vec<Value> = match block.at("content") {
                Value::Array(items) => items.clone(),
                Value::String(text) => vec![json!({ "type": "text", "text": text })],
                _ => continue,
            };
            // Already the expected references, in place: nothing to restore.
            let strip = |items: &[Value]| items.iter().map(plain).collect::<Vec<_>>();
            if current.len() == wanted.len()
                && current.iter().all(|item| is_plain(item) && item.at("type") == "tool_reference")
                && deep_equal(&Value::Array(strip(&current)), &Value::Array(strip(&wanted)))
            {
                continue;
            }
            // Only text may be replaced: Anthropic forbids mixing `tool_reference` with text in a `tool_result`.
            let mut kept_mark: Option<Value> = None;
            let mut replaceable = true;
            for item in &current {
                if is_plain(item) && item.has("cache_control") && kept_mark.as_ref().is_none_or(Value::is_null) {
                    kept_mark = Some(item.at("cache_control").clone());
                }
                let reference = is_plain(item) && item.at("type") == "tool_reference";
                if !reference && !is_plain_text_block(item) {
                    replaceable = false;
                    break;
                }
            }
            if !replaceable {
                continue;
            }
            let mut restored = wanted;
            set_default_mark(restored.last_mut(), kept_mark.as_ref());
            block.put("content", restored);
            changed = true;
        }
    }
    changed.then(|| encode(&body))
}

/// Gives every ephemeral `cache_control` mark the time to live `ttl` ("1h"), where Anthropic puts
/// them: on the request itself, system blocks, tool definitions and message content blocks (a tool
/// result's own content included). A tool's input and schema are the model's and the app's data, and stay.
pub fn upgrade_cache_ttl(payload: &[u8], ttl: &str) -> Option<Vec<u8>> {
    if ttl.is_empty() {
        return None;
    }
    let mut body = decode(payload).filter(is_plain)?;
    let mut changed = false;
    fn mark(block: &mut Value, ttl: &str, changed: &mut bool) {
        let Some(current) = block.get("cache_control").filter(|current| is_plain(current) && current.at("type") == "ephemeral" && current.at("ttl") != ttl)
        else {
            return;
        };
        let mut upgraded = current.clone();
        upgraded.put("ttl", ttl);
        block.put("cache_control", upgraded);
        *changed = true;
    }
    fn blocks(list: Option<&mut Value>, ttl: &str, changed: &mut bool) {
        for block in list.and_then(Value::as_array_mut).into_iter().flatten() {
            mark(block, ttl, changed);
            if is_plain(block) && block.at("type") == "tool_result" {
                blocks(block.get_mut("content"), ttl, changed);
            }
        }
    }
    // The request's own top-level mark (Anthropic's automatic caching) is one too.
    mark(&mut body, ttl, &mut changed);
    blocks(body.get_mut("system"), ttl, &mut changed);
    for tool in body.get_mut("tools").and_then(Value::as_array_mut).into_iter().flatten() {
        mark(tool, ttl, &mut changed);
    }
    for message in body.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten() {
        blocks(message.get_mut("content"), ttl, &mut changed);
    }
    changed.then(|| encode(&body))
}

/// Replaces the system content of a Messages request with Botkins' own prompt, keeping the cache
/// mark the system parts had and nothing else of them (names, metadata, extra parts).
fn set_request_prompt(body: &mut Value, prompt: &str) {
    let is_instruction = |item: &Value| matches!(item.text("role"), Some("system" | "developer"));
    let history = body.get("messages").map(|items| match items {
        Value::Array(items) => Value::Array(items.iter().filter(|item| !is_instruction(item)).cloned().collect()),
        other => other.clone(),
    });
    let system = body.at("system").clone();
    body.drop_field("system");
    body.drop_field("instructions");
    body.drop_field("input");
    // Collapse just the SDK's own marks. A request may already use all four Anthropic breakpoints on its tools and history.
    let marks: Vec<&Value> = system.as_array().into_iter().flatten().filter(|part| part.at("cache_control").at("type") == "ephemeral").collect();
    let long = marks.iter().any(|part| part.at("cache_control").at("ttl") == "1h");
    let mut part = json!({ "type": "text", "text": prompt });
    if !marks.is_empty() {
        part.put("cache_control", if long { json!({ "type": "ephemeral", "ttl": "1h" }) } else { json!({ "type": "ephemeral" }) });
    }
    body.put("system", if system.is_string() { json!(prompt) } else { json!([part]) });
    if let Some(history) = history {
        body.put("messages", history);
    }
}

/// What a body is transformed with.
#[derive(Clone, Debug, Default)]
pub struct Transform<'a> {
    /// Botkins' system prompt, put in place of whatever Claude Code sends for the request that holds the queried turn.
    pub system_prompt: Option<&'a str>,
    /// Message cache marks are dropped.
    pub one_shot: bool,
    /// What earlier tool results held, by tool use id.
    pub tool_references: Option<&'a Map>,
    /// The time to live ("1h") every cache mark is given.
    pub cache_ttl: Option<&'a str>,
}

/// Claude Code's own identity block, which comes before the supplied prompt.
const NATIVE_IDENTITY: &str = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

/// The full admission sequence on a `POST /v1/messages` body, failing open at every step. The bytes
/// to forward are borrowed when nothing changed.
pub fn transform_messages_body<'a>(payload: &'a [u8], queried: &Value, options: &Transform<'_>) -> Cow<'a, [u8]> {
    let mut out: Cow<'a, [u8]> = Cow::Borrowed(payload);
    let step = |out: &mut Cow<'a, [u8]>, next: Option<Vec<u8>>| {
        if let Some(next) = next {
            *out = Cow::Owned(next);
        }
    };
    if options.one_shot {
        let next = drop_message_breakpoints(&out);
        step(&mut out, next);
    }
    if let Some(references) = options.tool_references {
        let next = restore_tool_references(&out, references);
        step(&mut out, next);
    }
    if let Ok(next) = restore_queried_turn(&out, queried) {
        step(&mut out, next);
    }
    // A provider can add its own system text after accepting the session prompt. The bot's
    // instructions are not given to unrelated SDK requests on the same route.
    if let Some(prompt) = options.system_prompt.filter(|prompt| !prompt.is_empty()) {
        let Ok(mut decoded) = serde_json::from_slice::<Value>(&out) else { return out };
        if matches_main_request(&decoded, queried) {
            // Claude Code puts its own billing metadata and agent identification before the supplied
            // prompt. They belong to the CLI, and replacing the entire system array strips them even
            // when it already contains exactly the prompt we handed over.
            let system = decoded.at("system").clone();
            let parts = system.as_array().map_or(&[][..], Vec::as_slice);
            let native = parts
                .first()
                .is_some_and(|part| part.at("type") == "text" && part.text("text").is_some_and(|text| text.starts_with("x-anthropic-billing-header:")));
            set_request_prompt(&mut decoded, prompt);
            if native {
                // Accept only the native SDK identity and our exact prompt. Any extra system text
                // still gets replaced, even if it precedes the correct prompt.
                let identity = parts.len() == 3 && parts[1].at("type") == "text" && parts[1].at("text") == NATIVE_IDENTITY;
                if identity && parts[2].at("type") == "text" && parts[2].at("text") == prompt {
                    decoded.put("system", system.clone());
                } else if let Some(list) = decoded.get_mut("system").and_then(Value::as_array_mut) {
                    list.insert(0, parts[0].clone());
                }
            }
            out = Cow::Owned(encode(&decoded));
        }
    }
    let next = stable_request_context(&out, queried);
    step(&mut out, next);
    let next = pin_message_breakpoint(&out, queried);
    step(&mut out, next);
    // The longer cache a Botkins session asked for, on the marks Claude Code really sends.
    if let Some(ttl) = options.cache_ttl {
        let next = upgrade_cache_ttl(&out, ttl);
        step(&mut out, next);
    }
    out
}
