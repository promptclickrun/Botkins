//! Small helpers that read JSON the way the JavaScript reads it.

use bk_base::{Map, Value, js};

/// `typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined`.
pub(crate) fn clean_str(value: &Value, max: usize) -> Option<String> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then(|| js::head(text, max).to_owned())
}

/// Whether the value is an object, as the JavaScript's `plain` checks.
pub(crate) fn is_plain(value: &Value) -> bool {
    value.is_object()
}

/// `value ?? other`: the other when the value is null or not there.
pub(crate) fn or<'a>(value: &'a Value, other: &'a Value) -> &'a Value {
    if value.is_null() { other } else { value }
}

/// `array.join(sep)` of values: null and absent ones are empty.
pub(crate) fn join(values: impl IntoIterator<Item = impl std::borrow::Borrow<Value>>, separator: &str) -> String {
    values.into_iter().map(|value| if value.borrow().is_null() { String::new() } else { js::string(value.borrow()) }).collect::<Vec<_>>().join(separator)
}

/// `value.split(/\r?\n/)`.
pub(crate) fn split_lines(text: &str) -> Vec<&str> {
    let mut pieces: Vec<&str> = text.split('\n').collect();
    let last = pieces.len() - 1;
    for piece in &mut pieces[..last] {
        *piece = piece.strip_suffix('\r').unwrap_or(piece);
    }
    pieces
}

/// A finite number (JSON has no other kind).
pub(crate) fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// `Number.isInteger(value)`.
pub(crate) fn integer(value: &Value) -> Option<i64> {
    bk_base::json::whole(value)
}

/// An object made field by field, in order. A field given as `None` is left out, as `undefined` is.
#[derive(Default)]
pub(crate) struct Fields(pub Map);

impl Fields {
    pub fn new() -> Self {
        Self(Map::new())
    }
    pub fn put(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.0.insert(key.to_owned(), value.into());
        self
    }
    pub fn maybe(mut self, key: &str, value: Option<impl Into<Value>>) -> Self {
        if let Some(value) = value {
            self.0.insert(key.to_owned(), value.into());
        }
        self
    }
    pub fn end(self) -> Map {
        self.0
    }
    pub fn value(self) -> Value {
        Value::Object(self.0)
    }
}

/// The items of a list field to change, when it is a list: `for (const item of object.list ?? [])`, which
/// never makes the field.
pub(crate) fn items_mut<'a>(object: &'a mut Map, key: &str) -> &'a mut [Value] {
    match object.get_mut(key) {
        Some(Value::Array(items)) => items.as_mut_slice(),
        _ => &mut [],
    }
}

/// `a < b` as JavaScript compares texts: by UTF-16 units.
pub(crate) fn compare_units(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `text[0].toUpperCase() + text.slice(1)` for a text that starts with an ASCII letter or is empty.
pub(crate) fn capitalize(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// `a === b` for two values that came from JSON: numbers compare as numbers, so 1 and 1.0 are equal.
pub(crate) fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// `array.slice(start)` for a number of any kind: where it starts in `len` messages.
pub(crate) fn slice_start(len: usize, start: f64) -> usize {
    let start = if start.is_nan() { 0.0 } else { start.trunc() };
    if start < 0.0 { (len as f64 + start).max(0.0) as usize } else { (start.min(len as f64)) as usize }
}
