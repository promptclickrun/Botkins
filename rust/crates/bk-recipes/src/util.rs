//! Small pieces both halves share: JavaScript's order of an object's keys, JSON Pointers, byte
//! sizes, and regular expressions that mean what they mean in JavaScript.

use std::cmp::Ordering;

use bk_base::{Map, Value, js};
use regex::Regex;

/// What JavaScript's `\s` holds, as a regex class.
const WS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// A regex from a pattern written the JavaScript way: `\s`, `\w`, `\d` and `\b` mean what they mean
/// there, and with `ignore_case` only ASCII letters fold (JavaScript's `i` flag without `u`). The
/// patterns are fixed in the source, so a bad one is a bug.
pub(crate) fn js_regex(pattern: &str, ignore_case: bool) -> Regex {
    let mut out = String::with_capacity(pattern.len() * 3);
    let mut chars = pattern.chars();
    let mut class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some('s') => out.push_str(WS),
                Some('w') => out.push_str("[0-9A-Za-z_]"),
                Some('d') => out.push_str("[0-9]"),
                Some('b') => out.push_str(r"(?-u:\b)"),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            },
            '[' => {
                class = true;
                out.push(c);
            }
            ']' => {
                class = false;
                out.push(c);
            }
            letter if ignore_case && !class && letter.is_ascii_alphabetic() => {
                out.push('[');
                out.push(letter.to_ascii_lowercase());
                out.push(letter.to_ascii_uppercase());
                out.push(']');
            }
            other => out.push(other),
        }
    }
    Regex::new(&out).expect("a fixed pattern")
}

/// `Object.keys` order: keys that are array indexes first, from the smallest, then the rest as they
/// were added.
pub(crate) fn entries(fields: &Map) -> Vec<(&String, &Value)> {
    let index_of = |key: &str| -> Option<u64> {
        let bytes = key.as_bytes();
        if bytes.is_empty() || bytes.len() > 10 || !bytes.iter().all(u8::is_ascii_digit) || (bytes[0] == b'0' && bytes.len() > 1) {
            return None;
        }
        key.parse::<u64>().ok().filter(|index| *index < u64::from(u32::MAX))
    };
    if !fields.keys().any(|key| index_of(key).is_some()) {
        return fields.iter().collect();
    }
    let (mut indexed, others): (Vec<_>, Vec<_>) = fields.iter().partition(|(key, _)| index_of(key).is_some());
    indexed.sort_by_key(|(key, _)| index_of(key));
    indexed.into_iter().chain(others).collect()
}

/// The same value with every object's keys in `Object.keys` order, as `JSON.parse` leaves them.
pub(crate) fn ordered(value: Value) -> Value {
    match value {
        Value::Object(fields) => {
            let sorted: Vec<(String, Value)> = entries(&fields).into_iter().map(|(key, field)| (key.clone(), field.clone())).collect();
            Value::Object(sorted.into_iter().map(|(key, field)| (key, ordered(field))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(ordered).collect()),
        other => other,
    }
}

/// JavaScript's default sort of text: by UTF-16 unit.
pub(crate) fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// A JSON Pointer token: `~` and `/` escaped.
pub(crate) fn escape_pointer(token: &str) -> String {
    token.replace('~', "~0").replace('/', "~1")
}

/// `joinPointer`: a segment added to a pointer.
pub(crate) fn join(base: &str, segment: impl std::fmt::Display) -> String {
    let segment = escape_pointer(&segment.to_string());
    if base.is_empty() { format!("/{segment}") } else { format!("{base}/{segment}") }
}

/// `utf8ByteLength(JSON.stringify(value))`.
pub(crate) fn json_bytes(value: &Value) -> usize {
    js::stringify(value).len()
}

/// `Number.isFinite(value)` for a value that may be a number.
pub(crate) fn finite(value: &Value) -> bool {
    value.is_number()
}

/// A canonical copy: object keys sorted by UTF-16 unit, none of `__proto__`, `constructor` or
/// `prototype` kept.
pub(crate) fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| utf16_cmp(a, b));
            let mut out = Map::new();
            for key in keys {
                if !matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                    out.insert(key.clone(), canonical(&fields[key]));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Keys that would reach an object's prototype.
pub(crate) fn forbidden(key: &str) -> bool {
    matches!(key, "__proto__" | "constructor" | "prototype")
}

/// `JSON.parse(JSON.stringify(value))`: a copy as JavaScript would keep it (whole floats become
/// integers, keys that are indexes come first).
pub(crate) fn clone_json(value: &Value) -> Value {
    serde_json::from_str(&js::stringify(value)).map(ordered).unwrap_or(Value::Null)
}

pub(crate) use crate::jsfmt::locale_compare as locale_cmp;
