//! A bot's own voice (`checkBotVoice` and `botVoiceField` of `voice.mjs`; "bot-voice-v1").
//!
//! A bot may keep a voice of its own: `{ tts?: { provider?, model?, voice?, speed? }, live?: { provider?, model?, voice? },
//! working?: "off" | "subtle" | "normal" }`. Every field is optional and an absent one means "the same as Settings › Voice". No
//! key is ever in it: keys stay per provider and shared.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, failure, finite, num};
use crate::checks::re;

const TTS_PROVIDERS: [&str; 7] = ["device", "openai", "azure", "elevenlabs", "gemini", "custom", "local"];
const LIVE_PROVIDERS: [&str; 5] = ["codex", "openai", "azure", "gemini", "elevenlabs"];
/// The working sound's levels.
const WORKING_LEVELS: [&str; 3] = ["off", "subtle", "normal"];
static NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][A-Za-z0-9_.:/ -]{0,199}$"));
static AZURE_MODEL: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"));

/// What a bot's `voice` field may hold, or why it can't be saved. The voice is null when nothing is set.
fn check_bot_voice(value: A) -> std::result::Result<Value, String> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(Value::Null) };
    let bad = |sentence: &str| Err(sentence.to_owned());
    let Some(fields) = value.as_object().filter(|fields| fields.keys().all(|key| matches!(key.as_str(), "tts" | "live" | "working"))) else {
        return bad("That voice can't be saved.");
    };
    let mut voice = Map::new();
    if let Some(working) = fields.get("working").filter(|working| !working.is_null() && working.as_str() != Some("")) {
        if !working.as_str().is_some_and(|working| WORKING_LEVELS.contains(&working)) {
            return bad("The working sound is Off, Subtle or Normal.");
        }
        voice.insert("working".into(), working.clone());
    }
    for section in ["tts", "live"] {
        let Some(given) = fields.get(section).filter(|given| !given.is_null()) else { continue };
        let tts = section == "tts";
        let label = if tts { "reading aloud" } else { "live voice" };
        let allowed: &[&str] = if tts { &["provider", "model", "voice", "speed"] } else { &["provider", "model", "voice"] };
        if !given.is_object() || !given.as_object().is_some_and(|given| given.keys().all(|key| allowed.contains(&key.as_str()))) {
            return bad(&format!("That {label} voice can't be saved."));
        }
        let mut next = Map::new();
        for key in ["provider", "model", "voice"] {
            let Some(item) = given.get(key).filter(|item| !item.is_null() && item.as_str() != Some("")) else { continue };
            if key == "provider" {
                let known = if tts { &TTS_PROVIDERS[..] } else { &LIVE_PROVIDERS[..] };
                if !item.as_str().is_some_and(|item| known.contains(&item)) {
                    return bad(&format!("That {label} choice isn't supported."));
                }
                next.insert("provider".into(), item.clone());
                continue;
            }
            let item = item.as_str().map(js::trim);
            if !tts && key == "model" && next.get("provider").and_then(Value::as_str) == Some("azure") {
                if !item.is_some_and(|item| AZURE_MODEL.is_match(item)) {
                    return bad("Use up to 64 letters, digits, dots, hyphens or underscores for the Azure deployment name. Start with a letter or digit.");
                }
            } else if !item.is_some_and(|item| NAME.is_match(item)) {
                return bad(&format!("Use up to 200 plain characters for the {key}."));
            }
            next.insert(key.into(), Value::String(item.unwrap_or_default().to_owned()));
        }
        if tts && let Some(speed) = given.get("speed").filter(|speed| !speed.is_null()) {
            let Some(speed) = finite(Some(speed)).filter(|speed| (0.5..=2.0).contains(speed)) else { return bad("Speed is between 0.5 and 2.") };
            next.insert("speed".into(), num(js::round(speed * 100.0) / 100.0));
        }
        if !next.is_empty() {
            voice.insert(section.into(), Value::Object(next));
        }
    }
    Ok(if voice.is_empty() { Value::Null } else { Value::Object(voice) })
}

/// A bot's voice as it may be saved (null clears it). A refusal is a `Failure`: its sentence is for the person.
pub fn bot_voice_field(value: A) -> Result<Value> {
    check_bot_voice(value).map_err(|sentence| failure(&sentence))
}
