//! Regular expressions as JavaScript writes them.
//!
//! The patterns of this crate are copied from JavaScript. There `\d`, `\w` and `\b` are ASCII, `\s`
//! is JavaScript's white space and `.` stops at four line ends; the engine used here reads them
//! otherwise. So a pattern is rewritten before it is compiled.

use fancy_regex::{Regex, RegexBuilder};

/// What `\s` matches in JavaScript, as the inside of a class.
const SPACE: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
const BOUND: &str = "(?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))";

/// A JavaScript pattern as the engine here reads it.
pub fn translate(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len() * 2);
    let mut in_class = false;
    let mut at = 0;
    while at < chars.len() {
        let ch = chars[at];
        if ch == '\\' && at + 1 < chars.len() {
            let next = chars[at + 1];
            at += 2;
            match (next, in_class) {
                ('d', false) => out.push_str("[0-9]"),
                ('d', true) => out.push_str("0-9"),
                ('w', false) => out.push_str("[0-9A-Za-z_]"),
                ('w', true) => out.push_str("0-9A-Za-z_"),
                ('s', false) => {
                    out.push('[');
                    out.push_str(SPACE);
                    out.push(']');
                }
                ('s', true) => out.push_str(SPACE),
                ('S', false) => {
                    out.push_str("[^");
                    out.push_str(SPACE);
                    out.push(']');
                }
                ('D', false) => out.push_str("[^0-9]"),
                ('W', false) => out.push_str("[^0-9A-Za-z_]"),
                ('b', false) => out.push_str(BOUND),
                // A class of both `\s` and `\S` is every character.
                ('S', true) if out.ends_with(SPACE) && chars.get(at) == Some(&']') => {
                    out.truncate(out.len() - SPACE.len());
                    out.push_str(r"\x{0}-\x{10ffff}");
                }
                ('u', _) if chars.get(at) != Some(&'{') && at + 4 <= chars.len() && chars[at..at + 4].iter().all(char::is_ascii_hexdigit) => {
                    out.push_str("\\u{");
                    out.extend(&chars[at..at + 4]);
                    out.push('}');
                    at += 4;
                }
                (other, _) => {
                    out.push('\\');
                    out.push(other);
                }
            }
            continue;
        }
        match ch {
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                // `[^]` and `[]` are not written in this crate; `]` first in a class is not either.
                if chars.get(at + 1) == Some(&'^') {
                    out.push('^');
                    at += 1;
                }
            }
            '[' => out.push_str("\\["),
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '.' if !in_class => out.push_str(r"[^\n\r\u{2028}\u{2029}]"),
            _ => out.push(ch),
        }
        at += 1;
    }
    out
}

/// Compiles a JavaScript pattern. The flags are the letters of the literal: `i`, `m`, `g` (ignored).
///
/// # Panics
/// A pattern of this crate that the engine can't read: they are all fixed, and tested.
pub fn re(source: &str, flags: &str) -> Regex {
    let prefix = format!("{}{}", if flags.contains('i') { "(?i)" } else { "" }, if flags.contains('m') { "(?m)" } else { "" });
    let mut builder = RegexBuilder::new(&format!("{prefix}{}", translate(source)));
    builder.backtrack_limit(5_000_000);
    builder.build().unwrap_or_else(|error| panic!("pattern {source}: {error}"))
}

/// Whether the pattern matches. A pattern that gives up (too much backtracking) does not match.
pub fn test(regex: &Regex, text: &str) -> bool {
    regex.is_match(text).unwrap_or(false)
}

/// The pattern's replacement of every match, made by `with` from the match's groups. A search that
/// gives up (too much backtracking) leaves the rest of the text as it is.
pub fn replace_with(regex: &Regex, text: &str, mut with: impl FnMut(&fancy_regex::Captures) -> String) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for found in regex.captures_iter(text) {
        let Ok(caps) = found else { break };
        let Some(whole) = caps.get(0) else { continue };
        out.push_str(&text[last..whole.start()]);
        out.push_str(&with(&caps));
        last = whole.end();
    }
    out.push_str(&text[last..]);
    out
}

/// The pattern's replacement of every match by a fixed text.
pub fn replace_all(regex: &Regex, text: &str, with: &str) -> String {
    replace_with(regex, text, |_| with.to_owned())
}
