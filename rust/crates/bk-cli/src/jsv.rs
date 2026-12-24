//! JSON from the service, read as the JavaScript command line reads it: a field that isn't there is `undefined`
//! (`None`), which `String()` writes as "undefined", and a table shows as "-".

use bk_base::{Value, js, json::truthy, time};

use crate::{output::CliError, text};

/// `value?.a?.b`: `None` when a step is missing or not an object. A `null` at the end stays `Some(Null)`.
pub fn at<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut here = value;
    for step in path {
        here = here.as_object()?.get(*step)?;
    }
    Some(here)
}

/// `value?.key`.
pub fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object()?.get(key)
}

/// `value?.key` for an optional value.
pub fn field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|value| get(value, key))
}

/// `String(value)`.
pub fn show(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// `String(value ?? fallback)`.
pub fn show_or(value: Option<&Value>, fallback: &str) -> String {
    match value {
        None | Some(Value::Null) => fallback.to_owned(),
        Some(value) => js::string(value),
    }
}

/// A cell of a table, as it was given: nothing for `undefined` and `null`.
pub fn cell(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::string(value),
    }
}

/// Whether the value counts as true in a condition.
pub fn yes(value: Option<&Value>) -> bool {
    value.is_some_and(truthy)
}

/// `value ?? fallback` as a value.
pub fn or<'a>(value: Option<&'a Value>, fallback: &'a Value) -> &'a Value {
    match value {
        None | Some(Value::Null) => fallback,
        Some(value) => value,
    }
}

/// `shownText(String(value))`: text for a decision, every character that is not shown as it is written as its number.
pub fn safe(value: Option<&Value>) -> String {
    text::shown_text(&show(value))
}

/// `String(value ?? "")` with its control characters taken out, 240 units at most.
pub fn plain(value: Option<&Value>) -> String {
    let text: String = show_or(value, "").chars().filter(|c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}')).collect();
    js::head(&text, 240).to_owned()
}

/// The items of a list, none when it is not one (`value ?? []`).
pub fn items(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `value.length` for a list or text.
pub fn length(value: Option<&Value>) -> usize {
    match value {
        Some(Value::Array(list)) => list.len(),
        Some(Value::String(text)) => js::len(text),
        _ => 0,
    }
}

/// The text of a value that is text.
pub fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// `new Date(value).toISOString()`; a date that is not one throws as JavaScript does.
pub fn iso(value: Option<&Value>) -> Result<String, CliError> {
    crate::datefmt::millis(value).map(time::iso).ok_or_else(|| CliError::new("Invalid time value"))
}

/// `Number(value)`.
pub fn number(value: Option<&Value>) -> f64 {
    value.map_or(f64::NAN, js::to_number)
}

/// `list.join(separator)`: an item that is `null` is written as nothing.
pub fn join(list: &[Value], separator: &str) -> String {
    list.iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect::<Vec<_>>().join(separator)
}

/// `value.length` of a list or text as a condition: a list or text with something in it.
pub fn filled(value: Option<&Value>) -> bool {
    length(value) > 0
}
