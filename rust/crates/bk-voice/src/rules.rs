//! What each speech provider offers and what the person may choose: the lists from the providers'
//! documentation, the checks on a setting, the voice of a single bot, and the words an error from a
//! provider is told in.
//!
//! Follows link/voice.mjs (everything above its `Voice` class).

use std::cmp::Ordering;

use bk_base::{Error, Json, Map, Result, Value, js, json, json::number};

/// A recording bound to one speech-to-text destination, which changed before it was sent.
pub const STT_MOVED: &str = "Speech to text changed in Settings › Voice while you spoke, so the recording wasn't sent. Try again.";
pub const STT_PROVIDERS: [&str; 6] = ["device", "openai", "azure", "elevenlabs", "custom", "local"];
pub const TTS_PROVIDERS: [&str; 7] = ["device", "openai", "azure", "elevenlabs", "gemini", "custom", "local"];
pub const LIVE_PROVIDERS: [&str; 5] = ["codex", "openai", "azure", "gemini", "elevenlabs"];
pub const LIVE_PREVIEW_PROVIDERS: [&str; 4] = ["codex", "openai", "gemini", "elevenlabs"];
pub const KEY_PROVIDERS: [&str; 5] = ["openai", "azure", "elevenlabs", "gemini", "custom"];
/// The working sound's levels.
pub const WORKING_LEVELS: [&str; 3] = ["off", "subtle", "normal"];

pub const MAX_PREVIEW_TEXT: usize = 300;
pub const MAX_AUDIO: usize = 25 * 1024 * 1024;
/// The most audio a provider may send back.
pub const MAX_ANSWER: usize = 40 * 1024 * 1024;
pub const REQUEST_MS: u64 = 60_000;
pub const LIST_MS: u64 = 15_000;
pub const CACHE_MS: i64 = 5 * 60_000;
pub const PREVIEW_CACHE_MS: i64 = 30 * 60_000;
pub const MAX_PREVIEW_CACHE: usize = 24;
pub const DEFAULT_PREVIEW_SAMPLE: &str = "Hi! This is how I sound in live voice.";
/// How often the ChatGPT sign-in is asked again when the settings are read.
pub const CODEX_CHECK_MS: i64 = 15_000;
pub const MAX_TOOLS: usize = 64;
pub const MAX_SESSIONS: usize = 32;

pub const OPENAI_BASE: &str = "https://api.openai.com/v1";
pub const ELEVEN: &str = "https://api.elevenlabs.io";
pub const GEMINI: &str = "https://generativelanguage.googleapis.com";
pub const GEMINI_WS: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
pub const AZURE_API_VERSION: &str = "2025-04-01-preview";
pub const AZURE_FAST_VERSION: &str = "2025-10-15";

/// What a provider is called in a sentence.
pub fn label(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "openai" => "OpenAI",
        "azure" => "Azure",
        "elevenlabs" => "ElevenLabs",
        "gemini" => "Gemini",
        "custom" => "Your speech server",
        "codex" => "Codex",
        _ => return None,
    })
}

/// What to do about a missing key, by provider.
pub fn key_please(provider: &str) -> &'static str {
    match provider {
        "openai" => "Add an OpenAI key in Settings › Voice first.",
        "azure" => "Add an Azure key in Settings › Voice first.",
        "elevenlabs" => "Add an ElevenLabs key in Settings › Voice first.",
        "gemini" => "Add a Gemini key in Settings › Voice first.",
        _ => "Add the key for your speech server in Settings › Voice first.",
    }
}

pub const DEVICE: &str = "This device does its own speech.";

// ── What each provider offers, from the documentation (VOICE.md) ────────────────────────────────

pub const OPENAI_VOICES: [&str; 13] = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"];
pub const OPENAI_LIVE_VOICES: [&str; 10] = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];
pub const AZURE_OPENAI_VOICES: [&str; 6] = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];
pub const GEMINI_VOICES: [&str; 30] = [
    "Zephyr",
    "Puck",
    "Charon",
    "Kore",
    "Fenrir",
    "Leda",
    "Orus",
    "Aoede",
    "Callirrhoe",
    "Autonoe",
    "Enceladus",
    "Iapetus",
    "Umbriel",
    "Algieba",
    "Despina",
    "Erinome",
    "Algenib",
    "Rasalgethi",
    "Laomedeia",
    "Achernar",
    "Alnilam",
    "Schedar",
    "Gacrux",
    "Pulcherrima",
    "Achird",
    "Zubenelgenubi",
    "Vindemiatrix",
    "Sadachbia",
    "Sadaltager",
    "Sulafat",
];
pub const CUSTOM_VOICES: [&str; 11] = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];

/// `[{ id, name }]` for ids that name themselves.
pub fn pick(ids: &[&str]) -> Vec<Value> {
    ids.iter().map(|id| json!({"id": id, "name": id})).collect()
}

fn pick_named(ids: &[&str], names: &[(&str, &str)]) -> Vec<Value> {
    ids.iter().map(|id| json!({"id": id, "name": names.iter().find(|(known, _)| known == id).map_or(*id, |(_, name)| *name)})).collect()
}

pub fn openai_stt() -> Vec<Value> {
    pick_named(
        &["gpt-transcribe", "gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"],
        &[
            ("gpt-4o-transcribe", "gpt-4o-transcribe (retires Feb 2027)"),
            ("gpt-4o-mini-transcribe", "gpt-4o-mini-transcribe (retires Feb 2027)"),
            ("whisper-1", "whisper-1 (retires Feb 2027)"),
        ],
    )
}

pub fn openai_tts() -> Vec<Value> {
    pick_named(
        &["gpt-4o-mini-tts", "tts-1-hd", "tts-1"],
        &[("gpt-4o-mini-tts", "gpt-4o-mini-tts (retires Jan 2027)"), ("tts-1-hd", "tts-1-hd (retires Jan 2027)"), ("tts-1", "tts-1 (retires Jan 2027)")],
    )
}

pub fn eleven_stt() -> Vec<Value> {
    pick(&["scribe_v2", "scribe_v3", "scribe_v2_medical"])
}

pub fn gemini_tts() -> Vec<Value> {
    pick(&["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview", "gemini-2.5-pro-preview-tts"])
}

/// Autocomplete only. The provider resolves the typed model ID or Azure deployment name.
pub fn live_model_hints(provider: &str) -> Vec<Value> {
    const REALTIME: [&str; 2] = ["gpt-realtime-2.1", "gpt-realtime-2.1-mini"];
    match provider {
        "openai" => pick(&["gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-realtime-2"]),
        "azure" => pick_named(&[REALTIME[0], REALTIME[1], "MAI-Realtime-1"], &[("MAI-Realtime-1", "MAI-Realtime-1 (limited preview)")]),
        _ => pick(&["gemini-3.8-live", "gemini-3.8-live-extended-thinking", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025"]),
    }
}

pub fn azure_stt() -> Vec<Value> {
    vec![
        json!({"id": "", "name": "Azure Transcribe (standard)"}),
        json!({"id": "MAI-Transcribe-2", "name": "MAI-Transcribe-2 (preview)"}),
        json!({"id": "MAI-Transcribe-1.5", "name": "MAI-Transcribe-1.5 (preview)"}),
    ]
}

pub const AZURE_STANDARD: &str = "Standard neural voices";
/// The text-to-speech models offered even when the voice list names none of them (a region may not list them).
pub const AZURE_TTS_MODELS: [&str; 2] = ["MAI-Voice-2.1", "MAI-Voice-2.1-Flash"];
/// What the voice list says when Azure can't be asked: the voices the MAI-Voice page documents, by locale.
pub const MAI_VOICES: [(&str, &[&str]); 13] = [
    ("en-US", &["Ethan", "Grant", "Harper", "Iris", "Jasper", "Olivia", "Sage"]),
    ("en-GB", &["Emily", "Harry"]),
    ("en-AU", &["Isla"]),
    ("en-IN", &["Dhruv", "Priya"]),
    ("de-DE", &["Grant", "Harper", "Klaus", "Mia"]),
    ("es-ES", &["Marta"]),
    ("es-MX", &["Alejo", "Grant", "Harper", "Valeria"]),
    ("fr-FR", &["Grant", "Harper", "Marc", "Soleil"]),
    ("hi-IN", &["Arjun", "Dhruv", "Grant", "Harper", "Kavya", "Priya"]),
    ("it-IT", &["Grant", "Harper", "Luca", "Rosa"]),
    ("pt-BR", &["Caio", "Luana", "Pedro", "Rafael"]),
    ("ko-KR", &["Haena", "Harper", "Junho"]),
    ("zh-CN", &["Bo", "Lan", "Mei", "Wei"]),
];

pub const AZURE_LIVE: &str = "MAI-Realtime-1";
pub const AZURE_LIVE_VOICE: &str = "marin";
pub const AZURE_TRANSCRIBE: &str = "whisper-1";
pub const OPENAI_STT_DEFAULT: &str = "gpt-transcribe";
pub const OPENAI_TTS_DEFAULT: &str = "gpt-4o-mini-tts";
pub const OPENAI_TTS_VOICE: &str = "marin";
pub const OPENAI_LIVE: &str = "gpt-realtime-2.1";
pub const OPENAI_LIVE_VOICE: &str = "marin";
pub const CUSTOM_STT: &str = "whisper-1";
pub const CUSTOM_TTS: &str = "tts-1";
pub const CUSTOM_TTS_VOICE: &str = "alloy";
pub const AZURE_OPENAI_VOICE: &str = "alloy";
pub const AZURE_SPEECH_VOICE: &str = "en-US-JennyNeural";
pub const ELEVEN_STT_DEFAULT: &str = "scribe_v2";
pub const ELEVEN_TTS_DEFAULT: &str = "eleven_multilingual_v2";
pub const GEMINI_TTS_DEFAULT: &str = "gemini-3.8-flash-tts";
pub const GEMINI_VOICE: &str = "Kore";
pub const GEMINI_LIVE: &str = "gemini-3.8-live";

// ── Small helpers ───────────────────────────────────────────────────────────────────────────────

pub fn is_plain(value: &Value) -> bool {
    value.is_object()
}

/// A control character or white space run made one space, and trimmed: `clean`.
pub fn clean(text: &str) -> String {
    let spaced: String = text.chars().map(|c| if matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}') { ' ' } else { c }).collect();
    js::one_line(&spaced)
}

/// `/[.!?]$/.test(text) ? text : text + "."`.
pub fn sentence(text: &str) -> String {
    if text.ends_with(['.', '!', '?']) { text.to_owned() } else { format!("{text}.") }
}

pub fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// Every way a known secret may be written, longest first, replaced by "•••" in `text`.
pub fn scrub_known(text: &str, secrets: &[&str]) -> String {
    let mut forms: Vec<String> = Vec::new();
    for secret in secrets.iter().filter(|secret| js::len(secret) >= 4) {
        let encoded = js::encode_component(secret);
        let escaped = bk_base::js::quoted(secret);
        let escaped = escaped[1..escaped.len() - 1].to_owned();
        for form in [(*secret).to_owned(), encoded, escaped] {
            if !forms.contains(&form) {
                forms.push(form);
            }
        }
    }
    forms.sort_by_key(|form| std::cmp::Reverse(js::len(form)));
    let mut out = text.to_owned();
    for form in forms {
        out = out.split(&form).collect::<Vec<_>>().join("•••");
    }
    out
}

/// Known secrets out, then anything shaped like a key or a token, in case a provider echoes one
/// that isn't ours.
pub fn scrub(text: &str, secrets: &[&str]) -> String {
    use std::sync::LazyLock;

    use fancy_regex::Regex;

    use crate::jsre::{re, replace_all};
    static PREFIXED: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:sk|ek|xi|sess|rtc)[-_][A-Za-z0-9_-]{6,}", "g"));
    static LONG: LazyLock<Regex> = LazyLock::new(|| re(r"[A-Za-z0-9_\-+/=]{40,}", "g"));
    let out = scrub_known(text, secrets);
    replace_all(&LONG, &replace_all(&PREFIXED, &out, "•••"), "•••")
}

/// What a provider said was wrong, kept apart from its code, which isn't localized.
pub fn provider_says(body: &str) -> (String, Option<Value>) {
    let text = js::head(body, 4000);
    let (found, code): (Option<Value>, Option<Value>) = match serde_json::from_str::<Value>(text) {
        Ok(parsed) => {
            let error = parsed.get("error");
            let code = error.and_then(|error| error.get("code")).filter(|code| !code.is_null()).cloned();
            let detail = parsed.get("detail");
            let pick = |value: Option<&Value>| value.filter(|value| !value.is_null()).cloned();
            let found = pick(error.and_then(|error| error.get("message")))
                .or_else(|| error.filter(|error| error.is_string()).cloned())
                .or_else(|| pick(detail.and_then(|detail| detail.get("message"))))
                .or_else(|| detail.filter(|detail| detail.is_string()).cloned())
                .or_else(|| {
                    detail.and_then(Value::as_array).map(|list| {
                        Value::String(
                            list.iter()
                                .filter_map(|item| item.get("msg"))
                                .filter(|msg| !msg.is_null() && *msg != &json!("") && *msg != &json!(false) && *msg != &json!(0))
                                .map(js::string)
                                .collect::<Vec<_>>()
                                .join("; "),
                        )
                    })
                })
                .or_else(|| pick(parsed.get("message")))
                .or_else(|| pick(error.and_then(|error| error.get("status"))));
            (found, code)
        }
        // Not JSON: a short plain answer is kept; a page of markup is not.
        Err(_) => ((!text.is_empty() && !js::trim_start(text).starts_with('<')).then(|| Value::String(text.to_owned())), None),
    };
    (found.as_ref().and_then(Value::as_str).map(clean).unwrap_or_default(), code)
}

/// What a form field of text says: absent keeps what there is, null or empty clears.
pub fn text_field(value: Option<&Value>, before: Option<&Value>, limit: usize, label: &str, pattern: impl Fn(&str) -> bool) -> Result<Option<Value>> {
    let Some(value) = value else { return Ok(before.cloned()) };
    if value.is_null() || value == &json!("") {
        return Ok(None);
    }
    let bad = || Error::new(format!("Use up to {limit} plain characters for the {label}."));
    let Some(text) = value.as_str() else { return Err(bad()) };
    let trimmed = js::trim(text);
    if js::len(trimmed) > limit || !pattern(trimmed) {
        return Err(bad());
    }
    Ok(Some(Value::String(trimmed.to_owned())))
}

/// A web address: an origin and optional path, no login in it, no query. Plain http only where
/// `plain_ok` or for this computer.
pub fn address(value: Option<&Value>, before: Option<&Value>, label: &str, plain_ok: bool) -> Result<Option<Value>> {
    let Some(value) = value else { return Ok(before.cloned()) };
    if value.is_null() || value == &json!("") {
        return Ok(None);
    }
    let bad = || Error::new(format!("That {label} isn't a valid web address."));
    let Some(text) = value.as_str().filter(|text| js::len(text) <= 300) else { return Err(bad()) };
    let Ok(url) = url::Url::parse(js::trim(text)) else { return Err(bad()) };
    if !url.username().is_empty()
        || url.password().is_some_and(|password| !password.is_empty())
        || url.query().is_some_and(|query| !query.is_empty())
        || url.fragment().is_some_and(|hash| !hash.is_empty())
    {
        return Err(bad());
    }
    let secure = url.scheme() == "https";
    if !secure && !(url.scheme() == "http" && (plain_ok || is_loopback(url.host_str().unwrap_or("")))) {
        return Err(Error::new(format!("Use an https address for the {label}.")));
    }
    let origin = url.origin().ascii_serialization();
    Ok(Some(Value::String(format!("{origin}{}", url.path().trim_end_matches('/')))))
}

/// `/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/`.
pub fn is_language(text: &str) -> bool {
    let mut parts = text.split('-');
    let first = parts.next().unwrap_or("");
    (2..=3).contains(&first.len())
        && first.bytes().all(|byte| byte.is_ascii_alphabetic())
        && parts.all(|part| (2..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

/// `/^[A-Za-z0-9][A-Za-z0-9_.:/ -]{0,199}$/`.
pub fn is_name(text: &str) -> bool {
    let mut bytes = text.bytes();
    bytes.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && text.len() <= 200
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.:/ -".contains(&byte))
}

/// `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/`, which is also what an Azure model or deployment is.
pub fn is_slug(text: &str) -> bool {
    let mut bytes = text.bytes();
    bytes.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && text.len() <= 64
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

/// `/^[a-z0-9-]{2,40}$/`.
pub fn is_region(text: &str) -> bool {
    (2..=40).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// `/^[0-9A-Za-z.-]{4,40}$/`.
pub fn is_api_version(text: &str) -> bool {
    (4..=40).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
}

/// `/^[A-Za-z0-9_-]{1,100}$/`.
pub fn is_agent_id(text: &str) -> bool {
    (1..=100).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `/^[\w-]{1,100}$/`.
pub fn is_word_id(text: &str) -> bool {
    is_agent_id(text)
}

/// A language as the OpenAI routes want it: "en-US" is "en" (the page only keeps regional codes for Chinese).
pub fn iso(language: &str) -> String {
    if language.len() >= 3 && language[..3].eq_ignore_ascii_case("zh-") {
        language.to_lowercase()
    } else {
        language.split('-').next().unwrap_or("").to_lowercase()
    }
}

// ── Azure voices ────────────────────────────────────────────────────────────────────────────────

/// The `:model` part of an Azure voice name ("en-US-Harper:MAI-Voice-2.1"), or "".
pub fn model_of(voice: &str) -> &str {
    voice.split_once(':').map_or("", |(_, model)| model)
}

pub fn base_of(voice: &str) -> &str {
    voice.split_once(':').map_or(voice, |(base, _)| base)
}

pub fn locale_of_voice(voice: &str) -> String {
    base_of(voice).split('-').take(2).collect::<Vec<_>>().join("-")
}

/// Azure's voices for a model from the documented table, as the list would give them.
pub fn mai_voices(model: &str) -> Vec<Value> {
    MAI_VOICES
        .iter()
        .flat_map(|(locale, names)| names.iter().map(move |name| json!({"id": format!("{locale}-{name}:{model}"), "name": name, "language": locale})))
        .collect()
}

/// How ICU's root collation orders an ASCII character: white space, then punctuation, digits, letters.
fn rank(c: char) -> (u8, u32) {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if c.is_whitespace() {
        (0, c as u32)
    } else if let Some(at) = PUNCTUATION.find(c) {
        (1, at as u32)
    } else if c.is_ascii_digit() {
        (2, c as u32)
    } else if c.is_ascii_alphabetic() {
        (3, c.to_ascii_lowercase() as u32)
    } else {
        (4, c as u32)
    }
}

/// `a.localeCompare(b)` for the names of models: by letters first, then lower case before upper.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let primary = a.chars().map(rank).cmp(b.chars().map(rank));
    if primary != Ordering::Equal {
        return primary;
    }
    for (x, y) in a.chars().zip(b.chars()) {
        if x != y {
            return if x.is_ascii_lowercase() { Ordering::Less } else { Ordering::Greater };
        }
    }
    Ordering::Equal
}

fn parse_mai(id: &str) -> Option<(Vec<u64>, bool)> {
    let lower = id.to_ascii_lowercase();
    let rest = lower.strip_prefix("mai-voice-")?;
    let (version, flash) = match rest.find('-') {
        Some(at) => (&rest[..at], true),
        None => (rest, false),
    };
    let parts: Vec<u64> = version.split('.').map(|part| part.parse::<u64>().ok()).collect::<Option<_>>()?;
    Some((parts, flash))
}

/// Newest MAI voice model first ("MAI-Voice-2.1", "MAI-Voice-2.1-Flash", "MAI-Voice-2", "MAI-Voice-2-Flash"), then the others by name.
pub fn by_model(a: &str, b: &str) -> Ordering {
    match (parse_mai(a), parse_mai(b)) {
        (Some(x), Some(y)) => {
            for at in 0..x.0.len().max(y.0.len()) {
                let diff = y.0.get(at).copied().unwrap_or(0).cmp(&x.0.get(at).copied().unwrap_or(0));
                if diff != Ordering::Equal {
                    return diff;
                }
            }
            x.1.cmp(&y.1).then_with(|| locale_compare(a, b))
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => locale_compare(a, b),
    }
}

/// The name Azure is asked to speak with for a chosen model. A voice that already names this model
/// is kept; a plain MAI voice name gets the model added; a voice of another model, or a standard
/// neural voice, is replaced by the model's first documented voice for the same language.
pub fn azure_voice_name(voice: Option<&str>, model: &str, language: Option<&str>) -> String {
    if model.is_empty() {
        return voice.unwrap_or(AZURE_SPEECH_VOICE).to_owned();
    }
    if let Some(voice) = voice.filter(|voice| !voice.is_empty()) {
        let named = model_of(voice);
        if named.eq_ignore_ascii_case(model) {
            return voice.to_owned();
        }
        if named.is_empty() && !voice.to_ascii_lowercase().ends_with("neural") {
            return format!("{voice}:{model}");
        }
    }
    let locale = match voice.filter(|voice| !voice.is_empty()) {
        Some(voice) => locale_of_voice(voice),
        None => language.filter(|language| !language.is_empty()).unwrap_or("en-US").to_owned(),
    };
    let first = |locale: &str| locale.split('-').next().unwrap_or("").to_owned();
    let at = MAI_VOICES
        .iter()
        .find(|(known, _)| *known == locale)
        .or_else(|| MAI_VOICES.iter().find(|(known, _)| first(known) == first(&locale)))
        .unwrap_or(&MAI_VOICES[0]);
    format!("{}-{}:{model}", at.0, at.1[0])
}

// ── A voice of a bot's own ──────────────────────────────────────────────────────────────────────
// A bot may keep a voice of its own (`bot.voice`; "bot-voice-v1"):
//   { tts?: { provider?, model?, voice?, speed? }, live?: { provider?, model?, voice? }, working?: "off" | "subtle" | "normal" }
// Every field is optional and an absent one means "the same as Settings › Voice". No key is ever in it.

const AZURE_DEPLOYMENT: &str = "Use up to 64 letters, digits, dots, hyphens or underscores for the Azure deployment name. Start with a letter or digit.";

/// What a bot's `voice` field may hold, or the reason it can't be saved. `None` is nothing set.
pub fn check_bot_voice(value: &Value) -> std::result::Result<Option<Value>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(fields) = value.as_object().filter(|fields| fields.keys().all(|key| matches!(key.as_str(), "tts" | "live" | "working"))) else {
        return Err("That voice can't be saved.".to_owned());
    };
    let mut voice = Map::new();
    if let Some(working) = fields.get("working").filter(|working| !working.is_null() && *working != &json!("")) {
        match working.as_str().filter(|level| WORKING_LEVELS.contains(level)) {
            Some(level) => voice.put_value("working", level),
            None => return Err("The working sound is Off, Subtle or Normal.".to_owned()),
        }
    }
    for section in ["tts", "live"] {
        let Some(given) = fields.get(section).filter(|given| !given.is_null()) else { continue };
        let label = if section == "tts" { "reading aloud" } else { "live voice" };
        let allowed: &[&str] = if section == "tts" { &["provider", "model", "voice", "speed"] } else { &["provider", "model", "voice"] };
        let Some(given) = given.as_object().filter(|given| given.keys().all(|key| allowed.contains(&key.as_str()))) else {
            return Err(format!("That {label} voice can't be saved."));
        };
        let mut next = Map::new();
        for key in ["provider", "model", "voice"] {
            let Some(item) = given.get(key).filter(|item| !item.is_null() && *item != &json!("")) else { continue };
            if key == "provider" {
                let known: &[&str] = if section == "tts" { &TTS_PROVIDERS } else { &LIVE_PROVIDERS };
                match item.as_str().filter(|provider| known.contains(provider)) {
                    Some(provider) => next.put_value("provider", provider),
                    None => return Err(format!("That {label} choice isn't supported.")),
                }
            } else {
                let trimmed = item.as_str().map(js::trim);
                if section == "live" && key == "model" && next.text("provider") == Some("azure") {
                    if !trimmed.is_some_and(is_slug) {
                        return Err(AZURE_DEPLOYMENT.to_owned());
                    }
                } else if !trimmed.is_some_and(is_name) {
                    return Err(format!("Use up to 200 plain characters for the {key}."));
                }
                next.put_value(key, trimmed.unwrap_or_default());
            }
        }
        if let Some(speed) = given.get("speed").filter(|speed| !speed.is_null()) {
            let Some(speed) = speed.as_f64().filter(|speed| speed.is_finite() && (0.5..=2.0).contains(speed)) else {
                return Err("Speed is between 0.5 and 2.".to_owned());
            };
            next.insert("speed".to_owned(), number(js::round(speed * 100.0) / 100.0));
        }
        if !next.is_empty() {
            voice.insert(section.to_owned(), Value::Object(next));
        }
    }
    Ok(if voice.is_empty() { None } else { Some(Value::Object(voice)) })
}

trait PutValue {
    fn put_value(&mut self, key: &str, value: &str);
}

impl PutValue for Map {
    fn put_value(&mut self, key: &str, value: &str) {
        self.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

/// A bot's voice as it may be saved (null clears it). A plain sentence for anything else.
pub fn bot_voice_field(value: &Value) -> Result<Option<Value>> {
    check_bot_voice(value).map_err(Error::new)
}

/// A bot's voice as saved, or nothing. A voice that fails the check is not used at all.
pub fn clean_bot_voice(value: &Value) -> Option<Value> {
    check_bot_voice(value).ok().flatten()
}

/// What reading aloud uses: a bot's own choices over the shared ones.
#[derive(Clone, Debug, PartialEq)]
pub struct TtsChoice {
    pub provider: Value,
    pub model: Option<String>,
    pub voice: Option<String>,
    pub speed: Option<f64>,
}

fn pick_text(value: &Value, key: &str) -> Option<String> {
    value.text(key).map(str::to_owned)
}

/// The reading voice a bot gets: its own choices over the shared ones. The shared model and voice
/// belong to the shared provider, so they are used only while the provider is the same.
pub fn effective_tts(shared: &Value, over: Option<&Value>) -> TtsChoice {
    let own = over.unwrap_or(&Value::Null);
    let provider = [own.at("provider"), shared.at("provider")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
    let same = provider == *shared.at("provider");
    TtsChoice {
        provider,
        model: pick_text(own, "model").or_else(|| if same { pick_text(shared, "model") } else { None }),
        voice: pick_text(own, "voice").or_else(|| if same { pick_text(shared, "voice") } else { None }),
        speed: own.number("speed").or_else(|| shared.number("speed")),
    }
}

/// The working sound a bot gets: its own level, else the shared one, else "normal".
pub fn effective_working(shared: &Value, own: Option<&str>) -> String {
    own.filter(|level| WORKING_LEVELS.contains(level))
        .or_else(|| shared.text("level").filter(|level| WORKING_LEVELS.contains(level)))
        .unwrap_or("normal")
        .to_owned()
}

/// What live voice uses.
#[derive(Clone, Debug, PartialEq)]
pub struct LiveChoice {
    pub provider: Value,
    pub model: Option<String>,
    pub voice: Option<String>,
}

/// The same for live voice. `asked` is a provider a caller names itself; the bot's choices count
/// only for a provider they fit.
pub fn effective_live(shared: &Value, over: Option<&Value>, asked: Option<&Value>) -> LiveChoice {
    let own = over.unwrap_or(&Value::Null);
    let provider =
        [asked.unwrap_or(&Value::Null), own.at("provider"), shared.at("provider")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
    let mine = !own.has("provider") || *own.at("provider") == provider;
    let same = *shared.at("provider") == provider;
    LiveChoice {
        model: if mine { pick_text(own, "model") } else { None }.or_else(|| if same { pick_text(shared, "model") } else { None }),
        voice: if mine { pick_text(own, "voice") } else { None }.or_else(|| if same { pick_text(shared, "voice") } else { None }),
        provider,
    }
}
