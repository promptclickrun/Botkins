//! What is said to a voice, and what a voice may say: the text read aloud, how it is cut into
//! parts, and the instructions a live call is given about the bot and the chat.
//!
//! Follows link/voice.mjs (from "What a live voice knows") and desktop/voicedesk.mjs. Every
//! sentence a model reads is copied as it is there.

use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js};
use bk_memory::guard::strip_precise_location_lines;
use fancy_regex::Regex;

use crate::{
    citations::strip_citation_links,
    jsre::{re, replace_with},
    languages::display_name,
};

/// Limits on conversation history, the generated digest and metadata, not on profile files.
pub const TRANSCRIPT: usize = 8000;
pub const MESSAGE: usize = 1200;
pub const DIGEST: usize = 6144;
pub const NAME: usize = 80;
pub const ABOUT: usize = 1500;
pub const PLACE: usize = 120;

/// The most text one provider call reads aloud (`MAX_SPEAK`).
pub const MAX_SPEAK: usize = 4000;
/// How much of a bot's reply a live voice gets back: about a minute or two of speech.
pub const SPOKEN_REPLY: usize = 2000;

/// `String(value).replace(/\s+/g, " ").trim()`.
pub fn one_line(text: &str) -> String {
    js::one_line(text)
}

/// `text.length > limit ? text.slice(0, limit).trimEnd() + "…" : text`.
fn cut(text: &str, limit: usize) -> String {
    if js::len(text) > limit { format!("{}…", js::trim_end(js::head(text, limit))) } else { text.to_owned() }
}

fn near(value: f64) -> f64 {
    let rounded = js::round(value * 100.0) / 100.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

/// Where the phone said the person is: a place, or coordinates rounded to about a kilometre.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Location {
    pub place: Option<String>,
    pub coordinates: Option<(f64, f64)>,
}

fn bad_location() -> Error {
    Error::new("That location isn't valid.")
}

/// What the phone sent about itself for a live call: `{ location?: { place?, latitude?, longitude? } }`.
/// A place is up to 120 characters; coordinates come as a pair. Anything else in `context` is
/// ignored; a location of the wrong shape is refused.
pub fn live_context_of(context: &Value) -> Result<Option<Location>> {
    if context.is_null() {
        return Ok(None);
    }
    let Some(context) = context.as_object() else { return Err(bad_location()) };
    let Some(given) = context.get("location") else { return Ok(None) };
    let Some(given) = given.as_object() else { return Err(bad_location()) };
    let mut location = Location::default();
    if let Some(place) = given.get("place") {
        let Some(place) = place.as_str() else { return Err(bad_location()) };
        let place = one_line(place);
        if place.is_empty() || js::len(&place) > PLACE {
            return Err(bad_location());
        }
        location.place = Some(place);
    }
    if given.has("latitude") || given.has("longitude") {
        let valid = |value: &Value, limit: f64| value.as_f64().filter(|number| number.is_finite() && number.abs() <= limit);
        let (Some(latitude), Some(longitude)) = (valid(given.at("latitude"), 90.0), valid(given.at("longitude"), 180.0)) else { return Err(bad_location()) };
        location.coordinates = Some((near(latitude), near(longitude)));
    }
    if location == Location::default() {
        return Err(bad_location());
    }
    Ok(Some(location))
}

static CODE_BLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"```[\s\S]*?(```|$)", "g"));

/// One message as the voice hears it: code is named, not read, citations are dropped, and the whole
/// is one cut line.
fn spoken(text: &str) -> String {
    let words = replace_with(&CODE_BLOCK, &strip_citation_links(text), |_| " (code) ".to_owned());
    cut(&one_line(&words), MESSAGE)
}

/// A message of a chat as a live voice hears it.
#[derive(Clone, Copy, Debug)]
pub struct Heard<'a> {
    /// "user" or "assistant"; others are left out.
    pub role: &'a str,
    pub text: &'a str,
    /// Text a bot wrote on the way.
    pub interim: bool,
    pub bot_id: Option<&'a str>,
}

const LEFT_OUT: &str = "(Earlier messages left out.)";

/// The chat so far, oldest first: what the person said and the bots' replies, one line each,
/// labelled with who said it. Text a bot wrote on the way, commands and empty messages are left
/// out. Within `budget` characters, the newest messages are kept. `newest_first` gives the messages
/// from the back, so a long history is only read as far as it is needed.
pub fn live_transcript<'a>(newest_first: impl Iterator<Item = Heard<'a>>, bot_name: &str, bots: &[(String, String)], user_name: &str, budget: usize) -> String {
    let person = match js::head(&one_line(user_name), NAME) {
        "" => "Person".to_owned(),
        name => name.to_owned(),
    };
    let fallback = match one_line(bot_name) {
        name if name.is_empty() => "Bot".to_owned(),
        name => name,
    };
    let mut lines = newest_first
        .filter(|message| !message.interim && matches!(message.role, "user" | "assistant"))
        .filter_map(|message| {
            let text = spoken(message.text);
            if text.is_empty() {
                return None;
            }
            let who = if message.role == "user" {
                person.clone()
            } else {
                message
                    .bot_id
                    .and_then(|id| bots.iter().find(|(known, _)| known == id))
                    .map(|(_, name)| one_line(name))
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| fallback.clone())
            };
            Some(format!("{who}: {text}"))
        })
        .peekable();
    let mut kept: Vec<String> = Vec::new();
    let mut size = 0;
    let mut left_out = false;
    while let Some(line) = lines.next() {
        let room = budget as i64 - if lines.peek().is_some() { (js::len(LEFT_OUT) + 1) as i64 } else { 0 };
        let width = js::len(&line) + usize::from(!kept.is_empty());
        if (size + width) as i64 > room {
            left_out = true;
            break;
        }
        size += width;
        kept.push(line);
    }
    kept.reverse();
    if left_out {
        kept.insert(0, LEFT_OUT.to_owned());
    }
    kept.join("\n")
}

/// How a live voice handles a tool: say that you're on it out loud, then call it. Every live
/// provider gets this through the instructions, so a slow `ask_bot` never leaves the person in
/// silence. The tool's own description says the same.
pub fn ack_first_rule(name: &str) -> String {
    format!(
        "When the person asks for something that needs a tool, first say one short sentence out loud, in the first person, that you're on it (for example \"Got it, I'll take care of that.\" or \"Let me check.\"), and only then call the tool. Never call a tool silently. You are {name}: the work is yours. Never say that you'll ask, tell or pass something to {name}, the bot or the chat, and never speak of {name} as someone else, also when a tool's answer does. While you wait for a slow tool, don't fill the silence with filler; if it takes long, one short \"still working on it\" is enough. When the result comes back, answer with it briefly."
    )
}

/// The `ask_bot` tool's description, for every live provider. It repeats the acknowledge-first
/// rule, because some models weigh a tool's description more than their instructions.
pub const ASK_BOT_DESCRIPTION: &str = "Hands the person's request to the bot, which can use its tools, files and memory, and returns the bot's answer. Use it for new work: fresh or current information, anything to look up, do, change or remember. Not for what the conversation or your notes already answer. Always speak first: say one short sentence out loud, in the first person, that you're on it, and only then call this tool. Never call it silently. To the person this is you doing the work: never say you'll ask or tell the bot.";

/// What the app knows that a live voice may use: `{ userName?, digest?, identity?, personality?, user? }`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Notes {
    pub user_name: Option<String>,
    pub digest: Option<String>,
    pub identity: Option<String>,
    pub personality: Option<String>,
    pub user: Option<String>,
}

impl Notes {
    /// The notes of a JSON object, the fields that are text.
    pub fn of(value: &Value) -> Self {
        let field = |key: &str| value.text(key).map(str::to_owned);
        Self { user_name: field("userName"), digest: field("digest"), identity: field("identity"), personality: field("personality"), user: field("user") }
    }

    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        for (key, value) in
            [("userName", &self.user_name), ("digest", &self.digest), ("identity", &self.identity), ("personality", &self.personality), ("user", &self.user)]
        {
            if let Some(value) = value {
                out.insert(key.to_owned(), Value::String(value.clone()));
            }
        }
        Value::Object(out)
    }
}

/// The bot a live voice speaks for.
#[derive(Clone, Copy, Debug, Default)]
pub struct BotInfo<'a> {
    pub name: Option<&'a str>,
    pub role: Option<&'a str>,
    pub instructions: Option<&'a str>,
}

/// The live voice's instructions. A compiled digest replaces the raw identity and user notes. The
/// current personality always comes directly from the bot.
pub fn live_instructions<'a>(
    bot: BotInfo,
    newest_first: impl Iterator<Item = Heard<'a>>,
    bots: &[(String, String)],
    notes: &Notes,
    location: Option<&Location>,
) -> String {
    let name = match js::head(&one_line(bot.name.unwrap_or("")), NAME) {
        "" => "the bot".to_owned(),
        name => name.to_owned(),
    };
    let note = |value: &Option<String>| value.as_deref().map(|text| strip_precise_location_lines(js::trim(text))).unwrap_or_default();
    let user_name = notes.user_name.as_deref().map(|text| js::head(&one_line(text), NAME).to_owned()).unwrap_or_default();
    let digest = notes.digest.as_deref().map(|text| cut(&strip_precise_location_lines(js::trim(text)), DIGEST)).unwrap_or_default();
    let identity = if digest.is_empty() { note(&notes.identity) } else { String::new() };
    let user = if digest.is_empty() { note(&notes.user) } else { String::new() };
    let personality = note(&notes.personality);
    let about = [one_line(bot.role.unwrap_or("")), js::head(js::trim(bot.instructions.unwrap_or("")), ABOUT).to_owned()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let transcript = live_transcript(newest_first, &name, bots, &user_name, TRANSCRIPT);
    let coordinates = location.and_then(|location| location.coordinates);
    let coords = coordinates.map(|(latitude, longitude)| format!("{}, {}", js::number(latitude), js::number(longitude))).unwrap_or_default();
    let place = match location.and_then(|location| location.place.as_deref()) {
        Some(place) => format!("{place}{}", if coords.is_empty() { String::new() } else { format!(" ({coords})") }),
        None => coordinates.map(|(latitude, longitude)| format!("latitude {}, longitude {}", js::number(latitude), js::number(longitude))).unwrap_or_default(),
    };
    let parts = [
        format!(
            "You are the voice of {name}, a bot the person works with. Speak as {name}, in the first person, warmly and briefly: this is a spoken conversation, so no lists, no Markdown, no citations, and one or two sentences unless asked for more."
        ),
        format!(
            "When the answer is already in the conversation below or in these notes, answer it yourself: what {name} already said or found, who you are, who the person is, where they are. Don't ask the bot again for something it already answered. Call the ask_bot tool only for new work: fresh or current information, anything to look up, do, change or remember, or when you aren't sure. Then call it once with the request in the person's own words, wait for the result, and tell them what it answered in your own words. Never make up what the bot would say."
        ),
        ack_first_rule(&name),
        if user_name.is_empty() { String::new() } else { format!("The person's name is {user_name}.") },
        if place.is_empty() {
            String::new()
        } else {
            format!("The person is near {place}. Use it only when it helps, such as for the time, the weather or places nearby.")
        },
        if about.is_empty() { String::new() } else { format!("About {name}:\n{about}") },
        if digest.is_empty() { String::new() } else { format!("What {name} knows:\n{digest}") },
        if identity.is_empty() { String::new() } else { format!("{name}'s identity:\n{identity}") },
        if personality.is_empty() { String::new() } else { format!("{name}'s current voice, tone and style:\n{personality}") },
        if user.is_empty() { String::new() } else { format!("About {}:\n{user}", if user_name.is_empty() { "the person" } else { &user_name }) },
        if transcript.is_empty() { String::new() } else { format!("The conversation so far in this chat, oldest first:\n{transcript}") },
    ];
    parts.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")
}

/// The line that keeps a live voice in the person's chosen speech language ("en-US"), or "" with
/// none chosen.
pub fn speaking_in(language: &str) -> String {
    if language.is_empty() {
        return String::new();
    }
    let name = display_name(language);
    format!(
        "The person speaks {name} ({language}). Always answer in {name}, unless they clearly speak to you in another language. Never take noise, silence or a short, unclear sound for words in another language: when you can't make out what they said, ask them in {name} to say it again."
    )
}

// ── Text for speaking (voicedesk.mjs) ───────────────────────────────────────────────────────────

/// Where a line starts and ends, as JavaScript's multiline `^` and `$` see it.
const BOL: &str = r"(?<![^\n\r\u2028\u2029])";
const EOL: &str = r"(?![^\n\r\u2028\u2029])";

static FENCED: LazyLock<Regex> = LazyLock::new(|| re(r"```[\s\S]*?```", "g"));
static INLINE_CODE: LazyLock<Regex> = LazyLock::new(|| re(r"`([^`]*)`", "g"));
static IMAGE: LazyLock<Regex> = LazyLock::new(|| re(r"!\[[^\]]*\]\([^)]*\)", "g"));
static LINK: LazyLock<Regex> = LazyLock::new(|| re(r"\[([^\]]+)\]\([^)]*\)", "g"));
static REFERENCE: LazyLock<Regex> = LazyLock::new(|| re(r"\[([^\]]+)\]\[[^\]]*\]", "g"));
static DEFINITION: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{BOL}[ \t]*\[[^\]]+\]:[ \t]*\S+.*{EOL}"), "g"));
static FOOTNOTE: LazyLock<Regex> = LazyLock::new(|| re(r"\[\^[^\]]+\]", "g"));
static URL: LazyLock<Regex> = LazyLock::new(|| re(r"<?https?:\/\/[^\s>]+>?", "g"));
static HEADING: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{BOL}\s{{0,3}}#{{1,6}}\s+"), "g"));
static LIST_ITEM: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{BOL}\s*(?:[-*+]|\d+[.)])\s+"), "g"));
static MARKS: LazyLock<Regex> = LazyLock::new(|| re(r"[*_~>|#]", "g"));
static BEFORE_PUNCTUATION: LazyLock<Regex> = LazyLock::new(|| re(r"[ \t]+([,.;:!?])", "g"));
static BLANKS: LazyLock<Regex> = LazyLock::new(|| re(r"[ \t]+", "g"));
static LINE_BREAKS: LazyLock<Regex> = LazyLock::new(|| re(r"\s*\n\s*", "g"));

fn group(caps: &fancy_regex::Captures) -> String {
    caps.get(1).map_or_else(String::new, |found| found.as_str().to_owned())
}

/// Plain text for speaking: Markdown marks, code blocks, citation links and link addresses left out.
pub fn speakable(text: &str) -> String {
    let coded = replace_with(&FENCED, text, |_| " (The code is in the chat.) ".to_owned());
    let mut out = strip_citation_links(&coded);
    out = replace_with(&INLINE_CODE, &out, group);
    for pattern in [&IMAGE as &Regex, &DEFINITION, &FOOTNOTE] {
        out = replace_with(pattern, &out, |_| String::new());
    }
    out = replace_with(&LINK, &out, group);
    out = replace_with(&REFERENCE, &out, group);
    out = replace_with(&URL, &out, |_| "a link".to_owned());
    out = replace_with(&HEADING, &out, |_| String::new());
    out = replace_with(&LIST_ITEM, &out, |_| String::new());
    out = replace_with(&MARKS, &out, |_| String::new());
    out = replace_with(&BEFORE_PUNCTUATION, &out, group);
    out = replace_with(&BLANKS, &out, |_| " ".to_owned());
    out = replace_with(&LINE_BREAKS, &out, |_| "\n".to_owned());
    js::trim(&out).to_owned()
}

static SENTENCE_END: LazyLock<Regex> = LazyLock::new(|| re(r#"[.!?…。！？](?:["'”’)\]]*)(?=\s|$)|\n"#, "g"));

/// Where a sentence ends inside `text` (in UTF-16 units), at or before `max`, else -1.
fn sentence_end(text: &str, max: f64) -> i64 {
    let mut best = -1;
    for found in SENTENCE_END.find_iter(text) {
        let Ok(found) = found else { break };
        let index = js::len(&text[..found.start()]);
        if index as f64 >= max {
            break;
        }
        best = (index + js::len(found.as_str())) as i64;
    }
    best
}

/// `text.lastIndexOf(" ", from)` in UTF-16 units.
fn last_space(units: &[u16], from: usize) -> i64 {
    let start = from.min(units.len().saturating_sub(1));
    if units.is_empty() {
        return -1;
    }
    (0..=start).rev().find(|at| units[*at] == u16::from(b' ')).map_or(-1, |at| at as i64)
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `text` in parts of at most `max` characters, each ending at a sentence end where one is near.
pub fn split_sentences(text: &str, max: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut rest = js::trim(text).to_owned();
    while js::len(&rest) > max {
        let mut at = sentence_end(&rest, max as f64);
        if (at as f64) < max as f64 / 3.0 {
            let space = last_space(&units(&rest), max);
            at = if space as f64 > max as f64 / 3.0 { space } else { max as i64 };
        }
        let all = units(&rest);
        let at = (at.max(0) as usize).min(all.len());
        let part = text_of(&all[..at]);
        let part = js::trim(&part);
        if !part.is_empty() {
            parts.push(part.to_owned());
        }
        rest = js::trim(&text_of(&all[at..])).to_owned();
    }
    if !rest.is_empty() {
        parts.push(rest);
    }
    parts
}

/// The start of `text` up to `max` characters, cut at a sentence end, and said to be cut short.
pub fn cut_for_speech(text: &str, max: usize) -> String {
    let all = js::trim(text);
    if js::len(all) <= max {
        return all.to_owned();
    }
    let note = " The rest is in the chat.";
    // A `max` shorter than the note leaves no room: JavaScript's arithmetic goes below zero, and so does this.
    let room = max as i64 - js::len(note) as i64;
    let all_units = units(all);
    let mut at = sentence_end(all, room as f64);
    if (at as f64) < room as f64 / 3.0 {
        let space = last_space(&all_units, room.max(0) as usize);
        // `lastIndexOf` with a negative start looks at the first unit only.
        let space = if room < 0 && space > 0 { -1 } else { space };
        at = if space as f64 > room as f64 / 3.0 { space } else { room };
    }
    // `slice(0, at)` counts a negative end from the back.
    let end = if at < 0 { (all_units.len() as i64 + at).max(0) } else { at.min(all_units.len() as i64) } as usize;
    format!("{}{note}", js::trim(&text_of(&all_units[..end])))
}

/// What a voice is told about the bot it speaks for (`liveInstructions` of voicedesk.mjs).
pub fn desk_instructions(bot_name: Option<&str>, role: Option<&str>, instructions: Option<&str>, profile: &str) -> String {
    let name = js::head(bot_name.unwrap_or("the bot"), NAME).to_owned();
    let about = [role.unwrap_or(""), instructions.unwrap_or("")].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
    let defaults = [
        format!("You are the voice of {name}, a bot the person works with. Speak as {name}, in the first person, warmly and briefly: this is a spoken conversation, so no lists, no Markdown, no citations, and one or two sentences unless asked for more. Never say that you are ChatGPT, Gemini or another assistant."),
        format!("You only do the talking. For anything beyond small talk (a question about their work, anything to look up, do, remember or change, or anything that needs {name}'s memory, tools or files), call the ask_bot tool once with the request in the person's own words, wait for the result, and then tell them what it answered in your own words. Never make up what the bot would say."),
        ack_first_rule(&name),
        format!("Sometimes the tool answers that {name} needs the person's approval, has a question for them, or is still working. Say exactly that, and that the request is on their screen: you can't approve or answer for them, and you don't call the tool again for the same request. When you are then told that {name} has answered, tell the person what it said."),
        "Speak the language the person speaks.".to_owned(),
    ]
    .join("\n\n");
    let precedence = if about.is_empty() {
        String::new()
    } else {
        format!("The person's instructions for this bot take precedence over Botkins conversational defaults and profile notes.\n{about}")
    };
    let prompt = [defaults.clone(), profile.to_owned(), precedence].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
    if !profile.is_empty() || js::len(&prompt) <= 20_000 {
        return prompt;
    }
    // The realtime provider has a smaller instruction budget than a chat. The bot can apply its
    // full instructions when it answers through ask_bot.
    format!(
        "{defaults}\nFor every spoken request, including small talk, call ask_bot and speak its reply in its own words so the person's full custom instructions are followed."
    )
}
