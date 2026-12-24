//! A skill's subcommands for the "/" menu (`options` of its header). It follows `link/skill-format.mjs`: the
//! same reading as the plugin host's, kept here so the harness does not depend on it.
//!
//! `argument-hint` is Claude Code's key; `options` is a list of `{ name, description, hint, options }`
//! that nests up to [`OPTION_DEPTH`] levels. The menu shows them while a person types; what is sent is
//! still the typed text. Every string is cut and cleaned here, so a skill from anywhere can't put a
//! control character or a wall of text in the menu.

use std::collections::HashSet;
use std::sync::LazyLock;

use bk_base::json::Json;
use bk_base::{Map, Value, js, json};
use regex::Regex;

/// How many levels of subcommands there are.
pub const OPTION_DEPTH: usize = 3;
/// How many subcommands a level holds.
pub const OPTION_LIMIT: usize = 30;
const HINT_LENGTH: usize = 120;
const OPTION_DESCRIPTION: usize = 200;

/// JavaScript's `\s`, for a character class.
pub const WS: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
/// What JavaScript's `.` does not match.
pub const NOT_DOT: &str = r"\n\r\x{2028}\x{2029}";

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static OPTION_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][0-9A-Za-z_.:@+-]{0,39}$"));
// Control characters and the marks that turn text around.
static UNSAFE: LazyLock<Regex> = LazyLock::new(|| re(r"[\x{0}-\x{1f}\x{7f}-\x{9f}\x{61c}\x{200b}-\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}\x{feff}]"));
static MAP_FIELD: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^([A-Za-z][0-9A-Za-z_-]*):(?:[{WS}]+([^{NOT_DOT}]*))?$")));
static KEY_ONLY: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^[A-Za-z][0-9A-Za-z_-]*:(?:[{WS}]|$)")));
static TRAILING_COMMENT: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"[ \t]+#[^{NOT_DOT}]*$")));
static BLOCK_MARK: LazyLock<Regex> = LazyLock::new(|| re(r"^[>|][+-]?$"));

fn clean_text(value: &Value, length: usize) -> String {
    match value.as_str() {
        Some(text) => js::head(&js::one_line(&UNSAFE.replace_all(text, " ")), length).to_owned(),
        None => String::new(),
    }
}

/// A hint as the menu shows it (such as `<now|at|in> [message]`), or an empty text when there is none.
pub fn clean_hint(value: &Value) -> String {
    clean_text(value, HINT_LENGTH)
}

/// Subcommands as the menu takes them: at most [`OPTION_LIMIT`] on each level, [`OPTION_DEPTH`] levels,
/// each name once. A name with a space or a mark the menu can't type is dropped with what is under it.
/// A plain string is an option with only a name.
pub fn clean_command_options(list: &Value, depth: usize) -> Vec<Value> {
    let Some(items) = list.as_array().filter(|_| depth <= OPTION_DEPTH) else { return Vec::new() };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        if out.len() >= OPTION_LIMIT {
            break;
        }
        let raw: Option<Map> = match item {
            Value::String(name) => Some(Map::from_iter([("name".to_owned(), Value::from(name.as_str()))])),
            Value::Object(map) => Some(map.clone()),
            _ => None,
        };
        let Some(raw) = raw else { continue };
        let name = clean_text(raw.at("name"), 40);
        if !OPTION_NAME.is_match(&name) || !seen.insert(name.to_lowercase()) {
            continue;
        }
        let hint = clean_hint(if raw.at("hint").is_null() { raw.at("argument-hint") } else { raw.at("hint") });
        let options = clean_command_options(raw.at("options"), depth + 1);
        let mut entry = json!({ "name": name, "description": clean_text(raw.at("description"), OPTION_DESCRIPTION) });
        if !hint.is_empty() {
            entry["hint"] = Value::from(hint);
        }
        if !options.is_empty() {
            entry["options"] = Value::Array(options);
        }
        out.push(entry);
    }
    out
}

/// A value of a header's line as plain text: quotes taken off, a trailing comment cut.
pub fn scalar(value: &str) -> String {
    let word = js::trim(value);
    if word.len() >= 2 && word.starts_with('"') && word.ends_with('"') {
        return serde_json::from_str::<String>(word).unwrap_or_else(|_| js::slice(word, 1, js::len(word) - 1).to_owned());
    }
    if word.len() >= 2 && word.starts_with('\'') && word.ends_with('\'') {
        return js::slice(word, 1, js::len(word) - 1).replace("''", "'");
    }
    TRAILING_COMMENT.replace(word, "").into_owned()
}

/// A flow list on one line: JSON (as Botkins writes it), or `[now, at, in]`.
fn flow_list(value: &str) -> Value {
    if let Ok(parsed) = serde_json::from_str::<Value>(value) {
        return parsed;
    }
    let trimmed = js::trim(value);
    match trimmed.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        Some(inner) => Value::Array(inner.split(',').map(scalar).filter(|item| !item.is_empty()).map(Value::from).collect()),
        None => json!([]),
    }
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| *c == ' ' || *c == '\t').count()
}

#[derive(Clone, Debug)]
struct Entry {
    indent: usize,
    text: String,
}

/// A block list of the header (the lines under `options:`), as plain values. Only what the menu reads.
fn block_list(entries: &[Entry], depth: usize) -> Value {
    let items: Vec<&Entry> = entries.iter().filter(|entry| entry.text.starts_with('-')).collect();
    if items.is_empty() || depth > OPTION_DEPTH {
        return json!([]);
    }
    let at = items.iter().map(|entry| entry.indent).min().unwrap_or(0);
    let mut out: Vec<Vec<Entry>> = Vec::new();
    let mut current: Option<usize> = None;
    for entry in entries {
        if entry.indent == at && entry.text.starts_with('-') {
            let first = js::trim_start(&entry.text[1..]);
            let item = if first.is_empty() { Vec::new() } else { vec![Entry { indent: at + js::len(&entry.text) - js::len(first), text: first.to_owned() }] };
            out.push(item);
            current = Some(out.len() - 1);
        } else if let (Some(at_index), true) = (current, entry.indent > at) {
            out[at_index].push(entry.clone());
        }
    }
    Value::Array(
        out.into_iter()
            .take(OPTION_LIMIT * 2)
            .map(|item| if item.len() == 1 && !KEY_ONLY.is_match(&item[0].text) { Value::from(scalar(&item[0].text)) } else { block_map(&item, depth) })
            .collect(),
    )
}

fn block_map(entries: &[Entry], depth: usize) -> Value {
    let mut out = Map::new();
    let Some(first) = entries.first() else { return Value::Object(out) };
    let at = first.indent;
    let mut index = 0;
    while index < entries.len() {
        let field = if entries[index].indent == at { MAP_FIELD.captures(&entries[index].text) } else { None };
        let Some(field) = field.filter(|field| !out.contains_key(&field[1])) else {
            index += 1;
            continue;
        };
        let mut below = Vec::new();
        while index + 1 < entries.len() && (entries[index + 1].indent > at || (entries[index + 1].indent == at && entries[index + 1].text.starts_with('-'))) {
            index += 1;
            below.push(entries[index].clone());
        }
        let value = js::trim(field.get(2).map_or("", |found| found.as_str()));
        let key = field[1].to_owned();
        if key == "options" {
            out.insert(key, if value.is_empty() { block_list(&below, depth + 1) } else { flow_list(value) });
        } else if BLOCK_MARK.is_match(value) {
            out.insert(key, Value::from(below.iter().map(|entry| entry.text.as_str()).collect::<Vec<_>>().join(" ")));
        } else {
            out.insert(key, Value::from(scalar(value)));
        }
        index += 1;
    }
    Value::Object(out)
}

/// The cleaned `options` of a header's lines (the text between the `---` lines, split in lines).
pub fn header_command_options(lines: &[String]) -> Vec<Value> {
    clean_command_options(&header_options(lines), 1)
}

/// The `options` of a header's lines: a block list under the key, or a flow list on its line.
fn header_options(lines: &[String]) -> Value {
    static OPTIONS_LINE: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^options:[{WS}]*([^{NOT_DOT}]*)$")));
    static CONTINUES: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:[ \t]|-|[ \t]*$)"));
    let mut index = 0;
    while index < lines.len() {
        let Some(field) = OPTIONS_LINE.captures(&lines[index]) else {
            index += 1;
            continue;
        };
        let rest = js::trim(&field[1]);
        if !rest.is_empty() {
            return flow_list(rest);
        }
        let mut below = Vec::new();
        while index + 1 < lines.len() && CONTINUES.is_match(&lines[index + 1]) {
            index += 1;
            let line = &lines[index];
            if !js::trim(line).is_empty() {
                below.push(Entry { indent: indent_of(line), text: js::trim(line).to_owned() });
            }
        }
        return block_list(&below, 1);
    }
    json!([])
}
