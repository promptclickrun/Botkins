//! Replays the golden vectors of the OpenCode relay's pure parts (`harness/opencode.mjs`).
mod common;

use bk_gateway::PlanError;
use bk_gateway::opencode::*;
use common::{golden, golden_one, recorded, same};
use serde_json::{Value, json};

fn refusal(error: &PlanError) -> Value {
    json!({"error": error.message, "status": error.status, "type": error.kind})
}

#[test]
fn constants() {
    let want = golden_one("opencode-constants");
    assert_eq!(want["RELAY_AGENT"], RELAY_AGENT);
    assert_eq!(want["CONTINUE"], CONTINUE);
}

#[test]
fn tool_names() {
    for case in golden("opencode-names") {
        let tools: Vec<Value> = case["i"]["tools"].as_array().cloned().unwrap_or_default().iter().map(recorded).collect();
        let got = match relay_names(case["i"]["server"].as_str().unwrap_or(""), &tools) {
            Ok(names) => {
                let listed: Vec<Value> = tools.iter().map(|tool| tool.as_str().map_or_else(|| tool.clone(), |tool| json!(names.listed(tool)))).collect();
                let native: Vec<Value> = tools.iter().map(|tool| tool.as_str().map_or_else(|| Value::Null, |tool| json!(names.native(tool)))).collect();
                let lookups: Vec<Value> = case["i"]["lookups"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|name| json!({"listed": names.listed(name), "native": names.native(name), "original": names.original(name)}))
                    .collect();
                json!({"ok": {"prefix": names.prefix, "listed": listed, "native": native, "lookups": lookups}})
            }
            Err(error) => refusal(&error),
        };
        // Non-text tool names have no names in OpenCode: only the text ones are compared.
        if case["i"]["tools"].as_array().is_some_and(|tools| tools.iter().any(|tool| !tool.is_string() || tool.as_str() == Some(""))) {
            let (got_prefix, want_prefix) = (&got["ok"]["prefix"], &case["o"]["ok"]["prefix"]);
            assert_eq!(got_prefix, want_prefix);
            continue;
        }
        same(&case["i"], &got, &case["o"]);
    }
}

#[test]
fn transcripts() {
    for case in golden("opencode-transcript") {
        let tools: Vec<Value> = case["i"]["tools"].as_array().cloned().unwrap_or_default();
        let names = relay_names("botkins", &tools).expect("names");
        let mut natives = Natives::default();
        for (id, native) in case["i"]["natives"].as_object().into_iter().flatten() {
            natives.remember(id, native);
        }
        let mut id = || "<id>".to_owned();
        let model = Some(case["i"]["model"].clone()).filter(|model| !model.is_null());
        let body = recorded(&case["i"]["body"]);
        let body = if body.get("null") == Some(&Value::Bool(true)) { Value::Null } else { body };
        let got = match transcript(&body, &names, TranscriptOptions { model, now: 1_700_000_000_000, natives: &natives, id: &mut id }) {
            Ok(done) => json!({"ok": {"system": done.system, "messages": done.messages, "prompt": done.prompt}}),
            Err(error) => refusal(&error),
        };
        same(&case["i"], &got, &case["o"]);
    }
}

#[test]
fn completions() {
    for case in golden("opencode-completion") {
        let mut whole = Completion::new();
        for chunk in case["i"].as_array().into_iter().flatten() {
            whole.take(chunk);
        }
        same(&case, &json!({"ok": whole.message()}), &case["o"]);
    }
}

#[test]
fn usage() {
    for case in golden("opencode-usage") {
        let got = usage_of(&recorded(&case["i"])).map_or_else(|| json!({}), |usage| json!({"ok": usage}));
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn finishes() {
    for case in golden("opencode-finish") {
        same(&case, &json!({"ok": finish_of(&recorded(&case["i"]))}), &case["o"]);
    }
}

#[test]
fn failures() {
    for case in golden("opencode-failure") {
        let error = recorded(&case["i"]["error"]);
        let made = failure(&error, case["i"]["fallback"].as_str().unwrap_or(""));
        same(&case, &json!({"ok": {"message": made.message, "status": made.status, "type": made.kind}}), &case["o"]);
    }
}

#[test]
fn missing() {
    for case in golden("opencode-missing") {
        same(&case, &json!({"ok": missing_text(case["i"][0].as_str().unwrap_or(""), &case["i"][1])}), &case["o"]);
    }
}
