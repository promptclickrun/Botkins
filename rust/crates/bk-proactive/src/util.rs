//! Small helpers the parts of this crate share: JavaScript's text rules for a few things the JSON types don't have.

use bk_base::{Json, Value, js};

/// A short fingerprint of a text: the first 20 hex digits of its SHA-256. It names things that must stay the same
/// while the thing does, so the app and the host agree on it.
pub fn digest(text: &str) -> String {
    bk_memory::guard::sha256_hex(text).chars().take(20).collect()
}

/// The field when it is an object's. Anything else (text, a list, null) has no fields.
pub fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|fields| fields.get(key))
}

/// `value?.key`, with null where it isn't there.
pub fn at<'a>(value: &'a Value, key: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    field(value, key).unwrap_or(&NULL)
}

/// The first of these that is neither null nor missing (`a ?? b ?? c`).
pub fn first<'a>(values: impl IntoIterator<Item = Option<&'a Value>>) -> Option<&'a Value> {
    values.into_iter().flatten().find(|value| !value.is_null())
}

/// `Number.isFinite(value)` for a JSON value.
pub fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// `JSON.stringify` of a list of values, as the app writes it.
pub fn stringify(values: &[Value]) -> String {
    js::stringify(&Value::Array(values.to_vec()))
}

/// The text of a value that `typeof value === "string"` accepts, trimmed, when it has something in it.
pub fn filled_text(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !js::trim(text).is_empty())
}

/// An object's own keys, in order.
pub fn keys(value: &Value) -> Vec<&str> {
    value.as_object().map(|fields| fields.keys().map(String::as_str).collect()).unwrap_or_default()
}

/// A list's items, or none when it is no list.
pub fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `value ?? fallback` for a missing field.
pub fn or_null(value: Option<&Value>) -> Value {
    value.cloned().unwrap_or(Value::Null)
}

/// Whether a field is there with a value that counts as "defined" in JavaScript (null is defined).
pub fn defined(value: &Value, key: &str) -> bool {
    value.has(key)
}

/// A boxed future, the way this crate's traits give back work that waits.
pub type Fut<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// JavaScript's `a === b` for two JSON values: numbers by value (1 and 1.0 are the same), the rest by content.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// `a === b` where either may be missing (undefined). Two missing values are the same.
pub fn same_opt(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => same(a, b),
        _ => false,
    }
}

/// A list with its repeated values dropped, first of each kept (`[...new Set(list)]`).
pub fn unique(values: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for value in values {
        if !out.iter().any(|seen| same(seen, &value)) {
            out.push(value);
        }
    }
    out
}

/// A whole number as the app writes it, or a fraction.
pub fn num(value: f64) -> Value {
    bk_base::json::number(value)
}

/// Whether a value is a JavaScript object that is not null, including a list.
pub fn is_object_like(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// `Date.parse(text)` for the ISO forms: `YYYY-MM-DD` (UTC) or with a time (`HH:mm`, seconds and a fraction optional)
/// and a zone `Z` or `±HH:mm`; years may be written with six digits and a sign. A time without a zone is local,
/// which [`bk_base::time::parse`] knows. Anything else is not a date here.
pub fn date_parse(text: &str) -> Option<i64> {
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^([+-]\d{6}|\d{4})(?:-(\d\d)(?:-(\d\d))?)?(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|[+-]\d\d:\d\d)?)?$").expect("a fixed pattern")
    });
    let Some(found) = ISO.captures(text) else { return bk_base::time::parse(text) };
    let number = |at: usize| found.get(at).and_then(|part| part.as_str().parse::<i64>().ok());
    let year_text = found.get(1)?.as_str();
    if year_text == "-000000" {
        return None;
    }
    let (year, month, day) = (year_text.parse::<i64>().ok()?, number(2).unwrap_or(1), number(3).unwrap_or(1));
    let (hour, minute, second) = (number(4).unwrap_or(0), number(5).unwrap_or(0), number(6).unwrap_or(0));
    let milli = found.get(7).map_or(0, |part| format!("{:0<3}", part.as_str())[..3].parse::<i64>().unwrap_or(0));
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let longest = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    let end_of_day = hour == 24 && minute == 0 && second == 0 && milli == 0;
    if !(1..=12).contains(&month) || !(1..=longest).contains(&day) || (hour > 23 && !end_of_day) || minute > 59 || second > 59 {
        return None;
    }
    if found.get(4).is_some() && found.get(8).is_none() {
        return bk_base::time::parse(text);
    }
    // Howard Hinnant's `days_from_civil`.
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    let zone = found.get(8).map_or(0, |part| match part.as_str() {
        "Z" => 0,
        offset => {
            let sign = if offset.starts_with('-') { -1 } else { 1 };
            sign * (offset[1..3].parse::<i64>().unwrap_or(0) * 60 + offset[4..6].parse::<i64>().unwrap_or(0))
        }
    });
    let at = ((days * 24 + hour) * 60 + minute - zone) * 60_000 + second * 1000 + milli;
    (at.abs() <= 8_640_000_000_000_000).then_some(at)
}

/// The instant a wall-clock date (`2026-11-18`) and time (`HH:mm`) occur in a zone: none for a date that does not exist, a time
/// that is no time or a zone that is not known. A time a daylight saving change skipped lands just after the gap.
pub fn zoned_time(date: &str, time: &str, zone: &str) -> Option<i64> {
    let digits = |text: &str, size: usize| text.len() == size && text.bytes().all(|byte| byte.is_ascii_digit());
    let mut day = date.split('-');
    let (year, month, of) = (day.next()?, day.next()?, day.next()?);
    if day.next().is_some() || !digits(year, 4) || !digits(month, 2) || !digits(of, 2) {
        return None;
    }
    let (hour, minute) = time.split_once(':')?;
    if !(1..=2).contains(&hour.len()) || !digits(minute, 2) || !hour.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let civil = jiff::civil::DateTime::new(year.parse().ok()?, month.parse().ok()?, of.parse().ok()?, hour.parse().ok()?, minute.parse().ok()?, 0, 0).ok()?;
    Some(civil.to_zoned(bk_base::time::zone(zone)?).ok()?.timestamp().as_millisecond())
}

/// The first line with words in a text, without the marks that start a Markdown line, cut to `max` units with an ellipsis.
pub fn first_line(text: &str, max: usize) -> String {
    use bk_base::js;
    let line = text
        .split('\n')
        .map(|line| js::trim(line.trim_start_matches(|ch: char| matches!(ch, '#' | '>' | '*' | '-' | '`') || js::is_space(ch))).to_owned())
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    if js::len(&line) > max { format!("{}…", js::head(&line, max.saturating_sub(1))) } else { line }
}
