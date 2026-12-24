//! What every golden test shares: reading a golden file, and comparing what Rust answers with what the JavaScript did.

// Each test file uses its own part of this.
#![allow(dead_code)]

use std::{fs, path::PathBuf};

use bk_base::{Error, Value, js};
use bk_methods::access::is_failure;

/// A golden file as JSON, with the long runs it writes short put back.
pub fn read(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    let text = fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    unfold(&serde_json::from_str(&text).unwrap_or_else(|error| panic!("{name}: {error}")))
}

fn unfold(value: &Value) -> Value {
    match value {
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$list") => {
            let parts = fields["$list"].as_array().expect("a list");
            Value::Array(vec![unfold(&parts[0]); parts[1].as_u64().expect("a count") as usize])
        }
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$rep") => {
            let parts = fields["$rep"].as_array().expect("a list");
            let count = parts[2].as_u64().expect("a count") as usize;
            let text = |at: usize| parts.get(at).and_then(Value::as_str).unwrap_or_default();
            Value::String(format!("{}{}{}", text(0), text(1).repeat(count), text(3)))
        }
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, inner)| (key.clone(), unfold(inner))).collect()),
        Value::Array(items) => Value::Array(items.iter().map(unfold).collect()),
        other => other.clone(),
    }
}

/// Says how what the call returned differs from what the JavaScript answered (`{ r }`, `{ e, f? }` or `{ s }`), or nothing if they are the same.
pub fn differs(args: &[Value], expected: &Value, got: &Result<Value, Error>) -> Option<String> {
    // `{ s }` is a short way to write "the answer is the arguments, as they came".
    let same = Value::Array(args.to_vec());
    let expected = if expected.get("s").is_some() { &serde_json::json!({ "r": same }) } else { expected };
    match (expected.get("e"), got) {
        (Some(message), Err(error)) => {
            let wanted_failure = expected.get("f").is_some();
            if message.as_str() != Some(error.message()) || wanted_failure != is_failure(error) {
                return Some(format!("refused with {:?} (failure: {}), wanted {message} (failure: {wanted_failure})", error.message(), is_failure(error)));
            }
            None
        }
        (Some(message), Ok(value)) => Some(format!("gave {}, wanted a refusal: {message}", js::stringify(value))),
        (None, Err(error)) => Some(format!("refused with {:?}, wanted an answer", error.message())),
        (None, Ok(value)) => {
            let wanted = if expected.get("u").is_some() { String::new() } else { js::stringify(&expected["r"]) };
            let actual = js::stringify(value);
            (wanted != actual && expected.get("u").is_none()).then(|| format!("gave {actual}, wanted {wanted}"))
        }
    }
}
