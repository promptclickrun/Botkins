//! A pull request as a Markdown link in a message (`pr-reference.ts`).

use std::sync::LazyLock;

use regex::Regex;

/// A Markdown link in the message itself, so every harness receives the same reference.
pub fn pull_reference(number: u64, title: &str, url: &str) -> String {
    let label: String = format!("#{number} {title}").chars().flat_map(|c| if matches!(c, '[' | ']' | '\\') { vec!['\\', c] } else { vec![c] }).collect();
    format!("[{label}]({url})")
}

/// A picked link still in a draft: its address and its label.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftPull {
    pub url: String,
    pub label: String,
}

static LINK: LazyLock<Regex> = LazyLock::new(|| {
    // `https://github.com/…/pull/N` in any case, as the JavaScript's `i` flag has it, and `\w` as ASCII.
    Regex::new(r"\[(#[0-9]+ (?:\\[^\n\r\x{2028}\x{2029}]|[^\]\\\n])+)\]\(([Hh][Tt][Tt][Pp][Ss]://[Gg][Ii][Tt][Hh][Uu][Bb]\.[Cc][Oo][Mm]/[0-9A-Za-z_-]+/[0-9A-Za-z_.-]+/[Pp][Uu][Ll][Ll]/[1-9][0-9]*)\)")
        .expect("a valid pattern")
});

/// The picked links still present in a draft, each address once, in the order they first appear.
pub fn draft_pulls(text: &str) -> Vec<DraftPull> {
    let mut links: Vec<DraftPull> = Vec::new();
    for found in LINK.captures_iter(text) {
        let url = found[2].to_owned();
        let label = unescape(&found[1]);
        match links.iter_mut().find(|known| known.url == url) {
            Some(known) => known.label = label,
            None => links.push(DraftPull { url, label }),
        }
    }
    links
}

/// `replace(/\\([[\]\\])/g, "$1")`.
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\'
            && let Some(next) = chars.peek().copied()
            && matches!(next, '[' | ']' | '\\')
        {
            out.push(next);
            chars.next();
        } else {
            out.push(c);
        }
    }
    out
}
