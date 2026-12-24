//! Small text rules the modules of this crate share: cuts in UTF-16 units, one-line names and
//! digests.

use bk_base::{Json, Value, js};
use sha2::{Digest, Sha256};

/// A cut of text with "…" at its end when it was longer than `max`. Nothing for text that is empty
/// or isn't text (`clip` of child-work.mjs).
pub fn clip(text: Option<&str>, max: usize) -> Option<String> {
    let text = text.filter(|text| !text.is_empty())?;
    Some(if js::len(text) > max { format!("{}\u{2026}", js::head(text, max.saturating_sub(1))) } else { text.to_owned() })
}

/// One line of at most `max` units: control characters become spaces, the ends are trimmed.
pub fn clean_line(value: &Value, max: usize) -> String {
    match value.as_str() {
        Some(text) => {
            let flat: String = text.chars().map(|c| if c <= '\u{1f}' || c == '\u{7f}' { ' ' } else { c }).collect();
            js::head(js::trim(&flat), max).to_owned()
        }
        None => String::new(),
    }
}

/// Text with something in it, trimmed and cut: what an optional argument of a tool gives.
pub fn optional_text(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    let trimmed = js::trim(text);
    (!trimmed.is_empty()).then(|| js::head(trimmed, max).to_owned())
}

/// The field of an object when it is such text.
pub fn optional_field(value: &Value, key: &str, max: usize) -> Option<String> {
    optional_text(value.at(key), max)
}

/// SHA-256 of the text as lowercase hex.
pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `JSON.stringify` of a value: what a tool answers a model.
pub fn json_text(value: &Value) -> String {
    js::stringify(value)
}

/// 16000 as "16,000": `toLocaleString("en-US")` of a whole number.
pub fn grouped(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_counts_utf16_and_leaves_short_text() {
        assert_eq!(clip(Some("abc"), 3).as_deref(), Some("abc"));
        assert_eq!(clip(Some("abcd"), 3).as_deref(), Some("ab\u{2026}"));
        assert_eq!(clip(Some(""), 3), None);
        assert_eq!(clip(None, 3), None);
        assert_eq!(clip(Some("😀😀"), 3).as_deref(), Some("😀\u{2026}"));
    }

    #[test]
    fn numbers_are_grouped_like_the_apps_do() {
        assert_eq!(grouped(16000), "16,000");
        assert_eq!(grouped(999), "999");
        assert_eq!(grouped(1_234_567), "1,234,567");
    }
}
