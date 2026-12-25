//! Text and numbers as JavaScript counts and writes them.

use std::fmt::Write as _;

use serde::Deserialize as _;
use serde_json::Value;

use crate::json::whole;

/// White space as `trim` and `\s` see it. It differs from [`char::is_whitespace`]: U+0085 is not in
/// it, U+FEFF is.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

pub fn trim_start(text: &str) -> &str {
    text.trim_start_matches(is_space)
}

pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

/// `text.replace(/\s+/g, " ").trim()`: one line of words.
pub fn one_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for word in text.split(is_space).filter(|word| !word.is_empty()) {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// `text.length`: UTF-16 units.
pub fn len(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.chars().map(char::len_utf16).sum() }
}

/// The byte where the unit `at` begins. Inside a character of two units, that character's start.
fn byte_at(text: &str, at: usize) -> usize {
    if text.is_ascii() {
        return at.min(text.len());
    }
    let mut units = 0;
    for (byte, c) in text.char_indices() {
        if units + c.len_utf16() > at {
            return byte;
        }
        units += c.len_utf16();
    }
    text.len()
}

/// The byte where the characters after the unit `at` begin. Inside a character, that is its end.
fn byte_from(text: &str, at: usize) -> usize {
    let byte = byte_at(text, at);
    let inside = !text.is_ascii() && byte < text.len() && len(&text[..byte]) < at;
    if inside { byte + text[byte..].chars().next().map_or(0, char::len_utf8) } else { byte }
}

/// `text.slice(start, end)` for `0 <= start`. A character that would be cut in half is left out.
pub fn slice(text: &str, start: usize, end: usize) -> &str {
    if end <= start {
        return "";
    }
    let from = byte_from(text, start);
    &text[from..byte_at(text, end).max(from)]
}

/// `text.slice(0, end)`.
pub fn head(text: &str, end: usize) -> &str {
    &text[..byte_at(text, end)]
}

/// `text.slice(-count)`.
pub fn tail(text: &str, count: usize) -> &str {
    let length = len(text);
    if count >= length { text } else { &text[byte_from(text, length - count)..] }
}

/// At most `limit` units, the last of them "…" when something was cut.
pub fn ellipsis(text: &str, limit: usize) -> String {
    if len(text) <= limit { text.to_owned() } else { format!("{}…", head(text, limit.saturating_sub(1))) }
}

/// What follows `prefix`, which may be written in any letter case. (A slice at the prefix's length ends the program where a
/// character lies across that place: an apostrophe a phone types has three bytes.)
pub fn after<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let (head, rest) = text.split_at_checked(prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then_some(rest)
}

/// `String(number)`.
pub fn number(value: f64) -> String {
    if value.is_finite() {
        ryu_js::Buffer::new().format_finite(value).to_owned()
    } else if value.is_nan() {
        "NaN".into()
    } else if value > 0.0 {
        "Infinity".into()
    } else {
        "-Infinity".into()
    }
}

/// `value.toFixed(digits)`. A tie goes up, not to the even digit.
pub fn fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return number(value);
    }
    ryu_js::Buffer::new().format_to_fixed(value, u8::try_from(digits.min(100)).unwrap_or(100)).to_owned()
}

/// `Math.round(value)`: a half goes up, also below zero.
pub fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `value.toLocaleString("en-US")`: thousands apart, at most three decimals.
pub fn grouped(value: f64) -> String {
    if !value.is_finite() {
        return if value.is_nan() {
            "NaN".into()
        } else if value > 0.0 {
            "∞".into()
        } else {
            "-∞".into()
        };
    }
    let written = decimal(value.abs(), 3);
    let (integer, fraction) = written.split_once('.').unwrap_or((&written, ""));
    let mut out = String::new();
    if value.is_sign_negative() {
        out.push('-');
    }
    for (index, digit) in integer.chars().enumerate() {
        if index > 0 && (integer.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    let fraction = fraction.trim_end_matches('0');
    if !fraction.is_empty() {
        let _ = write!(out, ".{fraction}");
    }
    out
}

/// The shortest decimal of a number, cut to `digits` decimals with a half going up.
fn decimal(value: f64, digits: usize) -> String {
    // Rounded on the digits a person sees, as Intl does, not on the binary value behind them.
    let shown = format!("{value}");
    let (integer, fraction) = shown.split_once('.').unwrap_or((&shown, ""));
    if fraction.len() <= digits {
        return shown;
    }
    let mut kept: Vec<u8> = integer.bytes().chain(fraction.bytes().take(digits)).collect();
    if fraction.as_bytes()[digits] >= b'5' {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            if kept[at] == b'9' {
                kept[at] = b'0';
            } else {
                kept[at] += 1;
                break;
            }
        }
    }
    let split = kept.len() - digits;
    let text = String::from_utf8(kept).unwrap_or_default();
    format!("{}.{}", &text[..split], &text[split..])
}

/// `String(value)`.
pub fn string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(yes) => yes.to_string(),
        Value::Number(_) => number(value.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(|item| if item.is_null() { String::new() } else { string(item) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `Number(value)` for JSON values.
pub fn to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(yes) => f64::from(u8::from(*yes)),
        Value::Number(_) => value.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => parse_number(text),
        Value::Array(items) if items.is_empty() => 0.0,
        Value::Array(items) if items.len() == 1 => parse_number(&string(&items[0])),
        Value::Array(_) | Value::Object(_) => f64::NAN,
    }
}

/// `Number(text)`.
pub fn parse_number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0b", 2), ("0B", 2), ("0o", 8), ("0O", 8)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |value| value as f64);
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if text.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b'e' | b'E' | b'+' | b'-')) => text.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `JSON.stringify(value)`: as serde writes it, with JavaScript's numbers.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, None, 0, &mut out);
    out
}

/// `JSON.stringify(value, null, indent)`.
pub fn stringify_indented(value: &Value, indent: usize) -> String {
    let mut out = String::new();
    write_json(value, (indent > 0).then_some(indent), 0, &mut out);
    out
}

fn write_json(value: &Value, indent: Option<usize>, depth: usize, out: &mut String) {
    let line = |out: &mut String, depth: usize| {
        if let Some(indent) = indent {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', indent * depth));
        }
    };
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(yes) => out.push_str(if *yes { "true" } else { "false" }),
        Value::Number(plain) => match plain.as_i64() {
            Some(plain) if plain.unsigned_abs() <= 1 << 53 => {
                let _ = write!(out, "{plain}");
            }
            _ => out.push_str(&number(plain.as_f64().unwrap_or(0.0))),
        },
        Value::String(text) => out.push_str(&quoted(text)),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                write_json(item, indent, depth + 1, out);
            }
            if !items.is_empty() {
                line(out, depth);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            out.push('{');
            for (index, (key, field)) in fields.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                out.push_str(&quoted(key));
                out.push_str(if indent.is_some() { ": " } else { ":" });
                write_json(field, indent, depth + 1, out);
            }
            if !fields.is_empty() {
                line(out, depth);
            }
            out.push('}');
        }
    }
}

/// A text as JSON.
pub fn quoted(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
}

/// `JSON.parse(text)`. A text cut through the middle of an emoji is written with half a character,
/// which JavaScript reads and Rust text can't hold: it is read as `U+FFFD`.
pub fn parse(text: &str) -> serde_json::Result<Value> {
    serde_json::from_str(text).or_else(|error| mended(text).map_or(Err(error), |text| serde_json::from_str(&text)))
}

/// Most levels [`parse_deep`] reads. Chromium nests a message up to 300 levels, and what carries it adds a few.
const DEEPEST: usize = 512;

/// [`parse`] for a message that may be nested deeper than the 128 levels serde_json reads by itself,
/// such as the whole document of a page. Deeper than 512 levels is refused, so that no text can use
/// up the stack.
pub fn parse_deep(text: &str) -> serde_json::Result<Value> {
    let read = |text: &str| {
        let mut reader = serde_json::Deserializer::from_str(text);
        reader.disable_recursion_limit();
        let value = Value::deserialize(&mut reader)?;
        reader.end().map(|()| value)
    };
    parse(text).or_else(|error| {
        if !(128..=DEEPEST).contains(&levels(text)) {
            return Err(error);
        }
        read(text).or_else(|error| mended(text).map_or(Err(error), |text| read(&text)))
    })
}

/// How many levels of lists and objects a JSON text has.
fn levels(text: &str) -> usize {
    let (mut now, mut most) = (0usize, 0);
    let mut bytes = text.bytes();
    let mut quoted = false;
    while let Some(byte) = bytes.next() {
        match byte {
            b'"' => quoted = !quoted,
            b'\\' if quoted => drop(bytes.next()),
            b'[' | b'{' if !quoted => {
                now += 1;
                most = most.max(now);
            }
            b']' | b'}' if !quoted => now = now.saturating_sub(1),
            _ => {}
        }
    }
    most
}

/// The same JSON with every `\uD800`–`\uDFFF` that has no other half as `\uFFFD`; nothing when there
/// is none.
fn mended(text: &str) -> Option<String> {
    let unit = |at: usize| -> Option<u16> {
        let escape = text.as_bytes().get(at..at + 6)?;
        let digits = escape.strip_prefix(b"\\u")?;
        u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
    };
    let mut out = String::new();
    let (mut copied, mut at) = (0, 0);
    while let Some(found) = text.as_bytes().get(at..).and_then(|rest| rest.iter().position(|byte| *byte == b'\\')) {
        at += found;
        match unit(at) {
            Some(0xD800..0xDC00) if matches!(unit(at + 6), Some(0xDC00..0xE000)) => at += 12,
            Some(0xD800..0xE000) => {
                out.push_str(&text[copied..at]);
                out.push_str("\\uFFFD");
                at += 6;
                copied = at;
            }
            // Any other escape, so that the second of `\\\\` isn't taken for the start of one.
            _ => at += 2,
        }
    }
    (copied > 0).then(|| out + &text[copied..])
}

/// `Number.isInteger(value)`, with its value.
pub fn integer(value: &Value) -> Option<i64> {
    whole(value)
}

/// `encodeURIComponent(text)`.
pub fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// `decodeURIComponent(text)`, or nothing when it throws.
pub fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = bytes.get(at + 1..at + 3).and_then(|hex| std::str::from_utf8(hex).ok())?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}
