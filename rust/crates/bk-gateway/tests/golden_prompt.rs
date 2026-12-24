//! Replays the golden vectors of the request prompt helpers (`harness/request-prompt.mjs`).
mod common;

use bk_gateway::request_prompt::{Api, leading_system_text, set_output_schema, set_request_prompt};
use common::{golden, same};
use serde_json::{Value, json};

fn api(name: &str) -> Api {
    match name {
        "messages" => Api::Messages,
        "responses" => Api::Responses,
        _ => Api::Chat,
    }
}

#[test]
fn leading_text() {
    for case in golden("prompt-leading") {
        let got = leading_system_text(&case["i"]["body"], api(case["i"]["api"].as_str().unwrap_or("")));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn setting_the_prompt() {
    for case in golden("prompt-set") {
        let mut body = case["i"]["body"].clone();
        let done = set_request_prompt(
            &mut body,
            api(case["i"]["api"].as_str().unwrap_or("")),
            case["i"]["prompt"].as_str().unwrap_or(""),
            case["i"]["removeDateFrames"] == true,
        );
        let got = match done {
            Ok(()) => json!({"ok": body}),
            Err(error) => json!({"error": error.to_string()}),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn setting_the_schema() {
    for case in golden("prompt-schema") {
        let mut body = case["i"]["body"].clone();
        let schema: Option<&Value> = Some(&case["i"]["schema"]).filter(|schema| !schema.is_null());
        set_output_schema(&mut body, api(case["i"]["api"].as_str().unwrap_or("")), schema);
        same(&case, &json!({"ok": body}), &case["o"]);
    }
}
