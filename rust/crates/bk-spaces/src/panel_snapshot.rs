//! A panel as one page that does nothing: its text, its data and the rows of its database written
//! into plain HTML, with no script, no link, no form and no way to reach the network. Follows
//! `desktop/desktop/panel-snapshot.mjs`.
//!
//! The page of an html block is not copied. It is read again tag by tag, and only a short list of
//! tags and attributes is written back, so a panel can't carry anything out of the snapshot once
//! it is opened on its own.

use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use regex::Regex;

/// What a snapshot page may load: nothing but its own inline style and small pictures it holds.
pub const STATIC_SNAPSHOT_CSP: &str = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; navigate-to 'none'";

/// Tags that go with everything inside them.
const STRIP_WITH_CONTENT: [&str; 32] = [
    "script",
    "noscript",
    "style",
    "title",
    "head",
    "meta",
    "link",
    "base",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "audio",
    "video",
    "source",
    "track",
    "form",
    "template",
    "math",
    "foreignobject",
    "animate",
    "animatemotion",
    "animatetransform",
    "set",
    "discard",
    "handler",
    "listener",
    "use",
    "image",
    "feimage",
];

const ALLOWED_HTML: [&str; 55] = [
    "div",
    "span",
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "section",
    "article",
    "header",
    "footer",
    "main",
    "aside",
    "nav",
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "caption",
    "colgroup",
    "col",
    "figure",
    "figcaption",
    "blockquote",
    "pre",
    "code",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "small",
    "sub",
    "sup",
    "mark",
    "br",
    "hr",
    "details",
    "summary",
    "time",
    "meter",
    "progress",
    "img",
];

const ALLOWED_SVG: [&str; 11] = ["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan"];

const VOID: [&str; 4] = ["br", "hr", "img", "col"];

/// What `\s` is in JavaScript, for a character class.
const WS: &str = r"\t\n\x{0B}\x{0C}\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("the pattern is valid")
}

static SAFE_DATA_IMG: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)^data:image/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$"));
static SAFE_NUMBER: LazyLock<Regex> = LazyLock::new(|| pattern(r"^-?[0-9]+(?:\.[0-9]+)?(?:%|px|em|rem)?$"));
static SAFE_VIEWBOX: LazyLock<Regex> = LazyLock::new(|| {
    let number = r"[0-9]+(?:\.[0-9]+)?";
    pattern(&format!("^-?{number}(?:[{WS}]+|,)-?{number}(?:[{WS}]+|,){number}(?:[{WS}]+|,){number}$"))
});
static SAFE_COLOR: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(r"^(?:(?i-u:none|currentcolor|transparent|#[0-9a-f]{{3,8}})|(?i-u:rgba?|hsla?)\([0-9.,%{WS}]+\)|(?i-u:[a-z]{{3,20}}))$"))
});
static SAFE_PATH: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"^[0-9eE.+\-,{WS}MmLlHhVvCcSsQqTtAaZz]+$")));
static SAFE_POINTS: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"^[0-9.+\-,{WS}]+$")));
static SAFE_TRANSFORM: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(r"^(?:(?:translate|scale|rotate)\([{WS}]*-?[0-9]+(?:\.[0-9]+)?(?:[{WS}]*[,{WS}][{WS}]*-?[0-9]+(?:\.[0-9]+)?){{0,2}}[{WS}]*\)[{WS}]*)+$"))
});
static SAFE_TEXT_ANCHOR: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:start|middle|end)$"));
static SAFE_SCOPE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:col|row|colgroup|rowgroup)$"));
static SAFE_ROLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[a-z-]{2,24}$"));
static SAFE_SPAN: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[0-9]{1,3}$"));
static NUMERIC_ENTITY: LazyLock<Regex> = LazyLock::new(|| pattern(r"&#([0-9]+);"));
static HEX_ENTITY: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&#x([0-9a-f]+);"));
static QUOT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&quot;"));
static APOS: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&#39;|&apos;"));
static LT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&lt;"));
static GT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&gt;"));
static AMP: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)&amp;"));

/// `String(text ?? "")`.
fn shown(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::string(value),
    }
}

/// `String(value)`: a field that isn't there is "undefined".
fn spelled(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn code_point(code: &str) -> String {
    match code.parse::<u32>() {
        Ok(code) if code > 0 && code <= 0x10ffff => char::from_u32(code).unwrap_or('\u{fffd}').to_string(),
        _ => String::new(),
    }
}

fn hex_point(code: &str) -> String {
    match u32::from_str_radix(code, 16) {
        Ok(code) if code > 0 && code <= 0x10ffff => char::from_u32(code).unwrap_or('\u{fffd}').to_string(),
        _ => String::new(),
    }
}

/// The few entities a page may write, read back as the characters they stand for. In this order, so
/// `&amp;lt;` comes out as `&lt;` and stays text.
fn decode_basic_entities(text: &str) -> String {
    let text = QUOT.replace_all(text, "\"");
    let text = APOS.replace_all(&text, "'");
    let text = LT.replace_all(&text, "<");
    let text = GT.replace_all(&text, ">");
    let text = NUMERIC_ENTITY.replace_all(&text, |found: &regex::Captures| code_point(&found[1]));
    let text = HEX_ENTITY.replace_all(&text, |found: &regex::Captures| hex_point(&found[1]));
    AMP.replace_all(&text, "&").into_owned()
}

fn parse_attributes(raw: &str) -> Vec<(String, String)> {
    let chars: Vec<char> = raw.chars().collect();
    let n = chars.len();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < n {
        while i < n && (js::is_space(chars[i]) || chars[i] == '/') {
            i += 1;
        }
        if i >= n {
            break;
        }
        let name_start = i;
        while i < n && !(js::is_space(chars[i]) || matches!(chars[i], '=' | '/' | '>')) {
            i += 1;
        }
        let name: String = chars[name_start..i].iter().collect::<String>().to_lowercase();
        if name.is_empty() {
            break;
        }
        while i < n && js::is_space(chars[i]) {
            i += 1;
        }
        let mut value = String::new();
        if chars.get(i) == Some(&'=') {
            i += 1;
            while i < n && js::is_space(chars[i]) {
                i += 1;
            }
            if matches!(chars.get(i), Some('"' | '\'')) {
                let quote = chars[i];
                i += 1;
                let start = i;
                while i < n && chars[i] != quote {
                    i += 1;
                }
                value = chars[start..i].iter().collect();
                if i < n && chars[i] == quote {
                    i += 1;
                }
            } else {
                let start = i;
                while i < n && !(js::is_space(chars[i]) || chars[i] == '>') {
                    i += 1;
                }
                value = chars[start..i].iter().collect();
            }
        }
        attrs.push((name, js::trim(&decode_basic_entities(&value)).to_owned()));
    }
    attrs
}

/// An attribute that is let through, by its name as it is written out.
enum Attr {
    Same(String),
    Named(&'static str, String),
}

fn sanitize_attribute(tag: &str, name: &str, value: &str) -> Option<Attr> {
    if name.is_empty() || name.starts_with("on") || name.contains(':') {
        return None;
    }
    let same = |value: &str| Some(Attr::Same(value.to_owned()));
    if tag == "img" {
        return match name {
            "src" => SAFE_DATA_IMG.is_match(value).then(|| Attr::Same(value.to_owned())),
            "alt" | "title" => same(js::head(value, 300)),
            "width" | "height" if SAFE_NUMBER.is_match(value) => same(value),
            _ => None,
        };
    }
    if ALLOWED_SVG.contains(&tag) {
        return match name {
            "viewbox" if SAFE_VIEWBOX.is_match(value) => Some(Attr::Named("viewBox", value.to_owned())),
            "d" if SAFE_PATH.is_match(value) && js::len(value) <= 20_000 => same(value),
            "points" if SAFE_POINTS.is_match(value) && js::len(value) <= 10_000 => same(value),
            "fill" | "stroke" if SAFE_COLOR.is_match(value) => same(value),
            "text-anchor" if SAFE_TEXT_ANCHOR.is_match(value) => same(value),
            "transform" if SAFE_TRANSFORM.is_match(value) => same(value),
            "x" | "y" | "x1" | "y1" | "x2" | "y2" | "cx" | "cy" | "r" | "rx" | "ry" | "width" | "height" | "stroke-width" | "opacity"
                if SAFE_NUMBER.is_match(value) =>
            {
                same(value)
            }
            "aria-label" | "title" => same(js::head(value, 200)),
            _ => None,
        };
    }
    // Structure only: no href, no style, no action, no target, no event handler.
    match name {
        "title" | "aria-label" => same(js::head(value, 200)),
        "role" if SAFE_ROLE.is_match(value) => same(value),
        "colspan" | "rowspan" if SAFE_SPAN.is_match(value) => same(value),
        "scope" if SAFE_SCOPE.is_match(value) => same(value),
        "value" | "min" | "max" if SAFE_NUMBER.is_match(value) => same(value),
        "open" if tag == "details" => same(""),
        _ => None,
    }
}

/// The name at the start of a tag's text, and what follows it.
fn tag_name(body: &str) -> Option<(String, &str)> {
    let mut chars = body.char_indices();
    let (_, first) = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    let end = body.char_indices().find(|(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, ':' | '-'))).map_or(body.len(), |(at, _)| at);
    Some((body[..end].to_ascii_lowercase(), &body[end..]))
}

/// Rebuilds a page as inert markup: scripts, styles, forms, frames, links, event handlers and
/// comments go, every navigation target goes, and only structure and plain shapes are kept, each
/// attribute checked. A tag that isn't on the list is dropped and its text stays.
pub fn sanitize_inert_html(raw_html: &str) -> String {
    let input = raw_html;
    let bytes = input.as_bytes();
    let n = input.len();
    let mut i = 0;
    let mut out = String::new();
    let mut open: Vec<String> = Vec::new();
    // Inside a stripped subtree (`<script>…</script>`): its tag and how deep.
    let mut skip: Option<String> = None;
    let mut depth = 0i32;
    while i < n {
        let Some(lt) = input[i..].find('<').map(|at| at + i) else {
            if skip.is_none() {
                out.push_str(&escape_html(&decode_basic_entities(&input[i..])));
            }
            break;
        };
        if lt > i {
            if skip.is_none() {
                out.push_str(&escape_html(&decode_basic_entities(&input[i..lt])));
            }
            i = lt;
        }
        if input[i..].starts_with("<!--") {
            i = input[i + 4..].find("-->").map_or(n, |at| at + i + 4 + 3);
            continue;
        }
        if matches!(bytes.get(i + 1), Some(b'!' | b'?')) {
            i = input[i + 2..].find('>').map_or(n, |at| at + i + 2 + 1);
            continue;
        }
        // To the `>` that isn't inside quotes.
        let mut j = i + 1;
        let mut quote = 0u8;
        while j < n {
            let ch = bytes[j];
            if quote != 0 {
                if ch == quote {
                    quote = 0;
                }
            } else if ch == b'"' || ch == b'\'' {
                quote = ch;
            } else if ch == b'>' {
                break;
            }
            j += 1;
        }
        if j >= n {
            break;
        }
        let raw_tag = js::trim(&input[i + 1..j]);
        i = j + 1;
        if raw_tag.is_empty() {
            continue;
        }
        let is_close = raw_tag.starts_with('/');
        let body = if is_close { js::trim(&raw_tag[1..]) } else { raw_tag };
        let self_close = !is_close && body.ends_with('/');
        let cleaned = if self_close { js::trim(&body[..body.len() - 1]) } else { body };
        let Some((tag, attr_text)) = tag_name(cleaned) else { continue };

        if let Some(skipping) = &skip {
            if &tag == skipping {
                if is_close {
                    depth -= 1;
                    if depth <= 0 {
                        skip = None;
                        depth = 0;
                    }
                } else if !self_close && !VOID.contains(&tag.as_str()) {
                    depth += 1;
                }
            }
            continue;
        }
        if STRIP_WITH_CONTENT.contains(&tag.as_str()) {
            if !is_close && !self_close && !VOID.contains(&tag.as_str()) && !["meta", "link", "base", "embed", "source", "track"].contains(&tag.as_str()) {
                skip = Some(tag);
                depth = 1;
            }
            continue;
        }
        if !(ALLOWED_HTML.contains(&tag.as_str()) || ALLOWED_SVG.contains(&tag.as_str())) {
            // Not dangerous, only not wanted (`<a>`, `<button>`, `<html>`): its text stays.
            continue;
        }
        if is_close {
            if let Some(at) = open.iter().rposition(|held| *held == tag) {
                while open.len() > at {
                    out.push_str(&format!("</{}>", open.pop().unwrap_or_default()));
                }
            }
            continue;
        }
        let mut rendered: Vec<String> = Vec::new();
        for (name, value) in parse_attributes(attr_text) {
            match sanitize_attribute(&tag, &name, &value) {
                None => {}
                Some(Attr::Named(name, value)) => rendered.push(format!("{name}=\"{}\"", escape_html(&value))),
                Some(Attr::Same(value)) if value.is_empty() && name == "open" => rendered.push("open".to_owned()),
                Some(Attr::Same(value)) => rendered.push(format!("{name}=\"{}\"", escape_html(&value))),
            }
        }
        if tag == "svg" && !rendered.iter().any(|attr| attr.starts_with("xmlns=")) {
            rendered.push("xmlns=\"http://www.w3.org/2000/svg\"".to_owned());
        }
        let attrs = if rendered.is_empty() { String::new() } else { format!(" {}", rendered.join(" ")) };
        if VOID.contains(&tag.as_str()) {
            // A picture whose source was not allowed is nothing.
            if tag == "img" && !rendered.iter().any(|attr| attr.starts_with("src=")) {
                continue;
            }
            out.push_str(&format!("<{tag}{attrs}>"));
        } else if self_close && ALLOWED_SVG.contains(&tag.as_str()) {
            out.push_str(&format!("<{tag}{attrs}></{tag}>"));
        } else {
            out.push_str(&format!("<{tag}{attrs}>"));
            open.push(tag);
        }
    }
    while let Some(tag) = open.pop() {
        out.push_str(&format!("</{tag}>"));
    }
    js::trim(&out).to_owned()
}

fn slugify(title: &str) -> String {
    let mut slug = String::new();
    let mut gap = false;
    for c in title.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !slug.is_empty() {
                slug.push('-');
            }
            gap = false;
            slug.push(c);
        } else {
            gap = true;
        }
    }
    let slug = js::head(&slug, 48).to_owned();
    if slug.is_empty() { "panel".to_owned() } else { slug }
}

fn items(block: &Value, key: &str) -> Vec<Value> {
    match block.get(key) {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    }
}

fn number_or_zero(value: Option<&Value>) -> f64 {
    let number = value.map_or(f64::NAN, js::to_number);
    if number.is_nan() { 0.0 } else { number }
}

fn render_static_block(block: &Value) -> String {
    let field = |key: &str| block.get(key);
    let note = |class_note: Option<&Value>| match class_note {
        Some(value) if json::truthy(value) => format!("<small>{}</small>", escape_html(&shown(Some(value)))),
        _ => String::new(),
    };
    match block.text("type") {
        Some("markdown") => format!("<div class=\"snap-block snap-markdown\"><pre class=\"snap-prose\">{}</pre></div>", escape_html(&shown(field("text")))),
        Some("metric") => format!(
            "<div class=\"snap-block snap-metric\"><small>{}</small><strong>{}</strong>{}</div>",
            escape_html(&shown(field("label"))),
            escape_html(&shown(field("value"))),
            note(field("note"))
        ),
        Some("list") => format!(
            "<ul class=\"snap-block snap-list\">{}</ul>",
            items(block, "items").iter().map(|item| format!("<li>{}</li>", escape_html(&shown(Some(item))))).collect::<String>()
        ),
        Some("table") => {
            let head: String = items(block, "columns").iter().map(|col| format!("<th>{}</th>", escape_html(&shown(Some(col))))).collect();
            let rows: String = items(block, "rows")
                .iter()
                .map(|row| {
                    let cells: String = match row {
                        Value::Array(cells) => cells.iter().map(|cell| format!("<td>{}</td>", escape_html(&shown(Some(cell))))).collect(),
                        _ => String::new(),
                    };
                    format!("<tr>{cells}</tr>")
                })
                .collect();
            format!("<div class=\"snap-block snap-table\"><table><thead><tr>{head}</tr></thead><tbody>{rows}</tbody></table></div>")
        }
        Some("bars") => {
            let list = items(block, "items");
            let max = list.iter().map(|item| number_or_zero(item.get("value"))).fold(1.0, f64::max);
            let rows: String = list
                .iter()
                .map(|item| {
                    let pct = ((number_or_zero(item.get("value")) / max) * 100.0).clamp(0.0, 100.0);
                    format!(
                        "<div class=\"snap-bar-row\"><span>{}</span><div class=\"snap-bar-track\"><div class=\"snap-bar-fill\" style=\"width:{}%\"></div></div><b>{}</b></div>",
                        escape_html(&shown(item.get("label"))),
                        js::fixed(pct, 1),
                        escape_html(&spelled(item.get("value")))
                    )
                })
                .collect();
            format!("<figure class=\"snap-block snap-bars\"><figcaption>{}</figcaption>{rows}</figure>", escape_html(&shown(field("label"))))
        }
        Some("progress") => {
            let max = js::to_number(field("max").unwrap_or(&Value::Null));
            let max = if max > 0.0 { max } else { 1.0 };
            let value = number_or_zero(field("value")).min(max).max(0.0);
            let pct = js::round(value / max * 100.0);
            format!(
                "<div class=\"snap-block snap-progress\"><div class=\"snap-progress-head\"><small>{}</small><b>{}%</b></div><div class=\"snap-bar-track\"><div class=\"snap-bar-fill\" style=\"width:{}%\"></div></div>{}</div>",
                escape_html(&shown(field("label"))),
                js::number(pct),
                js::number(pct),
                note(field("note"))
            )
        }
        Some("badges") => format!(
            "<div class=\"snap-block snap-badges\">{}</div>",
            items(block, "items")
                .iter()
                .map(|item| {
                    let tone = item.get("tone").filter(|tone| json::truthy(tone)).map_or_else(|| "neutral".to_owned(), js::string);
                    format!("<span class=\"snap-badge tone-{}\">{}</span>", escape_html(&tone), escape_html(&shown(item.get("label"))))
                })
                .collect::<String>()
        ),
        Some("line") => {
            let labels: String = items(block, "labels").iter().map(|label| format!("<th>{}</th>", escape_html(&shown(Some(label))))).collect();
            let series: String = items(block, "series")
                .iter()
                .map(|series| {
                    let values: String = items(series, "values").iter().map(|value| format!("<td>{}</td>", escape_html(&js::string(value)))).collect();
                    format!("<tr><th>{}</th>{values}</tr>", escape_html(&shown(series.get("name"))))
                })
                .collect();
            format!(
                "<div class=\"snap-block snap-table\"><div class=\"snap-caption\">{}</div><table><thead><tr><th>Series</th>{labels}</tr></thead><tbody>{series}</tbody></table></div>",
                escape_html(&shown(field("label")))
            )
        }
        _ => String::new(),
    }
}

/// A heading and what is under it: the keys of an object as a table, anything else as text.
fn render_key_value_section(heading: &str, value: &Value) -> String {
    if value.is_null() {
        return String::new();
    }
    if let Value::Object(entries) = value {
        if entries.is_empty() {
            return String::new();
        }
        let rows: String = entries
            .iter()
            .map(|(key, value)| {
                let display = match value {
                    Value::Object(_) | Value::Array(_) => js::stringify(value),
                    Value::Null => String::new(),
                    other => js::string(other),
                };
                format!("<tr><th>{}</th><td>{}</td></tr>", escape_html(key), escape_html(&display))
            })
            .collect();
        return format!(
            "<section class=\"snap-block snap-table\"><div class=\"snap-caption\">{}</div><table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody>{rows}</tbody></table></section>",
            escape_html(heading)
        );
    }
    let text = match value {
        Value::String(text) => text.clone(),
        other => js::stringify_indented(other, 2),
    };
    format!(
        "<section class=\"snap-block\"><div class=\"snap-caption\">{}</div><pre class=\"snap-prose\">{}</pre></section>",
        escape_html(heading),
        escape_html(&text)
    )
}

fn render_baked_tables(tables: &Map) -> String {
    tables
        .iter()
        .filter_map(|(name, table)| {
            let columns = items(table, "columns");
            let rows = items(table, "rows");
            if columns.is_empty() {
                return None;
            }
            let truncated = if table.truthy("truncated") { " (truncated)" } else { "" };
            let head: String = columns.iter().map(|col| format!("<th>{}</th>", escape_html(&shown(Some(col))))).collect();
            let body: String = rows
                .iter()
                .map(|row| {
                    let cells: String = columns
                        .iter()
                        .map(|col| {
                            let cell = col.as_str().map_or(Value::Null, |key| row.at(key).clone());
                            format!("<td>{}</td>", escape_html(&if cell.is_null() { String::new() } else { js::string(&cell) }))
                        })
                        .collect();
                    format!("<tr>{cells}</tr>")
                })
                .collect();
            Some(format!(
                "<section class=\"snap-block snap-table\"><div class=\"snap-caption\">{}{truncated}</div><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></section>",
                escape_html(name)
            ))
        })
        .collect()
}

fn static_styles() -> String {
    format!(
        "\n:root{{{};--snap-bg:#ffffff;--snap-surface:#f7f7f8;--snap-line:#e4e4e7;--snap-ink:#111113;--snap-muted:#66666e}}\n{}",
        bk_cards::frame_look::light_vars(),
        r#"@media(prefers-color-scheme:dark){:root{--snap-bg:#111113;--snap-surface:#1a1a1e;--snap-line:#2c2c32;--snap-ink:#f4f4f6;--snap-muted:#a1a1aa}}
:where(:root){font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:var(--snap-ink);background:var(--snap-bg)}
:where(html,body){margin:0;padding:0}
.snap-shell{max-width:860px;margin:0 auto;padding:24px 20px 40px;display:flex;flex-direction:column;gap:16px}
.snap-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1px solid var(--snap-line);padding-bottom:12px}
.snap-head h1{margin:0;font-size:20px;line-height:1.25}
.snap-meta{font-size:12px;color:var(--snap-muted)}
.snap-block{background:var(--snap-surface);border:1px solid var(--snap-line);border-radius:12px;padding:14px 16px}
.snap-metric{display:flex;flex-direction:column;gap:4px}
.snap-metric strong{font-size:28px;line-height:1.15}
.snap-metric small,.snap-caption{font-size:12px;color:var(--snap-muted);margin-bottom:6px;display:block}
.snap-prose{margin:0;white-space:pre-wrap;font:inherit;word-break:break-word}
.snap-list{margin:0;padding-left:20px}
.snap-table{overflow-x:auto}
.snap-table table{width:100%;border-collapse:collapse;font-size:13px}
.snap-table th,.snap-table td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--snap-line)}
.snap-bars{margin:0;display:flex;flex-direction:column;gap:8px}
.snap-bar-row{display:grid;grid-template-columns:120px 1fr auto;gap:10px;align-items:center}
.snap-bar-track{height:8px;border-radius:999px;background:var(--snap-line);overflow:hidden}
.snap-bar-fill{height:100%;background:var(--snap-ink);border-radius:999px}
.snap-progress-head{display:flex;justify-content:space-between;margin-bottom:6px}
.snap-badges{display:flex;flex-wrap:wrap;gap:6px}
.snap-badge{font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--snap-line)}
.botkins-snapshot-tables{display:flex;flex-direction:column;gap:12px}
"#
    )
}

/// What a snapshot needs of the panel's pages and databases.
pub trait SnapshotFrames {
    /// The page of an html block, as its bot wrote it. Refuses when the view is gone.
    fn html(&self, frame: &str) -> Result<String>;
    /// The data kept with the page, or null.
    fn data(&self, frame: &str) -> Result<Value>;
    fn has_sqlite(&self, frame: &str) -> bool;
    /// The tables of the page's database, `{ name: { columns, rows, truncated } }`.
    fn static_tables(&self, frame: &str) -> Result<Map>;
}

/// Whether any html block of the panel has a database of its own.
pub fn panel_has_sqlite_frames(panel: &Value, frames: Option<&dyn SnapshotFrames>) -> bool {
    let Some(frames) = frames else { return false };
    panel.list("blocks").iter().any(|block| block.text("type") == Some("html") && block.text("frame").is_some_and(|frame| frames.has_sqlite(frame)))
}

/// A panel as one page with its data in it and nothing alive: `{ name, title, html, capturedAt,
/// includesSqlite }`. `captured_at` is the time the page says it was made.
pub fn build_static_panel_snapshot(panel: &Value, frames: &dyn SnapshotFrames, captured_at: i64, include_sqlite_tables: bool) -> Result<Value> {
    let title = match panel.get("title") {
        None | Some(Value::Null) => "Panel".to_owned(),
        Some(title) => js::string(title),
    };
    let blocks = panel.list("blocks");
    let state = match panel.get("state") {
        Some(state) if state.is_object() || (state.is_array() && json::truthy(state)) => state.clone(),
        _ => json!({}),
    };
    let html_blocks: Vec<&Value> = blocks.iter().filter(|block| block.text("type") == Some("html") && block.text("frame").is_some()).collect();
    let other_blocks: Vec<&Value> = blocks.iter().filter(|block| block.text("type") != Some("html")).collect();

    let stamp = time::iso(captured_at);
    if stamp.len() < 16 {
        return Err(Error::new("Invalid time value"));
    }
    let name = format!("{}-snapshot-{}.html", slugify(&title), &stamp[..10]);
    let stamp_text = format!("{} UTC", stamp.replace('T', " ").chars().take(16).collect::<String>());

    let mut sections: Vec<String> = Vec::new();
    for block in other_blocks {
        let rendered = render_static_block(block);
        if !rendered.is_empty() {
            sections.push(rendered);
        }
    }
    let mut includes_sqlite = false;
    let mut table_sections: Vec<String> = Vec::new();
    for (at, block) in html_blocks.iter().enumerate() {
        let frame = block.text("frame").unwrap_or_default();
        let raw_html = frames.html(frame)?;
        let raw_data = frames.data(frame)?;
        let inert = sanitize_inert_html(&raw_html);
        if !inert.is_empty() {
            sections.push(format!("<section class=\"snap-block snap-html\">{inert}</section>"));
        }
        if !raw_data.is_null() {
            let label = if html_blocks.len() > 1 { format!("Panel data ({})", at + 1) } else { "Panel data".to_owned() };
            let markup = render_key_value_section(&label, &raw_data);
            if !markup.is_empty() {
                sections.push(markup);
            }
        }
        if include_sqlite_tables && frames.has_sqlite(frame) {
            let tables = frames.static_tables(frame)?;
            if !tables.is_empty() {
                includes_sqlite = true;
                let rendered = render_baked_tables(&tables);
                if !rendered.is_empty() {
                    table_sections.push(rendered);
                }
            }
        }
    }
    let state_markup = render_key_value_section("Saved state", &state);
    if !state_markup.is_empty() {
        sections.push(state_markup);
    }
    if !table_sections.is_empty() {
        sections.push(format!(
            "<section class=\"botkins-snapshot-tables\" aria-label=\"Snapshot database tables\"><div class=\"snap-meta\">Snapshot database tables · {}</div>{}</section>",
            escape_html(&stamp_text),
            table_sections.concat()
        ));
    }
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{STATIC_SNAPSHOT_CSP}\"><meta name=\"referrer\" content=\"no-referrer\"><meta name=\"botkins-snapshot\" content=\"static\"><title>{} · Static Snapshot</title><style>{}</style></head><body><main class=\"snap-shell\"><header class=\"snap-head\"><h1>{}</h1><span class=\"snap-meta\">Static snapshot · {}</span></header>{}</main></body></html>",
        escape_html(&title),
        static_styles(),
        escape_html(&title),
        escape_html(&stamp_text),
        sections.concat()
    );
    Ok(json!({"name": name, "title": title, "html": html, "capturedAt": captured_at, "includesSqlite": includes_sqlite}))
}
