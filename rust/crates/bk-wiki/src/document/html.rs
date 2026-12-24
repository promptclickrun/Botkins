//! The little of HTML the document needs, written the way React's `renderToStaticMarkup` writes it.

use std::borrow::Cow;

pub(super) type Attr = (&'static str, String);

#[derive(Debug)]
pub(super) enum Node {
    Text(String),
    /// Raw HTML of a page, which shows as its text. It is not Markdown's own text: nothing trims it.
    Raw(String),
    Element {
        tag: &'static str,
        attrs: Vec<Attr>,
        children: Vec<Node>,
    },
}

pub(super) fn attr(name: &'static str, value: impl Into<String>) -> Attr {
    (name, value.into())
}

/// Text or an attribute's value, escaped as React escapes it.
pub(super) fn escape(text: &str) -> Cow<'_, str> {
    if !text.contains(['&', '<', '>', '"', '\'']) {
        return text.into();
    }
    let mut out = String::with_capacity(text.len() + 16);
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            c => out.push(c),
        }
    }
    out.into()
}

impl Node {
    pub(super) fn text(text: impl Into<String>) -> Self {
        Self::Text(text.into())
    }

    pub(super) fn element(tag: &'static str, attrs: Vec<Attr>, children: Vec<Node>) -> Self {
        Self::Element { tag, attrs, children }
    }

    pub(super) fn write(&self, out: &mut String) {
        match self {
            Self::Text(text) | Self::Raw(text) => out.push_str(&escape(text)),
            Self::Element { tag, attrs, children } => {
                out.push('<');
                out.push_str(tag);
                for (name, value) in attrs {
                    out.push(' ');
                    out.push_str(name);
                    out.push_str("=\"");
                    out.push_str(&escape(value));
                    out.push('"');
                }
                if matches!(*tag, "br" | "hr" | "input") {
                    out.push_str("/>");
                    return;
                }
                out.push('>');
                // A table keeps no white space between its rows and cells.
                let table = matches!(*tag, "table" | "thead" | "tbody" | "tr");
                for child in children {
                    if table && matches!(child, Self::Text(text) if text.bytes().all(|byte| byte.is_ascii_whitespace())) {
                        continue;
                    }
                    child.write(out);
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
    }
}
