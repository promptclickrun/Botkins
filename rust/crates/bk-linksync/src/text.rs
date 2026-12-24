//! A reply on its way to a device that shows it as it is written: only what the device hasn't got,
//! cut where a reader can stop.
//!
//! Places are counted as JavaScript counts them, in UTF-16 units: the device counts so.
//!
//! Follows the text half of desktop/desktop/link/parts.mjs.

use bk_base::{Json, JsonMut, Value, js, json};

use crate::parts::Text;

/// A device that asked for text in chunks gets thoughts, and any text that waits for a sentence's
/// end, at most this often.
pub const CHUNK_MS: i64 = 2000;
/// How often a reply goes out on a direct link, and through the relay.
pub const CHUNK_DIRECT_MS: i64 = 125;
pub const CHUNK_RELAY_MS: i64 = 200;
/// The slowest it goes while the way is congested.
const PRESSURE_DIRECT_MS: i64 = 600;
const PRESSURE_RELAY_MS: i64 = 900;
/// Text held back for want of a complete sentence goes anyway after this long, or once it is this
/// long.
pub const HOLD_MAX_MS: i64 = 6000;
const HOLD_MAX_CHARS: usize = 1200;

/// How far a device is in a reply.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    pub id: String,
    pub stream: usize,
    pub thinking: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Suffix {
    pub from: usize,
    pub add: String,
}

impl Suffix {
    pub fn end(&self) -> usize {
        self.from + js::len(&self.add)
    }
}

/// What a device hasn't got of a reply.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Delta {
    pub id: String,
    pub stream: Suffix,
    pub thinking: Suffix,
    pub preview: Option<Value>,
}

impl Delta {
    pub fn value(&self) -> Value {
        let suffix = |suffix: &Suffix| json!({"from": suffix.from, "add": suffix.add});
        let mut value = json!({"id": self.id, "stream": suffix(&self.stream), "thinking": suffix(&self.thinking)});
        value.set("preview", self.preview.clone());
        value
    }

    /// Where the device is once it has this.
    pub fn cursor(&self) -> Cursor {
        Cursor { id: self.id.clone(), stream: self.stream.end(), thinking: self.thinking.end() }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum News {
    /// It has everything.
    Nothing,
    /// The reply it holds is over.
    Clear,
    More(Delta),
}

/// What is missing for a device that is here.
pub fn text_delta(text: Option<&Text>, cursor: Option<&Cursor>) -> News {
    let Some(text) = text else { return if cursor.is_some() { News::Clear } else { News::Nothing } };
    let (stream, thinking) = (js::len(&text.stream), js::len(&text.thinking));
    let here = cursor.filter(|cursor| cursor.id == text.id && cursor.stream <= stream && cursor.thinking <= thinking);
    if here.is_some_and(|cursor| cursor.stream == stream && cursor.thinking == thinking) {
        return News::Nothing;
    }
    let suffix = |body: &str, from: usize, end: usize| Suffix { from, add: js::slice(body, from, end).to_owned() };
    News::More(Delta {
        id: text.id.clone(),
        stream: suffix(&text.stream, here.map_or(0, |cursor| cursor.stream), stream),
        thinking: suffix(&text.thinking, here.map_or(0, |cursor| cursor.thinking), thinking),
        preview: None,
    })
}

/// The reply goes with every look. Only thoughts wait for the end of a sentence or a line. The
/// second part says that some are held back, and are to be looked at again without new text.
pub fn chunk_delta(text: &Text, delta: News, cursor: Option<&Cursor>, loose: bool) -> (News, bool) {
    let News::More(delta) = delta else { return (delta, false) };
    let units: Vec<u16> = text.thinking.encode_utf16().collect();
    let (from, to) = (delta.thinking.from, delta.thinking.end());
    let mut at = complete_up_to(&units, from, to);
    if at == from && to > from && (loose || to - from > HOLD_MAX_CHARS) {
        at = loose_up_to(&units, from, to);
    }
    let held = at < to;
    let cut = Delta { thinking: Suffix { from, add: js::slice(&text.thinking, from, at).to_owned() }, ..delta.clone() };
    let any = at > from || !cut.stream.add.is_empty();
    // Nothing new to show: a device that is on this text already, or holds none, waits for more.
    let caught_up = cursor.is_none_or(|cursor| cursor.id == delta.id && cursor.stream == delta.stream.from && cursor.thinking == delta.thinking.from);
    if !any && caught_up { (News::Nothing, held) } else { (News::More(cut), held) }
}

fn is_space(unit: u16) -> bool {
    char::from_u32(unit.into()).is_some_and(js::is_space)
}

fn is(unit: u16, among: &str) -> bool {
    char::from_u32(unit.into()).is_some_and(|c| among.contains(c))
}

const FENCE: [u16; 3] = [b'`' as u16; 3];
const NEWLINE: u16 = b'\n' as u16;

/// Whether the period there ends a list's number ("12."), an abbreviation ("e.g.") or an initial.
fn is_no_end(text: &[u16], at: usize) -> bool {
    const ABBREVIATIONS: [&str; 8] = ["e.g", "i.e", "etc", "vs", "mr", "mrs", "dr", "st"];
    let line = text[..at].iter().rposition(|unit| *unit == NEWLINE).map_or(0, |found| found + 1);
    let numbered: Vec<u16> = text[line..at].iter().copied().skip_while(|unit| is_space(*unit)).collect();
    if !numbered.is_empty() && numbered.iter().all(|unit| (u16::from(b'0')..=u16::from(b'9')).contains(unit)) {
        return true;
    }
    let letter = |unit: &u16| char::from_u32((*unit).into()).is_some_and(|c| c.is_ascii_alphabetic() || c == '.');
    let start = at - text[..at].iter().rev().take_while(|unit| letter(unit)).count();
    let word = String::from_utf16_lossy(&text[start..at]);
    (word.len() == 1 && word.as_bytes()[0].is_ascii_uppercase()) || ABBREVIATIONS.contains(&word.to_lowercase().as_str())
}

/// Where to cut so that what is sent ends complete: after the last end of a line, or after the space
/// that follows a sentence. In a block of code only the end of a line counts. `from` when there is
/// no such place.
fn complete_up_to(text: &[u16], from: usize, to: usize) -> usize {
    let mut fences = Vec::new();
    let mut at = 0;
    while at + 3 <= text.len() && at < to {
        if text[at..at + 3] == FENCE {
            fences.push(at);
            at += 3;
        } else {
            at += 1;
        }
    }
    let in_code = |at: usize| fences.iter().filter(|fence| **fence < at).count() % 2 == 1;
    for i in (from..to).rev() {
        if text[i] == NEWLINE {
            return i + 1;
        }
        if !is_space(text[i]) {
            continue;
        }
        let Some(end) = text[..i].iter().rposition(|unit| !is(*unit, "\"')]”’*_")) else { continue };
        if !is(text[end], ".!?…") || in_code(end) || (text[end] == u16::from(b'.') && is_no_end(text, end)) {
            continue;
        }
        return i + 1;
    }
    from
}

/// Where to cut when nothing complete came for too long: after the last space, or at the end. Never
/// inside a pair of surrogates.
fn loose_up_to(text: &[u16], from: usize, to: usize) -> usize {
    let cut = (from..to).rev().find(|i| is_space(text[*i])).map_or(to, |i| i + 1);
    if cut > from && (0xd800..=0xdbff).contains(&text[cut - 1]) { cut - 1 } else { cut }
}

/// How long a reply waits between two of its pieces. A good way stays crisp; a congested one is
/// given time.
pub fn reply_pace_ms(relay: bool, pressure: f64) -> i64 {
    let (base, cap) = if relay { (CHUNK_RELAY_MS, PRESSURE_RELAY_MS) } else { (CHUNK_DIRECT_MS, PRESSURE_DIRECT_MS) };
    let pressure = if pressure.is_finite() { pressure.clamp(0.0, 1.0) } else { 0.0 };
    let eased = pressure * (0.4 + 0.6 * pressure);
    js::round(base as f64 + (cap - base) as f64 * eased) as i64
}

/// What is missing of a run's thoughts, against the last snapshot that was really sent. Nothing when
/// the device has it all; null when there are none any more.
pub fn reasoning_delta(current: &Value, previous: Option<&Value>) -> Option<Value> {
    if current.is_null() {
        return previous.filter(|previous| !previous.is_null()).map(|_| Value::Null);
    }
    let previous = previous.filter(|previous| !previous.is_null());
    let reset = previous.is_none_or(|previous| previous.at("run") != current.at("run"));
    let before: &[Value] = previous.filter(|_| !reset).map_or(&[], |previous| previous.list("items"));
    let now = current.list("items");
    let there = |items: &[Value], id: &Value| items.iter().any(|item| item.at("id") == id);
    let remove: Vec<Value> = before.iter().filter(|item| !there(now, item.at("id"))).map(|item| item.at("id").clone()).collect();
    let reordered = reset || now.len() != before.len() || now.iter().zip(before).any(|(a, b)| a.at("id") != b.at("id"));
    let mut items = Vec::new();
    for item in now {
        let prior = before.iter().find(|held| held.at("id") == item.at("id"));
        if prior.is_some_and(|prior| ["text", "started", "finished", "botId"].iter().all(|key| prior.get(key) == item.get(key))) {
            continue;
        }
        let text = item.text("text").unwrap_or_default();
        let had = prior.and_then(|prior| prior.text("text")).filter(|had| text.starts_with(*had)).unwrap_or_default();
        let mut shown = item.clone();
        shown.drop_field("text");
        shown.put("from", js::len(had));
        shown.put("add", &text[had.len()..]);
        items.push(shown);
    }
    if !reordered && remove.is_empty() && items.is_empty() {
        return None;
    }
    let mut delta = json!({"run": current.at("run")});
    delta.set("reset", reset.then_some(true));
    delta.set("remove", Some(remove).filter(|remove| !remove.is_empty()));
    delta.set("order", reordered.then(|| now.iter().map(|item| item.at("id").clone()).collect::<Vec<_>>()));
    delta.put("items", items);
    Some(delta)
}
