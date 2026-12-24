//! A page's Markdown as the window draws it for an export. The parser is `markdown`, the Rust twin of
//! the app's `micromark`, so the tree is the one the app's plugins see; what follows is what they make
//! of it: `remarkCallouts` (`RichText.tsx`), `mdast-util-to-hast` with a prefix for each page's
//! footnotes, the code colors, and the export's own links, images and quotes (`wikiExportDoc.tsx`).

use std::{collections::HashMap, sync::LazyLock};

use bk_base::js;
use markdown::{
    ParseOptions,
    mdast::{self, AlignKind, Node as Md},
    unist::Position,
};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use super::{
    Lookup, anchor_of,
    autolink::{Piece, autolink},
    highlight,
    html::{Node, attr},
    tables,
};
use crate::{posix, rx};

/// What one node became. A hard break becomes two, which nothing trims.
enum Made {
    Nothing,
    One(Node),
    /// Words in pieces: a text cut up by the links found in it, or a link's words without the link.
    Many(Vec<Node>),
    Break,
}

/// One page as it is turned into HTML.
struct Page<'a> {
    /// The page's own text, to see how a link was written.
    source: &'a str,
    from: &'a str,
    lookup: &'a Lookup,
    /// True among the words of a link.
    linked: bool,
    /// What this page's footnote ids start with, so two pages don't collide.
    prefix: &'a str,
    definitions: HashMap<String, &'a str>,
    footnotes: HashMap<String, &'a mdast::FootnoteDefinition>,
    /// Footnotes in the order they are first called, and how often each is.
    order: Vec<String>,
    calls: HashMap<String, usize>,
}

/// The elements of a page's text.
pub(super) fn body(content: &str, from: &str, lookup: &Lookup, prefix: &str) -> Vec<Node> {
    // One tilde is everyday writing: only two strike text out.
    let options = ParseOptions { gfm_strikethrough_single_tilde: false, ..ParseOptions::gfm() };
    // Only MDX, which is not on, can fail to parse.
    let Ok(mut tree) = markdown::to_mdast(content, &options) else { return vec![Node::text(content)] };
    let patched = tables::with_pipes(content, &tree);
    let content = patched.as_deref().unwrap_or(content);
    if patched.is_some()
        && let Ok(again) = markdown::to_mdast(content, &options)
    {
        tree = again;
    }
    let mut page = Page {
        source: content,
        from,
        lookup,
        linked: false,
        prefix,
        definitions: HashMap::new(),
        footnotes: HashMap::new(),
        order: Vec::new(),
        calls: HashMap::new(),
    };
    page.collect(&tree);
    let children = tree.children().map(Vec::as_slice).unwrap_or_default();
    let mut out = wrap(page.all(children), false);
    if let Some(notes) = page.footer() {
        out.push(Node::text("\n"));
        out.push(notes);
    }
    out
}

/// A line end between each node, and around them when `loose`.
fn wrap(nodes: Vec<Node>, loose: bool) -> Vec<Node> {
    let mut out = Vec::with_capacity(nodes.len() * 2 + 1);
    if loose {
        out.push(Node::text("\n"));
    }
    let any = !nodes.is_empty();
    for (i, node) in nodes.into_iter().enumerate() {
        if i > 0 {
            out.push(Node::text("\n"));
        }
        out.push(node);
    }
    if loose && any {
        out.push(Node::text("\n"));
    }
    out
}

fn element(tag: &'static str, children: Vec<Node>) -> Node {
    Node::element(tag, Vec::new(), children)
}

fn is_tag(node: &Node, name: &str) -> bool {
    matches!(node, Node::Element { tag, .. } if *tag == name)
}

fn after_break(children: &[Md], at: usize) -> bool {
    at > 0 && matches!(children[at - 1], Md::Break(_))
}

/// Spaces and tabs a hard break leaves at the start of what follows it.
fn trim_after_break(node: &mut Node) {
    let text = match node {
        Node::Text(text) => Some(text),
        Node::Element { children, .. } => match children.first_mut() {
            Some(Node::Text(text)) => Some(text),
            _ => None,
        },
        Node::Raw(_) => None,
    };
    if let Some(text) = text {
        let spaces = text.len() - text.trim_start_matches([' ', '\t']).len();
        text.drain(..spaces);
    }
}

/// Text without the spaces and tabs around its line ends (`trim-lines`).
fn trim_lines(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    let mut first = true;
    loop {
        let end = rest.find(['\r', '\n']);
        let mut line = &rest[..end.unwrap_or(rest.len())];
        if !first {
            line = line.trim_start_matches([' ', '\t']);
        }
        let Some(end) = end else {
            out.push_str(line);
            return out;
        };
        out.push_str(line.trim_end_matches([' ', '\t']));
        let length = if rest[end..].starts_with("\r\n") { 2 } else { 1 };
        out.push_str(&rest[end..end + length]);
        rest = &rest[end + length..];
        first = false;
    }
}

/// A web address as `micromark-util-sanitize-uri` writes it: what a URL can't hold is percent encoded.
fn normalize_uri(url: &str) -> String {
    let bytes = url.as_bytes();
    let mut out = String::with_capacity(url.len());
    for (at, &byte) in bytes.iter().enumerate() {
        let escaped = byte == b'%' && bytes.get(at + 1..at + 3).is_some_and(|next| next.iter().all(u8::is_ascii_alphanumeric));
        if escaped || matches!(byte, b'!' | b'#' | b'$' | b'&'..=b';' | b'=' | b'?'..=b'Z' | b'_' | b'a'..=b'z' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The address, or nothing when its protocol could run something (`defaultUrlTransform`).
fn safe_url(url: String) -> String {
    let Some(colon) = url.find(':') else { return url };
    let relative = ['/', '?', '#'].iter().any(|&mark| url.find(mark).is_some_and(|at| colon > at));
    if relative || ["http", "https", "irc", "ircs", "mailto", "xmpp"].iter().any(|safe| url[..colon].eq_ignore_ascii_case(safe)) { url } else { String::new() }
}

fn is_web(url: &str) -> bool {
    ["http:", "https:", "mailto:"].iter().any(|start| url.get(..start.len()).is_some_and(|head| head.eq_ignore_ascii_case(start)))
}

/// `decodeURI(text)`, which leaves the escapes of reserved characters, or nothing when it throws.
fn decode_uri(text: &str) -> Option<String> {
    static RESERVED: LazyLock<Regex> = LazyLock::new(|| rx::js(r"%(?i:23|24|26|2B|2C|2F|3A|3B|3D|3F|40)"));
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for kept in RESERVED.find_iter(text) {
        out.push_str(&js::decode_component(&text[at..kept.start()])?);
        out.push_str(kept.as_str());
        at = kept.end();
    }
    out.push_str(&js::decode_component(&text[at..])?);
    Some(out)
}

/// The path without "." and "..", or "" when it leaves the wiki (`normalize` of `wikiModel.ts`).
fn normalize_path(path: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.pop().is_none() {
                    return String::new();
                }
            }
            part => out.push(part),
        }
    }
    out.join("/")
}

/// The exported page a link on `from` points at (`resolveLink` of `wikiModel.ts`).
fn resolve_link<'a>(from: &str, href: &str, lookup: &'a Lookup) -> Option<&'a str> {
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| rx::js(r"(?i)^[a-z][a-z0-9+.-]*:"));
    static ENDING: LazyLock<Regex> = LazyLock::new(|| rx::js(r"(?i)\.[a-z0-9]{1,8}$"));
    if SCHEME.is_match(href) || href.starts_with('#') || href.starts_with("//") {
        return None;
    }
    let text = href.split(['#', '?']).next().unwrap_or_default();
    let text: String = decode_uri(text).unwrap_or_else(|| text.to_owned()).nfc().collect();
    if text.is_empty() {
        return None;
    }
    let rooted = text.starts_with('/');
    let dotted = text.starts_with("./") || text.starts_with("../");
    let text = text.trim_start_matches('/');
    let top = (!dotted).then(|| normalize_path(text));
    let folder = posix::dirname(from);
    let beside = (!rooted).then(|| normalize_path(&if folder == "." { text.to_owned() } else { format!("{folder}/{text}") }));
    [top, beside]
        .into_iter()
        .flatten()
        .filter(|path| !path.is_empty())
        .find_map(|path| if ENDING.is_match(&path) { lookup.find(&path) } else { lookup.find(&format!("{path}.md")) })
}

/// A quote that starts with `[!NOTE]` and its like, as a box: its name, and the quote without the mark.
fn callout(children: &[Md]) -> Option<(&'static str, &'static str, Vec<Md>)> {
    static MARK: LazyLock<Regex> = LazyLock::new(|| rx::js(r"(?i)^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)"));
    let Some(Md::Paragraph(paragraph)) = children.first() else { return None };
    let Some(Md::Text(text)) = paragraph.children.first() else { return None };
    let found = MARK.captures(&text.value)?;
    let (kind, label) = [("note", "Note"), ("tip", "Tip"), ("important", "Important"), ("warning", "Warning"), ("caution", "Caution")]
        .into_iter()
        .find(|(kind, _)| found[1].eq_ignore_ascii_case(kind))?;
    let rest = text.value[found[0].len()..].to_owned();
    let mut children = children.to_vec();
    if let Md::Paragraph(paragraph) = &mut children[0] {
        if rest.is_empty() {
            paragraph.children.remove(0);
        } else if let Some(Md::Text(text)) = paragraph.children.first_mut() {
            text.value = rest;
        }
        if paragraph.children.is_empty() {
            children.remove(0);
        }
    }
    Some((kind, label, children))
}

impl<'a> Page<'a> {
    /// The link and footnote definitions, wherever they stand. The first of a name counts.
    fn collect(&mut self, node: &'a Md) {
        match node {
            Md::Definition(definition) => {
                self.definitions.entry(definition.identifier.to_uppercase()).or_insert(&definition.url);
            }
            Md::FootnoteDefinition(definition) => {
                self.footnotes.entry(definition.identifier.to_uppercase()).or_insert(definition);
            }
            _ => {}
        }
        for child in node.children().map(Vec::as_slice).unwrap_or_default() {
            self.collect(child);
        }
    }

    fn all(&mut self, children: &[Md]) -> Vec<Node> {
        let mut out = Vec::with_capacity(children.len());
        for (i, child) in children.iter().enumerate() {
            match self.one(child) {
                Made::Nothing => {}
                Made::One(mut node) => {
                    if after_break(children, i) {
                        trim_after_break(&mut node);
                    }
                    out.push(node);
                }
                Made::Many(mut nodes) => {
                    if after_break(children, i)
                        && let Some(first) = nodes.first_mut()
                    {
                        trim_after_break(first);
                    }
                    out.extend(nodes);
                }
                Made::Break => out.extend([element("br", Vec::new()), Node::text("\n")]),
            }
        }
        out
    }

    fn one(&mut self, node: &Md) -> Made {
        const HEADINGS: [&str; 6] = ["h1", "h2", "h3", "h4", "h5", "h6"];
        Made::One(match node {
            Md::Paragraph(node) => self.paragraph(node),
            Md::Heading(node) => element(HEADINGS[usize::from(node.depth).clamp(1, 6) - 1], self.heading(node)),
            Md::Text(node) if self.linked => Node::Text(trim_lines(&node.value)),
            Md::Text(node) => {
                let pieces = autolink(&node.value);
                return Made::Many(
                    pieces
                        .into_iter()
                        .map(|piece| match piece {
                            Piece::Text(text) => Node::Text(trim_lines(&text)),
                            Piece::Link(url, words) => self.link(&url, vec![Node::Text(words)]),
                        })
                        .collect(),
                );
            }
            Md::Emphasis(node) => element("em", self.all(&node.children)),
            Md::Strong(node) => element("strong", self.all(&node.children)),
            Md::Delete(node) => element("del", self.all(&node.children)),
            Md::InlineCode(node) => element("code", vec![Node::Text(node.value.replace("\r\n", " ").replace(['\r', '\n'], " "))]),
            Md::Break(_) => return Made::Break,
            Md::ThematicBreak(_) => element("hr", Vec::new()),
            Md::Blockquote(node) => self.quote(&node.children),
            Md::Code(node) => code(node),
            Md::Html(node) => Node::Raw(node.value.clone()),
            Md::List(node) => self.list(node),
            Md::Table(node) => self.table(node),
            Md::Link(node) => {
                // The app's parser finds no bare address among the words of a link.
                if self.linked && !self.written_from(node.position.as_ref()).starts_with('<') {
                    return Made::Many(self.all(&node.children));
                }
                if let Some(parts) = self.typed_scheme(node) {
                    return Made::Many(parts);
                }
                let children = self.words_of_link(&node.children);
                self.link(&node.url, children)
            }
            Md::Image(node) => image(&node.url, &node.alt),
            // The parser makes a reference only when its definition is there.
            Md::LinkReference(node) => {
                let children = self.words_of_link(&node.children);
                match self.definitions.get(&node.identifier.to_uppercase()) {
                    Some(&url) => self.link(url, children),
                    None => return Made::Many(children),
                }
            }
            Md::ImageReference(node) => match self.definitions.get(&node.identifier.to_uppercase()) {
                Some(&url) => image(url, &node.alt),
                None => return Made::Nothing,
            },
            Md::FootnoteReference(node) => self.footnote_call(&node.identifier),
            _ => return Made::Nothing,
        })
    }

    fn words_of_link(&mut self, children: &[Md]) -> Vec<Node> {
        let before = std::mem::replace(&mut self.linked, true);
        let words = self.all(children);
        self.linked = before;
        words
    }

    /// A bare `mailto:` or `xmpp:` address: the app's parser links only the address after it, where
    /// this one takes the scheme into the link.
    fn typed_scheme(&self, link: &mdast::Link) -> Option<Vec<Node>> {
        let written = self.written_from(link.position.as_ref());
        let scheme = ["mailto:", "xmpp:"].into_iter().find(|scheme| written.get(..scheme.len()).is_some_and(|head| head.eq_ignore_ascii_case(scheme)))?;
        let [Md::Text(words)] = link.children.as_slice() else { return None };
        let after = words.value.get(scheme.len()..)?;
        let (address, rest) = after.split_at(after.find('/').unwrap_or(after.len()));
        let mut parts = vec![Node::text(&words.value[..scheme.len()]), self.link(&format!("mailto:{address}"), vec![Node::text(address)])];
        if !rest.is_empty() {
            parts.push(Node::text(rest));
        }
        Some(parts)
    }

    /// The page's text from where a node begins.
    fn written_from(&self, position: Option<&Position>) -> &'a str {
        position.and_then(|position| self.source.get(position.start.offset..)).unwrap_or_default()
    }

    /// A paragraph's words never start with space, though this parser leaves a tab on some.
    fn paragraph(&mut self, node: &mdast::Paragraph) -> Node {
        let mut words = self.all(&node.children);
        if self.written_from(node.position.as_ref()).starts_with([' ', '\t'])
            && let Some(first) = words.first_mut()
        {
            trim_after_break(first);
        }
        element("p", words)
    }

    /// This parser drops the `#`s a heading's own words begin with, as in `## #1`: they are put back.
    fn heading(&mut self, node: &mdast::Heading) -> Vec<Node> {
        let mut words = self.all(&node.children);
        let written = self.written_from(node.position.as_ref());
        if written.starts_with('#') && !words.is_empty() {
            let text = written.trim_start_matches('#').trim_start_matches([' ', '\t']);
            let marks = text.len() - text.trim_start_matches('#').len();
            if marks > 0 {
                let space = text[marks..].len() - text[marks..].trim_start_matches([' ', '\t']).len();
                words.insert(0, Node::text(&text[..marks + space]));
            }
        }
        words
    }

    /// Whether an empty line stands before the second of two neighbors. The parser's own `spread` calls
    /// a list loose for the empty lines after it.
    fn parted(&self, pair: &[Md]) -> bool {
        let start = |node: &Md| node.position().map(|position| position.start.offset);
        let between = start(&pair[0]).zip(start(&pair[1])).and_then(|(from, to)| self.source.get(from..to)).unwrap_or_default();
        // A quote's own empty lines still carry its mark.
        let words = between.trim_end_matches([' ', '\t', '\r', '\n', '>']);
        between[words.len()..].matches('\n').count() > 1
    }

    /// The export's links: the web stays a link, a page in the export becomes a place in the
    /// document, and any other is plain text.
    fn link(&self, url: &str, children: Vec<Node>) -> Node {
        let href = safe_url(normalize_uri(url));
        let target = if is_web(&href) || (href.len() > 1 && href.starts_with('#')) {
            Some(href)
        } else {
            resolve_link(self.from, &href, self.lookup).map(|path| format!("#{}", anchor_of(path)))
        };
        match target {
            Some(target) => Node::element("a", vec![attr("href", target)], children),
            None => element("span", children),
        }
    }

    fn quote(&mut self, children: &[Md]) -> Node {
        let Some((kind, label, children)) = callout(children) else { return element("blockquote", wrap(self.all(children), true)) };
        let mut inside = vec![Node::element("p", vec![attr("class", "callout-title")], vec![Node::text(label)])];
        inside.extend(wrap(self.all(&children), true));
        Node::element("div", vec![attr("class", format!("callout callout-{kind}"))], inside)
    }

    fn list(&mut self, list: &mdast::List) -> Node {
        let loose = list.children.windows(2).any(|pair| self.parted(pair))
            || list.children.iter().any(|item| item.children().is_some_and(|blocks| blocks.windows(2).any(|pair| self.parted(pair))));
        let mut tasks = false;
        let mut items = Vec::with_capacity(list.children.len());
        for item in &list.children {
            let Md::ListItem(item) = item else { continue };
            tasks |= item.checked.is_some();
            items.push(self.item(item, loose));
        }
        let mut attrs = Vec::new();
        if let Some(start) = list.start.filter(|&start| start != 1) {
            attrs.push(attr("start", start.to_string()));
        }
        if tasks {
            attrs.push(attr("class", "contains-task-list"));
        }
        Node::element(if list.ordered { "ol" } else { "ul" }, attrs, wrap(items, true))
    }

    fn item(&mut self, item: &mdast::ListItem, loose: bool) -> Node {
        let mut results = self.all(&item.children);
        let mut attrs = Vec::new();
        if let Some(checked) = item.checked {
            if !results.first().is_some_and(|head| is_tag(head, "p")) {
                results.insert(0, element("p", Vec::new()));
            }
            if let Some(Node::Element { children, .. }) = results.first_mut() {
                if !children.is_empty() {
                    children.insert(0, Node::text(" "));
                }
                let mut input = vec![attr("type", "checkbox"), attr("disabled", "")];
                if checked {
                    input.push(attr("checked", ""));
                }
                children.insert(0, Node::element("input", input, Vec::new()));
            }
            attrs.push(attr("class", "task-list-item"));
        }
        let count = results.len();
        let mut children = Vec::with_capacity(count * 2 + 1);
        for (i, child) in results.into_iter().enumerate() {
            let paragraph = is_tag(&child, "p");
            if loose || i != 0 || !paragraph {
                children.push(Node::text("\n"));
            }
            // A tight list shows its paragraphs' words without the paragraph.
            let last = i + 1 == count && (loose || !paragraph);
            match child {
                Node::Element { children: words, .. } if paragraph && !loose => children.extend(words),
                child => children.push(child),
            }
            if last {
                children.push(Node::text("\n"));
            }
        }
        Node::element("li", attrs, children)
    }

    fn table(&mut self, table: &mdast::Table) -> Node {
        let mut rows = Vec::with_capacity(table.children.len());
        for (i, row) in table.children.iter().enumerate() {
            let tag = if i == 0 { "th" } else { "td" };
            let cells = row.children().map(Vec::as_slice).unwrap_or_default();
            // The head row says how many columns there are.
            let cells = table
                .align
                .iter()
                .enumerate()
                .map(|(column, align)| {
                    let side = match align {
                        AlignKind::Left => Some("left"),
                        AlignKind::Right => Some("right"),
                        AlignKind::Center => Some("center"),
                        AlignKind::None => None,
                    };
                    let attrs = side.map(|side| attr("style", format!("text-align:{side}"))).into_iter().collect();
                    let words = cells.get(column).and_then(Md::children).map(|words| self.all(words)).unwrap_or_default();
                    Node::element(tag, attrs, words)
                })
                .collect();
            rows.push(element("tr", wrap(cells, true)));
        }
        let mut rows = rows.into_iter();
        let mut content = Vec::new();
        if let Some(head) = rows.next() {
            content.push(element("thead", wrap(vec![head], true)));
        }
        let body: Vec<Node> = rows.collect();
        if !body.is_empty() {
            content.push(element("tbody", wrap(body, true)));
        }
        element("table", wrap(content, true))
    }

    fn footnote_call(&mut self, identifier: &str) -> Node {
        let id = identifier.to_uppercase();
        let number = match self.order.iter().position(|known| *known == id) {
            Some(at) => at + 1,
            None => {
                self.order.push(id.clone());
                self.order.len()
            }
        };
        let href = format!("#{}fn-{}", self.prefix, normalize_uri(&id.to_lowercase()));
        *self.calls.entry(id).or_default() += 1;
        element("sup", vec![Node::element("a", vec![attr("href", href)], vec![Node::text(number.to_string())])])
    }

    /// The footnotes the page called, each with the ways back to its calls.
    fn footer(&mut self) -> Option<Node> {
        // A footnote may call another, which then joins the list.
        let mut contents = Vec::new();
        let mut at = 0;
        while at < self.order.len() {
            let definition = self.footnotes.get(&self.order[at]).copied();
            contents.push(definition.map(|definition| self.all(&definition.children)));
            at += 1;
        }
        let mut items = Vec::new();
        for (id, content) in self.order.iter().zip(contents) {
            let Some(mut content) = content else { continue };
            let safe = normalize_uri(&id.to_lowercase());
            let mut back = Vec::new();
            for call in 1..=self.calls.get(id).copied().unwrap_or(0) {
                if call > 1 {
                    back.push(Node::text(" "));
                }
                let again = if call > 1 { format!("-{call}") } else { String::new() };
                let mut children = vec![Node::text("↩")];
                if call > 1 {
                    children.push(element("sup", vec![Node::text(call.to_string())]));
                }
                back.push(Node::element("a", vec![attr("href", format!("#{}fnref-{safe}{again}", self.prefix))], children));
            }
            match content.last_mut() {
                Some(Node::Element { tag: "p", children, .. }) => {
                    children.push(Node::text(" "));
                    children.extend(back);
                }
                _ => content.extend(back),
            }
            items.push(Node::element("li", vec![attr("id", format!("{}fn-{safe}", self.prefix))], wrap(content, true)));
        }
        if items.is_empty() {
            return None;
        }
        let title = Node::element("h2", vec![attr("class", "sr-only"), attr("id", "footnote-label")], vec![Node::text("Footnotes")]);
        Some(Node::element(
            "section",
            vec![attr("data-footnotes", "true"), attr("class", "footnotes")],
            vec![title, Node::text("\n"), element("ol", wrap(items, true)), Node::text("\n")],
        ))
    }
}

/// Images are never loaded: the description stays, with the address when it is on the web.
fn image(url: &str, alt: &str) -> Node {
    let src = safe_url(normalize_uri(url));
    let label = format!("[{}]", if alt.is_empty() { "Image" } else { alt });
    if is_web(&src) {
        Node::element("a", vec![attr("href", src)], vec![Node::text(label)])
    } else if alt.is_empty() {
        // Shows nothing, and still counts as something that stands in its line.
        Node::Raw(String::new())
    } else {
        Node::element("span", vec![attr("class", "image")], vec![Node::text(label)])
    }
}

/// A code block. It is colored when it names a language.
fn code(node: &mdast::Code) -> Node {
    let mut text = node.value.clone();
    if !text.is_empty() {
        text.push('\n');
    }
    let mut attrs = Vec::new();
    let mut words = None;
    if let Some(named) = node.lang.as_deref().filter(|named| !named.is_empty()) {
        let language = named.split(js::is_space).next().unwrap_or_default();
        if language.is_empty() {
            attrs.push(attr("class", "language-"));
        } else {
            attrs.push(attr("class", format!("hljs language-{language}")));
            words = highlight::highlight(language, &text);
        }
    }
    let words = words.unwrap_or_else(|| vec![Node::Text(text)]);
    element("pre", vec![Node::element("code", attrs, words)])
}
