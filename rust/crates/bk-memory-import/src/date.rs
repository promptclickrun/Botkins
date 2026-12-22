//! `Date.parse` for the dates that exports and connectors carry: ISO forms, and the older forms a
//! mail header or a script's `Date.toString()` leaves.

use std::sync::LazyLock;

use bk_base::js;
use jiff::{Span, Timestamp, civil, tz::TimeZone};
use regex::Regex;

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS: &str = "(?i-u:sun|mon|tue|wed|thu|fri|sat)[a-z]*";
const ZONES: &str = "(?i-u:EST|EDT|CST|CDT|MST|MDT|PST|PDT)";
const MONTH: &str = "(?i-u:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";

fn rx(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

/// "Tue, 21 Dec 2026 10:00:00 +0100", "21 Dec 2026 10:00 GMT".
static RFC2822: LazyLock<Regex> = LazyLock::new(|| {
    rx(&format!(
        r"^(?:{DAYS},?\s+)?([0-9]{{1,2}})[\s-]+({MONTH})[\s-]+([0-9]{{4}})(?:\s+([0-9]{{1,2}}):([0-9]{{2}})(?::([0-9]{{2}}))?)?\s*(?:(?i-u:GMT|UTC|UT|Z)|([+-])([0-9]{{2}}):?([0-9]{{2}})|({ZONES}))?(?:\s*\(.*\))?$"
    ))
});
/// "Tue Dec 21 2026 10:00:00 GMT+0100 (Central European Time)".
static TO_STRING: LazyLock<Regex> = LazyLock::new(|| {
    rx(&format!(
        r"^(?:{DAYS}\s+)?({MONTH})\s+([0-9]{{1,2}})\s+([0-9]{{4}})(?:\s+([0-9]{{1,2}}):([0-9]{{2}})(?::([0-9]{{2}}))?)?\s*(?:(?i-u:GMT|UTC|UT|Z)([+-])?([0-9]{{2}})?:?([0-9]{{2}})?)?(?:\s*\(.*\))?$"
    ))
});
/// "2026-02-30T00:00:00Z", "2026-01", "2026": the ISO forms that jiff refuses and JavaScript takes, a day of 1 to 31 whatever the month.
static ISO: LazyLock<Regex> = LazyLock::new(|| {
    rx(
        r"^([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[Tt]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]{1,9}))?)?)?(?:([Zz])|([+-])([0-9]{2}):?([0-9]{2}))?$",
    )
});
/// "2026/01/15 10:00" and "1/15/2026": old forms, in this computer's time.
static SLASH_YEAR_FIRST: LazyLock<Regex> = LazyLock::new(|| rx(r"^([0-9]{4})/([0-9]{1,2})/([0-9]{1,2})(?:\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?$"));
static SLASH_US: LazyLock<Regex> = LazyLock::new(|| rx(r"^([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})(?:\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?$"));
/// "December 21, 2026 10:00 PM".
static LONG_US: LazyLock<Regex> =
    LazyLock::new(|| rx(&format!(r"^({MONTH})\.?\s+([0-9]{{1,2}}),?\s+([0-9]{{4}})(?:\s+([0-9]{{1,2}}):([0-9]{{2}})(?::([0-9]{{2}}))?\s*(?i-u:(AM|PM))?)?$")));

fn number(found: Option<regex::Match<'_>>) -> i64 {
    found.and_then(|found| found.as_str().parse().ok()).unwrap_or(0)
}

fn month_of(name: &str) -> Option<i8> {
    let lower = name.to_lowercase();
    MONTHS.iter().position(|month| lower.starts_with(month)).map(|at| at as i8 + 1)
}

/// The offset in minutes of a zone that mail headers still name.
fn abbreviation(name: &str) -> i64 {
    match name.to_ascii_uppercase().as_str() {
        "EDT" => -240,
        "EST" | "CDT" => -300,
        "CST" | "MDT" => -360,
        "MST" | "PDT" => -420,
        _ => -480,
    }
}

/// A date and time as milliseconds: in the zone of the offset when there is one, else on this computer.
fn at(year: i64, month: i8, day: i64, time: (i64, i64, i64), offset: Option<i64>) -> Option<f64> {
    let civil = civil::DateTime::new(
        i16::try_from(year).ok()?,
        month,
        i8::try_from(day).ok()?,
        i8::try_from(time.0).ok()?,
        i8::try_from(time.1).ok()?,
        i8::try_from(time.2).ok()?,
        0,
    )
    .ok()?;
    let zone = match offset {
        Some(minutes) => return Some(civil.to_zoned(TimeZone::UTC).ok()?.timestamp().as_millisecond() as f64 - minutes as f64 * 60_000.0),
        None => TimeZone::system(),
    };
    Some(civil.to_zoned(zone).ok()?.timestamp().as_millisecond() as f64)
}

/// The number of milliseconds since 1970 that JavaScript's `Date.parse` makes of a text, or nothing for NaN.
pub fn parse(text: &str) -> Option<f64> {
    let text = js::trim(text);
    if text.is_empty() {
        return None;
    }
    if let Ok(timestamp) = text.parse::<Timestamp>() {
        return Some(timestamp.as_millisecond() as f64);
    }
    if let Some(ms) = bk_base::time::parse(text) {
        return Some(ms as f64);
    }
    if let Some(found) = RFC2822.captures(text) {
        let sign = if found.get(7).is_some_and(|sign| sign.as_str() == "-") { -1 } else { 1 };
        let offset =
            found.get(7).map(|_| sign * (number(found.get(8)) * 60 + number(found.get(9)))).or_else(|| found.get(10).map(|name| abbreviation(name.as_str())));
        let utc = found.get(0).is_some_and(|all| all.as_str().to_ascii_uppercase().contains("GMT") || all.as_str().to_ascii_uppercase().contains("UTC"));
        let zone = offset.or(if utc { Some(0) } else { None });
        return at(number(found.get(3)), month_of(&found[2])?, number(found.get(1)), (number(found.get(4)), number(found.get(5)), number(found.get(6))), zone);
    }
    if let Some(found) = TO_STRING.captures(text) {
        let zoned = text.to_ascii_uppercase().contains("GMT") || text.to_ascii_uppercase().contains("UTC");
        let sign = if found.get(7).is_some_and(|sign| sign.as_str() == "-") { -1 } else { 1 };
        let offset = zoned.then(|| sign * (number(found.get(8)) * 60 + number(found.get(9))));
        return at(
            number(found.get(3)),
            month_of(&found[1])?,
            number(found.get(2)),
            (number(found.get(4)), number(found.get(5)), number(found.get(6))),
            offset,
        );
    }
    if let Some(found) = LONG_US.captures(text) {
        let mut hour = number(found.get(4));
        match found.get(7).map(|half| half.as_str().to_ascii_uppercase()).as_deref() {
            Some("PM") if hour < 12 => hour += 12,
            Some("AM") if hour == 12 => hour = 0,
            _ => {}
        }
        return at(number(found.get(3)), month_of(&found[1])?, number(found.get(2)), (hour, number(found.get(5)), number(found.get(6))), None);
    }
    if let Some(found) = ISO.captures(text) {
        return iso_lenient(&found);
    }
    if let Some(found) = SLASH_YEAR_FIRST.captures(text) {
        return at(
            number(found.get(1)),
            i8::try_from(number(found.get(2))).ok()?,
            number(found.get(3)),
            (number(found.get(4)), number(found.get(5)), number(found.get(6))),
            None,
        );
    }
    if let Some(found) = SLASH_US.captures(text) {
        return at(
            number(found.get(3)),
            i8::try_from(number(found.get(1))).ok()?,
            number(found.get(2)),
            (number(found.get(4)), number(found.get(5)), number(found.get(6))),
            None,
        );
    }
    None
}

/// An ISO date as V8 reads it when the strict reading fails: the day may be any of 1 to 31 and rolls into the next month, and 24:00 is the end of the day.
fn iso_lenient(found: &regex::Captures<'_>) -> Option<f64> {
    let (year, month, day) =
        (number(found.get(1)), if found.get(2).is_some() { number(found.get(2)) } else { 1 }, if found.get(3).is_some() { number(found.get(3)) } else { 1 });
    let has_time = found.get(4).is_some();
    let (hour, minute, second) = (number(found.get(4)), number(found.get(5)), number(found.get(6)));
    let fraction = found.get(7).map_or(0, |digits| {
        let padded = format!("{:0<3}", digits.as_str());
        padded[..3].parse::<i64>().unwrap_or(0)
    });
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 24
        || minute > 59
        || second > 59
        || (hour == 24 && (minute, second, fraction) != (0, 0, 0))
    {
        return None;
    }
    let date = civil::Date::new(i16::try_from(year).ok()?, i8::try_from(month).ok()?, 1).ok()?.checked_add(Span::new().days(day - 1)).ok()?;
    let moment = date.at(0, 0, 0, 0).checked_add(Span::new().hours(hour).minutes(minute).seconds(second).milliseconds(fraction)).ok()?;
    let offset = if found.get(8).is_some() {
        Some(0)
    } else {
        found.get(9).map(|sign| (if sign.as_str() == "-" { -1 } else { 1 }) * (number(found.get(10)) * 60 + number(found.get(11))))
    };
    match offset {
        Some(minutes) => Some(moment.to_zoned(TimeZone::UTC).ok()?.timestamp().as_millisecond() as f64 - minutes as f64 * 60_000.0),
        None if has_time => Some(moment.to_zoned(TimeZone::system()).ok()?.timestamp().as_millisecond() as f64),
        None => Some(moment.to_zoned(TimeZone::UTC).ok()?.timestamp().as_millisecond() as f64),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_javascript_reads_them() {
        assert_eq!(parse("2026-12-21T10:00:00.000Z"), Some(1_797_847_200_000.0));
        assert_eq!(parse("2026-12-21T10:00:00.123456Z"), Some(1_797_847_200_123.0));
        assert_eq!(parse("Mon, 21 Dec 2026 10:00:00 +0100"), Some(1_797_843_600_000.0));
        assert_eq!(parse("21 Dec 2026 10:00:00 GMT"), Some(1_797_847_200_000.0));
        assert_eq!(parse("Mon Dec 21 2026 10:00:00 GMT+0000 (Coordinated Universal Time)"), Some(1_797_847_200_000.0));
        assert_eq!(parse("not a date"), None);
        assert_eq!(parse(""), None);
    }
}
