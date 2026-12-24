//! Gadgets: small devices with a microphone, a speaker and maybe a screen (an ESP32 board) that talk with a
//! bot through the link. It follows `mobile/link-host/gadget.mjs`; the contract a gadget builds against is
//! `gadget/docs/contract.md`.
//!
//! A gadget is one more paired device, of kind "gadget". It is the owner's. A phone follows the whole app; a
//! gadget has a few hundred kilobytes of memory, so it follows two small parts ("meta" and "gadget") and the
//! text of the reply being written, and the computer does the work a phone does for itself: it turns speech
//! into text, text into plain samples at the gadget's rate, and Markdown into words.
//!
//! This file holds the checks and the part a gadget is shown (pure functions). [`crate::gadgets`] holds what
//! the computer keeps for its gadgets.

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_methods::access::failure;

use crate::util::node_base64;

/// What a computer names when it can introduce gadgets.
pub const GADGET_CAPABILITY: &str = "gadgets-v1";
/// Settings, Wi-Fi, restart and the Botkin's faces.
pub const GADGET_SETTINGS_CAPABILITY: &str = "gadget-settings-v1";
/// The newest reply as a gadget is sent it, in characters. A screen shows a page or two; the whole of it is
/// still spoken.
pub const MAX_REPLY: usize = 2000;
/// A Wi-Fi change waits this long for the gadget to take it; the password is kept nowhere else, and not after.
pub const WIFI_WAIT_MS: i64 = 10 * 60_000;
/// The speaker rates a gadget may name.
pub const RATES: [u32; 7] = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
const MICS: [&str; 3] = ["low", "normal", "high"];
const MAX_SAVED_NETWORKS: usize = 8;
const MAX_BOTS: usize = 24;
const MAX_CHOICES: usize = 6;

/// A gadget's settings before its owner changes any.
pub fn gadget_defaults() -> Map {
    let Value::Object(map) = json!({ "volume": 60, "mic": "normal", "mute": false, "brightness": 80, "dimAfter": 30, "offAfter": 300 }) else { unreachable!() };
    map
}

/// `text`, cut to `limit` characters with an ellipsis.
pub fn clip(text: &str, limit: usize) -> String {
    if js::len(text) > limit { format!("{}…", js::trim_end(js::head(text, limit - 1))) } else { text.to_owned() }
}

/// One line of at most `limit` characters from anything: control characters become spaces.
pub fn line(value: &Value, limit: usize) -> String {
    let text = if value.is_null() { String::new() } else { js::string(value) };
    let mut out = String::with_capacity(text.len());
    let mut in_run = false;
    for c in text.chars() {
        if c <= '\u{1f}' || c == '\u{7f}' {
            if !in_run {
                out.push(' ');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    clip(js::trim(&out), limit)
}

/// What a gadget may say about itself: letters, digits and a few marks, kept short.
fn label(value: &Value, limit: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let kept: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '.' | ':' | '+' | '(' | ')' | '/' | '-')).collect();
    js::head(js::trim(&kept), limit).to_owned()
}

/// The key and names of a gadget being introduced.
#[derive(Debug, Clone, PartialEq)]
pub struct Introduced {
    /// The gadget's 32-byte public key.
    pub public_key: Vec<u8>,
    /// The name it gave, or empty.
    pub name: String,
    /// What it said its board is, cleaned.
    pub board: String,
    /// The bot it was introduced to, if one was named.
    pub bot_id: Option<String>,
}

/// The key and names of a gadget being introduced. Fails with a sentence a person can read.
pub fn clean_introduction(input: &Value) -> Result<Introduced> {
    let given = if input.at("publicKey").is_null() { String::new() } else { js::string(input.at("publicKey")) };
    let key = node_base64(&given);
    if key.len() != 32 || key.iter().all(|byte| *byte == 0) {
        return Err(failure("That isn't a gadget's key."));
    }
    let bot_id = input.at("botId").as_str().filter(|id| js::len(id) <= 200 && !id.is_empty()).map(str::to_owned);
    Ok(Introduced { public_key: key, name: input.at("name").as_str().unwrap_or_default().to_owned(), board: label(input.at("board"), 40), bot_id })
}

/// A Wi-Fi network's name as a gadget or a person gives it: 1 to 32 bytes, no control characters.
fn network_name(value: &Value) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    if text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') || text.is_empty() || text.len() > 32 {
        return String::new();
    }
    text.to_owned()
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|map| map.get(key))
}

fn whole(value: &Value, low: i64, high: i64, sentence: &str) -> Result<Value> {
    match value.as_f64() {
        Some(number) if number.fract() == 0.0 && number >= low as f64 && number <= high as f64 => Ok(Value::from(number as i64)),
        _ => Err(failure(sentence)),
    }
}

/// Settings a person (or the gadget) changes, checked. Fails with a sentence a person can read.
pub fn clean_settings(patch: &Value) -> Result<Map> {
    if !patch.is_object() {
        return Err(failure("Those aren't a gadget's settings."));
    }
    let mut out = Map::new();
    let ranges: [(&str, i64, i64, &str); 4] = [
        ("volume", 0, 100, "Volume is from 0 to 100."),
        ("brightness", 5, 100, "Brightness is from 5 to 100."),
        ("dimAfter", 0, 3600, "The screen dims after 0 to 3,600 seconds (0 is never)."),
        ("offAfter", 0, 86400, "The screen turns off after 0 to 86,400 seconds (0 is never)."),
    ];
    // The order of the checks is the order of the answers: volume, mic, mute, brightness, dimAfter, offAfter.
    if let Some(value) = field(patch, "volume") {
        out.insert("volume".into(), whole(value, ranges[0].1, ranges[0].2, ranges[0].3)?);
    }
    if let Some(value) = field(patch, "mic") {
        if !value.as_str().is_some_and(|mic| MICS.contains(&mic)) {
            return Err(failure("The microphone is low, normal or high."));
        }
        out.insert("mic".into(), value.clone());
    }
    if let Some(value) = field(patch, "mute") {
        if !value.is_boolean() {
            return Err(failure("Mute is on or off."));
        }
        out.insert("mute".into(), value.clone());
    }
    for (key, low, high, sentence) in &ranges[1..] {
        if let Some(value) = field(patch, key) {
            out.insert((*key).into(), whole(value, *low, *high, sentence)?);
        }
    }
    Ok(out)
}

/// A Wi-Fi change a person asks for: `{ add: { ssid, password } }` or `{ forget: ssid }`.
pub fn clean_wifi_change(change: &Value) -> Result<Value> {
    if let Some(add) = field(change, "add").filter(|add| add.is_object() || add.is_array()) {
        let ssid = network_name(add.at("ssid"));
        if ssid.is_empty() {
            return Err(failure("Give the Wi-Fi network's name (up to 32 letters)."));
        }
        let password = match field(add, "password") {
            None | Some(Value::Null) => Value::String(String::new()),
            Some(other) => other.clone(),
        };
        // WPA2 asks for 8 to 63 characters; an open network has none.
        let fine = password.as_str().is_some_and(|text| text.is_empty() || (8..=63).contains(&js::len(text)));
        if !fine {
            return Err(failure("A Wi-Fi password has 8 to 63 characters, or none for an open network."));
        }
        return Ok(json!({ "add": { "ssid": ssid, "password": password } }));
    }
    let forget = network_name(change.at("forget"));
    if !forget.is_empty() {
        return Ok(json!({ "forget": forget }));
    }
    Err(failure("Say which network to add or forget."))
}

/// The Wi-Fi a gadget reports: the network in use, the saved ones' names, the signal (dBm). Never a password.
fn clean_wifi_report(wifi: &Value) -> Value {
    let network = network_name(wifi.at("network"));
    let mut saved: Vec<String> = Vec::new();
    for name in wifi.at("saved").as_array().into_iter().flatten().map(network_name).filter(|name| !name.is_empty()) {
        if !saved.contains(&name) {
            saved.push(name);
        }
    }
    saved.truncate(MAX_SAVED_NETWORKS);
    let mut out = Map::new();
    if !network.is_empty() {
        out.insert("network".into(), network.into());
    }
    out.insert("saved".into(), json!(saved));
    if let Some(signal) = wifi.at("signal").as_f64().filter(|signal| signal.fract() == 0.0 && *signal < 0.0 && *signal > -128.0) {
        out.insert("signal".into(), Value::from(signal as i64));
    }
    Value::Object(out)
}

/// What `Number(value)` makes of a JSON value.
pub(crate) fn number_of(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => {
            let text = js::trim(text);
            if text.is_empty() { 0.0 } else { text.parse::<f64>().ok().filter(|_| !text.ends_with('.') || text.len() > 1).unwrap_or(f64::NAN) }
        }
        Value::Array(list) if list.is_empty() => 0.0,
        Value::Array(list) if list.len() == 1 => number_of(&list[0]),
        _ => f64::NAN,
    }
}

/// What a gadget said of itself in `link.gadget.hello`, cut to what is kept.
pub fn clean_hello(input: &Value) -> Value {
    let mut out = Map::new();
    let board = label(input.at("board"), 40);
    if !board.is_empty() {
        out.insert("board".into(), board.into());
    }
    let firmware = label(input.at("firmware"), 40);
    if !firmware.is_empty() {
        out.insert("firmware".into(), firmware.into());
    }
    let rate = number_of(input.at("rate"));
    if RATES.iter().any(|known| f64::from(*known) == rate) {
        out.insert("rate".into(), Value::from(rate as u32));
    }
    let screen = input.at("screen");
    let size = |value: &Value| value.as_f64().is_some_and(|n| n.fract() == 0.0 && n > 0.0 && n <= 4096.0);
    if size(screen.at("width")) && size(screen.at("height")) {
        let mut shown = Map::new();
        shown.insert("width".into(), screen.at("width").clone());
        shown.insert("height".into(), screen.at("height").clone());
        if screen.at("round") == &Value::Bool(true) {
            shown.insert("round".into(), true.into());
        }
        out.insert("screen".into(), Value::Object(shown));
    }
    if input.at("mic") == &Value::Bool(false) {
        out.insert("mic".into(), false.into());
    }
    if input.at("speaker") == &Value::Bool(false) {
        out.insert("speaker".into(), false.into());
    }
    let wifi = input.at("wifi");
    if wifi.is_object() || wifi.is_array() {
        out.insert("wifi".into(), clean_wifi_report(wifi));
    }
    Value::Object(out)
}

/// The id a gadget names a reply by: the chat and the message's place in it.
pub fn reply_id(chat_id: &str, index: usize) -> String {
    format!("{chat_id}:{index}")
}

/// The newest thing a bot said in a chat that is for the person: its place and its text, or nothing.
fn last_reply(chat: Option<&Value>) -> Option<(usize, String)> {
    let chat = chat?;
    let from = chat.at("from").as_u64().unwrap_or(0) as usize;
    for (index, message) in chat.at("messages").as_array()?.iter().enumerate().rev() {
        let role = message.at("role").as_str();
        if role == Some("user") {
            return None;
        }
        let text = message.at("text");
        if role == Some("assistant")
            && !bk_base::json::truthy(message.at("interim"))
            && !bk_base::json::truthy(message.at("voicePartial"))
            && text.as_str().is_some_and(|text| !js::trim(text).is_empty())
            && !bk_team::silent_reply::is_silent(Some(text))
        {
            return Some((from + index, text.as_str().unwrap_or_default().to_owned()));
        }
    }
    None
}

/// What [`gadget_part`] is made from.
pub struct PartInput<'a> {
    /// The gadget's device record.
    pub device: &'a Value,
    /// The bots, as the "bots" part has them.
    pub bots: &'a [Value],
    /// The gadget's chat with its messages.
    pub chat: Option<&'a Value>,
    /// The owner's `live` part.
    pub live: &'a Value,
    /// `{ hear, speak, live }`: what the computer's speech providers can do.
    pub voice: &'a Value,
    /// A reply as plain words and how many parts it is read in.
    pub words: &'a dyn Fn(&str) -> (String, usize),
    /// How many steps the running turn has done.
    pub steps: usize,
    /// `{ look }`, when the computer can draw faces.
    pub face: Option<&'a Value>,
    /// The Wi-Fi changes waiting for the gadget.
    pub wifi: &'a [Value],
    /// The id of a restart the owner asked for.
    pub restart: Option<&'a str>,
    /// Now, in milliseconds.
    pub now: i64,
}

fn put(out: &mut Map, key: &str, value: Option<&Value>) {
    if let Some(value) = value.filter(|value| !value.is_null()) {
        out.insert(key.into(), value.clone());
    }
}

/// The part "gadget": everything one gadget shows, in one small object.
pub fn gadget_part(input: &PartInput) -> Value {
    let PartInput { device, bots, chat, live, voice, words, steps, face, wifi, restart, now } = input;
    let mine = device.at("gadget");
    let wanted = chat.and_then(|chat| field(chat, "botId")).filter(|id| !id.is_null()).or_else(|| field(mine, "botId")).cloned().unwrap_or(Value::Null);
    let bot = bots
        .iter()
        .find(|item| !wanted.is_null() && item.at("id") == &wanted)
        .or_else(|| bots.iter().find(|item| !bk_base::json::truthy(item.at("hidden"))))
        .or(bots.first());
    let chat_id = chat.and_then(|chat| field(chat, "id")).filter(|id| bk_base::json::truthy(id));
    let id_text = chat_id.map(js::string);
    let request = chat_id.and_then(|chat_id| {
        live.at("requests").as_array()?.iter().find(|item| {
            !bk_base::json::truthy(item.at("dispatch"))
                && !bk_base::json::truthy(item.at("review"))
                && item.at("chatId") == chat_id
                && (!bk_base::json::truthy(item.at("expiresAt")) || item.at("expiresAt").as_f64().is_some_and(|at| at > *now as f64))
        })
    });
    let open_only = request
        .is_some_and(|request| bk_base::json::truthy(request.at("group")) || request.at("questions").as_array().is_some_and(|questions| questions.len() > 1));
    let working = chat_id.is_some_and(|chat_id| {
        live.at("active").as_array().is_some_and(|active| active.contains(chat_id))
            || id_text.as_deref().is_some_and(|id| field(live.at("streams"), id).is_some())
    });
    let writing = working && id_text.as_deref().and_then(|id| field(live.at("streams"), id)).is_some_and(bk_base::json::truthy);
    let reply = last_reply(*chat);

    let mut out = Map::new();
    put(&mut out, "name", Some(device.at("name")));
    out.insert(
        "bot".into(),
        bot.map_or(Value::Null, |bot| {
            let mut shown = Map::new();
            shown.insert("id".into(), bot.at("id").clone());
            shown.insert("name".into(), line(bot.at("name"), 60).into());
            if bk_base::json::truthy(bot.at("look")) {
                shown.insert("look".into(), bot.at("look").clone());
            }
            Value::Object(shown)
        }),
    );
    let listed: Vec<Value> = bots
        .iter()
        .filter(|item| !bk_base::json::truthy(item.at("hidden")))
        .take(MAX_BOTS)
        .map(|item| json!({ "id": item.at("id").clone(), "name": line(item.at("name"), 60) }))
        .collect();
    out.insert("bots".into(), Value::Array(listed));
    out.insert("chat".into(), chat.map_or(Value::Null, |chat| json!({ "id": chat.at("id").clone(), "title": line(chat.at("title"), 80) })));
    let phase = if request.is_some() {
        "request"
    } else if writing {
        "writing"
    } else if working {
        "working"
    } else {
        "idle"
    };
    out.insert("phase".into(), phase.into());
    if let (true, Some(id)) = (working, id_text.as_deref()) {
        if let Some(intent) = field(live.at("intents"), id).and_then(Value::as_str).filter(|intent| !intent.is_empty()) {
            out.insert("doing".into(), line(&Value::String(intent.to_owned()), 60).into());
        }
        if *steps > 0 {
            out.insert("steps".into(), (*steps).into());
        }
    }
    if let Some(request) = request {
        let shown = if request.at("kind").as_str() == Some("secure") {
            let mut shown = Map::new();
            put(&mut shown, "id", Some(request.at("id")));
            shown.insert("kind".into(), "secure".into());
            shown.insert("title".into(), "Open Botkins for secure input.".into());
            shown
        } else if open_only {
            let mut shown = Map::new();
            put(&mut shown, "id", Some(request.at("id")));
            shown.insert("kind".into(), "open".into());
            shown.insert("title".into(), line(request.at("title"), 120).into());
            shown
        } else {
            let mut shown = Map::new();
            put(&mut shown, "id", Some(request.at("id")));
            put(&mut shown, "kind", Some(request.at("kind")));
            shown.insert("title".into(), line(request.at("title"), 120).into());
            if bk_base::json::truthy(request.at("preview")) {
                shown.insert("preview".into(), line(request.at("preview"), 200).into());
            }
            if let Some(choices) = request.at("choices").as_array().filter(|choices| !choices.is_empty()) {
                shown.insert("choices".into(), Value::Array(choices.iter().take(MAX_CHOICES).map(|choice| Value::String(line(choice, 80))).collect()));
            }
            if bk_base::json::truthy(request.at("remember")) {
                shown.insert("remember".into(), true.into());
            }
            if bk_base::json::truthy(request.at("freeform")) {
                shown.insert("freeform".into(), true.into());
            }
            shown
        };
        out.insert("request".into(), Value::Object(shown));
    }
    let queued = id_text.as_deref().and_then(|id| field(live.at("queued"), id)).and_then(Value::as_array).map_or(0, Vec::len);
    if queued > 0 {
        out.insert("queued".into(), queued.into());
    }
    if let (Some((index, text)), false, Some(id)) = (&reply, working, id_text.as_deref()) {
        let (plain, parts) = words(text);
        out.insert("reply".into(), json!({ "id": reply_id(id, *index), "text": clip(&plain, MAX_REPLY), "parts": parts }));
    }
    let mut speech = Map::new();
    speech.insert("hear".into(), (voice.at("hear") == &Value::Bool(true)).into());
    speech.insert("speak".into(), (voice.at("speak") == &Value::Bool(true)).into());
    if bk_base::json::truthy(voice.at("live")) {
        speech.insert("live".into(), voice.at("live").clone());
    }
    out.insert("voice".into(), Value::Object(speech));
    let mut settings = gadget_defaults();
    for (key, value) in mine.at("settings").as_object().into_iter().flatten() {
        settings.insert(key.clone(), value.clone());
    }
    out.insert("settings".into(), Value::Object(settings));
    if let Some(face) = face.filter(|face| bk_base::json::truthy(face)) {
        out.insert("face".into(), (*face).clone());
    }
    if !wifi.is_empty() {
        let changes: Vec<Value> = wifi
            .iter()
            .map(|change| {
                let mut shown = Map::new();
                put(&mut shown, "id", Some(change.at("id")));
                if bk_base::json::truthy(change.at("add")) {
                    shown.insert("add".into(), change.at("add").clone());
                }
                if bk_base::json::truthy(change.at("forget")) {
                    shown.insert("forget".into(), change.at("forget").clone());
                }
                Value::Object(shown)
            })
            .collect();
        out.insert("wifi".into(), json!({ "changes": changes }));
    }
    if let Some(restart) = restart.filter(|restart| !restart.is_empty()) {
        out.insert("restart".into(), restart.into());
    }
    Value::Object(out)
}

/// A refusal in plain words, for the calls of [`crate::gadgets`].
pub(crate) fn refuse(sentence: &str) -> Error {
    failure(sentence)
}
