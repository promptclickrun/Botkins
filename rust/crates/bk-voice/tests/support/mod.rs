//! What the tests of this crate share: the golden files and the long texts they stand for.

#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::{Json, Value};

/// A golden file, by name.
pub fn load(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// The cases of a group.
pub fn cases<'a>(golden: &'a Value, group: &str) -> &'a Vec<Value> {
    golden.at(group).as_array().unwrap_or_else(|| panic!("no group {group}"))
}

/// A long text written as `{ repeat: [text, count] }` in a golden file, made whole (anywhere in a value).
pub fn expand(value: &Value) -> Value {
    match value {
        Value::Object(map) if map.len() == 1 && map.contains_key("repeat") => {
            let parts = map["repeat"].as_array().expect("a repeat of a text and a count");
            Value::String(parts[0].as_str().unwrap_or("").repeat(parts[1].as_u64().unwrap_or(0) as usize))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect()),
        Value::Array(list) => Value::Array(list.iter().map(expand).collect()),
        other => other.clone(),
    }
}
