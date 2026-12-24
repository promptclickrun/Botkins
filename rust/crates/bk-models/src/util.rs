//! Small helpers for reading JSON the way JavaScript reads it.

use std::{cmp::Ordering, sync::OnceLock};

use bk_base::{Value, js};
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};

/// `Object.entries(value)`: an object's fields, or an array's items by their index. Anything else has none.
pub(crate) fn entries(value: &Value) -> Vec<(String, &Value)> {
    match value {
        Value::Object(fields) => fields.iter().map(|(key, field)| (key.clone(), field)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item)).collect(),
        _ => Vec::new(),
    }
}

/// An object as JavaScript lists its keys: those that are array indexes first, by number, then the others as they came.
pub(crate) fn js_object(fields: impl IntoIterator<Item = (String, Value)>) -> bk_base::Map {
    let mut all: bk_base::Map = fields.into_iter().collect();
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| *number != u32::MAX && number.to_string() == key);
    if all.keys().any(|key| index(key).is_some()) {
        let mut keys: Vec<String> = all.keys().cloned().collect();
        keys.sort_by_key(|key| index(key).map_or((1, 0), |number| (0, number)));
        let mut ordered = bk_base::Map::new();
        for key in keys {
            if let Some(value) = all.shift_remove(&key) {
                ordered.insert(key, value);
            }
        }
        all = ordered;
    }
    all
}

/// `String(model ?? "").trim().toLowerCase()`.
pub(crate) fn normal(text: &str) -> String {
    js::trim(text).to_lowercase()
}

/// `String(value ?? "")` for a value that may be anything.
pub(crate) fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `Number.isFinite(value)` for a JSON value: the number, when it is one.
pub(crate) fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// `Math.round(value * 1e9) / 1e9`: money without the dust of binary fractions.
pub(crate) fn round9(value: f64) -> f64 {
    js::round(value * 1e9) / 1e9
}

/// `a.localeCompare(b)`: Node compares with the root collation of the Unicode locale data.
pub(crate) fn locale_compare(a: &str, b: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).expect("the compiled-in collation data loads"))
        .compare(a, b)
}

/// What `String(Object.prototype[name])` is, for the names an object inherits. A lookup such as
/// `WORDS["constructor"]` finds them in JavaScript, and what it finds is then written into a name.
pub(crate) fn inherited(name: &str) -> Option<String> {
    if name == "__proto__" {
        return Some("[object Object]".to_owned());
    }
    const NAMES: [&str; 11] = [
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
        "toString",
        "valueOf",
        "__defineGetter__",
        "__defineSetter__",
        "__lookupGetter__",
        "__lookupSetter__",
        "constructor",
    ];
    NAMES
        .iter()
        .find(|each| **each == name)
        .map(|each| if *each == "constructor" { "function Object() { [native code] }".to_owned() } else { format!("function {each}() {{ [native code] }}") })
}

/// `Number(value) || 0`.
pub(crate) fn count(value: &Value) -> f64 {
    let number = js::to_number(value);
    if number.is_nan() { 0.0 } else { number }
}

/// `value || 0` for a field that is a number when it is anything.
pub(crate) fn or_zero(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

/// A regular expression that JavaScript's `i` flag would read: letters match in either case, but only ASCII letters.
/// The pattern is written in lower case and the text is lower-cased the same way before it is tried (`ascii_lower`).
pub(crate) fn ascii_regex(pattern: &str) -> regex::Regex {
    regex::Regex::new(pattern).expect("a pattern written here is a good one")
}

/// The text with its ASCII capitals made small and nothing else changed, to try a lower-case pattern on.
pub(crate) fn ascii_lower(text: &str) -> String {
    text.to_ascii_lowercase()
}

/// JavaScript's `\s`, to be put in a pattern.
pub(crate) const SPACE: &str = "[\\t-\\r \\u{a0}\\u{1680}\\u{2000}-\\u{200a}\\u{2028}\\u{2029}\\u{202f}\\u{205f}\\u{3000}\\u{feff}]";
