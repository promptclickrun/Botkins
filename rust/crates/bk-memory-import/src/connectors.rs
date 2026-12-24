//! The 30-day pass over mail and calendar, which is off unless the person turns it on. Follows the
//! connector part of `memory-import.mjs`.
//!
//! Only read tools are used, only those whose parameters can limit the days, only as many as the
//! caps say. What a connector answers is trusted for nothing: an item without a time that can be
//! checked is left out, and from each item that stays only a few named fields are kept, cleaned like
//! any other imported text.

use std::sync::{Arc, LazyLock};

use bk_base::{Json, Map, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_memory::guard::sanitize_outbound_import_text;
use regex::Regex;

use crate::limits::{CONNECTORS_MAX_DAYS, CONNECTORS_MAX_ITEMS};

fn rx(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static MUTATING: LazyLock<Regex> = LazyLock::new(|| {
    rx(
        r"(?i-u)(?:^|[_-])(send|create|insert|delete|remove|trash|update|patch|mark|reply|forward|draft|move|archive|label|modify|set|write|rsvp|respond|invite|compose|post|put)(?:[_-]|$)",
    )
});
static READ: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i-u)(?:^|[_-])(list|search|get|find|fetch|query|read|recent|events|messages|threads)(?:[_-]|$)"));
static MAIL_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i-u)(?:^|[_-])(mail|gmail|outlook|email|inbox|fastmail|protonmail|imap)(?:[_-]|$)"));
static CALENDAR_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i-u)(?:^|[_-])(calendar|gcal|ical|caldav)(?:[_-]|$)"));
static CHAT_TOOL: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i-u)(?:^|[_-])(imessage|sms|slack|discord|telegram|whatsapp|teams|chat)(?:[_-]|$)"));
static EPOCH: LazyLock<Regex> = LazyLock::new(|| rx(r"^[0-9]{10,13}$"));
static WORDS: LazyLock<Regex> = LazyLock::new(|| rx(r"[\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+"));

const MAIL_DATE_PARAMS: [&str; 6] = ["since", "after", "startDate", "start_date", "q", "query"];
const CALENDAR_DATE_PARAMS: [&str; 6] = ["timeMin", "time_min", "start", "startDate", "start_date", "since"];

/// A tool that can read a connector, as the host that owns the tools gives it.
#[derive(Clone)]
pub struct ConnectorTool {
    pub name: String,
    pub server_name: String,
    pub family: Option<String>,
    /// The tool's JSON Schema.
    pub parameters: Value,
    /// Calls the tool with these arguments. The answer is what the tool answered: text, or JSON.
    pub call: Arc<dyn Fn(Value) -> BoxFuture<Result<Value>> + Send + Sync>,
}

impl ConnectorTool {
    fn properties(&self) -> Option<&Map> {
        self.parameters.at("properties").as_object()
    }

    fn has(&self, key: &str) -> bool {
        self.properties().is_some_and(|props| props.contains_key(key))
    }
}

/// The last part of a tool's name: after a double underscore, after a slash.
fn bare_name(raw: &str) -> String {
    let lower = js::trim(raw).to_lowercase();
    let after = if lower.contains("__") { lower.rsplit("__").next().unwrap_or_default().to_owned() } else { lower };
    if after.contains('/') { after.rsplit('/').next().unwrap_or_default().to_owned() } else { after }
}

/// "mail" or "calendar" for a tool that only reads one of them, else nothing.
pub fn classify_tool(name: &str, server_name: &str) -> Option<&'static str> {
    let full = name.to_lowercase();
    let server = server_name.to_lowercase();
    let bare = bare_name(&full);
    if bare.is_empty() {
        return None;
    }
    if CHAT_TOOL.is_match(&full) || CHAT_TOOL.is_match(&bare) || CHAT_TOOL.is_match(&server) {
        return None;
    }
    if MUTATING.is_match(&bare) {
        return None;
    }
    if bare == "mail_search" {
        return Some("mail");
    }
    if bare == "mail_mailboxes" || bare == "mail_read" {
        return None;
    }
    if !READ.is_match(&bare) {
        return None;
    }
    if MAIL_NAME.is_match(&full) || MAIL_NAME.is_match(&bare) || MAIL_NAME.is_match(&server) {
        return Some("mail");
    }
    if CALENDAR_NAME.is_match(&full) || CALENDAR_NAME.is_match(&bare) || CALENDAR_NAME.is_match(&server) {
        return Some("calendar");
    }
    None
}

/// Whether the name of a server says that it is about mail or a calendar.
pub fn names_mail_or_calendar(label: &str) -> bool {
    MAIL_NAME.is_match(label) || CALENDAR_NAME.is_match(label)
}

/// Whether the tool has a parameter that limits the days.
pub fn has_date_window_param(tool: &ConnectorTool, kind: &str) -> bool {
    let keys: &[&str] = if kind == "mail" { &MAIL_DATE_PARAMS } else { &CALENDAR_DATE_PARAMS };
    keys.iter().any(|key| tool.has(key))
}

/// The days a call asks for.
#[derive(Clone, Debug)]
pub struct Window {
    pub since_iso: String,
    pub since_date: String,
    pub until_iso: String,
    pub limit: usize,
    pub days: i64,
}

/// The arguments for a tool, from the parameters it has: the days, the limit, the calendar.
pub fn build_call_args(tool: &ConnectorTool, kind: &str, window: &Window) -> Value {
    let mut args = Map::new();
    let has = |key: &str| tool.has(key);
    let until_date = js::head(&window.until_iso, 10).to_owned();
    let mut put = |key: &str, value: Value| {
        args.insert(key.to_owned(), value);
    };
    if kind == "mail" {
        for (key, value) in
            [("since", &window.since_date), ("after", &window.since_date), ("startDate", &window.since_date), ("start_date", &window.since_date)]
        {
            if has(key) {
                put(key, value.as_str().into());
            }
        }
        if has("before") {
            put("before", until_date.as_str().into());
        }
        let newer = format!("newer_than:{}d", window.days);
        for key in ["q", "query"] {
            if has(key) {
                put(key, newer.as_str().into());
            }
        }
        for key in ["limit", "maxResults", "max_results", "count"] {
            if has(key) {
                put(key, window.limit.into());
            }
        }
    } else {
        for key in ["calendarId", "calendar_id"] {
            if has(key) {
                put(key, "primary".into());
            }
        }
        for (key, value) in [
            ("timeMin", &window.since_iso),
            ("timeMax", &window.until_iso),
            ("time_min", &window.since_iso),
            ("time_max", &window.until_iso),
            ("start", &window.since_iso),
            ("end", &window.until_iso),
            ("startDate", &window.since_date),
            ("endDate", &until_date),
            ("start_date", &window.since_date),
            ("end_date", &until_date),
            ("since", &window.since_date),
            ("until", &until_date),
        ] {
            if has(key) {
                put(key, value.as_str().into());
            }
        }
        for key in ["limit", "maxResults", "max_results"] {
            if has(key) {
                put(key, window.limit.into());
            }
        }
        for key in ["singleEvents", "single_events"] {
            if has(key) {
                put(key, true.into());
            }
        }
    }
    Value::Object(args)
}

/// Whether a tool can be called without anything we can't give: single-item lookups (an event id, a message id) can't.
pub fn can_satisfy_required_args(tool: &ConnectorTool, kind: &str) -> bool {
    if !has_date_window_param(tool, kind) {
        return false;
    }
    let required = tool.parameters.list("required");
    if required.is_empty() {
        return true;
    }
    let sample = Window {
        since_iso: "2026-01-01T00:00:00.000Z".into(),
        since_date: "2026-01-01".into(),
        until_iso: "2026-01-31T00:00:00.000Z".into(),
        limit: CONNECTORS_MAX_ITEMS,
        days: CONNECTORS_MAX_DAYS,
    };
    let args = build_call_args(tool, kind, &sample);
    required.iter().all(|key| args.as_object().is_some_and(|args| args.contains_key(&js::string(key))))
}

/// Whether the policy for a tool lets a background scan use it.
pub fn is_policy_allowed(policy: &str) -> bool {
    matches!(policy, "always" | "deferred")
}

/// The time of an item in milliseconds, from the first field that has a usable one.
pub fn item_timestamp_ms(item: &Value) -> Option<f64> {
    if !item.is_object() {
        return None;
    }
    let start = item.at("start");
    let candidates = [
        item.at("date"),
        item.at("dateReceived"),
        item.at("receivedDateTime"),
        item.at("sentDateTime"),
        item.at("internalDate"),
        item.at("timestamp"),
        item.at("createdAt"),
        item.at("created_at"),
        start.at("dateTime"),
        start.at("date"),
        if start.is_string() { start } else { &Value::Null },
        item.at("startTime"),
        item.at("start_time"),
    ];
    for value in candidates {
        match value {
            Value::Null => {}
            Value::String(text) if text.is_empty() => {}
            Value::Number(number) => {
                if let Some(number) = number.as_f64().filter(|number| number.is_finite()) {
                    return Some(if number > 1e12 { number } else { number * 1000.0 });
                }
            }
            Value::String(text) => {
                if EPOCH.is_match(js::trim(text)) {
                    let number: f64 = js::trim(text).parse().unwrap_or(f64::NAN);
                    return Some(if number > 1e12 { number } else { number * 1000.0 });
                }
                if let Some(ms) = crate::date::parse(text) {
                    return Some(ms);
                }
            }
            _ => {}
        }
    }
    None
}

/// What a connector says when it failed: an error flag, an `error` text, or `ok: false` with a message. At most 160 characters.
pub fn connector_error(answer: &Value) -> Option<String> {
    if !(answer.is_object() || answer.is_array()) {
        return None;
    }
    let cut = |text: &str| js::head(text, 160).to_owned();
    if answer.at("isError") == &Value::Bool(true) {
        let text = if answer.at("content").is_array() {
            answer.list("content").iter().map(|part| part.text("text").unwrap_or_default()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ")
        } else if let Some(error) = answer.text("error") {
            error.to_owned()
        } else {
            "connector returned an error".to_owned()
        };
        let text = cut(&text);
        return Some(if text.is_empty() { "connector returned an error".to_owned() } else { text });
    }
    if let Some(error) = answer.text("error").filter(|error| !js::trim(error).is_empty()) {
        return Some(cut(js::trim(error)));
    }
    if answer.at("ok") == &Value::Bool(false)
        && let Some(message) = answer.text("message").filter(|message| !js::trim(message).is_empty())
    {
        return Some(cut(js::trim(message)));
    }
    None
}

fn safe_field(value: &Value, max: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let cleaned = sanitize_outbound_import_text(text);
    let one = WORDS.replace_all(&cleaned, " ");
    let one = js::trim(&one);
    js::head(one, max).to_owned()
}

fn iso_of(ms: f64) -> Result<String, String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err("Invalid time value".into());
    }
    Ok(bk_base::time::iso(ms.trunc() as i64))
}

/// The few fields of an item that are kept, or nothing when none of them has anything.
fn project_item(item: &Value, kind: &str, ts: f64) -> Result<Option<Value>, String> {
    let iso = iso_of(ts)?;
    if kind == "mail" {
        let from_value = item.at("from");
        let raw_from = if from_value.is_string() {
            from_value.as_str().unwrap_or_default().to_owned()
        } else if item.at("sender").is_string() {
            item.text("sender").unwrap_or_default().to_owned()
        } else if from_value.at("name").is_string() || from_value.at("email").is_string() {
            [from_value.at("name"), from_value.at("email")]
                .iter()
                .filter(|part| bk_base::json::truthy(part))
                .map(|part| js::string(part))
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            String::new()
        };
        let from = safe_field(&Value::String(raw_from), 120);
        let subject = safe_field(item.at("subject"), 200);
        let snippet = safe_field(if item.at("snippet").is_string() { item.at("snippet") } else { item.at("preview") }, 400);
        if from.is_empty() && subject.is_empty() && snippet.is_empty() {
            return Ok(None);
        }
        let mut out = Map::new();
        out.insert("date".into(), iso.into());
        for (key, value) in [("from", from), ("subject", subject), ("snippet", snippet)] {
            if !value.is_empty() {
                out.insert(key.into(), value.into());
            }
        }
        return Ok(Some(Value::Object(out)));
    }
    let end = item.at("end");
    let first =
        [end.at("dateTime"), end.at("date"), end, item.at("endTime"), item.at("end_time")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
    let end_ts = item_timestamp_ms(&json!({"start": first}));
    let summary = safe_field(if item.at("summary").is_string() { item.at("summary") } else { item.at("title") }, 200);
    let location = safe_field(item.at("location"), 120);
    let mut attendees: Vec<String> = Vec::new();
    for attendee in item.list("attendees").iter().take(10) {
        let label = if attendee.is_string() {
            attendee
        } else if attendee.at("displayName").is_string() {
            attendee.at("displayName")
        } else if attendee.at("name").is_string() {
            attendee.at("name")
        } else {
            &Value::Null
        };
        let clean = safe_field(label, 80);
        if !clean.is_empty() && !attendees.contains(&clean) {
            attendees.push(clean);
        }
    }
    if summary.is_empty() && location.is_empty() && attendees.is_empty() {
        return Ok(None);
    }
    let mut out = Map::new();
    out.insert("start".into(), iso.into());
    if let Some(end_ts) = end_ts {
        out.insert("end".into(), iso_of(end_ts)?.into());
    }
    if !summary.is_empty() {
        out.insert("summary".into(), summary.into());
    }
    if !location.is_empty() {
        out.insert("location".into(), location.into());
    }
    if !attendees.is_empty() {
        out.insert("attendees".into(), attendees.into_iter().map(Value::from).collect::<Vec<_>>().into());
    }
    Ok(Some(Value::Object(out)))
}

/// What a connector's answer came to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Filtered {
    pub text: String,
    pub item_count: usize,
    /// Why the answer can't be trusted: no times to check, or not a list of items.
    pub unverifiable: Option<&'static str>,
    /// What the connector said when it failed.
    pub error: Option<String>,
}

fn unverifiable(reason: &'static str) -> Filtered {
    Filtered { unverifiable: Some(reason), ..Filtered::default() }
}

/// Reads a connector's answer: a text of JSON, an envelope of text parts, or the list itself. Only items with a time inside the
/// window are kept, cut to the fields that are allowed, and dropped from the end until they fit `max_bytes`.
pub fn filter_payload(answer: &Value, kind: &str, since_ms: f64, until_ms: f64, max_items: usize, max_bytes: usize) -> Result<Filtered, String> {
    let mut payload = answer.clone();
    if let Some(text) = answer.as_str() {
        let trimmed = js::trim(text);
        if trimmed.is_empty() {
            return Ok(unverifiable("empty unstructured connector reply"));
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else { return Ok(unverifiable("unstructured text response without verifiable timestamps")) };
        payload = parsed;
    }
    if payload.is_object() && payload.at("content").is_array() {
        let parts: Vec<&str> = payload.list("content").iter().filter(|part| part.is_object()).filter_map(|part| part.text("text")).collect();
        let joined = js::trim(&parts.join("\n")).to_owned();
        if joined.is_empty() {
            return Ok(unverifiable("empty connector envelope"));
        }
        let Ok(parsed) = serde_json::from_str::<Value>(&joined) else {
            return Ok(unverifiable("unstructured connector envelope without verifiable timestamps"));
        };
        payload = parsed;
    }
    if let Some(error) = connector_error(&payload) {
        return Ok(Filtered { error: Some(error), ..Filtered::default() });
    }
    let items: Option<&Vec<Value>> = if let Some(items) = payload.as_array() {
        Some(items)
    } else if payload.is_object() {
        ["items", "messages", "events", "results", "value", "emails"].iter().find_map(|key| payload.at(key).as_array())
    } else {
        None
    };
    let Some(items) = items else { return Ok(unverifiable("connector reply did not contain a structured item list")) };
    if items.is_empty() {
        return Ok(Filtered::default());
    }
    let mut projected: Vec<Value> = Vec::new();
    let mut undated = 0;
    for item in items {
        if projected.len() >= max_items {
            break;
        }
        let Some(ts) = item_timestamp_ms(item) else {
            undated += 1;
            continue;
        };
        if ts < since_ms || ts > until_ms {
            continue;
        }
        if let Some(clean) = project_item(item, kind, ts)? {
            projected.push(clean);
        }
    }
    if undated == items.len() {
        return Ok(unverifiable("connector items lacked verifiable timestamps"));
    }
    if projected.is_empty() {
        return Ok(Filtered::default());
    }
    let mut raw = js::stringify(&Value::Array(projected.clone()));
    while !projected.is_empty() && raw.len() > max_bytes {
        projected.pop();
        raw = js::stringify(&Value::Array(projected.clone()));
    }
    if projected.is_empty() {
        return Ok(Filtered::default());
    }
    Ok(Filtered { text: raw, item_count: projected.len(), ..Filtered::default() })
}

/// `String(error.message).slice(0, 160)` for what a failed call says.
pub fn cut_error(words: &str) -> String {
    let cut = js::head(words, 160);
    if cut.is_empty() { "read failed".to_owned() } else { cut.to_owned() }
}

/// What a failed call of a connector says, as it is told to the person.
pub fn thrown(error: &bk_base::Error) -> String {
    cut_error(error.message())
}
