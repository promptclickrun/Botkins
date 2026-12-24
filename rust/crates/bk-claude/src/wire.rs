//! JSON as JavaScript writes and compares it.
//!
//! Prompt caching depends on a request being the same to the byte from one turn to the next, so a
//! body that is rewritten is written the way `JSON.stringify` writes it: numbers as JavaScript
//! prints them, and the keys that are array indexes first, in order, before the others.

use std::{collections::HashSet, fmt::Write as _};

use bk_base::{Map, Value, js};
use sha2::{Digest, Sha256};

/// What JavaScript's `\s` holds, as a regex class.
pub const WS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

/// `JSON.stringify(value).length`: UTF-16 units.
pub fn stringified_len(value: &Value) -> usize {
    js::len(&stringify(value))
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(yes) => out.push_str(if *yes { "true" } else { "false" }),
        Value::Number(plain) => match plain.as_i64() {
            Some(whole) if whole.unsigned_abs() <= 1 << 53 => {
                let _ = write!(out, "{whole}");
            }
            _ => out.push_str(&js::number(plain.as_f64().unwrap_or(0.0))),
        },
        Value::String(text) => out.push_str(&js::quoted(text)),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            out.push('{');
            let mut first = true;
            for (key, field) in ordered(fields) {
                if !first {
                    out.push(',');
                }
                first = false;
                out.push_str(&js::quoted(key));
                out.push(':');
                write(field, out);
            }
            out.push('}');
        }
    }
}

/// The index of a key JavaScript keeps as an array index ("0", "17", not "01" or "-1").
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// An object's fields in the order JavaScript lists them.
pub fn ordered(fields: &Map) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
    let mut rest = Vec::with_capacity(fields.len());
    for (key, field) in fields {
        match array_index(key) {
            Some(index) => indexed.push((index, key, field)),
            None => rest.push((key, field)),
        }
    }
    if indexed.is_empty() {
        return rest;
    }
    indexed.sort_by_key(|(index, ..)| *index);
    indexed.into_iter().map(|(_, key, field)| (key, field)).chain(rest).collect()
}

/// `crypto.createHash("sha256").update(text).digest("hex")`.
pub fn sha256_hex(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    let mut out = String::with_capacity(64);
    for byte in hash.finalize() {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `util.isDeepStrictEqual` for JSON: key order doesn't count, numbers are the numbers JavaScript
/// reads, and 0 is not -0.
pub fn deep_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => {
            let (a, b) = (a.as_f64().unwrap_or(f64::NAN), b.as_f64().unwrap_or(f64::NAN));
            a == b && (a != 0.0 || a.is_sign_negative() == b.is_sign_negative())
        }
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| deep_equal(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(key, value)| b.get(key).is_some_and(|other| deep_equal(value, other))),
        _ => left == right,
    }
}

/// `{ ...value }`: the own fields JavaScript copies. An array's items and a string's characters
/// are fields too, named by their index.
pub fn spread(value: &Value) -> Map {
    match value {
        Value::Object(fields) => fields.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect(),
        Value::String(text) => text.chars().enumerate().map(|(index, c)| (index.to_string(), Value::String(c.to_string()))).collect(),
        _ => Map::new(),
    }
}

/// Whether `typeof value === "object"` and the value isn't null: an object or an array.
pub fn is_object_like(value: &Value) -> bool {
    matches!(value, Value::Object(_) | Value::Array(_))
}

/// What `String(value)` gives for a field that may be missing: "undefined".
pub fn show(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// A set of names, as `new Set(list)`.
pub type Names = HashSet<String>;
