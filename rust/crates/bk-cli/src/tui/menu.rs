//! The commands screen of the dashboard: what it reads from the command tree, and how a line of words becomes a
//! command (`cli/tui/menu.mjs`). Nothing here draws (`view`) or reads a key (`app`).
//!
//! The dashboard is a way in to the named commands, not a second copy of them. So the areas, their commands, the usage
//! and the options all come from the tree: a command that is added there shows here with no change in this file.

use std::sync::OnceLock;

use bk_base::{Value, js};
use regex::Regex;

use crate::{
    jsv::{get, yes},
    output::ago,
    text::{has_unshown, shown_text},
    tree::{Node, arguments_of},
};

/// Words that the screen leaves out. `tui` is this screen. `serve` runs the service in the foreground and ends the whole
/// process when it stops, so it is not something to open from here. A person can still type either in the command line.
const LEFT_OUT: [&str; 2] = ["tui", "serve"];

/// One area of the command line: a word of the tree.
#[derive(Clone)]
pub struct Area {
    pub word: String,
    pub summary: String,
    pub node: Node,
}

/// One command of an area, groups opened.
#[derive(Clone)]
pub struct Leaf {
    pub path: Vec<String>,
    /// The path without the area's word.
    pub name: String,
    pub summary: String,
    pub node: Node,
}

/// The areas of the command line, in the order of the tree.
pub fn areas_of(tree: &[(&'static str, Node)]) -> Vec<Area> {
    tree.iter()
        .filter(|(word, node)| !node.hidden && !LEFT_OUT.contains(word))
        .map(|(word, node)| Area { word: (*word).to_owned(), summary: node.summary.to_owned(), node: node.clone() })
        .collect()
}

/// The commands of an area, groups opened.
pub fn leaves_of(area: &Area) -> Vec<Leaf> {
    fn walk(node: &Node, path: &[String], out: &mut Vec<Leaf>) {
        if node.commands.is_empty() {
            let name = if path.len() > 1 { path[1..].join(" ") } else { path[0].clone() };
            out.push(Leaf { path: path.to_vec(), name, summary: node.summary.to_owned(), node: node.clone() });
            return;
        }
        for (name, sub) in node.commands.iter().filter(|(_, sub)| !sub.hidden) {
            let mut inner = path.to_vec();
            inner.push((*name).to_owned());
            walk(sub, &inner, out);
        }
    }
    let mut out = Vec::new();
    walk(&area.node, std::slice::from_ref(&area.word), &mut out);
    out
}

/// The words a command takes, as `help --json` says them.
pub fn args_of(leaf: &Leaf) -> Vec<Value> {
    match &leaf.node.arguments {
        Some(Value::Array(list)) => list.clone(),
        _ => arguments_of(leaf.node.usage, &leaf.path),
    }
}

/// The command that lists the area's state: `list` or `tree`, as long as it needs no word. Its place among the leaves.
pub fn list_of(leaves: &[Leaf]) -> Option<usize> {
    for name in ["list", "tree"] {
        if let Some(at) = leaves.iter().position(|leaf| leaf.path.len() == 2 && leaf.path[1] == name)
            && !args_of(&leaves[at]).iter().any(|arg| yes(get(arg, "required")))
        {
            return Some(at);
        }
    }
    None
}

/// What a row is called to a command: its name, else its path, its title, its id. None when that text has a character that is
/// not shown as it is.
pub fn name_of(row: &Value) -> Option<String> {
    let value = ["name", "path", "title", "id"].iter().filter_map(|key| get(row, key)).filter_map(Value::as_str).find(|text| !js::trim(text).is_empty())?;
    (!has_unshown(value)).then(|| value.to_owned())
}

/// A word as it is typed in the line: as it is, or in double quotes.
pub fn quote(word: &str) -> String {
    if !word.is_empty() && word.chars().all(is_plain) {
        return word.to_owned();
    }
    let mut out = String::from("\"");
    for c in word.chars() {
        if c == '\\' || c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// A character that needs no quote in a line (`[A-Za-z0-9_@%+=:,./-]`).
pub fn is_plain(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c)
}

/// The line that a command starts with: its words, and the picked row's name when the command's first word is a thing of
/// the area (`<bot>`), not a new name. Options are never in it: a flag, `--yes` too, is the person's to type.
pub fn start_line(leaf: &Leaf, row: Option<&Value>) -> String {
    let args = args_of(leaf);
    let first = args.first();
    let name = row.filter(|_| first.is_some_and(|first| yes(get(first, "required")) && get(first, "name") != Some(&Value::from("name")))).and_then(name_of);
    let mut line = leaf.path.join(" ") + " ";
    if let Some(name) = name {
        line.push_str(&quote(&name));
        line.push(' ');
    }
    line
}

/// The words of a line, as a shell splits them but with nothing expanded: spaces separate, single quotes keep everything,
/// double quotes keep everything but `\\` and `\"`, a backslash makes the next character plain. A leading `botkins` is
/// dropped.
pub fn split_line(text: &str) -> Result<Vec<String>, &'static str> {
    let chars: Vec<char> = text.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut word: Option<String> = None;
    let mut mode = ' ';
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if mode == '\'' {
            if c == '\'' {
                mode = ' ';
            } else if let Some(word) = word.as_mut() {
                word.push(c);
            }
        } else if mode == '"' {
            if c == '"' {
                mode = ' ';
            } else if c == '\\' && matches!(chars.get(index + 1), Some('"' | '\\')) {
                index += 1;
                if let Some(word) = word.as_mut() {
                    word.push(chars[index]);
                }
            } else if let Some(word) = word.as_mut() {
                word.push(c);
            }
        } else if c == '\'' || c == '"' {
            mode = c;
            word.get_or_insert_with(String::new);
        } else if c == '\\' && index + 1 < chars.len() {
            index += 1;
            word.get_or_insert_with(String::new).push(chars[index]);
        } else if js::is_space(c) {
            if let Some(done) = word.take() {
                words.push(done);
            }
        } else {
            word.get_or_insert_with(String::new).push(c);
        }
        index += 1;
    }
    if mode != ' ' {
        return Err("A quote in the line is not closed.");
    }
    if let Some(done) = word {
        words.push(done);
    }
    if words.first().is_some_and(|first| first == "botkins") {
        words.remove(0);
    }
    if words.is_empty() { Err("The line is empty.") } else { Ok(words) }
}

fn time_key(key: &str) -> bool {
    ["At", "Time", "Run", "Seen"].iter().any(|suffix| key.ends_with(suffix))
}

fn iso_start(text: &str) -> bool {
    static START: OnceLock<Regex> = OnceLock::new();
    START.get_or_init(|| Regex::new(r"^\d{4}-\d\d-\d\dT").expect("a fixed pattern")).is_match(text)
}

/// `text.replace(/\s+/g, " ")`.
fn one_space(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut inside = false;
    for c in text.chars() {
        if js::is_space(c) {
            if !inside {
                out.push(' ');
            }
            inside = true;
        } else {
            out.push(c);
            inside = false;
        }
    }
    out
}

/// One cell of a row, as text made safe.
pub fn cell_of(key: &str, value: Option<&Value>, now: i64) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::Bool(on)) => (if *on { "yes" } else { "no" }).to_owned(),
        Some(Value::Array(list)) => list.len().to_string(),
        Some(Value::Object(_)) => String::new(),
        Some(value) => {
            let timed = match value {
                Value::Number(number) => number.as_f64().is_some_and(|n| n > 1e11),
                Value::String(text) => iso_start(text),
                _ => false,
            };
            if time_key(key) && timed { ago(value, now) } else { shown_text(&one_space(&js::string(value))) }
        }
    }
}

/// What a list command said, as something to draw.
pub struct Rows {
    pub rows: Vec<Value>,
    pub keys: Vec<String>,
    pub extras: Vec<(String, String)>,
}

/// What a list command said (its --json document), as something to draw: the rows (the longest list of objects in the
/// document), the keys that have a column, and the other values as lines of text. Every text is made safe. A column that holds
/// only objects is left out; a list counts as its length.
pub fn rows_of(value: &Value, now: i64) -> Rows {
    let mut extras: Vec<(String, String)> = Vec::new();
    let list: Vec<Value> = match value {
        Value::Array(list) => list.clone(),
        Value::Object(map) => {
            let mut best: Option<&str> = None;
            for (key, entry) in map {
                if let Value::Array(items) = entry {
                    let longer = best.is_none_or(|held| map.get(held).and_then(Value::as_array).is_some_and(|held| items.len() > held.len()));
                    if !items.is_empty() && items.iter().all(Value::is_object) && longer {
                        best = Some(key);
                    }
                }
            }
            for (key, entry) in map {
                if Some(key.as_str()) == best {
                    continue;
                }
                let text = match entry {
                    Value::Array(items) => format!("{} {}", items.len(), if items.len() == 1 { "item" } else { "items" }),
                    Value::Object(_) => shown_text(&js::stringify(entry)),
                    other => cell_of(key, Some(other), now),
                };
                extras.push((shown_text(key), text));
            }
            best.and_then(|key| map.get(key)).and_then(Value::as_array).cloned().unwrap_or_default()
        }
        other => {
            extras.push((String::new(), cell_of("", Some(other), now)));
            Vec::new()
        }
    };
    let rows: Vec<Value> = list.into_iter().map(|row| if row.is_object() { row } else { bk_base::json!({ "value": row }) }).collect();
    let mut keys: Vec<String> = Vec::new();
    for row in rows.iter().take(50) {
        if let Some(map) = row.as_object() {
            for (key, entry) in map {
                if !keys.contains(key) && !entry.is_object() {
                    keys.push(key.clone());
                }
            }
        }
    }
    // A random id is no help beside a name.
    let named = keys.iter().any(|key| ["name", "title", "path"].contains(&key.as_str()));
    keys.retain(|key| !(named && key == "id"));
    Rows { rows, keys, extras }
}

/// A line being edited: its text, and where the cursor is (in characters).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    pub text: String,
    pub cursor: usize,
}

/// A key, as Node's key events give it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Key {
    pub name: Option<String>,
    pub ch: Option<char>,
    pub ctrl: bool,
}

impl Key {
    /// A key with a name and no character.
    pub fn named(name: &str) -> Self {
        Self { name: Some(name.to_owned()), ch: None, ctrl: false }
    }

    /// A typed character.
    pub fn typed(ch: char) -> Self {
        let name = if ch == ' ' {
            Some("space".to_owned())
        } else if ch.is_ascii_alphanumeric() {
            Some(ch.to_ascii_lowercase().to_string())
        } else {
            None
        };
        Self { name, ch: Some(ch), ctrl: false }
    }

    /// Control and a letter.
    pub fn control(letter: char) -> Self {
        Self { name: Some(letter.to_string()), ch: char::from_u32(u32::from(letter) - u32::from('a') + 1), ctrl: true }
    }

    pub fn is(&self, name: &str) -> bool {
        self.name.as_deref() == Some(name)
    }

    /// Return or enter.
    pub fn is_enter(&self) -> bool {
        self.is("return") || self.is("enter")
    }
}

/// Edits a line with a key. True when the key changed it.
pub fn edit_line(line: &mut Line, key: &Key) -> bool {
    let chars: Vec<char> = line.text.chars().collect();
    let cursor = line.cursor.min(chars.len());
    let set = |next: String, at: i64, line: &mut Line| {
        let length = next.chars().count() as i64;
        line.text = next;
        line.cursor = at.clamp(0, length) as usize;
        true
    };
    let (before, after): (String, String) = (chars[..cursor].iter().collect(), chars[cursor..].iter().collect());
    let name = key.name.as_deref();
    if key.ctrl {
        return match name {
            Some("a") => set(line.text.clone(), 0, line),
            Some("e") => set(line.text.clone(), chars.len() as i64, line),
            Some("u") => set(after, 0, line),
            Some("k") => set(before, cursor as i64, line),
            Some("w") => {
                static WORD: OnceLock<Regex> = OnceLock::new();
                let kept = WORD.get_or_init(|| Regex::new(r"\s*\S*$").expect("a fixed pattern")).replace(&before, "").into_owned();
                let at = kept.chars().count() as i64;
                set(kept + &after, at, line)
            }
            _ => false,
        };
    }
    match name {
        Some("left") => return set(line.text.clone(), cursor as i64 - 1, line),
        Some("right") => return set(line.text.clone(), cursor as i64 + 1, line),
        Some("home") => return set(line.text.clone(), 0, line),
        Some("end") => return set(line.text.clone(), chars.len() as i64, line),
        Some("backspace") => {
            if cursor == 0 {
                return true;
            }
            let kept: String = chars[..cursor - 1].iter().collect();
            return set(kept + &after, cursor as i64 - 1, line);
        }
        Some("delete") => {
            let rest: String = chars.get(cursor + 1..).map(|rest| rest.iter().collect()).unwrap_or_default();
            return set(before + &rest, cursor as i64, line);
        }
        _ => {}
    }
    match key.ch {
        Some(ch) if ch >= ' ' && ch != '\u{7f}' => set(format!("{before}{ch}{after}"), cursor as i64 + 1, line),
        _ => false,
    }
}
