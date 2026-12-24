//! Shared helpers for the golden tests: loading the vectors `generate.mjs` made and comparing answers.
#![allow(dead_code)]

use bk_base::js;
use serde_json::Value;

/// A golden file's cases.
pub fn golden(name: &str) -> Vec<Value> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    match serde_json::from_str(&text).unwrap_or_else(|error| panic!("{path}: {error}")) {
        Value::Array(list) => list,
        other => vec![other],
    }
}

/// Compares as JavaScript would print them, so the field order and number format count.
#[track_caller]
pub fn same(case: &Value, got: &Value, want: &Value) {
    let (got_text, want_text) = (js::stringify(got), js::stringify(want));
    assert_eq!(got_text, want_text, "case {}", js::stringify(case));
}

/// What a call answered: `{ok}` with its value, `{}` with none, or `{error}` with the words of the refusal.
pub fn answer(result: Result<Option<Value>, String>) -> Value {
    match result {
        Ok(Some(value)) => serde_json::json!({"ok": value}),
        Ok(None) => serde_json::json!({}),
        Err(message) => serde_json::json!({"error": message}),
    }
}

/// A value the generator recorded: `{"undefined": true}` stands for JavaScript's `undefined`, which is `null` here.
pub fn recorded(value: &Value) -> Value {
    match value.as_object() {
        Some(fields) if fields.len() == 1 && fields.get("undefined") == Some(&Value::Bool(true)) => Value::Null,
        _ => value.clone(),
    }
}

pub mod world;
