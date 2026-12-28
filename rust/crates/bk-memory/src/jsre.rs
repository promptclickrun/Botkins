//! Regular expressions as JavaScript writes them.
//!
//! The patterns of this crate are copied from JavaScript. There `\d`, `\w` and `\b` are ASCII, `\s`
//! is JavaScript's white space and `.` stops at four line ends; the engines used here read them
//! otherwise. So a pattern is rewritten before it is compiled.
//!
//! The guard runs some sixty patterns over every text it checks, so a pattern goes to the `regex`
//! engine, which reads a text once. Only one with a look-around needs the engine that backtracks, about
//! forty times slower: it is asked only about a text the pattern could match without its look-arounds.

use std::{borrow::Cow, sync::OnceLock};

/// What `\s` matches in JavaScript, as the inside of a class.
const SPACE: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
/// `\b` between ASCII words, as each of the two engines can say it.
const BOUND: &str = r"(?-u:\b)";
const BOUND_AROUND: &str = "(?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))";

/// A compiled pattern.
pub enum Regex {
    Plain(regex::Regex),
    /// One with a look-around. `loose` is the pattern without them: it matches wherever `exact` does.
    Around {
        loose: Option<regex::Regex>,
        exact: Exact,
    },
}

/// The background warmup and the first candidate share one compilation. A non-candidate
/// never waits on the backtracking engine, even when the engine is being initialized.
pub struct Exact {
    source: String,
    compiled: OnceLock<fancy_regex::Regex>,
}

impl Exact {
    fn get(&self) -> &fancy_regex::Regex {
        self.compiled.get_or_init(|| {
            fancy_regex::RegexBuilder::new(&self.source).backtrack_limit(5_000_000).build().unwrap_or_else(|error| panic!("pattern {}: {error}", self.source))
        })
    }
}

/// The groups of a match. Group 0 is the whole match.
pub struct Groups<'t>(Vec<Option<&'t str>>);

impl<'t> Groups<'t> {
    pub fn get(&self, group: usize) -> Option<&'t str> {
        self.0.get(group).copied().flatten()
    }
}

/// A pattern with a look-around that gives up (too much backtracking) does not match.
impl Regex {
    pub(crate) fn ready(&self) {
        if let Regex::Around { exact, .. } = self {
            exact.get();
        }
    }

    /// Whether the pattern may match: `exact` has to be asked.
    fn near(loose: Option<&regex::Regex>, text: &str) -> bool {
        loose.is_none_or(|loose| loose.is_match(text))
    }

    pub fn is_match(&self, text: &str) -> bool {
        match self {
            Regex::Plain(regex) => regex.is_match(text),
            Regex::Around { loose, exact } => Self::near(loose.as_ref(), text) && exact.get().is_match(text).unwrap_or(false),
        }
    }

    pub fn captures<'t>(&self, text: &'t str) -> Option<Groups<'t>> {
        match self {
            Regex::Plain(regex) => regex.captures(text).map(|found| Groups(found.iter().map(|group| group.map(|group| group.as_str())).collect())),
            Regex::Around { loose, exact } => Self::near(loose.as_ref(), text)
                .then(|| exact.get().captures(text).ok().flatten())
                .flatten()
                .map(|found| Groups(found.iter().map(|group| group.map(|group| group.as_str())).collect())),
        }
    }

    /// Every match, in order.
    pub fn find_all<'t>(&self, text: &'t str) -> Vec<&'t str> {
        match self {
            Regex::Plain(regex) => regex.find_iter(text).map(|found| found.as_str()).collect(),
            Regex::Around { loose, exact } if Self::near(loose.as_ref(), text) => exact.get().find_iter(text).flatten().map(|found| found.as_str()).collect(),
            Regex::Around { .. } => Vec::new(),
        }
    }

    /// The text with every match replaced. `$1` in `with` is a group, as in JavaScript.
    pub fn replace_all<'t>(&self, text: &'t str, with: &str) -> Cow<'t, str> {
        match self {
            Regex::Plain(regex) => regex.replace_all(text, with),
            Regex::Around { loose, exact } if Self::near(loose.as_ref(), text) => exact.get().replace_all(text, with),
            Regex::Around { .. } => Cow::Borrowed(text),
        }
    }
}

/// A JavaScript pattern as an engine here reads it, with that engine's `\b`.
fn translate(source: &str, bound: &str) -> String {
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
                ('b', false) => out.push_str(bound),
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

/// A pattern without its look-arounds. Each only narrows where the pattern matches, so what is left
/// matches wherever the pattern did.
fn without_arounds(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    let mut rest = pattern;
    // How deep the brackets are inside the look-around that is being left out.
    let mut depth = 0_usize;
    let mut in_class = false;
    while let Some(ch) = rest.chars().next() {
        let taken = if ch == '\\' { 1 + rest[1..].chars().next().map_or(0, char::len_utf8) } else { ch.len_utf8() };
        let opens = ch == '(' && !in_class;
        if opens && (depth > 0 || ["(?=", "(?!", "(?<=", "(?<!"].iter().any(|start| rest.starts_with(start))) {
            depth += 1;
        } else if depth == 0 {
            out.push_str(&rest[..taken]);
        } else if ch == ')' && !in_class {
            depth -= 1;
        }
        match ch {
            '[' => in_class = true,
            ']' => in_class = false,
            _ => {}
        }
        rest = &rest[taken..];
    }
    out
}

/// Prepares a JavaScript pattern. The flags are the letters of the literal: `i`, `m`, `g` (ignored).
pub fn re(source: &str, flags: &str) -> Regex {
    let prefix = format!("{}{}", if flags.contains('i') { "(?i)" } else { "" }, if flags.contains('m') { "(?m)" } else { "" });
    let plain = translate(source, BOUND);
    if let Ok(regex) = regex::Regex::new(&format!("{prefix}{plain}")) {
        return Regex::Plain(regex);
    }
    Regex::Around {
        loose: regex::Regex::new(&format!("{prefix}{}", without_arounds(&plain))).ok(),
        exact: Exact { source: format!("{prefix}{}", translate(source, BOUND_AROUND)), compiled: OnceLock::new() },
    }
}

/// Whether the pattern matches.
pub fn test(regex: &Regex, text: &str) -> bool {
    regex.is_match(text)
}

/// The pattern's replacement of every match. `$1` in `with` is a group, as in JavaScript.
pub fn replace_all(regex: &Regex, text: &str, with: &str) -> String {
    regex.replace_all(text, with).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pattern_without_look_arounds_keeps_the_rest() {
        assert_eq!(without_arounds(r"(?<!\d)(?:\d[ -]?){13,19}(?!\d)"), r"(?:\d[ -]?){13,19}");
        assert_eq!(without_arounds(r"a(?!(?:1st|[)(]|\))\b)[(]b(?<=x(y)z)c\("), r"a[(]bc\(");
    }

    #[test]
    fn only_a_candidate_waits_for_the_exact_matcher() {
        let pattern = re(r"\bbar\b(?!-)", "i");
        let Regex::Around { exact, .. } = &pattern else { panic!("expected a look-around") };
        assert!(!pattern.is_match("foo"));
        assert!(exact.compiled.get().is_none());
        assert!(!pattern.is_match("bar-"));
        assert!(exact.compiled.get().is_some());
        assert!(pattern.is_match("bar"));
    }

    #[test]
    fn a_word_ends_where_javascript_ends_it() {
        let plain = re(r"\bbar\b", "i");
        assert!(matches!(plain, Regex::Plain(_)));
        let around = re(r"\bbar\b(?!-)", "i");
        assert!(matches!(around, Regex::Around { loose: Some(_), .. }));
        for pattern in [&plain, &around] {
            // JavaScript's words are ASCII, so an accented letter is no part of one.
            for (text, found) in [("a bar.", true), ("ébaré", true), ("foobar", false), ("BAR", true), ("bar_", false)] {
                assert_eq!(pattern.is_match(text), found, "{text}");
            }
        }
        assert!(!around.is_match("bar-"));
        assert_eq!(around.find_all("bar bar- Bar"), ["bar", "Bar"]);
        assert_eq!(around.replace_all("bar bar- Bar", "x"), "x bar- x");
    }
}
