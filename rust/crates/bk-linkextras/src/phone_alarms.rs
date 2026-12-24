//! What an alarm on a phone is, shared by the phone and the link: its id, its time and its title. It
//! follows `mobile/link-host/phone-alarms.mjs`. An alarm is never read in the computer's local zone.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use regex::Regex;
use sha2::{Digest, Sha256};

/// What a phone that can set alarms names.
pub const ALARM_CAPABILITY: &str = "phone-alarms-v1";
/// The most characters (UTF-16 units) an alarm's title may have.
pub const ALARM_TITLE_MAX: usize = 120;

static TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9])(?:\.([0-9]{1,3}))?)?(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))$").expect("a fixed pattern")
});
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$").expect("a fixed pattern"));

/// A UUIDv8 the phone and the link make alike for the same alarm, so a retry is known with a new ask id or
/// a new UTC offset.
pub fn alarm_id(device_id: &str, title: &str, at: i64) -> String {
    let text = js::stringify(&bk_base::json!(["botkins.alarm.v1", device_id, title, at]));
    let digest = Sha256::digest(text.as_bytes());
    let mut bytes: [u8; 16] = digest[..16].try_into().expect("16 of 32 bytes");
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// Days from 1970-01-01 to a civil date (proleptic Gregorian).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn days_in(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// An ISO date and time with `Z` or an explicit offset, in milliseconds since 1970, or nothing. A day that
/// doesn't exist (February 30) is refused, where `Date.parse` would move it to March.
pub fn alarm_time(value: &Value) -> Option<i64> {
    let caps = TIME.captures(value.as_str()?)?;
    let number = |at: usize| caps.get(at).map_or(0, |found| found.as_str().parse::<i64>().unwrap_or(0));
    let (year, month, day) = (number(1), number(2), number(3));
    if !(1..=12).contains(&month) || day < 1 || day > days_in(year, month) {
        return None;
    }
    let millis = caps.get(7).map_or(0, |found| format!("{:0<3}", found.as_str()).parse::<i64>().unwrap_or(0));
    let zone = caps.get(8).map_or("Z", |found| found.as_str());
    let offset = if zone == "Z" {
        0
    } else {
        (if zone.starts_with('-') { -1 } else { 1 }) * (zone[1..3].parse::<i64>().unwrap_or(0) * 60 + zone[4..6].parse::<i64>().unwrap_or(0))
    };
    let seconds = days_from_civil(year, month, day) * 86_400 + number(4) * 3600 + number(5) * 60 + number(6) - offset * 60;
    Some(seconds * 1000 + millis)
}

/// Whether text is an alarm id (any case).
pub fn is_alarm_id(id: &Value) -> bool {
    id.as_str().is_some_and(|id| ID.is_match(id))
}

/// Whether a phone's alarm is well formed: `{ id, title, at }` with `at` in milliseconds.
pub fn is_phone_alarm(value: &Value) -> bool {
    let title = value.at("title").as_str();
    let at = value.at("at").as_f64();
    is_alarm_id(value.at("id"))
        && title.is_some_and(|title| !js::trim(title).is_empty() && js::len(title) <= ALARM_TITLE_MAX)
        && at.is_some_and(|at| at.fract() == 0.0 && at > 0.0 && at <= 8.64e15)
}
