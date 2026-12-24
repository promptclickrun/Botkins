//! Small helpers every part of the crate uses: JavaScript's reading of values, and its text order.

use std::cmp::Ordering;

use bk_base::{Value, js};

/// `typeof v === "string" ? v.trim().slice(0, max) : ""`.
pub fn clamp_str(value: &Value, max: usize) -> String {
    value.as_str().map_or_else(String::new, |text| js::head(js::trim(text), max).to_owned())
}

/// `Object.prototype.hasOwnProperty.call(obj, key)` for a value that may be no object.
pub fn has_own(value: &Value, key: &str) -> bool {
    match value {
        Value::Object(map) => map.contains_key(key),
        Value::Array(items) => key == "length" || key.parse::<usize>().is_ok_and(|index| index.to_string() == key && index < items.len()),
        _ => false,
    }
}

/// `String(value)` for a value that may be absent.
pub fn string_of(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".into(), js::string)
}

/// `a.localeCompare(b)` for names made of letters, digits and `_ . -`: letters without regard to case first, a
/// lowercase letter before the capital, punctuation before digits before letters.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    fn rank(c: char) -> (u8, u32) {
        match c {
            '_' => (0, 0),
            '-' => (0, 1),
            '.' => (0, 2),
            '0'..='9' => (1, c as u32),
            _ if c.is_alphabetic() => (2, c.to_lowercase().next().map_or(c as u32, |lower| lower as u32)),
            _ => (0, 10 + c as u32),
        }
    }
    let primary = a.chars().map(rank).cmp(b.chars().map(rank));
    if primary != Ordering::Equal {
        return primary;
    }
    for (x, y) in a.chars().zip(b.chars()) {
        if x != y {
            return if x.is_lowercase() { Ordering::Less } else { Ordering::Greater };
        }
    }
    Ordering::Equal
}
