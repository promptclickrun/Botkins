//! What a screen action is allowed to be. A phone or a model sends actions; they are checked and tidied here, whole or not at all, before
//! anything touches the screen.
//!
//! Follows `cleanEvents` and its limits in link/input.mjs, and `jpegSize` in link/screen.mjs.

use bk_base::{Error, Json, Map, Result, Value, js, json};

/// The most actions one call may carry.
pub const MAX_EVENTS: usize = 64;
/// What 64 actions may grow to once text is split at new lines and tabs.
pub const MAX_EXPANDED: usize = 256;
/// The most characters of one text action.
pub const MAX_TEXT: usize = 2000;
/// Keys that are named, not typed.
pub const KEYS: [&str; 14] = ["enter", "tab", "escape", "backspace", "delete", "space", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"];
/// Keys that are held with another.
pub const MODIFIERS: [&str; 5] = ["cmd", "ctrl", "alt", "shift", "super"];
/// What is said when the computer has not given the app the right to act.
pub const NEED_ACCESSIBILITY: &str = "Allow accessibility for this app in System Settings › Privacy & Security.";
const POINTER: [&str; 6] = ["move", "down", "up", "click", "doubleClick", "rightClick"];
const SCROLL_MAX: f64 = 1000.0;

fn bad() -> Error {
    Error::new("That screen action isn't valid.")
}

fn fraction(value: &Value) -> Result<f64> {
    let number = value.as_f64().filter(|number| number.is_finite()).ok_or_else(bad)?;
    Ok(number.clamp(0.0, 1.0))
}

fn distance(value: &Value) -> Result<f64> {
    let number = value.as_f64().filter(|number| number.is_finite()).ok_or_else(bad)?;
    Ok(js::round(number.clamp(-SCROLL_MAX, SCROLL_MAX)))
}

/// A key as the injectors take it: a name from [`KEYS`], or one printable character.
fn clean_key(key: &Value) -> Result<String> {
    let key = key.as_str().ok_or_else(bad)?;
    let lower = key.to_lowercase();
    if KEYS.contains(&lower.as_str()) {
        return Ok(lower);
    }
    let mut chars = key.chars();
    let code = match (chars.next(), chars.next()) {
        (Some(only), None) => only as u32,
        _ => 0,
    };
    if code < 32 || code == 127 || (0x80..=0x9f).contains(&code) || code == 0 {
        return Err(bad());
    }
    Ok(key.to_owned())
}

fn point(kind: &str, event: &Value) -> Result<Map> {
    let mut out = Map::new();
    out.insert("type".into(), kind.into());
    out.insert("x".into(), json::number(fraction(event.at("x"))?));
    out.insert("y".into(), json::number(fraction(event.at("y"))?));
    Ok(out)
}

fn typed(kind: &str, fields: &[(&str, &str)]) -> Value {
    let mut out = Map::new();
    out.insert("type".into(), kind.into());
    for (key, value) in fields {
        out.insert((*key).into(), (*value).into());
    }
    Value::Object(out)
}

/// Checks what was sent and gives the actions to post, and whether a button is still held. Numbers are held to their range, a key must be
/// from the list, and anything else is refused whole. Text with a new line becomes text, Enter, text. `pressed` says whether a button is
/// held from an earlier call, so a move while it is down is a drag.
pub fn clean_events(events: &Value, mut pressed: bool) -> Result<(Vec<Value>, bool)> {
    let events = events.as_array().ok_or_else(bad)?;
    if events.len() > MAX_EVENTS {
        return Err(Error::new(format!("Send up to {MAX_EVENTS} screen actions at a time.")));
    }
    let mut out = Vec::new();
    for event in events {
        if !event.is_object() && !event.is_array() {
            return Err(bad());
        }
        let kind = event.text("type").unwrap_or_default();
        if POINTER.contains(&kind) {
            let mut at = point(kind, event)?;
            if kind == "move" && pressed {
                at.insert("drag".into(), true.into());
            }
            out.push(Value::Object(at));
            if kind == "down" {
                pressed = true;
            } else if kind != "move" {
                pressed = false;
            }
        } else if kind == "scroll" {
            let mut at = point(kind, event)?;
            at.insert("dx".into(), json::number(distance(event.at("dx"))?));
            at.insert("dy".into(), json::number(distance(event.at("dy"))?));
            out.push(Value::Object(at));
        } else if kind == "text" {
            let text = event.text("text").filter(|text| js::len(text) <= MAX_TEXT);
            let Some(text) = text else { return Err(Error::new(format!("Type up to {} characters at a time.", js::grouped(MAX_TEXT as f64)))) };
            let text = text.replace("\r\n", "\n").replace('\r', "\n");
            let text: String = text.chars().filter(|c| !matches!(*c as u32, 0..=8 | 0x0b..=0x1f | 0x7f)).collect();
            for (index, line) in text.split('\n').enumerate() {
                if index > 0 {
                    out.push(typed("key", &[("key", "enter")]));
                }
                for (at, piece) in line.split('\t').enumerate() {
                    if at > 0 {
                        out.push(typed("key", &[("key", "tab")]));
                    }
                    if !piece.is_empty() {
                        out.push(typed("text", &[("text", piece)]));
                    }
                }
            }
        } else if kind == "key" {
            let modifiers = if event.has("modifiers") { event.at("modifiers") } else { &Value::Array(Vec::new()) };
            let Some(list) = modifiers.as_array().filter(|list| list.len() <= MODIFIERS.len()) else { return Err(bad()) };
            if list.iter().any(|modifier| !modifier.as_str().is_some_and(|modifier| MODIFIERS.contains(&modifier))) {
                return Err(bad());
            }
            let mut entry = Map::new();
            entry.insert("type".into(), "key".into());
            entry.insert("key".into(), clean_key(event.at("key"))?.into());
            if !list.is_empty() {
                let mut unique: Vec<Value> = Vec::new();
                for modifier in list {
                    if !unique.contains(modifier) {
                        unique.push(modifier.clone());
                    }
                }
                entry.insert("modifiers".into(), Value::Array(unique));
            }
            out.push(Value::Object(entry));
        } else {
            return Err(bad());
        }
    }
    Ok((out, pressed))
}

/// The size of a JPEG, read from its header: width and height.
pub fn jpeg_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    while at + 9 < bytes.len() {
        if bytes[at] != 0xff {
            return None;
        }
        let marker = bytes[at + 1];
        // The frame header: every start-of-frame marker except the table ones (C4, C8, CC).
        if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
            let height = u32::from(u16::from_be_bytes([bytes[at + 5], bytes[at + 6]]));
            let width = u32::from(u16::from_be_bytes([bytes[at + 7], bytes[at + 8]]));
            return Some((width, height));
        }
        at += 2 + usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
    }
    None
}
