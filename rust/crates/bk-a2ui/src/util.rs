//! Small shared pieces: the error cards fail with, JSON reads that tell "absent" from "null", and
//! JavaScript's order of an object's keys. Follows what `a2ui.mjs` does at its top.

use std::fmt;
use std::sync::LazyLock;

use bk_base::js;
use serde_json::Value;

/// A JSON object.
pub type Map = serde_json::Map<String, Value>;

/// Why a card, message or call was refused, in the words a model reads.
///
/// A check that finds several problems at once keeps each one in [`problems`](Self::problems), so the
/// model can fix them in one retry; [`message`](Self::message) numbers them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct A2uiError {
    message: String,
    problems: Option<Vec<String>>,
}

pub type Result<T, E = A2uiError> = std::result::Result<T, E>;

/// Ends the function with a refusal, as `throw new Error(...)` does.
macro_rules! bail {
    ($($words:tt)+) => {
        return ::core::result::Result::Err($crate::util::A2uiError::new(::std::format!($($words)+)))
    };
}
pub(crate) use bail;

/// Most problems a message numbers; the rest are only counted, so a broken payload can't flood a model.
const MAX_REPORTED_PROBLEMS: usize = 40;
/// Longest a numbered problem line gets.
const MAX_PROBLEM_CHARS: usize = 600;

impl A2uiError {
    /// One refusal.
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), problems: None }
    }

    /// A failed check holding every problem found. An error in the list that already holds problems
    /// gives those, one that doesn't gives its message.
    pub fn from_problems(problems: impl IntoIterator<Item = A2uiError>) -> Self {
        let list: Vec<String> = problems.into_iter().flat_map(|problem| problem.problems()).collect();
        Self { message: format_problems(&list), problems: Some(list) }
    }

    /// What the model reads.
    pub fn message(&self) -> &str {
        &self.message
    }

    /// Every problem, each as its own sentence. A plain refusal is one problem.
    pub fn problems(&self) -> Vec<String> {
        self.problems.clone().unwrap_or_else(|| vec![self.message.clone()])
    }

    /// Whether this holds a list of problems (a failed check) rather than one refusal.
    pub fn is_validation(&self) -> bool {
        self.problems.is_some()
    }
}

impl fmt::Display for A2uiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for A2uiError {}

impl From<A2uiError> for bk_base::Error {
    fn from(error: A2uiError) -> Self {
        bk_base::Error::new(error.message)
    }
}

impl From<String> for A2uiError {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

/// Numbers the problems for the model: each component's field list is said once (a later repeat
/// points back to it), each line is cut to [`MAX_PROBLEM_CHARS`], and past [`MAX_REPORTED_PROBLEMS`]
/// only the count of the rest is given.
fn format_problems(list: &[String]) -> String {
    if list.len() == 1 {
        return list[0].clone();
    }
    let mut said: Vec<String> = Vec::new();
    let lines: Vec<String> = list
        .iter()
        .take(MAX_REPORTED_PROBLEMS)
        .enumerate()
        .map(|(index, problem)| {
            let mut text = match fields_tail(problem) {
                Some((start, kind)) if said.contains(&kind) => format!("{} ({kind} fields above.)", &problem[..start]),
                Some((_, kind)) => {
                    said.push(kind);
                    problem.clone()
                }
                None => problem.clone(),
            };
            if js::len(&text) > MAX_PROBLEM_CHARS {
                text = format!("{}…", js::head(&text, MAX_PROBLEM_CHARS - 1));
            }
            format!("{}. {text}", index + 1)
        })
        .collect();
    let rest = list.len() - lines.len();
    let more = if rest > 0 { format!("\n…and {rest} more like these. Fix the ones above first.") } else { String::new() };
    format!("{} problems. Fix all of them, then send again:\n{}{more}", list.len(), lines.join("\n"))
}

/// Where ` Type fields: …` starts (the first place whose rest has no line break) and the type.
///
/// JavaScript's `/ (\w+) fields: .*$/` tries each start in turn, so a look-alike earlier in a
/// user's own text with a line break after it is skipped.
fn fields_tail(problem: &str) -> Option<(usize, String)> {
    static START: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r" ([0-9A-Za-z_]+) fields: ").expect("fixed pattern"));
    for found in START.captures_iter(problem) {
        let whole = found.get(0)?;
        let rest = &problem[whole.end()..];
        if !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return Some((whole.start(), found[1].to_owned()));
        }
    }
    None
}

/// A field of an object, or none when the object has none (JavaScript's `undefined`). `null` is a
/// value.
pub trait Prop {
    fn prop(&self, key: &str) -> Option<&Value>;
}

impl Prop for Value {
    fn prop(&self, key: &str) -> Option<&Value> {
        self.as_object().and_then(|fields| fields.get(key))
    }
}

impl Prop for Map {
    fn prop(&self, key: &str) -> Option<&Value> {
        self.get(key)
    }
}

impl<T: Prop + ?Sized> Prop for &T {
    fn prop(&self, key: &str) -> Option<&Value> {
        (**self).prop(key)
    }
}

/// The text of a value when it is text.
pub fn text(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// `Number.isFinite(value)` for `typeof value === "number"`: a JSON number is always finite.
pub fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

/// `Number.isInteger(value)`.
pub fn is_integer(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0
}

/// Whether the value is a number that is a whole number.
pub fn integer(value: Option<&Value>) -> Option<f64> {
    number(value).filter(|number| is_integer(*number))
}

/// A value as a condition reads it (`if (value)`); an absent value is false.
pub fn truthy(value: Option<&Value>) -> bool {
    value.is_some_and(bk_base::json::truthy)
}

/// `JSON.stringify(value).length` in bytes: how big a card is for the limits.
pub fn byte_size(value: &Value) -> usize {
    js::stringify(value).len()
}

/// The number of a JavaScript array index written as a key ("0", "17"), or none for any other key.
fn index_key(key: &str) -> Option<u64> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 || !bytes.iter().all(u8::is_ascii_digit) || (bytes[0] == b'0' && bytes.len() > 1) {
        return None;
    }
    key.parse::<u64>().ok().filter(|index| *index < u64::from(u32::MAX))
}

/// An object's entries in the order `Object.entries` gives them: keys that are array indexes first,
/// from the smallest, then the rest as they were added.
pub fn entries(fields: &Map) -> Vec<(&String, &Value)> {
    let mut all: Vec<(&String, &Value)> = fields.iter().collect();
    if all.iter().any(|(key, _)| index_key(key).is_some()) {
        let mut indexed: Vec<(u64, (&String, &Value))> = Vec::new();
        let mut others = Vec::new();
        for entry in all {
            match index_key(entry.0) {
                Some(at) => indexed.push((at, entry)),
                None => others.push(entry),
            }
        }
        indexed.sort_by_key(|(at, _)| *at);
        all = indexed.into_iter().map(|(_, entry)| entry).chain(others).collect();
    }
    all
}

/// `Object.keys`.
pub fn keys(fields: &Map) -> Vec<&String> {
    entries(fields).into_iter().map(|(key, _)| key).collect()
}

/// An object made of these fields the way JavaScript lays them out: a later field replaces an
/// earlier one of the same name, and keys that are array indexes come first.
pub fn object(fields: impl IntoIterator<Item = (String, Value)>) -> Value {
    let mut made = Map::new();
    for (key, value) in fields {
        made.insert(key, value);
    }
    Value::Object(reorder(made))
}

/// A value with the keys of every object in it in `Object.keys` order.
pub fn reordered(value: Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(reorder(fields).into_iter().map(|(key, field)| (key, reordered(field))).collect()),
        Value::Array(items) => Value::Array(items.into_iter().map(reordered).collect()),
        other => other,
    }
}

/// The same object with its keys in `Object.keys` order.
pub fn reorder(fields: Map) -> Map {
    if !fields.keys().any(|key| index_key(key).is_some()) {
        return fields;
    }
    let ordered: Vec<(String, Value)> = entries(&fields).into_iter().map(|(key, value)| (key.clone(), value.clone())).collect();
    ordered.into_iter().collect()
}

/// The words JavaScript prints for a value in a template (`${value}`); an absent value is "undefined".
pub fn show(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// What JavaScript's `\s` holds, as a regex class.
pub const WS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// A regex from a pattern written the JavaScript way: `\s`, `\w`, `\d` and `\b` mean what they mean
/// there (white space as `trim` sees it, ASCII words and digits). Patterns that are fixed in the
/// source, so a bad one is a bug.
pub fn js_regex(pattern: &str) -> regex::Regex {
    regex::Regex::new(&js_pattern(pattern)).expect("a fixed pattern")
}

fn js_pattern(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() * 2);
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('s') => out.push_str(WS),
            Some('w') => out.push_str("[0-9A-Za-z_]"),
            Some('d') => out.push_str("[0-9]"),
            Some('b') => out.push_str(r"(?-u:\b)"),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}
