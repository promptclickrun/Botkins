//! One stable name for Botkins' tools toward the model. Follows
//! `desktop/desktop/harness/botkins-names.mjs`.
//!
//! The Botkins harness reaches Botkins' tools through a bridge named per session
//! (`botkins-<hash>`), so the engine sends tool names such as `botkins-3f9a..._note_add`. A name
//! that differs per chat changes the start of every request, and the model's prompt cache misses on
//! each new chat. The gateway sends the model one stable name instead (`botkins_note_add`) and gives
//! the engine back its own name in the answer, so the engine still calls its bridge.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json::JsonMut};
use regex::Regex;

use crate::text::Utf8Stream;

/// The name every session's bridge tools have toward the model.
pub const STABLE_BRIDGE: &str = "botkins";

static BRIDGE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new("^botkins-[0-9a-f]{16}$").expect("a fixed pattern"));
static EVENT_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n\r?\n").expect("a fixed pattern"));
static ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/b/([^/]+)(/.*)$").expect("a fixed pattern"));

/// Whether a text is a session's bridge name, as the engine names it: `botkins-` and 16 hex digits.
pub fn is_bridge_name(name: &str) -> bool {
    BRIDGE_NAME.is_match(name)
}

/// Replace only this session's prefix, at a JavaScript (ASCII) word boundary. A literal match
/// avoids building a new regular expression for each step of a chat.
fn rename_prefix(text: &mut String, prefix: &str) {
    if text.len() < prefix.len() {
        return;
    }
    let mut renamed = String::new();
    let mut at = 0;
    for (start, _) in text.match_indices(prefix) {
        if start > 0 {
            let previous = text.as_bytes()[start - 1];
            if previous.is_ascii_alphanumeric() || previous == b'_' {
                continue;
            }
        }
        renamed.push_str(&text[at..start]);
        renamed.push_str(STABLE_BRIDGE);
        renamed.push('_');
        at = start + prefix.len();
    }
    if at != 0 {
        renamed.push_str(&text[at..]);
        *text = renamed;
    }
}

fn rename_strings(value: &mut Value, prefix: &str, execute: Option<&str>) {
    match value {
        Value::String(text) => rename_prefix(text, prefix),
        Value::Array(items) => items.iter_mut().for_each(|item| rename_strings(item, prefix, execute)),
        Value::Object(fields) => {
            for (key, field) in fields.iter_mut() {
                if execute.is_some() && key == "name" && field.as_str() == execute {
                    *field = Value::from("execute");
                } else {
                    rename_strings(field, prefix, execute);
                }
            }
        }
        _ => {}
    }
}

/// The request as the model gets it: the session's bridge name is the stable one everywhere.
pub fn to_model_names(body: &mut Value, bridge: &str, code_mode: bool) {
    if !is_bridge_name(bridge) {
        return;
    }
    let prefix = format!("{bridge}_");
    let execute = code_mode.then(|| format!("{prefix}execute"));
    rename_strings(body, &prefix, execute.as_deref());
}

/// Splits `/b/<bridge>/<route>` into the bridge and the route; any other path has no bridge. A name
/// that isn't a bridge's has no route at all.
pub fn bridge_route(path: &str) -> (Option<String>, Option<String>) {
    let Some(found) = ROUTE.captures(path) else { return (None, Some(path.to_owned())) };
    if !is_bridge_name(&found[1]) {
        return (None, None);
    }
    (Some(found[1].to_owned()), Some(found[2].to_owned()))
}

/// Told each message of an answer as it was parsed (`None` for a frame that couldn't be read).
pub type Observe = Box<dyn FnMut(Option<&Value>) + Send>;

enum Line {
    Data,
    Text(String),
}

enum Held {
    /// An event with its data parsed.
    Event { lines: Vec<Line>, data: Value },
    /// A comment or heartbeat, as it came.
    Raw(String),
}

/// A tool call whose name may still be partial: where its first delta's function is, and the name so far.
struct Call {
    key: String,
    first: (usize, usize, usize),
    name: String,
    id: Value,
    done: bool,
}

#[derive(Default)]
struct Pending {
    events: Vec<Held>,
    calls: Vec<Call>,
}

/// The answer as the engine gets it, with the model's stable tool names given back as the session's
/// bridge names. The rewrite reads the protocol, never raw bytes:
///   - An event stream is cut into whole events (a blank line ends one), however the network splits
///     it; each event's JSON is parsed and only tool-name fields are renamed.
///   - A chat completion's tool name can come in pieces over several deltas. The engine takes a
///     tool's name from the first delta that has one, so the pieces are held and the whole name
///     (renamed) goes out in the first of them; the other deltas go out as they were, without a name.
///   - Any other answer (a JSON body, an error) is read whole and renamed the same way.
///
/// Model text is never touched: only a `name` that belongs to a tool call, a tool_use block or a
/// function call is.
pub struct EngineNamer {
    bridge: String,
    code_mode: bool,
    observe: Option<Observe>,
    decoder: Utf8Stream,
    stream: Option<bool>,
    buffer: String,
    held: Option<Pending>,
}

impl EngineNamer {
    /// A namer for the session `bridge`; `observe` sees each parsed frame as it passes.
    pub fn new(bridge: &str, code_mode: bool, observe: Option<Observe>) -> Self {
        Self { bridge: bridge.to_owned(), code_mode, observe, decoder: Utf8Stream::default(), stream: None, buffer: String::new(), held: None }
    }

    /// The answer's content type, given before its body.
    pub fn set_type(&mut self, content_type: Option<&str>) {
        self.stream = Some(content_type.is_some_and(|text| text.to_ascii_lowercase().contains("event-stream")));
    }

    fn rename(&self, name: &str) -> String {
        if self.code_mode && name == "execute" {
            format!("{}_execute", self.bridge)
        } else if let Some(rest) = name.strip_prefix(&format!("{STABLE_BRIDGE}_")) {
            format!("{}_{rest}", self.bridge)
        } else {
            name.to_owned()
        }
    }

    fn rename_field(&self, holder: &mut Value, field: &str) {
        if let Some(name) = holder.text(field).map(|name| self.rename(name)) {
            holder.put(field, name);
        }
    }

    /// Renames the tool names of one JSON message (any of the three APIs, whole or streamed).
    fn rename_message(&self, data: &mut Value) {
        if let Some(choices) = data.get_mut("choices").and_then(Value::as_array_mut) {
            for choice in choices {
                let Some(calls) = choice.get_mut("message").and_then(|message| message.get_mut("tool_calls")).and_then(Value::as_array_mut) else { continue };
                for call in calls {
                    if let Some(function) = call.get_mut("function").filter(|function| truthy(function)) {
                        self.rename_field(function, "name");
                    }
                }
            }
        }
        if let Some(block) = data.get_mut("content_block").filter(|block| matches!(block.text("type"), Some("tool_use" | "server_tool_use"))) {
            self.rename_field(block, "name");
        }
        if let Some(blocks) = data.get_mut("content").and_then(Value::as_array_mut) {
            for block in blocks.iter_mut().filter(|block| block.text("type") == Some("tool_use")) {
                self.rename_field(block, "name");
            }
        }
        if let Some(item) = data.get_mut("item").filter(|item| item.text("type") == Some("function_call")) {
            self.rename_field(item, "name");
        }
        if let Some(list) = data.get_mut("output").and_then(Value::as_array_mut) {
            for item in list.iter_mut().filter(|item| item.text("type") == Some("function_call")) {
                self.rename_field(item, "name");
            }
        }
        if let Some(list) = data.get_mut("response").and_then(|response| response.get_mut("output")).and_then(Value::as_array_mut) {
            for item in list.iter_mut().filter(|item| item.text("type") == Some("function_call")) {
                self.rename_field(item, "name");
            }
        }
        if data.text("type").is_some_and(|kind| kind.starts_with("response.function_call")) && data.at("name").is_string() {
            self.rename_field(data, "name");
        }
    }

    fn observed(&mut self, data: Option<&Value>) {
        if let Some(observe) = self.observe.as_mut() {
            observe(data);
        }
    }

    fn function_at<'a>(events: &'a mut [Held], current: &'a mut Held, at: (usize, usize, usize)) -> Option<&'a mut Value> {
        let held = if at.0 < events.len() { &mut events[at.0] } else { current };
        let Held::Event { data, .. } = held else { return None };
        data.get_mut("choices")?.get_mut(at.1)?.get_mut("delta")?.get_mut("tool_calls")?.get_mut(at.2)?.get_mut("function")
    }

    /// Gives out the held chat deltas: each held tool call's whole name, renamed, in its first delta.
    fn release(&mut self) -> String {
        let Some(mut pending) = self.held.take() else { return String::new() };
        let calls = std::mem::take(&mut pending.calls);
        for call in &calls {
            let name = self.rename(&call.name);
            let mut none = Held::Raw(String::new());
            if let Some(function) = Self::function_at(&mut pending.events, &mut none, call.first) {
                function.put("name", name);
            }
        }
        pending
            .events
            .iter()
            .map(|item| match item {
                Held::Raw(raw) => format!("{raw}\n\n"),
                Held::Event { lines, data } => serialize(lines, data),
            })
            .collect()
    }

    /// One whole event of a stream.
    fn on_event(&mut self, text: &str) -> String {
        let lines = split_lines(text);
        let data_lines: Vec<usize> = lines.iter().enumerate().filter(|(_, line)| line.starts_with("data:")).map(|(at, _)| at).collect();
        // Comment and heartbeat events (no data lines) must not flush split tool names early.
        if data_lines.is_empty() {
            if let Some(held) = self.held.as_mut() {
                held.events.push(Held::Raw(text.to_owned()));
                return String::new();
            }
            return format!("{text}\n\n");
        }
        if data_lines.len() != 1 {
            self.observed(None);
            return self.release() + text + "\n\n";
        }
        let at = data_lines[0];
        let Ok(mut data) = serde_json::from_str::<Value>(js::trim(&lines[at][5..])) else {
            // The engine may understand a frame we cannot classify. Do not interrupt past it.
            self.observed(None);
            return self.release() + text + "\n\n";
        };
        self.observed(Some(&data));
        let event_lines: Vec<Line> =
            lines.iter().enumerate().map(|(index, line)| if index == at { Line::Data } else { Line::Text((*line).to_owned()) }).collect();
        // Chat deltas that carry tool-call updates: track per-call name completeness so interleaved
        // parallel tool calls never release one's name mid-word.
        let mut pieces: Vec<(String, (usize, usize), String, Value)> = Vec::new();
        let mut arg_keys: Vec<String> = Vec::new();
        for (c, choice) in data.at("choices").as_array().into_iter().flatten().enumerate() {
            let choice_index = match choice.at("index") {
                Value::Null => Value::from(c),
                index => index.clone(),
            };
            for (t, call) in choice.at("delta").at("tool_calls").as_array().into_iter().flatten().enumerate() {
                let index = match call.at("index") {
                    Value::Null => Value::from(0),
                    index => index.clone(),
                };
                let key = format!("{}:{}", js::string(&choice_index), js::string(&index));
                if let Some(name) = call.at("function").filled("name") {
                    pieces.push((key.clone(), (c, t), name.to_owned(), call.at("id").clone()));
                }
                if call.at("function").filled("arguments").is_some() {
                    arg_keys.push(key);
                }
            }
        }
        let finishing = data.at("choices").as_array().is_some_and(|choices| choices.iter().any(|choice| truthy(choice.at("finish_reason"))));
        if !pieces.is_empty() {
            let mut held = self.held.take().unwrap_or_default();
            let current = held.events.len();
            let mut event = Held::Event { lines: event_lines, data };
            for (key, (c, t), name, id) in pieces {
                let known = held.calls.iter().position(|call| call.key == key);
                // A delta with a new call id starts a new call at this index.
                let starts = known.is_none_or(|known| truthy(&id) && truthy(&held.calls[known].id) && held.calls[known].id != id);
                match known {
                    Some(known) if !starts => {
                        held.calls[known].name.push_str(&name);
                        if let Some(function) = Self::function_at(&mut held.events, &mut event, (current, c, t)).and_then(Value::as_object_mut) {
                            function.shift_remove("name");
                        }
                    }
                    _ => {
                        if let Some(known) = known {
                            let (first, old) = (held.calls[known].first, self.rename(&held.calls[known].name));
                            if let Some(function) = Self::function_at(&mut held.events, &mut event, first) {
                                function.put("name", old);
                            }
                        }
                        let call = Call { key, first: (current, c, t), name, id, done: false };
                        match known {
                            Some(known) => held.calls[known] = call,
                            None => held.calls.push(call),
                        }
                    }
                }
            }
            mark_arguments(&mut held, &arg_keys);
            held.events.push(event);
            self.held = Some(held);
            return if finishing || self.all_complete() { self.release() } else { String::new() };
        }
        if self.held.is_some() {
            self.rename_message(&mut data);
            if let Some(held) = self.held.as_mut() {
                held.events.push(Held::Event { lines: event_lines, data });
                mark_arguments(held, &arg_keys);
            }
            // Every event waits, in order, while any call's name may still be partial: text, a usage
            // chunk, an empty choices list or another call's delta never release a name mid-word.
            return if finishing || self.all_complete() { self.release() } else { String::new() };
        }
        self.rename_message(&mut data);
        serialize(&event_lines, &data)
    }

    fn all_complete(&self) -> bool {
        self.held.as_ref().is_some_and(|held| held.calls.iter().all(|call| call.done))
    }

    /// What of the answer can go out now, given the next piece of its body.
    pub fn push(&mut self, chunk: &[u8]) -> String {
        let text = self.decoder.push(chunk);
        self.buffer.push_str(&text);
        if self.stream != Some(true) {
            return String::new();
        }
        let mut out = String::new();
        while let Some(found) = EVENT_END.find(&self.buffer) {
            let (start, end) = (found.start(), found.end());
            let event = self.buffer[..start].to_owned();
            self.buffer.drain(..end);
            out += &self.on_event(&event);
        }
        out
    }

    /// The end of the answer: what was held back.
    pub fn flush(&mut self) -> String {
        let tail = self.decoder.finish();
        self.buffer.push_str(&tail);
        let rest = std::mem::take(&mut self.buffer);
        if self.stream == Some(true) {
            let event = if js::trim(&rest).is_empty() { rest } else { self.on_event(js::trim_end(&rest)) };
            return event + &self.release();
        }
        match serde_json::from_str::<Value>(&rest) {
            Ok(mut data) => {
                self.observed(Some(&data));
                self.rename_message(&mut data);
                js::stringify(&data)
            }
            Err(_) => rest,
        }
    }
}

/// A call whose arguments have begun has its whole name.
fn mark_arguments(held: &mut Pending, keys: &[String]) {
    for key in keys {
        if let Some(call) = held.calls.iter_mut().find(|call| &call.key == key) {
            call.done = true;
        }
    }
}

fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// `text.split(/\r?\n/)`.
fn split_lines(text: &str) -> Vec<&str> {
    let mut pieces: Vec<&str> = text.split('\n').collect();
    let last = pieces.len() - 1;
    for piece in &mut pieces[..last] {
        *piece = piece.strip_suffix('\r').unwrap_or(piece);
    }
    pieces
}

fn serialize(lines: &[Line], data: &Value) -> String {
    let mut out = lines
        .iter()
        .map(|line| match line {
            Line::Data => format!("data: {}", js::stringify(data)),
            Line::Text(text) => text.clone(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    out.push_str("\n\n");
    out
}
