//! Replays what the JavaScript modules answered (`tests/golden/*.json`, made by `tests/generate.mjs`) against their Rust ports.

use bk_mcp::{
    client::ClientError,
    hub::{model_may, view_of},
    names::{self, Fault, Named, Said},
    oauth::rules,
    servers::{parse_servers, server_field},
    spans,
};
use serde_json::{Value, json};
use url::Url;

fn cases(text: &str) -> Vec<Value> {
    match serde_json::from_str(text) {
        Ok(Value::Array(list)) => list,
        _ => panic!("a golden file is a list"),
    }
}

fn dump(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

#[test]
fn server_field_matches() {
    let all = cases(include_str!("golden/server_field.json"));
    assert!(all.len() >= 25);
    for case in &all {
        let existing = case.get("existing").filter(|value| !value.is_null());
        let mut seal = |value: &str, key: &str, kind: &str| Ok(format!("ref({kind}|{key}|{value})"));
        let got = server_field(&case["data"], existing, &mut seal);
        match (got, case.get("ok"), case.get("error")) {
            (Ok(map), Some(want), _) => assert_eq!(dump(&Value::Object(map)), dump(want), "{}", dump(&case["data"])),
            (Err(error), _, Some(want)) => assert_eq!(Some(error.shown()), want.as_str(), "{}", dump(&case["data"])),
            (other, ..) => panic!("{} gave {:?}", dump(&case["data"]), other.map(|map| dump(&Value::Object(map)))),
        }
    }
}

/// The servers as recorded on a Mac, with their working folders written as this system writes them: Node on Windows
/// gives the same folders a drive and its own separator.
fn of_this_system(want: &Value) -> Value {
    let mut want = want.clone();
    for server in want.as_array_mut().into_iter().flatten().filter(|_| cfg!(windows)) {
        if let Some(folder) = server.get("cwd").and_then(Value::as_str) {
            let folder = std::path::absolute(folder).expect("a folder").to_string_lossy().into_owned();
            server["cwd"] = json!(folder);
        }
    }
    want
}

#[test]
fn parse_servers_matches() {
    let all = cases(include_str!("golden/parse_servers.json"));
    for case in &all {
        let base = std::path::PathBuf::from(case["base"].as_str().unwrap_or("/"));
        let mut seal_for = |_id: &str, name: &str, value: &str, key: &str, kind: &str| Ok(format!("ref({name}|{kind}|{key}|{value})"));
        let got = parse_servers(&case["input"], Some(&base), &mut seal_for);
        match (got, case.get("ok"), case.get("error")) {
            (Ok(list), Some(want), _) => {
                let list: Vec<Value> = list
                    .into_iter()
                    .map(|parsed| {
                        let mut map = parsed.server;
                        map.insert("id".into(), json!("ID"));
                        // The JS builds `{ id, ...server }`: the id comes first.
                        let mut ordered = serde_json::Map::new();
                        ordered.insert("id".into(), json!("ID"));
                        ordered.extend(map);
                        Value::Object(ordered)
                    })
                    .collect();
                assert_eq!(dump(&Value::Array(list)), dump(&of_this_system(want)), "{}", dump(&case["input"]));
            }
            (Err(error), _, Some(want)) => assert_eq!(Some(error.shown()), want.as_str(), "{}", dump(&case["input"])),
            (other, ..) => panic!("{} gave {:?}", dump(&case["input"]), other.map(|list| list.len())),
        }
    }
}

#[test]
fn sign_in_rules_match() {
    for case in cases(include_str!("golden/zone.json")) {
        assert_eq!(i64::from(rules::zone(case["hostname"].as_str().unwrap_or(""))), case["zone"].as_i64().unwrap_or(-1), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/account_of.json")) {
        assert_eq!(rules::account_of(&case["reply"]), case["account"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/entra_reason.json")) {
        let got = rules::entra_reason(case["text"].as_str().unwrap_or(""), case["name"].as_str().unwrap_or(""));
        assert_eq!(got, case["reason"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/challenge_param.json")) {
        let got = rules::challenge_param(case["header"].as_str(), case["name"].as_str().unwrap_or(""));
        assert_eq!(got, case["value"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/scheme.json")) {
        assert_eq!(Some(rules::scheme(case["type"].as_str())), case["scheme"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    let _ = Url::parse("https://login.example/").map(|issuer| rules::entra_describes(&json!({}), &issuer));
}

#[test]
fn timing_matches() {
    for case in cases(include_str!("golden/server_timing.json")) {
        let got = spans::server_timing_ms(case["header"].as_str().unwrap_or(""));
        assert_eq!(got, case["ms"].as_f64(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/span_duration.json")) {
        let (ms, source) = spans::span_duration(case["client"].as_f64().unwrap_or(0.0), case["server"].as_f64(), case["slack"].as_f64().unwrap_or(0.0));
        assert_eq!((Some(ms), Some(source)), (case["durationMs"].as_i64(), case["source"].as_str()), "{}", dump(&case));
    }
}

#[test]
fn names_match() {
    for case in cases(include_str!("golden/server_key.json")) {
        assert_eq!(Some(names::server_key(&case["server"]).as_str()), case["key"].as_str(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/safe_to_repeat.json")) {
        assert_eq!(Some(names::safe_to_repeat(&case["tool"])), case["safe"].as_bool(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/result_text.json")) {
        assert_eq!(Some(names::result_text(&case["result"]).as_str()), case["text"].as_str(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/unknown_tool_result.json")) {
        let got = names::unknown_tool_result(&case["result"], case["name"].as_str().unwrap_or(""));
        assert_eq!(Some(got), case["missing"].as_bool(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/proxy_name.json")) {
        let got = bk_tools::mcp_catalog::proxy_name(case["server"].as_str().unwrap_or(""), case["tool"].as_str().unwrap_or(""));
        assert_eq!(Some(got.as_str()), case["name"].as_str(), "{}", dump(&case));
    }
}

#[test]
fn failures_match() {
    for case in cases(include_str!("golden/failure_of.json")) {
        let error = &case["error"];
        let message = error["message"].as_str().unwrap_or("");
        let fault: Fault = if let Some(status) = error["status"].as_u64() {
            ClientError::http(status as u16, message).into()
        } else if error["code"].as_str() == Some("REQUEST_TIMEOUT") {
            ClientError::timeout(message).into()
        } else {
            Fault::Plain(message.to_owned())
        };
        let (code, reason) = names::failure_of(&fault, &|text| text.replace("secret", "•••"));
        assert_eq!((Some(code.as_str()), Some(reason.as_str())), (case["code"].as_str(), case["reason"].as_str()), "{}", dump(&case));
    }
    let all = cases(include_str!("golden/call_error_message.json"));
    assert!(all.len() > 30);
    for case in &all {
        let opts = &case["opts"];
        let said = Said {
            reason: opts["reason"].as_str().unwrap_or(""),
            tool: opts["tool"].as_str().unwrap_or(""),
            attempts: opts["attempts"].as_u64().unwrap_or(1) as u32,
            seconds: opts["seconds"].as_u64().unwrap_or(0),
            composio: opts["composio"].as_bool().unwrap_or(false),
            unsafe_call: opts["unsafe"].as_bool().unwrap_or(false),
        };
        let named = Named { id: case["server"]["id"].as_str().unwrap_or(""), name: case["server"]["name"].as_str().unwrap_or("") };
        let got = names::call_error_message(case["code"].as_str().unwrap_or(""), &named, &said);
        assert_eq!(Some(got.as_str()), case["text"].as_str(), "{}", dump(case));
    }
}

#[test]
fn views_match() {
    for case in cases(include_str!("golden/view_of.json")) {
        assert_eq!(view_of(&case["tool"]), case["view"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/visibility.json")) {
        let set: Vec<&str> = case["set"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        assert_eq!(model_may(&case["tool"]), set.contains(&"model"), "{}", dump(&case));
    }
}
