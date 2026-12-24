//! Regular expressions written as JavaScript writes them: `\s` is JavaScript's white space, `\w`,
//! `\d` and `\b` are ASCII, and `.` stops at every line end (unless the `s` flag is meant).

use regex::Regex;

/// What `\s` is inside a character class.
const SPACE: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
const LINE_ENDS: &str = r"\n\r\x{2028}\x{2029}";

fn translate(source: &str, dot_all: bool) -> String {
    let mut out = String::with_capacity(source.len() * 2);
    let mut chars = source.chars();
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
                    ('d', true) => out.push_str("0-9"),
                    ('d', false) => out.push_str("[0-9]"),
                    ('b', false) => out.push_str(r"(?-u:\b)"),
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
            '.' if !in_class => out.push_str(&if dot_all { "(?s:.)".to_owned() } else { format!("[^{LINE_ENDS}]") }),
            other => out.push(other),
        }
    }
    out
}

/// `/source/`.
pub(crate) fn re(source: &str) -> Regex {
    // The patterns are fixed in this crate: one that does not build is a mistake to find at once.
    Regex::new(&translate(source, false)).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// `/source/i`.
pub(crate) fn re_i(source: &str) -> Regex {
    Regex::new(&format!("(?i){}", translate(source, false))).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// `/source/s`.
pub(crate) fn re_s(source: &str) -> Regex {
    Regex::new(&translate(source, true)).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// `/source/m` with `i`: `^` and `$` match at every line.
pub(crate) fn re_im(source: &str) -> Regex {
    Regex::new(&format!("(?im){}", translate(source, false))).unwrap_or_else(|error| panic!("pattern {source:?}: {error}"))
}

/// A pattern that is built once, on first use.
macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re($source));
    };
    ($name:ident, i, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re_i($source));
    };
    ($name:ident, s, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re_s($source));
    };
    ($name:ident, im, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::re_im($source));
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
        assert!(!re(r"^.+$").is_match("a\u{2028}b") && re_s(r"^.+$").is_match("a\nb"));
    }
}
