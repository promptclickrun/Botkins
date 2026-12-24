//! Regular expressions written as JavaScript writes them.
//!
//! The patterns here are copied from the JavaScript, and the few places where its rules differ from
//! the `regex` crate's are mended when a pattern is built: `\s` is JavaScript's white space, `\w`,
//! `\d` and `\b` are ASCII, and `.` stops at every line end.

use regex::Regex;

/// What `\s` is inside a character class: the list of [`bk_base::js::is_space`].
pub(crate) const SPACE: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// Everything a line can end with, which `.` does not match.
const LINE_ENDS: &str = r"\n\r\x{2028}\x{2029}";

/// A pattern as JavaScript reads it, built for the `regex` crate.
fn translate(source: &str) -> String {
    let mut out = String::with_capacity(source.len() * 2);
    let mut chars = source.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(next) = chars.next() else { break };
                match (next, in_class) {
                    ('s', true) => out.push_str(SPACE),
                    ('s', false) => out.push_str(&format!("[{SPACE}]")),
                    ('S', false) => out.push_str(&format!("[^{SPACE}]")),
                    ('w', true) => out.push_str("0-9A-Za-z_"),
                    ('w', false) => out.push_str("[0-9A-Za-z_]"),
                    ('W', false) => out.push_str("[^0-9A-Za-z_]"),
                    ('d', true) => out.push_str("0-9"),
                    ('d', false) => out.push_str("[0-9]"),
                    ('D', false) => out.push_str("[^0-9]"),
                    ('b', false) => out.push_str(r"(?-u:\b)"),
                    ('B', false) => out.push_str(r"(?-u:\B)"),
                    ('u', _) => {
                        let hex: String = chars.by_ref().take(4).collect();
                        out.push_str(&format!(r"\x{{{hex}}}"));
                    }
                    (other, _) => {
                        out.push('\\');
                        out.push(other);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '.' if !in_class => out.push_str(&format!("[^{LINE_ENDS}]")),
            other => out.push(other),
        }
    }
    out
}

/// `/source/`.
pub(crate) fn re(source: &str) -> Regex {
    // The patterns are fixed in this crate: one that does not build is a mistake to find at once.
    Regex::new(&translate(source)).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// `/source/i`.
pub(crate) fn re_i(source: &str) -> Regex {
    Regex::new(&format!("(?i){}", translate(source))).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// A pattern that is built once, on first use.
macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re($source));
    };
    ($name:ident, i, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re_i($source));
    };
}
pub(crate) use pattern;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn javascript_classes_are_javascripts() {
        assert!(re(r"^\s+$").is_match("\u{feff}\u{a0}"));
        assert!(!re(r"^\s+$").is_match("\u{85}"));
        assert!(re(r"^\w+$").is_match("abc_9") && !re(r"^\w+$").is_match("é"));
        assert!(re(r"a\b").is_match("a b") && re(r"a\b").is_match("aé"));
        assert!(re(r"^[^\s;]+$").is_match("abc") && !re(r"^[^\s;]+$").is_match("a b"));
        assert!(!re(r"^.+$").is_match("a\u{2028}b") && re(r"^.+$").is_match("a\u{85}b"));
    }
}
