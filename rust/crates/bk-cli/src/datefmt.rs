//! Dates and times as `toLocaleString` writes them for the US English locale, in this computer's time zone. The text
//! of a time for a person; a script reads `--json`.

use bk_base::time::in_zone;
use jiff::Zoned;

fn zoned(ms: i64) -> Zoned {
    in_zone(ms, None)
}

fn clock(at: &Zoned) -> String {
    let hour = at.hour();
    let twelve = if hour % 12 == 0 { 12 } else { hour % 12 };
    format!("{twelve}:{:02}:{:02} {}", at.minute(), at.second(), if hour < 12 { "AM" } else { "PM" })
}

/// `new Date(ms).toLocaleTimeString()`: "3:04:05 PM".
pub fn time(ms: Option<i64>) -> String {
    ms.map_or_else(|| "Invalid Date".to_owned(), |ms| clock(&zoned(ms)))
}

/// `new Date(ms).toLocaleString()`: "12/21/2026, 3:04:05 PM".
pub fn date_time(ms: Option<i64>) -> String {
    ms.map_or_else(
        || "Invalid Date".to_owned(),
        |ms| {
            let at = zoned(ms);
            format!("{}/{}/{}, {}", at.month(), at.day(), at.year(), clock(&at))
        },
    )
}

/// The milliseconds a JSON value names as a date (`new Date(value)`), when it names one.
pub fn millis(value: Option<&bk_base::Value>) -> Option<i64> {
    match value {
        Some(bk_base::Value::Number(number)) => number.as_f64().filter(|n| n.is_finite() && n.abs() <= 8.64e15).map(|n| n as i64),
        Some(bk_base::Value::String(text)) => bk_base::time::parse(text),
        _ => None,
    }
}

/// Zones that US English names with an abbreviation of their own (EST, PDT, HST…). Every other zone is written as an
/// offset from GMT, as `Intl.DateTimeFormat` does.
fn named_in_us(zone: &str) -> bool {
    const NAMED: &[&str] = &[
        "America/New_York",
        "America/Detroit",
        "America/Toronto",
        "America/Nassau",
        "America/Indiana/",
        "America/Kentucky/",
        "America/Indianapolis",
        "America/Louisville",
        "America/Montreal",
        "America/Iqaluit",
        "America/Nipigon",
        "America/Thunder_Bay",
        "America/Chicago",
        "America/Winnipeg",
        "America/Menominee",
        "America/North_Dakota/",
        "America/Matamoros",
        "America/Rainy_River",
        "America/Rankin_Inlet",
        "America/Resolute",
        "America/Denver",
        "America/Boise",
        "America/Edmonton",
        "America/Phoenix",
        "America/Yellowknife",
        "America/Cambridge_Bay",
        "America/Inuvik",
        "America/Ciudad_Juarez",
        "America/Shiprock",
        "America/Los_Angeles",
        "America/Vancouver",
        "America/Tijuana",
        "America/Ensenada",
        "America/Santa_Isabel",
        "America/Anchorage",
        "America/Juneau",
        "America/Sitka",
        "America/Nome",
        "America/Yakutat",
        "America/Metlakatla",
        "America/Adak",
        "America/Atka",
        "Pacific/Honolulu",
        "Pacific/Johnston",
        "America/Halifax",
        "America/Glace_Bay",
        "America/Moncton",
        "America/Goose_Bay",
        "America/Puerto_Rico",
        "America/Thule",
        "Atlantic/Bermuda",
        "US/",
        "Canada/Eastern",
        "Canada/Central",
        "Canada/Mountain",
        "Canada/Pacific",
        "Canada/Atlantic",
        "EST5EDT",
        "CST6CDT",
        "MST7MDT",
        "PST8PDT",
        "EST",
        "MST",
        "HST",
    ];
    NAMED.iter().any(|name| if name.ends_with('/') { zone.starts_with(name) } else { zone == *name })
}

/// Zones whose winter time US English calls "GMT" (the Greenwich metazone).
fn greenwich(zone: &str) -> bool {
    const ZONES: &[&str] = &[
        "Europe/London",
        "Europe/Belfast",
        "Europe/Dublin",
        "Europe/Jersey",
        "Europe/Guernsey",
        "Europe/Isle_of_Man",
        "GB",
        "GB-Eire",
        "Eire",
        "Atlantic/Reykjavik",
        "Iceland",
        "Atlantic/St_Helena",
        "America/Danmarkshavn",
        "Etc/GMT",
        "GMT",
        "Etc/Greenwich",
        "Greenwich",
        "Etc/GMT0",
        "Etc/GMT+0",
        "Etc/GMT-0",
        "GMT0",
        "GMT+0",
        "GMT-0",
        "Africa/Abidjan",
        "Africa/Accra",
        "Africa/Dakar",
        "Africa/Bamako",
        "Africa/Freetown",
    ];
    const MORE: &[&str] = &[
        "Africa/Banjul",
        "Africa/Bissau",
        "Africa/Conakry",
        "Africa/Lome",
        "Africa/Monrovia",
        "Africa/Nouakchott",
        "Africa/Ouagadougou",
        "Africa/Sao_Tome",
        "Africa/Timbuktu",
        "Africa/Freetown",
    ];
    ZONES.contains(&zone) || MORE.contains(&zone)
}

/// `new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric",
/// minute: "2-digit", timeZoneName: "short" }).format(time)`: "Wed, Nov 18, 2026, 11:06 AM UTC". A time or zone it cannot
/// use gives the time as it was written, as the command does when `Intl` throws.
pub fn at(time: Option<&bk_base::Value>, zone: Option<&bk_base::Value>) -> String {
    use jiff::{Timestamp, tz::TimeZone};
    const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let raw = || crate::jsv::show(time);
    let Some(ms) = millis(time) else { return raw() };
    let zone_name = match zone {
        None => None,
        Some(bk_base::Value::String(name)) => Some(name.as_str()),
        Some(_) => return raw(),
    };
    let tz = match zone_name {
        None => TimeZone::system(),
        Some(name) => match bk_base::time::zone(name) {
            Some(tz) => tz,
            None => return raw(),
        },
    };
    let Ok(stamp) = Timestamp::from_millisecond(ms) else { return raw() };
    let at = stamp.to_zoned(tz.clone());
    let name = zone_name.map(str::to_owned).or_else(|| tz.iana_name().map(str::to_owned)).unwrap_or_else(|| "UTC".to_owned());
    let info = tz.to_offset_info(stamp);
    let seconds = info.offset().seconds();
    let label = if ["UTC", "Etc/UTC", "Etc/UCT", "UCT", "Etc/Universal", "Universal", "Etc/Zulu", "Zulu"].contains(&name.as_str()) {
        "UTC".to_owned()
    } else if named_in_us(&name) {
        info.abbreviation().to_owned()
    } else if seconds == 0 && greenwich(&name) {
        "GMT".to_owned()
    } else if seconds == 0 {
        "GMT+0".to_owned()
    } else {
        let (hours, minutes) = (seconds.abs() / 3600, seconds.abs() % 3600 / 60);
        format!("GMT{}{hours}{}", if seconds < 0 { '-' } else { '+' }, if minutes == 0 { String::new() } else { format!(":{minutes:02}") })
    };
    let weekday = DAYS[usize::try_from(at.weekday().to_monday_zero_offset()).unwrap_or(0).min(6)];
    let month = MONTHS[usize::try_from(at.month()).unwrap_or(1).clamp(1, 12) - 1];
    let hour = at.hour();
    let twelve = if hour % 12 == 0 { 12 } else { hour % 12 };
    format!("{weekday}, {month} {}, {}, {twelve}:{:02} {} {label}", at.day(), at.year(), at.minute(), if hour < 12 { "AM" } else { "PM" })
}

/// `new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(time)`:
/// "Wed 11:06". A zone or time that `Intl` refuses is its `RangeError`, in its words.
pub fn weekday_clock(time: Option<&bk_base::Value>, zone: Option<&bk_base::Value>) -> Result<String, String> {
    use jiff::{Timestamp, tz::TimeZone};
    const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    let tz = match zone {
        None => TimeZone::system(),
        Some(bk_base::Value::String(name)) => bk_base::time::zone(name).ok_or_else(|| format!("Invalid time zone specified: {name}"))?,
        Some(other) => return Err(format!("Invalid time zone specified: {}", bk_base::js::string(other))),
    };
    let number = crate::jsv::number(time);
    let stamp =
        (number.is_finite() && number.abs() <= 8.64e15).then(|| Timestamp::from_millisecond(number as i64).ok()).flatten().ok_or("Invalid time value")?;
    let at = stamp.to_zoned(tz);
    let weekday = DAYS[usize::try_from(at.weekday().to_monday_zero_offset()).unwrap_or(0).min(6)];
    Ok(format!("{weekday} {:02}:{:02}", at.hour(), at.minute()))
}

/// `new Date(value).toLocaleString()` for a value of the service: a missing value is "Invalid Date", `null` is the epoch.
pub fn date_time_of(value: Option<&bk_base::Value>) -> String {
    match value {
        Some(bk_base::Value::Null) => date_time(Some(0)),
        other => date_time(millis(other)),
    }
}
