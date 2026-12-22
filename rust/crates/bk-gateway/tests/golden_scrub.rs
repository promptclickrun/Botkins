//! Replays the golden vectors of the prompt scrubbing (`harness/botkins-scrub.mjs`).
mod common;

use bk_gateway::scrub::{Dropped, TrustedPrompts, UNTRUSTED_MESSAGE, UntrustedPrompt, scrub_botkins_request, scrub_system_text};
use bk_gateway::sessions::SessionRoute;
use common::{api_of as api, golden, recorded, same};
use serde_json::{Value, json};

fn registry(list: &Value) -> TrustedPrompts {
    let mut trusted = TrustedPrompts::default();
    for (at, text) in list.as_array().into_iter().flatten().enumerate() {
        trusted.set(&format!("k{at}"), text.as_str().unwrap_or_default());
    }
    trusted
}

fn dropped(list: &[Dropped]) -> Value {
    Value::Array(list.iter().map(|each| json!({"name": each.name, "text": each.text})).collect())
}

fn refusal(error: &UntrustedPrompt) -> Value {
    json!({"error": UNTRUSTED_MESSAGE, "reason": error.reason})
}

#[test]
fn system_text() {
    for case in golden("scrub-text") {
        let trusted = registry(&case["i"]["trusted"]);
        let got = match scrub_system_text(&recorded(&case["i"]["text"]), &trusted) {
            Ok((kept, gone)) => json!({"ok": {"kept": kept, "dropped": dropped(&gone)}}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn requests() {
    for case in golden("scrub-request") {
        // An unknown request format can't be named: the `Api` type has only the three.
        if case["i"]["api"] == "weird" {
            continue;
        }
        let mut body = recorded(&case["i"]["body"]);
        let trusted = registry(&case["i"]["trusted"]);
        let got = match scrub_botkins_request(&mut body, api(case["i"]["api"].as_str().unwrap_or("")), &trusted, None) {
            Ok(gone) => json!({"ok": {"dropped": dropped(&gone), "body": body}}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

fn names(list: &Value) -> Option<Vec<String>> {
    list.as_array().map(|list| list.iter().filter_map(|each| each.as_str().map(str::to_owned)).collect())
}

#[test]
fn sessions() {
    for case in golden("scrub-session") {
        if case["i"]["api"] == "weird" {
            continue;
        }
        let mut body = case["i"]["body"].clone();
        let trusted = registry(&case["i"]["trusted"]);
        let session = &case["i"]["session"];
        let route = SessionRoute {
            prompt: session["prompt"].as_str().unwrap_or_default().to_owned(),
            compaction_prompt: session["compactionPrompt"].as_str().map(str::to_owned),
            output_schema: (!session["outputSchema"].is_null()).then(|| session["outputSchema"].clone()),
            plan_tools: names(&session["allowedPlanTools"]),
            denied_tools: names(&session["deniedNativeTools"]).unwrap_or_default(),
            ..SessionRoute::default()
        };
        let got = match scrub_botkins_request(&mut body, api(case["i"]["api"].as_str().unwrap_or("")), &trusted, Some(&route)) {
            Ok(gone) => json!({"ok": {"dropped": dropped(&gone), "body": body}}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn trusted_prompts() {
    let log = golden("scrub-trusted");
    let mut trusted = TrustedPrompts::default();
    let mut want = log.iter();
    let mut expect = |got: Value| {
        let case = want.next().expect("a recorded step");
        same(case, &json!({"ok": got}), &case["o"]);
    };
    expect(json!(trusted.len()));
    for (key, text) in [("a", "abc"), ("b", "abcdef"), ("c", ""), ("e", "xyz")] {
        trusted.set(key, text);
    }
    expect(json!(trusted.len()));
    for text in ["abcdefg", "abcd", "ab", "xyz", "", "zzz"] {
        expect(json!(trusted.prefix_of(text)));
        expect(json!(trusted.has(text)));
    }
    trusted.delete("b");
    expect(json!(trusted.prefix_of("abcdefg")));
    trusted.set("a", "new");
    expect(json!([trusted.prefix_of("abc"), trusted.prefix_of("new"), trusted.len()]));
    trusted.clear();
    expect(json!(trusted.len()));
}
