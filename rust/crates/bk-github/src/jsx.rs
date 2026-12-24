//! Small JavaScript behaviours the GitHub modules lean on: `String(x || "")`, `a ?? b`, Date.parse.

use bk_base::{Json, Map, Value, js, json::truthy};

/// `String(value || "")`.
pub fn or_empty(value: &Value) -> String {
    if truthy(value) { js::string(value) } else { String::new() }
}

/// `String(value ?? "")`.
pub fn nullish_empty(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `a ?? b ?? ...`: the first value that is not null. An absent field reads as null.
pub fn first<'a>(candidates: &[&'a Value]) -> &'a Value {
    static NULL: Value = Value::Null;
    candidates.iter().copied().find(|value| !value.is_null()).unwrap_or(&NULL)
}

/// `a || b || ...`: the first value that counts as true, else the last.
pub fn first_truthy<'a>(candidates: &[&'a Value]) -> &'a Value {
    static NULL: Value = Value::Null;
    candidates.iter().copied().find(|value| truthy(value)).or_else(|| candidates.last().copied()).unwrap_or(&NULL)
}

/// `` `${value}` `` of a field that may be absent: "undefined" when it is.
pub fn template(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// `Date.parse(value || "")` for what the ledger keeps: 0 when it is no date.
pub fn date(value: &Value) -> i64 {
    value.as_str().and_then(bk_base::time::parse).unwrap_or(0)
}

/// `Number(value) || 0`, whole when it is whole.
pub fn number_or_zero(value: &Value) -> f64 {
    let number = js::to_number(value);
    if number.is_nan() { 0.0 } else { number }
}

/// An object's field the way `obj?.field` reads it, for a value that may be anything.
pub fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.at(key)
}

/// A JSON number as the app writes it.
pub fn num(value: f64) -> Value {
    bk_base::json::number(value)
}

/// A map from key and value pairs, in that order.
pub fn object<const N: usize>(pairs: [(&str, Value); N]) -> Map {
    let mut map = Map::new();
    for (key, value) in pairs {
        map.insert(key.to_owned(), value);
    }
    map
}

/// `Boolean(value)`.
pub fn yes(value: &Value) -> bool {
    truthy(value)
}

/// Whether a value is an object that `typeof` calls "object" and `Array.isArray` does not.
pub fn is_plain(value: &Value) -> bool {
    value.is_object()
}

/// JavaScript's order of an object's keys: whole-number keys first, ascending, then the rest as they came.
pub fn in_object_order(pairs: Vec<(String, Value)>) -> Map {
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| *number != u32::MAX && number.to_string() == key);
    let (mut numeric, rest): (Vec<_>, Vec<_>) = pairs.into_iter().partition(|(key, _)| index(key).is_some());
    numeric.sort_by_key(|(key, _)| index(key));
    numeric.into_iter().chain(rest).collect()
}
