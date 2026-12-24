//! Small helpers for reading app JSON the way the JavaScript checks do.

use bk_base::{Json, Map, Value};

/// An object that is no array: JavaScript's `value && typeof value === "object" && !Array.isArray(value)`.
pub fn plain(value: &Value) -> bool {
    value.is_object()
}

/// The own entries of a value as `Object.entries` lists them. An object has its fields, an array
/// its indexes and a text its characters; anything else has none.
pub fn entries(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(map) => map.iter().map(|(key, held)| (key.clone(), held.clone())).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(at, held)| (at.to_string(), held.clone())).collect(),
        Value::String(text) => text.chars().enumerate().map(|(at, c)| (at.to_string(), Value::String(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}

/// A whole number the way `Number.isInteger` sees one.
pub fn integer(value: &Value) -> Option<i64> {
    bk_base::json::whole(value)
}

/// Whether the value is a whole number from `min` to `max`.
pub fn in_range(value: &Value, min: i64, max: i64) -> bool {
    integer(value).is_some_and(|number| (min..=max).contains(&number))
}

/// Whether `text` looks like `#rrggbb`.
pub fn is_hex_color(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Whether the value is `#rrggbb` text.
pub fn hex_color(value: &Value) -> bool {
    value.as_str().is_some_and(is_hex_color)
}

/// A copy of the object with these fields taken away.
pub fn without(map: &Map, keys: &[&str]) -> Map {
    map.iter().filter(|(key, _)| !keys.contains(&key.as_str())).map(|(key, held)| (key.clone(), held.clone())).collect()
}

/// `{ ...a, ...b }` for two values that are objects (others spread nothing).
pub fn spread(base: &Value, over: &Value) -> Map {
    let mut out = Map::new();
    for source in [base, over] {
        if let Value::Object(map) = source {
            for (key, held) in map {
                out.insert(key.clone(), held.clone());
            }
        }
    }
    out
}

/// A field that is `undefined` in JavaScript: not there. JSON null is a value.
pub fn given<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|map| map.get(key))
}

/// `String(value)` for what a check coerces to text.
pub fn coerced(value: &Value) -> String {
    bk_base::js::string(value)
}

/// Whether the field exists and is not null (`value.key != null`).
pub fn has_value(value: &Value, key: &str) -> bool {
    !value.at(key).is_null()
}

/// Changes a bot as a whole JSON object, so a field the bot types itself and one it keeps as extra
/// are set the same way.
pub fn edit_bot(bot: &mut bk_state::Bot, change: impl FnOnce(&mut Map)) {
    use bk_state::Doc;
    let mut map = bot.to_map();
    change(&mut map);
    *bot = bk_state::Bot::from_map(map);
}
