//! The tree of an HTML fragment, as the HTML standard's tree builder makes it (what parse5's
//! `parseFragment(html)` returns): the fragment is read in a `<template>`, so the first tag decides how.
//!
//! Foreign content (`<svg>`, `<math>`) is read as ordinary elements, and scripts never run, so the
//! parts of the standard that depend on them are left out. What is here follows the standard's steps
//! and names, for the insertion modes a form can come to.

use super::tokenizer::{Mode, Token, Tokenizer};

pub(super) type Id = usize;

#[derive(Clone, Debug)]
pub(super) enum Kind {
    Root,
    Element { name: String, attrs: Vec<(String, String)> },
    Text(String),
    Comment,
}

#[derive(Debug)]
pub(super) struct Node {
    pub(super) kind: Kind,
    pub(super) parent: Option<Id>,
    pub(super) children: Vec<Id>,
}

/// The nodes of a fragment, root first.
#[derive(Debug)]
pub(super) struct Dom {
    pub(super) nodes: Vec<Node>,
}

impl Dom {
    fn new() -> Self {
        Self { nodes: vec![Node { kind: Kind::Root, parent: None, children: Vec::new() }] }
    }

    fn create(&mut self, kind: Kind) -> Id {
        self.nodes.push(Node { kind, parent: None, children: Vec::new() });
        self.nodes.len() - 1
    }

    fn detach(&mut self, id: Id) {
        if let Some(parent) = self.nodes[id].parent.take() {
            self.nodes[parent].children.retain(|child| *child != id);
        }
    }

    fn append(&mut self, parent: Id, child: Id) {
        self.detach(child);
        self.nodes[child].parent = Some(parent);
        self.nodes[parent].children.push(child);
    }

    fn insert_before(&mut self, parent: Id, child: Id, before: Id) {
        self.detach(child);
        self.nodes[child].parent = Some(parent);
        let at = self.nodes[parent].children.iter().position(|each| *each == before).unwrap_or(self.nodes[parent].children.len());
        self.nodes[parent].children.insert(at, child);
    }

    pub(super) fn name(&self, id: Id) -> Option<&str> {
        match &self.nodes[id].kind {
            Kind::Element { name, .. } => Some(name),
            _ => None,
        }
    }

    pub(super) fn attr(&self, id: Id, name: &str) -> Option<&str> {
        match &self.nodes[id].kind {
            Kind::Element { attrs, .. } => attrs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str()),
            _ => None,
        }
    }

    /// Every node under `id`, parents before their children.
    pub(super) fn descendants(&self, id: Id) -> Vec<Id> {
        let mut out = Vec::new();
        let mut stack: Vec<Id> = self.nodes[id].children.iter().rev().copied().collect();
        while let Some(next) = stack.pop() {
            out.push(next);
            stack.extend(self.nodes[next].children.iter().rev());
        }
        out
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Insertion {
    InBody,
    InTemplate,
    InTable,
    InTableText,
    InCaption,
    InColumnGroup,
    InTableBody,
    InRow,
    InCell,
    InSelect,
    InSelectInTable,
    Text,
}

/// What the list of active formatting elements holds.
#[derive(Clone, Debug)]
enum Format {
    Marker,
    Element { id: Id, name: String, attrs: Vec<(String, String)> },
}

const SPECIAL: &[&str] = &[
    "address",
    "applet",
    "area",
    "article",
    "aside",
    "base",
    "basefont",
    "bgsound",
    "blockquote",
    "body",
    "br",
    "button",
    "caption",
    "center",
    "col",
    "colgroup",
    "dd",
    "details",
    "dir",
    "div",
    "dl",
    "dt",
    "embed",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "frame",
    "frameset",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hgroup",
    "hr",
    "html",
    "iframe",
    "img",
    "input",
    "keygen",
    "li",
    "link",
    "listing",
    "main",
    "marquee",
    "menu",
    "meta",
    "nav",
    "noembed",
    "noframes",
    "noscript",
    "object",
    "ol",
    "p",
    "param",
    "plaintext",
    "pre",
    "script",
    "search",
    "section",
    "select",
    "source",
    "style",
    "summary",
    "table",
    "tbody",
    "td",
    "template",
    "textarea",
    "tfoot",
    "th",
    "thead",
    "title",
    "tr",
    "track",
    "ul",
    "wbr",
    "xmp",
];
const FORMATTING: &[&str] = &["a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"];
const IMPLIED: &[&str] = &["dd", "dt", "li", "optgroup", "option", "p", "rb", "rp", "rt", "rtc"];
const SCOPE: &[&str] = &["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template"];
const BLOCKS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "center",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "header",
    "hgroup",
    "main",
    "menu",
    "nav",
    "ol",
    "p",
    "search",
    "section",
    "summary",
    "ul",
];
const HEADINGS: &[&str] = &["h1", "h2", "h3", "h4", "h5", "h6"];
const TABLE_PARTS: &[&str] = &["caption", "col", "colgroup", "tbody", "td", "tfoot", "th", "thead", "tr"];

fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\x0C' | '\r' | ' ')
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Default,
    Button,
    ListItem,
    Table,
    Select,
}

struct Builder {
    dom: Dom,
    tokens: Tokenizer,
    /// The open elements; the first is the fragment's own root (`html`).
    stack: Vec<Id>,
    formats: Vec<Format>,
    mode: Insertion,
    original: Insertion,
    template_modes: Vec<Insertion>,
    form_pointer: Option<Id>,
    foster: bool,
    pending_text: String,
    skip_line_feed: bool,
    stopped: bool,
}

/// Reads an HTML fragment.
pub(super) fn parse_fragment(html: &str) -> Dom {
    let mut dom = Dom::new();
    // The fragment's root element, the only one on the stack when it begins.
    let root = dom.create(Kind::Element { name: "html".into(), attrs: Vec::new() });
    let mut builder = Builder {
        dom,
        tokens: Tokenizer::new(html),
        stack: vec![root],
        formats: Vec::new(),
        mode: Insertion::InTemplate,
        original: Insertion::InBody,
        template_modes: vec![Insertion::InTemplate],
        form_pointer: None,
        foster: false,
        pending_text: String::new(),
        skip_line_feed: false,
        stopped: false,
    };
    while !builder.stopped {
        let token = builder.tokens.next();
        builder.dispatch(token);
    }
    // The children of the root element are the fragment's.
    let mut dom = builder.dom;
    let children = std::mem::take(&mut dom.nodes[root].children);
    for child in &children {
        dom.nodes[*child].parent = Some(0);
    }
    dom.nodes[0].children = children;
    dom
}

impl Builder {
    // ── The stack and the places elements go ────────────────────────────────────────────────────

    fn current(&self) -> Id {
        *self.stack.last().unwrap_or(&0)
    }

    fn name_of(&self, id: Id) -> &str {
        self.dom.name(id).unwrap_or("")
    }

    fn current_is(&self, names: &[&str]) -> bool {
        names.contains(&self.name_of(self.current()))
    }

    fn on_stack(&self, id: Id) -> bool {
        self.stack.contains(&id)
    }

    fn has_on_stack(&self, name: &str) -> bool {
        self.stack.iter().any(|id| self.name_of(*id) == name)
    }

    /// Whether an element with one of these names is in the scope the standard names.
    fn in_scope(&self, names: &[&str], scope: Scope) -> bool {
        for id in self.stack.iter().rev() {
            let name = self.name_of(*id);
            if names.contains(&name) {
                return true;
            }
            let edge = match scope {
                Scope::Default => SCOPE.contains(&name),
                Scope::Button => SCOPE.contains(&name) || name == "button",
                Scope::ListItem => SCOPE.contains(&name) || name == "ol" || name == "ul",
                Scope::Table => matches!(name, "html" | "table" | "template"),
                Scope::Select => name != "optgroup" && name != "option",
            };
            if edge {
                return false;
            }
        }
        false
    }

    fn in_scope_id(&self, id: Id) -> bool {
        for each in self.stack.iter().rev() {
            if *each == id {
                return true;
            }
            if SCOPE.contains(&self.name_of(*each)) {
                return false;
            }
        }
        false
    }

    fn remove_from_stack(&mut self, id: Id) {
        self.stack.retain(|each| *each != id);
    }

    fn pop(&mut self) {
        if self.stack.len() > 1 {
            self.stack.pop();
        }
    }

    fn pop_until(&mut self, names: &[&str]) {
        while self.stack.len() > 1 {
            let popped = self.stack.pop().unwrap_or(0);
            if names.contains(&self.name_of(popped)) {
                return;
            }
        }
    }

    fn pop_until_id(&mut self, id: Id) {
        while self.stack.len() > 1 {
            if self.stack.pop() == Some(id) {
                return;
            }
        }
    }

    fn implied_end_tags(&mut self, except: Option<&str>) {
        while self.stack.len() > 1 && IMPLIED.contains(&self.name_of(self.current())) && Some(self.name_of(self.current())) != except {
            self.stack.pop();
        }
    }

    fn close_p(&mut self) {
        self.implied_end_tags(Some("p"));
        self.pop_until(&["p"]);
    }

    fn close_p_if_in_button_scope(&mut self) {
        if self.in_scope(&["p"], Scope::Button) {
            self.close_p();
        }
    }

    fn clear_to(&mut self, names: &[&str]) {
        while self.stack.len() > 1 && !names.contains(&self.name_of(self.current())) && self.name_of(self.current()) != "template" {
            self.stack.pop();
        }
    }

    /// Where a node goes: the current node, or before the table when a table's own content is misplaced.
    fn place(&self, override_target: Option<Id>) -> (Id, Option<Id>) {
        let target = override_target.unwrap_or_else(|| self.current());
        if self.foster && matches!(self.name_of(target), "table" | "tbody" | "tfoot" | "thead" | "tr") {
            let Some(table_at) = self.stack.iter().rposition(|id| self.name_of(*id) == "table") else {
                return (self.stack[0], None);
            };
            let table = self.stack[table_at];
            return match self.dom.nodes[table].parent {
                Some(parent) => (parent, Some(table)),
                None => (self.stack[table_at.saturating_sub(1)], None),
            };
        }
        (target, None)
    }

    fn insert_node(&mut self, node: Id, override_target: Option<Id>) {
        let (parent, before) = self.place(override_target);
        match before {
            Some(before) => self.dom.insert_before(parent, node, before),
            None => self.dom.append(parent, node),
        }
    }

    fn insert_element(&mut self, name: &str, attrs: &[(String, String)]) -> Id {
        let id = self.dom.create(Kind::Element { name: name.to_owned(), attrs: attrs.to_vec() });
        self.insert_node(id, None);
        self.stack.push(id);
        id
    }

    fn insert_void(&mut self, name: &str, attrs: &[(String, String)]) {
        self.insert_element(name, attrs);
        self.stack.pop();
    }

    fn insert_text(&mut self, text: &str) {
        let text: String = text.chars().filter(|c| *c != '\0').collect();
        if text.is_empty() {
            return;
        }
        let (parent, before) = self.place(None);
        let siblings = &self.dom.nodes[parent].children;
        let last = match before {
            Some(before) => siblings.iter().position(|each| *each == before).and_then(|at| at.checked_sub(1)).map(|at| siblings[at]),
            None => siblings.last().copied(),
        };
        if let Some(last) = last
            && let Kind::Text(held) = &mut self.dom.nodes[last].kind
        {
            held.push_str(&text);
            return;
        }
        let id = self.dom.create(Kind::Text(text));
        match before {
            Some(before) => self.dom.insert_before(parent, id, before),
            None => self.dom.append(parent, id),
        }
    }

    fn insert_comment(&mut self) {
        let id = self.dom.create(Kind::Comment);
        self.insert_node(id, None);
    }

    // ── The active formatting elements ──────────────────────────────────────────────────────────

    fn format_position(&self, id: Id) -> Option<usize> {
        self.formats.iter().position(|entry| matches!(entry, Format::Element { id: held, .. } if *held == id))
    }

    fn push_format(&mut self, id: Id, name: &str, attrs: &[(String, String)]) {
        // Of three of one kind with the same attributes, the earliest goes.
        let mut same = Vec::new();
        for (at, entry) in self.formats.iter().enumerate().rev() {
            match entry {
                Format::Marker => break,
                Format::Element { name: held, attrs: held_attrs, .. } if held == name && same_attrs(held_attrs, attrs) => same.push(at),
                Format::Element { .. } => {}
            }
        }
        if same.len() >= 3
            && let Some(earliest) = same.last()
        {
            self.formats.remove(*earliest);
        }
        self.formats.push(Format::Element { id, name: name.to_owned(), attrs: attrs.to_vec() });
    }

    fn reconstruct_formats(&mut self) {
        let Some(last) = self.formats.last() else { return };
        match last {
            Format::Marker => return,
            Format::Element { id, .. } if self.on_stack(*id) => return,
            Format::Element { .. } => {}
        }
        let mut at = self.formats.len() - 1;
        while at > 0 {
            match &self.formats[at - 1] {
                Format::Marker => break,
                Format::Element { id, .. } if self.on_stack(*id) => break,
                Format::Element { .. } => at -= 1,
            }
        }
        for index in at..self.formats.len() {
            let Format::Element { name, attrs, .. } = self.formats[index].clone() else { continue };
            let id = self.insert_element(&name, &attrs);
            self.formats[index] = Format::Element { id, name, attrs };
        }
    }

    fn clear_formats_to_marker(&mut self) {
        while let Some(entry) = self.formats.pop() {
            if matches!(entry, Format::Marker) {
                break;
            }
        }
    }

    /// The adoption agency algorithm: an end tag of a formatting element, or a second `<a>`.
    fn adopt(&mut self, subject: &str) {
        let current = self.current();
        if self.name_of(current) == subject && self.format_position(current).is_none() {
            self.stack.pop();
            return;
        }
        for _ in 0..8 {
            let found = self.formats.iter().rposition(|entry| match entry {
                Format::Marker => false,
                Format::Element { name, .. } => name == subject,
            });
            // Stopping at the last marker: an element before it isn't this one.
            let found = found.filter(|at| !self.formats[*at..].iter().any(|entry| matches!(entry, Format::Marker)));
            let Some(at) = found else {
                self.any_other_end_tag(subject);
                return;
            };
            let Format::Element { id: element, name, attrs } = self.formats[at].clone() else { return };
            if !self.on_stack(element) {
                self.formats.remove(at);
                return;
            }
            if !self.in_scope_id(element) {
                return;
            }
            let element_at = self.stack.iter().position(|id| *id == element).unwrap_or(0);
            let Some(furthest) = self.stack[element_at + 1..].iter().copied().find(|id| SPECIAL.contains(&self.name_of(*id))) else {
                self.stack.truncate(element_at);
                self.formats.remove(at);
                return;
            };
            let common = self.stack[element_at - 1];
            let mut bookmark = at;
            let mut last = furthest;
            let mut above = self.stack.iter().position(|id| *id == furthest).unwrap_or(0);
            let mut count = 0;
            loop {
                count += 1;
                // The element above the last one looked at, whether or not that one is still open.
                above -= 1;
                let mut node = self.stack[above];
                if node == element {
                    break;
                }
                if count > 3
                    && let Some(listed) = self.format_position(node)
                {
                    self.formats.remove(listed);
                    if listed < bookmark {
                        bookmark -= 1;
                    }
                }
                let Some(listed) = self.format_position(node) else {
                    self.stack.remove(above);
                    continue;
                };
                let Format::Element { name: node_name, attrs: node_attrs, .. } = self.formats[listed].clone() else { continue };
                let fresh = self.dom.create(Kind::Element { name: node_name.clone(), attrs: node_attrs.clone() });
                self.formats[listed] = Format::Element { id: fresh, name: node_name, attrs: node_attrs };
                self.stack[above] = fresh;
                node = fresh;
                if last == furthest {
                    bookmark = listed + 1;
                }
                self.dom.append(node, last);
                last = node;
            }
            self.insert_node(last, Some(common));
            let fresh = self.dom.create(Kind::Element { name: name.clone(), attrs: attrs.clone() });
            let moved = std::mem::take(&mut self.dom.nodes[furthest].children);
            for child in moved {
                self.dom.append(fresh, child);
            }
            self.dom.append(furthest, fresh);
            if let Some(old) = self.format_position(element) {
                self.formats.remove(old);
                if old < bookmark {
                    bookmark -= 1;
                }
            }
            let bookmark = bookmark.min(self.formats.len());
            self.formats.insert(bookmark, Format::Element { id: fresh, name, attrs });
            self.remove_from_stack(element);
            if let Some(below) = self.stack.iter().position(|id| *id == furthest) {
                self.stack.insert(below + 1, fresh);
            }
        }
    }

    // ── Modes ───────────────────────────────────────────────────────────────────────────────────

    /// Chooses the mode again after elements were popped (the standard's "reset the insertion mode appropriately").
    fn reset_mode(&mut self) {
        for (index, id) in self.stack.iter().enumerate().rev() {
            let last = index == 0;
            let name = self.name_of(*id);
            let mode = match name {
                "select" if !last => {
                    let in_table = self.stack[..index].iter().rev().find_map(|above| match self.name_of(*above) {
                        "template" => Some(false),
                        "table" => Some(true),
                        _ => None,
                    });
                    Some(if in_table == Some(true) { Insertion::InSelectInTable } else { Insertion::InSelect })
                }
                "td" | "th" if !last => Some(Insertion::InCell),
                "tr" => Some(Insertion::InRow),
                "tbody" | "thead" | "tfoot" => Some(Insertion::InTableBody),
                "caption" => Some(Insertion::InCaption),
                "colgroup" => Some(Insertion::InColumnGroup),
                "table" => Some(Insertion::InTable),
                "template" => self.template_modes.last().copied(),
                "body" => Some(Insertion::InBody),
                _ if last => self.template_modes.last().copied(),
                _ => None,
            };
            if let Some(mode) = mode {
                self.mode = mode;
                return;
            }
        }
        self.mode = Insertion::InBody;
    }

    fn switch_template_mode(&mut self, mode: Insertion) {
        self.template_modes.pop();
        self.template_modes.push(mode);
        self.mode = mode;
    }

    fn dispatch(&mut self, token: Token) {
        match &token {
            Token::Skip | Token::Doctype => return,
            Token::Chars(text) if self.skip_line_feed => {
                self.skip_line_feed = false;
                let rest = text.strip_prefix('\n').unwrap_or(text).to_owned();
                if rest.is_empty() {
                    return;
                }
                return self.process(Token::Chars(rest));
            }
            _ => self.skip_line_feed = false,
        }
        self.process(token);
    }

    fn process(&mut self, token: Token) {
        match self.mode {
            Insertion::InTemplate => self.in_template(token),
            Insertion::InBody => self.in_body(token),
            Insertion::Text => self.in_text(token),
            Insertion::InTable => self.in_table(token),
            Insertion::InTableText => self.in_table_text(token),
            Insertion::InCaption => self.in_caption(token),
            Insertion::InColumnGroup => self.in_column_group(token),
            Insertion::InTableBody => self.in_table_body(token),
            Insertion::InRow => self.in_row(token),
            Insertion::InCell => self.in_cell(token),
            Insertion::InSelect => self.in_select(token),
            Insertion::InSelectInTable => self.in_select_in_table(token),
        }
    }

    fn in_template(&mut self, token: Token) {
        match &token {
            Token::Eof => self.stopped = true,
            Token::Start { name, .. } => {
                let name = name.as_str();
                match name {
                    "base" | "basefont" | "bgsound" | "link" | "meta" | "noframes" | "script" | "style" | "template" | "title" => self.in_body(token),
                    "caption" | "colgroup" | "tbody" | "tfoot" | "thead" => {
                        self.switch_template_mode(Insertion::InTable);
                        self.process(token);
                    }
                    "col" => {
                        self.switch_template_mode(Insertion::InColumnGroup);
                        self.process(token);
                    }
                    "tr" => {
                        self.switch_template_mode(Insertion::InTableBody);
                        self.process(token);
                    }
                    "td" | "th" => {
                        self.switch_template_mode(Insertion::InRow);
                        self.process(token);
                    }
                    _ => {
                        self.switch_template_mode(Insertion::InBody);
                        self.process(token);
                    }
                }
            }
            Token::End { name } if name == "template" => self.in_body(token),
            Token::End { .. } => {}
            _ => self.in_body(token),
        }
    }

    fn raw_text_element(&mut self, name: &str, attrs: &[(String, String)], mode: Mode) {
        self.insert_element(name, attrs);
        self.tokens.begin(mode, name);
        self.original = self.mode;
        self.mode = Insertion::Text;
    }

    fn in_text(&mut self, token: Token) {
        match token {
            Token::Chars(text) => self.insert_text(&text),
            Token::Eof => {
                self.pop();
                self.mode = self.original;
                self.process(Token::Eof);
            }
            Token::End { .. } => {
                self.pop();
                self.mode = self.original;
            }
            _ => {}
        }
    }

    fn in_body(&mut self, token: Token) {
        match token {
            Token::Chars(text) => {
                if text.chars().all(|c| c == '\0') {
                    return;
                }
                self.reconstruct_formats();
                self.insert_text(&text);
            }
            Token::Comment => self.insert_comment(),
            Token::Eof => self.stopped = true,
            Token::Start { name, attrs, self_closing } => self.body_start(&name, attrs, self_closing),
            Token::End { name } => self.body_end(&name),
            Token::Skip | Token::Doctype => {}
        }
    }

    fn body_start(&mut self, name: &str, attrs: Vec<(String, String)>, self_closing: bool) {
        match name {
            "html" | "body" | "head" | "frameset" | "frame" | "caption" | "col" | "colgroup" | "tbody" | "td" | "tfoot" | "th" | "thead" | "tr" => {}
            "base" | "basefont" | "bgsound" | "link" | "meta" => self.insert_void(name, &attrs),
            "noframes" | "style" => self.raw_text_element(name, &attrs, Mode::Rawtext),
            "script" => self.raw_text_element(name, &attrs, Mode::Script),
            "title" => self.raw_text_element(name, &attrs, Mode::Rcdata),
            "template" => {
                // A template's own content is out of sight (its children are in `content`): a form that has one is not read.
                self.insert_element(name, &attrs);
            }
            "a" => {
                let open = self.formats.iter().rev().take_while(|entry| !matches!(entry, Format::Marker)).find_map(|entry| match entry {
                    Format::Element { id, name, .. } if name == "a" => Some(*id),
                    _ => None,
                });
                if let Some(open) = open {
                    self.adopt("a");
                    if let Some(at) = self.format_position(open) {
                        self.formats.remove(at);
                    }
                    self.remove_from_stack(open);
                }
                self.reconstruct_formats();
                let id = self.insert_element(name, &attrs);
                self.push_format(id, name, &attrs);
            }
            _ if FORMATTING.contains(&name) && name != "nobr" => {
                self.reconstruct_formats();
                let id = self.insert_element(name, &attrs);
                self.push_format(id, name, &attrs);
            }
            "nobr" => {
                self.reconstruct_formats();
                if self.in_scope(&["nobr"], Scope::Default) {
                    self.adopt("nobr");
                    self.reconstruct_formats();
                }
                let id = self.insert_element(name, &attrs);
                self.push_format(id, name, &attrs);
            }
            "applet" | "marquee" | "object" => {
                self.reconstruct_formats();
                self.insert_element(name, &attrs);
                self.formats.push(Format::Marker);
            }
            "button" => {
                if self.in_scope(&["button"], Scope::Default) {
                    self.implied_end_tags(None);
                    self.pop_until(&["button"]);
                }
                self.reconstruct_formats();
                self.insert_element(name, &attrs);
            }
            _ if BLOCKS.contains(&name) => {
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
            }
            _ if HEADINGS.contains(&name) => {
                self.close_p_if_in_button_scope();
                if self.current_is(HEADINGS) {
                    self.stack.pop();
                }
                self.insert_element(name, &attrs);
            }
            "pre" | "listing" => {
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
                self.skip_line_feed = true;
            }
            "form" => {
                if self.form_pointer.is_some() && !self.has_on_stack("template") {
                    return;
                }
                self.close_p_if_in_button_scope();
                let id = self.insert_element(name, &attrs);
                if !self.has_on_stack("template") {
                    self.form_pointer = Some(id);
                }
            }
            "li" => {
                self.close_item(&["li"]);
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
            }
            "dd" | "dt" => {
                self.close_item(&["dd", "dt"]);
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
            }
            "plaintext" => {
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
                self.tokens.mode = Mode::Plaintext;
            }
            "table" => {
                self.close_p_if_in_button_scope();
                self.insert_element(name, &attrs);
                self.mode = Insertion::InTable;
            }
            "area" | "br" | "embed" | "img" | "keygen" | "wbr" | "input" => {
                self.reconstruct_formats();
                self.insert_void(name, &attrs);
            }
            "param" | "source" | "track" => self.insert_void(name, &attrs),
            "hr" => {
                self.close_p_if_in_button_scope();
                self.insert_void(name, &attrs);
            }
            "image" => self.body_start("img", attrs, self_closing),
            "textarea" => {
                self.raw_text_element(name, &attrs, Mode::Rcdata);
                self.skip_line_feed = true;
            }
            "xmp" => {
                self.close_p_if_in_button_scope();
                self.reconstruct_formats();
                self.raw_text_element(name, &attrs, Mode::Rawtext);
            }
            "iframe" | "noembed" | "noscript" => self.raw_text_element(name, &attrs, Mode::Rawtext),
            "select" => {
                self.reconstruct_formats();
                self.insert_element(name, &attrs);
                self.mode = if matches!(self.mode, Insertion::InTable | Insertion::InCaption | Insertion::InTableBody | Insertion::InRow | Insertion::InCell) {
                    Insertion::InSelectInTable
                } else {
                    Insertion::InSelect
                };
            }
            "optgroup" | "option" => {
                if self.current_is(&["option"]) {
                    self.stack.pop();
                }
                self.reconstruct_formats();
                self.insert_element(name, &attrs);
            }
            "rb" | "rtc" => {
                if self.in_scope(&["ruby"], Scope::Default) {
                    self.implied_end_tags(None);
                }
                self.insert_element(name, &attrs);
            }
            "rp" | "rt" => {
                if self.in_scope(&["ruby"], Scope::Default) {
                    self.implied_end_tags(Some("rtc"));
                }
                self.insert_element(name, &attrs);
            }
            _ => {
                self.reconstruct_formats();
                self.insert_element(name, &attrs);
                // Elements of other namespaces can close themselves; an HTML element's solidus means nothing.
                if self_closing && matches!(name, "svg" | "math") {
                    self.stack.pop();
                }
            }
        }
    }

    /// The loop of `<li>`, `<dd>` and `<dt>`: the open item of the same kind ends, up to the nearest special element.
    fn close_item(&mut self, names: &[&str]) {
        for id in self.stack.clone().iter().rev() {
            let name = self.name_of(*id).to_owned();
            if names.contains(&name.as_str()) {
                self.implied_end_tags(Some(&name));
                self.pop_until(&[name.as_str()]);
                return;
            }
            if SPECIAL.contains(&name.as_str()) && !matches!(name.as_str(), "address" | "div" | "p") {
                return;
            }
        }
    }

    fn body_end(&mut self, name: &str) {
        match name {
            "body" | "html" => {}
            "template" => {
                if self.has_on_stack("template") {
                    self.implied_end_tags(None);
                    self.pop_until(&["template"]);
                    self.clear_formats_to_marker();
                    self.template_modes.pop();
                    self.reset_mode();
                }
            }
            "form" => {
                let node = self.form_pointer.take();
                let Some(node) = node.filter(|node| self.in_scope_id(*node)) else { return };
                self.implied_end_tags(None);
                self.remove_from_stack(node);
            }
            "p" => {
                if !self.in_scope(&["p"], Scope::Button) {
                    self.insert_element("p", &[]);
                }
                self.close_p();
            }
            "li" => {
                if self.in_scope(&["li"], Scope::ListItem) {
                    self.implied_end_tags(Some("li"));
                    self.pop_until(&["li"]);
                }
            }
            "dd" | "dt" => {
                if self.in_scope(&[name], Scope::Default) {
                    self.implied_end_tags(Some(name));
                    self.pop_until(&[name]);
                }
            }
            _ if HEADINGS.contains(&name) => {
                if self.in_scope(HEADINGS, Scope::Default) {
                    self.implied_end_tags(None);
                    self.pop_until(HEADINGS);
                }
            }
            _ if FORMATTING.contains(&name) => self.adopt(name),
            "applet" | "marquee" | "object" => {
                if self.in_scope(&[name], Scope::Default) {
                    self.implied_end_tags(None);
                    self.pop_until(&[name]);
                    self.clear_formats_to_marker();
                }
            }
            "br" => self.body_start("br", Vec::new(), false),
            _ if BLOCKS.contains(&name) || matches!(name, "button" | "pre" | "listing") => {
                if self.in_scope(&[name], Scope::Default) {
                    self.implied_end_tags(None);
                    self.pop_until(&[name]);
                }
            }
            _ => self.any_other_end_tag(name),
        }
    }

    fn any_other_end_tag(&mut self, name: &str) {
        for id in self.stack.clone().iter().rev() {
            let found = self.name_of(*id).to_owned();
            if found == name {
                self.implied_end_tags(Some(name));
                self.pop_until_id(*id);
                return;
            }
            if SPECIAL.contains(&found.as_str()) {
                return;
            }
        }
    }

    // ── Tables ──────────────────────────────────────────────────────────────────────────────────

    fn in_table(&mut self, token: Token) {
        match &token {
            Token::Chars(_) if self.current_is(&["table", "tbody", "template", "tfoot", "thead", "tr"]) => {
                self.original = self.mode;
                self.mode = Insertion::InTableText;
                self.process(token);
            }
            Token::Comment => self.insert_comment(),
            Token::Start { name, attrs, .. } => match name.as_str() {
                "caption" => {
                    self.clear_to(&["table", "template", "html"]);
                    self.formats.push(Format::Marker);
                    self.insert_element(name, attrs);
                    self.mode = Insertion::InCaption;
                }
                "colgroup" => {
                    self.clear_to(&["table", "template", "html"]);
                    self.insert_element(name, attrs);
                    self.mode = Insertion::InColumnGroup;
                }
                "col" => {
                    self.clear_to(&["table", "template", "html"]);
                    self.insert_element("colgroup", &[]);
                    self.mode = Insertion::InColumnGroup;
                    self.process(token);
                }
                "tbody" | "tfoot" | "thead" => {
                    self.clear_to(&["table", "template", "html"]);
                    self.insert_element(name, attrs);
                    self.mode = Insertion::InTableBody;
                }
                "td" | "th" | "tr" => {
                    self.clear_to(&["table", "template", "html"]);
                    self.insert_element("tbody", &[]);
                    self.mode = Insertion::InTableBody;
                    self.process(token);
                }
                "table" => {
                    if self.in_scope(&["table"], Scope::Table) {
                        self.pop_until(&["table"]);
                        self.reset_mode();
                        self.process(token);
                    }
                }
                "style" | "script" | "template" => self.in_body(token),
                "input" if attrs.iter().find(|(key, _)| key == "type").is_some_and(|(_, value)| value.eq_ignore_ascii_case("hidden")) => {
                    self.insert_void(name, attrs);
                }
                "form" => {
                    if self.has_on_stack("template") || self.form_pointer.is_some() {
                        return;
                    }
                    let id = self.insert_element(name, attrs);
                    self.form_pointer = Some(id);
                    self.stack.pop();
                }
                _ => self.fostered(token),
            },
            Token::End { name } => match name.as_str() {
                "table" => {
                    if self.in_scope(&["table"], Scope::Table) {
                        self.pop_until(&["table"]);
                        self.reset_mode();
                    }
                }
                "body" | "caption" | "col" | "colgroup" | "html" | "tbody" | "td" | "tfoot" | "th" | "thead" | "tr" => {}
                "template" => self.in_body(token),
                _ => self.fostered(token),
            },
            Token::Eof => self.in_body(token),
            _ => self.fostered(token),
        }
    }

    /// The table's "anything else": what is misplaced goes where the standard puts it, before the table.
    fn fostered(&mut self, token: Token) {
        let was = self.foster;
        self.foster = true;
        self.in_body(token);
        self.foster = was;
    }

    fn in_table_text(&mut self, token: Token) {
        match token {
            Token::Chars(text) => self.pending_text.push_str(&text.chars().filter(|c| *c != '\0').collect::<String>()),
            other => {
                let pending = std::mem::take(&mut self.pending_text);
                if pending.chars().any(|c| !is_space(c)) {
                    let was = self.foster;
                    self.foster = true;
                    self.in_body(Token::Chars(pending));
                    self.foster = was;
                } else {
                    self.insert_text(&pending);
                }
                self.mode = self.original;
                self.process(other);
            }
        }
    }

    fn close_caption(&mut self) -> bool {
        if !self.in_scope(&["caption"], Scope::Table) {
            return false;
        }
        self.implied_end_tags(None);
        self.pop_until(&["caption"]);
        self.clear_formats_to_marker();
        self.mode = Insertion::InTable;
        true
    }

    fn in_caption(&mut self, token: Token) {
        match &token {
            Token::End { name } if name == "caption" => {
                self.close_caption();
            }
            Token::Start { name, .. } if TABLE_PARTS.contains(&name.as_str()) => {
                if self.close_caption() {
                    self.process(token);
                }
            }
            Token::End { name } if name == "table" => {
                if self.close_caption() {
                    self.process(token);
                }
            }
            Token::End { name } if matches!(name.as_str(), "body" | "col" | "colgroup" | "html" | "tbody" | "td" | "tfoot" | "th" | "thead" | "tr") => {}
            _ => self.in_body(token),
        }
    }

    fn in_column_group(&mut self, token: Token) {
        match &token {
            Token::Chars(text) => {
                // Each character is a token of its own to the standard: spaces stay, the rest ends the group of columns.
                let mut rest = text.as_str();
                while let Some(c) = rest.chars().next() {
                    if is_space(c) {
                        let spaces = rest.find(|c: char| !is_space(c)).unwrap_or(rest.len());
                        self.insert_text(&rest[..spaces]);
                        rest = &rest[spaces..];
                    } else if c == '\0' {
                        rest = &rest[1..];
                    } else if self.current_is(&["colgroup"]) {
                        self.stack.pop();
                        self.mode = Insertion::InTable;
                        return self.process(Token::Chars(rest.to_owned()));
                    } else {
                        // Nothing is open to close: the text up to the next space is dropped.
                        rest = rest.find(is_space).map_or("", |at| &rest[at..]);
                    }
                }
            }
            Token::Comment => self.insert_comment(),
            Token::Start { name, attrs, .. } if name == "col" => self.insert_void(name, attrs),
            Token::Start { name, .. } if name == "template" => self.in_body(token),
            Token::End { name } if name == "colgroup" => {
                if self.current_is(&["colgroup"]) {
                    self.stack.pop();
                    self.mode = Insertion::InTable;
                }
            }
            Token::End { name } if name == "col" => {}
            Token::End { name } if name == "template" => self.in_body(token),
            Token::Eof => self.in_body(token),
            Token::Start { name, .. } if name == "html" => {}
            _ => {
                if self.current_is(&["colgroup"]) {
                    self.stack.pop();
                    self.mode = Insertion::InTable;
                    self.process(token);
                }
            }
        }
    }

    fn in_table_body(&mut self, token: Token) {
        match &token {
            Token::Start { name, attrs, .. } if name == "tr" => {
                self.clear_to(&["tbody", "tfoot", "thead", "template", "html"]);
                self.insert_element(name, attrs);
                self.mode = Insertion::InRow;
            }
            Token::Start { name, .. } if name == "td" || name == "th" => {
                self.clear_to(&["tbody", "tfoot", "thead", "template", "html"]);
                self.insert_element("tr", &[]);
                self.mode = Insertion::InRow;
                self.process(token);
            }
            Token::End { name } if matches!(name.as_str(), "tbody" | "tfoot" | "thead") => {
                if self.in_scope(&[name], Scope::Table) {
                    self.clear_to(&["tbody", "tfoot", "thead", "template", "html"]);
                    self.stack.pop();
                    self.mode = Insertion::InTable;
                }
            }
            Token::Start { name, .. } if matches!(name.as_str(), "caption" | "col" | "colgroup" | "tbody" | "tfoot" | "thead") => self.leave_table_body(token),
            Token::End { name } if name == "table" => self.leave_table_body(token),
            Token::End { name } if matches!(name.as_str(), "body" | "caption" | "col" | "colgroup" | "html" | "td" | "th" | "tr") => {}
            _ => self.in_table(token),
        }
    }

    fn leave_table_body(&mut self, token: Token) {
        if self.in_scope(&["tbody", "thead", "tfoot"], Scope::Table) {
            self.clear_to(&["tbody", "tfoot", "thead", "template", "html"]);
            self.stack.pop();
            self.mode = Insertion::InTable;
            self.process(token);
        }
    }

    fn in_row(&mut self, token: Token) {
        match &token {
            Token::Start { name, attrs, .. } if name == "td" || name == "th" => {
                self.clear_to(&["tr", "template", "html"]);
                self.insert_element(name, attrs);
                self.mode = Insertion::InCell;
                self.formats.push(Format::Marker);
            }
            Token::End { name } if name == "tr" => {
                self.leave_row(None);
            }
            Token::Start { name, .. } if matches!(name.as_str(), "caption" | "col" | "colgroup" | "tbody" | "tfoot" | "thead" | "tr") => {
                self.leave_row(Some(token))
            }
            Token::End { name } if name == "table" => self.leave_row(Some(token)),
            Token::End { name } if matches!(name.as_str(), "tbody" | "tfoot" | "thead") => {
                // The standard asks for the section to be open; parse5 (and so the JavaScript) leaves the row for an open row too.
                if self.in_scope(&[name], Scope::Table) || self.in_scope(&["tr"], Scope::Table) {
                    self.leave_row(Some(token));
                }
            }
            Token::End { name } if matches!(name.as_str(), "body" | "caption" | "col" | "colgroup" | "html" | "td" | "th") => {}
            _ => self.in_table(token),
        }
    }

    fn leave_row(&mut self, then: Option<Token>) {
        if !self.in_scope(&["tr"], Scope::Table) {
            return;
        }
        self.clear_to(&["tr", "template", "html"]);
        self.stack.pop();
        self.mode = Insertion::InTableBody;
        if let Some(token) = then {
            self.process(token);
        }
    }

    fn close_cell(&mut self) {
        self.implied_end_tags(None);
        self.pop_until(&["td", "th"]);
        self.clear_formats_to_marker();
        self.mode = Insertion::InRow;
    }

    fn in_cell(&mut self, token: Token) {
        match &token {
            Token::End { name } if name == "td" || name == "th" => {
                if self.in_scope(&[name], Scope::Table) {
                    self.implied_end_tags(None);
                    self.pop_until(&[name]);
                    self.clear_formats_to_marker();
                    self.mode = Insertion::InRow;
                }
            }
            Token::Start { name, .. } if TABLE_PARTS.contains(&name.as_str()) => {
                if self.in_scope(&["td", "th"], Scope::Table) {
                    self.close_cell();
                    self.process(token);
                }
            }
            Token::End { name } if matches!(name.as_str(), "body" | "caption" | "col" | "colgroup" | "html") => {}
            Token::End { name } if matches!(name.as_str(), "table" | "tbody" | "tfoot" | "thead" | "tr") => {
                if self.in_scope(&[name], Scope::Table) {
                    self.close_cell();
                    self.process(token);
                }
            }
            _ => self.in_body(token),
        }
    }

    // ── Selects ─────────────────────────────────────────────────────────────────────────────────

    fn in_select(&mut self, token: Token) {
        match &token {
            Token::Chars(text) => self.insert_text(text),
            Token::Comment => self.insert_comment(),
            Token::Start { name, attrs, .. } => match name.as_str() {
                "option" => {
                    if self.current_is(&["option"]) {
                        self.stack.pop();
                    }
                    self.insert_element(name, attrs);
                }
                "optgroup" => {
                    if self.current_is(&["option"]) {
                        self.stack.pop();
                    }
                    if self.current_is(&["optgroup"]) {
                        self.stack.pop();
                    }
                    self.insert_element(name, attrs);
                }
                "hr" => {
                    if self.current_is(&["option"]) {
                        self.stack.pop();
                    }
                    if self.current_is(&["optgroup"]) {
                        self.stack.pop();
                    }
                    self.insert_void(name, attrs);
                }
                "select" => self.close_select(None),
                "input" | "keygen" | "textarea" => self.close_select(Some(token)),
                "script" | "template" => self.in_body(token),
                _ => {}
            },
            Token::End { name } => match name.as_str() {
                "optgroup" => {
                    let below = self.stack.len().checked_sub(2).map(|at| self.stack[at]);
                    if self.current_is(&["option"]) && below.is_some_and(|below| self.name_of(below) == "optgroup") {
                        self.stack.pop();
                    }
                    if self.current_is(&["optgroup"]) {
                        self.stack.pop();
                    }
                }
                "option" => {
                    if self.current_is(&["option"]) {
                        self.stack.pop();
                    }
                }
                "select" => self.close_select(None),
                "template" => self.in_body(token),
                _ => {}
            },
            Token::Eof => self.in_body(token),
            _ => {}
        }
    }

    fn close_select(&mut self, then: Option<Token>) {
        if !self.in_scope(&["select"], Scope::Select) {
            return;
        }
        self.pop_until(&["select"]);
        self.reset_mode();
        if let Some(token) = then {
            self.process(token);
        }
    }

    fn in_select_in_table(&mut self, token: Token) {
        match &token {
            Token::Start { name, .. } if matches!(name.as_str(), "caption" | "table" | "tbody" | "tfoot" | "thead" | "tr" | "td" | "th") => {
                self.pop_until(&["select"]);
                self.reset_mode();
                self.process(token);
            }
            Token::End { name } if matches!(name.as_str(), "caption" | "table" | "tbody" | "tfoot" | "thead" | "tr" | "td" | "th") => {
                if self.in_scope(&[name], Scope::Table) {
                    self.pop_until(&["select"]);
                    self.reset_mode();
                    self.process(token);
                }
            }
            _ => self.in_select(token),
        }
    }
}

fn same_attrs(left: &[(String, String)], right: &[(String, String)]) -> bool {
    left.len() == right.len() && left.iter().all(|(key, value)| right.iter().any(|(other, found)| other == key && found == value))
}
