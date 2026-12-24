//! A reply in each channel's own markdown, cut to fit one message.
//!
//! Follows desktop/desktop/channels/format.mjs. Every pattern is written for JavaScript's rules:
//! its white space, its line ends, and `\w` as ASCII only.

use std::sync::LazyLock;

use bk_base::{Value, js};
use fancy_regex::{Captures, Regex};

/// What JavaScript's `\s` is, for inside a class.
const SPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
/// The characters a JavaScript `.` does not match.
const LINE_END: &str = "\n\r\u{2028}\u{2029}";

fn regex(pattern: String) -> Regex {
    Regex::new(&pattern).expect("a fixed pattern")
}

/// A start of a line, as JavaScript's `^` with the `m` flag.
fn line_start() -> String {
    format!("(?:^|(?<=[{LINE_END}]))")
}

static FENCE_PLAIN: LazyLock<Regex> = LazyLock::new(|| regex("```[^\n]*\n((?s:.)*?)```".into()));
static CODE_PLAIN: LazyLock<Regex> = LazyLock::new(|| regex("`([^`]+)`".into()));
static LINK: LazyLock<Regex> = LazyLock::new(|| regex(format!(r"\[([^\]]+)\]\((https?://[^){SPACE}]+)\)")));
static BOLD: LazyLock<Regex> = LazyLock::new(|| regex(r"\*\*([^*]+)\*\*".into()));
static UNDERSCORE: LazyLock<Regex> = LazyLock::new(|| regex(r"__([^_]+)__".into()));
static STRIKE: LazyLock<Regex> = LazyLock::new(|| regex(r"~~([^~]+)~~".into()));
static HEADER_BARE: LazyLock<Regex> = LazyLock::new(|| regex(format!("{}#{{1,6}}[{SPACE}]+", line_start())));
static HEADER_LINE: LazyLock<Regex> = LazyLock::new(|| regex(format!("{}#{{1,6}}[{SPACE}]+([^{LINE_END}]+)(?=[{LINE_END}]|$)", line_start())));
static SLACK_BLOCK: LazyLock<Regex> = LazyLock::new(|| regex("(```(?s:.)*?```)".into()));
static SLACK_INLINE: LazyLock<Regex> = LazyLock::new(|| regex("(`[^`]+`)".into()));
static TELEGRAM_BLOCK: LazyLock<Regex> = LazyLock::new(|| regex("(```[^\n]*\n(?s:.)*?```)".into()));
static TELEGRAM_FENCE: LazyLock<Regex> = LazyLock::new(|| regex("^```[^\n]*\n((?s:.)*?)```$".into()));
static TELEGRAM_INLINE: LazyLock<Regex> = LazyLock::new(|| regex("(`[^`\n]+`)".into()));
static TELEGRAM_BOLD: LazyLock<Regex> = LazyLock::new(|| regex(r"\*\*([^*\n]+)\*\*".into()));
static TELEGRAM_UNDERSCORE: LazyLock<Regex> = LazyLock::new(|| regex(r"__([^_\n]+)__".into()));
static TELEGRAM_STRIKE: LazyLock<Regex> = LazyLock::new(|| regex(r"~~([^~\n]+)~~".into()));
static TELEGRAM_ITALIC: LazyLock<Regex> = LazyLock::new(|| regex(r"(^|[^*0-9A-Za-z_])\*([^*\n]+)\*(?!\*)".into()));
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| regex("\u{0}LINK([0-9]+)\u{0}".into()));

fn group<'a>(caps: &Captures<'a>, at: usize) -> &'a str {
    caps.get(at).map_or("", |found| found.as_str())
}

/// `text.replace(regex, make)` for every match.
fn replace_with(text: &str, regex: &Regex, mut make: impl FnMut(&Captures<'_>) -> String) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for caps in regex.captures_iter(text).flatten() {
        let Some(whole) = caps.get(0) else { continue };
        out.push_str(&text[last..whole.start()]);
        out.push_str(&make(&caps));
        last = whole.end();
    }
    out.push_str(&text[last..]);
    out
}

/// `text.split(/(pattern)/g)` for a pattern with one group: the text between matches and the matches, alternately.
fn split_keeping(text: &str, regex: &Regex) -> Vec<String> {
    let mut parts = Vec::new();
    let mut last = 0;
    for caps in regex.captures_iter(text).flatten() {
        let Some(whole) = caps.get(0) else { continue };
        parts.push(text[last..whole.start()].to_owned());
        parts.push(group(&caps, 1).to_owned());
        last = whole.end();
    }
    parts.push(text[last..].to_owned());
    parts
}

/// Escapes what Telegram's HTML mode reads as markup.
fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Standard markdown in a channel's own flavor: "slack_mrkdwn", "telegram_html",
/// "discord_markdown" (and "markdown") or "plain". Text of another flavor is returned as it is.
pub fn format_for_channel(markdown: &str, flavor: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n");
    let input = js::trim(&normalized);
    if input.is_empty() {
        return String::new();
    }
    match flavor {
        "discord_markdown" | "markdown" => input.to_owned(),
        "plain" => plain(input),
        "slack_mrkdwn" => slack(input),
        "telegram_html" => telegram(input),
        _ => input.to_owned(),
    }
}

fn plain(input: &str) -> String {
    let text = replace_with(input, &FENCE_PLAIN, |caps| js::trim(group(caps, 1)).to_owned());
    let text = replace_with(&text, &CODE_PLAIN, |caps| group(caps, 1).to_owned());
    let text = replace_with(&text, &LINK, |caps| format!("{} ({})", group(caps, 1), group(caps, 2)));
    let text = replace_with(&text, &BOLD, |caps| group(caps, 1).to_owned());
    let text = replace_with(&text, &UNDERSCORE, |caps| group(caps, 1).to_owned());
    let text = replace_with(&text, &STRIKE, |caps| group(caps, 1).to_owned());
    replace_with(&text, &HEADER_BARE, |_| String::new())
}

fn slack(input: &str) -> String {
    split_keeping(input, &SLACK_BLOCK)
        .iter()
        .map(|part| {
            if part.starts_with("```") && part.ends_with("```") {
                return part.clone();
            }
            split_keeping(part, &SLACK_INLINE)
                .iter()
                .map(|seg| {
                    if seg.starts_with('`') && seg.ends_with('`') {
                        return seg.clone();
                    }
                    let seg = replace_with(seg, &LINK, |caps| format!("<{}|{}>", group(caps, 2), group(caps, 1)));
                    let seg = replace_with(&seg, &HEADER_LINE, |caps| format!("*{}*", group(caps, 1)));
                    let seg = replace_with(&seg, &BOLD, |caps| format!("*{}*", group(caps, 1)));
                    let seg = replace_with(&seg, &UNDERSCORE, |caps| format!("*{}*", group(caps, 1)));
                    replace_with(&seg, &STRIKE, |caps| format!("~{}~", group(caps, 1)))
                })
                .collect::<String>()
        })
        .collect()
}

fn telegram(input: &str) -> String {
    split_keeping(input, &TELEGRAM_BLOCK)
        .iter()
        .map(|part| {
            if let Ok(Some(fence)) = TELEGRAM_FENCE.captures(part) {
                let code = group(&fence, 1);
                return format!("<pre>{}</pre>", escape_html(code.strip_suffix('\n').unwrap_or(code)));
            }
            split_keeping(part, &TELEGRAM_INLINE).iter().map(|seg| telegram_inline(seg)).collect::<String>()
        })
        .collect()
}

fn telegram_inline(seg: &str) -> String {
    if seg.starts_with('`') && seg.ends_with('`') {
        let inner = if seg.len() >= 2 { &seg[1..seg.len() - 1] } else { "" };
        return format!("<code>{}</code>", escape_html(inner));
    }
    let mut links: Vec<(String, String)> = Vec::new();
    let held = replace_with(seg, &LINK, |caps| {
        links.push((group(caps, 1).to_owned(), group(caps, 2).to_owned()));
        format!("\u{0}LINK{}\u{0}", links.len() - 1)
    });
    let text = escape_html(&held);
    let text = replace_with(&text, &HEADER_LINE, |caps| format!("<b>{}</b>", group(caps, 1)));
    let text = replace_with(&text, &TELEGRAM_BOLD, |caps| format!("<b>{}</b>", group(caps, 1)));
    let text = replace_with(&text, &TELEGRAM_UNDERSCORE, |caps| format!("<b>{}</b>", group(caps, 1)));
    let text = replace_with(&text, &TELEGRAM_STRIKE, |caps| format!("<s>{}</s>", group(caps, 1)));
    let text = replace_with(&text, &TELEGRAM_ITALIC, |caps| format!("{}<i>{}</i>", group(caps, 1), group(caps, 2)));
    replace_with(&text, &PLACEHOLDER, |caps| match group(caps, 1).parse::<usize>().ok().and_then(|at| links.get(at)) {
        Some((label, url)) => format!("<a href=\"{}\">{}</a>", url.replace('"', "&quot;"), escape_html(label)),
        None => group(caps, 0).to_owned(),
    })
}

/// The position of the last place `needle` starts in `text`, in UTF-16 units.
fn last_index_of(text: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.len() > text.len() {
        return None;
    }
    (0..=text.len() - needle.len()).rev().find(|&at| &text[at..at + needle.len()] == needle)
}

fn is_space_unit(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(js::is_space)
}

fn trim_end_units(text: &[u16]) -> &[u16] {
    let end = text.iter().rposition(|&unit| !is_space_unit(unit)).map_or(0, |at| at + 1);
    &text[..end]
}

fn trim_start_units(text: &[u16]) -> &[u16] {
    let start = text.iter().position(|&unit| !is_space_unit(unit)).unwrap_or(text.len());
    &text[start..]
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// How many times "```" is in a text, not counting overlaps.
fn count_fences(text: &[u16]) -> usize {
    let fence = units("```");
    let (mut count, mut at) = (0, 0);
    while at + 3 <= text.len() {
        if text[at..at + 3] == fence[..] {
            count += 1;
            at += 3;
        } else {
            at += 1;
        }
    }
    count
}

fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// The limit a channel's `maxLength` gives: not under 64, and 2000 when it says nothing.
pub fn limit_of(max_length: &Value) -> usize {
    let n = js::to_number(max_length);
    let n = if n.is_nan() || n == 0.0 { 2000.0 } else { n };
    n.max(64.0).floor().min(1.0e9) as usize
}

/// Splits text into chunks of at most `limit` UTF-16 units. A cut falls on a paragraph, a line or
/// a space when there is one late enough, else anywhere. A code fence cut in two is closed in the
/// first chunk and opened again in the next.
pub fn split_message(text: &str, limit: usize) -> Vec<String> {
    let limit = limit.max(64);
    let clean = js::trim(text);
    if clean.is_empty() {
        return Vec::new();
    }
    if js::len(clean) <= limit {
        return vec![clean.to_owned()];
    }
    let mut chunks = Vec::new();
    let mut remaining = units(clean);
    let (paragraph, newline, space, fence) = (units("\n\n"), units("\n"), units(" "), units("```"));
    let late = (limit as f64 * 0.4).floor() as usize;
    let later = (limit as f64 * 0.3).floor() as usize;
    // The JavaScript loops for ever (and fills the memory) on a fence followed by a long word with no
    // space: every round puts back as much as it took. A state seen twice is that loop.
    let mut seen = std::collections::HashSet::new();
    while remaining.len() > limit {
        let looping = !seen.insert(fingerprint(&remaining));
        let window = &remaining[..limit];
        let mut cut = None;
        if let Some(at) = last_index_of(window, &paragraph).filter(|&at| at >= late) {
            cut = Some(at);
        }
        if cut.is_none()
            && let Some(at) = last_index_of(window, &newline).filter(|&at| at >= late)
        {
            cut = Some(at);
        }
        if cut.is_none()
            && let Some(at) = last_index_of(window, &space).filter(|&at| at >= late)
        {
            cut = Some(at);
        }
        let mut cut = cut.filter(|&at| at > 0).unwrap_or(limit);
        let mut piece = trim_end_units(&remaining[..cut]).to_vec();
        let mut rest = trim_start_units(&remaining[cut..]).to_vec();

        // Balance code fences across the split while respecting the limit.
        let mut fences = count_fences(&piece);
        if fences % 2 == 1 {
            if piece.len() + 4 > limit {
                let safer = &remaining[..limit.saturating_sub(4).max(1)];
                cut = match last_index_of(safer, &newline) {
                    Some(at) if at >= later => at,
                    _ => safer.len(),
                };
                piece = trim_end_units(&remaining[..cut]).to_vec();
                rest = trim_start_units(&remaining[cut..]).to_vec();
                fences = count_fences(&piece);
            }
            if fences % 2 == 1 && piece.len() + 4 <= limit {
                let last = last_index_of(&piece, &fence).unwrap_or(0);
                let lang: Vec<u16> = piece[last + 3..].iter().copied().take_while(|&unit| is_language_unit(unit)).filter(|_| !looping).collect();
                piece.extend(units("\n```"));
                let mut next = fence.clone();
                next.extend(lang);
                next.push(u16::from(b'\n'));
                next.extend(rest);
                rest = next;
            }
        }
        if !piece.is_empty() {
            chunks.push(text_of(&piece));
        }
        remaining = rest;
    }
    if !remaining.is_empty() {
        chunks.push(text_of(&remaining));
    }
    chunks
}

fn fingerprint(text: &[u16]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

fn is_language_unit(unit: u16) -> bool {
    u8::try_from(unit).is_ok_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A reply formatted for a channel and split to fit its `maxLength`. `markdown` is the channel's
/// flavor ("plain" when it says nothing).
pub fn prepare_outbound_chunks(text: &str, markdown: Option<&str>, max_length: &Value) -> Vec<String> {
    let flavor = markdown.filter(|flavor| !flavor.is_empty()).unwrap_or("plain");
    split_message(&format_for_channel(text, flavor), limit_of(max_length))
}
