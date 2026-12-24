//! The second pass the app's parser makes for bare addresses (`mdast-util-gfm-autolink-literal`): it
//! finds some that the first pass leaves, such as one in quotes. The parser here has only the first.

use std::sync::LazyLock;

use bk_base::js;
use regex::{Captures, Regex};

use crate::rx;

/// A stretch of a text.
pub(super) enum Piece {
    Text(String),
    /// Where it goes, and the words it shows.
    Link(String, String),
}

/// An address found: where it goes, the words it shows, and what follows them outside the link.
struct Found {
    url: String,
    words: String,
    rest: String,
}

/// Reads a match, or says it is no address after all. The first argument is the text before it.
type Read = fn(&str, &Captures<'_>, &str) -> Option<Found>;

fn pieces(text: String, pattern: &Regex, read: Read, out: &mut Vec<Piece>) {
    let mut kept = 0;
    let mut from = 0;
    let mut found = Vec::new();
    while let Some(at) = pattern.captures_at(&text, from) {
        let whole = at.get(0).expect("the whole match");
        match read(&text[..whole.start()], &at, &text[whole.end()..]) {
            Some(address) => {
                found.push((kept..whole.start(), address));
                kept = whole.end();
                from = whole.end();
            }
            // A later start inside what was matched may still be one.
            None => from = whole.start() + text[whole.start()..].chars().next().map_or(1, char::len_utf8),
        }
        if from >= text.len() {
            break;
        }
    }
    if found.is_empty() {
        out.push(Piece::Text(text));
        return;
    }
    let mut add = |piece: Piece| match (out.last_mut(), piece) {
        (Some(Piece::Text(before)), Piece::Text(more)) => before.push_str(&more),
        (_, Piece::Text(more)) if more.is_empty() => {}
        (_, piece) => out.push(piece),
    };
    for (before, address) in found {
        add(Piece::Text(text[before].to_owned()));
        add(Piece::Link(address.url, address.words));
        add(Piece::Text(address.rest));
    }
    add(Piece::Text(text[kept..].to_owned()));
}

/// White space or a mark of punctuation may stand before a web address.
fn opens(before: &str) -> bool {
    static MARK: LazyLock<Regex> = LazyLock::new(|| rx::js(r"^[\p{P}\p{S}]$"));
    before.chars().next_back().is_none_or(|c| js::is_space(c) || (c.len_utf16() == 1 && MARK.is_match(c.encode_utf8(&mut [0; 4]))))
}

/// Trailing punctuation is not part of an address, but a closing bracket that pairs one inside it is.
fn split_url(url: &str) -> (String, String) {
    let end = url.trim_end_matches(['!', '"', '&', '\'', ')', ',', '.', ':', ';', '<', '>', '?', ']', '}']).len();
    let (mut url, mut rest) = (url[..end].to_owned(), &url[end..]);
    let open = url.matches('(').count();
    let mut closed = url.matches(')').count();
    while open > closed {
        let Some(at) = rest.find(')') else { break };
        url.push_str(&rest[..=at]);
        rest = &rest[at + 1..];
        closed += 1;
    }
    (url, rest.to_owned())
}

/// Two parts at least, and no `_` in the last two.
fn is_domain(domain: &str) -> bool {
    let parts: Vec<&str> = domain.split('.').collect();
    let fine = |part: &&str| part.is_empty() || (!part.contains('_') && part.bytes().any(|byte| byte.is_ascii_alphanumeric()));
    parts.len() >= 2 && parts.iter().rev().take(2).all(fine)
}

fn web(before: &str, at: &Captures<'_>, _: &str) -> Option<Found> {
    if !opens(before) {
        return None;
    }
    let part = |i| at.get(i).map_or("", |found| found.as_str());
    let (protocol, domain, prefix) = if at.get(1).is_some() { (part(1), part(2).to_owned(), "") } else { ("", format!("{}{}", part(3), part(4)), "http://") };
    // A domain that starts with a mark, as in "http://.a", is none.
    if domain.starts_with(['.', '-', '_']) || !is_domain(&domain) {
        return None;
    }
    let (address, rest) = split_url(&format!("{domain}{}", part(5)));
    Some(Found { url: format!("{prefix}{protocol}{address}"), words: format!("{protocol}{address}"), rest })
}

fn local_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '-' | '.')
}

fn mail_label(label: &str) -> bool {
    !label.ends_with(|c: char| c.is_ascii_digit() || c == '-' || c == '_')
}

fn xmpp(before: &str, at: &Captures<'_>, after: &str) -> Option<Found> {
    if before.ends_with(|c| local_char(c) || c == '@') || !mail_label(&at[2]) {
        return None;
    }
    if at.get(3).is_some_and(|resource| !resource.as_str().ends_with(|c: char| c.is_ascii_alphabetic()) || after.starts_with('@')) {
        return None;
    }
    Some(Found { url: at[0].to_owned(), words: at[0].to_owned(), rest: String::new() })
}

fn mailto(before: &str, at: &Captures<'_>, _: &str) -> Option<Found> {
    if before.ends_with(|c| local_char(c) || c == '@') || !mail_label(&at[2]) {
        return None;
    }
    Some(Found { url: at[0].to_owned(), words: at[0].to_owned(), rest: String::new() })
}

fn email(before: &str, at: &Captures<'_>, _: &str) -> Option<Found> {
    // After `mailto:` or `xmpp:` the address was the business of the two patterns before.
    let schemed = ["mailto:", "xmpp:"]
        .iter()
        .any(|scheme| before.strip_suffix(scheme).is_some_and(|head| !head.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '@')));
    if before.ends_with(local_char) || schemed || !mail_label(&at[2]) {
        return None;
    }
    Some(Found { url: format!("mailto:{}", &at[0]), words: at[0].to_owned(), rest: String::new() })
}

/// A text with the addresses in it as links.
pub(super) fn autolink(text: &str) -> Vec<Piece> {
    static PATTERNS: LazyLock<[(Regex, Read); 4]> = LazyLock::new(|| {
        let address = r"([0-9A-Za-z_+.-]+)@([0-9A-Za-z_-]+(?:\.[0-9A-Za-z_-]+)+)";
        [
            (rx::js(r"(?i)(?:(https?://)([0-9a-z_-]*\.[0-9a-z_.-]*)|(www)(\.[0-9a-z_.-]*))([^\t\n\r ]*)"), web as Read),
            (rx::js(&format!(r"xmpp:{address}(/(?:[0-9A-Za-z_/-]|\.[0-9A-Za-z])*)?")), xmpp as Read),
            (rx::js(&format!("mailto:{address}")), mailto as Read),
            (rx::js(address), email as Read),
        ]
    });
    // Nothing to find in words without either mark, which is most of them.
    if !text.contains(['.', '@']) {
        return vec![Piece::Text(text.to_owned())];
    }
    let mut now = vec![Piece::Text(text.to_owned())];
    for (pattern, read) in PATTERNS.iter() {
        let mut next = Vec::with_capacity(now.len());
        for piece in now {
            match piece {
                Piece::Text(text) => pieces(text, pattern, *read, &mut next),
                link => next.push(link),
            }
        }
        now = next;
    }
    now
}
