//! Reading a call's arguments the way the JavaScript does.
//!
//! An argument that was left out is `undefined` there and `None` here; `null` is `Some(Value::Null)`.
//! A property of something that is not an object reads as `undefined`, as `value?.name` does.

use bk_base::{Error, Map, Value, js, json::truthy};

/// A value that may be `undefined`.
pub type A<'a> = Option<&'a Value>;

/// The most a number may be and still be written without loss: `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// A refusal in plain words, the kind a call to `refuse(...)` or `throw new Error(...)` is.
pub fn refusal(sentence: &str) -> Error {
    Error::new(sentence)
}

/// A refusal the JavaScript throws as `Failure`: a sentence that is safe to show a person.
pub fn failure(sentence: &str) -> Error {
    Error::coded(FAILURE, sentence)
}

/// The code of a refusal that was a `Failure` in the JavaScript.
pub const FAILURE: &str = "failure";

/// Whether the JavaScript threw this refusal as a `Failure` (the sentence is for the person) rather than a plain `Error`.
pub fn is_failure(error: &Error) -> bool {
    error.code() == Some(FAILURE)
}

/// `value?.key`.
pub fn g<'a>(value: A<'a>, key: &str) -> A<'a> {
    value.and_then(|value| value.as_object()).and_then(|map| map.get(key))
}

/// `value?.[index]` of an array.
pub fn at<'a>(value: A<'a>, index: usize) -> A<'a> {
    value.and_then(|value| value.as_array()).and_then(|items| items.get(index))
}

/// `Object.hasOwn(value, key)`.
pub fn has(value: A, key: &str) -> bool {
    value.and_then(|value| value.as_object()).is_some_and(|map| map.contains_key(key))
}

/// `typeof value === "string"`.
pub fn text<'a>(value: A<'a>) -> Option<&'a str> {
    value.and_then(Value::as_str)
}

/// `typeof value === "number"`.
pub fn number(value: A) -> Option<f64> {
    value.and_then(|value| if value.is_number() { value.as_f64() } else { None })
}

/// `typeof value === "boolean"`.
pub fn boolean(value: A) -> Option<bool> {
    value.and_then(Value::as_bool)
}

/// An array.
pub fn list<'a>(value: A<'a>) -> Option<&'a Vec<Value>> {
    value.and_then(Value::as_array)
}

/// A value that is an object and not an array or null.
pub fn plain(value: A) -> bool {
    value.is_some_and(Value::is_object)
}

/// The fields of a plain object.
pub fn object<'a>(value: A<'a>) -> Option<&'a Map> {
    value.and_then(Value::as_object)
}

/// `value === undefined || value === null`.
pub fn nullish(value: A) -> bool {
    value.is_none_or(Value::is_null)
}

/// `Boolean(value)`.
pub fn is_true(value: A) -> bool {
    value.is_some_and(truthy)
}

/// `value === true`.
pub fn yes(value: A) -> bool {
    value == Some(&Value::Bool(true))
}

/// `Number.isInteger(value)`.
pub fn is_integer(value: A) -> bool {
    number(value).is_some_and(|number| number.is_finite() && number.fract() == 0.0)
}

/// `Number.isSafeInteger(value)`.
pub fn is_safe_integer(value: A) -> bool {
    number(value).is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE)
}

/// `Number.isInteger(value) && value >= low && value <= high`.
pub fn whole(value: A, low: f64, high: f64) -> bool {
    number(value).is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number >= low && number <= high)
}

/// `typeof value === "number" && Number.isFinite(value)`: every JSON number is finite.
pub fn finite(value: A) -> Option<f64> {
    number(value).filter(|number| number.is_finite())
}

/// The value as a JSON number the way the app writes one: whole numbers have no fraction.
pub fn num(value: f64) -> Value {
    bk_base::json::number(value)
}

/// `value.length` of a text, in UTF-16 units.
pub fn len(value: &str) -> usize {
    js::len(value)
}

/// A reading of a value as an array of its own, for `args[i]`-style access with `undefined` past the end.
pub fn arg(args: &[Value], index: usize) -> A<'_> {
    args.get(index)
}

/// What `{ ...value }` and `{ a, ...rest } = value` see of a value that `typeof` calls "object": an array's items by position.
pub fn own_fields(value: &Value) -> Map {
    match value {
        Value::Object(map) => map.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect(),
        _ => Map::new(),
    }
}

/// A new object from `(key, value)` pairs.
pub fn obj<const N: usize>(pairs: [(&str, Value); N]) -> Value {
    Value::Object(pairs.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

/// Text of the stringified value, as `JSON.stringify(value).length` counts it.
pub fn json_len(value: &Value) -> usize {
    js::len(&js::stringify(value))
}

/// An object's keys, in the order JavaScript lists them.
pub fn keys(value: &Value) -> Vec<&String> {
    value.as_object().map(|map| map.keys().collect()).unwrap_or_default()
}

/// A text as an owned value.
pub fn s(value: &str) -> Value {
    Value::String(value.to_owned())
}

/// Puts a field after the others, `{ ...a, key: value }` (an existing key keeps its place).
pub fn put(map: &mut Map, key: &str, value: Value) {
    map.insert(key.to_owned(), value);
}

/// Reorders the keys of every object as `JSON.parse` leaves them: whole-number keys first, ascending.
pub fn parsed_order(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(parsed_order),
        Value::Object(map) => {
            map.values_mut().for_each(parsed_order);
            if map.keys().any(|key| array_index(key).is_some()) {
                let mut entries: Vec<(String, Value)> = std::mem::take(map).into_iter().collect();
                entries.sort_by_key(|(key, _)| array_index(key).map_or((1, 0), |index| (0, index)));
                *map = entries.into_iter().collect();
            }
        }
        _ => {}
    }
}

/// The position a key names when it is a canonical array index ("0", "17", not "01" or "-1").
fn array_index(key: &str) -> Option<u64> {
    let canonical = key == "0" || (!key.starts_with('0') && !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_digit()));
    if !canonical {
        return None;
    }
    key.parse::<u64>().ok().filter(|index| *index < u64::from(u32::MAX))
}

/// `Number(value)`: a missing value is not a number.
pub fn coerced(value: A) -> f64 {
    value.map_or(f64::NAN, js::to_number)
}
