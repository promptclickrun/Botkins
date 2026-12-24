//! The pure parts of `remotehosts.mjs` against what the JavaScript gave (tests/golden/view.json).

use bk_base::json::{Json, Value, json};
use bk_fleet::*;

fn load() -> Value {
    let path = format!("{}/tests/golden/view.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"))).expect("golden is JSON")
}

fn same(label: impl std::fmt::Display, got: &Value, want: &Value) {
    assert_eq!(serde_json::to_string(got).unwrap(), serde_json::to_string(want).unwrap(), "{label}");
}

#[test]
fn the_tables_are_the_javascripts() {
    let golden = load();
    let here: Vec<&str> = golden.list("here").iter().filter_map(Value::as_str).collect();
    assert_eq!(here, HERE);
    let names: Vec<Value> = LINK_NAMES.iter().map(|(from, to)| json!([from, to])).collect();
    let want: Vec<Value> = golden.at("linkNames").as_object().expect("an object").iter().map(|(from, to)| json!([from, to])).collect();
    assert_eq!(names, want);
    let synced: Vec<&str> = golden.list("synced").iter().filter_map(Value::as_str).collect();
    assert_eq!(synced, SYNCED_SETTINGS);
}

#[test]
fn errors_that_mean_the_chat_is_gone_are_skipped_as_the_javascript_does() {
    for pair in load().list("skipped") {
        let (message, want) = (pair[0].as_str().unwrap(), pair[1].as_bool().unwrap());
        assert_eq!(is_skipped_mark_read_error(message), want, "{message:?}");
    }
}

#[test]
fn a_settings_change_is_split_as_the_javascript_does() {
    for case in load().list("split") {
        let (own, theirs) = split_preferences(case.at("patch"));
        let got = json!({ "own": own.map(Value::Object), "theirs": theirs.map(Value::Object) });
        same(case.at("patch"), &got, case.at("out"));
    }
}

#[test]
fn the_windows_preferences_are_made_as_the_javascript_does() {
    for case in load().list("window") {
        let out = window_preferences(case.at("parts"), case.at("own"));
        same(format!("{} {}", case.at("parts"), case.at("own")), &json!({ "ok": out }), case.at("out"));
    }
}

#[test]
fn a_computers_snapshot_is_read_as_the_javascript_does() {
    let golden = load();
    let owns = golden.list("ownSets");
    for (name, case) in golden.at("snapshots").as_object().expect("an object") {
        for (at, own) in owns.iter().enumerate() {
            let out = snapshot_of(case.at("parts"), own);
            same(format!("{name} #{at}"), &json!({ "ok": out }), &case.list("outs")[at]);
        }
    }
}

#[test]
fn the_phones_view_of_another_computer_has_no_system_permissions() {
    assert_eq!(phone_view(&json!(null)), json!(null));
    assert_eq!(phone_view(&json!({ "screen": 0 })), json!({ "screen": 0 }));
    let seen = phone_view(&json!({ "name": "n", "screen": { "a": 1, "permissions": { "system": true } } }));
    assert_eq!(serde_json::to_string(&seen).unwrap(), r#"{"name":"n","screen":{"a":1,"permissions":{"system":false},"viewers":[]},"addresses":[]}"#);
    let kept = phone_view(&json!({ "addresses": ["a"], "screen": { "viewers": [1] } }));
    assert_eq!(kept, json!({ "addresses": ["a"], "screen": { "viewers": [1], "permissions": { "system": false } } }));
    // `{ ...value, addresses, screen }`: an `addresses` already there keeps its place.
    assert_eq!(serde_json::to_string(&kept).unwrap(), r#"{"addresses":["a"],"screen":{"viewers":[1],"permissions":{"system":false}}}"#);
}

#[test]
fn a_call_that_cannot_go_to_another_computer_says_what_to_do() {
    assert_eq!(blocked_sentence("anything", true, "Mac"), OWNER_ONLY);
    assert_eq!(blocked_sentence("workflowExport", false, "Mac"), "Choose This computer to do that here, or do it on Mac.");
    assert_eq!(blocked_sentence("unheardOf", false, "Mac"), update_host("Mac"));
}

#[test]
fn the_peer_settings_of_the_environment_are_read_as_the_javascript_does() {
    let golden = load();
    for case in golden.at("peer").list("env") {
        let env = case.at("env").clone();
        let lookup = move |name: &str| env.get(name).and_then(Value::as_str).map(str::to_owned);
        same(case.at("env"), &Value::Object(node_peer_config_from_env(&lookup)), case.at("out"));
    }
}

#[test]
fn the_peer_choice_is_made_as_the_javascript_does() {
    let golden = load();
    for case in golden.at("peer").list("choice") {
        let env = case.at("env").clone();
        let lookup = move |name: &str| env.get(name).and_then(Value::as_str).map(str::to_owned);
        let got = match node_peer_choice(case.at("options"), &lookup, true) {
            PeerChoice::Off => Value::Bool(false),
            PeerChoice::On(mut merged) => {
                merged.insert("adapter".into(), Value::Bool(true));
                Value::Object(merged)
            }
        };
        same(format!("{} {}", case.at("env"), case.at("options")), &got, case.at("out"));
    }
    assert_eq!(node_peer_choice(&json!({}), &|_| None, false), PeerChoice::Off);
}
