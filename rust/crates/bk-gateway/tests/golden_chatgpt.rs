//! Replays the golden vectors of the ChatGPT plan request helpers (`harness/chatgpt.mjs`).
mod common;

use std::sync::{Arc, Mutex};

use bk_gateway::Transform;
use bk_gateway::chatgpt::{CompleteOutput, open_ai_request, plan_request, session_of, sign_in};
use common::{golden, same};
use serde_json::{Value, json};

fn refusal(error: &bk_gateway::PlanError) -> Value {
    json!({"error": error.message, "status": error.status, "type": error.kind})
}

#[test]
fn signing_in() {
    for case in golden("chatgpt-signin") {
        let home = tempfile::tempdir().expect("a folder");
        if let Some(content) = case["i"]["content"].as_str() {
            std::fs::write(home.path().join("auth.json"), content).expect("auth.json");
        }
        let got = match sign_in(home.path()) {
            Ok(auth) => json!({"ok": {"token": auth.token, "account": auth.account, "expiresAt": auth.expires_at}}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn open_ai_requests() {
    for case in golden("chatgpt-open-ai") {
        let got = open_ai_request(&case["i"]).unwrap_or_else(|| json!({"same": true}));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn plan_requests() {
    for case in golden("chatgpt-plan") {
        let got = match plan_request(&case["i"]) {
            Ok(body) => json!({"ok": body}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn sessions() {
    for case in golden("chatgpt-session") {
        same(&case, &json!({"ok": session_of(&case["i"]).unwrap_or_default()}), &case["o"]);
    }
}

#[test]
fn complete_output() {
    for case in golden("chatgpt-output") {
        let finished = Arc::new(Mutex::new(None));
        let mut stream = CompleteOutput::capturing(finished.clone());
        let bytes = case["i"]["text"].as_str().unwrap_or("").as_bytes();
        let cuts: Vec<usize> = case["i"]["cuts"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|cut| cut as usize).collect();
        let mut out = Vec::new();
        let mut last = 0;
        for cut in cuts.iter().copied().chain([bytes.len()]) {
            out.extend(stream.push(&bytes[last..cut]));
            last = cut;
        }
        out.extend(stream.finish());
        let text = String::from_utf8(out).expect("text");
        let seen: Vec<Value> = finished.lock().expect("the response").iter().cloned().collect();
        // The JavaScript test tells every finished response; this port keeps the last.
        let want_seen: Vec<Value> = case["o"]["ok"]["seen"].as_array().into_iter().flatten().last().cloned().into_iter().collect();
        same(&json!({"name": case["i"]["name"], "cuts": case["i"]["cuts"]}), &json!({"text": text}), &json!({"text": case["o"]["ok"]["text"]}));
        same(&case["i"]["name"], &json!(seen), &json!(want_seen));
    }
}
