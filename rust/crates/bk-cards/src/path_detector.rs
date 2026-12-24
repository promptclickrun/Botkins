//! Finding file paths in a message, for the links a chat draws around them. Follows
//! `desktop/desktop/path-detector.mjs`; offsets are UTF-16 units, as the apps count them.

use bk_base::js;

use crate::text::unit_of;
use crate::{fancy_pattern, pattern};

pattern!(MEDIA, r#"MEDIA:[ ]?(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|(\S+))"#);
pattern!(QUOTED, r#""([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”"#);
fancy_pattern!(BARE, r"(?:~/|/(?!/)|[A-Za-z]:[\\/])\S*");
pattern!(FENCE, r"^\s*(```|~~~)");
pattern!(LEAD, r"^\s*(?:[-*+]|\d+[.)]|>)?\s*$");
pattern!(MEDIA_AGAIN, r"(?i)(?:^|\s)MEDIA:");
pattern!(
    PROSE,
    r"(?i)^\s+(?:and|or|then|is|was|are|were|in|on|at|to|for|with|from|as|by|of|the|a|an|that|this|which|here|there|see|open|check|shows?|has|have|had)\b"
);
pattern!(DRIVE_SLASH, r"^[A-Za-z]:[\\/]");
pattern!(DRIVE, r"^[A-Za-z]:");

/// A path found in a text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathSpan {
    /// Where the path starts, in UTF-16 units of the text.
    pub start: usize,
    /// Where it ends.
    pub end: usize,
    /// The path itself.
    pub path: String,
    /// Whether a `MEDIA:` line named it.
    pub media: bool,
}

fn before(c: char) -> bool {
    js::is_space(c) || matches!(c, '(' | '[' | '{' | '<' | '"' | '\'' | '“' | '‘')
}

fn trailing(c: char) -> bool {
    matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}' | '>' | '&' | '"' | '\'' | '”' | '’' | '…')
}

fn strip_trailing(text: &str) -> &str {
    text.trim_end_matches(trailing)
}

/// `isLinkablePath`: whether `value` is an absolute path, a `~/` path or a drive path a chat may link.
/// `spaces` allows white space inside it (a quoted path).
pub fn is_linkable_path(value: &str, spaces: bool) -> bool {
    if value.is_empty() || js::len(value) > 1024 || value.chars().any(|c| c.is_control() && (c <= '\u{1f}' || c == '\u{7f}')) || value.contains("://") {
        return false;
    }
    if !spaces && value.chars().any(js::is_space) {
        return false;
    }
    if value != js::trim(value) {
        return false;
    }
    let (rest, least) = if DRIVE_SLASH.is_match(value) {
        (&value[3..], 1)
    } else if let Some(rest) = value.strip_prefix("~/") {
        (rest, 1)
    } else if value.starts_with('/') && !value.starts_with("//") {
        (&value[1..], 2)
    } else {
        return false;
    };
    let windows = DRIVE.is_match(value);
    let mut parts: Vec<&str> = if windows { rest.split(['\\', '/']).collect() } else { rest.split('/').collect() };
    if parts.last() == Some(&"") {
        parts.pop();
    }
    if parts.len() < least {
        return false;
    }
    parts.iter().all(|part| !part.is_empty() && *part != "." && *part != ".." && js::trim(part) == *part)
}

struct Line<'a> {
    text: &'a str,
    at: usize,
    spans: Vec<PathSpan>,
    taken: Vec<(usize, usize)>,
}

impl Line<'_> {
    fn free(&self, start: usize, end: usize) -> bool {
        self.taken.iter().all(|&(from, to)| end <= from || start >= to)
    }

    fn boundary(&self, byte: usize) -> bool {
        self.text[..byte].chars().next_back().is_none_or(before)
    }

    fn add(&mut self, start: usize, end: usize, path: &str, media: bool) {
        self.spans.push(PathSpan { start: self.at + start, end: self.at + end, path: path.to_owned(), media });
        self.taken.push((start, end));
    }
}

fn in_line(text: &str, at: usize) -> Vec<PathSpan> {
    let mut line = Line { text, at, spans: Vec::new(), taken: Vec::new() };
    for caps in MEDIA.captures_iter(text) {
        let whole = caps.get(0).map_or("", |m| m.as_str());
        let begin = caps.get(0).map_or(0, |m| m.start());
        let start = unit_of(text, begin);
        let end = start + js::len(whole);
        if !line.boundary(begin) || !line.free(start, end) {
            continue;
        }
        if let Some(quoted) = caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3)) {
            if is_linkable_path(quoted.as_str(), true) {
                line.add(start, end, quoted.as_str(), true);
            }
            continue;
        }
        let Some(bare) = caps.get(4) else { continue };
        if LEAD.is_match(&text[..begin]) {
            let rest_start = bare.start();
            let tail = text[rest_start..].trim_end_matches([' ', '\t']);
            if tail.chars().any(js::is_space) && !MEDIA_AGAIN.is_match(tail) {
                // The whole line wins when it is a path with spaces (macOS "Application Support",
                // Windows folders), unless the first token is already a path followed by prose.
                let first = strip_trailing(bare.as_str());
                let whole_line = strip_trailing(tail);
                let after_first = &tail[bare.as_str().len()..];
                let prose = is_linkable_path(first, false) && PROSE.is_match(after_first);
                if !prose && is_linkable_path(whole_line, true) {
                    let from = unit_of(text, rest_start);
                    line.add(start, from + js::len(whole_line), whole_line, true);
                    continue;
                }
            }
        }
        let path = strip_trailing(bare.as_str());
        if is_linkable_path(path, false) {
            let cut = js::len(bare.as_str()) - js::len(path);
            line.add(start, end - cut, path, true);
        }
    }
    for (begin, finish, opened, inner) in tick_spans(text) {
        let start = unit_of(text, begin);
        let end = start + js::len(&text[begin..finish]);
        if !line.free(start, end) {
            continue;
        }
        let opened = start + opened;
        if is_linkable_path(inner, true) {
            line.add(opened, opened + js::len(inner), inner, false);
        } else {
            line.taken.push((start, end));
        }
    }
    for caps in QUOTED.captures_iter(text) {
        let Some(whole) = caps.get(0) else { continue };
        let Some(inner) = caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3)) else { continue };
        let start = unit_of(text, whole.start());
        let end = start + js::len(whole.as_str());
        if !line.boundary(whole.start()) || !line.free(start, end) || !is_linkable_path(inner.as_str(), true) {
            continue;
        }
        line.add(start + 1, start + 1 + js::len(inner.as_str()), inner.as_str(), false);
    }
    for found in BARE.find_iter(text).flatten() {
        let begin = found.start();
        let mut previous = text[..begin].chars().rev();
        if !line.boundary(begin) || (previous.next() == Some('(') && previous.next() == Some(']')) {
            continue;
        }
        let path = strip_trailing(found.as_str());
        let start = unit_of(text, begin);
        let end = start + js::len(path);
        if !line.free(start, end) || !is_linkable_path(path, false) {
            continue;
        }
        line.add(start, end, path, false);
    }
    line.spans
}

/// What `/(`+)([^`\n]+?)\1/g` matches, by hand because the `regex` crate has no back-references:
/// (start byte, end byte, opening length in units, inner text). The opening is the whole run of
/// backticks at that point, the inner text runs to the next backtick, and a closing run at least as
/// long as the opening ends the match after exactly that many.
fn tick_spans(text: &str) -> Vec<(usize, usize, usize, &str)> {
    let mut found = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let Some(offset) = text[at..].find('`') else { break };
        let start = at + offset;
        let open = text[start..].bytes().take_while(|&b| b == b'`').count();
        let inner_start = start + open;
        let inner_len = text[inner_start..].find(['`', '\n']).unwrap_or(text.len() - inner_start);
        let inner_end = inner_start + inner_len;
        let closes = text[inner_end..].bytes().take_while(|&b| b == b'`').count();
        if inner_len > 0 && text[inner_end..].starts_with('`') && closes >= open {
            found.push((start, inner_end + open, open, &text[inner_start..inner_end]));
            at = inner_end + open;
        } else {
            at = start + 1;
        }
    }
    found
}

/// The inside of a line that is one quoted string, as `/^(['"`]).+\1$/` finds it.
fn quoted_whole(trimmed: &str) -> bool {
    let chars: Vec<char> = trimmed.chars().collect();
    let [first, middle @ .., last] = chars.as_slice() else { return false };
    matches!(first, '\'' | '"' | '`') && first == last && !middle.is_empty() && middle.iter().all(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

/// `findPathSpans`: every path in `text`, in order of position. A fenced block gives one path per
/// line that is nothing else.
pub fn find_path_spans(text: &str) -> Vec<PathSpan> {
    let mut spans = Vec::new();
    let mut at = 0;
    let mut in_fence = false;
    for line in text.split('\n') {
        if FENCE.is_match(line) {
            in_fence = !in_fence;
        } else if in_fence {
            let trimmed = js::trim(line);
            let quoted = quoted_whole(trimmed);
            let path = if quoted {
                &trimmed[trimmed.chars().next().map_or(0, char::len_utf8)..trimmed.len() - trimmed.chars().next_back().map_or(0, char::len_utf8)]
            } else {
                trimmed
            };
            let found = line.find(trimmed).map_or(0, |byte| unit_of(line, byte));
            let start = at + found + usize::from(quoted);
            if is_linkable_path(path, true) {
                spans.push(PathSpan { start, end: start + js::len(path), path: path.to_owned(), media: false });
            }
        } else {
            spans.extend(in_line(line, at));
        }
        at += js::len(line) + 1;
    }
    spans.sort_by_key(|span| span.start);
    spans
}

/// `findPathCandidates`: only the paths.
pub fn find_path_candidates(text: &str) -> Vec<String> {
    find_path_spans(text).into_iter().map(|span| span.path).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_bare_quoted_and_media_paths() {
        let spans = find_path_spans("see /tmp/a.txt, `~/b c/d.md` and MEDIA:/x/y.png");
        let paths: Vec<_> = spans.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(paths, ["/tmp/a.txt", "~/b c/d.md", "/x/y.png"]);
        assert!(spans[2].media);
    }

    #[test]
    fn refuses_urls_dots_and_double_slashes() {
        assert!(!is_linkable_path("https://x/y", false));
        assert!(!is_linkable_path("/a/../b", false));
        assert!(!is_linkable_path("//a/b", false));
        assert!(is_linkable_path("C:\\a\\b", false));
    }
}
