//! Regular expressions and offsets as JavaScript has them. The cards code was written against JS
//! patterns, so they are translated once here (`\s` is JS's white space, `\w`, `\d` and `\b` are ASCII)
//! instead of being rewritten by hand in every module.

use std::fmt::Write as _;

use fancy_regex::Regex as Fancy;
use regex::Regex;

/// The characters JS's `\s` matches, as the inside of a class.
const SPACE: &str = r"\t\n\u{b}\f\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// A JS pattern as the `regex` crate reads it: `\s`, `\S`, `\w`, `\W`, `\d`, `\D` and `\b` mean what
/// they mean in JS (no Unicode classes). `\S`, `\W` and `\D` can't stand inside a `[...]`.
pub fn translate(pattern: &str) -> String {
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
                match (next, in_class) {
                    ('s', true) => out.push_str(SPACE),
                    ('s', false) => {
                        let _ = write!(out, "[{SPACE}]");
                    }
                    ('S', false) => {
                        let _ = write!(out, "[^{SPACE}]");
                    }
                    ('w', true) => out.push_str("0-9A-Za-z_"),
                    ('w', false) => out.push_str("[0-9A-Za-z_]"),
                    ('W', false) => out.push_str("[^0-9A-Za-z_]"),
                    ('d', true) => out.push_str("0-9"),
                    ('d', false) => out.push_str("[0-9]"),
                    ('D', false) => out.push_str("[^0-9]"),
                    ('b', false) => out.push_str("(?-u:\\b)"),
                    _ => {
                        out.push('\\');
                        out.push(next);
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
                // A `]` right after the opening is a member of the class in the regex crate, but JS
                // closes the (empty) class there; patterns here never rely on either.
            }
            '[' => out.push_str("\\["),
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            _ => out.push(c),
        }
    }
    out
}

/// A compiled JS pattern. A pattern that does not compile is a bug of this crate, found by any test
/// that touches it, so it ends the process rather than being carried around as an error.
#[allow(clippy::expect_used)]
pub fn re(pattern: &str) -> Regex {
    Regex::new(&translate(pattern)).expect("a fixed pattern compiles")
}

/// Like [`re`] for a pattern that needs a look-around.
#[allow(clippy::expect_used)]
pub fn fancy(pattern: &str) -> Fancy {
    Fancy::new(&translate(pattern)).expect("a fixed pattern compiles")
}

/// The UTF-16 unit where the byte `byte` of `text` begins.
pub fn unit_of(text: &str, byte: usize) -> usize {
    bk_base::js::len(&text[..byte])
}

/// The byte where the unit `unit` of `text` begins (the character's start when it falls inside one).
pub fn byte_of(text: &str, unit: usize) -> usize {
    let mut units = 0;
    for (byte, c) in text.char_indices() {
        if units + c.len_utf16() > unit {
            return byte;
        }
        units += c.len_utf16();
    }
    text.len()
}

/// A static pattern kept for the life of the process: `pattern!(NAME, r"...")`.
#[macro_export]
macro_rules! pattern {
    ($name:ident, $pattern:expr) => {
        static $name: ::std::sync::LazyLock<::regex::Regex> = ::std::sync::LazyLock::new(|| $crate::text::re($pattern));
    };
}

/// Like [`pattern!`] with look-around.
#[macro_export]
macro_rules! fancy_pattern {
    ($name:ident, $pattern:expr) => {
        static $name: ::std::sync::LazyLock<::fancy_regex::Regex> = ::std::sync::LazyLock::new(|| $crate::text::fancy($pattern));
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_is_javascripts() {
        let pattern = re(r"^\s+$");
        assert!(pattern.is_match("\u{feff} \u{a0}"));
        assert!(!pattern.is_match("\u{85}"));
    }

    #[test]
    fn word_is_ascii() {
        assert!(re(r"^\w+$").is_match("abc_1"));
        assert!(!re(r"^\w+$").is_match("é"));
        assert!(re(r"[\w.-]+").is_match("a-b"));
    }

    #[test]
    fn units_and_bytes_agree() {
        let text = "a😀b";
        assert_eq!(unit_of(text, 5), 3);
        assert_eq!(byte_of(text, 3), 5);
    }
}
