//! Small helpers for reading what a password manager's tool printed, as the JavaScript drivers do.

use bk_base::{Json, Map, Value, js};

/// `text(value, limit)`: the value when it is a string, cut to `limit` units.
pub(crate) fn text(value: &Value, limit: usize) -> Option<String> {
    value.as_str().map(|text| js::head(text, limit).to_owned())
}

/// `text(value)` where only a text with something in it counts.
pub(crate) fn filled(value: &Value, limit: usize) -> Option<String> {
    text(value, limit).filter(|text| !text.is_empty())
}

/// `list(value)`: the items of an array, else none.
pub(crate) fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `a ?? b ?? …`: the first that is not null.
pub(crate) fn first<'a>(values: impl IntoIterator<Item = &'a Value>) -> &'a Value {
    static NULL: Value = Value::Null;
    values.into_iter().find(|value| !value.is_null()).unwrap_or(&NULL)
}

/// `pick(object, ...keys)`: the first of the fields that is not null.
pub(crate) fn pick<'a>(object: &'a Value, keys: &[&str]) -> &'a Value {
    first(keys.iter().map(|key| object.at(key)))
}

/// Whether the value is the number `n` (`value === n`).
pub(crate) fn is_number(value: &Value, n: f64) -> bool {
    value.as_f64() == Some(n)
}

/// Makes `object[key] = value`, keeping the place of a key that was there.
pub(crate) fn put(object: &mut bk_base::Map, key: &str, value: impl Into<Value>) {
    object.insert(key.to_owned(), value.into());
}

/// Sets a field when there is a value (an `undefined` is absent).
pub(crate) fn put_some(object: &mut bk_base::Map, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        put(object, key, value);
    }
}

/// The guard of a mutex, also after another thread panicked while it held it.
pub(crate) fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The number an object key stands for when it is an array index.
fn index_of(key: &str) -> Option<u64> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|number| *number < u64::from(u32::MAX))
}

/// An object's own keys in the order JavaScript lists them: array indexes first, in number order.
pub(crate) fn js_keys(map: &Map) -> Vec<&String> {
    let mut numbered: Vec<(u64, &String)> = map.keys().filter_map(|key| index_of(key).map(|number| (number, key))).collect();
    numbered.sort_by_key(|(number, _)| *number);
    numbered.into_iter().map(|(_, key)| key).chain(map.keys().filter(|key| index_of(key).is_none())).collect()
}

/// The class of characters JavaScript's `\s` stands for, to write inside a regular expression.
pub(crate) const JS_SPACE: &str = r"\t\n\x0B\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/// Whether the value is a text with something in it (`typeof value === "string" && value`).
pub(crate) fn filled_text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty())
}
