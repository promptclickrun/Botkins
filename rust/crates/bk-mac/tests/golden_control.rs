//! What Settings asks of the Mac tools (status, grant, set, probe), what a call needs of a tool's
//! level, the tool list of a turn and the small functions of the phone's device table, replayed from
//! the JavaScript (`tests/golden/{mac_control,mac_tools,device}.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_mac::{
    device::{self, clean_sources},
    imsg,
    mac_tools::{self, Listing},
};
use common::{cases, check, digest_matches, golden, norm, rig, words};
use sha2::{Digest, Sha256};

fn same(want: &Value, got: &Value, what: &str) {
    assert_eq!(serde_json::to_string(&norm(got)).unwrap_or_default(), serde_json::to_string(&norm(want)).unwrap_or_default(), "{what}");
}

fn answer(case: &Value, got: Result<Value, String>, what: &str) {
    match (&got, case.get("value")) {
        (Ok(got), Some(want)) if want.get("@digest").is_some() => assert!(digest_matches(want, got), "digest of {what}"),
        _ => check(case, got),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn status_grant_set_and_probe_do_what_the_javascript_does() {
    let file = golden("mac_control");
    let statuses = golden("mac_imsg");
    let list = cases(&file, "cases");
    assert!(list.len() > 200);
    for case in list {
        let rig = rig(case, statuses.at("statuses"));
        let kind = case.text("kind").unwrap_or("");
        let what = format!("{kind} {case}");
        let mut released = 0;
        let got: Result<Value, String> = match kind {
            "status" => words(rig.mac.status(&rig.ws).await),
            "grant" => words(rig.mac.grant(&rig.ws, case.at("permission")).await),
            "set" => words(rig.mac.set(&rig.ws, case.at("tool"), case.at("level"), || released += 1).await),
            "probe" => {
                let launch = case.at("launch").as_bool().unwrap_or(false);
                let got = Ok(json!(rig.mac.probe(case.text("app").unwrap_or(""), launch).await));
                same(&json!({"value": case.at("value")}), &json!({"value": got.as_ref().ok()}), &what);
                got
            }
            "allow" => words(rig.mac.allow(&rig.ws, case.text("tool").unwrap_or(""), case.text("needed").unwrap_or("")).map(|()| Value::Null)),
            "summary" => {
                let level = |tool: &str| json!(rig.mac.level(&rig.ws, tool));
                same(case.at("levels"), &rig.mac.levels(&rig.ws), &what);
                same(case.at("level"), &json!([level("imessage"), level("mail")]), &what);
                Ok(rig.mac.summary())
            }
            other => panic!("a kind this test does not know: {other}"),
        };
        if kind != "probe" {
            answer(case, got, &what);
        }
        if let Some(calls) = case.get("calls") {
            same(calls, &Value::Array(rig.rec.asked()), &format!("calls of {what}"));
        }
        if kind == "status" || kind == "grant" || kind == "set" {
            same(case.at("seen"), &Value::Array(rig.fixed.seen.lock().clone()), &format!("what was asked of macOS in {what}"));
            same(case.at("opened"), &json!(rig.opened.lock().clone()), &format!("pages opened in {what}"));
        }
        if kind == "set" {
            assert_eq!(released, case.at("released").as_u64().unwrap_or(0) as usize, "sessions released in {what}");
            let after = rig.ws.read().settings().at("macTools").clone();
            // The JavaScript's settings hold what was there before when nothing was saved.
            same(case.at("after"), &after, &format!("levels saved in {what}"));
        }
    }
}

#[test]
fn mac_tools_follow_the_turn_and_explicit_background_consent() {
    let file = golden("mac_tools");
    let list = cases(&file, "cases");
    assert!(list.len() > 100);
    let turns = file.at("turns").as_array().cloned().unwrap_or_default();
    let all = golden("mac_imsg");
    for case in list {
        let status = imsg::parse_status(&{
            let key = case.text("status").unwrap_or("sip-on");
            all.at("statuses").text(key).unwrap_or(key).to_owned()
        });
        let settings = if case.yes("catalog") {
            Value::Null
        } else {
            file.at("settings").as_array().and_then(|list| list.get(case.at("settings").as_u64().unwrap_or(0) as usize)).cloned().unwrap_or(Value::Null)
        };
        let (levels, background, attended) = if case.yes("catalog") {
            (case.at("levels").clone(), false, true)
        } else {
            let turn = turns.get(case.at("turn").as_u64().unwrap_or(0) as usize).cloned().unwrap_or(Value::Null);
            let (chat, run) = (turn.at("chat").clone(), turn.at("run").clone());
            let attended = mac_tools::is_attended(&chat, &run);
            (case.at("levels").clone(), !attended, attended)
        };
        let platform_off = case.text("platform").is_some_and(|platform| platform != "darwin");
        // The retired host treated missing choices as grants. These fixtures now require opt-in.
        let allowed = |source: &str| settings.at("backgroundSync").at("mac").text(source) == Some("allow");
        let mac_levels = bk_mac::mac::mac_tools_field(&levels);
        let defs = if platform_off || (mac_levels.text("imessage") == Some("off") && mac_levels.text("mail") == Some("off") && !case.yes("catalog")) {
            Vec::new()
        } else {
            let imessage_on = mac_levels.text("imessage") != Some("off");
            // The catalog switches every tool on, and asks imsg only where the person's level does.
            let everything = json!({"imessage": "interact", "mail": "interact"});
            let listing = Listing {
                levels: if case.yes("catalog") { &everything } else { &mac_levels },
                status: imessage_on.then_some(&status),
                background,
                attended,
                imessage_in_background: allowed("imessage"),
                mail_in_background: allowed("mail"),
            };
            mac_tools::definitions(&listing)
        };
        let types = |source: &str| {
            let found = settings.at("sourceRecordTypes").at("mac").at(source);
            (!found.is_null()).then(|| found.clone())
        };
        let shown: Vec<Value> = defs.iter().map(|def| def.to_value(types(def.source).as_ref())).collect();
        let names: Vec<Value> = shown.iter().map(|tool| tool.at("name").clone()).collect();
        same(case.at("names"), &Value::Array(names), &format!("names of {case}"));
        let full = case.at("full");
        if full.get("@digest").is_some() {
            assert!(digest_matches(full, &Value::Array(shown)), "the tools of {case}");
        } else {
            same(full, &Value::Array(shown), "the tools");
        }
    }
}

#[test]
fn the_device_table_and_its_small_functions_are_the_javascripts() {
    let file = golden("device");
    // The table of tools, as the JavaScript's `JSON.stringify` writes it.
    let table: Value = serde_json::from_str(include_str!("../src/device_tools.json")).unwrap_or(Value::Null);
    let text = bk_base::js::stringify(&table);
    let hex: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(file.at("tools").at("count").as_u64(), Some(device::device_tools().len() as u64));
    assert_eq!(file.at("tools").text("sha256"), Some(hex.as_str()));
    for case in cases(&file, "sources") {
        let input = if case.at("input").as_str() == Some("@undefined") { Value::Null } else { case.at("input").clone() };
        check(&json!({"value": case.at("value")}), Ok(Value::Object(clean_sources(&input))));
    }
    for case in cases(&file, "names") {
        let name = if case.at("name").as_str() == Some("@undefined") {
            "undefined".to_owned()
        } else if case.at("name").is_null() {
            "null".to_owned()
        } else {
            bk_base::js::string(case.at("name"))
        };
        assert_eq!(device::is_alarm_tool(&name), case.yes("alarm"), "{case}");
        assert_eq!(device::is_apple_device_tool(&name), case.yes("apple"), "{case}");
    }
    let sources: Vec<&str> = file.at("constants").texts("sources");
    assert_eq!(sources, device::DEVICE_SOURCES.to_vec());
    assert_eq!(file.at("constants").texts("levels"), device::DEVICE_LEVELS.to_vec());
}
