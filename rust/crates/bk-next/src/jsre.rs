//! Regular expressions as the JavaScript's mean them, for the `regex` crate.
//!
//! In a JavaScript regex without the `u` flag `\s` is JavaScript's white space and `\w`, `\d` and
//! `\b` are ASCII; the regex crate's are Unicode. A pattern is written as in the JavaScript and
//! rewritten here, so the two can be compared by eye.

use regex::Regex;

/// The characters of `\s` as they stand inside a class.
pub const SPACE: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// Rewrites `\s \S \w \W \d \D \b \B` outside and inside classes. Everything else stays.
fn rewrite(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 32);
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(next) = chars.next() else {
                    out.push('\\');
                    break;
                };
                let (open, close) = if in_class { ("", "") } else { ("[", "]") };
                match next {
                    's' => out.push_str(&format!("{open}{SPACE}{close}")),
                    'S' if !in_class => out.push_str(&format!("[^{SPACE}]")),
                    'w' => out.push_str(&format!("{open}0-9A-Za-z_{close}")),
                    'W' if !in_class => out.push_str("[^0-9A-Za-z_]"),
                    'd' => out.push_str(&format!("{open}0-9{close}")),
                    'D' if !in_class => out.push_str("[^0-9]"),
                    'b' if !in_class => out.push_str(r"(?-u:\b)"),
                    'B' if !in_class => out.push_str(r"(?-u:\B)"),
                    other => {
                        out.push('\\');
                        out.push(other);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                if chars.peek() == Some(&'^') {
                    out.push('^');
                    chars.next();
                }
                // A `]` first in a JavaScript class closes an empty class; the regex crate reads it as a member.
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '[' => out.push_str(r"\["),
            other => out.push(other),
        }
    }
    out
}

/// A pattern written as in the JavaScript. `ignore_case` is the `i` flag.
pub fn pattern(source: &str, ignore_case: bool) -> Regex {
    let text = rewrite(source);
    let text = if ignore_case { format!("(?i){text}") } else { text };
    // The patterns are fixed in this crate and each has a test that compiles it.
    Regex::new(&text).unwrap_or_else(|error| unreachable!("a fixed pattern: {error}"))
}

/// A static pattern, compiled once.
macro_rules! js_re {
    ($source:expr) => {{
        static CELL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::jsre::pattern($source, false));
        &*CELL
    }};
    ($source:expr, i) => {{
        static CELL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::jsre::pattern($source, true));
        &*CELL
    }};
}
pub(crate) use js_re;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn javascript_escapes_mean_javascripts() {
        assert!(pattern(r"^\s+$", false).is_match("\u{a0}\u{feff} "));
        assert!(!pattern(r"^\s+$", false).is_match("\u{85}"));
        assert!(!pattern(r"^\w+$", false).is_match("é"));
        assert!(pattern(r"\bcat\b", false).is_match("a cat."));
        // "é" is no word character in a JavaScript regex, so a boundary lies between it and "c".
        assert!(pattern(r"\bcat\b", false).is_match("écat"));
        assert!(!pattern(r"\bcat\b", false).is_match("2cat"));
        assert!(pattern(r"[\s,]+x", false).is_match(", \u{a0}x"));
        assert!(pattern(r"^[^\d]+$", false).is_match("abc"));
    }
}
