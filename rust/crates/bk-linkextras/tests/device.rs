//! Replays what the JavaScript answered for the phone-device helpers (`tests/golden/devicehelpers.json`).

mod common;

use bk_base::{Json, Value};
use bk_linkextras::{HomeTool, alarm_id, alarm_time, home_reading, is_phone_alarm, valid_home_request};
use common::check;

fn sections() -> Value {
    common::golden_value("devicehelpers")
}

fn cases(name: &str) -> Vec<Value> {
    sections().at(name).as_array().cloned().unwrap_or_default()
}

#[test]
fn alarm_times_ids_and_shapes() {
    for case in cases("alarmTime") {
        let got = match alarm_time(case.at("value")) {
            Some(time) => Value::from(time),
            None => Value::String("NaN".into()),
        };
        check(&format!("alarmTime {}", case.at("value")), &got, case.at("expect"));
    }
    for case in cases("alarmId") {
        let got = Value::String(alarm_id(
            case.at("device").as_str().unwrap_or_default(),
            case.at("title").as_str().unwrap_or_default(),
            case.at("at").as_i64().unwrap_or_default(),
        ));
        check(&format!("alarmId {case}"), &got, case.at("expect"));
    }
    for case in cases("isPhoneAlarm") {
        check(&format!("isPhoneAlarm {}", case.at("value")), &Value::Bool(is_phone_alarm(case.at("value"))), case.at("expect"));
    }
}

fn tools() -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/device_tools.json");
    serde_json::from_str::<Value>(&std::fs::read_to_string(path).expect("the tool table")).expect("json").as_array().cloned().unwrap_or_default()
}

#[test]
fn home_requests_and_readings() {
    let tools = tools();
    for case in cases("homeRequest") {
        let name = case.at("tool").as_str().unwrap_or_default();
        let tool = tools.iter().find(|tool| tool.at("name").as_str() == Some(name)).expect("a known tool");
        let required: Vec<&str> =
            tool.at("parameters").at("required").as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let got = valid_home_request(&HomeTool { name, level: tool.at("level").as_str().unwrap_or_default(), required }, case.at("args"));
        check(&format!("homeRequest {case}"), &Value::Bool(got), case.at("expect"));
    }
    for case in cases("homeReading") {
        let got = match home_reading(case.at("ask"), case.at("input")) {
            Ok(value) => bk_base::json!({ "expect": value }),
            Err(error) => bk_base::json!({ "error": error.message() }),
        };
        let want =
            if case.has("error") { bk_base::json!({ "error": case.at("error").clone() }) } else { bk_base::json!({ "expect": case.at("expect").clone() }) };
        check(&format!("homeReading {case}"), &got, &want);
    }
}
