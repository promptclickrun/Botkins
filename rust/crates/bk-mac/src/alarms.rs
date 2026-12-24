//! Alarms on a paired phone, as the phone and the Link both know them
//! (`desktop/desktop/link/phone-alarms.mjs`). An alarm is never read in the computer's own zone.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json};
use regex::Regex;
use sha2::{Digest, Sha256};

/// What a phone names when it can keep alarms.
pub const ALARM_CAPABILITY: &str = "phone-alarms-v1";
/// The longest title, in UTF-16 units.
pub const ALARM_TITLE_MAX: usize = 120;

/// The id of an alarm, a version-8 UUID of what it is: the phone and the Link each work it out, so
/// a retry is the same alarm even with a new ask id or another offset.
pub fn alarm_id(device_id: &Value, title: &Value, at: &Value) -> String {
    let digest = Sha256::digest(js::stringify(&json!(["botkins.alarm.v1", device_id, title, at])).as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

static TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9])(?:\.([0-9]{1,3}))?)?(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))$")
        .expect("a fixed pattern")
});

/// The days from 1970-01-01 to a date, when that date exists (February 30 does not).
fn days_of(year: i64, month: i64, day: i64) -> Option<i64> {
    let lengths = [31, if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&month) || day < 1 || day > lengths[usize::try_from(month - 1).ok()?] {
        return None;
    }
    let shifted_year = if month <= 2 { year - 1 } else { year };
    let era = shifted_year.div_euclid(400);
    let year_of_era = shifted_year.rem_euclid(400);
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some(era * 146_097 + day_of_era - 719_468)
}

/// The instant of a date and time that has Z or an offset, in milliseconds since 1970. Nothing for
/// anything else, and for a day that isn't there.
pub fn alarm_time(value: &Value) -> Option<i64> {
    let found = TIME.captures(value.as_str()?)?;
    let number = |at: usize| found.get(at).and_then(|part| part.as_str().parse::<i64>().ok());
    // Date.parse takes February 30 for March 2: the day has to be there.
    let days = days_of(number(1)?, number(2)?, number(3)?)?;
    let fraction = found.get(7).map_or(0, |part| format!("{:0<3}", part.as_str()).parse::<i64>().unwrap_or(0));
    let local = days * 86_400_000 + number(4)? * 3_600_000 + number(5)? * 60_000 + number(6).unwrap_or(0) * 1000 + fraction;
    let zone = found.get(8).map_or("Z", |part| part.as_str());
    let offset = if zone == "Z" {
        0
    } else {
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        sign * (zone[1..3].parse::<i64>().ok()? * 60 + zone[4..6].parse::<i64>().ok()?) * 60_000
    };
    Some(local - offset)
}

/// Whether a value is the id of an alarm.
pub fn is_alarm_id(id: &Value) -> bool {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$").expect("a fixed pattern"));
    id.as_str().is_some_and(|id| ID.is_match(id))
}

/// Whether a value is an alarm as a phone lists it: `{ id, title, at }`.
pub fn is_phone_alarm(value: &Value) -> bool {
    let at = value.at("at").as_f64();
    is_alarm_id(value.at("id"))
        && value.text("title").is_some_and(|title| !js::trim(title).is_empty() && js::len(title) <= ALARM_TITLE_MAX)
        && at.is_some_and(|at| at.fract() == 0.0 && at.abs() <= 9_007_199_254_740_991.0 && at > 0.0 && at <= 8.64e15)
}
