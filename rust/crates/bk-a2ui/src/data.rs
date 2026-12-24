//! A card's data: cleaning a JSON value that came from outside, and reading and writing it by JSON
//! Pointer (RFC 6901). Follows `a2ui.mjs` from `sanitizeJsonValue` to `setDataAtPointer`.

use bk_base::js;
use serde_json::Value;

use crate::util::Map;

use crate::consts::{A2UI_LIMITS, FORBIDDEN_KEYS};
use crate::util::{Result, bail, byte_size, entries, is_integer, reordered};

/// A copy of a JSON value that is safe to keep: no key that could change a prototype, no depth,
/// length or size past the limits, and keys in the order JavaScript would give them.
pub fn sanitize_json_value(value: &Value) -> Result<Value> {
    sanitize(value, 0)
}

fn sanitize(value: &Value, depth: usize) -> Result<Value> {
    if depth > A2UI_LIMITS.max_data_model_depth {
        bail!("A2UI data exceeds maximum nesting depth.");
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(value.clone()),
        Value::String(text) => {
            if js::len(text) > A2UI_LIMITS.max_string_length {
                bail!("A2UI string exceeds maximum length.");
            }
            Ok(value.clone())
        }
        Value::Array(items) => {
            if items.len() > A2UI_LIMITS.max_array_length {
                bail!("A2UI array exceeds maximum length.");
            }
            items.iter().map(|item| sanitize(item, depth + 1)).collect::<Result<Vec<_>>>().map(Value::Array)
        }
        Value::Object(fields) => {
            let all = entries(fields);
            if all.len() > A2UI_LIMITS.max_array_length {
                bail!("A2UI object exceeds maximum property count.");
            }
            let mut out = Map::new();
            for (key, field) in all {
                if FORBIDDEN_KEYS.contains(&key.as_str()) {
                    bail!("Forbidden property name \"{key}\".");
                }
                if js::len(key) > 128 {
                    bail!("Property name too long.");
                }
                out.insert(key.clone(), sanitize(field, depth + 1)?);
            }
            Ok(Value::Object(out))
        }
    }
}

/// `decodeURIComponent`-free decoding of one pointer token: "~1" is "/", "~0" is "~".
pub fn decode_pointer_token(token: &str) -> String {
    token.replace("~1", "/").replace("~0", "~")
}

/// The tokens of a JSON Pointer; the root ("", "/" or nothing) has none.
pub fn split_pointer(path: &str) -> Vec<String> {
    if path.is_empty() || path == "/" {
        return Vec::new();
    }
    let trimmed = path.strip_prefix('/').unwrap_or(path);
    if trimmed.is_empty() {
        return Vec::new();
    }
    trimmed.split('/').map(decode_pointer_token).collect()
}

/// `Number(token)` as an index into a list, when the token is a whole number from 0 up.
pub(crate) fn index_of(token: &str, last: Option<usize>) -> Option<usize> {
    let number = js::parse_number(token);
    if !is_integer(number) || number < 0.0 {
        return None;
    }
    match last {
        Some(last) if number >= last as f64 => None,
        _ => Some(number as usize),
    }
}

/// The value a JSON Pointer names, absolute (`/a/b`) or relative to `scope_path`; none when nothing is there.
pub fn get_data_at_pointer<'a>(model: &'a Value, pointer: &Value, scope_path: &str) -> Option<&'a Value> {
    get_at(model, pointer.as_str()?, scope_path)
}

/// [`get_data_at_pointer`] for a pointer that is text.
pub fn get_at<'a>(model: &'a Value, pointer: &str, scope_path: &str) -> Option<&'a Value> {
    let full = if pointer.starts_with('/') {
        pointer.to_owned()
    } else if !scope_path.is_empty() {
        format!("{}/{pointer}", scope_path.strip_suffix('/').unwrap_or(scope_path))
    } else {
        format!("/{pointer}")
    };
    let mut current = model;
    for token in split_pointer(&full) {
        match current {
            Value::Array(items) => {
                if FORBIDDEN_KEYS.contains(&token.as_str()) {
                    return None;
                }
                current = items.get(index_of(&token, Some(items.len()))?)?;
            }
            Value::Object(fields) => {
                if FORBIDDEN_KEYS.contains(&token.as_str()) {
                    return None;
                }
                current = fields.get(&token)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

/// A new data model with `value` set at the JSON Pointer `path`; `null` deletes what is there.
/// The model is not changed.
pub fn set_data_at_pointer(model: &Value, path: &str, value: &Value) -> Result<Value> {
    let path = if path.is_empty() { "/" } else { path };
    let tokens = split_pointer(path);
    let Some((leaf, parents)) = tokens.split_last() else {
        if value.is_null() {
            return Ok(Value::Object(Map::new()));
        }
        if !value.is_object() {
            bail!("Root data model must be a JSON object.");
        }
        return Ok(value.clone());
    };
    let mut root = if model.is_object() { model.clone() } else { Value::Object(Map::new()) };
    let mut current = &mut root;
    for (at, key) in parents.iter().enumerate() {
        if FORBIDDEN_KEYS.contains(&key.as_str()) {
            bail!("Forbidden path segment \"{key}\".");
        }
        current = match current {
            Value::Array(items) => {
                let index = array_index(key)?;
                fill_to(items, index);
                if !is_container(&items[index]) {
                    items[index] = Value::Object(Map::new());
                }
                &mut items[index]
            }
            Value::Object(fields) => {
                let next = parents.get(at + 1).unwrap_or(leaf);
                let entry = fields.entry(key.clone()).or_insert(Value::Null);
                if !is_container(entry) {
                    *entry = if !next.is_empty() && next.bytes().all(|b| b.is_ascii_digit()) { Value::Array(Vec::new()) } else { Value::Object(Map::new()) };
                }
                entry
            }
            _ => unreachable!("only containers are walked into"),
        };
    }
    if FORBIDDEN_KEYS.contains(&leaf.as_str()) {
        bail!("Forbidden path segment \"{leaf}\".");
    }
    match current {
        Value::Array(items) => {
            let index = array_index(leaf)?;
            if value.is_null() {
                if index < items.len() {
                    items.remove(index);
                }
            } else {
                fill_to(items, index);
                items[index] = value.clone();
            }
        }
        Value::Object(fields) => {
            if value.is_null() {
                fields.shift_remove(leaf);
            } else {
                fields.insert(leaf.clone(), value.clone());
            }
        }
        _ => unreachable!("only containers are walked into"),
    }
    let root = reordered(root);
    if byte_size(&root) > A2UI_LIMITS.max_data_model_bytes {
        bail!("Surface dataModel exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
    }
    Ok(root)
}

fn is_container(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// The index a path token names in a list, when it is one a card may use.
fn array_index(token: &str) -> Result<usize> {
    let number = js::parse_number(token);
    if !is_integer(number) || number < 0.0 || number > A2UI_LIMITS.max_array_length as f64 {
        bail!("Invalid array index \"{token}\" in data model path.");
    }
    Ok(number as usize)
}

/// Makes the list long enough to hold `index`. What JavaScript leaves as a hole is null once it is
/// written as JSON.
fn fill_to(items: &mut Vec<Value>, index: usize) {
    while items.len() <= index {
        items.push(Value::Null);
    }
}
