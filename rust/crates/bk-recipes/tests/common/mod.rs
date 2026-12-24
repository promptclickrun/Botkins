#![allow(dead_code)]
//! Shared by the golden tests: reading vectors, recipes and the changes the generator applies.

use bk_base::{Json, Value};
use sha2::{Digest, Sha256};

/// A vector file the JavaScript generator wrote.
pub fn golden(name: &str) -> Vec<Value> {
    use std::io::Read as _;
    let path = format!("{}/tests/golden/{name}.json.gz", env!("CARGO_MANIFEST_DIR"));
    let packed = std::fs::read(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let mut text = String::new();
    flate2::read::GzDecoder::new(packed.as_slice()).read_to_string(&mut text).unwrap_or_else(|error| panic!("{path}: {error}"));
    match serde_json::from_str(&text).unwrap_or_else(|error| panic!("{path}: {error}")) {
        Value::Array(list) => list,
        other => panic!("{path}: expected a list, got {other}"),
    }
}

/// The first twelve hex digits of the SHA-256 of a text (what the generator's `hash` gives).
pub fn hash(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..12].to_owned()
}

/// A recipe the generator starts from: the studio draft, or a built-in.
pub fn base(name: &str) -> Value {
    if name == "draft" {
        return draft();
    }
    let path = format!("{}/data/a2ui-recipes/{name}.recipe.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).expect("a built-in recipe")).expect("a built-in recipe is JSON")
}

pub fn draft() -> Value {
    serde_json::json!({
        "format": "botkins.a2ui-recipe", "schemaVersion": 1, "protocolVersion": "1.0",
        "version": "1.0.0", "id": "local/parcel", "minCatalogVersion": 3, "author": { "id": "local", "name": "You" },
        "title": "Parcel", "description": "Parcel delivery", "tags": [],
        "dataSchema": { "type": "object", "properties": { "show": { "type": "boolean" } }, "required": ["show"] },
        "sampleData": { "show": false },
        "components": [
            { "id": "root", "component": "Column", "children": ["status", "submit", "details"] },
            { "id": "status", "component": "Text", "text": "Waiting" },
            { "id": "submit", "component": "Button", "labelTemplate": "Receive", "action": { "event": { "name": "receive", "context": { "shown": { "@path": "/show" } } } } },
            { "id": "details", "component": "Card", "child": "info" },
            { "id": "info", "component": "Text", "text": "Arriving Friday" }
        ],
        "studio": {
            "states": [{ "id": "done", "label": "Received", "patch": { "status": { "text": "Delivered", "variant": "h3" } } }],
            "transitions": [{ "source": "submit", "event": "receive", "to": "done" }],
            "conditions": [{ "component": "info", "path": "/show", "op": "truthy" }]
        }
    })
}

/// The generator's `apply`: `["set", pointer, value]`, `["del", pointer]`, `["push", pointer, value]`.
pub fn apply(mut recipe: Value, ops: &[Value]) -> Value {
    for op in ops {
        let kind = op[0].as_str().unwrap();
        let pointer = op[1].as_str().unwrap();
        let mut tokens: Vec<&str> = pointer.split('/').filter(|t| !t.is_empty()).collect();
        let last = tokens.pop().unwrap_or("");
        let mut at = Some(&mut recipe);
        for token in tokens {
            at = at.and_then(|v| match v {
                Value::Array(list) => token.parse::<usize>().ok().and_then(|i| list.get_mut(i)),
                Value::Object(fields) => fields.get_mut(token),
                _ => None,
            });
        }
        let Some(at) = at else { continue };
        if at.is_null() {
            continue;
        }
        match kind {
            "set" => match at {
                Value::Array(list) => {
                    if let Ok(i) = last.parse::<usize>() {
                        while list.len() <= i {
                            list.push(Value::Null);
                        }
                        list[i] = op[2].clone();
                    }
                }
                Value::Object(fields) => {
                    fields.insert(last.to_owned(), op[2].clone());
                }
                _ => {}
            },
            "del" => match at {
                Value::Array(list) => {
                    if let Some(i) = last.parse::<usize>().ok().filter(|i| *i < list.len()) {
                        list.remove(i);
                    }
                }
                Value::Object(fields) => {
                    fields.shift_remove(last);
                }
                _ => {}
            },
            "push" => {
                let target = if last.is_empty() { Some(at) } else { at.get_mut(last) };
                if let Some(Value::Array(list)) = target {
                    list.push(op[2].clone());
                }
            }
            _ => {}
        }
    }
    recipe
}

/// A list of JSON text fields, for a message.
pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or_default()
}

/// A value the generator only describes (`{ "__rep": [text, count, list] }`) made whole again.
pub fn expand(value: &Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.iter().map(expand).collect()),
        Value::Object(fields) => match fields.get("__rep").and_then(Value::as_array) {
            Some(rep) => {
                let (text, count, list) = (rep[0].as_str().unwrap(), rep[1].as_u64().unwrap() as usize, rep[2] == true);
                if list { Value::Array(vec![Value::String(text.to_owned()); count]) } else { Value::String(text.repeat(count)) }
            }
            None => Value::Object(fields.iter().map(|(key, value)| (key.clone(), expand(value))).collect()),
        },
        other => other.clone(),
    }
}

/// A list of the vectors of one `kind` in a file.
pub fn kind(vectors: &[Value], name: &str) -> Value {
    vectors.iter().find(|vector| vector.get("kind").and_then(Value::as_str) == Some(name)).unwrap_or_else(|| panic!("no vectors of kind {name}")).clone()
}
