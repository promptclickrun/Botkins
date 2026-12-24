//! Small text rules the secure inputs share (`desktop/desktop/secure-input.mjs`): how a label, a line
//! and a host name are cleaned, with JavaScript's idea of white space and of a control character.

use std::sync::LazyLock;

use bk_base::{Result, Value, js, refuse};
use regex::Regex;

/// The characters `\s` stands for in JavaScript, to build a class from.
pub const SPACE: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// A regex over JavaScript's `\s`, written as `{S}` (one space), `{N}` (anything but) in the pattern.
pub fn js_regex(pattern: &str) -> Regex {
    let class = pattern.replace("{S}", &format!("[{SPACE}]")).replace("{N}", &format!("[^{SPACE}]"));
    Regex::new(&class).unwrap_or_else(|error| panic!("a fixed pattern: {error}"))
}

static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").expect("a fixed pattern"));
static CONTROLS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]+").expect("a fixed pattern"));

/// Whether a text holds a control or format character (`/[\p{Cc}\p{Cf}]/u`).
pub fn has_control(text: &str) -> bool {
    CONTROL.is_match(text)
}

/// A short single-line label, trimmed: `label(s, limit)`. Anything but text is refused.
pub fn label(value: &Value, limit: usize) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= limit && !has_control(text) => Ok(js::trim(text).to_owned()),
        _ => refuse!("Use a short, single-line label."),
    }
}

/// A line of text for a person to read: control characters become spaces, at most `limit` units.
pub fn clean_line(text: Option<&str>, limit: usize) -> String {
    let Some(text) = text else { return String::new() };
    let line = CONTROLS.replace_all(text, " ");
    js::head(js::trim(&line), limit).to_owned()
}

/// `value.toLowerCase().replace(/\.$/, "")`.
pub fn bare_host(host: &str) -> String {
    let lower = host.to_lowercase();
    lower.strip_suffix('.').map_or(lower.clone(), str::to_owned)
}

/// `String(value).trim()` for a JSON value that is text, else nothing.
pub fn trimmed(value: &serde_json::Value) -> Option<&str> {
    value.as_str().map(js::trim)
}
