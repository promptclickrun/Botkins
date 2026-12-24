//! The wiki's HTML and PDF export as one self-contained document: a title, the date, a contents list,
//! then each page as its own section. Follows the window's own layout (`desktop/src/wikiExportDoc.tsx`),
//! which the JavaScript host lays a phone's export out with. It has to give the same document, down to
//! how React writes it: `tests/document.rs` compares the two.
//!
//! No scripts, and nothing loads from anywhere: the styles are inline and images show as their
//! description. Raw HTML in a page shows as its text.

mod autolink;
mod highlight;
mod html;
mod markdown;
mod tables;

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Json, Value, now_ms, time};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use self::html::{Node, attr, escape};
use crate::{exports::WikiLayout, rx};

/// The styles of the document (`STYLE`).
const STYLE: &str = include_str!("document/style.css");

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/// The layout of a wiki export that every host has.
pub struct WikiDocument;

impl WikiLayout for WikiDocument {
    fn document(&self, title: &str, pages: &[Value]) -> String {
        document_at(title, pages, now_ms(), None)
    }
}

/// The exported pages by their paths, whatever the letter case (`pageLookup`).
struct Lookup(HashMap<String, String>);

impl Lookup {
    fn key(path: &str) -> String {
        path.nfc().collect::<String>().to_lowercase()
    }

    fn new(pages: &[Value]) -> Self {
        Self(pages.iter().filter_map(|page| page.text("path")).map(|path| (Self::key(path), path.to_owned())).collect())
    }

    fn find(&self, path: &str) -> Option<&str> {
        self.0.get(&Self::key(path)).map(String::as_str)
    }
}

/// A page's place in the document (`anchorOf`).
fn anchor_of(path: &str) -> String {
    let stem = match path.len().checked_sub(3).and_then(|at| path.get(at..).map(|end| (at, end))) {
        Some((at, end)) if end.eq_ignore_ascii_case(".md") => &path[..at],
        _ => path,
    };
    let mut name = String::from("page-");
    let words = stem.split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| !word.is_empty());
    for (i, word) in words.enumerate() {
        if i > 0 {
            name.push('-');
        }
        name.push_str(&word.to_ascii_lowercase());
    }
    name
}

/// The document of an export made at `at` (milliseconds), dated in `zone`, or this computer's.
pub fn document_at(title: &str, pages: &[Value], at: i64, zone: Option<&str>) -> String {
    static HEADING: LazyLock<Regex> = LazyLock::new(|| rx::js(r"^@s*#@s+@S"));
    let lookup = Lookup::new(pages);
    let date = time::in_zone(at, zone);
    let month = MONTHS[usize::try_from(date.month()).unwrap_or(1).clamp(1, 12) - 1];
    let count = if pages.len() == 1 { "1 page".to_owned() } else { format!("{} pages", pages.len()) };
    let title = escape(title);
    let mut out = format!(
        concat!(
            "<!doctype html>\n<html lang=\"en\"><head><meta charSet=\"utf-8\"/>",
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"/>",
            "<meta name=\"generator\" content=\"Botkins\"/><title>{title}</title><style>{style}</style></head>",
            "<body><header class=\"cover\"><p class=\"doc-kicker\">Wiki export</p><h1 class=\"doc-title\">{title}</h1>",
            "<p class=\"doc-meta\">Exported from the Botkins wiki on {month} {day}, {year} · {count}</p>",
            "<nav class=\"toc\" aria-label=\"Contents\"><h2>Contents</h2><ol>",
        ),
        title = title,
        style = STYLE,
        month = month,
        day = date.day(),
        year = date.year(),
        count = count,
    );
    for page in pages {
        let text = |name| page.text(name).unwrap_or_default();
        let link = Node::element("a", vec![attr("href", format!("#{}", anchor_of(text("path"))))], vec![Node::text(text("title"))]);
        Node::element("li", Vec::new(), vec![link, Node::element("span", Vec::new(), vec![Node::text(text("section"))])]).write(&mut out);
    }
    out.push_str("</ol></nav></header><main>");
    for (i, page) in pages.iter().enumerate() {
        let text = |name| page.text(name).unwrap_or_default();
        let content = text("content");
        let mut children = vec![Node::element("p", vec![attr("class", "page-section")], vec![Node::text(text("section"))])];
        if !HEADING.is_match(content) {
            children.push(Node::element("h1", Vec::new(), vec![Node::text(text("title"))]));
        }
        children.extend(markdown::body(content, text("path"), &lookup, &format!("p{}-", i + 1)));
        let attrs = vec![attr("class", "page"), attr("id", anchor_of(text("path"))), attr("aria-label", text("title"))];
        Node::element("section", attrs, children).write(&mut out);
    }
    out.push_str("</main></body></html>");
    out
}
