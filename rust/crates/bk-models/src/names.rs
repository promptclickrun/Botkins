//! Model names as people read them (`modelnames.mjs`).
//!
//! A provider's catalog usually gives a name ("Claude Opus 5.5"), but some give an id dressed as one
//! ("GPT-6-Luna"), a run recorded long ago may name a model the catalog no longer has, and the
//! Copilot runtime knows another plan's model as "<plan>/<id>". A person should never be shown an
//! id, so every name passes through here.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;

use crate::{model_ids::resolve_alias, util::inherited};

const FAMILIES: [(&str, &str); 5] =
    [("opus", "Claude Opus"), ("sonnet", "Claude Sonnet"), ("haiku", "Claude Haiku"), ("fable", "Claude Fable"), ("mythos", "Claude Mythos")];
/// Words that are written their own way.
const WORDS: [(&str, &str); 15] = [
    ("gpt", "GPT"),
    ("ai", "AI"),
    ("api", "API"),
    ("oss", "OSS"),
    ("xl", "XL"),
    ("llama", "Llama"),
    ("glm", "GLM"),
    ("qwen", "Qwen"),
    ("grok", "Grok"),
    ("gemini", "Gemini"),
    ("claude", "Claude"),
    ("codex", "Codex"),
    ("deepseek", "DeepSeek"),
    ("mistral", "Mistral"),
    ("kimi", "Kimi"),
];

/// `FAMILIES[name]`, which also finds what every object inherits.
fn family(name: &str) -> Option<String> {
    FAMILIES.iter().find(|(key, _)| *key == name).map(|(_, shown)| (*shown).to_owned()).or_else(|| inherited(name))
}

fn word(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some(known) = WORDS.iter().find(|(key, _)| *key == lower).map(|(_, shown)| (*shown).to_owned()).or_else(|| inherited(&lower)) {
        return known;
    }
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() && !text.bytes().any(|byte| byte.is_ascii_digit()) => {
            format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
        }
        _ => text.to_owned(),
    }
}

static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?i-u:[a-z0-9_.-])+/").expect("a fixed pattern"));
static BRACKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]$").expect("a fixed pattern"));
static STAMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[-_@]20[0-9]{6}$").expect("a fixed pattern"));
static LATEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u:[-_]latest)$").expect("a fixed pattern"));
static FAMILY_FIRST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^claude-([a-z]+)-([0-9]+)(?:[-.]([0-9]+))?$").expect("a fixed pattern"));
static VERSION_FIRST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^claude-([0-9]+)(?:[-.]([0-9]+))?-([a-z]+)$").expect("a fixed pattern"));
static GPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gpt-([0-9][0-9a-z.]*)(?:-([^\n\r\u{2028}\u{2029}]+))?$").expect("a fixed pattern"));

/// A model id as a name: "gpt-6.2-sol" is "GPT-6.2 Sol", "claude-opus-5-5" is "Claude Opus 5.5",
/// "chatgpt/gpt-6-astra" is "GPT-6 Astra", "opus" is "Claude Opus 5.5" once known, else "Claude Opus".
pub fn friendly_model(id: &str) -> String {
    let text = js::trim(id);
    if text.is_empty() {
        return String::new();
    }
    // The Copilot runtime's "<plan>/<model>", a route's context mark ("[1m]") and a date stamp are not part of the name.
    let text = PREFIX.replace(text, "");
    let text = BRACKET.replace(&text, "");
    let text = STAMP.replace(&text, "");
    let text = LATEST.replace(&text, "").into_owned();
    let lower = text.to_lowercase();
    if lower == "auto" {
        return "Auto".into();
    }
    if let Some(shown) = family(&lower) {
        // A family alias reads as the model it stands for, once a provider's catalog has said.
        return match resolve_alias(&lower, None) {
            Some(known) => friendly_model(&known),
            None => shown,
        };
    }
    // claude-<family>-<major>[-<minor>], and the older claude-<major>-<minor>-<family>.
    if let Some(found) = FAMILY_FIRST.captures(&lower)
        && let Some(shown) = family(&found[1])
    {
        return format!("{shown} {}{}", &found[2], found.get(3).map_or(String::new(), |minor| format!(".{}", minor.as_str())));
    }
    if let Some(found) = VERSION_FIRST.captures(&lower)
        && let Some(shown) = family(&found[3])
    {
        return format!("{shown} {}{}", &found[1], found.get(2).map_or(String::new(), |minor| format!(".{}", minor.as_str())));
    }
    // gpt-<version>-<name...>: the version stays with "GPT", the rest are words.
    if let Some(found) = GPT.captures(&lower) {
        let mut parts = vec![format!("GPT-{}", &found[1])];
        if let Some(rest) = found.get(2) {
            parts.extend(rest.as_str().split(['-', '_']).map(word));
        }
        return parts.join(" ");
    }
    text.split(|c: char| c == '-' || c == '_' || js::is_space(c)).filter(|piece| !piece.is_empty()).map(word).collect::<Vec<_>>().join(" ")
}

/// True when a catalog's "name" is really an id: one unbroken word with dashes, underscores or a slash in it.
fn id_like(name: &str) -> bool {
    !name.chars().any(js::is_space) && name.contains(['-', '_', '/'])
}

/// The name to show for a catalog entry: its own name when it has a real one, otherwise the id made readable.
pub fn friendly_name(name: Option<&str>, id: &str) -> String {
    let given = js::trim(name.unwrap_or_default());
    if given.is_empty() || given == id || id_like(given) {
        return friendly_model(if given.is_empty() { id } else { given });
    }
    given.to_owned()
}
