//! The optional words an approval card shows beside its command: how risky it is, the tool, where it
//! runs, why the bot wants it and how to undo it. Follows desktop/approval-fields.mjs.

use bk_base::{Json, Map, Value, js, json::truthy};

use crate::{
    rx::pattern,
    util::{Fields, clean_str, finite},
};

fn clean(value: &Value, max: usize) -> Option<String> {
    clean_str(value, max)
}

/// What a kind of request does, for the card's heading ("Glory wants to run a command").
pub fn action_of(request: &Value) -> Option<String> {
    match request.text("kind")? {
        "shell" => Some("run a command".into()),
        "write" => Some("change a file".into()),
        "read" => Some("read a file".into()),
        "url" => Some("open a web page".into()),
        "mcp" | "custom-tool" => truthy(request.at("toolName")).then(|| format!("use {}", js::head(&js::string(request.at("toolName")), 80))),
        _ => None,
    }
}

/// The rich fields of a permission request, cleaned, for the card's view.
pub fn approval_fields(request: &Value) -> Map {
    let risk = request.text("risk").filter(|risk| matches!(*risk, "low" | "medium" | "high"));
    let expires_at = finite(request.at("expiresAt")).filter(|at| *at != 0.0).map(|_| request.at("expiresAt").clone());
    Fields::new()
        .maybe("action", clean(request.at("action"), 120).or_else(|| action_of(request)))
        .maybe("risk", risk)
        .maybe("toolName", clean(request.at("toolName"), 120))
        .maybe("cwd", clean(request.at("cwd"), 1000))
        .maybe("host", clean(request.at("host"), 120))
        .maybe("reason", clean(request.at("reason"), 1000))
        .maybe("undo", clean(request.at("undo"), 1000))
        .maybe("changes", clean(request.at("changes"), 1000))
        .maybe("expiresAt", expires_at)
        .end()
}

pattern!(
    DANGER,
    i,
    r"\brm\s+(-\w*r\w*f|-\w*f\w*r|--recursive\s+--force|--force\s+--recursive)\b|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bpush\b[^\n]*(\s-f\b|--force)|\bforce[- ]push|\bdelete\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f"
);

/// A risk from what a harness already knows about a request: a read is low, a command that looks
/// destructive or a step out of the sandbox is high, anything else that changes things is medium.
/// Reads `kind`, `readOnly`, `sandboxEscape` and `preview`.
pub fn risk_of(request: &Value) -> &'static str {
    if request.truthy("sandboxEscape") || request.text("preview").is_some_and(|preview| DANGER.is_match(preview)) {
        return "high";
    }
    if request.truthy("readOnly") || matches!(request.text("kind"), Some("read" | "url")) {
        return "low";
    }
    "medium"
}
