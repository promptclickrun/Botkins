//! The clock of upkeep: whether the computer runs on battery, and when the nightly pass is due
//! (`detectBatteryPower`, `localClock` and `mostRecentNightlyAt` of `upkeep.mjs`).

use std::{fs, path::Path, process::Command};

use bk_base::{js, time::in_zone};
use bk_models::usage::day_key;

/// The hour, in the person's time zone, when the nightly passes run.
pub const NIGHTLY_HOUR: i64 = 3;
/// How long after that hour a missed night is still made up.
pub const NIGHTLY_MISSED_WINDOW_MS: i64 = 18 * 60 * 60 * 1000;
const MINUTE: i64 = 60 * 1000;
/// A day is 24 hours here, as it is in the JavaScript, which counts minutes since 03:00.
pub const DAY_MS: i64 = 24 * 60 * MINUTE;

/// Whether the computer runs on battery. The other platforms, and anything that can't be read, say no.
pub fn on_battery(platform: &str, supply: &Path, pmset: impl FnOnce() -> Option<String>) -> bool {
    match platform {
        "linux" => linux_on_battery(supply),
        "macos" | "darwin" => pmset().is_some_and(|out| out.to_lowercase().contains("battery power")),
        _ => false,
    }
}

/// `pmset -g batt`, which gives up after a moment.
pub fn pmset() -> Option<String> {
    let mut child = Command::new("pmset").args(["-g", "batt"]).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().ok()?;
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < std::time::Duration::from_millis(1500) => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn linux_on_battery(supply: &Path) -> bool {
    let Ok(entries) = fs::read_dir(supply) else { return false };
    let (mut has_battery, mut discharging, mut mains_online, mut saw_mains) = (false, false, false, false);
    let mut names: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
    names.sort();
    for base in names {
        let read = |name: &str| fs::read_to_string(base.join(name)).ok().map(|text| js::trim(&text).to_owned());
        let kind = read("type").map(|kind| kind.to_lowercase()).unwrap_or_default();
        if kind == "battery" {
            has_battery = true;
            if read("status").is_some_and(|status| status.to_lowercase() == "discharging") {
                discharging = true;
            }
        } else if base.join("online").exists() {
            saw_mains = true;
            if read("online").as_deref() == Some("1") {
                mains_online = true;
            }
        }
    }
    if (!has_battery && !saw_mains) || mains_online {
        return false;
    }
    discharging || (has_battery && saw_mains)
}

/// The local day, hour and minute of a moment.
pub fn local_clock(ts: i64, zone: &str) -> (String, i64, i64) {
    let at = in_zone(ts, Some(zone));
    (day_key(ts, Some(zone)), i64::from(at.hour()), i64::from(at.minute()))
}

/// The most recent 03:00 at or before `now`: when it was, which day it belongs to and how long ago.
#[derive(Clone, Debug, PartialEq)]
pub struct Nightly {
    pub scheduled_at: i64,
    pub day: String,
    pub elapsed_ms: i64,
}

/// `mostRecentNightlyAt`.
pub fn most_recent_nightly(now: i64, zone: &str) -> Nightly {
    let (_, hour, minute) = local_clock(now, zone);
    let since = (hour - NIGHTLY_HOUR) * 60 + minute;
    let elapsed_ms = (if since >= 0 { since } else { since + 24 * 60 }) * MINUTE;
    let at = now - elapsed_ms;
    Nightly { scheduled_at: at, day: day_key(at, Some(zone)), elapsed_ms }
}
