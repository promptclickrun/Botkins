//! Replays the golden vectors of the version helpers (`providers/runtime-versions.mjs` and the version part of `providers/cli-updates.mjs`).
mod common;

use bk_plans::versions::{compare_cli_versions, compare_runtimes, format_update_line, meets_runtime_floor, parse_version, valid_runtime};
use common::{golden, recorded, same};
use serde_json::{Value, json};
use std::cmp::Ordering;

fn ordering(order: Ordering) -> i64 {
    match order {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    }
}

#[test]
fn valid() {
    for case in golden("versions-valid") {
        let got = match (case["i"]["v"].as_str(), case["i"]["c"].as_str()) {
            (Some(version), Some(channel)) => valid_runtime(version, channel),
            _ => false,
        };
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn compared() {
    for case in golden("versions-compare") {
        let i = &case["i"];
        let got = ordering(compare_runtimes(i["a"].as_str().unwrap_or(""), i["b"].as_str().unwrap_or(""), i["c"].as_str().unwrap_or("")));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn floor() {
    for case in golden("versions-floor") {
        let i = &case["i"];
        let got = meets_runtime_floor(i["v"].as_str().unwrap_or(""), i["f"].as_str(), i["c"].as_str().unwrap_or(""));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn parsed() {
    for case in golden("versions-parse") {
        let input = recorded(&case["i"]);
        let got = parse_version(input.as_str().unwrap_or(""));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn cli() {
    for case in golden("versions-cli") {
        let (a, b) = (recorded(&case["i"]["a"]), recorded(&case["i"]["b"]));
        let got = compare_cli_versions(a.as_str().unwrap_or(""), b.as_str().unwrap_or(""));
        let value = json!({"valid": got.valid, "updateAvailable": got.update_available, "installed": got.installed, "latest": got.latest});
        same(&case, &json!({"ok": value}), &case["o"]);
    }
}

#[test]
fn line() {
    for case in golden("versions-line") {
        let (a, b) = (recorded(&case["i"]["a"]), recorded(&case["i"]["b"]));
        let got = format_update_line(&parse_version(a.as_str().unwrap_or("")), &parse_version(b.as_str().unwrap_or("")));
        same(&case, &json!({"ok": Value::from(got)}), &case["o"]);
    }
}
