//! Small helpers for records held as JSON, with the way JavaScript reads them.

use bk_base::{Json, Map, Value, js, json::truthy};

/// `String(value ?? "")`.
pub fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `String(value ?? "").replace(/\r?\n/g, " ").trim()`: a line of words.
pub fn flat_line(value: &Value) -> String {
    let text = text_of(value);
    js::trim(&text.replace("\r\n", " ").replace('\n', " ")).to_owned()
}

/// `Number.isFinite(value)`: a number that is not NaN or infinite.
pub fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite())
}

/// A field that is a finite number.
pub fn finite_at(record: &Value, key: &str) -> Option<f64> {
    record.get(key).and_then(finite)
}

/// `Number.isInteger(value)`.
pub fn is_integer(value: &Value) -> bool {
    value.as_i64().is_some() || value.as_f64().is_some_and(|n| n.is_finite() && n.fract() == 0.0)
}

/// A field that is a whole number.
pub fn integer_at(record: &Value, key: &str) -> Option<i64> {
    record.get(key).filter(|v| is_integer(v)).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|n| n as i64)))
}

/// The strings of a field that is a list, leaving out what isn't text.
pub fn strings_at(record: &Value, key: &str) -> Vec<String> {
    record.list(key).iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}

/// Whether a list field holds this text.
pub fn list_has(record: &Value, key: &str, text: &str) -> bool {
    record.list(key).iter().any(|v| v.as_str() == Some(text))
}

/// A field as text, or nothing when it isn't text.
pub fn str_at<'a>(record: &'a Value, key: &str) -> Option<&'a str> {
    record.get(key).and_then(Value::as_str)
}

/// `record.field || fallback` for text.
pub fn or_text<'a>(record: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    str_at(record, key).filter(|text| !text.is_empty()).unwrap_or(fallback)
}

/// Whether an entry is live: no tombstone, not superseded, with text.
pub fn is_live_entry(entry: &Value) -> bool {
    entry.is_object()
        && !truthy(entry.at("tombstone"))
        && !truthy(entry.at("supersededBy"))
        && str_at(entry, "text").is_some_and(|text| !js::trim(text).is_empty())
}

/// `entry.text` for a record that has one.
pub fn text_field(entry: &Value) -> &str {
    str_at(entry, "text").unwrap_or_default()
}

/// A field of a record as a map, or empty.
pub fn map_of(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

/// A copy of the record with these fields put in the way a spread and an assignment do: a field
/// that is there keeps its place, one that isn't goes last.
pub fn with_fields(record: &Value, fields: &[(&str, Value)]) -> Value {
    let mut map = map_of(record);
    for (key, value) in fields {
        map.insert((*key).to_owned(), value.clone());
    }
    Value::Object(map)
}

/// `a > b` when both are numbers, as JavaScript compares a number to a field that may be absent.
pub fn greater(a: f64, b: Option<f64>) -> bool {
    b.is_some_and(|b| a > b)
}

/// What `String(value ?? 0)` read as a number gives: a missing or null field is zero.
pub fn number_or_zero(value: &Value) -> f64 {
    js::to_number(value)
}

/// The order of `a.localeCompare(b)` for the ASCII text of slugs and ids: letters ignore case first,
/// then a lower case letter goes before a capital; `_` and `-` go before digits, digits before letters.
pub fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn rank(c: char) -> (u8, u32) {
        match c {
            '_' => (0, 0),
            '-' => (0, 1),
            c if c.is_ascii_digit() => (1, u32::from(c)),
            c => (2, c.to_lowercase().next().map_or(0, u32::from)),
        }
    }
    let primary = a.chars().map(rank).cmp(b.chars().map(rank));
    if primary.is_ne() {
        return primary;
    }
    // Same letters: the first difference in case decides, and lower case comes first.
    for (x, y) in a.chars().zip(b.chars()) {
        if x != y {
            return if x.is_lowercase() { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
    }
    std::cmp::Ordering::Equal
}
