//! One object out of a model's reply, as `desktop/desktop/model-json.mjs` reads it. Fences and
//! commentary may surround the object; an array is never unwrapped and a cut-off batch never gives
//! up an inner object.

use bk_base::Value;

/// Stop reasons that mean the reply is not whole.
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
const COMPLETE: [&str; 4] = ["stop", "end_turn", "stop_sequence", "tool_calls"];

/// The first `{…}` of the text parsed, or none: when the reply stopped early, when the object comes inside an
/// unclosed `[`, when it never closes or when it isn't JSON.
pub fn parse_model_json(text: &str, stop_reason: Option<&str>) -> Option<Value> {
    if INCOMPLETE.contains(&safe_stop_reason(stop_reason)) {
        return None;
    }
    let start = text.find('{')?;
    // A closed label such as [1] may come before the answer. An open one means the answer is inside an array.
    let mut brackets = 0usize;
    let mut quoted = false;
    let mut chars = text[..start].chars();
    while let Some(ch) = chars.next() {
        if quoted && ch == '\\' {
            chars.next();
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

/// A stop reason that is safe to log: one of the known ones, or `unknown`.
pub fn safe_stop_reason(reason: Option<&str>) -> &'static str {
    let Some(reason) = reason else { return "unknown" };
    if reason == "content-filter" {
        return "content_filter";
    }
    INCOMPLETE.iter().chain(COMPLETE.iter()).chain(["tool_use"].iter()).find(|known| **known == reason).copied().unwrap_or("unknown")
}
