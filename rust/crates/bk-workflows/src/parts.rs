//! The time fields of a scheduled run.
//!
//! Follows `formatLocalParts` of desktop/desktop/workflows.mjs.

use bk_base::{Value, json, time};

const WEEKDAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/// `local_date`, `local_time`, `weekday`, `run_time` and `timezone` of a moment in a zone. A zone that doesn't exist reads as UTC.
pub fn format_local_parts(ms: i64, time_zone: Option<&str>) -> Value {
    let zone = time_zone.filter(|zone| !zone.is_empty()).map_or_else(bk_routines::cadence::local_zone, str::to_owned);
    let iso = time::iso(ms);
    if time::zone(&zone).is_none() {
        let weekday = WEEKDAYS[(ms.div_euclid(86_400_000) + 4).rem_euclid(7) as usize];
        return json!({"local_date": &iso[..10], "local_time": &iso[11..16], "weekday": weekday, "run_time": iso, "timezone": "UTC"});
    }
    let at = time::in_zone(ms, Some(&zone));
    let weekday = WEEKDAYS[usize::try_from(at.weekday().to_sunday_zero_offset()).unwrap_or(0)];
    json!({
        "local_date": format!("{}-{:02}-{:02}", at.year(), at.month(), at.day()),
        "local_time": format!("{:02}:{:02}", at.hour(), at.minute()),
        "weekday": weekday,
        "run_time": iso,
        "timezone": zone,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-12-02 13:05:30 UTC, a Wednesday.
    const MOMENT: i64 = 1_796_216_730_000;

    #[test]
    fn a_moment_is_written_in_the_zone_it_is_asked_for() {
        let parts = format_local_parts(MOMENT, Some("America/New_York"));
        assert_eq!(parts["local_date"], "2026-12-02");
        assert_eq!(parts["local_time"], "08:05");
        assert_eq!(parts["weekday"], "Wednesday");
        assert_eq!(parts["run_time"], "2026-12-02T13:05:30.000Z");
        assert_eq!(parts["timezone"], "America/New_York");
    }

    #[test]
    fn a_zone_ahead_of_utc_reads_the_day_it_is_there_and_summer_time_counts() {
        let parts = format_local_parts(MOMENT + 11 * 3_600_000, Some("Asia/Tokyo"));
        assert_eq!(
            (parts["local_date"].as_str(), parts["local_time"].as_str(), parts["weekday"].as_str()),
            (Some("2026-12-03"), Some("09:05"), Some("Thursday"))
        );
        // 2026-07-01 12:00 UTC is 08:00 in New York, on summer time.
        let summer = format_local_parts(1_782_907_200_000, Some("America/New_York"));
        assert_eq!(summer["local_time"], "08:00");
    }

    #[test]
    fn a_zone_that_does_not_exist_reads_as_utc() {
        let parts = format_local_parts(MOMENT, Some("Not/AZone"));
        assert_eq!(
            (parts["local_date"].as_str(), parts["local_time"].as_str(), parts["weekday"].as_str(), parts["timezone"].as_str()),
            (Some("2026-12-02"), Some("13:05"), Some("Wednesday"), Some("UTC"))
        );
    }
}
