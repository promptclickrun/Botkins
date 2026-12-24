//! What is taken from the files of an export: the segments of text, and which assistant they came
//! from. Follows the extractors of `memory-import-zip-worker.mjs`.
//!
//! Only what the person wrote is kept (their side of a conversation, their saved memories, the
//! names of their projects). Every text goes through the local guard first, so a secret or an
//! identifier is gone before anything is cut, sorted or sent.

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js};
use bk_memory::guard::sanitize_outbound_import_text;
use regex::Regex;

use crate::posix;

/// A piece of text taken from an export, with where it came from.
#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub file: String,
    pub line: u64,
    pub heading: Option<String>,
    pub text: String,
}

/// A segment before the collector has judged it.
#[derive(Clone, Debug)]
pub struct Pending {
    pub file: String,
    pub line: u64,
    /// 1 for what the person saved on purpose, 2 for conversations, 3 for text from a web page.
    pub priority: u8,
    /// Newer is larger; what the person saved on purpose is always newest.
    pub sort_time: f64,
    pub heading: String,
    pub text: String,
}

/// How many of each assistant's own files were seen. The largest wins.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Signals {
    pub chatgpt: u32,
    pub claude: u32,
    pub gemini: u32,
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn rx(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

/// JavaScript's `\s`, as the class that holds it.
const WS: &str = r"[\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";

static SCRIPT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?s)<(?i-u:script)(?-u:\b)[^>]*>.*?</(?i-u:script)>"));
static STYLE: LazyLock<Regex> = LazyLock::new(|| rx(r"(?s)<(?i-u:style)(?-u:\b)[^>]*>.*?</(?i-u:style)>"));
static BREAK: LazyLock<Regex> = LazyLock::new(|| rx(r"<(?i-u:br)\s*/?>"));
static BLOCK_END: LazyLock<Regex> = LazyLock::new(|| rx(r"</(?i-u:p|div|li|tr|h[1-6]|section|article)>"));
static TAG: LazyLock<Regex> = LazyLock::new(|| rx(r"<[^>]+>"));
static ENTITIES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [("&nbsp;", " "), ("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'")]
        .iter()
        .map(|(entity, plain)| (rx(&format!("(?i-u:{})", regex::escape(entity))), *plain))
        .collect()
});
static NUMERIC_ENTITY: LazyLock<Regex> = LazyLock::new(|| rx(r"&#([0-9]+);"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| rx(r"[ \t]+"));
static BLANK_LINES: LazyLock<Regex> = LazyLock::new(|| rx(r"\n{3,}"));
static PROMPTED: LazyLock<Regex> = LazyLock::new(|| rx(&format!(r"^(?i-u:Prompted){WS}+")));
static GEMINI_HEADER: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i-u:gemini|bard)"));

/// `value ?? ""` made text.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `typeof value === "object" && value !== null`.
fn is_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// `Object.values`: the keys that are array indexes come first, in order, then the others as they were written.
pub fn object_values(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(map) => ordered(map),
        _ => Vec::new(),
    }
}

fn index_of(key: &str) -> Option<u32> {
    let number: u32 = key.parse().ok()?;
    (number != u32::MAX && number.to_string() == key).then_some(number)
}

fn ordered(map: &Map) -> Vec<&Value> {
    let mut indexed: Vec<(u32, &Value)> = map.iter().filter_map(|(key, value)| Some((index_of(key)?, value))).collect();
    indexed.sort_by_key(|(index, _)| *index);
    indexed.into_iter().map(|(_, value)| value).chain(map.iter().filter(|(key, _)| index_of(key).is_none()).map(|(_, value)| value)).collect()
}

/// `"key" in value` for what JSON can hold.
fn has_key(value: &Value, key: &str) -> bool {
    value.as_object().is_some_and(|map| map.contains_key(key))
}

/// The date of a time in milliseconds, "2026-12-21", as `toISOString().slice(0, 10)` says it. Out of range, JavaScript throws.
fn day_of(ms: f64) -> Result<String, String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err("Invalid time value".into());
    }
    let iso = bk_base::time::iso(ms.trunc() as i64);
    Ok(js::head(&iso, 10).to_owned())
}

/// `Date.parse(text)` as a number of milliseconds, or nothing when it is not a date.
fn date_parse(text: &str) -> Option<f64> {
    crate::date::parse(text)
}

/// A text of an export made safe to send, and cut to `max`.
pub fn clean_text_line(value: &Value, max: usize) -> String {
    let text = text_of(value).replace("\r\n", "\n").replace('\r', "\n");
    let clean = sanitize_outbound_import_text(&text);
    if js::len(&clean) > max { js::head(&clean, max).to_owned() } else { clean }
}

/// A web page's visible text, with its entities decoded.
pub fn strip_html_to_text(html: &str) -> String {
    let mut text = SCRIPT.replace_all(html, " ").into_owned();
    text = STYLE.replace_all(&text, " ").into_owned();
    text = BREAK.replace_all(&text, "\n").into_owned();
    text = BLOCK_END.replace_all(&text, "\n").into_owned();
    text = TAG.replace_all(&text, " ").into_owned();
    for (entity, plain) in ENTITIES.iter() {
        text = entity.replace_all(&text, *plain).into_owned();
    }
    text = NUMERIC_ENTITY
        .replace_all(&text, |found: &regex::Captures| {
            let digits = found[1].trim_start_matches('0');
            let code = if digits.len() > 8 { u64::MAX } else { digits.parse::<u64>().unwrap_or(0) };
            if (32..=0x10ffff).contains(&code) { char::from_u32(code as u32).unwrap_or('\u{fffd}').to_string() } else { " ".to_owned() }
        })
        .into_owned();
    text = SPACES.replace_all(&text, " ").into_owned();
    text = BLANK_LINES.replace_all(&text, "\n\n").into_owned();
    js::trim(&text).to_owned()
}

/// Keeps the segments of an archive, the most useful first, within a budget.
pub struct Collector {
    list: Vec<Pending>,
    max_buffered: usize,
    max_chars: usize,
}

/// The order segments are kept in: the person's own notes first, then the newest.
fn by_value(a: &Pending, b: &Pending) -> std::cmp::Ordering {
    a.priority.cmp(&b.priority).then_with(|| (b.sort_time - a.sort_time).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal))
}

impl Collector {
    pub fn new(max_buffered: usize, max_chars: usize) -> Self {
        Self { list: Vec::new(), max_buffered, max_chars }
    }

    pub fn push(&mut self, segment: Pending) {
        if segment.text.is_empty() {
            return;
        }
        self.list.push(segment);
        if self.list.len() > self.max_buffered {
            self.prune();
        }
    }

    fn prune(&mut self) {
        self.list.sort_by(by_value);
        let keep = 100.max((self.max_buffered as f64 * 0.6).floor() as usize);
        let budget = self.max_chars * 2;
        let mut kept = Vec::new();
        let mut chars = 0;
        for segment in std::mem::take(&mut self.list) {
            if kept.len() >= keep || chars >= budget {
                break;
            }
            chars += js::len(&segment.text);
            kept.push(segment);
        }
        self.list = kept;
    }

    /// What is kept, best first, within `max_chars` of text.
    pub fn finish(mut self) -> Vec<Segment> {
        self.list.sort_by(by_value);
        let mut out = Vec::new();
        let mut used = 0;
        for segment in self.list {
            let Some(room) = self.max_chars.checked_sub(used).filter(|room| *room > 0) else { break };
            let text = if js::len(&segment.text) > room { js::head(&segment.text, room).to_owned() } else { segment.text };
            used += js::len(&text);
            out.push(Segment { file: segment.file, line: segment.line, heading: (!segment.heading.is_empty()).then_some(segment.heading), text });
        }
        out
    }
}

fn heading_of(title: &str, date: &str) -> String {
    [title, date].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" | ")
}

/// A ChatGPT conversation: what the person said in it. False when the record is not one.
pub fn chatgpt_conversation(conv: &Value, file: &str, line: u64, push: &mut dyn FnMut(Pending)) -> Result<bool, String> {
    let mapping = conv.at("mapping");
    if !is_object(conv) || !json_truthy(mapping) || !is_object(mapping) {
        return Ok(false);
    }
    let title = conv.text("title").map(|title| js::trim(title).to_owned()).unwrap_or_default();
    let mut nodes: Vec<&Value> = object_values(mapping).into_iter().filter(|node| is_object(node) && json_truthy(node.at("message"))).collect();
    let when = |node: &&Value| {
        let time = js::to_number(node.at("message").at("create_time"));
        if time.is_nan() || time == 0.0 { 0.0 } else { time }
    };
    nodes.sort_by(|a, b| when(a).partial_cmp(&when(b)).unwrap_or(std::cmp::Ordering::Equal));
    let mut said = Vec::new();
    for node in nodes {
        let message = node.at("message");
        if message.at("author").at("role") != "user" {
            continue;
        }
        let text = js::trim(&message.at("content").list("parts").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n")).to_owned();
        if !text.is_empty() {
            said.push(clean_text_line(&Value::String(text), 2000));
        }
    }
    if said.is_empty() {
        return Ok(true);
    }
    let created = js::to_number(conv.at("create_time"));
    let date = if created.is_finite() && created > 0.0 { day_of(created * 1000.0)? } else { String::new() };
    let heading = heading_of(&title, &date);
    let body = said.join("\n");
    push(Pending {
        file: file.to_owned(),
        line,
        priority: 2,
        sort_time: if created.is_finite() { created * 1000.0 } else { line as f64 },
        text: if heading.is_empty() { body } else { format!("[{heading}]\n{body}") },
        heading,
    });
    Ok(true)
}

fn json_truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// A Claude conversation: what the person said in it. False when the record is not one.
pub fn claude_conversation(conv: &Value, file: &str, line: u64, push: &mut dyn FnMut(Pending)) -> Result<bool, String> {
    if !is_object(conv) || !conv.at("chat_messages").is_array() {
        return Ok(false);
    }
    let title = conv.text("name").map(|name| js::trim(name).to_owned()).unwrap_or_default();
    let mut said = Vec::new();
    for message in conv.list("chat_messages") {
        if !is_object(message) {
            continue;
        }
        let sender = if message.at("sender").is_null() { text_of(message.at("role")) } else { text_of(message.at("sender")) }.to_lowercase();
        if sender != "human" && sender != "user" {
            continue;
        }
        let mut text = message.text("text").map(|text| js::trim(text).to_owned()).unwrap_or_default();
        if text.is_empty() && message.at("content").is_array() {
            let parts: Vec<&str> = message.list("content").iter().filter(|part| is_object(part)).filter_map(|part| part.text("text")).collect();
            text = js::trim(&parts.join("\n")).to_owned();
        }
        if !text.is_empty() {
            said.push(clean_text_line(&Value::String(text), 2000));
        }
    }
    if said.is_empty() {
        return Ok(true);
    }
    let created = conv.text("created_at").and_then(date_parse);
    let date = match created {
        Some(ms) => day_of(ms)?,
        None => String::new(),
    };
    let heading = heading_of(&title, &date);
    let body = said.join("\n");
    push(Pending {
        file: file.to_owned(),
        line,
        priority: 2,
        sort_time: created.unwrap_or(line as f64),
        text: if heading.is_empty() { body } else { format!("[{heading}]\n{body}") },
        heading,
    });
    Ok(true)
}

/// A memory the assistant saved about the person.
pub fn memory_item(item: &Value, file: &str, line: u64, push: &mut dyn FnMut(Pending)) {
    let mut emit = |text: &Value| {
        let clean = clean_text_line(text, 4000);
        if clean.is_empty() {
            return;
        }
        push(Pending { file: file.to_owned(), line, priority: 1, sort_time: MAX_SAFE_INTEGER - line as f64, heading: "Saved memory".into(), text: clean });
    };
    if item.is_string() {
        emit(item);
        return;
    }
    if !is_object(item) {
        return;
    }
    if item.at("conversations_memory").is_string() {
        emit(item.at("conversations_memory"));
    }
    let projects = item.at("project_memories");
    if json_truthy(projects) && is_object(projects) {
        for value in object_values(projects) {
            if value.is_string() {
                emit(value);
            }
        }
    }
    for key in ["content", "text", "memory", "fact", "summary"] {
        if item.at(key).is_string() {
            emit(item.at(key));
        }
    }
}

fn is_claude_project(project: &Value) -> bool {
    if !is_object(project) || project.text("uuid").is_none_or(|uuid| js::trim(uuid).is_empty()) {
        return false;
    }
    ["prompt_template", "docs", "creator", "created_at"].iter().any(|key| has_key(project, key))
}

/// The projects of a Claude export. How many records were projects.
pub fn claude_projects(data: &Value, file: &str, push: &mut dyn FnMut(Pending)) -> usize {
    let Some(projects) = data.as_array() else { return 0 };
    let mut matched = 0;
    for (index, project) in projects.iter().enumerate() {
        if !is_claude_project(project) {
            continue;
        }
        matched += 1;
        let name = clean_text_line(project.at("name"), 200);
        let description = clean_text_line(project.at("description"), 1000);
        if name.is_empty() && description.is_empty() {
            continue;
        }
        let mut parts = Vec::new();
        if !name.is_empty() {
            parts.push(format!("Project: {name}"));
        }
        if !description.is_empty() {
            parts.push(format!("Description: {description}"));
        }
        push(Pending {
            file: file.to_owned(),
            line: index as u64 + 1,
            priority: 1,
            sort_time: MAX_SAFE_INTEGER - 10_000.0 - index as f64,
            heading: if name.is_empty() { "Project".into() } else { name },
            text: parts.join("\n"),
        });
    }
    matched
}

/// A record of Gemini's (or Bard's) activity: what the person asked. False when the record is not one.
pub fn gemini_item(item: &Value, file: &str, line: u64, push: &mut dyn FnMut(Pending)) -> Result<bool, String> {
    if !is_object(item) {
        return Ok(false);
    }
    let header = item.text("header").unwrap_or_default();
    let title = item.text("title").map(|title| js::trim(title).to_owned()).unwrap_or_default();
    let is_gemini = GEMINI_HEADER.is_match(header) || PROMPTED.is_match(&title);
    if !is_gemini {
        return Ok(false);
    }
    let prompt = js::trim(&PROMPTED.replace(&title, "")).to_owned();
    let mut parts = Vec::new();
    if !prompt.is_empty() {
        parts.push(clean_text_line(&Value::String(prompt), 2000));
    }
    for key in ["prompt", "text"] {
        if let Some(text) = item.text(key).filter(|text| !js::trim(text).is_empty()) {
            parts.push(clean_text_line(&Value::String(text.to_owned()), 2000));
        }
    }
    for message in item.list("messages") {
        if !is_object(message) {
            continue;
        }
        let role = if message.at("role").is_null() { text_of(message.at("author")) } else { text_of(message.at("role")) }.to_lowercase();
        if !role.is_empty() && role != "user" && role != "human" {
            continue;
        }
        if let Some(text) = message.text("text").filter(|text| !js::trim(text).is_empty()) {
            parts.push(clean_text_line(&Value::String(text.to_owned()), 2000));
        }
    }
    if parts.is_empty() {
        return Ok(true);
    }
    let when = item.text("time").and_then(date_parse);
    let date = match when {
        Some(ms) => day_of(ms)?,
        None => String::new(),
    };
    push(Pending {
        file: file.to_owned(),
        line,
        priority: 2,
        sort_time: when.unwrap_or(line as f64),
        heading: if date.is_empty() { "Gemini".into() } else { format!("Gemini | {date}") },
        text: parts.join("\n"),
    });
    Ok(true)
}

/// The prompts in a Takeout page of Gemini activity. Whether there were any.
pub fn gemini_html(html: &str, file: &str, push: &mut dyn FnMut(Pending)) -> bool {
    let text = strip_html_to_text(html);
    let mut matched = 0;
    for (index, line) in text.split('\n').map(js::trim).filter(|line| !line.is_empty()).enumerate() {
        if !PROMPTED.is_match(line) {
            continue;
        }
        let prompt = js::trim(&PROMPTED.replace(line, "")).to_owned();
        if !prompt.is_empty() {
            matched += 1;
            push(Pending {
                file: file.to_owned(),
                line: index as u64 + 1,
                priority: 2,
                sort_time: index as f64,
                heading: "Gemini".into(),
                text: clean_text_line(&Value::String(prompt), 2000),
            });
        }
    }
    matched > 0
}

/// The text of a ChatGPT `chat.html`, in pieces of about 3000 characters, for an archive that has no `conversations.json`.
pub fn chat_html_fallback(html: &str, file: &str, push: &mut dyn FnMut(Pending)) {
    let text = sanitize_outbound_import_text(&strip_html_to_text(html));
    let lines: Vec<&str> = js::head(&text, 60_000).split('\n').collect();
    let heading = posix::basename(file).to_owned();
    let mut emit = |from: usize, to: usize| {
        let joined = js::trim(&lines[from..to].join("\n")).to_owned();
        if !joined.is_empty() {
            push(Pending {
                file: file.to_owned(),
                line: from as u64 + 1,
                priority: 3,
                sort_time: -(from as f64 + 1.0),
                heading: heading.clone(),
                text: joined,
            });
        }
    };
    let (mut from, mut chars) = (0, 0);
    for (index, line) in lines.iter().enumerate() {
        chars += js::len(line) + 1;
        if chars >= 3000 {
            emit(from, index + 1);
            (from, chars) = (index + 1, 0);
        }
    }
    emit(from, lines.len());
}

/// What a whole `.json` file of an export gives.
pub fn json_file(name: &str, kind: &str, raw: &str, signals: &mut Signals, push: &mut dyn FnMut(Pending)) -> Result<(), String> {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else { return Ok(()) };
    let base = posix::basename(&name.to_lowercase()).to_owned();
    match base.as_str() {
        "memories.json" => {
            if let Some(items) = parsed.as_array() {
                if items.iter().any(|item| is_object(item) && (has_key(item, "conversations_memory") || has_key(item, "project_memories"))) {
                    signals.claude += 3;
                } else {
                    signals.chatgpt += 1;
                }
                for (index, item) in items.iter().enumerate() {
                    memory_item(item, name, index as u64 + 1, push);
                }
            } else if parsed.is_object() {
                if has_key(&parsed, "conversations_memory") || has_key(&parsed, "project_memories") {
                    signals.claude += 3;
                }
                if let Some(items) = parsed.at("memories").as_array() {
                    for (index, item) in items.iter().enumerate() {
                        memory_item(item, name, index as u64 + 1, push);
                    }
                } else {
                    memory_item(&parsed, name, 1, push);
                }
            }
            return Ok(());
        }
        "projects.json" => {
            if claude_projects(&parsed, name, push) > 0 {
                signals.claude += 2;
            }
            return Ok(());
        }
        "user.json" => {
            if parsed.is_object() && (has_key(&parsed, "chatgpt_plus_user") || has_key(&parsed, "id")) {
                signals.chatgpt += 2;
            }
            return Ok(());
        }
        "users.json" => {
            if parsed.as_array().is_some_and(|items| items.iter().any(|item| is_object(item) && has_key(item, "uuid"))) {
                signals.claude += 2;
            }
            return Ok(());
        }
        "model_comparisons.json" | "message_feedback.json" => {
            signals.chatgpt += 1;
            return Ok(());
        }
        "conversations.json" | "shared_conversations.json" => {
            let Some(items) = parsed.as_array() else { return Ok(()) };
            let sample = items.iter().find(|item| is_object(item));
            if let Some(sample) = sample.filter(|sample| has_key(sample, "mapping") && json_truthy(sample.at("mapping")) && is_object(sample.at("mapping"))) {
                let _ = sample;
                signals.chatgpt += 5;
                for (index, item) in items.iter().enumerate() {
                    chatgpt_conversation(item, name, index as u64 + 1, push)?;
                }
            } else if sample.is_some_and(|sample| sample.at("chat_messages").is_array()) {
                signals.claude += 5;
                for (index, item) in items.iter().enumerate() {
                    claude_conversation(item, name, index as u64 + 1, push)?;
                }
            }
            return Ok(());
        }
        _ => {}
    }
    if kind == "gemini-json" {
        let items = if parsed.is_array() {
            parsed.as_array()
        } else if parsed.at("items").is_array() {
            parsed.at("items").as_array()
        } else {
            parsed.at("conversations").as_array()
        };
        let mut matched = 0;
        for (index, item) in items.into_iter().flatten().enumerate() {
            if gemini_item(item, name, index as u64 + 1, push)? {
                matched += 1;
            }
        }
        if matched > 0 {
            signals.gemini += 5;
        }
    }
    Ok(())
}

/// What one line of a `.jsonl` file of an export gives.
pub fn jsonl_line(name: &str, kind: &str, base: &str, raw: &str, line_no: u64, signals: &mut Signals, push: &mut dyn FnMut(Pending)) -> Result<(), String> {
    let line = js::trim(raw);
    if line.is_empty() {
        return Ok(());
    }
    let Ok(item) = serde_json::from_str::<Value>(line) else { return Ok(()) };
    if base == "memories.jsonl" {
        if is_object(&item) && (has_key(&item, "conversations_memory") || has_key(&item, "project_memories")) {
            signals.claude += 2;
        } else {
            signals.chatgpt += 1;
        }
        memory_item(&item, name, line_no, push);
    } else if base == "conversations.jsonl" {
        if chatgpt_conversation(&item, name, line_no, push)? {
            signals.chatgpt += 2;
        } else if claude_conversation(&item, name, line_no, push)? {
            signals.claude += 2;
        }
    } else if kind == "gemini-json" && gemini_item(&item, name, line_no, push)? {
        signals.gemini += 2;
    }
    Ok(())
}

/// Which assistant the files came from: what was seen of each, and whether the answer is a guess.
#[derive(Clone, Debug, PartialEq)]
pub struct Detected {
    pub detected: &'static str,
    pub ambiguous: bool,
    pub provider: String,
}

/// The assistant whose files were seen most. A tie, or nothing seen, is ambiguous.
pub fn resolve_detected_provider(signals: &Signals, requested: &str) -> Detected {
    let mut ranked: Vec<(&'static str, u32)> =
        [("chatgpt", signals.chatgpt), ("claude", signals.claude), ("gemini", signals.gemini)].into_iter().filter(|(_, score)| *score > 0).collect();
    ranked.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    let (detected, ambiguous) = match ranked.as_slice() {
        [] => ("unknown", true),
        [first, second, ..] if first.1 == second.1 => (first.0, true),
        [first, ..] => (first.0, false),
    };
    let provider = if !requested.is_empty() && requested != "auto" {
        requested.to_owned()
    } else if detected != "unknown" {
        detected.to_owned()
    } else {
        "summary".to_owned()
    };
    Detected { detected, ambiguous, provider }
}
