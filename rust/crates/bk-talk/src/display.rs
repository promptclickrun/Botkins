//! Text previews of tool input and output. Follows desktop/display.mjs. Values under keys that
//! usually hold secrets are redacted.

use bk_base::{Value, js};

use crate::rx::pattern;

pattern!(SENSITIVE, i, r"^(authorization|proxy-authorization|cookie|set-cookie|password|secret|access[_-]?token|api[_-]?key|env|environment|headers)$");

/// How long a preview may be unless the caller says otherwise.
pub const PREVIEW_MAX: usize = 16000;

fn redacted(value: &Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields.iter().map(|(key, item)| (key.clone(), if SENSITIVE.is_match(key) { Value::from("[redacted]") } else { redacted(item) })).collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redacted).collect()),
        other => other.clone(),
    }
}

/// A value as text for a preview: text as it is, anything else as indented JSON with secrets
/// redacted. Nothing (`undefined`) is an empty preview. A text longer than `max` is cut.
pub fn display_value(value: Option<&Value>, max: usize) -> String {
    let text = match value {
        None => return String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => js::stringify_indented(&redacted(other), 2),
    };
    if text.is_empty() {
        return String::new();
    }
    if js::len(&text) > max { format!("{}\n… (preview truncated)", js::head(&text, max)) } else { text }
}
