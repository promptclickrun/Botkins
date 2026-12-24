//! Versions of tools and their runtimes (`providers/runtime-versions.mjs`, and the version rules of
//! `providers/cli-updates.mjs`), by the rules of the `semver` package Node's host uses.

use std::cmp::Ordering;

use regex::Regex;
use semver::{Prerelease, Version};

/// `semver.valid(text) === text`: a plain version with no `v`, no spaces and no build part.
pub fn exact(text: &str) -> Option<Version> {
    Version::parse(text).ok().filter(|version| version.build.is_empty())
}

/// Whether `version` is a version a runtime channel ("stable" or "prerelease") accepts.
pub fn valid_runtime(version: &str, channel: &str) -> bool {
    exact(version).is_some_and(|parsed| channel == "prerelease" || (channel == "stable" && parsed.pre.is_empty()))
}

fn compare_main(a: &Version, b: &Version) -> Ordering {
    (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch))
}

/// The order of two previews of one release: none is above any.
fn compare_pre(a: &Prerelease, b: &Prerelease) -> Ordering {
    match (a.is_empty(), b.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => a.cmp(b),
    }
}

/// The opt-in breaks ties only between a release and its previews. SemVer order is kept across
/// release bases and between two previews of the same release.
pub fn compare_runtimes(a: &str, b: &str, channel: &str) -> Ordering {
    let (Some(left), Some(right)) = (exact(a), exact(b)) else { return Ordering::Equal };
    let base = compare_main(&left, &right);
    if base != Ordering::Equal {
        return base;
    }
    if channel == "prerelease" && left.pre.is_empty() != right.pre.is_empty() {
        return if left.pre.is_empty() { Ordering::Less } else { Ordering::Greater };
    }
    compare_pre(&left.pre, &right.pre)
}

/// Whether `version` is at least `floor` in its major line.
pub fn meets_runtime_floor(version: &str, floor: Option<&str>, channel: &str) -> bool {
    if !valid_runtime(version, channel) {
        return false;
    }
    let Some(floor) = floor.filter(|floor| !floor.is_empty()) else { return true };
    let (Some(parsed), Some(base)) = (exact(version), exact(floor)) else { return false };
    parsed.major == base.major && compare_runtimes(version, floor, channel) != Ordering::Less
}

/// `semver.coerce`: the first run of up to three numbers as a version. Like `semver`, it gives none when the
/// numbers it found are not a version of their own (a leading zero, or more than JavaScript counts exactly).
pub fn coerce(text: &str) -> Option<Version> {
    let pattern = Regex::new(r"(?:^|[^0-9])([0-9]{1,16})(?:\.([0-9]{1,16}))?(?:\.([0-9]{1,16}))?(?:$|[^0-9])").expect("a fixed pattern");
    let found = pattern.captures(text)?;
    let part = |at: usize| match found.get(at) {
        None => Some(0),
        Some(digits) if digits.as_str().len() > 1 && digits.as_str().starts_with('0') => None,
        Some(digits) => digits.as_str().parse::<u64>().ok().filter(|number| *number <= 9_007_199_254_740_991),
    };
    Some(Version::new(part(1)?, part(2)?, part(3)?))
}

/// A normalized version out of raw CLI output or a release tag ("v0.177.1"), or "".
pub fn parse_version(raw: &str) -> String {
    let token = crate::cli::version_of(raw);
    if token.is_empty() {
        return String::new();
    }
    if let Ok(mut version) = Version::parse(&token) {
        version.build = semver::BuildMetadata::EMPTY;
        return version.to_string();
    }
    coerce(&token).map_or_else(String::new, |version| version.to_string())
}

/// What comparing an installed and a latest version says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Comparison {
    pub valid: bool,
    pub update_available: bool,
    pub installed: String,
    pub latest: String,
}

/// Compares installed and latest CLI versions by semver rules.
pub fn compare_cli_versions(installed: &str, latest: &str) -> Comparison {
    let (installed, latest) = (parse_version(installed), parse_version(latest));
    if installed.is_empty() || latest.is_empty() {
        return Comparison { valid: false, update_available: false, installed, latest };
    }
    let newer = match (Version::parse(&latest), Version::parse(&installed)) {
        (Ok(latest), Ok(installed)) => latest > installed,
        _ => false,
    };
    Comparison { valid: true, update_available: newer, installed, latest }
}

/// "Update available: 1.0.0 -> 1.1.0", or "" when either is missing.
pub fn format_update_line(installed: &str, latest: &str) -> String {
    if installed.is_empty() || latest.is_empty() { String::new() } else { format!("Update available: {installed} -> {latest}") }
}
