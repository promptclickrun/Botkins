//! Replays the golden fitting scenarios (`harness/botkins-context.mjs`): a session's requests one after another.
mod common;

use bk_gateway::context::BotkinsContexts;
use bk_gateway::fit::fit_botkins_request;
use bk_gateway::request_prompt::Api;
use common::{api_of, expand, golden, js_json, same};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const PNG: &str = "AAAA";

/// One tool call and its result, in a format's own words.
fn exchange(api: Api, id: &str, spec: &Value) -> Vec<Value> {
    let tool = spec["tool"].as_str().unwrap_or("read");
    let args = if spec.get("args").is_some() { spec["args"].clone() } else { json!({"filePath": format!("/f{id}")}) };
    let text = if spec.get("text").is_some() { expand(&spec["text"]) } else { Value::from("line of output\n".repeat(140)) };
    let images = spec["images"].as_u64().unwrap_or(0);
    let mark = spec["mark"] == true;
    let plain = spec["plain"] == true;
    let arg_text = js_json(&args);
    let parts = |kind: Api| -> Value {
        let mut first = json!({"type": if kind == Api::Responses { "input_text" } else { "text" }, "text": text});
        if mark {
            first["cache_control"] = json!({"type": "ephemeral"});
        }
        let mut list = vec![first];
        for _ in 0..images {
            list.push(match kind {
                Api::Messages => json!({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG}}),
                Api::Responses => json!({"type": "input_image", "image_url": "data:image/png;base64,AAAA"}),
                Api::Chat => json!({"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}),
            });
        }
        Value::Array(list)
    };
    match api {
        Api::Messages => vec![
            json!({"role": "assistant", "content": [{"type": "text", "text": "calling"}, {"type": "tool_use", "id": id, "name": tool, "input": args}]}),
            json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": id, "content": if plain { text.clone() } else { parts(Api::Messages) }}]}),
        ],
        Api::Responses => vec![
            json!({"type": "function_call", "call_id": id, "name": tool, "arguments": arg_text}),
            json!({"type": "function_call_output", "call_id": id, "output": if plain { text.clone() } else { parts(Api::Responses) }}),
        ],
        Api::Chat => vec![
            json!({"role": "assistant", "content": null, "tool_calls": [{"id": id, "type": "function", "function": {"name": tool, "arguments": arg_text}}]}),
            json!({"role": "tool", "tool_call_id": id, "content": if plain { text.clone() } else { parts(Api::Chat) }}),
        ],
    }
}

fn conversation(api: Api, specs: &Value) -> Value {
    let mut body = match api {
        Api::Messages => json!({"model": "m", "system": "S", "messages": [{"role": "user", "content": "start"}]}),
        Api::Responses => json!({"model": "m", "instructions": "S", "input": [{"role": "user", "content": "start"}]}),
        Api::Chat => json!({"model": "m", "messages": [{"role": "system", "content": "S"}, {"role": "user", "content": "start"}]}),
    };
    let key = if api == Api::Responses { "input" } else { "messages" };
    for pair in specs.as_array().into_iter().flatten() {
        let items = exchange(api, pair[0].as_str().unwrap_or(""), &pair[1]);
        body[key].as_array_mut().expect("a list").extend(items);
    }
    body
}

fn fingerprint(body: &Value) -> Value {
    let whole = js_json(body);
    let hash: String = Sha256::digest(whole.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    json!({"length": bk_base::js::len(&whole), "sha": &hash[..16]})
}

#[test]
fn scenarios() {
    for scenario in golden("fit-scenarios") {
        let api = api_of(scenario["api"].as_str().unwrap_or(""));
        let contexts = BotkinsContexts::new(256, None);
        let bridge = scenario["bridge"].as_str().unwrap_or("");
        if !scenario["settings"].is_null() {
            contexts.set(bridge, scenario["settings"].clone());
        }
        let state = contexts.state(bridge).expect("a state");
        for (at, step) in scenario["log"].as_array().into_iter().flatten().enumerate() {
            let input = &step["in"];
            let mut body = if input.get("body").is_some() { input["body"].clone() } else { conversation(api, &input["specs"]) };
            let mut shared = state.lock().expect("the state");
            let now = input["now"].as_i64().unwrap_or(0);
            let long = input["retention"] == "long";
            let fitted = if input["stateless"] == true {
                fit_botkins_request(&mut body, api, None, long, now, input["warming"] == true)
            } else {
                fit_botkins_request(&mut body, api, Some(&mut shared), long, now, input["warming"] == true)
            };
            let result = json!({"ok": {
                "reapplied": fitted.compacted.reapplied,
                "cleared": fitted.compacted.cleared,
                "reason": fitted.compacted.reason,
                "imagesLeftOut": fitted.images_left_out,
                "changed": fitted.changed,
            }});
            let label = json!({"scenario": scenario["name"], "step": at});
            same(&label, &result, &step["out"]["result"]);
            same(&label, &fingerprint(&body), &step["out"]["body"]);
            let cleared = Value::Array(shared.cleared.iter().map(|(key, stub)| json!([key, stub])).collect());
            let snapshot = json!({
                "cleared": common::digest(&cleared),
                "evicted": shared.images.evicted.iter().collect::<Vec<_>>(),
                "resultsAtSweep": shared.results_at_sweep,
                "lastAt": shared.last_at,
            });
            same(&label, &snapshot, &step["out"]["state"]);
        }
    }
}
