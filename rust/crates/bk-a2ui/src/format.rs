//! Numbers, money and dates as a card's `formatNumber`, `formatCurrency` and `formatDate` write them,
//! in the US English the host's JavaScript uses by default. Follows `a2ui.mjs` (`formatDateTR35`
//! and the `Intl.NumberFormat` calls in `evaluateFunctionCall`).

use std::cell::RefCell;
use std::sync::LazyLock;

use bk_base::js;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use regex::Regex;
use serde_json::Value;

thread_local! {
    static ZONE: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// For tests: runs `work` with dates read in the time zone `name` instead of this computer's.
pub fn with_time_zone<T>(name: &str, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ZONE.with(|held| *held.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(ZONE.with(|held| held.borrow_mut().replace(name.to_owned())));
    work()
}

fn zone() -> TimeZone {
    ZONE.with(|held| held.borrow().as_deref().and_then(bk_base::time::zone)).unwrap_or_else(TimeZone::system)
}

/// The digits of a number rounded to `max` decimals, a half going up, on the shortest decimal that
/// reads back as the number (as `Intl` does). Gives the whole part and exactly `max` decimals.
fn rounded(abs: f64, max: usize) -> (String, String) {
    let shown = format!("{abs}");
    let (whole, fraction) = shown.split_once('.').unwrap_or((&shown, ""));
    let mut kept: Vec<u8> = whole.bytes().chain(fraction.bytes().take(max)).collect();
    while kept.len() < whole.len() + max {
        kept.push(b'0');
    }
    if fraction.as_bytes().get(max).is_some_and(|digit| *digit >= b'5') {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            if kept[at] == b'9' {
                kept[at] = b'0';
            } else {
                kept[at] += 1;
                break;
            }
        }
    }
    let split = kept.len() - max;
    let text = String::from_utf8(kept).unwrap_or_default();
    (text[..split].to_owned(), text[split..].to_owned())
}

fn group(whole: &str) -> String {
    let mut out = String::new();
    for (at, digit) in whole.chars().enumerate() {
        if at > 0 && (whole.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// A finite number with between `min` and `max` decimals, in groups of three if asked.
fn decimal(value: f64, min: usize, max: usize, grouping: bool) -> String {
    let (whole, fraction) = rounded(value.abs(), max);
    let mut fraction = fraction;
    while fraction.len() > min && fraction.ends_with('0') {
        fraction.pop();
    }
    let whole = if grouping { group(&whole) } else { whole };
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if fraction.is_empty() { format!("{sign}{whole}") } else { format!("{sign}{whole}.{fraction}") }
}

/// The decimals asked for, when they are a whole number from 0 to 20.
fn fixed_decimals(decimals: Option<f64>) -> Option<usize> {
    decimals.filter(|decimals| decimals.fract() == 0.0 && (0.0..=20.0).contains(decimals)).map(|decimals| decimals as usize)
}

/// `new Intl.NumberFormat(undefined, {useGrouping, minimumFractionDigits, maximumFractionDigits}).format(value)`.
pub fn format_decimal(value: f64, decimals: Option<f64>, grouping: bool) -> String {
    match fixed_decimals(decimals) {
        Some(digits) => decimal(value, digits, digits, grouping),
        None => decimal(value, 0, 3, grouping),
    }
}

/// Currencies with no minor unit.
const NO_DECIMALS: &[&str] = &[
    "JPY", "KRW", "VND", "CLP", "HUF", "IDR", "COP", "XAF", "XOF", "XPF", "ISK", "UGX", "PYG", "RWF", "DJF", "GNF", "KMF", "BIF", "VUV", "LAK", "LBP", "MGA",
    "MMK", "IQD", "KPW",
];
/// Currencies with three decimals.
const THREE_DECIMALS: &[&str] = &["BHD", "JOD", "KWD", "LYD", "OMR", "TND"];

fn symbol(code: &str) -> Option<&'static str> {
    Some(match code {
        "USD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "JPY" => "¥",
        "CNY" => "CN¥",
        "INR" => "₹",
        "KRW" => "₩",
        "CAD" => "CA$",
        "AUD" => "A$",
        "MXN" => "MX$",
        "BRL" => "R$",
        "NZD" => "NZ$",
        "HKD" => "HK$",
        "TWD" => "NT$",
        "ILS" => "₪",
        "VND" => "₫",
        "PHP" => "₱",
        "XAF" => "FCFA\u{a0}",
        "XOF" => "F\u{a0}CFA\u{a0}",
        "XCD" => "EC$",
        "XPF" => "CFPF\u{a0}",
        _ => return None,
    })
}

/// `new Intl.NumberFormat(undefined, {style: "currency", currency, ...}).format(value)`, or
/// `"CODE value"` when the code is no currency code. Currencies the table doesn't know show their code.
pub fn format_currency(value: f64, currency: &str, decimals: Option<f64>, grouping: bool) -> String {
    if currency.len() != 3 || !currency.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return format!("{currency} {}", js::number(value));
    }
    let digits = fixed_decimals(decimals).unwrap_or(if NO_DECIMALS.contains(&currency) {
        0
    } else if THREE_DECIMALS.contains(&currency) {
        3
    } else {
        2
    });
    let body = decimal(value.abs(), digits, digits, grouping);
    let sign = if value.is_sign_negative() { "-" } else { "" };
    match symbol(currency) {
        Some(symbol) => format!("{sign}{symbol}{body}"),
        None => format!("{sign}{currency}\u{a0}{body}"),
    }
}

const MONTHS_SHORT: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS_SHORT: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

static TOKENS: LazyLock<Regex> = LazyLock::new(|| Regex::new("yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|E|HH|H|hh|h|mm|ss|a").expect("fixed pattern"));

fn pad(number: i64) -> String {
    format!("{number:02}")
}

/// A moment (milliseconds since 1970) as a pattern writes it, in the local time zone.
fn format_moment(ms: i64, pattern: &str) -> String {
    let Some(at) = Timestamp::from_millisecond(ms).ok().map(|at| at.to_zoned(zone())) else { return String::new() };
    let year = i64::from(at.year());
    let month = usize::try_from(at.month() - 1).unwrap_or(0);
    let hour = i64::from(at.hour());
    let twelve = if hour % 12 == 0 { 12 } else { hour % 12 };
    let weekday = usize::try_from(at.weekday().to_sunday_zero_offset()).unwrap_or(0);
    TOKENS
        .replace_all(pattern, |found: &regex::Captures| match &found[0] {
            "yyyy" => year.to_string(),
            "yy" => js::tail(&year.to_string(), 2).to_owned(),
            "MMMM" => MONTHS_LONG[month].to_owned(),
            "MMM" => MONTHS_SHORT[month].to_owned(),
            "MM" => pad(month as i64 + 1),
            "M" => (month + 1).to_string(),
            "dd" => pad(i64::from(at.day())),
            "d" => at.day().to_string(),
            "EEEE" => DAYS_LONG[weekday].to_owned(),
            "E" => DAYS_SHORT[weekday].to_owned(),
            "HH" => pad(hour),
            "H" => hour.to_string(),
            "hh" => pad(twelve),
            "h" => twelve.to_string(),
            "mm" => pad(i64::from(at.minute())),
            "ss" => pad(i64::from(at.second())),
            _ => if hour < 12 { "AM" } else { "PM" }.to_owned(),
        })
        .into_owned()
}

/// `formatDateTR35(new Date(value), pattern)`: "" for anything that isn't a date.
pub fn format_date(raw: Option<&Value>, pattern: &str) -> String {
    let moment = match raw {
        Some(Value::Number(number)) => time_clip(number.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(text)) => parse_date(text),
        _ => None,
    };
    moment.map_or_else(String::new, |ms| format_moment(ms, pattern))
}

/// `new Date(number)`: whole milliseconds within 8.64e15 of 1970.
fn time_clip(value: f64) -> Option<i64> {
    (value.is_finite() && value.abs() <= 8.64e15).then(|| value.trunc() as i64)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let shifted_month = (month + 9) % 12;
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// What a parsed date had besides the day: a time and a zone.
#[derive(Default)]
struct Parts {
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    millisecond: i64,
    /// Minutes east of UTC when the text gave a zone; none for local time.
    offset: Option<i64>,
}

fn moment_of(parts: &Parts) -> Option<i64> {
    let days = days_from_civil(parts.year, parts.month, 1) + parts.day - 1;
    let utc = ((days * 24 + parts.hour) * 60 + parts.minute) * 60_000 + parts.second * 1000 + parts.millisecond;
    let moment = match parts.offset {
        Some(offset) => utc - offset * 60_000,
        None => {
            // Local time: the zone's offset at that wall-clock moment.
            let wall = Timestamp::from_millisecond(utc).ok()?.to_zoned(TimeZone::UTC).datetime();
            wall.to_zoned(zone()).ok()?.timestamp().as_millisecond()
        }
    };
    time_clip(moment as f64)
}

static ISO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4}|[+-][0-9]{6})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?)?([Zz]|[+-][0-9]{2}:?[0-9]{2})?$").expect("fixed pattern")
});

fn int(text: Option<regex::Match<'_>>) -> Option<i64> {
    text.and_then(|found| found.as_str().parse().ok())
}

fn zone_offset(text: &str) -> Option<i64> {
    if text.eq_ignore_ascii_case("Z") {
        return Some(0);
    }
    let sign = if text.starts_with('-') { -1 } else { 1 };
    let digits: String = text.chars().skip(1).filter(char::is_ascii_digit).collect();
    let (hours, minutes) = (digits.get(..2)?.parse::<i64>().ok()?, digits.get(2..4)?.parse::<i64>().ok()?);
    (hours <= 23 && minutes <= 59).then_some(sign * (hours * 60 + minutes))
}

fn parse_iso(text: &str) -> Option<i64> {
    let found = ISO.captures(text)?;
    let year_text = &found[1];
    if year_text == "-000000" {
        return None;
    }
    let mut parts = Parts { year: year_text.parse().ok()?, month: int(found.get(2)).unwrap_or(1), day: int(found.get(3)).unwrap_or(1), ..Parts::default() };
    let timed = found.get(4).is_some();
    if timed {
        parts.hour = int(found.get(4))?;
        parts.minute = int(found.get(5))?;
        parts.second = int(found.get(6)).unwrap_or(0);
        if let Some(fraction) = found.get(7) {
            parts.millisecond = format!("{:0<3}", &fraction.as_str()[..fraction.as_str().len().min(3)]).parse().ok()?;
        }
    }
    if !(1..=12).contains(&parts.month) || !(1..=31).contains(&parts.day) || parts.hour > 24 || parts.minute > 59 || parts.second > 59 {
        return None;
    }
    if parts.hour == 24 && (parts.minute, parts.second, parts.millisecond) != (0, 0, 0) {
        return None;
    }
    match found.get(8) {
        Some(zone) => parts.offset = Some(zone_offset(zone.as_str())?),
        // A date alone is UTC; a time without a zone is local.
        None if !timed && !text.contains(' ') => parts.offset = Some(0),
        None => {}
    }
    moment_of(&parts)
}

static CLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?$").expect("fixed pattern"));

fn month_number(word: &str) -> Option<i64> {
    let lower = word.to_ascii_lowercase();
    (lower.len() >= 3).then(|| MONTHS_LONG.iter().position(|name| name.to_ascii_lowercase().starts_with(&lower)).map(|at| at as i64 + 1)).flatten()
}

fn is_weekday(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    lower.len() >= 3 && DAYS_LONG.iter().any(|name| name.to_ascii_lowercase().starts_with(&lower))
}

/// The forms `Date.parse` reads besides ISO: "12/25/2024", "2024/12/25", "2024-1-2", "Dec 25, 2024",
/// "25 December 2024 3:04 PM", "Wed, 25 Dec 2024 10:00:00 GMT" and the like.
fn parse_loose(text: &str) -> Option<i64> {
    let cleaned = text.replace(',', " ");
    let mut parts = Parts { month: 0, day: 0, year: i64::MIN, ..Parts::default() };
    let mut numbers: Vec<i64> = Vec::new();
    let mut pm: Option<bool> = None;
    let mut has_time = false;
    for word in cleaned.split(js::is_space).filter(|word| !word.is_empty()) {
        let upper = word.to_ascii_uppercase();
        if let Some(found) = CLOCK.captures(word) {
            if has_time {
                return None;
            }
            has_time = true;
            parts.hour = found[1].parse().ok()?;
            parts.minute = found[2].parse().ok()?;
            parts.second = found.get(3).and_then(|second| second.as_str().parse().ok()).unwrap_or(0);
            if let Some(fraction) = found.get(4) {
                parts.millisecond = format!("{:0<3}", &fraction.as_str()[..fraction.as_str().len().min(3)]).parse().ok()?;
            }
        } else if upper == "AM" || upper == "PM" {
            pm = Some(upper == "PM");
        } else if upper == "GMT" || upper == "UTC" || upper == "Z" {
            parts.offset = Some(0);
        } else if (upper.starts_with("GMT") || upper.starts_with("UTC")) && upper.len() > 3 {
            parts.offset = Some(zone_offset(&upper[3..])?);
        } else if word.starts_with(['+', '-']) && word.len() >= 5 && word[1..].bytes().all(|byte| byte.is_ascii_digit() || byte == b':') {
            parts.offset = Some(zone_offset(word)?);
        } else if let Some(month) = month_number(word.trim_end_matches('.')) {
            if parts.month != 0 {
                return None;
            }
            parts.month = month;
        } else if is_weekday(word.trim_end_matches('.')) {
            continue;
        } else if word.contains(['/', '-']) && word.bytes().all(|byte| byte.is_ascii_digit() || byte == b'/' || byte == b'-') {
            let pieces: Vec<i64> = word.split(['/', '-']).map(|piece| piece.parse().ok()).collect::<Option<_>>()?;
            if pieces.len() != 3 {
                return None;
            }
            if word.split(['/', '-']).next().is_some_and(|first| first.len() >= 3) {
                (parts.year, parts.month, parts.day) = (pieces[0], pieces[1], pieces[2]);
            } else {
                (parts.month, parts.day, parts.year) = (pieces[0], pieces[1], pieces[2]);
            }
        } else if word.trim_end_matches(['s', 't', 'n', 'd', 'r', 'h']).bytes().all(|byte| byte.is_ascii_digit())
            && !word.is_empty()
            && word.as_bytes()[0].is_ascii_digit()
        {
            numbers.push(word.trim_end_matches(['s', 't', 'n', 'd', 'r', 'h']).parse().ok()?);
        } else {
            return None;
        }
    }
    if parts.year == i64::MIN {
        // A named month with a day and a year, in either order.
        match numbers.as_slice() {
            [day, year] if parts.month != 0 => (parts.day, parts.year) = (*day, *year),
            // One number beside a month: a year when it can't be a day, else a day of 2001.
            [number] if parts.month != 0 => (parts.day, parts.year) = if *number > 31 { (1, *number) } else { (*number, 2001) },
            _ => return None,
        }
    } else if !numbers.is_empty() {
        return None;
    }
    if parts.year < 100 && parts.year >= 0 {
        parts.year += if parts.year < 50 { 2000 } else { 1900 };
    }
    if !(1..=12).contains(&parts.month) || !(1..=31).contains(&parts.day) || parts.hour > 24 || parts.minute > 59 || parts.second > 59 {
        return None;
    }
    if let Some(pm) = pm {
        if parts.hour == 0 || parts.hour > 12 {
            return None;
        }
        parts.hour = parts.hour % 12 + if pm { 12 } else { 0 };
    }
    moment_of(&parts)
}

/// `Date.parse(text)`; none when JavaScript says NaN.
fn parse_date(text: &str) -> Option<i64> {
    let trimmed = js::trim(text);
    parse_iso(trimmed).or_else(|| parse_loose(trimmed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zone_written_with_another_dash_is_no_date() {
        for dash in ["\u{2212}", "\u{2013}"] {
            assert_eq!(
                parse_date(&format!("Dec 25, 2024 10:00 GMT{dash}0500")),
                parse_date("Dec 25, 2024 10:00 GMT+0500"),
                "read as JavaScript does, by its digits"
            );
            assert_eq!(parse_date(&format!("Dec 25, 2024 10:00 GMT{dash}5")), None);
        }
    }
}
