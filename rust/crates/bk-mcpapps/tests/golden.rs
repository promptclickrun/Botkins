//! Replays what the JavaScript module answered (`tests/golden/*.json`, made by `tests/generate.mjs`) against the Rust port.

use bk_mcp::{
    client::{ClientError, Drop, Kind},
    names::{self, Fault},
};
use bk_mcpapps::{csp::within, proxy_name, result_text, safe_to_repeat, view_csp, view_of, visibility_of};
use serde_json::{Value, json};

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
fn view_csp_matches() {
    let all = cases(include_str!("golden/view_csp.json"));
    assert!(all.len() >= 20);
    for case in &all {
        // An absent policy is a missing field in the JS.
        let declared = if case["csp"].get("__absent").is_some() { Value::Null } else { case["csp"].clone() };
        assert_eq!(dump(&view_csp(&declared).to_value()), dump(&case["out"]), "{}", dump(&case["csp"]));
    }
}

#[test]
fn reaches_matches() {
    let all = cases(include_str!("golden/reaches.json"));
    assert!(all.len() >= 20);
    for case in &all {
        let origins: Vec<&str> = case["origins"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let address = case["address"].as_str().unwrap_or("");
        assert_eq!(Some(within(origins, address)), case["reaches"].as_bool(), "{address}");
    }
}

#[test]
fn tools_match() {
    for case in cases(include_str!("golden/view_of.json")) {
        assert_eq!(view_of(&case["tool"]), case["view"].as_str().map(str::to_owned), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/visibility.json")) {
        let set: Vec<&str> = case["set"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let got = visibility_of(&case["tool"]);
        assert_eq!((got.model, got.app), (set.contains(&"model"), set.contains(&"app")), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/safe_to_repeat.json")) {
        assert_eq!(Some(safe_to_repeat(&case["tool"])), case["safe"].as_bool(), "{}", dump(&case));
    }
}

#[test]
fn results_and_names_match() {
    for case in cases(include_str!("golden/result_text.json")) {
        assert_eq!(Some(result_text(&case["result"]).as_str()), case["text"].as_str(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/unknown_tool_result.json")) {
        let got = names::unknown_tool_result(&case["result"], case["name"].as_str().unwrap_or(""));
        assert_eq!(Some(got), case["missing"].as_bool(), "{}", dump(&case));
    }
    for case in cases(include_str!("golden/proxy_name.json")) {
        let got = proxy_name(case["server"].as_str().unwrap_or(""), case["tool"].as_str().unwrap_or(""));
        assert_eq!(Some(got.as_str()), case["name"].as_str(), "{}", dump(&case));
    }
}

#[test]
fn drops_match() {
    let all = cases(include_str!("golden/drop_of.json"));
    assert!(all.len() >= 28);
    for case in &all {
        let spec = &case["error"];
        let message = spec["message"].as_str().unwrap_or("boom");
        let cause = spec["cause"]["code"].as_str();
        let error = if let Some(status) = spec["status"].as_u64() {
            ClientError::http(status as u16, message)
        } else {
            match (spec["code"].as_str(), cause) {
                (Some("NOT_CONNECTED"), _) => ClientError::not_connected(),
                (Some("ECONNREFUSED"), _) | (_, Some("ECONNREFUSED")) => ClientError::new(Kind::Refused, message),
                (Some("CONNECTION_CLOSED"), _) => ClientError::closed(),
                (Some("SEND_FAILED"), _) => ClientError::new(Kind::SendFailed, message),
                (_, Some("ECONNRESET" | "UND_ERR_SOCKET")) => ClientError::new(Kind::Reset, message),
                (Some("REQUEST_TIMEOUT"), _) => ClientError::timeout(message),
                _ if spec["name"].as_str() == Some("TypeError") && message.to_lowercase().contains("fetch failed") => ClientError::new(Kind::Reset, message),
                _ => ClientError::other(message),
            }
        };
        let want = case["drop"].as_str().map(|word| match word {
            "unsent" => Drop::Unsent,
            "refused" => Drop::Refused,
            _ => Drop::Uncertain,
        });
        let session = case["session"].as_bool().unwrap_or(false);
        assert_eq!(names::drop_of(&Fault::Client(error), session), want, "{}", dump(&json!({ "error": spec, "session": session })));
    }
    // A failure the server said for the model is no drop.
    assert_eq!(names::drop_of(&Fault::Plain("x".into()), true), None);
}
