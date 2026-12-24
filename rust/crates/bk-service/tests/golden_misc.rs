//! The pure parts of the update install, reach, the desktop policy and the watchdog's counter,
//! against what the JavaScript answers (`tests/generate.mjs`).
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use std::collections::BTreeMap;

use bk_base::{Error, Json, Value, json};
use bk_service::{
    desktop, helper, install,
    reach::{self},
    watchdog::MissedBeats,
};
use common::*;

fn text(value: &Value, name: &str) -> String {
    value.text(name).unwrap_or_default().to_owned()
}

#[test]
fn install_answers_as_the_javascript_does() {
    let golden = golden("install");
    let cases = golden.at("cases").as_array().expect("cases");
    let mut counted = 0;
    for case in cases {
        let input = case.at("in");
        let f = case.text("f").unwrap_or("");
        match f {
            "cleanLastUpdate" => {
                // A field the JavaScript had as `undefined` is not in the vector at all: the same as absent.
                let got = install::clean_last_update(input.at("record"));
                same(case, Ok(got.unwrap_or(Value::Null)));
            }
            "folderName" | "assetName" => {
                let args = (text(input, "version"), text(input, "platform"), text(input, "arch"));
                let got = if f == "folderName" { install::folder_name(&args.0, &args.1, &args.2) } else { install::asset_name(&args.0, &args.1, &args.2) };
                same(case, got.map(Value::String));
            }
            "systemName" => same(case, Ok(json!(install::system_name(&text(input, "platform"))))),
            "notRootOwnedWords" => {
                let found = install::Unsafe {
                    path: text(input.at("found"), "path"),
                    uid: input.at("found").at("uid").as_i64().unwrap_or(0),
                    mode: input.at("found").at("mode").as_u64().unwrap_or(0) as u32,
                };
                same(case, Ok(json!(install::not_root_owned_words(&found, &text(input, "root")))));
            }
            "installLayout" => {
                let (_keep, base) = scratch();
                build_tree(&base, input.at("ops"));
                let got = install::install_layout(&base.join(text(input, "entry"))).map_or(Value::Null, |layout| layout.to_value());
                let got: Value = serde_json::from_str(&relative(&base, &got.to_string())).expect("json");
                same(case, Ok(got));
            }
            "pruneVersions" => {
                let (_keep, base) = scratch();
                build_tree(&base, input.at("ops"));
                let (mut removed, failed) = install::prune_versions(&base.join("i"), &strings(input.at("keep")));
                removed.sort();
                let mut want = case.at("out").at("ok").clone();
                if let Some(list) = want.get_mut("removed").and_then(Value::as_array_mut) {
                    list.sort_by_key(|name| name.as_str().unwrap_or("").to_owned());
                }
                assert_eq!(json!({"removed": removed, "failed": failed, "left": listing(&base.join("i"))}), want, "{case}");
            }
            "helperPrune" => {
                let (_keep, base) = scratch();
                build_tree(&base, input.at("ops"));
                let mut removed = helper::prune_versions(&base.join("i"), &base.join("i").join("current"), &strings(input.at("keep")));
                removed.sort();
                assert_eq!(json!({"removed": removed, "left": listing(&base.join("i"))}), case.at("out").at("ok").clone(), "{case}");
            }
            other => panic!("a case of kind {other}"),
        }
        counted += 1;
    }
    assert!(counted > 300, "{counted} cases");
}

#[test]
fn reach_answers_as_the_javascript_does() {
    let golden = golden("reach");
    for case in golden.at("cases").as_array().expect("cases") {
        let input = case.at("in");
        match case.text("f").unwrap_or("") {
            "launcherText" => {
                let command = strings(input.at("command"));
                same(case, Ok(json!(reach::launcher_text(&command, input.at("app").as_bool() == Some(true)))));
            }
            "reach" => {
                let (_keep, base) = scratch();
                build_tree(&base, input.at("ops"));
                let path: Vec<String> = strings(input.at("path"))
                    .iter()
                    .map(|entry| if entry.is_empty() { String::new() } else { base.join(entry).to_string_lossy().into_owned() })
                    .collect();
                let mut env = BTreeMap::from([("PATH".to_owned(), path.join(":"))]);
                if let Some(socket) = input.text("socket") {
                    env.insert("BOTKINS_SOCKET".into(), socket.to_owned());
                }
                let launcher = reach::launcher_on(&env).map_or(Value::Null, |file| json!(relative(&base, &file.to_string_lossy())));
                same(case, Ok(json!({"launcher": launcher, "reachable": reach::reachable(&env)})));
            }
            "flags" => {
                let env: BTreeMap<String, String> = map_pairs(input.at("env")).into_iter().collect();
                same(case, Ok(json!({"shell": reach::in_bot_shell(&env), "app": reach::launched_by_app(&env)})));
            }
            other => panic!("a case of kind {other}"),
        }
    }
}

#[test]
fn the_desktop_policy_answers_as_the_javascript_does() {
    let golden = golden("policy");
    let places = golden.at("files");
    let mut counted = 0;
    for case in golden.at("cases").as_array().expect("cases") {
        let input = case.at("in");
        let held = places.at(input.text("files").unwrap_or(""));
        let env: BTreeMap<String, String> = map_pairs(input.at("env")).into_iter().collect();
        let read = |path: &str| held.text(path).unwrap_or("").to_owned();
        let got = desktop::wants_managed_desktop(&env, input.at("trial").as_bool() == Some(true), &read);
        same(case, Ok::<Value, Error>(json!(got)));
        counted += 1;
    }
    assert!(counted > 300);
}

#[test]
fn the_watchdog_counts_missed_beats_as_the_javascript_does() {
    let golden = golden("misc");
    for case in golden.at("cases").as_array().expect("cases") {
        let input = case.at("in");
        let mut beats = MissedBeats::new(input.at("limit").as_u64().unwrap_or(1) as u32);
        let got: Vec<bool> = input.at("beats").as_array().expect("beats").iter().map(|beat| beats.look(beat.as_i64().unwrap_or(0))).collect();
        same(case, Ok(json!(got)));
    }
}
