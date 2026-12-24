//! Replays what the JavaScript modules answered (`tests/golden/*.json`, made by `tests/generate.mjs`) against their Rust ports.

use bk_connects::{
    composio::{connection_results, https_url, parse_catalog, payload_of},
    market_v2::{file_diff, tool_warnings},
    mcp_catalog::{CATEGORIES, app_of, catalog, command_line, public_entry, server_for},
};
use bk_plugins::catalog_v2::{compare_versions, reference, resolve_refs, resolve_requires, satisfies, v2_entries};
use serde_json::{Map, Value, json};

fn cases(text: &str) -> Vec<Value> {
    match serde_json::from_str(text) {
        Ok(Value::Array(list)) => list,
        _ => panic!("a golden file is a list"),
    }
}

fn dump(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

/// The answer as the generator wrote it: `{ ok }` or `{ error }`.
fn check(case: &Value, got: Result<Value, bk_base::Error>, what: &str) {
    match (got, case.get("ok"), case.get("error")) {
        (Ok(got), Some(want), _) => assert_eq!(dump(&got), dump(want), "{what}"),
        (Err(error), _, Some(want)) => assert_eq!(Some(error.message()), want.as_str(), "{what}"),
        (other, ..) => panic!("{what} gave {:?}", other.map(|value| dump(&value))),
    }
}

fn map(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

#[test]
fn parse_catalog_matches() {
    let all = cases(include_str!("golden/parse_catalog.json"));
    assert!(all.len() >= 12);
    for case in &all {
        check(case, parse_catalog(&case["raw"]), &dump(&case["raw"]));
    }
}

#[test]
fn payload_of_matches() {
    let all = cases(include_str!("golden/payload_of.json"));
    assert!(all.len() >= 20);
    for case in &all {
        check(case, payload_of(&case["result"]), &dump(&case["result"]));
    }
}

#[test]
fn https_url_matches() {
    for case in &cases(include_str!("golden/https_url.json")) {
        let got = https_url(&case["url"]).map_or(Value::Null, Value::from);
        assert_eq!(dump(&got), dump(&case["ok"]), "{}", dump(&case["url"]));
    }
}

#[test]
fn connection_results_match() {
    let all = cases(include_str!("golden/connection_results.json"));
    assert!(all.len() >= 20);
    for case in &all {
        let got: Map<String, Value> = connection_results(&case["data"]).into_iter().map(|(slug, entry)| (slug, entry.to_value())).collect();
        assert_eq!(dump(&Value::Object(got)), dump(&case["ok"]), "{}", dump(&case["data"]));
    }
}

#[test]
fn versions_match() {
    for case in &cases(include_str!("golden/compare_versions.json")) {
        let got = compare_versions(case["a"].as_str().unwrap_or_default(), case["b"].as_str().unwrap_or_default());
        assert_eq!(got.signum().max(-1.0) as i64 * i64::from(got != 0.0), case["sign"].as_i64().unwrap_or(9), "{}", dump(case));
    }
    for case in &cases(include_str!("golden/satisfies.json")) {
        assert_eq!(satisfies(case["version"].as_str(), case["range"].as_str()), case["ok"].as_bool().unwrap_or(false), "{}", dump(case));
    }
    for case in &cases(include_str!("golden/reference.json")) {
        let got = reference(&case["text"]).map_or(Value::Null, |(name, range)| json!({ "name": name, "range": range }));
        assert_eq!(dump(&got), dump(&case["ok"]), "{}", dump(&case["text"]));
    }
}

#[test]
fn v2_entries_match() {
    let all = cases(include_str!("golden/v2_entries.json"));
    assert!(all.len() >= 19);
    for case in &all {
        let got = v2_entries(&case["value"]).unwrap_or(Value::Null);
        assert_eq!(dump(&got), dump(&case["ok"]), "{}", dump(&case["value"]).chars().take(300).collect::<String>());
    }
}

#[test]
fn references_resolve_as_they_did() {
    let all = cases(include_str!("golden/resolve_refs.json"));
    assert!(all.len() >= 20);
    for case in &all {
        let got = resolve_refs(&case["list"], &map(&case["index"]), case["kind"].as_str().unwrap_or_default(), case["catalog"].as_str().unwrap_or_default())
            .map(|found| Value::Array(found.into_iter().map(|(name, range, entry)| json!([name, range, entry])).collect()));
        check(case, got, &dump(case));
    }
    let all = cases(include_str!("golden/resolve_requires.json"));
    assert!(all.len() >= 10);
    for case in &all {
        let got = resolve_requires(&case["requires"], &case["v2"], &map(&case["plugins"]), case["catalog"].as_str().unwrap_or_default());
        check(case, got, &dump(&case["requires"]));
    }
}

#[test]
fn warnings_and_diffs_match() {
    for case in &cases(include_str!("golden/tool_warnings.json")) {
        let got = Value::Array(tool_warnings(&case["requires"], &case["here"]).into_iter().map(Value::from).collect());
        assert_eq!(dump(&got), dump(&case["ok"]["ok"]), "{}", dump(case));
    }
    for case in &cases(include_str!("golden/file_diff.json")) {
        assert_eq!(dump(&file_diff(&map(&case["before"]), &map(&case["after"]))), dump(&case["ok"]), "{}", dump(case));
    }
}

#[test]
fn the_apps_table_is_the_one_of_the_computer() {
    let table = &cases(include_str!("golden/catalog_table.json"))[0];
    assert_eq!(dump(&Value::Array(catalog().to_vec())), dump(table));
    assert!(catalog().len() >= 50);
    let names: Map<String, Value> = CATEGORIES.iter().map(|(id, name)| ((*id).to_owned(), Value::from(*name))).collect();
    assert_eq!(dump(&Value::Object(names)), dump(&cases(include_str!("golden/categories.json"))[0]));
}

#[test]
fn entries_are_shown_as_they_were() {
    let all = catalog();
    for case in &cases(include_str!("golden/public_entry.json")) {
        let entry = all.iter().find(|entry| entry["id"] == case["id"]).expect("an entry of the table");
        assert_eq!(dump(&public_entry(entry)), dump(&case["ok"]), "{}", dump(&case["id"]));
    }
    let lines = cases(include_str!("golden/command_line.json"));
    assert!(lines.len() >= 5);
    for case in &lines {
        let entry = all.iter().find(|entry| entry["id"] == case["id"]).expect("an entry of the table");
        assert_eq!(command_line(entry), case["ok"].as_str().unwrap_or_default());
    }
}

#[test]
fn servers_are_matched_to_entries_as_they_were() {
    let all = catalog();
    let servers = cases(include_str!("golden/servers.json")).remove(0);
    let servers = servers.as_array().cloned().unwrap_or_default();
    for case in &cases(include_str!("golden/server_for.json")) {
        let entry = all.iter().find(|entry| entry["id"] == case["id"]).expect("an entry of the table");
        let list: Vec<Value> = match case["list"].as_i64() {
            Some(0) => servers.clone(),
            Some(1) => servers.iter().take(2).cloned().collect(),
            _ => Vec::new(),
        };
        let got = server_for(entry, &list).and_then(|found| list.iter().position(|one| one == found));
        assert_eq!(got.map(|at| at as i64), case["ok"].as_i64(), "{}", dump(case));
    }
    for case in &cases(include_str!("golden/app_of.json")) {
        let server = servers.iter().find(|server| server["id"] == case["id"]).expect("a server");
        assert_eq!(app_of(server).map_or(Value::Null, Value::from), case["ok"], "{}", dump(case));
    }
}
