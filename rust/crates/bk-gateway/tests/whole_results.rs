//! What a bot looked up stays in its conversation until the chat is compacted as the person set it: the gateway takes
//! no tool result out, at no size and after no rest. A chat that an earlier release cleared results of gets them back.
mod common;

use bk_gateway::{BotkinsContexts, context::ContextState, fit::fit_botkins_request, request_prompt::Api};
use common::js_json;
use serde_json::{Value, json};

const FORMATS: [Api; 3] = [Api::Messages, Api::Responses, Api::Chat];
const HOUR: i64 = 3_600_000;
const T0: i64 = 1_800_000_000_000;
const STUB: &str = "[Micro-compacted read output (/a): ~13,000 tokens cleared. Re-run the tool or read the saved output file if you need these details again.]";

fn list(api: Api) -> &'static str {
    if api == Api::Responses { "input" } else { "messages" }
}

fn start(api: Api) -> Value {
    match api {
        Api::Messages => json!({"model": "m", "system": "S", "max_tokens": 32_000, "messages": []}),
        Api::Responses => json!({"model": "m", "instructions": "S", "max_output_tokens": 32_000, "input": []}),
        Api::Chat => json!({"model": "m", "max_tokens": 32_000, "messages": [{"role": "system", "content": "S"}]}),
    }
}

fn add(body: &mut Value, api: Api, items: Vec<Value>) {
    body[list(api)].as_array_mut().expect("a list").extend(items);
}

fn says(body: &mut Value, api: Api, text: &str) {
    add(body, api, vec![json!({"role": "user", "content": text})]);
}

/// One reply with a call for each id, and their results of `size` bytes, as an engine sends them.
fn looks_up(body: &mut Value, api: Api, ids: &[String], size: usize) {
    let text = |id: &str| format!("{id} {}", "x".repeat(size));
    let items = match api {
        Api::Messages => vec![
            json!({"role": "assistant", "content": ids.iter().map(|id| json!({"type": "tool_use", "id": id, "name": "read", "input": {"path": "/a"}})).collect::<Vec<_>>()}),
            json!({"role": "user", "content": ids.iter().map(|id| json!({"type": "tool_result", "tool_use_id": id, "content": [{"type": "text", "text": text(id)}]})).collect::<Vec<_>>()}),
        ],
        Api::Responses => ids
            .iter()
            .map(|id| json!({"type": "function_call", "call_id": id, "name": "read", "arguments": "{\"path\":\"/a\"}"}))
            .chain(ids.iter().map(|id| json!({"type": "function_call_output", "call_id": id, "output": text(id)})))
            .collect(),
        Api::Chat => {
            let calls: Vec<Value> =
                ids.iter().map(|id| json!({"id": id, "type": "function", "function": {"name": "read", "arguments": "{\"path\":\"/a\"}"}})).collect();
            let mut items = vec![json!({"role": "assistant", "content": null, "tool_calls": calls})];
            items.extend(ids.iter().map(|id| json!({"role": "tool", "tool_call_id": id, "content": text(id)})));
            items
        }
    };
    add(body, api, items);
}

fn ids(from: usize, count: usize) -> Vec<String> {
    (from..from + count).map(|at| format!("call_{at}")).collect()
}

fn settings(window: u64) -> Value {
    json!({"contextWindow": window, "compaction": {"triggerPercent": 50, "keepPercent": 20}})
}

fn state(window: u64, cleared: &[String]) -> ContextState {
    let mut state = ContextState { settings: Some(settings(window)), ..ContextState::default() };
    state.cleared.extend(cleared.iter().map(|id| (id.clone(), STUB.to_owned())));
    state
}

/// The request as it goes out.
fn sent(body: &Value, api: Api, state: &mut ContextState, now: i64, warming: bool) -> Value {
    let mut body = body.clone();
    fit_botkins_request(&mut body, api, Some(state), now, warming);
    body
}

fn stubs(body: &Value) -> usize {
    js_json(body).matches("[Micro-compacted ").count()
}

#[test]
fn one_turn_with_twenty_results_keeps_them_all() {
    for api in FORMATS {
        let mut state = state(1_000_000, &[]);
        let mut body = start(api);
        says(&mut body, api, "look at these");
        // 20 results of 13,000 tokens each: 26% of the window.
        looks_up(&mut body, api, &ids(0, 20), 45_500);
        assert_eq!(sent(&body, api, &mut state, T0, false), body);
        says(&mut body, api, "and what did the third one say?");
        assert_eq!(sent(&body, api, &mut state, T0 + 60_000, false), body);
        assert!(state.cleared.is_empty());
    }
}

#[test]
fn a_chat_picked_up_after_its_cache_went_cold_is_sent_whole() {
    for api in FORMATS {
        let mut state = state(1_000_000, &[]);
        let mut body = start(api);
        for turn in 0..10 {
            says(&mut body, api, "next");
            looks_up(&mut body, api, &ids(turn * 4, 4), 20_000);
            assert_eq!(sent(&body, api, &mut state, T0 + turn as i64 * 1000, false), body);
        }
        says(&mut body, api, "good morning");
        assert_eq!(sent(&body, api, &mut state, T0 + 12 * HOUR, false), body);
    }
}

/// No size of the gateway's own: past the set point too, reducing the chat is the engine's.
#[test]
fn no_size_has_results_taken_out() {
    for (window, results) in [(1_000_000, 60), (200_000, 20), (32_000, 20)] {
        let mut state = state(window, &[]);
        let mut body = start(Api::Messages);
        says(&mut body, Api::Messages, "go");
        looks_up(&mut body, Api::Messages, &ids(0, results), 40_000);
        assert_eq!(sent(&body, Api::Messages, &mut state, T0, false), body, "{window}");
    }
}

#[test]
fn cleared_results_come_back_once_when_they_fit() {
    for api in FORMATS {
        let old = ids(0, 14);
        let mut state = state(1_000_000, &old);
        let mut body = start(api);
        says(&mut body, api, "go");
        looks_up(&mut body, api, &ids(0, 20), 45_500);
        says(&mut body, api, "go on");
        let mut first = body.clone();
        let fitted = fit_botkins_request(&mut first, api, Some(&mut state), T0, false);
        assert_eq!(first, body);
        assert!(fitted.changed, "written at once, so a restart sends the same");
        assert!(state.cleared.is_empty());
        // From here on every request starts with the one before it.
        looks_up(&mut body, api, &ids(20, 2), 1000);
        let mut second = body.clone();
        assert!(!fit_botkins_request(&mut second, api, Some(&mut state), T0 + 1000, false).changed);
        let (first, second) = (first[list(api)].as_array().expect("a list"), second[list(api)].as_array().expect("a list"));
        assert_eq!(&second[..first.len()], &first[..]);
    }
}

#[test]
fn cleared_results_stay_out_when_they_would_reach_the_set_point() {
    for api in FORMATS {
        let old = ids(0, 40);
        let mut state = state(1_000_000, &old);
        let mut body = start(api);
        says(&mut body, api, "go");
        // 48 results of 13,000 tokens: 62% of the window with all of them, 10% with the stubs.
        looks_up(&mut body, api, &ids(0, 48), 45_500);
        let first = sent(&body, api, &mut state, T0, false);
        assert_eq!(stubs(&first), 40);
        // The same bytes after a day, and for a keep-alive: the prefix holds.
        assert_eq!(sent(&body, api, &mut state, T0 + 24 * HOUR, false), first);
        assert_eq!(sent(&body, api, &mut state, T0 + 24 * HOUR, true), first);
        assert_eq!(state.cleared.len(), 40);
        // The engine compacted: a summary, and only the newest results.
        let mut after = start(api);
        says(&mut after, api, "<conversation-checkpoint>");
        looks_up(&mut after, api, &ids(38, 10), 45_500);
        assert_eq!(sent(&after, api, &mut state, T0 + 25 * HOUR, false), after);
        assert!(state.cleared.is_empty());
    }
}

/// The engine goes by the size of the last request, which had the stubs. So the results come back only where the whole
/// request, with its reply, is inside the window even when its text is dense.
#[test]
fn a_small_window_never_overflows_from_results_that_come_back() {
    let old = ids(0, 6);
    let mut body = start(Api::Chat);
    says(&mut body, Api::Chat, "go");
    looks_up(&mut body, Api::Chat, &ids(0, 8), 12_000);
    // 27,000 tokens, and a reply of up to 32,000.
    for (settings, back) in [
        (settings(32_000), false),
        (settings(200_000), true),
        // Compaction set late: the set point alone would let it through.
        (json!({"contextWindow": 64_000, "compaction": {"triggerPercent": 95}}), false),
        (json!({"contextWindow": 128_000, "compaction": {"triggerPercent": 95}}), true),
        // A window nobody names is the engine's 128,000.
        (json!({}), true),
        (json!({"contextWindow": null, "compaction": {"triggerPercent": "x"}}), true),
    ] {
        let mut state = state(1, &old);
        state.settings = Some(settings.clone());
        let out = sent(&body, Api::Chat, &mut state, T0, false);
        assert_eq!(stubs(&out), if back { 0 } else { 6 }, "{settings}");
    }
}

#[test]
fn a_keep_alive_or_a_request_without_them_decides_nothing() {
    let old = ids(0, 3);
    let mut state = state(1_000_000, &old);
    let mut body = start(Api::Messages);
    says(&mut body, Api::Messages, "go");
    looks_up(&mut body, Api::Messages, &ids(0, 8), 4000);
    assert_eq!(stubs(&sent(&body, Api::Messages, &mut state, T0, true)), 3, "a keep-alive repeats what was sent");
    let mut title = start(Api::Messages);
    says(&mut title, Api::Messages, "Name this chat.");
    assert_eq!(sent(&title, Api::Messages, &mut state, T0, false), title);
    assert_eq!(state.cleared.len(), 3);
    assert_eq!(sent(&body, Api::Messages, &mut state, T0, false), body);
}

/// A stub takes the place of a result in the result's own form, with the cache mark it had.
#[test]
fn a_stub_keeps_the_form_and_the_cache_mark() {
    let mut state = state(1000, &ids(0, 2));
    let mark = json!({"type": "ephemeral"});
    let body = json!({"messages": [{"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "call_0", "content": [{"type": "text", "text": "x".repeat(9000)}, {"type": "text", "text": "y", "cache_control": mark}]},
        {"type": "tool_result", "tool_use_id": "call_1", "content": "z"},
        {"type": "tool_result", "tool_use_id": null, "content": "w"}
    ]}]});
    let out = sent(&body, Api::Messages, &mut state, T0, false);
    assert_eq!(
        out["messages"][0]["content"],
        json!([
            {"type": "tool_result", "tool_use_id": "call_0", "content": [{"type": "text", "text": STUB, "cache_control": mark}]},
            {"type": "tool_result", "tool_use_id": "call_1", "content": STUB},
            {"type": "tool_result", "tool_use_id": null, "content": "w"}
        ])
    );
}

#[test]
fn a_chat_file_of_an_earlier_release_still_opens() {
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("botkins-1.json");
    let kept =
        json!({"v": 1, "lastAt": T0, "resultsAtSweep": 20, "images": [], "cleared": [["call_0", STUB], ["call_1", STUB]], "meter": [["call_0", "line"]]});
    std::fs::write(&file, kept.to_string()).expect("the file");
    let contexts = BotkinsContexts::new(8, Some(dir.path()));
    contexts.set("botkins-1", settings(1_000_000));
    let state = contexts.state("botkins-1").expect("a state");
    let mut body = start(Api::Messages);
    says(&mut body, Api::Messages, "go");
    looks_up(&mut body, Api::Messages, &ids(0, 8), 4000);
    let whole = body.clone();
    let fitted = fit_botkins_request(&mut body, Api::Messages, Some(&mut state.lock().expect("the state")), T0 + HOUR, false);
    assert_eq!(body, whole);
    contexts.keep("botkins-1", fitted.changed);
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&file).expect("the file")).expect("json");
    assert_eq!((&written["cleared"], &written["meter"]), (&json!([]), &json!([["call_0", "line"]])));
}
