//! The decision log keeps no state, question or key, one file a UTC day, and never fails a turn.

use std::path::Path;

use bk_base::{Json, Value};
use bk_models::decisions::write_decision_log;

const KEY: &str = "sk-secret-key-1234";
const NOW: i64 = 1_796_472_000_000;

#[test]
fn a_call_is_one_line_of_its_days_file_and_no_more() {
    let dir = tempfile::tempdir().expect("a folder");
    let logs = dir.path().join("logs");
    let entry = serde_json::json!({ "provider": "openrouter", "model": "m", "kind": "route", "input": 10, "output": 5, "cost": 1e-6, "latencyMs": 300, "projectId": "p1", "state": { "secret": KEY } });
    write_decision_log(Some(&logs), &entry, NOW);
    write_decision_log(Some(&logs), &serde_json::json!({ "model": "m2", "kind": "wake", "cost": "free" }), NOW + 1000);
    // The next day is a file of its own.
    write_decision_log(Some(&logs), &serde_json::json!({ "model": "m3" }), NOW + 24 * 3_600_000);
    let mut names: Vec<String> =
        std::fs::read_dir(&logs).expect("the folder").map(|each| each.expect("an entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, ["decisions-2026-12-05.jsonl", "decisions-2026-12-06.jsonl"]);
    let first = std::fs::read_to_string(logs.join(&names[0])).expect("a file");
    assert!(!first.contains(KEY));
    let lines: Vec<Value> = first.lines().map(|line| serde_json::from_str(line).expect("a line is JSON")).collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(
        bk_base::js::stringify(&lines[0]),
        r#"{"at":1796472000000,"provider":"openrouter","model":"m","kind":"route","input":10,"output":0,"cost":0.000001,"latencyMs":300,"projectId":"p1"}"#
    );
    assert_eq!(bk_base::js::stringify(&lines[1]), r#"{"at":1796472001000,"model":"m2","kind":"wake","input":0,"output":0}"#);
    assert_eq!(lines[0].number("output"), Some(0.0));
}

#[cfg(unix)]
#[test]
fn the_folder_and_file_are_the_owners_alone() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().expect("a folder");
    let logs = dir.path().join("a").join("b");
    write_decision_log(Some(&logs), &serde_json::json!({ "model": "m" }), NOW);
    let mode = |path: &Path| std::fs::metadata(path).expect("metadata").permissions().mode() & 0o777;
    assert_eq!(mode(&logs), 0o700);
    assert_eq!(mode(&logs.join("decisions-2026-12-05.jsonl")), 0o600);
}

#[test]
fn nothing_here_fails_a_turn() {
    let dir = tempfile::tempdir().expect("a folder");
    // No folder given, and a folder that can't be made (a file is in the way): both do nothing.
    write_decision_log(None, &serde_json::json!({ "model": "m" }), NOW);
    write_decision_log(Some(Path::new("")), &serde_json::json!({ "model": "m" }), NOW);
    let blocked = dir.path().join("file");
    std::fs::write(&blocked, "x").expect("a file");
    write_decision_log(Some(&blocked.join("inside")), &serde_json::json!({ "model": "m" }), NOW);
    assert_eq!(std::fs::read_to_string(&blocked).expect("the file"), "x");
}
