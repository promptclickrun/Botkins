//! A strict reader for the XML of a feed, as `sax.parser(true)` reads it in `feed-headlines.mjs`: it tells what opens, what is
//! said, what closes, and fails on anything that is not well formed, so a broken feed is dropped whole.
//!
//! Only what a feed needs: no DTD, no namespaces, the five XML entities, numeric references and the usual named HTML ones.
//!
//! Like sax, which reports a problem it meets while reading as an error that the caller sees only when it closes the parser, but does not
//! throw for what it finds at the very end (a root left open, a tag or a comment cut off): the stories read before that are kept.

/// What the reader meets.
pub enum Event<'a> {
    /// A tag opened, with its attributes in the order written.
    Open { name: &'a str, attributes: &'a [(String, String)] },
    /// Text between tags, entities decoded.
    Text(String),
    /// A CDATA section, as it is.
    CData(String),
    /// A tag closed.
    Close(&'a str),
}

/// The named entities the reader and the title cleaner know: the XML five and the usual ones of headlines.
pub const NAMED_ENTITIES: &[(&str, &str)] = &[
    ("amp", "&"),
    ("lt", "<"),
    ("gt", ">"),
    ("quot", "\""),
    ("apos", "'"),
    ("nbsp", "\u{a0}"),
    ("copy", "©"),
    ("reg", "®"),
    ("trade", "™"),
    ("hellip", "…"),
    ("mdash", "—"),
    ("ndash", "–"),
    ("lsquo", "‘"),
    ("rsquo", "’"),
    ("ldquo", "“"),
    ("rdquo", "”"),
    ("laquo", "«"),
    ("raquo", "»"),
    ("bull", "•"),
    ("middot", "·"),
    ("euro", "€"),
    ("pound", "£"),
    ("yen", "¥"),
    ("cent", "¢"),
    ("sect", "§"),
    ("deg", "°"),
    ("plusmn", "±"),
    ("times", "×"),
    ("divide", "÷"),
    ("eacute", "é"),
    ("egrave", "è"),
    ("ecirc", "ê"),
    ("aacute", "á"),
    ("agrave", "à"),
    ("acirc", "â"),
    ("auml", "ä"),
    ("ouml", "ö"),
    ("uuml", "ü"),
    ("szlig", "ß"),
    ("ntilde", "ñ"),
    ("ccedil", "ç"),
    ("iacute", "í"),
    ("oacute", "ó"),
    ("uacute", "ú"),
    ("Eacute", "É"),
    ("Ouml", "Ö"),
    ("Uuml", "Ü"),
    ("Auml", "Ä"),
];

/// What `&#N;` and `&#xN;` name in a page: the Windows-1252 letters for the C1 range, and U+FFFD for what is no character.
pub fn numeric_entity(code: u32, html: bool) -> Option<char> {
    if html && (0x80..=0x9f).contains(&code) {
        const WINDOWS_1252: [u32; 32] = [
            0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c,
            0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
        ];
        return char::from_u32(WINDOWS_1252[(code - 0x80) as usize]);
    }
    if code == 0 || code > 0x10ffff || (0xd800..=0xdfff).contains(&code) {
        return if html { Some('\u{fffd}') } else { None };
    }
    char::from_u32(code)
}

/// Decodes `&...;` references in text. None when one is not known, which a strict reader refuses.
fn decode(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let end = after.find(';')?;
        let name = &after[..end];
        if let Some(number) = name.strip_prefix('#') {
            let code = match number.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => number.parse::<u32>().ok()?,
            };
            out.push(numeric_entity(code, false)?);
        } else {
            out.push_str(NAMED_ENTITIES.iter().find(|(known, _)| *known == name)?.1);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

fn is_name_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == ':'
}

fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | ':' | '-' | '.')
}

fn is_blank(c: char) -> bool {
    matches!(c, ' ' | '\n' | '\r' | '\t')
}

/// Reads the whole text, telling `on` what happens. An error is the sentence of why the text is no feed.
pub fn read(xml: &str, mut on: impl FnMut(Event) -> Result<(), String>) -> Result<(), String> {
    let xml = xml.strip_prefix('\u{feff}').unwrap_or(xml);
    let mut stack: Vec<String> = Vec::new();
    let (mut saw_root, mut closed_root) = (false, false);
    let mut rest = xml;
    while !rest.is_empty() {
        let (text, open) = match rest.find('<') {
            Some(open) => (&rest[..open], Some(open)),
            None => (rest, None),
        };
        if !text.is_empty() {
            if saw_root && !closed_root {
                on(Event::Text(decode(text).ok_or("Invalid character entity")?))?;
            } else if !text.chars().all(is_blank) {
                return Err("Text data outside of root node.".into());
            }
        }
        let Some(open) = open else { break };
        rest = &rest[open..];
        if let Some(body) = rest.strip_prefix("<!--") {
            let Some(end) = body.find("-->") else { return Ok(()) };
            rest = &body[end + 3..];
        } else if let Some(body) = rest.strip_prefix("<![CDATA[") {
            let Some(end) = body.find("]]>") else { return Ok(()) };
            if !stack.is_empty() {
                on(Event::CData(body[..end].to_owned()))?;
            }
            rest = &body[end + 3..];
        } else if rest.starts_with("<!") {
            return Err("Feed DTDs are not allowed.".into());
        } else if let Some(body) = rest.strip_prefix("<?") {
            let Some(end) = body.find("?>") else { return Ok(()) };
            rest = &body[end + 2..];
        } else if let Some(body) = rest.strip_prefix("</") {
            let Some(end) = body.find('>') else { return Ok(()) };
            let name = js_trim_end(&body[..end]);
            if stack.last().map(String::as_str) != Some(name) {
                return Err("Unexpected close tag".into());
            }
            stack.pop();
            on(Event::Close(name))?;
            closed_root |= stack.is_empty();
            rest = &body[end + 1..];
        } else {
            let body = &rest[1..];
            let mut chars = body.char_indices();
            if !chars.next().is_some_and(|(_, c)| is_name_start(c)) {
                return Err("Invalid character in tag name".into());
            }
            let name_end = body.find(|c: char| !is_name_char(c)).unwrap_or(body.len());
            let name = &body[..name_end];
            let mut cursor = &body[name_end..];
            let mut attributes: Vec<(String, String)> = Vec::new();
            let self_closing = loop {
                cursor = cursor.trim_start_matches(is_blank);
                if cursor.is_empty() {
                    return Ok(());
                }
                if let Some(after) = cursor.strip_prefix("/>") {
                    cursor = after;
                    break true;
                }
                if let Some(after) = cursor.strip_prefix('>') {
                    cursor = after;
                    break false;
                }
                let key_end = cursor.find(|c: char| !is_name_char(c)).unwrap_or(cursor.len());
                if key_end == 0 || !cursor.chars().next().is_some_and(is_name_start) {
                    return Err("Invalid attribute name".into());
                }
                let key = &cursor[..key_end];
                let after_key = cursor[key_end..].trim_start_matches(is_blank);
                if after_key.is_empty() {
                    return Ok(());
                }
                let Some(after_eq) = after_key.strip_prefix('=') else { return Err("Attribute without value".into()) };
                let after_eq = after_eq.trim_start_matches(is_blank);
                let quote = after_eq.chars().next().filter(|c| matches!(c, '"' | '\'')).ok_or("Unquoted attribute value")?;
                let value_body = &after_eq[1..];
                let Some(value_end) = value_body.find(quote) else { return Ok(()) };
                let value = decode(&value_body[..value_end]).ok_or("Invalid character entity")?;
                attributes.push((key.to_owned(), value));
                cursor = &value_body[value_end + 1..];
            };
            saw_root = true;
            on(Event::Open { name, attributes: &attributes })?;
            if self_closing {
                on(Event::Close(name))?;
                closed_root |= stack.is_empty();
            } else {
                stack.push(name.to_owned());
            }
            rest = cursor;
        }
    }
    Ok(())
}

fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_blank)
}
