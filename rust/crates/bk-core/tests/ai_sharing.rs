//! The calls held until AI sharing is allowed are those of link/ai-sharing.mjs (tests/ai-sharing.mjs writes its answers).

use bk_base::{Json, Value};
use bk_core::ai_sharing::{AI_OFF_ERROR, AI_OFF_HERE, carries_to_ai, denied, permit};
use serde_json::json;

#[test]
fn the_same_calls_are_held_as_in_javascript() {
    let golden: Value = serde_json::from_str(include_str!("golden/ai-sharing.json")).unwrap();
    assert_eq!(golden.list("words"), [json!(AI_OFF_ERROR), json!(AI_OFF_HERE)]);
    let args: Vec<Vec<Value>> = golden.list("args").iter().map(|list| list.as_array().unwrap().clone()).collect();
    let mut held = 0;
    for case in golden.list("cases") {
        let (method, expected) = (case[0].as_str().unwrap(), case[1].as_str().unwrap());
        let answers: String = args.iter().map(|list| if carries_to_ai(method, list) { '1' } else { '0' }).collect();
        assert_eq!(answers, expected, "{method}");
        held += usize::from(expected.contains('1'));
    }
    assert!(held > 30 && golden.list("cases").len() > 400);
}

#[test]
fn only_deny_refuses_and_a_choice_never_made_does_not() {
    for settings in [json!({}), json!({"aiSharing": null}), json!({"aiSharing": "allow"}), json!({"aiSharing": "maybe"}), Value::Null] {
        assert!(!denied(&settings) && permit(&settings).is_ok(), "{settings}");
    }
    assert_eq!(permit(&json!({"aiSharing": "deny"})).unwrap_err().message(), AI_OFF_HERE);
}
