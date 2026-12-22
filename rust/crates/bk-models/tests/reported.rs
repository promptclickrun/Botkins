//! `ReportedLimits` keeps what a provider said a model can take, in a file that survives a restart.

use bk_models::ReportedLimits;
use serde_json::json;

#[test]
fn limits_are_kept_in_the_file_and_read_back() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let file = dir.path().join("deep/limits.json");
    let mut limits = ReportedLimits::new(Some(file.clone()));
    assert!(limits.for_model("m").is_empty());
    assert!(!limits.note("", &json!({ "contextWindow": 1000 })));
    assert!(!limits.note("m", &json!({ "nothing": 1 })), "nothing useful in the report");
    assert!(limits.note("m", &json!({ "contextWindow": 200_000 })));
    assert!(!limits.note("m", &json!({ "contextWindow": 200_000 })), "the same thing again");
    assert!(limits.note("m", &json!({ "maxOutput": 8192 })));
    assert_eq!(std::fs::read_to_string(&file).expect("saved"), "{\n  \"m\": {\n    \"contextWindow\": 200000,\n    \"maxOutput\": 8192\n  }\n}");

    let again = ReportedLimits::new(Some(file));
    assert_eq!(serde_json::Value::Object(again.for_model("m")), json!({ "contextWindow": 200_000, "maxOutput": 8192 }));
}

#[test]
fn without_a_file_limits_are_kept_for_this_run_only() {
    let mut limits = ReportedLimits::new(None);
    assert!(limits.note("m", &json!({ "contextWindow": 5000 })));
    assert_eq!(limits.for_model("m").len(), 1);
}
