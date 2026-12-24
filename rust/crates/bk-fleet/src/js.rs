//! The small JavaScript habits the fleet code leans on: what counts as text, how a spread keeps
//! the order of keys, how `sort` compares. It follows nothing in the app by itself; the
//! JS files it serves are `unified-hosts.mjs` and its neighbours in `desktop/desktop/`.

use std::cmp::Ordering;

use bk_base::json::{Json, Map, Value};

/// A scoping function: `s(id)` of the host being read.
pub(crate) type Scope<'a> = &'a dyn Fn(&str) -> String;

/// `hasText`: a string with something in it.
pub(crate) fn has_text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty())
}

/// `s(value)`: text is scoped, anything else is left alone.
pub(crate) fn scoped(value: &Value, s: Scope) -> Value {
    match value.as_str() {
        Some(text) if !text.is_empty() => Value::String(s(text)),
        _ => value.clone(),
    }
}

/// Scopes the named fields that are there, in place. A key that is absent stays absent, which is what
/// `id: s(undefined)` leaves in the JSON the JS writes.
pub(crate) fn scope_fields(object: &mut Map, keys: &[&str], s: Scope) {
    for key in keys {
        if let Some(held) = object.get_mut(*key) {
            *held = scoped(held, s);
        }
    }
}

/// `list.map(s)` for a field that is a list; other values stay.
pub(crate) fn scope_list(object: &mut Map, key: &str, s: Scope) {
    if let Some(Value::Array(items)) = object.get_mut(key) {
        for item in items {
            *item = scoped(item, s);
        }
    }
}

/// Runs `change` on each item of a list field that is a list of objects.
pub(crate) fn each_object(object: &mut Map, key: &str, mut change: impl FnMut(&mut Map)) {
    if let Some(Value::Array(items)) = object.get_mut(key) {
        for item in items {
            if let Value::Object(item) = item {
                change(item);
            }
        }
    }
}

/// `{...a, ...b}`: the keys of `b` laid over `a`; a key that was there keeps its place.
pub(crate) fn spread(onto: &mut Map, from: &Map) {
    for (key, value) in from {
        onto.insert(key.clone(), value.clone());
    }
}

/// `Object.fromEntries`-like re-keying: `mapKey` and `mapValue` over an object (anything else is empty).
pub(crate) fn map_keys(record: &Value, map_key: impl Fn(&str) -> String, map_value: impl Fn(&Value) -> Value) -> Value {
    let mut out = Map::new();
    match record {
        Value::Object(record) => {
            for (key, value) in record {
                out.insert(map_key(key), map_value(value));
            }
        }
        // `Object.entries` of a list gives its places as keys.
        Value::Array(items) => {
            for (index, value) in items.iter().enumerate() {
                out.insert(map_key(&index.to_string()), map_value(value));
            }
        }
        _ => {}
    }
    Value::Object(out)
}

/// A list as owned items; anything else is empty (`x ?? []`).
pub(crate) fn items(object: &Map, key: &str) -> Vec<Value> {
    match object.get(key) {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    }
}

/// `Array.isArray(object[key])`.
pub(crate) fn is_list(object: &Map, key: &str) -> bool {
    matches!(object.get(key), Some(Value::Array(_)))
}

/// A comparator result from a difference, as `Array.prototype.sort` reads it: not a number is equal.
pub(crate) fn by_difference(difference: f64) -> Ordering {
    if difference.is_nan() { Ordering::Equal } else { difference.partial_cmp(&0.0).unwrap_or(Ordering::Equal) }
}

/// `Number(a ?? b ?? 0)`, with the first that is not null.
pub(crate) fn number_of(item: &Value, keys: &[&str]) -> f64 {
    for key in keys {
        let held = item.at(key);
        if !held.is_null() {
            return bk_base::js::to_number(held);
        }
    }
    0.0
}

/// A stable merge sort. Unlike the standard sort it never objects to a comparator that is not
/// a total order, which is what a JavaScript comparator over `Number(...)` can be.
pub(crate) fn sort_by_js<T: Clone>(items: &mut Vec<T>, mut compare: impl FnMut(&T, &T) -> Ordering) {
    if items.len() < 2 {
        return;
    }
    let mut source = std::mem::take(items);
    let mut width = 1;
    let length = source.len();
    let mut buffer: Vec<T> = Vec::with_capacity(length);
    while width < length {
        buffer.clear();
        let mut start = 0;
        while start < length {
            let middle = (start + width).min(length);
            let end = (start + 2 * width).min(length);
            let (mut left, mut right) = (start, middle);
            while left < middle && right < end {
                // `a > b` moves `b` first; equal keeps `a` (stable).
                if compare(&source[left], &source[right]) == Ordering::Greater {
                    buffer.push(source[right].clone());
                    right += 1;
                } else {
                    buffer.push(source[left].clone());
                    left += 1;
                }
            }
            buffer.extend_from_slice(&source[left..middle]);
            buffer.extend_from_slice(&source[right..end]);
            start = end;
        }
        std::mem::swap(&mut source, &mut buffer);
        width *= 2;
    }
    *items = source;
}
