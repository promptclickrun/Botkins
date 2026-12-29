//! Calendar pagination is a property of this connector. Neither a tool's
//! success nor the last page alone is proof of the requested agenda.
use std::collections::HashSet;

use bk_base::{Error, Json, Result, Value, json, time::zone};
use jiff::{Timestamp, civil::Date, tz::TimeZone};

fn interval(args: &Value, at: i64, tz: &TimeZone) -> Option<(Timestamp, Timestamp)> {
    let midnight = |day: Date| Some(day.to_zoned(tz.clone()).ok()?.timestamp());
    if let Some(day) = args.text("day") {
        if args.has("from") || args.has("to") {
            return None;
        }
        let anchor = Timestamp::from_millisecond(at).ok()?.to_zoned(tz.clone()).date();
        let date = match day {
            "today" => anchor,
            "tomorrow" => anchor.tomorrow().ok()?,
            _ => return None,
        };
        return Some((midnight(date)?, midnight(date.tomorrow().ok()?)?));
    }
    let parse = |value: &str| value.parse::<Timestamp>().ok().or_else(|| midnight(value.parse::<Date>().ok()?));
    let from = parse(args.text("from")?)?;
    let to = args.text("to")?;
    let mut end = parse(to)?;
    if end <= from
        && let Ok(date) = to.parse::<Date>()
    {
        end = midnight(date.tomorrow().ok()?)?;
    }
    (from < end).then_some((from, end))
}

fn ids<'a>(value: &'a Value, key: &str) -> Option<HashSet<&'a str>> {
    let source = value.get(key)?.as_array()?;
    let set = source.iter().map(|v| v.as_str().filter(|s| !s.is_empty())).collect::<Option<HashSet<_>>>()?;
    (set.len() == source.len()).then_some(set)
}

fn invalid() -> Error {
    Error::coded("INCOMPLETE_CALENDAR", "I couldn’t verify the dates, calendars or events in this list.")
}

fn instant(row: &Value, key: &str, tz: &TimeZone) -> Result<Timestamp> {
    let text = row.text(key).ok_or_else(invalid)?;
    let value = text.parse::<Timestamp>().map_err(|_| invalid())?;
    // Equal instants with the wrong displayed local offset are still wrong.
    let local = value.to_zoned(tz.clone());
    let seconds = local.offset().seconds();
    let offset = format!("{}{:02}:{:02}", if seconds < 0 { '-' } else { '+' }, seconds.abs() / 3600, seconds.abs() % 3600 / 60);
    if !text.ends_with(&offset) && !(seconds == 0 && text.ends_with('Z')) {
        return Err(invalid());
    }
    Ok(value)
}

#[derive(Default)]
pub(crate) struct Agenda {
    header: Option<Value>,
    events: Vec<Value>,
    seen: HashSet<String>,
    cursors: HashSet<String>,
    remaining: Option<u64>,
    bytes: usize,
    previous: Option<Timestamp>,
}

impl Agenda {
    /// Validate against the original arguments, not just the preceding page.
    /// Content is bounded separately from the count of pages or model turns.
    pub(crate) fn append(&mut self, args: &Value, at: i64, mut page: Value) -> Result<Option<String>> {
        let coverage = page.at("coverage");
        let expected = ids(coverage, "expected").ok_or_else(invalid)?;
        let checked = ids(coverage, "checked").ok_or_else(invalid)?;
        let tz = page.text("timeZone").and_then(zone).ok_or_else(invalid)?;
        let (from, to) = interval(args, at, &tz).ok_or_else(invalid)?;
        if !checked.is_subset(&expected)
            || page.filled("sourceVersion").is_none()
            || instant(&page, "from", &tz)? != from
            || instant(&page, "to", &tz)? != to
            || args.filled("calendar").is_some() && expected.len() != 1
        {
            return Err(invalid());
        }
        if let Some(first) = &self.header {
            for key in ["sourceVersion", "from", "to", "timeZone"] {
                if first.at(key) != page.at(key) {
                    return Err(invalid());
                }
            }
            if Some(&expected) != ids(first.at("coverage"), "expected").as_ref() || Some(&checked) != ids(first.at("coverage"), "checked").as_ref() {
                return Err(invalid());
            }
        }
        let rows = page.at("events").as_array().ok_or_else(invalid)?;
        let more = page.get("more").map(|n| n.as_u64().ok_or_else(invalid)).transpose()?.unwrap_or(0);
        let cursor = page.filled("cursor").map(str::to_owned);
        if cursor.is_some() && (rows.is_empty() || more == 0 || coverage.yes("complete"))
            || self.remaining.is_some_and(|n| n.checked_sub(rows.len() as u64) != Some(more))
        {
            return Err(invalid());
        }
        for row in rows {
            let start = instant(row, "start", &tz)?;
            let end = instant(row, "end", &tz)?;
            let occurrence = row.filled("occurrenceId").ok_or_else(invalid)?;
            if row.filled("id").is_none()
                || row.filled("title").is_none()
                || !checked.contains(row.text("calendarId").unwrap_or(""))
                || start >= to
                || end < start
                || (end <= from && start < from)
                || self.previous.is_some_and(|old| old > start)
                || !self.seen.insert(occurrence.to_owned())
            {
                return Err(invalid());
            }
            self.previous = Some(start);
        }
        if let Some(next) = &cursor
            && (next.len() > 250 || !self.cursors.insert(next.clone()))
        {
            return Err(invalid());
        }
        let complete = coverage.yes("complete")
            && !expected.is_empty()
            && expected == checked
            && cursor.is_none()
            && more == 0
            && !page.yes("truncated")
            && coverage.list("unavailable").is_empty()
            && !args.has("cursor");
        self.bytes += page.at("events").to_string().len();
        self.remaining = Some(more);
        self.events.append(page["events"].as_array_mut().ok_or_else(invalid)?);
        page["coverage"]["complete"] = complete.into();
        self.header = Some(page);
        // The same phone snapshot remains expandable when a large answer
        // would exceed a single tool result. It must stay visibly partial.
        if self.bytes >= 256 * 1024 {
            return Ok(None);
        }
        Ok(cursor)
    }

    pub(crate) fn result(self, interrupted: bool) -> Result<Value> {
        let mut page = self.header.ok_or_else(invalid)?;
        page["events"] = Value::Array(self.events);
        if interrupted {
            page["coverage"]["complete"] = false.into();
            page["partial"] = true.into();
            page["gap"] = json!("I couldn’t check the remaining calendar events.");
        }
        Ok(page)
    }
}

pub(crate) fn legacy(mut value: Value) -> Result<Value> {
    if !value.at("events").is_array() {
        return Err(invalid());
    }
    value["coverage"] = json!({"complete":false});
    value["gap"] = json!("The phone didn’t confirm that it checked every calendar and event.");
    Ok(value)
}
