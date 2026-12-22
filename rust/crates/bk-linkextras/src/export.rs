//! A chat as a transcript file: Markdown, plain text or CSV ("chat-export-v1"). Follows
//! `chat-export.mjs` (layout) and `desktop/desktop/chat-transcripts.mjs` (finding the chat).
//!
//! A transcript is the conversation only, one turn per message. A chat is read twice, newest state
//! let go in between: once for the header (the bots and people who spoke and how many turns there
//! are) and once to write each turn out as it is made, so a chat of any length is never held as one
//! string or one list. [`transcript_of`] and [`render`] are the small, whole-in-memory forms the
//! tests and a short chat use.

use std::{ops::ControlFlow, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js};
use bk_state::{Chat, Doc, Message, Rows};
use fancy_regex::Regex as Fancy;
use indexmap::IndexSet;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::util::object;

/// The formats, in the order they are offered.
pub const FORMATS: [&str; 3] = ["md", "txt", "csv"];
/// The byte order mark at the start of a CSV file, so that Excel reads it as UTF-8.
pub const CSV_BOM: char = '\u{feff}';

const SILENT: &str = "[SILENT]";
const HIDDEN_FENCES: [&str; 6] = ["card", "botkins-card", "bighelp-card", "a2ui", "references", "bighelp-references"];
const CARD_FENCES: [&str; 4] = ["card", "botkins-card", "bighelp-card", "a2ui"];
const TOOL_LINE: usize = 160;
const WRONG_FORMAT: &str = "Choose a format: md, txt or csv.";
/// JavaScript's `\s`, as the inside of a character class.
const WS: &str = r"\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// `{ label, extension, mime }` of a format.
pub fn type_of(format: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match format {
        "md" => Some(("Markdown", "md", "text/markdown")),
        "txt" => Some(("Plain text", "txt", "text/plain")),
        "csv" => Some(("CSV", "csv", "text/csv")),
        _ => None,
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn one_line(value: &Value, max: usize) -> String {
    let flat = js::one_line(text(value));
    if js::len(&flat) > max { format!("{}…", js::trim_end(js::head(&flat, max - 1))) } else { flat }
}

fn base_name(path: &Value) -> String {
    let own = text(path);
    let trimmed = own.trim_end_matches(['\\', '/']);
    let last = trimmed.rsplit(['\\', '/']).next().unwrap_or_default();
    if last.is_empty() { own.to_owned() } else { last.to_owned() }
}

/// `String(value)` of a field that may not be there.
fn show(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

// ----- time -----

fn zone_of(name: &str) -> Option<jiff::tz::TimeZone> {
    static OFFSET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([+-])([0-9]{2})(?::?([0-9]{2}))?$").expect("a fixed pattern"));
    if let Some(found) = OFFSET.captures(name) {
        let hours: i32 = found[2].parse().ok()?;
        let minutes: i32 = found.get(3).map_or(Some(0), |part| part.as_str().parse().ok())?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        let seconds = (hours * 60 + minutes) * 60 * if &found[1] == "-" { -1 } else { 1 };
        return jiff::tz::Offset::from_seconds(seconds).ok().map(jiff::tz::TimeZone::fixed);
    }
    jiff::tz::TimeZone::get(name).ok()
}

/// Whether `zone` is a time zone this runtime knows (an IANA name such as "America/Chicago").
pub fn valid_time_zone(zone: &Value) -> bool {
    zone.as_str().is_some_and(|zone| !zone.is_empty() && js::len(zone) <= 64 && zone_of(zone).is_some())
}

/// The time zone of this computer, as a name.
fn local_zone() -> String {
    jiff::tz::TimeZone::system().iana_name().filter(|name| !name.is_empty()).unwrap_or("UTC").to_owned()
}

/// A moment in a time zone: `(date "2026-12-04", label "2026-12-04 3:21 AM -06:00", iso "2026-12-04T03:21:00-06:00")`.
pub fn time_in(ms: f64, zone: &str) -> Option<(String, String, String)> {
    let zone = zone_of(zone)?;
    let seconds = (ms / 1000.0).floor();
    let moment = jiff::Timestamp::from_second(seconds as i64).ok()?;
    let wall = zone.to_datetime(moment);
    let offset = zone.to_offset(moment).seconds();
    // The offset in whole minutes, as the wall time itself gives it (rounded as `Math.round` does).
    let minutes = ((f64::from(offset) / 60.0) + 0.5).floor() as i64;
    let sign = if minutes < 0 { '-' } else { '+' };
    let offset = format!("{sign}{:02}:{:02}", minutes.abs() / 60, minutes.abs() % 60);
    let date = format!("{}-{:02}-{:02}", wall.year(), wall.month(), wall.day());
    let hour = i64::from(wall.hour());
    let clock = format!("{}:{:02} {}", if hour % 12 == 0 { 12 } else { hour % 12 }, wall.minute(), if hour < 12 { "AM" } else { "PM" });
    let iso = format!("{date}T{:02}:{:02}:{:02}{offset}", wall.hour(), wall.minute(), wall.second());
    Some((date.clone(), format!("{date} {clock} {offset}"), iso))
}

// ----- cards and message text -----

/// A card's title: its first heading, else its first line of text, else "Card".
pub fn card_title(surface: &Value) -> String {
    let components: Vec<&Value> = surface.list("components").iter().collect();
    let data = surface.at("dataModel").as_object().map_or(&Value::Null, |_| surface.at("dataModel"));
    let read = |value: &Value| -> String {
        if let Some(own) = value.as_str() {
            return own.to_owned();
        }
        let path = if value.is_object() {
            if value.has("@path") && !value.at("@path").is_null() { value.at("@path") } else { value.at("path") }
        } else {
            &Value::Null
        };
        let Some(path) = path.as_str() else { return String::new() };
        let mut at = data;
        let mut length;
        for key in path.split('/').filter(|key| !key.is_empty()) {
            let key = key.replace("~1", "/").replace("~0", "~");
            at = match at {
                Value::Object(map) => map.get(&key).unwrap_or(&Value::Null),
                // `array["1"]` is an item, and `array["length"]` is how many.
                Value::Array(items) if key == "length" => {
                    length = Value::from(items.len());
                    &length
                }
                Value::Array(items) => {
                    key.parse::<usize>().ok().filter(|index| index.to_string() == key).and_then(|index| items.get(index)).unwrap_or(&Value::Null)
                }
                _ => &Value::Null,
            };
        }
        match at {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.as_f64().map_or_else(|| number.to_string(), js::number),
            _ => String::new(),
        }
    };
    let texts: Vec<&&Value> = components.iter().filter(|component| component.at("component") == "Text").collect();
    let heading = texts.iter().find(|component| {
        let variant = component.at("variant").as_str().unwrap_or_default();
        variant.len() == 2 && variant.starts_with('h') && matches!(variant.as_bytes()[1], b'1'..=b'5') && !js::trim(&read(component.at("text"))).is_empty()
    });
    let titled = components.iter().find(|component| component.at("title").as_str().is_some_and(|title| !js::trim(title).is_empty()));
    let first = texts.iter().find(|component| !js::trim(&read(component.at("text"))).is_empty());
    let found = if let Some(heading) = heading {
        read(heading.at("text"))
    } else if let Some(titled) = titled {
        text(titled.at("title")).to_owned()
    } else if let Some(first) = first {
        read(first.at("text"))
    } else {
        String::new()
    };
    let named = one_line(&Value::String(found), 120);
    if !named.is_empty() {
        return named;
    }
    let recipe = one_line(surface.at("recipe").at("recipeId"), 60);
    if recipe.is_empty() { "Card".into() } else { recipe }
}

/// The run of one fence character at the start of a line, and the word after it.
fn fence_of(line: &str) -> Option<(char, usize, &str)> {
    let first = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let run = line.chars().take_while(|c| *c == first).count();
    if run < 3 {
        return None;
    }
    let rest = js::trim_start(&line[run..]);
    let word_end = rest.find(|c: char| js::is_space(c) || c == '`').unwrap_or(rest.len());
    Some((first, run, &rest[..word_end]))
}

struct Body {
    text: String,
    media: Vec<String>,
    cards: Vec<String>,
}

fn fence_card_title(body: &str) -> String {
    let card = serde_json::from_str::<Value>(body).unwrap_or(Value::Null);
    let title = one_line(card.at("title"), 120);
    if title.is_empty() { "Card".into() } else { title }
}

/// A message's text without what the chat shows apart from it: hidden card and reference fences (a
/// card fence becomes its "[Card: …]" line) and MEDIA: lines (each becomes an attachment by name).
fn body_of(source: &str) -> Body {
    let normal = source.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<&str> = Vec::new();
    let (mut media, mut cards) = (Vec::new(), Vec::new());
    // The fence being skipped: its character, its length, whether it is a card, and its lines.
    let mut skip: Option<(char, usize, bool, Vec<&str>)> = None;
    for line in normal.split('\n') {
        let trimmed = js::trim(line);
        let fence = fence_of(trimmed);
        if let Some((char, len, card, lines)) = &mut skip {
            if let Some((fence_char, fence_len, word)) = fence
                && fence_char == *char
                && fence_len >= *len
                && word.is_empty()
            {
                if *card {
                    cards.push(fence_card_title(&lines.join("\n")));
                }
                skip = None;
            } else {
                lines.push(line);
            }
            continue;
        }
        if let Some((char, len, word)) = fence {
            let word = word.to_lowercase();
            if HIDDEN_FENCES.contains(&word.as_str()) {
                skip = Some((char, len, CARD_FENCES.contains(&word.as_str()), Vec::new()));
                continue;
            }
        }
        if let Some(rest) = trimmed.strip_prefix("MEDIA:") {
            let shown = js::trim_start(rest);
            if !shown.is_empty() && !shown.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                media.push(base_name(&Value::String(js::trim(shown).to_owned())));
                continue;
            }
        }
        out.push(line);
    }
    if let Some((_, _, true, lines)) = &skip {
        cards.push(fence_card_title(&lines.join("\n")));
    }
    Body { text: close_fences(js::trim(&collapse_blank(&out.join("\n")))), media, cards }
}

/// `text.replace(/\n{3,}/g, "\n\n")`.
fn collapse_blank(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut run = 0;
    for c in text.chars() {
        if c == '\n' {
            run += 1;
            if run <= 2 {
                out.push(c);
            }
        } else {
            run = 0;
            out.push(c);
        }
    }
    out
}

/// Closes a code fence a message left open, so it does not swallow the turns after it.
fn close_fences(markdown: &str) -> String {
    let mut open: Option<(char, usize)> = None;
    for line in markdown.split('\n') {
        let Some((char, len, _)) = fence_of(js::trim_start(line)) else { continue };
        let rest = &js::trim_start(line)[len..];
        // `.*$` stops at a line terminator, so a line that holds one is no fence line.
        if rest.contains(['\u{2028}', '\u{2029}', '\r']) {
            continue;
        }
        if let Some((open_char, open_len)) = open {
            if char == open_char && len >= open_len && js::trim(rest).is_empty() {
                open = None;
            }
        } else if char != '`' || !rest.contains('`') {
            open = Some((char, len));
        }
    }
    match open {
        Some((char, len)) => format!("{markdown}\n{}", char.to_string().repeat(len)),
        None => markdown.to_owned(),
    }
}

// ----- the conversation -----

/// The messages of a conversation.
#[derive(Clone)]
pub enum Messages {
    /// A chat the workspace keeps; its rows are shared, so reading them holds nothing.
    Rows(Rows<Message>),
    /// Messages held as JSON (a saved fork, a test).
    Values(Vec<Value>),
}

impl Messages {
    fn each(&self, mut visit: impl FnMut(Value) -> Result<ControlFlow<()>>) -> Result<()> {
        match self {
            Self::Rows(rows) => {
                for message in rows.iter() {
                    if visit(Value::Object(message.to_map()))?.is_break() {
                        break;
                    }
                }
            }
            Self::Values(values) => {
                for message in values {
                    if visit(message.clone())?.is_break() {
                        break;
                    }
                }
            }
        }
        Ok(())
    }
}

/// A chat to export: its fields as JSON (without messages) and its messages.
#[derive(Clone)]
pub struct ChatInput {
    /// The chat's own fields: `id`, `title`, `botId`, `botIds`, `main`, `forks`, `activeFork`, `savedForks`.
    pub fields: Value,
    pub messages: Messages,
}

impl ChatInput {
    /// A chat as the workspace keeps it; its messages are not copied.
    pub fn of(chat: &Chat) -> Self {
        Self { fields: Value::Object(chat.to_map()), messages: Messages::Rows(chat.messages.clone()) }
    }

    /// A chat as JSON, with its `messages` list.
    pub fn from_value(chat: &Value) -> Result<Self> {
        let (Some(messages), Some(fields)) = (chat.get("messages").and_then(Value::as_array), chat.as_object()) else {
            return Err(Error::new("This chat no longer exists."));
        };
        let mut fields = fields.clone();
        fields.shift_remove("messages");
        Ok(Self { fields: Value::Object(fields), messages: Messages::Values(messages.clone()) })
    }
}

/// What the run of a turn tells: what started it, its cards and its steps.
#[derive(Clone, Debug, Default)]
pub struct RunInfo {
    pub id: String,
    /// `scheduleId != null`
    pub scheduled: bool,
    pub panel: bool,
    pub task: bool,
    pub cards: Vec<Value>,
    pub steps: Vec<Value>,
}

impl RunInfo {
    /// From a run as JSON, with its `steps`.
    pub fn from_value(run: &Value) -> Option<Self> {
        let id = run.at("id").as_str().filter(|id| !id.is_empty())?.to_owned();
        Some(Self {
            id,
            scheduled: !run.at("scheduleId").is_null(),
            panel: run.truthy("panelId"),
            task: run.truthy("taskId"),
            cards: run.list("cards").to_vec(),
            steps: run.list("steps").to_vec(),
        })
    }
}

type Names<'a> = &'a dyn Fn(&str) -> String;

/// What `transcriptOf` is given besides the chat.
pub struct Context<'a> {
    pub bot_name: Names<'a>,
    pub person_name: Names<'a>,
    pub runs: Vec<RunInfo>,
    pub time_zone: Option<&'a str>,
    pub include_tools: bool,
    pub fork: Option<&'a str>,
    pub now: f64,
    /// Whether the person may not read a bot's alerts (a proactive chat's replies, when `routine`).
    pub hide_alerts: Option<Alerts>,
}

/// What `withoutProactiveAlerts` takes out of a conversation.
#[derive(Clone, Copy, Debug)]
pub struct Alerts {
    /// The chat is a Proactive routine, so each assistant reply goes too.
    pub routine: bool,
}

impl Default for Context<'_> {
    fn default() -> Self {
        Self {
            bot_name: &|_| String::new(),
            person_name: &|_| String::new(),
            runs: Vec::new(),
            time_zone: None,
            include_tools: false,
            fork: None,
            now: bk_base::now_ms() as f64,
            hide_alerts: None,
        }
    }
}

struct Chosen {
    messages: Messages,
    bot_id: Value,
    fork: Value,
}

fn fork_info(chat: &Value, id: &Value) -> Value {
    let found = chat.list("forks").iter().find(|item| item.at("id") == id && !id.is_null());
    match found {
        Some(entry) => {
            let name = if entry.at("name").is_null() { entry.at("id").clone() } else { entry.at("name").clone() };
            object([("id", entry.at("id").clone()), ("name", name), ("active", Value::Bool(entry.at("id") == chat.at("activeFork")))])
        }
        None => Value::Null,
    }
}

/// The conversation of a chat to export. A Main chat holds several forks: the active one, unless
/// `fork` names another by its id or its name ("Fork 2").
fn conversation_of(chat: &ChatInput, fork: Option<&str>) -> Result<Chosen> {
    let fields = &chat.fields;
    let own = || Chosen { messages: chat.messages.clone(), bot_id: fields.at("botId").clone(), fork: Value::Null };
    let main = fields.truthy("main");
    let Some(wanted) = fork.filter(|fork| main && !fork.is_empty()) else {
        let mut chosen = own();
        if main {
            chosen.fork = fork_info(fields, fields.at("activeFork"));
        }
        return Ok(chosen);
    };
    let wanted_lower = js::trim(wanted).to_lowercase();
    let found = fields.list("forks").iter().find(|entry| {
        show(entry.get("id")).to_lowercase() == wanted_lower
            || (if entry.at("name").is_null() { String::new() } else { js::string(entry.at("name")) }).to_lowercase() == wanted_lower
    });
    let Some(found) = found else {
        let forks: Vec<String> = fields.list("forks").iter().map(|entry| format!("{} ({})", show(entry.get("name")), show(entry.get("id")))).collect();
        return Err(Error::new(format!("This Main chat has no fork {}. Its forks: {}.", js::quoted(js::head(wanted, 60)), forks.join(", "))));
    };
    if found.at("id") == fields.at("activeFork") {
        return Ok(Chosen { fork: fork_info(fields, found.at("id")), ..own() });
    }
    let saved = fields.at("savedForks").at(&js::string(found.at("id")));
    // A list is an object to JavaScript: `{ ...chat, ...[] }` is the chat itself.
    if !saved.is_object() && !saved.is_array() {
        return Err(Error::new("This fork is no longer available."));
    }
    let messages = match saved.get("messages") {
        Some(Value::Array(list)) => Messages::Values(list.clone()),
        _ => chat.messages.clone(),
    };
    let bot_id = if saved.has("botId") { saved.at("botId").clone() } else { fields.at("botId").clone() };
    Ok(Chosen { messages, bot_id, fork: fork_info(fields, found.at("id")) })
}

/// A tool call, as a short line.
fn tool_lines(run: Option<&RunInfo>, bot_id: &Value) -> Vec<Value> {
    static QUIET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i-u)^(report_intent|think|thinking|task_complete|tool_search|tool_get|toolsearch)$").expect("a fixed pattern"));
    let Some(run) = run else { return Vec::new() };
    run.steps
        .iter()
        .filter(|step| {
            step.is_object()
                && !js::trim(text(step.at("name"))).is_empty()
                && !QUIET.is_match(js::trim(text(step.at("name"))))
                && (!bk_base::json::truthy(bot_id) || !step.truthy("botId") || step.at("botId") == bot_id)
        })
        .map(|step| {
            let name = one_line(step.at("name"), 60);
            let label = one_line(step.at("label"), TOOL_LINE);
            let mut tool = Map::new();
            tool.insert("name".into(), name.clone().into());
            tool.insert("label".into(), if !label.is_empty() && label != name { label } else { String::new() }.into());
            let status = step.at("status");
            if bk_base::json::truthy(status) && status != "done" && status != "Done" {
                tool.insert("status".into(), one_line(status, 30).into());
            }
            Value::Object(tool)
        })
        .collect()
}

/// What the turns tell about who spoke.
#[derive(Default)]
pub struct Summary {
    pub bots: IndexSet<String>,
    pub people: IndexSet<String>,
    pub count: usize,
}

struct Header {
    chat_id: Value,
    title: String,
    bots: Vec<String>,
    people: Vec<String>,
    group: bool,
    fork: Value,
    zone: String,
    exported_at: String,
    exported_iso: String,
    date: String,
    count: usize,
    include_tools: bool,
}

fn hidden(alerts: Option<Alerts>, message: &Value) -> bool {
    alerts.is_some_and(|alerts| message.truthy("alert") || message.truthy("proactiveRunId") || (alerts.routine && message.at("role") == "assistant"))
}

/// Reads the turns of a chat in order, once, and hands each to `each` as it is made.
fn walk(cx: &Context, chosen: &Chosen, zone: &str, mut each: impl FnMut(Value) -> Result<()>) -> Result<Summary> {
    let runs: std::collections::HashMap<&str, &RunInfo> = cx.runs.iter().map(|run| (run.id.as_str(), run)).collect();
    let automatic = |message: &Value| {
        if message.yes("automatic") {
            return true;
        }
        let run = message.at("runId").as_str().filter(|id| !id.is_empty()).and_then(|id| runs.get(id));
        run.is_some_and(|run| run.scheduled || run.panel || run.task)
    };
    let owner = Some((cx.person_name)("owner")).filter(|name| !name.is_empty()).unwrap_or_else(|| "Owner".into());
    let mut summary = Summary::default();
    let (mut tools_taken, mut cards_taken): (IndexSet<String>, IndexSet<String>) = Default::default();
    let mut index = 0usize;
    chosen.messages.each(|message| {
        if !message.is_object() {
            return Ok(ControlFlow::Continue(()));
        }
        let role = message.at("role").as_str().unwrap_or_default();
        if hidden(cx.hide_alerts, &message) || (role != "user" && role != "assistant") || message.truthy("interim") {
            return Ok(ControlFlow::Continue(()));
        }
        if role == "assistant" && js::trim(text(message.at("text"))) == SILENT {
            return Ok(ControlFlow::Continue(()));
        }
        // An approval's answer is part of the tool call it answered.
        let answer = message.at("answer");
        if message.truthy("receipt") && (answer.at("kind") == "permission" || answer.at("kind") == "secure" || !bk_base::json::truthy(answer)) {
            return Ok(ControlFlow::Continue(()));
        }
        if role == "user" && !message.truthy("from") && automatic(&message) {
            return Ok(ControlFlow::Continue(()));
        }
        let agent = role == "assistant" || message.truthy("from");
        let speaker = if agent {
            let named = one_line(message.at("from").at("name"), 80);
            if !named.is_empty() {
                named
            } else {
                let bot = if message.truthy("botId") { message.at("botId") } else { &chosen.bot_id };
                Some((cx.bot_name)(&js::string(bot)).clone()).filter(|name| !name.is_empty() && !bot.is_null()).unwrap_or_else(|| "Bot".into())
            }
        } else if message.at("author").truthy("memberId") {
            let member = js::string(message.at("author").at("memberId"));
            Some((cx.person_name)(&member))
                .filter(|name| !name.is_empty())
                .or_else(|| Some(one_line(message.at("author").at("name"), 80)).filter(|name| !name.is_empty()))
                .unwrap_or_else(|| "A member".into())
        } else {
            owner.clone()
        };
        let body = if message.truthy("textFromCards") { Body { text: String::new(), media: vec![], cards: vec![] } } else { body_of(text(message.at("text"))) };
        let mut attachments: Vec<String> = message
            .at("attachments")
            .as_array()
            .map(|files| {
                files
                    .iter()
                    .map(|file| {
                        let named = one_line(file.at("name"), 200);
                        if named.is_empty() { base_name(file.at("path")) } else { named }
                    })
                    .collect()
            })
            .unwrap_or_default();
        attachments.extend(body.media);
        attachments.retain(|name| !name.is_empty());
        let run_id = message.at("runId").as_str().filter(|id| !id.is_empty());
        let mut run_cards = Vec::new();
        if role == "assistant"
            && let Some(id) = run_id
            && cards_taken.insert(id.to_owned())
        {
            run_cards = runs
                .get(id)
                .map(|run| {
                    run.cards
                        .iter()
                        .map(|card| Some(one_line(card.at("title"), 120)).filter(|title| !title.is_empty()).unwrap_or_else(|| "Card".into()))
                        .collect()
                })
                .unwrap_or_default();
        }
        let mut cards = body.cards;
        cards.extend(message.list("a2uiSurfaces").iter().filter(|surface| bk_base::json::truthy(surface) && !surface.truthy("deleted")).map(card_title));
        if message.truthy("actionCard") {
            cards.push(Some(one_line(message.at("actionCard").at("title"), 120)).filter(|title| !title.is_empty()).unwrap_or_else(|| "Card".into()));
        }
        cards.extend(run_cards);
        let mut tools = None;
        // In a group chat the bots share a turn's run: each bot's reply gets its own steps, once.
        if cx.include_tools
            && role == "assistant"
            && let Some(id) = run_id
            && tools_taken.insert(format!("{id}\u{0}{}", if message.at("botId").is_null() { String::new() } else { js::string(message.at("botId")) }))
        {
            tools = Some(tool_lines(runs.get(id).copied(), message.at("botId")));
        }
        if body.text.is_empty() && attachments.is_empty() && cards.is_empty() && tools.as_ref().is_none_or(Vec::is_empty) {
            return Ok(ControlFlow::Continue(()));
        }
        if agent { &mut summary.bots } else { &mut summary.people }.insert(speaker.clone());
        let time = message.at("time");
        let finite = time.as_f64().filter(|time| time.is_finite());
        let at = finite.filter(|time| *time > 0.0).and_then(|time| time_in(time, zone));
        index += 1;
        let mut turn = Map::new();
        turn.insert("index".into(), index.into());
        turn.insert("role".into(), (if agent { "Agent" } else { "Human" }).into());
        turn.insert("speaker".into(), speaker.into());
        turn.insert("time".into(), if finite.is_some() { time.clone() } else { Value::Null });
        turn.insert("timestamp".into(), at.as_ref().map_or_else(String::new, |at| at.1.clone()).into());
        turn.insert("iso".into(), at.as_ref().map_or_else(String::new, |at| at.2.clone()).into());
        turn.insert("text".into(), body.text.into());
        turn.insert("attachments".into(), attachments.into_iter().map(Value::from).collect::<Vec<_>>().into());
        turn.insert("cards".into(), cards.into_iter().map(Value::from).collect::<Vec<_>>().into());
        if let Some(tools) = tools {
            turn.insert("tools".into(), tools.into());
        }
        each(Value::Object(turn))?;
        Ok(ControlFlow::Continue(()))
    })?;
    summary.count = index;
    Ok(summary)
}

fn header_of(chat: &ChatInput, cx: &Context, chosen: &Chosen, zone: &str, mut summary: Summary) -> Header {
    // A chat whose bots never spoke is still named by its bot(s).
    if summary.bots.is_empty() {
        let ids = chat.fields.list("botIds");
        let named: Vec<Value> = if ids.is_empty() { vec![chat.fields.at("botId").clone()] } else { ids.to_vec() };
        for id in named {
            let name = (cx.bot_name)(&js::string(&id));
            if !name.is_empty() && !id.is_null() {
                summary.bots.insert(name);
            }
        }
    }
    let exported = time_in(cx.now, zone).unwrap_or_default();
    Header {
        chat_id: chat.fields.at("id").clone(),
        title: Some(one_line(chat.fields.at("title"), 200)).filter(|title| !title.is_empty()).unwrap_or_else(|| "Chat".into()),
        bots: summary.bots.into_iter().collect(),
        people: summary.people.into_iter().collect(),
        group: chat.fields.list("botIds").len() > 1,
        fork: chosen.fork.clone(),
        zone: zone.to_owned(),
        exported_at: exported.1,
        exported_iso: exported.2,
        date: exported.0,
        count: summary.count,
        include_tools: cx.include_tools,
    }
}

struct Plan {
    chosen: Chosen,
    zone: String,
}

fn plan(chat: &ChatInput, cx: &Context) -> Result<Plan> {
    let zone = match cx.time_zone {
        Some(zone) if valid_time_zone(&Value::String(zone.to_owned())) => zone.to_owned(),
        _ => local_zone(),
    };
    Ok(Plan { chosen: conversation_of(chat, cx.fork)?, zone })
}

/// The chat as data (what `--json` prints): `{ chatId, title, bots, people, group, fork, timeZone,
/// exportedAt, exportedIso, date, count, includeTools, turns }`, every turn held in memory.
pub fn transcript_of(chat: &ChatInput, cx: &Context) -> Result<Value> {
    let plan = plan(chat, cx)?;
    let mut turns = Vec::new();
    let summary = walk(cx, &plan.chosen, &plan.zone, |turn| {
        turns.push(turn);
        Ok(())
    })?;
    let header = header_of(chat, cx, &plan.chosen, &plan.zone, summary);
    let mut out = header_value(&header);
    out.insert("turns".into(), turns.into());
    Ok(Value::Object(out))
}

fn header_value(header: &Header) -> Map {
    let mut out = Map::new();
    if !header.chat_id.is_null() {
        out.insert("chatId".into(), header.chat_id.clone());
    }
    out.insert("title".into(), header.title.clone().into());
    out.insert("bots".into(), header.bots.iter().cloned().map(Value::from).collect::<Vec<_>>().into());
    out.insert("people".into(), header.people.iter().cloned().map(Value::from).collect::<Vec<_>>().into());
    out.insert("group".into(), header.group.into());
    out.insert("fork".into(), header.fork.clone());
    out.insert("timeZone".into(), header.zone.clone().into());
    out.insert("exportedAt".into(), header.exported_at.clone().into());
    out.insert("exportedIso".into(), header.exported_iso.clone().into());
    out.insert("date".into(), header.date.clone().into());
    out.insert("count".into(), header.count.into());
    out.insert("includeTools".into(), header.include_tools.into());
    out
}

// ----- layout -----

fn header_lines(header: &Header) -> Vec<(&'static str, String)> {
    let mut lines = vec![("Bots", if header.bots.is_empty() { "None".to_owned() } else { header.bots.join(", ") })];
    if !header.people.is_empty() {
        lines.push(("People", header.people.join(", ")));
    }
    if !header.fork.is_null() {
        let name = js::string(header.fork.at("name"));
        lines.push(("Fork", if header.fork.yes("active") { format!("{name} (active)") } else { name }));
    }
    lines.push(("Exported", header.exported_at.clone()));
    lines.push(("Messages", header.count.to_string()));
    lines
}

fn tool_text(tool: &Value) -> String {
    let label = text(tool.at("label"));
    let status = text(tool.at("status"));
    format!(
        "{}{}{}",
        text(tool.at("name")),
        if label.is_empty() { String::new() } else { format!(": {label}") },
        if status.is_empty() { String::new() } else { format!(" ({status})") }
    )
}

fn markdown_turn(turn: &Value) -> String {
    let timestamp = text(turn.at("timestamp"));
    let parts: Vec<&str> = [text(turn.at("speaker")), text(turn.at("role")), timestamp].into_iter().filter(|part| !part.is_empty()).collect();
    let mut lines = vec![format!("### {}", parts.join(" · "))];
    if !text(turn.at("text")).is_empty() {
        lines.push(text(turn.at("text")).to_owned());
    }
    for card in turn.list("cards") {
        lines.push(format!("[Card: {}]", text(card)));
    }
    if !turn.list("attachments").is_empty() {
        lines.push(format!(
            "Attachments: {}",
            turn.list("attachments").iter().map(|name| format!("`{}`", text(name).replace('`', "'"))).collect::<Vec<_>>().join(", ")
        ));
    }
    if !turn.list("tools").is_empty() {
        let tools: Vec<String> = turn
            .list("tools")
            .iter()
            .map(|tool| {
                let label = text(tool.at("label"));
                let status = text(tool.at("status"));
                format!(
                    "- `{}`{}{}",
                    text(tool.at("name")).replace('`', "'"),
                    if label.is_empty() { String::new() } else { format!(" {label}") },
                    if status.is_empty() { String::new() } else { format!(" ({status})") }
                )
            })
            .collect();
        lines.push(format!("Tools:\n{}", tools.join("\n")));
    }
    lines.join("\n\n")
}

/// The words and links of some Markdown, without its marks, outside its code.
pub fn plain_text(markdown: &str) -> String {
    struct Marks {
        heading: Fancy,
        quote: Fancy,
        image: Fancy,
        link: Fancy,
        strong: Fancy,
        star: Fancy,
        under: Fancy,
        strike: Fancy,
        code: Fancy,
        task: Fancy,
        bullet: Fancy,
        rule: Fancy,
        fence: Fancy,
    }
    static MARKS: LazyLock<Marks> = LazyLock::new(|| {
        // JavaScript's engine has no limit on its steps: a line of a million letters is searched, not refused.
        let make = |pattern: String| fancy_regex::RegexBuilder::new(&pattern).backtrack_limit(usize::MAX).build().expect("a fixed pattern");
        let (s, n) = (format!("[{WS}]"), format!("[^{WS}]"));
        Marks {
            heading: make(format!(r"^({s}*)#{{1,6}}{s}+")),
            quote: make(format!(r"^({s}*)>{s}?")),
            image: make(r"!\[([^\]]*)\]\(([^)\s]+)[^)]*\)".replace(r"\s", WS)),
            link: make(r"\[([^\]]+)\]\(([^)\s]+)[^)]*\)".replace(r"\s", WS)),
            strong: make(format!(r"(\*\*|__)(?={n})((?s:.)*?{n})\1")),
            star: make(format!(r"(^|[^0-9A-Za-z_*])\*(?={n})([^*\n]*?{n})\*(?![0-9A-Za-z_])")),
            under: make(format!(r"(^|[^0-9A-Za-z_])_(?={n})([^_\n]*?{n})_(?![0-9A-Za-z_])")),
            strike: make(format!(r"~~(?={n})((?s:.)*?{n})~~")),
            code: make(r"`([^`\n]+)`".to_owned()),
            task: make(format!(r"^({s}*)[-*+]{s}+\[([ xX])\]{s}+")),
            bullet: make(format!(r"^({s}*)[*+]{s}+")),
            rule: make(format!(r"^{s}*([-*_])({s}*\1){{2,}}{s}*$")),
            fence: make(format!(r"^{s}*(`{{3,}}|~{{3,}})")),
        }
    });
    let marks = &*MARKS;
    let replace = |re: &Fancy, line: &str, with: &dyn Fn(&fancy_regex::Captures) -> String| -> String {
        re.replace_all(line, |caps: &fancy_regex::Captures| with(caps)).into_owned()
    };
    let group = |caps: &fancy_regex::Captures, at: usize| caps.get(at).map_or_else(String::new, |found| found.as_str().to_owned());
    let mut out: Vec<String> = Vec::new();
    let mut code = false;
    for line in markdown.split('\n') {
        if marks.fence.is_match(line).unwrap_or(false) {
            code = !code;
            continue;
        }
        if code {
            out.push(line.to_owned());
            continue;
        }
        let mut line = replace(&marks.heading, line, &|caps| group(caps, 1));
        line = replace(&marks.quote, &line, &|caps| group(caps, 1));
        line =
            replace(&marks.image, &line, &|caps| if group(caps, 1).is_empty() { group(caps, 2) } else { format!("{} ({})", group(caps, 1), group(caps, 2)) });
        line = replace(&marks.link, &line, &|caps| {
            if group(caps, 1) == group(caps, 2) { group(caps, 2) } else { format!("{} ({})", group(caps, 1), group(caps, 2)) }
        });
        line = replace(&marks.strong, &line, &|caps| group(caps, 2));
        line = replace(&marks.star, &line, &|caps| format!("{}{}", group(caps, 1), group(caps, 2)));
        line = replace(&marks.under, &line, &|caps| format!("{}{}", group(caps, 1), group(caps, 2)));
        line = replace(&marks.strike, &line, &|caps| group(caps, 1));
        line = replace(&marks.code, &line, &|caps| group(caps, 1));
        line = replace(&marks.task, &line, &|caps| format!("{}{}", group(caps, 1), if group(caps, 2) == " " { "[ ] " } else { "[x] " }));
        line = replace(&marks.bullet, &line, &|caps| format!("{}- ", group(caps, 1)));
        line = marks.rule.replace(&line, "").into_owned();
        out.push(line);
    }
    js::trim(&collapse_blank(&out.join("\n"))).to_owned()
}

fn plain_turn(turn: &Value) -> String {
    let timestamp = text(turn.at("timestamp"));
    let mut lines = vec![format!(
        "{}{} ({}):",
        if timestamp.is_empty() { String::new() } else { format!("[{timestamp}] ") },
        text(turn.at("speaker")),
        text(turn.at("role"))
    )];
    if !text(turn.at("text")).is_empty() {
        lines.push(plain_text(text(turn.at("text"))));
    }
    for card in turn.list("cards") {
        lines.push(format!("[Card: {}]", text(card)));
    }
    if !turn.list("attachments").is_empty() {
        lines.push(format!("Attachments: {}", turn.list("attachments").iter().map(text).collect::<Vec<_>>().join(", ")));
    }
    for tool in turn.list("tools") {
        lines.push(format!("  [tool] {}", tool_text(tool)));
    }
    lines.join("\n")
}

/// One CSV cell (RFC 4180): in quotes when it holds a comma, a quote, a line break or edge spaces,
/// with each quote doubled. A cell that a spreadsheet could run as a formula (it starts, after any
/// spaces, with = + - @ or a tab or return) starts with ' instead, unless it is a plain number.
pub fn csv_cell(value: &str) -> String {
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[+-]?[0-9]+(\.[0-9]+)?$").expect("a fixed pattern"));
    let mut cell = value.to_owned();
    // `^\s*[=+\-@\t\r…]`: a tab or return counts wherever it is in the white space at the start.
    let lead: String = cell.chars().take_while(|c| js::is_space(*c)).collect();
    let starts = lead.contains(['\t', '\r'])
        || cell[lead.len()..].chars().next().is_some_and(|c| matches!(c, '=' | '+' | '-' | '@' | '\u{ff1d}' | '\u{ff0b}' | '\u{ff0d}' | '\u{ff20}'));
    if starts && !NUMBER.is_match(&cell) {
        cell.insert(0, '\'');
    }
    let quoted = cell.contains(['"', ',', '\r', '\n']) || cell.chars().next().is_some_and(js::is_space) || cell.chars().next_back().is_some_and(js::is_space);
    if quoted { format!("\"{}\"", cell.replace('"', "\"\"")) } else { cell }
}

fn csv_row(cells: &[String]) -> String {
    cells.iter().map(|cell| csv_cell(cell)).collect::<Vec<_>>().join(",")
}

fn csv_turn(turn: &Value, include_tools: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !text(turn.at("text")).is_empty() {
        parts.push(text(turn.at("text")).to_owned());
    }
    parts.extend(turn.list("cards").iter().map(|card| format!("[Card: {}]", text(card))));
    let body = parts.join("\n\n").replace("\r\n", "\n").replace('\r', "\n").replace('\n', "\r\n");
    let mut row = vec![
        js::string(turn.at("index")),
        text(turn.at("iso")).to_owned(),
        text(turn.at("role")).to_owned(),
        text(turn.at("speaker")).to_owned(),
        body,
        turn.list("attachments").iter().map(text).collect::<Vec<_>>().join("; "),
    ];
    if include_tools {
        row.push(turn.list("tools").iter().map(tool_text).collect::<Vec<_>>().join("\r\n"));
    }
    csv_row(&row)
}

/// A title as a file name's start: lower case, words joined by dashes, at most 60 characters.
pub fn slug_of(title: &str) -> String {
    let stripped: String = title.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    let mut slug = String::new();
    for c in stripped.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    let slug = js::head(slug, 60).trim_end_matches('-');
    if slug.is_empty() { "chat".into() } else { slug.to_owned() }
}

/// What a caller may ask for, checked: `{ format, fork?, includeTools?, timeZone? }`.
pub fn export_options(options: &Value) -> Result<Options> {
    let given = if options.is_object() { options } else { &Value::Null };
    let format = if given.at("format").is_null() { Value::from("md") } else { given.at("format").clone() };
    let Some(format) = format.as_str().filter(|format| FORMATS.contains(format)) else { return Err(Error::new(WRONG_FORMAT)) };
    let fork = given.at("fork");
    if !fork.is_null() && !fork.as_str().is_some_and(|fork| !js::trim(fork).is_empty() && js::len(fork) <= 256) {
        return Err(Error::new("Choose a fork by its id or its name."));
    }
    if given.has("includeTools") && !given.at("includeTools").is_boolean() {
        return Err(Error::new("includeTools is true or false."));
    }
    let zone = given.at("timeZone");
    if !zone.is_null() && !valid_time_zone(zone) {
        return Err(Error::new("That time zone is unknown."));
    }
    Ok(Options {
        format: format.to_owned(),
        fork: fork.as_str().map(|fork| js::trim(fork).to_owned()),
        include_tools: given.yes("includeTools"),
        time_zone: zone.as_str().map(str::to_owned),
    })
}

/// What `exportOptions` answers.
#[derive(Clone, Debug, PartialEq)]
pub struct Options {
    pub format: String,
    pub fork: Option<String>,
    pub include_tools: bool,
    pub time_zone: Option<String>,
}

/// What an export is called and is: the part of a file known before its text.
#[derive(Clone, Debug)]
pub struct Head {
    pub name: String,
    pub mime: &'static str,
}

/// Writes a chat as a file, piece by piece, to `out`. The chat's messages are read twice, in pages;
/// nothing of them is kept. Answers the file's name and type.
pub fn export_to(chat: &ChatInput, cx: &Context, format: &str, out: &mut dyn FnMut(&str) -> Result<()>) -> Result<Head> {
    let Some((_, extension, mime)) = type_of(format) else { return Err(Error::new(WRONG_FORMAT)) };
    let plan = plan(chat, cx)?;
    let summary = walk(cx, &plan.chosen, &plan.zone, |_| Ok(()))?;
    let header = header_of(chat, cx, &plan.chosen, &plan.zone, summary);
    let name = format!("{}-{}.{extension}", slug_of(&header.title), header.date);
    let title = header.title.replace('\n', " ");
    match format {
        "md" => {
            let lines: Vec<String> = header_lines(&header).iter().map(|(name, value)| format!("- **{name}:** {value}")).collect();
            out(&format!("# {title}\n\n{}", lines.join("\n")))?;
        }
        "txt" => {
            let lines: Vec<String> = header_lines(&header).iter().map(|(name, value)| format!("{name}: {value}")).collect();
            out(&format!("{title}\n\n{}", lines.join("\n")))?;
        }
        _ => {
            let mut columns: Vec<String> = ["index", "timestamp", "role", "speaker", "text", "attachments"].map(str::to_owned).to_vec();
            if header.include_tools {
                columns.push("tools".into());
            }
            out(&format!("{CSV_BOM}{}", csv_row(&columns)))?;
        }
    }
    walk(cx, &plan.chosen, &plan.zone, |turn| {
        let piece = match format {
            "md" => format!("\n\n---\n\n{}", markdown_turn(&turn)),
            "txt" => format!("\n\n{}", plain_turn(&turn)),
            _ => format!("\r\n{}", csv_turn(&turn, header.include_tools)),
        };
        out(&piece)
    })?;
    out(if format == "csv" { "\r\n" } else { "\n" })?;
    Ok(Head { name, mime })
}

/// A chat as one string: the whole export in memory. For a short chat and for tests.
pub fn render(chat: &ChatInput, cx: &Context, format: &str) -> Result<(Head, String)> {
    let mut text = String::new();
    let head = export_to(chat, cx, format, &mut |piece| {
        text.push_str(piece);
        Ok(())
    })?;
    Ok((head, text))
}
