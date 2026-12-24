//! Cron expressions in a time zone: when does a schedule fire next.
//!
//! Follows cron-parser 5.10.6 on top of Luxon, which the JavaScript host uses. The two disagree with
//! common sense in a few places around daylight saving changes (a skipped hour still fires once, a
//! repeated hour fires once), and a routine's due time must be the same on both hosts, so the walk
//! through the calendar, the way a wall-clock time is turned into an instant and the words of the
//! refusals are copied rather than redone.

use bk_base::{Error, Result, js, now_ms};
use jiff::{Timestamp, tz::TimeZone};

const LOOP_LIMIT: usize = 10_000;
const MAX_FIELD_VALUES: usize = 256;
const MAX_EXPRESSION_LENGTH: usize = 1024;
const DAYS_IN_MONTH: [i64; 12] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// ── wall-clock time, as Luxon has it ────────────────────────────────────────────────────────────

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let shifted = (month + 9) % 12;
    let day_of_year = (153 * shifted + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let from_march = (5 * day_of_year + 2) / 153;
    let month = if from_march < 10 { from_march + 3 } else { from_march - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day_of_year - (153 * from_march + 2) / 5 + 1)
}

fn is_leap(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    let index = (month - 1).rem_euclid(12);
    let year = year + (month - 1 - index).div_euclid(12);
    if index == 1 && !is_leap(year) { 28 } else { DAYS_IN_MONTH[index as usize] }
}

/// `Date.UTC(year, month, day, hour, minute)`.
pub(crate) fn utc_ms(year: i64, month: i64, day: i64, hour: i64, minute: i64) -> i64 {
    Civil { year, month, day, hour, minute, second: 0, ms: 0 }.utc()
}

/// The year, month and day of a UTC time.
pub(crate) fn civil_of(ms: i64) -> (i64, i64, i64) {
    let c = Civil::of(ms);
    (c.year, c.month, c.day)
}

/// A date and time as the clock on the wall shows it.
#[derive(Clone, Copy)]
struct Civil {
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    ms: i64,
}

impl Civil {
    /// `Date.UTC(...)`: months and days that run over carry into the next.
    fn utc(&self) -> i64 {
        let year = self.year + (self.month - 1).div_euclid(12);
        let month = (self.month - 1).rem_euclid(12) + 1;
        let days = days_from_civil(year, month, 1) + self.day - 1;
        days * 86_400_000 + self.hour * 3_600_000 + self.minute * 60_000 + self.second * 1000 + self.ms
    }

    fn of(local: i64) -> Self {
        let (days, rest) = (local.div_euclid(86_400_000), local.rem_euclid(86_400_000));
        let (year, month, day) = civil_from_days(days);
        Self { year, month, day, hour: rest / 3_600_000, minute: rest / 60_000 % 60, second: rest / 1000 % 60, ms: rest % 1000 }
    }
}

pub(crate) fn offset_at(zone: &TimeZone, ts: i64) -> i64 {
    Timestamp::from_millisecond(ts).map_or(0, |at| i64::from(zone.to_offset(at).seconds()) * 1000)
}

/// Luxon's `fixOffset`: the instant a wall-clock time stands for, given the offset it was last at.
/// A time that a change skipped moves forward by the change; a repeated one takes the later offset.
fn fix_offset(local: i64, offset: i64, zone: &TimeZone) -> (i64, i64) {
    let mut guess = local - offset;
    let second = offset_at(zone, guess);
    if offset == second {
        return (guess, offset);
    }
    guess -= second - offset;
    let third = offset_at(zone, guess);
    if second == third {
        return (guess, second);
    }
    (local - second.min(third), second.max(third))
}

/// An instant seen in a zone.
#[derive(Clone)]
struct Dt {
    ts: i64,
    offset: i64,
    zone: TimeZone,
}

impl Dt {
    fn at(ts: i64, zone: &TimeZone) -> Self {
        Self { ts, offset: offset_at(zone, ts), zone: zone.clone() }
    }

    fn civil(&self) -> Civil {
        Civil::of(self.ts + self.offset)
    }

    fn with(&self, change: impl FnOnce(&mut Civil)) -> Self {
        let mut civil = self.civil();
        change(&mut civil);
        let (ts, offset) = fix_offset(civil.utc(), self.offset, &self.zone);
        Self { ts, offset, zone: self.zone.clone() }
    }

    /// Adds calendar units; the day of the month is held to the length of the month it lands in.
    fn plus_calendar(&self, months: i64, days: i64) -> Self {
        self.with(|c| {
            let month = c.month + months;
            c.day = c.day.min(days_in_month(c.year, month)) + days;
            c.month = month;
        })
    }

    fn plus_ms(&self, ms: i64) -> Self {
        let ts = self.ts + ms;
        Self { ts, offset: offset_at(&self.zone, ts), zone: self.zone.clone() }
    }

    fn weekday(&self) -> i64 {
        (self.civil().utc().div_euclid(86_400_000) + 4).rem_euclid(7)
    }
}

/// Which of the units a step is in.
#[derive(Clone, Copy, PartialEq)]
enum Unit {
    Second,
    Minute,
    Hour,
    Day,
    Month,
}

/// A moment while the walk goes on, with what it knows of the daylight saving change it crossed.
#[derive(Clone)]
struct Moment {
    dt: Dt,
    dst_start: Option<i64>,
    dst_landing: Option<i64>,
    dst_end: Option<i64>,
}

impl Moment {
    fn new(dt: Dt) -> Self {
        Self { dt, dst_start: None, dst_landing: None, dst_end: None }
    }

    fn hour(&self) -> i64 {
        self.dt.civil().hour
    }

    fn add(&mut self, unit: Unit) {
        self.dt = match unit {
            Unit::Month => self.dt.plus_calendar(1, 0).with(|c| (c.day, c.hour, c.minute, c.second, c.ms) = (1, 0, 0, 0, 0)),
            Unit::Day => self.dt.plus_calendar(0, 1).with(|c| (c.hour, c.minute, c.second, c.ms) = (0, 0, 0, 0)),
            Unit::Hour => self.dt.plus_ms(3_600_000).with(|c| (c.minute, c.second, c.ms) = (0, 0, 0)),
            Unit::Minute => self.dt.plus_ms(60_000).with(|c| (c.second, c.ms) = (0, 0)),
            Unit::Second => self.dt.plus_ms(1000),
        };
    }

    /// Moves forward one unit and notes what a change of the clock did on the way.
    fn step(&mut self, unit: Unit, hours_len: usize) {
        if matches!(unit, Unit::Month | Unit::Day) {
            self.add(unit);
            self.dst_start = None;
            self.dst_landing = None;
            // Forward lands on 00:00, or on the first hour that exists when a change skips midnight.
            if hours_len != 24 && self.hour() > 0 {
                self.dst_start = Some(0);
                self.dst_landing = Some(self.hour());
            }
            return;
        }
        let (before_hour, before_offset) = (self.hour(), self.dt.offset);
        self.add(unit);
        let hour = self.hour();
        let advance = (hour - before_hour + 24) % 24;
        let civil = self.dt.civil();
        if self.dt.offset > before_offset && advance >= 2 {
            if hours_len != 24 {
                self.dst_start = Some((before_hour + 1) % 24);
                self.dst_landing = Some(hour);
            }
        } else if advance == 0 && civil.minute == 0 && civil.second == 0 && hours_len != 24 {
            self.dst_end = Some(hour);
        }
    }

    fn set(&mut self, change: impl FnOnce(&mut Civil)) {
        self.dt = self.dt.with(change);
    }
}

// ── the expression ──────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Item {
    Number(i64),
    /// "L" in the day of the month.
    Last,
    /// "5L" in the day of the week: the last Friday.
    LastWeekday(i64),
    /// Anything else a field let through. It never passes the check.
    Other,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Second,
    Minute,
    Hour,
    DayOfMonth,
    Month,
    DayOfWeek,
}

impl Kind {
    fn class(self) -> &'static str {
        match self {
            Self::Second => "CronSecond",
            Self::Minute => "CronMinute",
            Self::Hour => "CronHour",
            Self::DayOfMonth => "CronDayOfMonth",
            Self::Month => "CronMonth",
            Self::DayOfWeek => "CronDayOfWeek",
        }
    }

    fn unit(self) -> &'static str {
        match self {
            Self::Second => "Second",
            Self::Minute => "Minute",
            Self::Hour => "Hour",
            Self::DayOfMonth => "DayOfMonth",
            Self::Month => "Month",
            Self::DayOfWeek => "DayOfWeek",
        }
    }

    fn range(self) -> (i64, i64) {
        match self {
            Self::Second | Self::Minute => (0, 59),
            Self::Hour => (0, 23),
            Self::DayOfMonth => (1, 31),
            Self::Month => (1, 12),
            Self::DayOfWeek => (0, 7),
        }
    }

    fn has_last(self) -> bool {
        matches!(self, Self::DayOfMonth | Self::DayOfWeek)
    }

    fn allows(self, ch: char) -> bool {
        let base = ch.is_ascii_digit() || matches!(ch, '?' | ',' | '*' | 'H' | '/' | '-' | '(' | ')');
        base || (ch == 'L' && self.has_last()) || (ch == '#' && self == Self::DayOfWeek)
    }
}

/// A field with its values, as the schedule reads them.
#[derive(Clone)]
struct Field {
    items: Vec<Item>,
    /// What the items were written as, for the words of a refusal.
    shown: Vec<String>,
    wildcard: bool,
    has_last: bool,
    nth: i64,
}

impl Field {
    fn numbers(&self) -> impl Iterator<Item = i64> + '_ {
        self.items.iter().filter_map(|item| if let Item::Number(number) = item { Some(*number) } else { None })
    }

    fn has(&self, value: i64) -> bool {
        self.numbers().any(|number| number == value)
    }

    fn nearest(&self, current: i64) -> Option<i64> {
        self.numbers().find(|number| *number > current)
    }

    fn first(&self) -> i64 {
        self.numbers().next().unwrap_or(0)
    }
}

fn regex_hashed() -> &'static regex::Regex {
    static HASHED: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"H(?:\((\d+)-(\d+)\))?(?:/(\d+))?").expect("a fixed pattern"));
    &HASHED
}

fn month_number(name: &str) -> Option<i64> {
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].iter().position(|month| *month == name).map(|at| at as i64 + 1)
}

fn weekday_number(name: &str) -> Option<i64> {
    ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].iter().position(|day| *day == name).map(|at| at as i64)
}

/// `value.replace(/[a-z]{3}/gi, …)`: the names of months and weekdays as numbers.
fn replace_names(value: &str, kind: Kind) -> Result<String> {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        if at + 3 <= chars.len() && chars[at..at + 3].iter().all(char::is_ascii_alphabetic) {
            let name: String = chars[at..at + 3].iter().collect::<String>().to_ascii_lowercase();
            let number = if kind == Kind::Month { month_number(&name) } else { weekday_number(&name) };
            let Some(number) = number else { return Err(Error::new(format!("Validation error, cannot resolve alias \"{name}\""))) };
            out.push_str(&number.to_string());
            at += 3;
        } else {
            out.push(chars[at]);
            at += 1;
        }
    }
    Ok(out)
}

fn random_unit() -> f64 {
    f64::from(u32::from_le_bytes(bk_base::random_bytes::<4>())) / 4_294_967_296.0
}

fn assert_max(kind: Kind, count: usize) -> Result<()> {
    if count > MAX_FIELD_VALUES {
        return Err(Error::new(format!("Constraint error, too many values in {} field, expected at most {MAX_FIELD_VALUES}", kind.unit())));
    }
    Ok(())
}

fn field_name(kind: Kind) -> String {
    let unit = kind.unit();
    let mut chars = unit.chars();
    chars.next().map(|first| first.to_ascii_lowercase().to_string() + chars.as_str()).unwrap_or_default()
}

fn hashed_range(min: i64, max: i64, kind: Kind) -> Result<(i64, i64)> {
    if min > max {
        return Err(Error::new(format!("Invalid range: {min}-{max}, min > max")));
    }
    let (low, high) = kind.range();
    let (min_used, max_used) = (min.max(low), max.min(high));
    if min_used > max_used {
        return Err(Error::new(format!("Invalid range: {min}-{max}, no usable value in the {} field", field_name(kind))));
    }
    Ok((min_used, max_used))
}

fn hashed_step(random: f64, min: i64, max: i64, step: i64) -> String {
    let offset = (random * step as f64).floor() as i64;
    let mut values = Vec::new();
    let mut at = min.div_euclid(step) * step + offset;
    while at <= max {
        if at >= min {
            values.push(at.to_string());
        }
        at += step;
    }
    if values.is_empty() { hashed_value(random, min, max).to_string() } else { values.join(",") }
}

fn hashed_value(random: f64, min: i64, max: i64) -> i64 {
    (random * (max - min + 1) as f64).floor() as i64 + min
}

fn parse_hashed(value: &str, kind: Kind) -> Result<String> {
    let random = random_unit();
    let mut count = 0usize;
    let mut out = String::new();
    let mut last = 0;
    for found in regex_hashed().captures_iter(value) {
        let whole = found.get(0).expect("group 0");
        out.push_str(&value[last..whole.start()]);
        last = whole.end();
        let number = |at: usize| found.get(at).and_then(|group| group.as_str().parse::<i64>().ok());
        let (low, high) = kind.range();
        let (min, max, step) = (number(1), number(2), number(3));
        let replaced = match (min, max, step) {
            (Some(min), Some(max), Some(step)) => {
                if step <= 0 {
                    return Err(Error::new(format!("Invalid step: {step}, must be positive")));
                }
                let (min, max) = hashed_range(min, max, kind)?;
                count += ((max - min + 1) as f64 / step as f64).ceil() as usize;
                assert_max(kind, count)?;
                hashed_step(random, min, max, step)
            }
            (Some(min), Some(max), None) => {
                let (min, max) = hashed_range(min, max, kind)?;
                hashed_value(random, min, max).to_string()
            }
            (_, _, Some(step)) => {
                if step <= 0 {
                    return Err(Error::new(format!("Invalid step: {step}, must be positive")));
                }
                count += ((high - low + 1) as f64 / step as f64).ceil() as usize;
                assert_max(kind, count)?;
                hashed_step(random, low, high, step)
            }
            _ => hashed_value(random, low, high).to_string(),
        };
        out.push_str(&replaced);
    }
    out.push_str(&value[last..]);
    Ok(out)
}

/// Only a whole list item, with or without a step, stands for the full range.
fn parse_wildcard(value: &str, kind: Kind) -> Result<String> {
    let (low, high) = kind.range();
    let parsed: Vec<String> = value
        .split(',')
        .map(|item| {
            let mut chars = item.chars();
            match (chars.next(), chars.next()) {
                (Some('*' | '?'), None) => format!("{low}-{high}"),
                (Some('*' | '?'), Some('/')) => format!("{low}-{high}{}", &item[1..]),
                _ => item.to_owned(),
            }
        })
        .collect();
    let parsed = parsed.join(",");
    if parsed.contains(['*', '?']) {
        return Err(Error::new(format!("Invalid wildcard, got value: {value}")));
    }
    Ok(parsed)
}

fn digits_only(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|ch| ch.is_ascii_digit())
}

fn show_number(value: Option<i64>) -> String {
    value.map_or_else(|| "NaN".into(), |value| value.to_string())
}

fn parse_range(kind: Kind, value: &str, interval: f64) -> Result<Vec<(Item, String)>> {
    let (low, high) = kind.range();
    let atoms: Vec<&str> = value.split('-').collect();
    if atoms.len() <= 1 {
        let number = js::parse_number(value);
        return Ok(vec![(if number.is_nan() { word_item(kind, value) } else { Item::Number(number as i64) }, value.to_owned())]);
    }
    if atoms.len() > 2 {
        return Err(Error::new(format!("Invalid range: {value}")));
    }
    let number = |atom: &str| digits_only(atom).then(|| atom.parse::<i64>().ok()).flatten();
    let (min, max) = (number(atoms[0]), number(atoms[1]));
    let valid = matches!((min, max), (Some(min), Some(max)) if min >= low && max <= high);
    if !valid {
        return Err(Error::new(format!("Constraint error, got range {}-{} expected range {low}-{high}", show_number(min), show_number(max))));
    }
    let (min, max) = (min.unwrap_or(0), max.unwrap_or(0));
    if min > max {
        return Err(Error::new(format!("Invalid range: {min}-{max}, min({min}) > max({max})")));
    }
    if interval.is_nan() || interval <= 0.0 {
        return Err(Error::new(format!("Constraint error, cannot repeat at every {} time.", js::number(interval))));
    }
    let mut out = Vec::new();
    if kind == Kind::DayOfWeek && max % 7 == 0 && ((max - min) as f64 % interval == 0.0) {
        out.push(0);
    }
    let mut at = min as f64;
    while at <= max as f64 {
        let index = at as i64;
        if (at.fract() == 0.0) && !out.contains(&index) {
            out.push(index);
        } else if at.fract() != 0.0 {
            // A fractional step cannot be written in a field; it never gets here.
            out.push(index);
        }
        at += interval;
    }
    Ok(out.into_iter().map(|number| (Item::Number(number), number.to_string())).collect())
}

fn word_item(kind: Kind, value: &str) -> Item {
    if kind == Kind::DayOfMonth && value == "L" {
        return Item::Last;
    }
    if kind == Kind::DayOfWeek {
        let mut chars = value.chars();
        match (chars.next(), chars.next(), chars.next()) {
            (Some('L'), None, _) => return Item::Last,
            (Some(digit @ '0'..='7'), Some('L'), None) => return Item::LastWeekday(i64::from(digit as u8 - b'0')),
            _ => {}
        }
    }
    Item::Other
}

fn parse_repeat(kind: Kind, atom: &str) -> Result<Vec<(Item, String)>> {
    let parts: Vec<&str> = atom.split('/').collect();
    if parts.len() > 2 {
        return Err(Error::new(format!("Invalid repeat: {atom}")));
    }
    if parts.len() == 2 {
        let first = if parts[0].contains('-') { parts[0].to_owned() } else { format!("{}-{}", parts[0], kind.range().1) };
        return parse_range(kind, &first, js::parse_number(parts[1]));
    }
    parse_range(kind, atom, 1.0)
}

fn parse_sequence(kind: Kind, value: &str) -> Result<(Vec<Item>, Vec<String>)> {
    let (low, high) = kind.range();
    let mut items: Vec<Item> = Vec::new();
    let mut shown: Vec<String> = Vec::new();
    for atom in value.split(',') {
        assert_max(kind, items.len())?;
        if atom.is_empty() {
            return Err(Error::new("Invalid list value format"));
        }
        let results = parse_repeat(kind, atom)?;
        let single = !atom.contains('/') && !atom.contains('-');
        for (item, written) in results {
            match item {
                Item::Number(number) if single => {
                    // A value on its own is held to the range of the field; one from a range was held already.
                    if number < low || number > high {
                        return Err(Error::new(format!("Constraint error, got value {written} expected range {low}-{high}")));
                    }
                    items.push(Item::Number(if kind == Kind::DayOfWeek { number % 7 } else { number }));
                    shown.push(number.to_string());
                }
                Item::Number(number) => {
                    items.push(Item::Number(number));
                    shown.push(number.to_string());
                }
                other => {
                    if (kind.has_last()) && written.contains('L') {
                        items.push(other);
                        shown.push(written);
                    } else {
                        return Err(Error::new(format!("Constraint error, got value {written} expected range {low}-{high}")));
                    }
                }
            }
        }
    }
    Ok((items, shown))
}

fn parse_field(kind: Kind, value: &str) -> Result<(Vec<Item>, Vec<String>)> {
    let mut value = value.to_owned();
    if matches!(kind, Kind::Month | Kind::DayOfWeek) {
        value = replace_names(&value, kind)?;
    }
    if value.is_empty() || !value.chars().all(|ch| kind.allows(ch)) || !hashed_parens_ok(&value) {
        return Err(Error::new(format!("Invalid characters, got value: {value}")));
    }
    let value = parse_wildcard(&value, kind)?;
    let value = parse_hashed(&value, kind)?;
    parse_sequence(kind, &value)
}

/// `H(1-5)` has digits between its brackets and nothing else may use them.
fn hashed_parens_ok(value: &str) -> bool {
    let stripped = regex::Regex::new(r"H\(\d+-\d+\)").map_or_else(|_| value.to_owned(), |pattern| pattern.replace_all(value, "H").into_owned());
    !stripped.contains(['(', ')'])
}

fn build_field(kind: Kind, items: Vec<Item>, shown: Vec<String>, raw: &str, nth: i64) -> Result<Field> {
    if items.is_empty() {
        return Err(Error::new(format!("{} Validation error, values contains no values", kind.class())));
    }
    let mut pairs: Vec<(Item, String)> = items.into_iter().zip(shown).collect();
    pairs.sort_by(|(left, _), (right, _)| match (left, right) {
        (Item::Number(left), Item::Number(right)) => left.cmp(right),
        (Item::Number(_), _) => std::cmp::Ordering::Less,
        (_, Item::Number(_)) => std::cmp::Ordering::Greater,
        (_, _) => std::cmp::Ordering::Equal,
    });
    pairs.sort_by(|(left, left_text), (right, right_text)| match (left, right) {
        (Item::Number(_), _) | (_, Item::Number(_)) => std::cmp::Ordering::Equal,
        _ => left_text.cmp(right_text),
    });
    let (items, shown): (Vec<Item>, Vec<String>) = pairs.into_iter().unzip();
    let (low, high) = kind.range();
    let chars = if kind.has_last() { " or chars L" } else { "" };
    for (item, text) in items.iter().zip(&shown) {
        let valid = match item {
            Item::Number(number) => *number >= low && *number <= high,
            Item::Last => true,
            Item::LastWeekday(_) => kind == Kind::DayOfWeek,
            Item::Other => false,
        };
        if !valid {
            return Err(Error::new(format!("{} Validation error, got value {text} expected range {low}-{high}{chars}", kind.class())));
        }
    }
    for (at, text) in shown.iter().enumerate() {
        if shown.iter().position(|other| other == text) != Some(at) {
            return Err(Error::new(format!("{} Validation error, duplicate values found: {text}", kind.class())));
        }
    }
    if kind == Kind::DayOfWeek && items.contains(&Item::Last) {
        return Err(Error::new("CronDayOfWeek Validation error, unexpected standalone L"));
    }
    let has_last = raw.contains('L') || items.contains(&Item::Last);
    let wildcard = raw == "*" || raw == "?";
    Ok(Field { items, shown, wildcard, has_last, nth })
}

/// A parsed cron expression, walked from a moment.
pub struct Expression {
    second: Field,
    minute: Field,
    hour: Field,
    day_of_month: Field,
    month: Field,
    day_of_week: Field,
    current: Moment,
    dst_day: Option<(i64, i64, i64)>,
    dst_day_is_transition: bool,
}

fn predefined(expression: &str) -> Option<&'static str> {
    Some(match expression {
        "@yearly" | "@annually" => "0 0 0 1 1 *",
        "@monthly" => "0 0 0 1 * *",
        "@weekly" => "0 0 0 * * 0",
        "@daily" => "0 0 0 * * *",
        "@hourly" => "0 0 * * * *",
        "@minutely" => "0 * * * * *",
        "@secondly" => "* * * * * *",
        "@weekdays" => "0 0 0 * * 1-5",
        "@weekends" => "0 0 0 * * 0,6",
        _ => return None,
    })
}

fn js_split_whitespace(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut in_space = false;
    for (at, ch) in text.char_indices() {
        if js::is_space(ch) {
            if !in_space {
                out.push(&text[start..at]);
                in_space = true;
            }
        } else if in_space {
            start = at;
            in_space = false;
        }
    }
    if !in_space {
        out.push(&text[start..]);
    }
    out
}

impl Expression {
    /// Reads an expression of five fields (minute to weekday) or six (with seconds), or a name such as
    /// `@daily`. The walk starts at `from` in `zone`.
    pub fn parse(expression: &str, zone: &TimeZone, from: i64) -> Result<Self> {
        let expression = predefined(expression).unwrap_or(expression);
        let expression = if expression.is_empty() { "0 * * * * *" } else { expression };
        if js::len(expression) > MAX_EXPRESSION_LENGTH {
            return Err(Error::new(format!("Invalid cron expression, too long, expected at most {MAX_EXPRESSION_LENGTH} characters")));
        }
        let mut atoms: Vec<String> = js_split_whitespace(js::trim(expression)).into_iter().map(str::to_owned).collect();
        if atoms.len() > 6 {
            return Err(Error::new("Invalid cron expression, too many fields"));
        }
        let defaults = ["0", "*", "*", "*", "*", "*"];
        if atoms.len() < 6 {
            let missing = 6 - atoms.len();
            atoms.splice(0..0, defaults[..missing].iter().map(|text| (*text).to_owned()));
        }
        let [second, minute, hour, day_of_month, month, day_of_week] = <[String; 6]>::try_from(atoms).map_err(|_| Error::new("Invalid cron expression"))?;
        let parsed_second = parse_field(Kind::Second, &second)?;
        let parsed_minute = parse_field(Kind::Minute, &minute)?;
        let parsed_hour = parse_field(Kind::Hour, &hour)?;
        let parsed_month = parse_field(Kind::Month, &month)?;
        let parsed_day = parse_field(Kind::DayOfMonth, &day_of_month)?;
        let (weekday_text, nth) = parse_nth_day(&day_of_week)?;
        let parsed_weekday = parse_field(Kind::DayOfWeek, &weekday_text)?;
        let second = build_field(Kind::Second, parsed_second.0, parsed_second.1, &second, 0)?;
        let minute = build_field(Kind::Minute, parsed_minute.0, parsed_minute.1, &minute, 0)?;
        let hour = build_field(Kind::Hour, parsed_hour.0, parsed_hour.1, &hour, 0)?;
        // With one month named, days it doesn't have are left out (unless that leaves none).
        let (mut day_items, mut day_shown) = parsed_day;
        if let [Item::Number(only)] = parsed_month.0.as_slice() {
            let dim = usize::try_from(only - 1).ok().and_then(|at| DAYS_IN_MONTH.get(at).copied());
            let keep: Vec<bool> = day_items.iter().map(|item| !matches!(item, Item::Number(number) if dim.is_none_or(|dim| *number > dim))).collect();
            if keep.iter().any(|keep| *keep) {
                let mut at = 0;
                day_items.retain(|_| {
                    at += 1;
                    keep[at - 1]
                });
                let mut at = 0;
                day_shown.retain(|_| {
                    at += 1;
                    keep[at - 1]
                });
            }
        }
        let day_of_month = build_field(Kind::DayOfMonth, day_items, day_shown, &day_of_month, 0)?;
        let month = build_field(Kind::Month, parsed_month.0, parsed_month.1, &month, 0)?;
        let day_of_week = build_field(Kind::DayOfWeek, parsed_weekday.0, parsed_weekday.1, &day_of_week, nth)?;
        // Only an explicit day of month that can never occur is invalid. A restricted day of week
        // rescues the expression (the two combine with OR).
        if !day_of_month.has_last && day_of_week.wildcard {
            let longest = month.numbers().map(|month| DAYS_IN_MONTH[(month - 1) as usize]).max().unwrap_or(0);
            if day_of_month.first() > longest {
                return Err(Error::new("Invalid explicit day of month definition"));
            }
        }
        let current = Moment::new(Dt::at(from, zone));
        Ok(Self { second, minute, hour, day_of_month, month, day_of_week, current, dst_day: None, dst_day_is_transition: false })
    }

    fn hours_len(&self) -> usize {
        self.hour.items.len()
    }

    fn check_dst_transition(&mut self, at: &Moment) -> bool {
        let civil = at.dt.civil();
        let key = (civil.year, civil.month, civil.day);
        if self.dst_day == Some(key) {
            return self.dst_day_is_transition;
        }
        let start = at.dt.with(|c| (c.hour, c.minute, c.second, c.ms) = (0, 0, 0, 0));
        let end = at.dt.plus_calendar(0, 1).with(|c| (c.hour, c.minute, c.second, c.ms) = (0, 0, 0, 0)).plus_ms(-1);
        self.dst_day = Some(key);
        self.dst_day_is_transition = start.offset != end.offset;
        self.dst_day_is_transition
    }

    fn matches_day(&self, at: &Moment) -> bool {
        let civil = at.dt.civil();
        let weekday = at.dt.weekday();
        let dom_restricted = !self.day_of_month.wildcard;
        let dow_restricted = !self.day_of_week.wildcard;
        let last_day = civil.day == if civil.month == 2 { 28 + i64::from(is_leap(civil.year)) } else { DAYS_IN_MONTH[(civil.month - 1) as usize] };
        let matched_dom = self.day_of_month.has(civil.day) || (self.day_of_month.has_last && last_day);
        let nth = self.day_of_week.nth;
        let nth_ok = nth <= 0 || (civil.day + 6) / 7 == nth;
        let last_in_month = civil.day > (if civil.month == 2 { 28 + i64::from(is_leap(civil.year)) } else { DAYS_IN_MONTH[(civil.month - 1) as usize] }) - 7;
        let last_weekday = self.day_of_week.has_last
            && last_in_month
            && self.day_of_week.items.iter().zip(&self.day_of_week.shown).any(|(item, text)| {
                let digit = match item {
                    Item::Number(_) | Item::LastWeekday(_) => text.chars().next().and_then(|ch| ch.to_digit(10)).map(i64::from),
                    _ => None,
                };
                digit.is_some_and(|digit| weekday == digit % 7)
            });
        let matched_dow = (self.day_of_week.has(weekday) && nth_ok) || last_weekday;
        (dom_restricted && dow_restricted && (matched_dom || matched_dow))
            || (matched_dom && !dow_restricted)
            || (!dom_restricted && dow_restricted && matched_dow)
    }

    fn match_hour(&mut self, at: &mut Moment) -> bool {
        let hours_len = self.hours_len();
        let current = at.hour();
        let is_match = self.hour.has(current);
        let is_dst_end = at.dst_end == Some(current);
        if at.dst_start.is_some() && at.dst_landing == Some(current) {
            let mut skipped = at.dst_start.unwrap_or(0);
            while skipped != current {
                if self.hour.has(skipped) {
                    return true;
                }
                skipped = (skipped + 1) % 24;
            }
        }
        if is_dst_end {
            at.dst_end = None;
            at.step(Unit::Hour, hours_len);
            return false;
        }
        if is_match {
            return true;
        }
        at.dst_start = None;
        at.dst_landing = None;
        let Some(next) = self.hour.nearest(current) else {
            at.step(Unit::Day, hours_len);
            return false;
        };
        if self.check_dst_transition(at) {
            for _ in 0..(next - current) {
                at.step(Unit::Hour, hours_len);
                if at.hour() >= next {
                    break;
                }
            }
        } else {
            at.set(|c| c.hour = next);
        }
        let (minute, second) = (self.minute.first(), self.second.first());
        at.set(|c| c.minute = minute);
        at.set(|c| c.second = second);
        false
    }

    fn move_to_next_minute(&self, at: &mut Moment) {
        let current = at.dt.civil().minute;
        let second = self.second.first();
        if let Some(next) = self.minute.nearest(current) {
            at.set(|c| c.minute = next);
            at.set(|c| c.second = second);
            return;
        }
        at.step(Unit::Hour, self.hours_len());
        let minute = self.minute.first();
        at.set(|c| c.minute = minute);
        at.set(|c| c.second = second);
    }

    fn move_to_next_second(&self, at: &mut Moment) {
        let current = at.dt.civil().second;
        if let Some(next) = self.second.nearest(current) {
            at.set(|c| c.second = next);
            return;
        }
        at.step(Unit::Minute, self.hours_len());
        let second = self.second.first();
        at.set(|c| c.second = second);
    }

    /// The next time after the one the walk is at, in milliseconds since 1970.
    pub fn advance(&mut self) -> Result<i64> {
        let mut at = self.current.clone();
        let hours_len = self.hours_len();
        let start = at.dt.ts;
        if at.dt.civil().ms > 0 {
            at.set(|c| c.ms = 0);
            at.step(Unit::Second, hours_len);
        }
        let mut steps = 0;
        loop {
            steps += 1;
            if steps >= LOOP_LIMIT {
                return Err(Error::new("Invalid expression, loop limit exceeded"));
            }
            if !self.month.has(at.dt.civil().month) {
                at.step(Unit::Month, hours_len);
                continue;
            }
            if !self.matches_day(&at) {
                at.step(Unit::Day, hours_len);
                continue;
            }
            if !self.match_hour(&mut at) {
                continue;
            }
            if !self.minute.has(at.dt.civil().minute) {
                self.move_to_next_minute(&mut at);
                continue;
            }
            if !self.second.has(at.dt.civil().second) {
                self.move_to_next_second(&mut at);
                continue;
            }
            if start == at.dt.ts {
                at.step(Unit::Second, hours_len);
                continue;
            }
            break;
        }
        let found = at.dt.ts;
        self.current = at;
        Ok(found)
    }
}

fn parse_nth_day(value: &str) -> Result<(String, i64)> {
    let atoms: Vec<&str> = value.split('#').collect();
    if atoms.len() <= 1 {
        return Ok((atoms[0].to_owned(), 0));
    }
    let nth = js::parse_number(atoms[atoms.len() - 1]);
    if let Some(found) = value.chars().find(|ch| matches!(ch, ',' | '-' | '/' | 'L')) {
        return Err(Error::new(format!("Constraint error, invalid dayOfWeek `#` and `{found}` special characters are incompatible")));
    }
    if !(atoms.len() <= 2 && !nth.is_nan() && (1.0..=5.0).contains(&nth)) {
        return Err(Error::new("Constraint error, invalid dayOfWeek occurrence number (#)"));
    }
    Ok((atoms[0].to_owned(), nth as i64))
}

/// The zone of a name as `Intl.DateTimeFormat` takes it.
pub fn zone_of(name: &str) -> Result<TimeZone> {
    bk_base::time::zone(name).ok_or_else(|| Error::new(format!("Invalid time zone specified: {name}")))
}

/// The next time a five-field cron fires after `now` in a time zone (`nextTime` of panels.mjs).
pub fn next_time(cron: &Value, timezone: &Value, now: i64) -> Result<i64> {
    let text = cron.as_str().filter(|text| js_split_whitespace(js::trim(text)).len() == 5 && js::len(text) <= 160);
    let Some(text) = text else { return Err(Error::new("Enter five cron fields: minute, hour, day, month, weekday")) };
    let zone = zone_of(&js::string(timezone))?;
    Expression::parse(text, &zone, now)?.advance()
}

use bk_base::Value;

/// Whether a cron never fires more often than `min_interval` over its next 21 times (`slowEnough`).
pub fn slow_enough(cron: &str, min_interval: i64, timezone: Option<&str>) -> bool {
    let zone = match timezone {
        Some(name) => bk_base::time::zone(name),
        None => Some(TimeZone::system()),
    };
    let Some(zone) = zone else { return false };
    let Ok(mut walk) = Expression::parse(cron, &zone, now_ms()) else { return false };
    let Ok(mut last) = walk.advance() else { return false };
    for _ in 0..20 {
        let Ok(at) = walk.advance() else { return false };
        if at - last < min_interval {
            return false;
        }
        last = at;
    }
    true
}
