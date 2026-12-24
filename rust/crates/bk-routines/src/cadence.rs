//! A routine's fields as they are checked and kept: its cadence, where its result goes, its script.
//!
//! Follows the top of desktop/desktop/routines.mjs (cadenceField, compileCadence, deliveryField and
//! the other field checks) with the helpers of panels.mjs and geofences.mjs they use.

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_core::{People, rules};
use bk_state::{Chat, State};

use crate::{
    cron::{self, offset_at},
    location::is_precise_location_text,
};

/// How a routine can be timed.
pub const CADENCES: [&str; 6] = ["once", "daily", "weekdays", "weekly", "custom", "geofence"];
/// Where a routine's result can land. "routine" is its own chat and the historical default.
pub const DELIVER_TARGETS: [&str; 6] = ["none", "routine", "chat", "feed", "idea", "goal"];
/// The kinds of cards a result can be posted as.
pub const BOARD_KINDS: [&str; 3] = ["feed", "idea", "goal"];
/// The categories of a goal.
pub const GOAL_CATEGORIES: [&str; 7] = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
/// The longest place label of a geofence trigger.
pub const MAX_GEOFENCE_LABEL: usize = 64;
/// The most routines one bot has.
pub const MAX_ROUTINES_PER_BOT: usize = 500;
/// The shortest time between two runs of a routine a bot made.
pub const MIN_ROUTINE_INTERVAL_MS: i64 = 60 * 1000;
/// The longest script a routine keeps, in characters.
pub const SCRIPT_LENGTH: usize = bk_plugins::script_commands::SCRIPT_LENGTH;

pub const DAY_NAMES: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABELS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// This computer's time zone.
pub fn local_zone() -> String {
    bk_base::time::local_zone()
}

/// A time zone's name, checked: the one given, else this computer's.
pub fn zone_field(value: &Value) -> Result<String> {
    let zone = if bk_base::json::truthy(value) { value.clone() } else { Value::String(local_zone()) };
    let Some(name) = zone.as_str().filter(|name| js::len(name) <= 64) else { refuse!("Unknown time zone") };
    if bk_base::time::zone(name).is_none() {
        refuse!("Unknown time zone: {name}");
    }
    Ok(name.to_owned())
}

/// A wall-clock time of day, as `(hour, minute, "HH:MM")`.
pub fn time_field(value: &Value) -> Result<(i64, i64, String)> {
    let text = if value.is_null() { String::new() } else { js::string(value) };
    let colon = text.find(':');
    let valid = colon.is_some_and(|colon| {
        let (hours, minutes) = (&text[..colon], &text[colon + 1..]);
        (1..=2).contains(&hours.len()) && hours.bytes().all(|b| b.is_ascii_digit()) && minutes.len() == 2 && minutes.bytes().all(|b| b.is_ascii_digit())
    });
    if !valid {
        refuse!("Use a 24-hour time such as 09:00");
    }
    let colon = colon.unwrap_or(0);
    let (hour, minute) = (text[..colon].parse::<i64>().unwrap_or(99), text[colon + 1..].parse::<i64>().unwrap_or(99));
    if hour > 23 || minute > 59 {
        refuse!("Use a 24-hour time such as 09:00");
    }
    Ok((hour, minute, format!("{:0>2}:{}", &text[..colon], &text[colon + 1..])))
}

/// The days of a weekly cadence, as numbers from Sunday, each once and in order.
pub fn days_field(value: &Value) -> Result<Vec<i64>> {
    let Some(items) = value.as_array().filter(|items| !items.is_empty() && items.len() <= 7) else { refuse!("Choose at least one day") };
    let mut days = Vec::new();
    for day in items {
        let number = if day.is_number() {
            js::to_number(day)
        } else {
            let name = js::string(day);
            let short: String = js_slice(&name, 0, 3).to_lowercase();
            DAY_NAMES.iter().position(|known| *known == short).map_or(-1.0, |at| at as f64)
        };
        if number.fract() != 0.0 || !number.is_finite() || !(0.0..=6.0).contains(&number) {
            refuse!("Unknown day: {}", js::string(day));
        }
        days.push(number as i64);
    }
    days.sort_unstable();
    days.dedup();
    Ok(days)
}

fn js_slice(text: &str, start: usize, end: usize) -> &str {
    js::slice(text, start, end)
}

/// The instant a wall-clock date and time occur in `zone`. A time a daylight saving change skipped
/// lands within an hour of it.
pub fn zoned_time(date: &Value, time: &Value, zone: &str) -> Result<i64> {
    let text = if date.is_null() { String::new() } else { js::string(date) };
    let parts: Vec<&str> = text.split('-').collect();
    let valid = parts.len() == 3 && [4usize, 2, 2].iter().zip(&parts).all(|(size, part)| part.len() == *size && part.bytes().all(|b| b.is_ascii_digit()));
    if !valid {
        refuse!("Use a date such as 2026-11-18");
    }
    let (hour, minute, _) = time_field(time)?;
    let mut year: i64 = parts[0].parse().unwrap_or(0);
    let (month, day): (i64, i64) = (parts[1].parse().unwrap_or(0), parts[2].parse().unwrap_or(0));
    if (0..=99).contains(&year) {
        year += 1900;
    }
    let wall = crate::cron::utc_ms(year, month, day, hour, minute);
    let (_, back_month, back_day) = crate::cron::civil_of(wall);
    if back_month != month || back_day != day {
        refuse!("That date doesn't exist");
    }
    let zone = bk_base::time::zone(zone).ok_or_else(|| Error::new("Unknown time zone"))?;
    let first = wall - offset_at(&zone, wall);
    Ok(wall - offset_at(&zone, first))
}

/// Text for a field: there, trimmed and at most `max` long, else `Invalid <name>`.
pub fn text_field(value: &Value, max: usize, name: &str) -> Result<String> {
    rules::text_field(value, max, name)
}

/// Validates a cadence and gives its canonical form.
pub fn cadence_field(value: &Value) -> Result<Value> {
    let kind = value.text("kind").filter(|kind| CADENCES.contains(kind));
    let Some(kind) = kind else { refuse!("Choose Once, Daily, Weekdays, Weekly or Custom") };
    Ok(match kind {
        "once" => {
            let date = if value.at("date").is_null() { String::new() } else { js::string(value.at("date")) };
            json!({"kind": kind, "date": date, "time": time_field(value.at("time"))?.2})
        }
        "daily" | "weekdays" => json!({"kind": kind, "time": time_field(value.at("time"))?.2}),
        "weekly" => {
            let time = time_field(value.at("time"))?.2;
            json!({"kind": kind, "time": time, "days": days_field(value.at("days"))?})
        }
        "custom" => {
            let cron = text_field(value.at("cron"), 160, "cron")?;
            json!({"kind": kind, "cron": js::one_line(&cron)})
        }
        _ => {
            let raw = if let Some(label) = value.text("label") { label } else { value.text("place").unwrap_or("") };
            let label = text_field(&Value::String(raw.to_owned()), MAX_GEOFENCE_LABEL, "place label")?;
            if is_precise_location_text(&label) {
                refuse!("Geofence place label cannot contain coordinates or a street address.");
            }
            let event = if value.at("event").is_null() { json!("both") } else { value.at("event").clone() };
            if !matches!(event.as_str(), Some("enter" | "exit" | "both")) {
                refuse!("Choose enter, exit, or both for geofence event.");
            }
            json!({"kind": kind, "label": label, "event": event})
        }
    })
}

/// A cadence ready to be kept on a routine: the fields the scheduler reads.
#[derive(Clone, Debug, PartialEq)]
pub struct Compiled {
    pub cadence: Value,
    pub timezone: String,
    pub recurring: bool,
    pub cron: Option<String>,
    /// The next run. Null for a geofence trigger.
    pub next_at: Option<i64>,
}

/// Compiles a cadence to what the scheduler reads: a `cron`, or a one-time `nextAt`.
pub fn compile_cadence(value: &Value, zone: &Value, now: i64) -> Result<Compiled> {
    let cadence = cadence_field(value)?;
    let timezone = zone_field(zone)?;
    let kind = cadence.text("kind").unwrap_or_default().to_owned();
    if kind == "geofence" {
        return Ok(Compiled { cadence, timezone, recurring: true, cron: None, next_at: None });
    }
    if kind == "once" {
        let next_at = zoned_time(cadence.at("date"), cadence.at("time"), &timezone)?;
        if next_at <= now {
            refuse!("Choose a time in the future");
        }
        return Ok(Compiled { cadence, timezone, recurring: false, cron: None, next_at: Some(next_at) });
    }
    let cron = match cadence.text("cron") {
        Some(cron) if !cron.is_empty() => cron.to_owned(),
        _ => {
            let (hour, minute, _) = time_field(cadence.at("time"))?;
            let dow = match kind.as_str() {
                "daily" => "*".to_owned(),
                "weekdays" => "1-5".to_owned(),
                _ => cadence.list("days").iter().map(js::string).collect::<Vec<_>>().join(","),
            };
            format!("{minute} {hour} * * {dow}")
        }
    };
    let next_at = cron::next_time(&Value::String(cron.clone()), &Value::String(timezone.clone()), now)?;
    Ok(Compiled { cadence, timezone, recurring: true, cron: Some(cron), next_at: Some(next_at) })
}

/// A routine's script: nothing for none, else its text, up to [`SCRIPT_LENGTH`] characters.
pub fn script_field(value: &Value) -> Result<Option<String>> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty()) else { refuse!("Write the script, or choose Instructions.") };
    if js::len(text) > SCRIPT_LENGTH {
        refuse!("A script can have up to {} characters.", js::grouped(SCRIPT_LENGTH as f64));
    }
    Ok(Some(text.replace("\r\n", "\n")))
}

/// Whether a routine is a script routine with a follow-up action that has its instructions.
pub fn follows_up(entry: &Value) -> bool {
    entry.truthy("script") && entry.yes("followUp") && entry.truthy("prompt")
}

/// Whether a routine's runs notify: nothing (leave as it is), true or false.
pub fn notify_field(value: &Value) -> Result<Option<bool>> {
    if value.is_null() {
        return Ok(None);
    }
    match value.as_bool() {
        Some(flag) => Ok(Some(flag)),
        None => refuse!("Choose whether this routine notifies: true or false."),
    }
}

/// Whether a one-time routine deletes itself after running. Only a one-time routine may.
pub fn delete_after_run_field(value: &Value, cadence: &Value) -> Result<Option<bool>> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(flag) = value.as_bool() else { refuse!("Choose whether this routine deletes itself after running: true or false.") };
    if flag && cadence.text("kind") != Some("once") {
        refuse!("Only one-time routines can delete themselves after running.");
    }
    Ok(Some(flag))
}

/// The clock of a time as the apps print it: "9:00 AM".
fn clock(text: &Value) -> Result<String> {
    let (hour, minute, _) = time_field(text)?;
    let (shown, half) = match hour {
        0 => (12, "AM"),
        1..=11 => (hour, "AM"),
        12 => (12, "PM"),
        _ => (hour - 12, "PM"),
    };
    Ok(format!("{shown}:{minute:02} {half}"))
}

/// A short summary such as "Weekdays at 9:00 AM".
pub fn describe_cadence(cadence: &Value) -> Result<String> {
    Ok(match cadence.text("kind") {
        Some("once") => format!("Once on {} at {}", js::string(cadence.at("date")), clock(cadence.at("time"))?),
        Some("daily") => format!("Daily at {}", clock(cadence.at("time"))?),
        Some("weekdays") => format!("Weekdays at {}", clock(cadence.at("time"))?),
        Some("weekly") => {
            let days: Vec<&str> = cadence
                .list("days")
                .iter()
                .map(|day| usize::try_from(js::to_number(day) as i64).ok().and_then(|at| DAY_LABELS.get(at)).copied().unwrap_or(""))
                .collect();
            format!("Weekly on {} at {}", days.join(", "), clock(cadence.at("time"))?)
        }
        Some("custom") => format!("Custom · {}", js::string(cadence.at("cron"))),
        Some("geofence") => {
            let label = cadence.at("label");
            let place = if label.as_str() == Some("*") { "any place".to_owned() } else { js::string(label) };
            match cadence.text("event") {
                Some("enter") => format!("When entering {place}"),
                Some("exit") => format!("When leaving {place}"),
                _ => format!("When entering or leaving {place}"),
            }
        }
        _ => "Scheduled".into(),
    })
}

/// The next slot of a recurring entry after `now`, or the one-time entry's own.
pub fn upcoming(entry: &Value, now: i64) -> Result<Option<i64>> {
    if !entry.truthy("recurring") {
        return Ok(entry.number("nextAt").map(|at| at as i64));
    }
    if let Some(cron) = entry.text("cron").filter(|cron| !cron.is_empty()) {
        return cron::next_time(&Value::String(cron.to_owned()), entry.at("timezone"), now).map(Some);
    }
    let next = entry.number("nextAt").unwrap_or(f64::NAN);
    let every = entry.number("intervalMs").unwrap_or(f64::NAN);
    let at = if next > now as f64 { next } else { next + (1.0 + ((now as f64 - next) / every).floor()) * every };
    Ok(at.is_finite().then_some(at as i64))
}

/// Why a chat can't receive a routine's result, or nothing when it can. With `person` (the routine's
/// creator) the chat must also be one that person is in: a routine never writes into somebody else's chat.
pub fn chat_problem(chat: Option<&Chat>, bot: &str, people: Option<&People>, person: Option<&str>) -> Option<&'static str> {
    let Some(chat) = chat else { return Some("That chat no longer exists.") };
    if let (Some(people), Some(person)) = (people, person)
        && !people.in_chat(&chat.id, person)
    {
        return Some("That chat belongs to someone else. Choose a chat the routine's creator is in.");
    }
    if rules::is_group(chat) {
        return Some("Group chats can't receive a routine's result.");
    }
    if chat.bot_id != bot {
        return Some("Choose a chat with this bot.");
    }
    if chat.schedules.iter().flatten().any(|entry| entry.truthy("routine")) {
        return Some("A routine's chat can't receive a result. Choose another chat.");
    }
    if chat.extra.truthy("temporary") {
        return Some("A temporary chat can't receive a result.");
    }
    if chat.panel_id.is_some() || chat.extra.truthy("helper") {
        return Some("That chat can't receive a result.");
    }
    if chat.archived == Some(true) {
        return Some("That chat is archived.");
    }
    None
}

/// What the checks of a destination can see of the workspace.
#[derive(Clone, Copy)]
pub struct Where<'a> {
    pub state: &'a State,
    pub people: &'a People<'a>,
}

/// Validates where a routine's result goes and gives it in canonical form. Nothing is the default (the
/// routine's own chat), which is never kept. `person` is the routine's creator: the chat must be theirs.
pub fn delivery_field(value: &Value, seen: Option<Where>, bot: &str, person: &str) -> Result<Option<Value>> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(fields) = value.as_object() else { refuse!("Choose where the result goes.") };
    if let Some(unknown) = fields.keys().find(|key| !matches!(key.as_str(), "to" | "chatId" | "category")) {
        refuse!("Unknown delivery setting: {unknown}. Use to, chatId and category.");
    }
    let (to, chat_id, category) = (fields.get("to"), fields.get("chatId"), fields.get("category"));
    let Some(to) = to.and_then(Value::as_str).filter(|to| DELIVER_TARGETS.contains(to)) else {
        refuse!("Send the result to \"{}\" or \"{}\".", DELIVER_TARGETS[..5].join("\", \""), DELIVER_TARGETS[5]);
    };
    if chat_id.is_some() && to != "chat" {
        refuse!("A chat can only be chosen when the result goes to a chat.");
    }
    if category.is_some() && to != "goal" {
        refuse!("A category only applies when the result goes to a goal.");
    }
    if to == "routine" {
        return Ok(None);
    }
    if to == "none" {
        return Ok(Some(json!({"to": to})));
    }
    if to == "chat"
        && let Some(chat_id) = chat_id
    {
        let Some(id) = chat_id.as_str().filter(|id| !id.is_empty()) else { refuse!("Choose a chat.") };
        let chat = seen.and_then(|seen| seen.state.chat(id));
        if let Some(problem) = chat_problem(chat, bot, seen.map(|seen| seen.people), Some(person)) {
            refuse!("{problem}");
        }
    }
    if let Some(category) = category
        && !category.as_str().is_some_and(|category| GOAL_CATEGORIES.contains(&category))
    {
        refuse!("Use one of these goal categories: {}", GOAL_CATEGORIES.join(", "));
    }
    let mut out = Map::new();
    out.insert("to".into(), to.into());
    if let Some(chat_id) = chat_id {
        out.insert("chatId".into(), chat_id.clone());
    }
    if let Some(category) = category {
        out.insert("category".into(), category.clone());
    }
    Ok(Some(Value::Object(out)))
}

/// A reply's first line as a board title, and the rest as its body: `(title, body)`.
pub fn board_text(text: &str) -> (String, String) {
    let reply = js::trim(text);
    let mut lines = reply.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
    let head = lines.next().unwrap_or("");
    let rest: Vec<&str> = lines.collect();
    let stripped = head.trim_start_matches(|ch: char| matches!(ch, '#' | '>' | '*' | '-') || js::is_space(ch));
    let line = js::trim(&stripped.replace("**", "").replace("__", "")).to_owned();
    let line = if line.is_empty() { js::trim(head).to_owned() } else { line };
    let clipped = js::len(&line) > 120;
    let body_source = if clipped { reply.to_owned() } else { js::trim(&rest.join("\n")).to_owned() };
    let body = js::head(&body_source, 4000).to_owned();
    let title = if clipped { format!("{}…", js::trim_end(js::head(&line, 119))) } else { line };
    (title, body)
}
