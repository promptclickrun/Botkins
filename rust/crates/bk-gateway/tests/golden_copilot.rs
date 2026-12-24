//! Replays the golden vectors of the Copilot request helpers (`harness/copilot.mjs`, `providers/copilot/relay.mjs`).
mod common;

use std::collections::BTreeMap;

use bk_base::js;
use bk_gateway::copilot::*;
use common::{golden, same};
use serde_json::{Map, Value, json};

fn api(name: &str) -> CopilotApi {
    match name {
        "messages" => CopilotApi::Messages,
        "responses" => CopilotApi::Responses,
        _ => CopilotApi::Completions,
    }
}

/// A schema's answer: the new value, or the schema itself when nothing needed changing.
fn schema_answer(done: Option<Value>, input: &Value) -> Value {
    json!({"ok": done.unwrap_or_else(|| input.clone())})
}

#[test]
fn choices() {
    for case in golden("copilot-choice") {
        same(&case, &schema_answer(choice_schema(&case["i"]), &case["i"]), &case["o"]);
    }
}

#[test]
fn filling() {
    for case in golden("copilot-filled") {
        let schema = &case["i"]["schema"];
        same(&case, &schema_answer(filled_schema(schema, case["i"]["top"] == true), schema), &case["o"]);
    }
}

#[test]
fn flattening() {
    for case in golden("copilot-flat") {
        same(&case, &schema_answer(flat_parameters(&case["i"]), &case["i"]), &case["o"]);
    }
}

#[test]
fn initiators() {
    for case in golden("copilot-initiator") {
        same(&case, &json!({"ok": initiator(api(case["i"]["api"].as_str().unwrap_or("")), &case["i"]["body"])}), &case["o"]);
    }
}

fn lent(value: &Value) -> Lent {
    Lent {
        url: value["url"].as_str().unwrap_or_default().to_owned(),
        headers: value["headers"].as_object().into_iter().flatten().map(|(key, text)| (key.clone(), js::string(text))).collect(),
        at: value["at"].as_i64().unwrap_or(0),
    }
}

fn sorted(map: &Map<String, Value>) -> Value {
    Value::Object(map.iter().map(|(key, value)| (key.clone(), value.clone())).collect::<BTreeMap<_, _>>().into_iter().collect())
}

#[test]
fn headers() {
    for case in golden("copilot-headers") {
        let given: BTreeMap<String, String> =
            case["i"]["given"].as_object().into_iter().flatten().map(|(key, value)| (key.clone(), js::string(value))).collect();
        let mut made = copilot_headers(&lent(&case["i"]["lent"]), api(case["i"]["api"].as_str().unwrap_or("")), &case["i"]["body"], &given);
        assert!(made.contains_key("x-request-id"));
        made.insert("x-request-id".into(), "<uuid>".into());
        let got = Value::Object(made.into_iter().map(|(key, value)| (key, Value::from(value))).collect());
        let want = case["o"]["ok"].as_object().map(sorted).unwrap_or(Value::Null);
        same(&case, &sorted(got.as_object().expect("a map")), &want);
    }
}

#[test]
fn urls() {
    for case in golden("copilot-url") {
        let got = match copilot_url(&lent(&case["i"]["lent"]), case["i"]["endpoint"].as_str().unwrap_or("")) {
            Some(url) => json!({"ok": url}),
            None => json!({"error": "Invalid URL", "code": "ERR_INVALID_URL"}),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn bodies() {
    for case in golden("copilot-body") {
        let body = &case["i"]["body"];
        let text = match case["i"]["text"].as_str() {
            Some("$json") => Some(js::stringify(body)),
            Some("$padded") => Some(format!("  {} ", js::stringify(body))),
            Some(other) => Some(other.to_owned()),
            None => None,
        };
        let got = copilot_body(api(case["i"]["api"].as_str().unwrap_or("")), body, text.as_deref());
        same(&case["i"], &json!({"ok": got.or(text)}), &case["o"]);
    }
}

#[test]
fn model_requests() {
    for case in golden("copilot-model-request") {
        same(&case, &json!(is_model_request(case["i"].as_str().unwrap_or(""))), &case["o"]);
    }
}
