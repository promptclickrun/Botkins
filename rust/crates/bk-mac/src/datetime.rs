//! `Date.parse(text)`, for the forms a bot is likely to write.
//!
//! The ISO forms follow JavaScript (a date alone is UTC; a time without a zone is local; a day past
//! the end of its month runs on into the next). Of the older forms JavaScript also reads, these are
//! understood: `Nov 1, 2026`, `1 November 2026`, `Sun, 01 Nov 2026`, `11/1/2026` and `2026/11/01`,
//! each with an optional `HH:MM[:SS]`, `am`/`pm` and a zone (`Z`, `UTC`, `GMT`, `±hhmm`). They are local
//! time without a zone. Anything else is not a date.

use std::sync::LazyLock;

use bk_base::js;
use jiff::{civil, tz::TimeZone};
use regex::Regex;

/// Days from 1970-01-01 to a day of a month, a day past the end of the month running on.
fn days(year: i64, month: i64, day: i64) -> i64 {
    let year = year + (month - 1).div_euclid(12);
    let month = (month - 1).rem_euclid(12) + 1;
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let of_era = shifted.rem_euclid(400);
    let of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5;
    era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468 + day - 1
}

/// A moment given in this computer's zone, in milliseconds since 1970.
fn local(year: i64, month: i64, day: i64, ms_of_day: i64) -> Option<i64> {
    let whole_days = days(year, month, day);
    let (y, m, d) = civil_of(whole_days);
    let time = civil::DateTime::new(
        i16::try_from(y).ok()?,
        i8::try_from(m).ok()?,
        i8::try_from(d).ok()?,
        i8::try_from(ms_of_day / 3_600_000).ok().filter(|h| *h < 24).unwrap_or(0),
        i8::try_from(ms_of_day / 60_000 % 60).ok()?,
        i8::try_from(ms_of_day / 1000 % 60).ok()?,
        i32::try_from(ms_of_day % 1000 * 1_000_000).ok()?,
    )
    .ok()?;
    let at = time.to_zoned(TimeZone::system()).ok()?.timestamp().as_millisecond();
    // 24:00 is the start of the next day.
    Some(if ms_of_day >= 86_400_000 { at + 86_400_000 } else { at })
}

fn civil_of(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let from_march = (5 * day_of_year + 2) / 153;
    let month = if from_march < 10 { from_march + 3 } else { from_march - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day_of_year - (153 * from_march + 2) / 5 + 1)
}

static ISO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]+))?)?\s*(Z|z|[+-][0-9]{2}(?::?[0-9]{2})?)?)?$")
        .expect("a fixed pattern")
});

fn offset_ms(zone: &str) -> Option<i64> {
    if zone.eq_ignore_ascii_case("z") || zone.eq_ignore_ascii_case("utc") || zone.eq_ignore_ascii_case("gmt") {
        return Some(0);
    }
    let sign = if zone.starts_with('-') { -1 } else { 1 };
    let digits: String = zone.chars().skip(1).filter(char::is_ascii_digit).collect();
    let (hours, minutes) = match digits.len() {
        2 => (digits.parse::<i64>().ok()?, 0),
        4 => (digits[..2].parse::<i64>().ok()?, digits[2..].parse::<i64>().ok()?),
        _ => return None,
    };
    (minutes < 60).then_some(sign * (hours * 60 + minutes) * 60_000)
}

fn iso(text: &str) -> Option<i64> {
    let found = ISO.captures(text)?;
    let num = |at: usize| found.get(at).and_then(|part| part.as_str().parse::<i64>().ok());
    let year = num(1)?;
    if found[1].starts_with("-000000") {
        return None;
    }
    let (month, day) = (num(2).unwrap_or(1), num(3).unwrap_or(1));
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let Some(hour) = num(4) else { return Some(days(year, month, day) * 86_400_000) };
    let (minute, second) = (num(5)?, num(6).unwrap_or(0));
    let fraction = found.get(7).map_or(0, |part| format!("{:0<3}", &part.as_str()[..part.as_str().len().min(3)]).parse::<i64>().unwrap_or(0));
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, fraction) != (0, 0, 0)) {
        return None;
    }
    let of_day = ((hour * 60 + minute) * 60 + second) * 1000 + fraction;
    match found.get(8) {
        Some(zone) => Some(days(year, month, day) * 86_400_000 + of_day - offset_ms(zone.as_str())?),
        None => local(year, month, day, of_day),
    }
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

fn legacy(text: &str) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    let mut month = None;
    let mut numbers: Vec<i64> = Vec::new();
    let mut clock: Option<(i64, i64, i64)> = None;
    let mut zone: Option<i64> = None;
    let mut meridiem: Option<bool> = None;
    let mut slashed: Option<Vec<i64>> = None;
    for token in lower.split(|c: char| js::is_space(c) || c == ',').filter(|token| !token.is_empty()) {
        if let Some((a, rest)) = token.split_once(':') {
            let mut parts = rest.split(':');
            let minute = parts.next()?.parse::<i64>().ok()?;
            let second = parts.next().map_or(Some(0), |second| second.split('.').next()?.parse::<i64>().ok())?;
            clock = Some((a.parse::<i64>().ok()?, minute, second));
        } else if token.contains('/') {
            slashed = Some(token.split('/').map(|part| part.parse::<i64>().ok()).collect::<Option<Vec<_>>>()?);
        } else if matches!(token, "am" | "pm") {
            meridiem = Some(token == "pm");
        } else if matches!(token, "z" | "utc" | "gmt") {
            zone = Some(0);
        } else if (token.starts_with('+') || token.starts_with('-')) && token.len() > 1 && token[1..].chars().all(|c| c.is_ascii_digit()) && clock.is_some() {
            zone = Some(offset_ms(token)?);
        } else if let Some(zone_text) = token.strip_prefix("gmt").or_else(|| token.strip_prefix("utc")).filter(|rest| !rest.is_empty()) {
            zone = Some(offset_ms(zone_text)?);
        } else if token.chars().all(|c| c.is_ascii_digit()) {
            numbers.push(token.parse().ok()?);
        } else if token.len() >= 3 && token.chars().all(|c| c.is_ascii_alphabetic()) {
            if let Some(at) = MONTHS.iter().position(|name| {
                token.starts_with(name)
                    && "january february march april may june july august september october november december".split(' ').any(|full| full.starts_with(token))
            }) {
                month = Some(at as i64 + 1);
            } else if !WEEKDAYS.iter().any(|name| token.starts_with(name)) {
                return None;
            }
        } else {
            return None;
        }
    }
    let (year, month, day) = if let Some(parts) = slashed {
        if !numbers.is_empty() || parts.len() != 3 {
            return None;
        }
        if parts[0] > 31 { (parts[0], parts[1], parts[2]) } else { (parts[2], parts[0], parts[1]) }
    } else {
        let month = month?;
        if numbers.len() != 2 {
            return None;
        }
        if numbers[0] > 31 { (numbers[0], month, numbers[1]) } else { (numbers[1], month, numbers[0]) }
    };
    let year = if (0..50).contains(&year) {
        year + 2000
    } else if (50..100).contains(&year) {
        year + 1900
    } else {
        year
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut hour, minute, second) = clock.unwrap_or((0, 0, 0));
    if let Some(pm) = meridiem {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12 + if pm { 12 } else { 0 };
    }
    if hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let of_day = ((hour * 60 + minute) * 60 + second) * 1000;
    match zone {
        Some(offset) => Some(days(year, month, day) * 86_400_000 + of_day - offset),
        None => local(year, month, day, of_day),
    }
}

/// `Date.parse(text)`: milliseconds since 1970, or nothing when the text is no date.
pub fn parse(text: &str) -> Option<i64> {
    let text = js::trim(text);
    iso(text).or_else(|| legacy(text))
}

/// `new Date(ms).toISOString()`.
pub fn iso_string(ms: i64) -> String {
    bk_base::time::iso(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zone_written_with_another_dash_does_not_end_the_program() {
        for text in ["Dec 25, 2024 10:00 gmt\u{2212}5", "Dec 25, 2024 10:00 utc\u{2013}0500", "Dec 25, 2024 10:00 gmt\u{1f331}"] {
            let _ = parse(text);
        }
        assert!(parse("Dec 25, 2024 10:00 gmt-0500").is_some());
    }
}
