//! What a wiki page's text says: its title and summary, its links, and links written the way the
//! files see them. Follows the top of desktop/desktop/wiki.mjs.

use std::sync::LazyLock;

use bk_base::js;
use regex::{Captures, Regex};
use unicode_normalization::UnicodeNormalization;

use crate::{
    posix,
    rx::{self, pattern},
};

/// `text.slice(0, max - 1).replace(/\s+\S*$/, "") + "…"` when the text is longer than `max`.
pub fn clip(text: &str, max: usize) -> String {
    if js::len(text) <= max {
        return text.to_owned();
    }
    let head = js::head(text, max.saturating_sub(1));
    // From the start of the last run of white space: only whole words are kept.
    let kept = match head.rfind(js::is_space) {
        Some(last) => head[..last].trim_end_matches(js::is_space),
        None => head,
    };
    format!("{kept}…")
}

/// Macs and Windows treat "Acme.md" and "acme.md" as one file, so paths are compared without case.
pub fn fold(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase()
}

/// A file name as words: "web-site_plan.md" is "Web site plan".
pub fn humanize(name: &str) -> String {
    pattern!(EXTENSION, r"(?i)\.md$");
    pattern!(DASHES, r"[-_]+");
    let words = js::trim(&DASHES.replace_all(&EXTENSION.replace(name, ""), " ")).to_owned();
    match words.chars().next() {
        Some(first) => first.to_uppercase().chain(words.chars().skip(1)).collect(),
        None => name.to_owned(),
    }
}

/// A path as a Markdown link target. One with spaces or parentheses is written in angle brackets.
pub fn dest(path: &str) -> String {
    pattern!(ODD, r"[@in()<>]");
    if ODD.is_match(path) { format!("<{path}>") } else { path.to_owned() }
}

/// Applies `change` to the text outside fenced code blocks.
pub fn outside_code(text: &str, mut change: impl FnMut(&str) -> String) -> String {
    pattern!(FENCE, r"^@s{0,3}(`{3,}|~{3,})");
    let mut out: Vec<String> = Vec::new();
    let mut buffer: Vec<&str> = Vec::new();
    let mut fence: Option<String> = None;
    let mut flush = |buffer: &mut Vec<&str>, out: &mut Vec<String>| {
        if !buffer.is_empty() {
            out.push(change(&buffer.join("\n")));
        }
        buffer.clear();
    };
    for line in text.split('\n') {
        let mark = FENCE.captures(line).map(|found| found[1].to_owned());
        if let Some(open) = &fence {
            out.push(line.to_owned());
            if let Some(mark) = mark
                && mark.chars().next() == open.chars().next()
                && mark.len() >= open.len()
                && js::trim(js::slice(js::trim(line), mark.len(), usize::MAX)).is_empty()
            {
                fence = None;
            }
        } else if let Some(mark) = mark {
            flush(&mut buffer, &mut out);
            fence = Some(mark);
            out.push(line.to_owned());
        } else {
            buffer.push(line);
        }
    }
    flush(&mut buffer, &mut out);
    out.join("\n")
}

// `(!?)[label](target "title")`: the label may hold escapes, the target may be in angle brackets.
pattern!(LINK, r#"(!?)\[((?:[^\]\[\n\\]|\\@.)*)\]\(@s*(<[^>\n]*>|[^)@in]+)((?:@s+(?:"[^"\n]*"|'[^'\n]*'))?@s*)\)"#);
pattern!(WIKILINK, r"\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\]");
pattern!(DEFINITION, r"(?m)^ {0,3}\[([^\]\n]+)\]:@s*<?([^@in>]+)>?");

/// Whether a link target leaves the wiki (an address, an anchor).
pub fn external(target: &str) -> bool {
    pattern!(SCHEME, r"(?i)^[a-z][a-z0-9+.-]*:");
    SCHEME.is_match(target) || target.starts_with('#') || target.starts_with("//")
}

/// A link target without its angle brackets.
pub fn bare(target: &str) -> &str {
    if target.starts_with('<') { target.get(1..target.len().saturating_sub(1)).unwrap_or("") } else { target }
}

/// What a page links to that may be another page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A path.
    Path { target: String, label: String },
    /// A "[[Name]]" left in a file edited outside Botkins.
    Name { name: String, label: String },
}

/// Every link of a page that may be another page. Reference definitions count too.
pub fn link_targets(content: &str) -> Vec<Target> {
    let mut found = Vec::new();
    outside_code(content, |text| {
        for link in LINK.captures_iter(text) {
            let target = bare(&link[3]);
            if link[1].is_empty() && !target.is_empty() && !external(target) {
                found.push(Target::Path { target: target.to_owned(), label: link[2].to_owned() });
            }
        }
        for definition in DEFINITION.captures_iter(text) {
            if !external(&definition[2]) {
                found.push(Target::Path { target: definition[2].to_owned(), label: definition[1].to_owned() });
            }
        }
        for wiki in WIKILINK.captures_iter(text) {
            let name = js::trim(&wiki[1]).to_owned();
            let label = js::trim(wiki.get(2).map_or(&wiki[1], |label| label.as_str())).to_owned();
            found.push(Target::Name { name, label });
        }
        text.to_owned()
    });
    found
}

/// A link from one page to another as the files see it: "../projects/website.md" or "./jo.md".
pub fn rel(from: &str, to: &str) -> String {
    let dir = posix::dirname(from);
    if dir == "." {
        return to.to_owned();
    }
    let path = posix::relative(&dir, to);
    if path.starts_with("..") { path } else { format!("./{path}") }
}

/// What the wiki lists of a page, for finding a page by name.
pub struct Titled<'a> {
    pub path: &'a str,
    pub title: &'a str,
}

/// A name as a page's file name: `slug`.
pub fn slug(value: &str) -> String {
    pattern!(OTHER, r"[^a-z0-9]+");
    let lower = value.to_lowercase();
    let dashed = OTHER.replace_all(&lower, "-");
    js::head(dashed.trim_matches('-'), 64).to_owned()
}

/// The page a "[[Name]]" means: by path, then by title, then by file name.
pub fn named<'a, 'b>(list: &'b [Titled<'a>], wanted: &str) -> Option<&'b Titled<'a>> {
    let strip = |text: String| text.strip_suffix(".md").map(str::to_owned).unwrap_or(text);
    let key = strip(fold(wanted));
    list.iter()
        .find(|page| strip(fold(page.path)) == key)
        .or_else(|| list.iter().find(|page| fold(page.title) == key))
        .or_else(|| list.iter().find(|page| strip(fold(&posix::basename(page.path))) == slug(wanted)))
}

/// Where a link points: the path as the wiki spells it, and whether the page is there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hit {
    pub path: String,
    pub exists: bool,
}

/// The page a link target means, seen from the page that holds it. A target that starts with "./"
/// or "../" is relative to the page's folder and one that starts with "/" is from the wiki root.
/// Any other is read from the wiki root first and then from the page's folder. `lookup` gives the
/// path as the wiki spells it.
pub fn resolve_target(from: &str, target: &str, lookup: &dyn Fn(&str) -> Option<String>) -> Option<Hit> {
    pattern!(DOTTED, r"^\.\.?/");
    pattern!(ENDING, r"(?i)\.[a-z0-9]{1,8}$");
    let before_anchor = target.split('#').next().unwrap_or("");
    let before_query = before_anchor.split('?').next().unwrap_or("");
    let decoded = decode_uri(before_query).unwrap_or_else(|| before_query.to_owned());
    let text = decoded.nfc().collect::<String>();
    if text.is_empty() {
        return None;
    }
    let rooted = text.starts_with('/');
    let dotted = DOTTED.is_match(&text);
    let text = text.trim_start_matches('/').to_owned();
    let with_md = |path: String| if ENDING.is_match(&path) { path } else { format!("{path}.md") };
    let mut options: Vec<String> = Vec::new();
    if !dotted {
        options.push(posix::normalize(&text));
    }
    if !rooted {
        options.push(posix::normalize(&posix::join(&posix::dirname(from), &text)));
    }
    let mut paths: Vec<String> = Vec::new();
    for path in options.into_iter().filter(|path| !path.is_empty() && !path.starts_with("..") && path != ".").map(with_md) {
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    for path in &paths {
        if let Some(hit) = lookup(path) {
            return Some(Hit { path: hit, exists: true });
        }
    }
    static MD: LazyLock<Regex> = LazyLock::new(|| rx::js(r"(?i)\.md$"));
    paths.into_iter().find(|path| MD.is_match(path)).map(|path| Hit { path, exists: false })
}

/// `decodeURI(text)`: percent escapes of reserved characters stay as they are.
fn decode_uri(text: &str) -> Option<String> {
    const RESERVED: &str = ";/?:@&=+$,#";
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'%' {
            out.push(bytes[at]);
            at += 1;
            continue;
        }
        let byte = |at: usize| -> Option<u8> {
            let hex = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
            u8::from_str_radix(hex, 16).ok()
        };
        let first = byte(at)?;
        if first < 0x80 {
            if RESERVED.as_bytes().contains(&first) {
                out.extend_from_slice(&bytes[at..at + 3]);
            } else {
                out.push(first);
            }
            at += 3;
            continue;
        }
        let length = match first {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => return None,
        };
        let mut piece = vec![first];
        for step in 1..length {
            if bytes.get(at + 3 * step) != Some(&b'%') {
                return None;
            }
            piece.push(byte(at + 3 * step)?);
        }
        std::str::from_utf8(&piece).ok()?;
        out.extend_from_slice(&piece);
        at += 3 * length;
    }
    String::from_utf8(out).ok()
}

/// The one-line `summary:` that a page's settings give, as it is meant to be read.
fn given_summary(settings: &str) -> &str {
    for line in settings.split(['\n', '\r', '\u{2028}', '\u{2029}']) {
        let Some(given) = line.strip_prefix("summary:") else { continue };
        let given = given.trim_matches([' ', '\t']);
        if given.is_empty() || given.starts_with(js::is_space) {
            continue;
        }
        let quoted = ['"', '\''].into_iter().find_map(|quote| given.strip_prefix(quote)?.strip_suffix(quote));
        let given = quoted.unwrap_or(given);
        // A sign for text on the lines below (>, |) is not the summary.
        let sign = given.strip_prefix(['>', '|']).is_some_and(|rest| rest.chars().all(|each| matches!(each, '-' | '+' | '0'..='9')));
        return if sign { "" } else { given };
    }
    ""
}

/// A page's title and one-line summary, from its text. The settings between --- lines at its top aren't text, but may hold
/// the summary.
pub fn describe(path: &str, content: &str) -> (String, String) {
    pattern!(SETTINGS, r"^\x{FEFF}?---\r?\n((?s:.*?))\r?\n---[ \t]*(?:\r?\n|\z)");
    pattern!(HEADING, r"^#@s+(@.+?)@s*#*$");
    pattern!(SKIP, r"^(#{1,6}@s|[-*+]@s*$|\||>|---+$|===+$|[0-9]+\.@s*$|\[\^)");
    pattern!(LEAD, r"^([-*+]|[0-9]+\.)@s+(\[[ xX]\]@s+)?");
    pattern!(IMAGE_OR_LINK, r"!?\[([^\]]*)\]\([^)]*\)");
    pattern!(MARKS, r"[*_`~]+");
    let mut title = String::new();
    let (mut summary, content) = match SETTINGS.captures(content) {
        Some(found) => (clip(given_summary(found.get(1).map_or("", |inside| inside.as_str())), 180), &content[found[0].len()..]),
        None => (String::new(), content),
    };
    outside_code(content, |text| {
        for line in text.split('\n') {
            let trimmed = js::trim(line);
            if title.is_empty()
                && let Some(heading) = HEADING.captures(trimmed)
            {
                title = js::trim(&heading[1]).to_owned();
                continue;
            }
            if !summary.is_empty() || trimmed.is_empty() || SKIP.is_match(trimmed) {
                continue;
            }
            let plain = LEAD.replace(trimmed, "");
            let plain = IMAGE_OR_LINK.replace_all(&plain, "$1");
            let plain = js::trim(&MARKS.replace_all(&plain, "")).to_owned();
            // A template's empty field ("Industry:") and its prompts (a line all in italics) say nothing about the page.
            if !plain.is_empty() && !empty_field(&plain) && !in_italics(trimmed) {
                summary = clip(&plain, 180);
            }
        }
        text.to_owned()
    });
    let title = if title.is_empty() { humanize(&posix::basename(path)) } else { title };
    (clip(&title, 120), summary)
}

/// `/^[^:]{1,40}:$/`.
fn empty_field(text: &str) -> bool {
    text.strip_suffix(':').is_some_and(|name| !name.contains(':') && (1..=40).contains(&js::len(name)))
}

/// `/^([*_])(?!\1).+\1$/`: a line all in italics.
fn in_italics(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let [first, second, .., last] = chars.as_slice() else { return false };
    matches!(first, '*' | '_') && second != first && last == first && chars.len() >= 3 && !text.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
}

/// A link written as `[label](target)`, with the brackets taken out of the label.
pub fn link(path: &str, title: Option<&str>) -> String {
    pattern!(BRACKETS, r"[\[\]]");
    let label = match title {
        Some(title) => title.to_owned(),
        None => humanize(&posix::basename(path)),
    };
    format!("[{}]({})", BRACKETS.replace_all(&label, ""), dest(path))
}

/// Replaces every link in `text` with `change`'s answer, as `String.replace` with the link pattern.
pub fn replace_links(text: &str, change: impl FnMut(&Captures) -> String) -> String {
    LINK.replace_all(text, change).into_owned()
}

/// "[[Acme]]" and "[[projects/website|the website]]" as `(whole, name, label)` for each, in order.
pub fn replace_wikilinks(text: &str, change: impl FnMut(&Captures) -> String) -> String {
    WIKILINK.replace_all(text, change).into_owned()
}
