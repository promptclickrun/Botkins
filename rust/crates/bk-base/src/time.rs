//! Times: milliseconds since 1970, as everything the app keeps has them.

use std::{
    cell::Cell,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

use jiff::{
    Timestamp, Zoned,
    tz::{TimeZone, TimeZoneDatabase},
};

thread_local! {
    static HELD: Cell<Option<i64>> = const { Cell::new(None) };
}

/// Now, in milliseconds since 1970.
pub fn now_ms() -> i64 {
    HELD.get().unwrap_or_else(|| SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(i64::MAX)) + shift())
}

/// A debug build can be run at another hour of another day: `BOTKINS_CLOCK_OFFSET_MS`.
#[cfg(debug_assertions)]
fn shift() -> i64 {
    static SHIFT: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *SHIFT.get_or_init(|| std::env::var("BOTKINS_CLOCK_OFFSET_MS").ok().and_then(|text| text.parse().ok()).unwrap_or(0))
}
#[cfg(not(debug_assertions))]
const fn shift() -> i64 {
    0
}

/// For tests: holds the clock of this thread at `now` while `work` runs.
pub fn with_now<T>(now: i64, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<i64>);
    impl Drop for Restore {
        fn drop(&mut self) {
            HELD.set(self.0);
        }
    }
    let _restore = Restore(HELD.replace(Some(now)));
    work()
}

/// `new Date(ms).toISOString()`: "2026-12-21T20:41:55.193Z".
pub fn iso(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let (year, month, day) = civil(days);
    let year = if (0..=9999).contains(&year) { format!("{year:04}") } else { format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs()) };
    format!("{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

/// The date that many days after 1970-01-01 (Howard Hinnant's `civil_from_days`).
fn civil(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let from_march = (5 * day_of_year + 2) / 153;
    let month = if from_march < 10 { from_march + 3 } else { from_march - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day_of_year - (153 * from_march + 2) / 5 + 1)
}

/// `Date.parse(text)` for the ISO forms the app writes: with or without a time, and with or without
/// a zone (a time without one is local, a date alone is UTC).
pub fn parse(text: &str) -> Option<i64> {
    if let Ok(at) = text.parse::<Timestamp>() {
        return Some(at.as_millisecond());
    }
    if text.len() == 10 {
        let date: jiff::civil::Date = text.parse().ok()?;
        return Some(date.to_zoned(TimeZone::UTC).ok()?.timestamp().as_millisecond());
    }
    let local: jiff::civil::DateTime = text.parse().ok()?;
    Some(local.to_zoned(TimeZone::system()).ok()?.timestamp().as_millisecond())
}

/// This computer's time zone, by its IANA name.
pub fn local_zone() -> String {
    zone_name(TimeZone::system().iana_name()).to_owned()
}

/// A server's clock has UTC under any of its names (Debian and Ubuntu call it "Etc/UTC"). People see it as "UTC".
fn zone_name(name: Option<&str>) -> &str {
    match name.unwrap_or_default() {
        "" | "GMT" | "GMT0" | "Greenwich" | "UCT" | "Universal" | "Zulu" => "UTC",
        "Etc/UTC" | "Etc/UCT" | "Etc/Universal" | "Etc/Zulu" | "Etc/GMT" | "Etc/GMT0" | "Etc/GMT+0" | "Etc/GMT-0" | "Etc/Greenwich" => "UTC",
        name => name,
    }
}

/// The zone of a name, or nothing when there is none. Some Linux systems have the older names, such as "US/Pacific", in a
/// package of their own, and some have no zones at all: those come from the copy in this program.
pub fn zone(name: &str) -> Option<TimeZone> {
    static OWN: LazyLock<TimeZoneDatabase> = LazyLock::new(TimeZoneDatabase::bundled);
    TimeZone::get(name).or_else(|_| OWN.get(name)).ok()
}

/// A moment in a zone. An unknown zone is this computer's.
pub fn in_zone(ms: i64, name: Option<&str>) -> Zoned {
    let zone = name.and_then(zone).unwrap_or_else(TimeZone::system);
    Timestamp::from_millisecond(ms).unwrap_or(Timestamp::UNIX_EPOCH).to_zoned(zone)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_on_utc_calls_it_utc_whatever_its_system_calls_it() {
        for name in [None, Some("UTC"), Some("Etc/UTC"), Some("Etc/GMT"), Some("Zulu"), Some("GMT")] {
            assert_eq!(zone_name(name), "UTC", "{name:?}");
        }
        for name in ["Europe/London", "America/Chicago", "Etc/GMT+5"] {
            assert_eq!(zone_name(Some(name)), name);
        }
    }

    #[test]
    fn a_zone_this_system_does_not_have_comes_with_the_program() {
        let own = TimeZoneDatabase::bundled();
        for name in ["US/Pacific", "Africa/Asmera", "EST5EDT", "America/Chicago"] {
            assert!(own.get(name).is_ok() && zone(name).is_some(), "{name}");
        }
        assert!(zone("Mars/Olympus").is_none());
    }
}
