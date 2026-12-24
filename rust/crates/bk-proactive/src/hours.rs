//! A person's hours: the days and times a bot may check, and the quiet hours it keeps out of.
//!
//! Follows `proactive-hours.mjs`. Calendar arithmetic is on local dates; elapsed time is on real
//! instants, because a day in the person's zone need not be 24 hours long.

use bk_base::{Json, Value, time::in_zone};

const MINUTE: i64 = 60_000;
const DAY: i64 = 1440;

/// What a moment looks like on the wall of a zone.
struct Local {
    date: String,
    /// Days since 1970-01-01 of the local date.
    day: i64,
    /// Minutes since local midnight.
    minute: i64,
    /// Local wall time minus the instant, in minutes: changes where the zone's clock does.
    offset: i64,
}

fn local(at: i64, zone: &str) -> Local {
    let instant = at.div_euclid(MINUTE);
    let wall = in_zone(at, Some(zone));
    let (year, month, day_of_month) = (i64::from(wall.year()), i64::from(wall.month()), i64::from(wall.day()));
    let date = format!("{year:04}-{month:02}-{day_of_month:02}");
    let day = (wall.date().to_zoned(jiff::tz::TimeZone::UTC).map_or(0, |at| at.timestamp().as_second())) / 86_400;
    let minute = i64::from(wall.hour()) * 60 + i64::from(wall.minute());
    Local { date, day, minute, offset: day * DAY + minute - instant }
}

/// `HH:MM` as minutes after midnight.
fn minutes(time: &str) -> i64 {
    let number = |text: &str| bk_base::js::parse_number(text);
    let (hours, rest) = (bk_base::js::slice(time, 0, 2), bk_base::js::slice(time, 3, usize::MAX));
    (number(hours) * 60.0 + number(rest)) as i64
}

/// The local date of a moment, as "2026-12-21".
pub fn day_of(at: i64, zone: &str) -> String {
    local(at, zone).date
}

/// The day a window of active hours opened, which is its identity even after midnight. Nothing while it is closed.
pub fn active_day(hours: &Value, at: i64, zone: &str) -> Option<i64> {
    let Local { day, minute, .. } = local(at, zone);
    let (from, to) = (minutes(hours.text("from").unwrap_or_default()), minutes(hours.text("to").unwrap_or_default()));
    let closed = if from < to { minute < from || minute >= to } else { minute < from && minute >= to };
    if closed {
        return None;
    }
    let opening = if minute < from { day - 1 } else { day };
    // 1970-01-01 was a Thursday.
    let weekday = (opening + 4) % 7;
    let days = hours.at("days");
    if days.is_array() && !days.as_array().is_some_and(|days| days.iter().any(|item| item.as_f64() == Some(weekday as f64))) {
        return None;
    }
    Some(opening)
}

/// Why checks wait at this moment: "active_hours" or "quiet_hours", or nothing.
pub fn pause_reason(hours: Option<&Value>, quiet: Option<&Value>, at: i64, zone: &str) -> Option<&'static str> {
    if let Some(hours) = hours.filter(|hours| hours.yes("enabled"))
        && active_day(hours, at, zone).is_none()
    {
        return Some("active_hours");
    }
    let quiet = quiet.filter(|quiet| quiet.yes("enabled"))?;
    let Local { minute, .. } = local(at, zone);
    let (from, to) = (minutes(quiet.text("from").unwrap_or_default()), minutes(quiet.text("to").unwrap_or_default()));
    let inside = if from <= to { minute >= from && minute < to } else { minute >= from || minute < to };
    inside.then_some("quiet_hours")
}

/// Steps to the next possible opening, not minute by minute. If the offset changes on the way, it
/// stops at the transition itself (03:00 when a 02:30 start does not exist).
fn advance(at: i64, delta: i64, zone: &str) -> i64 {
    let (mut lo, mut hi) = (at, at + delta * MINUTE);
    let offset = local(at, zone).offset;
    if local(hi, zone).offset == offset {
        return hi;
    }
    while hi - lo > MINUTE {
        let middle = lo + (hi - lo).div_euclid(2 * MINUTE) * MINUTE;
        if local(middle, zone).offset == offset {
            lo = middle;
        } else {
            hi = middle;
        }
    }
    hi
}

/// The first eligible minute at or after `start`. Without active hours the usual cron cadence stays intact.
pub fn next_eligible(config: &Value, quiet: Option<&Value>, start: i64, zone: &str) -> Option<i64> {
    let hours = config.get("activeHours").filter(|hours| hours.is_object());
    let every = config.at("every").as_f64().unwrap_or(f64::NAN);
    let mut at = (start as f64 / MINUTE as f64).ceil() as i64 * MINUTE;
    // A weekly slot can disappear entirely in a spring gap. Two weeks also bounds disjoint settings.
    let end = at + 15 * DAY * MINUTE;
    while at < end {
        let reason = pause_reason(hours, quiet, at, zone);
        let Local { minute, .. } = local(at, zone);
        match reason {
            None => {
                if hours.is_some_and(|hours| hours.yes("enabled")) || every.is_nan() || (minute as f64 % every) == 0.0 {
                    return Some(at);
                }
                at = advance(at, (every - minute as f64 % every) as i64, zone);
            }
            Some(reason) => {
                let target = minutes(if reason == "active_hours" { hours?.text("from")? } else { quiet?.text("to")? });
                let wait = (target - minute + DAY) % DAY;
                at = advance(at, if wait == 0 { DAY } else { wait }, zone);
            }
        }
    }
    None
}
