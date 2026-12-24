//! Takes Markdown citation links out of text before it is spoken (reading aloud, Talk mode, live
//! voice, gadgets). Inline prose links such as "See [the docs](https://...)" stay; parenthetical
//! source citations, bracketed numeric footnotes and trailing citation pills are dropped.
//!
//! Follows link/voice-citations.mjs.

use std::sync::LazyLock;

use fancy_regex::Regex;

use crate::jsre::{re, replace_all, replace_with};

// One Markdown link: inline [label](url) (one level of balanced parens in the url) or reference
// [label][ref]. Never image syntax (![alt](url)).
const INLINE_LINK: &str = r#"(?<!!)\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)"#;
const REF_LINK: &str = r"(?<!!)\[[^\]\n]+\]\[[^\]\n]*\]";
const BARE_URL: &str = r"<?https?:\/\/[^\s<>()]+>?";
const CITATION_SEP: &str = r"[ \t]*(?:[,;·•|/]|[ \t]+(?:and|&)[ \t]+)[ \t]*";
const CITATION_LEAD: &str = r"(?:(?:via|source|sources|from|per|see)[ \t]*:?[ \t]+)?";
const DOUBLE_BRACKET_LINK: &str = r#"[ \t]*\[\[[^\]\n]+\]\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)"#;
const DOUBLE_BRACKET_REF: &str = r"[ \t]*\[\[[^\]\n]+\]\]\[[^\]\n]*\]";

fn any_link() -> String {
    format!("(?:{INLINE_LINK}|{REF_LINK})")
}

/// A Markdown link or a bare URL.
fn citation_item() -> String {
    format!("(?:{}|{BARE_URL})", any_link())
}

static PAREN_CITATION: LazyLock<Regex> = LazyLock::new(|| {
    let item = citation_item();
    re(&format!(r"(?<!\])[ \t]*\(\s*{CITATION_LEAD}{item}(?:{CITATION_SEP}{item})*\s*\)"), "gi")
});
static BRACKETED_LINK_CITATION: LazyLock<Regex> = LazyLock::new(|| {
    let link = any_link();
    re(&format!(r"(?:{DOUBLE_BRACKET_LINK}|{DOUBLE_BRACKET_REF}|[ \t]*\[\s*{link}(?:{CITATION_SEP}{link})*\s*\])"), "gi")
});
static NUMERIC_LINK_CITATION: LazyLock<Regex> = LazyLock::new(|| re(r"[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\((?:[^()\s]|\([^()\s]*\))+\)", "g"));
static NUMERIC_REF_CITATION: LazyLock<Regex> = LazyLock::new(|| re(r"[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\[[^\]\n]*\]", "g"));
static PLAIN_NUMERIC_CITATION: LazyLock<Regex> = LazyLock::new(|| re(r"(?<=\S)[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\](?![(\[:])", "g"));
static TRAILING_PUNCT_CITATIONS: LazyLock<Regex> = LazyLock::new(|| {
    let link = any_link();
    re(&format!(r#"([.!?…]["'”’]?)(?:[ \t]+{link})+(?=[ \t]*(?:\n|$))"#), "g")
});
static SPACE_BEFORE_PUNCTUATION: LazyLock<Regex> = LazyLock::new(|| re(r"[ \t]+([,.;:!?])", "g"));
static FENCE: LazyLock<Regex> = LazyLock::new(|| re(r"(^|\n)([ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$))", "g"));
static FENCE_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"\u0000FENCE(\d+)\u0000", "g"));

/// Strips citation links from Markdown before it is read aloud or handed to a live voice model,
/// keeping inline prose links and non-citation parenthetical remarks intact.
pub fn strip_citation_links(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    // Fenced code blocks stay untouched, so code syntax like `([a](b))` is never altered.
    let mut fences: Vec<String> = Vec::new();
    let mut text = replace_with(&FENCE, markdown, |caps| {
        let token = format!("\u{0}FENCE{}\u{0}", fences.len());
        fences.push(caps.get(2).map_or_else(String::new, |block| block.as_str().to_owned()));
        format!("{}{token}", caps.get(1).map_or("", |lead| lead.as_str()))
    });
    for pattern in [&PAREN_CITATION, &BRACKETED_LINK_CITATION, &NUMERIC_LINK_CITATION, &NUMERIC_REF_CITATION, &PLAIN_NUMERIC_CITATION] {
        text = replace_all(pattern, &text, "");
    }
    text = replace_with(&TRAILING_PUNCT_CITATIONS, &text, |caps| caps.get(1).map_or_else(String::new, |punct| punct.as_str().to_owned()));
    // The space left before punctuation after a citation went: "yet ." becomes "yet.".
    text = replace_with(&SPACE_BEFORE_PUNCTUATION, &text, |caps| caps.get(1).map_or_else(String::new, |punct| punct.as_str().to_owned()));
    if !fences.is_empty() {
        text = replace_with(&FENCE_TOKEN, &text, |caps| {
            caps.get(1).and_then(|index| index.as_str().parse::<usize>().ok()).and_then(|index| fences.get(index)).cloned().unwrap_or_default()
        });
    }
    text
}
