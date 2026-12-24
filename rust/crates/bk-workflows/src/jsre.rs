//! Regular expressions as JavaScript writes them.
//!
//! A pattern a person typed into a condition is JavaScript's. `\d`, `\w` and `\b` there are ASCII,
//! and `\s` is JavaScript's white space; the engine used here reads them as Unicode. So the
//! pattern is rewritten before it is compiled.

use fancy_regex::{Regex, RegexBuilder};

/// What `\s` matches in JavaScript.
pub const SPACE: &str = r"\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/// `\b` and `\B` over ASCII word characters only, as lookarounds because the engine's own `\b` reads Unicode.
const WORD_EDGE: &str = r"(?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))";
const NOT_WORD_EDGE: &str = r"(?:(?<=[0-9A-Za-z_])(?=[0-9A-Za-z_])|(?<![0-9A-Za-z_])(?![0-9A-Za-z_]))";

/// Compiles a JavaScript pattern, case-insensitive when asked. Nothing when JavaScript would throw
/// or the engine can't read it.
pub fn compile(pattern: &str, ignore_case: bool) -> Option<Regex> {
    let mut out = String::with_capacity(pattern.len() + 8);
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some('d') => out.push_str(if in_class { "0-9" } else { "[0-9]" }),
                Some('D') => out.push_str(if in_class { r"\x00-/:-\u{10ffff}" } else { "[^0-9]" }),
                Some('w') => out.push_str(if in_class { "0-9A-Za-z_" } else { "[0-9A-Za-z_]" }),
                Some('W') => out.push_str(if in_class { r"\x00-/:-@\[-\^`\{-\u{10ffff}" } else { "[^0-9A-Za-z_]" }),
                Some('s') => {
                    if in_class {
                        out.push_str(SPACE);
                    } else {
                        out.push('[');
                        out.push_str(SPACE);
                        out.push(']');
                    }
                }
                Some('S') if !in_class => {
                    out.push_str("[^");
                    out.push_str(SPACE);
                    out.push(']');
                }
                Some('b') if !in_class => out.push_str(WORD_EDGE),
                Some('B') if !in_class => out.push_str(NOT_WORD_EDGE),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => return None,
            },
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                if chars.peek() == Some(&'^') {
                    out.push('^');
                    chars.next();
                }
                // `[]` matches nothing in JavaScript, and `[^]` anything.
                if chars.peek() == Some(&']') {
                    chars.next();
                    in_class = false;
                    out.push_str(if out.ends_with("^") { r"\x00-\u{10ffff}]" } else { r"&&[^\x00-\u{10ffff}]]" });
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '[' => out.push_str(r"\["),
            other => out.push(other),
        }
    }
    // The flag goes in the pattern: the builder's switch does not reach literals beside a lookaround.
    let pattern = if ignore_case { format!("(?i){out}") } else { out };
    RegexBuilder::new(&pattern).build().ok()
}

/// `new RegExp(pattern, "i").test(text)`; false when the pattern is not valid.
pub fn test_ignoring_case(pattern: &str, text: &str) -> bool {
    compile(pattern, true).is_some_and(|re| re.is_match(text).unwrap_or(false))
}
