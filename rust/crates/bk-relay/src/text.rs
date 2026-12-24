//! The small text rules the notifications share: one line of what a person wrote, as plain words,
//! and cuts that never split what a person sees as one character.
//!
//! Follows `firstLine` in push.mjs and cards.mjs, `firstLine` in desktop/desktop/notify.mjs and
//! `graphemes` / `clipText` in cards.mjs.

use std::sync::LazyLock;

use bk_base::{Value, js};
use regex::Regex;

/// The longest line a banner or a card carries.
pub const TEXT: usize = 180;

/// `String(value ?? "")`.
pub fn coerce(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `String(value ?? "")` for a field that may be absent.
pub fn coerce_opt(value: Option<&Value>) -> String {
    value.map_or_else(String::new, coerce)
}

/// Markdown marks read badly in a banner: the first line of `text`, trimmed, with the heading mark, the emphasis
/// marks and the link addresses taken out. Not cut.
pub fn plain_line(text: &str) -> String {
    static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("a valid pattern"));
    let line = text.split('\n').map(js::trim).find(|part| !part.is_empty()).unwrap_or_default();
    let hashes = line.chars().take_while(|c| *c == '#').count();
    let rest = line.get(hashes..).unwrap_or_default();
    let heading = (1..=6).contains(&hashes) && rest.chars().next().is_some_and(js::is_space);
    let line = if heading { js::trim_start(rest) } else { line };
    let marks: String = line.chars().filter(|c| !matches!(c, '*' | '_' | '`' | '~')).collect();
    LINK.replace_all(&marks, "$1").into_owned()
}

/// `plain_line`, cut to `max` UTF-16 units with "…" at the end (push.mjs and space-alerts.mjs).
pub fn banner_line(text: &str, max: usize) -> String {
    let plain = plain_line(text);
    if js::len(&plain) > max { format!("{}…", js::head(&plain, max - 1)) } else { plain }
}

static JOINS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:\p{M}|\u{200d}|[\u{1f3fb}-\u{1f3ff}]|[\u{e0020}-\u{e007f}])$").expect("a valid pattern"));

fn is_flag(c: char) -> bool {
    ('\u{1f1e6}'..='\u{1f1ff}').contains(&c)
}

/// A cluster longer than this (no real emoji is) is cut, so one "character" stays small.
const CLUSTER_POINTS: usize = 16;

/// `text` as a list of what a person sees as characters: a base and what joins it (combining marks, variation selectors, skin tones,
/// tags, a zero-width joiner and what follows it, a pair of flag letters). Written out as the apps do, so both cut the same.
pub fn graphemes(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let (mut joined, mut flags, mut points) = (false, 0usize, 0usize);
    let mut buffer = [0u8; 4];
    for point in text.chars() {
        let flag = is_flag(point);
        let one: &str = point.encode_utf8(&mut buffer);
        match out.last_mut() {
            Some(last) if points < CLUSTER_POINTS && (joined || JOINS.is_match(one) || (flag && flags % 2 == 1)) => {
                last.push(point);
                points += 1;
            }
            _ => {
                out.push(point.to_string());
                points = 1;
            }
        }
        joined = point == '\u{200d}';
        flags = if flag { flags + 1 } else { 0 };
    }
    out
}

/// `text` cut to `max` characters with "…" at the end, never inside an emoji or a letter's marks.
pub fn clip_text(text: &str, max: usize) -> String {
    let plain = js::trim(text);
    if js::len(plain) <= max {
        return plain.to_owned();
    }
    let parts = graphemes(plain);
    if parts.len() > max {
        let kept: String = parts[..max.saturating_sub(1)].concat();
        format!("{}…", js::trim_end(&kept))
    } else {
        plain.to_owned()
    }
}

/// The notification's first line as the computer's own window cuts it: marks at the start taken off, and `max` units at most.
pub fn window_line(text: &str, max: usize) -> String {
    let line = text
        .split('\n')
        .map(|part| js::trim(part.trim_start_matches(|c: char| matches!(c, '#' | '>' | '*' | '-' | '`') || js::is_space(c))))
        .find(|part| !part.is_empty())
        .unwrap_or_default();
    if js::len(line) > max { format!("{}…", js::head(line, max - 1)) } else { line.to_owned() }
}

/// `clipText(value, max)` of a document's field, whatever it holds.
pub fn clip_text_of(value: &Value, max: usize) -> String {
    clip_text(&coerce(value), max)
}
