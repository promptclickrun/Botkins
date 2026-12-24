//! Days, hours and ranges of a report (`usage.mjs`): the keys of the chart, the custom range, and the runs in them.

use std::collections::HashSet;

use bk_base::{Error, Map, Value, js, time};
use bk_state::{Run, State};

pub const DAY: i64 = 86_400_000;
const HOUR: i64 = 3_600_000;
/// The shortest and longest custom range: five minutes to 90 days.
pub const RANGE_MIN_MS: i64 = 5 * 60_000;
pub const RANGE_MAX_MS: i64 = 90 * DAY;

/// YYYY-MM-DD for an instant in a time zone (none is this computer's).
pub fn day_key(t: i64, time_zone: Option<&str>) -> String {
    let at = time::in_zone(t, time_zone);
    format!("{:04}-{:02}-{:02}", at.year(), at.month(), at.day())
}

/// YYYY-MM-DDTHH:00 for an instant in a time zone.
pub fn hour_key(t: i64, time_zone: Option<&str>) -> String {
    let at = time::in_zone(t, time_zone);
    format!("{:04}-{:02}-{:02}T{:02}:00", at.year(), at.month(), at.day(), at.hour())
}

/// The hour of the day, 0 to 23, of an instant in a time zone.
pub fn hour_of(t: i64, time_zone: Option<&str>) -> usize {
    usize::try_from(time::in_zone(t, time_zone).hour()).unwrap_or(0) % 24
}

/// Runs in the last `days` calendar days, ending today, in `time_zone`.
pub fn usage_runs<'a>(state: &'a State, days: i64, now: i64, time_zone: Option<&str>) -> Vec<&'a Run> {
    let keys = day_keys(days, now, time_zone);
    // Walk extra hours either side so DST days aren't cut off; the day key decides.
    let earliest = now - (days + 1) * DAY;
    state
        .runs()
        .iter()
        .filter(|run| run.time >= earliest && run.time <= now && run.status != "Working" && keys.contains(&day_key(run.time, time_zone)))
        .collect()
}

/// The day keys of the last `days` days.
pub(crate) fn day_keys(days: i64, now: i64, time_zone: Option<&str>) -> HashSet<String> {
    (0..days).map(|back| day_key(now - back * DAY, time_zone)).collect()
}

/// A custom range of a report: ms since 1970.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    pub from: i64,
    pub to: i64,
}

impl Range {
    pub fn to_json(self) -> Value {
        let mut out = Map::new();
        out.insert("from".into(), self.from.into());
        out.insert("to".into(), self.to.into());
        Value::Object(out)
    }
}

/// A custom range of a report, `{ from, to }` in ms since 1970, or a sentence saying what is wrong.
/// `to` may not be after `now` (rounded up a minute), and the range is five minutes to 90 days.
pub fn range_field(range: &Value, now: i64) -> Result<Range, &'static str> {
    const CHOOSE: &str = "Choose a start and an end.";
    if !range.is_object() {
        return Err(CHOOSE);
    }
    // A field that isn't there is `undefined`, which is not a number; one that is null is 0.
    let number = |key: &str| range.get(key).map_or(f64::NAN, js::to_number);
    let (from, to) = (number("from"), number("to"));
    if !from.is_finite() || !to.is_finite() {
        return Err(CHOOSE);
    }
    if to <= from {
        return Err("The end must come after the start.");
    }
    if to - from < RANGE_MIN_MS as f64 {
        return Err("Choose a range of at least five minutes.");
    }
    if to - from > (RANGE_MAX_MS + HOUR) as f64 {
        return Err("Choose a range of 90 days at most.");
    }
    if from > (now + 60_000) as f64 {
        return Err("The start can't be in the future.");
    }
    Ok(Range { from: from.floor() as i64, to: to.min((now + 60_000) as f64).floor() as i64 })
}

/// The range of a request, if it has one: its sentence is the refusal.
pub(crate) fn custom_range(range: Option<&Value>, now: i64) -> bk_base::Result<Option<Range>> {
    match range.filter(|range| !range.is_null()) {
        None => Ok(None),
        Some(range) => range_field(range, now).map(Some).map_err(Error::new),
    }
}

/// Finished runs that started in [from, to).
pub fn runs_between(state: &State, from: i64, to: i64) -> Vec<&Run> {
    state.runs().iter().filter(|run| run.time >= from && run.time < to && run.status != "Working").collect()
}

/// The buckets of a custom range's chart: hours for two days or less, else days, in a time zone.
#[derive(Clone, Debug)]
pub struct Buckets<'a> {
    /// "hour" or "day".
    pub unit: &'static str,
    /// Each bucket's key: "YYYY-MM-DD" for a day, "YYYY-MM-DDTHH:00" for an hour.
    pub keys: Vec<String>,
    time_zone: Option<&'a str>,
}

impl Buckets<'_> {
    /// The bucket an instant is in.
    pub fn key_of(&self, t: i64) -> String {
        if self.unit == "hour" { hour_key(t, self.time_zone) } else { day_key(t, self.time_zone) }
    }
}

pub fn range_buckets(from: i64, to: i64, time_zone: Option<&str>) -> Buckets<'_> {
    let unit = if to - from <= 2 * DAY { "hour" } else { "day" };
    let step = if unit == "hour" { HOUR } else { DAY };
    let mut buckets = Buckets { unit, keys: Vec::new(), time_zone };
    let mut seen = HashSet::new();
    // Walk in steps from a little before the start, so the first partial bucket is there; the key decides.
    let mut t = from;
    while t < to + step {
        let key = buckets.key_of(t.min(to - 1));
        if seen.insert(key.clone()) {
            buckets.keys.push(key);
        }
        t += step;
    }
    buckets
}

/// The key of a day's week (its Monday, YYYY-MM-DD) or month (YYYY-MM).
pub fn group_key(date: &str, group: &str) -> bk_base::Result<String> {
    match group {
        "month" => Ok(js::head(date, 7).to_owned()),
        "week" => {
            // A key with an hour in it isn't a date: JavaScript's `toISOString` refuses what `Date.parse` couldn't read.
            let t = time::parse(&format!("{date}T12:00:00Z")).ok_or_else(|| Error::new("Invalid time value"))?;
            // 1970-01-01 was a Thursday; the week starts on Monday.
            let weekday = (t.div_euclid(DAY) + 3).rem_euclid(7);
            Ok(js::head(&time::iso(t - weekday * DAY), 10).to_owned())
        }
        _ => Ok(date.to_owned()),
    }
}
