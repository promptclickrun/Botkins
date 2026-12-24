//! Reading one object out of a model's reply.
//!
//! Follows `model-json.mjs`. Fences and commentary can surround the object. A nested object is never salvaged
//! from a cut-off batch.

use bk_base::Value;

/// Stop reasons that say the reply is not whole.
const INCOMPLETE: [&str; 11] = [
    "length",
    "max_tokens",
    "max_output_tokens",
    "model_context_window_exceeded",
    "incomplete",
    "content_filter",
    "refusal",
    "error",
    "aborted",
    "cancelled",
    "interrupted",
];
const REASONS: [&str; 5] = ["stop", "end_turn", "stop_sequence", "tool_calls", "tool_use"];

/// The object a model wrote in `text`, or nothing when there is none that is whole.
pub fn parse_model_json(text: &str, stop_reason: Option<&str>) -> Option<Value> {
    if INCOMPLETE.contains(&safe_stop_reason(stop_reason)) {
        return None;
    }
    let start = text.find('{')?;
    // A closed label such as [1] can precede the answer. An array is never unwrapped, even if an earlier element
    // contains a quoted closing bracket.
    let (mut brackets, mut quoted) = (0usize, false);
    let mut before = text[..start].chars();
    while let Some(ch) = before.next() {
        if quoted && ch == '\\' {
            before.next();
        } else if brackets > 0 && ch == '"' {
            quoted = !quoted;
        } else if !quoted && ch == '[' {
            brackets += 1;
        } else if !quoted && ch == ']' && brackets > 0 {
            brackets -= 1;
        }
    }
    if brackets > 0 {
        return None;
    }
    let mut depth = 0usize;
    let mut chars = text[start..].char_indices();
    while let Some((at, ch)) = chars.next() {
        if quoted && ch == '\\' {
            chars.next();
        } else if ch == '"' {
            quoted = !quoted;
        } else if !quoted && ch == '{' {
            depth += 1;
        } else if !quoted && ch == '}' {
            depth -= 1;
            if depth == 0 {
                return serde_json::from_str(&text[start..start + at + 1]).ok();
            }
        }
    }
    None
}

/// A stop reason that may be kept in a log: one of a closed list, else "unknown".
pub fn safe_stop_reason(reason: Option<&str>) -> &'static str {
    match reason {
        Some("content-filter") => "content_filter",
        Some(reason) => INCOMPLETE.iter().chain(REASONS.iter()).find(|known| **known == reason).copied().unwrap_or("unknown"),
        None => "unknown",
    }
}
