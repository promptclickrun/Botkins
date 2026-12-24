//! One request answered with one run of the stand-in for Claude Code (ported from desktop/test/harness.test.mjs).

#![cfg(unix)]

mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_claude::{frames::frames, outline::session_id_for, tools::ToolNames, turn::claude_turn};
use support::*;
use tokio_util::sync::CancellationToken;

fn types(events: &[Value]) -> Vec<&str> {
    events.iter().map(|event| event["type"].as_str().unwrap()).collect()
}

/// The turns of a conversation as the run is sent them.
fn sent(messages: Value) -> Vec<Value> {
    frames(&messages, &ToolNames::new(&json!([{ "name": "lookup", "input_schema": {} }])).unwrap(), None, false).unwrap()
}

fn failed(result: &Result<(), bk_claude::error::PlanError>, status: u16, kind: &str) -> String {
    let error = result.as_ref().expect_err("the turn should have failed");
    assert_eq!((error.status, error.kind.as_str()), (status, kind), "{error}");
    error.message.clone()
}

#[tokio::test]
async fn a_text_reply_comes_back_as_anthropic_stream_events_in_order() {
    let session = Session::new("text");
    let (result, recorder) = session.turn(body()).await;
    result.unwrap();
    assert_eq!(types(&recorder.events), ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert_eq!(recorder.events[2]["delta"]["text"], "Hello");
    assert_eq!(recorder.events[4]["delta"]["stop_reason"], "end_turn");
}

#[tokio::test]
async fn a_tool_reply_names_the_tool_as_the_runtime_knows_it_without_the_prefix() {
    let session = Session::new("tool");
    let (result, recorder) = session.turn(body()).await;
    result.unwrap();
    let start = recorder.events.iter().find(|event| event["type"] == "content_block_start").unwrap();
    assert_eq!(start["content_block"]["type"], "tool_use");
    assert_eq!(start["content_block"]["name"], "lookup");
    assert_eq!(start["content_block"]["id"], "toolu_fake", "the rest of the block is as it came");
    let pieces: Vec<&str> =
        recorder.events.iter().filter(|event| event["type"] == "content_block_delta").map(|event| event["delta"]["partial_json"].as_str().unwrap()).collect();
    assert_eq!(pieces, ["{\"que", "ry\":\"x", "\"}"]);
    assert_eq!(recorder.events[recorder.events.len() - 2]["delta"]["stop_reason"], "tool_use");
}

#[tokio::test]
async fn the_program_is_told_the_conversation_the_system_prompt_and_the_tools() {
    let session = Session::new("text");
    let mut request = body();
    request["output_config"] = json!({ "effort": "high" });
    request["thinking"] = json!({ "type": "adaptive", "display": "summarized" });
    request["max_tokens"] = json!(64000);
    session.turn(request).await.0.unwrap();
    let log = session.ran().await;
    assert_eq!(log["systemPrompt"], "Be brief.\n\nUse the tools.", "the system text is joined into the one file");
    assert_eq!(log["frames"], json!(sent(body()["messages"].clone())));
    let argv: Vec<&str> = log["argv"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap()).collect();
    let after = |flag: &str| argv[argv.iter().position(|arg| *arg == flag).unwrap() + 1];
    let frames = sent(body()["messages"].clone());
    assert_eq!(after("--session-id"), session_id_for("Be brief.\n\nUse the tools.", frames.first()));
    assert!(!argv.contains(&"--effort"));
    assert_eq!(log["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "high", "the thinking level asked for, over the one left in the environment");
    assert_eq!(log["env"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "64000", "the reply room the runtime asked for");
    // What else the request asked for travels in a settings file, as extra fields for Claude Code's own request.
    let extra: Value = serde_json::from_str(log["settings"]["env"]["CLAUDE_CODE_EXTRA_BODY"].as_str().unwrap()).unwrap();
    assert_eq!(extra["thinking"], json!({ "type": "adaptive", "display": "summarized" }));
    assert_eq!(extra["output_config"], json!({ "effort": "high" }));
    assert_eq!(extra["max_tokens"], 64000);
    assert_eq!(
        extra["tools"],
        json!([{ "name": "mcp__botkins__lookup", "description": "Looks something up.", "input_schema": { "type": "object", "properties": { "query": { "type": "string" } } } }])
    );
    assert_eq!(after("--model"), "claude-test");
    // The tool server in the config is the bridge's, with its one-time secret in a header.
    let server = &log["mcpConfig"]["mcpServers"]["botkins"];
    assert_eq!(log["mcpConfig"]["mcpServers"].as_object().unwrap().len(), 1);
    assert_eq!(server["type"], "http");
    assert!(server["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    assert_eq!(server["headers"]["x-secret"], "made-up");
    assert!(!argv.iter().any(|arg| arg.contains("made-up")), "the secret is not on the command line");
    assert_eq!(log["tools"], json!(["lookup"]), "the tool server lists the runtime's tools to the program");
    assert_eq!(log["toolCall"]["isError"], true, "and refuses to run one");
    assert!(log["toolCall"]["content"][0]["text"].as_str().unwrap().contains("Denied"));
    assert_eq!(session.bridge.opened.lock().unwrap().clone(), vec![vec!["lookup".to_owned()]]);
    assert_eq!(session.bridge.endpoints.lock().unwrap()[0].closed.load(std::sync::atomic::Ordering::SeqCst), 1, "the address is closed when the run is over");
}

#[tokio::test]
async fn a_request_without_tools_gives_the_program_an_empty_tool_list() {
    let session = Session::new("text");
    let mut request = body();
    request.as_object_mut().unwrap().remove("tools");
    session.turn(request).await.0.unwrap();
    assert_eq!(session.ran().await["mcpConfig"], json!({ "mcpServers": {} }));
    assert!(session.bridge.opened.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_conversation_with_earlier_turns_is_replayed_each_replayed_turn_waiting_for_its_acknowledgement() {
    let session = Session::new("text");
    let messages = json!([{ "role": "user", "content": "first" }, { "role": "assistant", "content": "answer" }, { "role": "user", "content": "second" }]);
    let mut request = body();
    request["messages"] = messages.clone();
    let (result, recorder) = session.turn(request).await;
    result.unwrap();
    let log = session.ran().await;
    let turns = sent(messages);
    let mut first = turns[0].clone();
    first["shouldQuery"] = json!(false);
    assert_eq!(log["frames"], json!([first, turns[1], turns[2]]));
    assert!(log["frames"][2].get("shouldQuery").is_none(), "only the last turn is asked to be answered");
    // The stand-in holds its acknowledgement back for a moment; the next frame must not come before it.
    assert!(log["ackTimes"][0].as_i64().unwrap() - log["frameTimes"][0].as_i64().unwrap() >= 50);
    assert!(log["frameTimes"][1].as_i64().unwrap() >= log["ackTimes"][0].as_i64().unwrap(), "nothing was sent before the acknowledgement");
    assert_eq!(recorder.events.last().unwrap()["type"], "message_stop");
}

#[tokio::test]
async fn the_program_is_named_for_botkins_whatever_name_the_surrounding_environment_gave_it() {
    let session = Session::new("text");
    session.turn(body()).await.0.unwrap();
    let env = &session.ran().await["env"];
    assert_eq!(env["CLAUDE_CODE_ENTRYPOINT"], "botkins");
    assert_eq!(env["CLAUDE_CODE_DISABLE_ARTIFACT"], "1");
    assert_eq!(env["CLAUDE_CODE_MAX_RETRIES"], "0", "the runtime owns retries");
    assert_eq!(env["CLAUDE_CODE_TETHER_LIVE"], "0", "one-shot stateless runs disable server threading");
    assert_eq!(env["CLAUDE_CODE_EXTRA_BODY"], Value::Null, "an extra request body left in the environment is dropped");
    assert_eq!(env["CLAUDE_CODE_EFFORT_LEVEL"], Value::Null, "and so is a thinking level nobody asked this run for");
    assert_eq!(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], Value::Null);
}

#[tokio::test]
async fn the_caller_is_told_the_reply_is_whole_at_once_and_then_what_claude_code_said_of_its_models() {
    let session = Session::new("text");
    let mut recorder = Recorder { wants_report: true, ..Recorder::default() };
    claude_turn(&body(), &session.options, &mut recorder).await.unwrap();
    assert_eq!(recorder.order.iter().rev().take(3).rev().cloned().collect::<Vec<_>>(), ["event:message_stop", "ended", "report"]);
    assert_eq!(recorder.reports, [json!({ "claude-fake": { "inputTokens": 3, "outputTokens": 2, "contextWindow": 1000000, "maxOutputTokens": 128000 } })]);
}

#[tokio::test]
async fn a_run_that_never_says_what_it_used_ends_the_request_all_the_same_and_soon() {
    for (when, report_for) in [("none", Duration::from_millis(4000)), ("late", Duration::from_millis(150))] {
        let mut session = Session::new("text");
        session.set_env("FAKE_CLAUDE_RESULT", when);
        session.options.report_for = report_for;
        let mut recorder = Recorder { wants_report: true, ..Recorder::default() };
        let began = Instant::now();
        claude_turn(&body(), &session.options, &mut recorder).await.unwrap();
        assert!(recorder.reports.is_empty(), "{when}");
        assert!(began.elapsed() < Duration::from_millis(2500), "{when}: the wait for a report is short");
        let pid = session.ran().await["pid"].as_u64().unwrap();
        until("the run to be over", || !alive(pid)).await;
    }
}

#[tokio::test]
async fn without_a_report_to_make_the_run_is_over_at_the_replys_end() {
    let mut session = Session::new("text");
    session.set_env("FAKE_CLAUDE_RESULT", "late");
    let began = Instant::now();
    session.turn(body()).await.0.unwrap();
    assert!(began.elapsed() < Duration::from_millis(2500));
}

#[tokio::test]
async fn the_temporary_files_are_gone_after_a_reply_and_after_a_failure() {
    let done = Session::new("text");
    done.turn(body()).await.0.unwrap();
    let failed_run = Session::new("auth");
    assert!(failed_run.turn(body()).await.0.is_err());
    for session in [&done, &failed_run] {
        let log = session.ran().await;
        let system = log["systemFile"].as_str().unwrap();
        let mcp = log["mcpFile"].as_str().unwrap();
        assert!(!Path::new(system).exists(), "the system prompt file");
        assert!(!Path::new(mcp).exists(), "the tool server config");
        assert!(!Path::new(system).parent().unwrap().exists(), "the folder they were in");
        let pid = log["pid"].as_u64().unwrap();
        until("the run to be over", || !alive(pid)).await;
    }
}

#[tokio::test]
async fn the_folder_a_run_keeps_its_files_in_is_only_the_persons() {
    use std::os::unix::fs::PermissionsExt;
    let session = Session::new("silent");
    let cancel = CancellationToken::new();
    let mut options = session.options.clone();
    options.signal = cancel.clone();
    let run = tokio::spawn(async move {
        let mut recorder = Recorder::default();
        claude_turn(&body(), &options, &mut recorder).await
    });
    session.ran().await;
    cancel.cancel();
    assert_eq!(run.await.unwrap().unwrap_err().status, 499);
    let tmp = session.dir.path().join("claude-tmp");
    assert_eq!(std::fs::metadata(&tmp).unwrap().permissions().mode() & 0o777, 0o700);
}

#[tokio::test]
async fn a_program_that_is_not_signed_in_is_a_401_with_anthropics_kind_of_error() {
    let session = Session::new("auth");
    let (result, recorder) = session.turn(body()).await;
    assert!(failed(&result, 401, "authentication_error").contains("isn't signed in"));
    assert!(recorder.events.is_empty(), "nothing was passed on");
}

#[tokio::test]
async fn a_request_billed_as_extra_usage_with_none_left_is_a_final_402() {
    let session = Session::new("extra");
    let (result, _) = session.turn(body()).await;
    assert!(failed(&result, 402, "billing_error").starts_with("API Error: 400 You're out of extra usage."));
}

#[tokio::test]
async fn a_result_that_is_only_an_error_is_a_500_that_says_what_claude_code_said() {
    let session = Session::new("failed");
    let (result, _) = session.turn(body()).await;
    assert_eq!(failed(&result, 500, "api_error"), "The model said no.");
}

#[tokio::test]
async fn a_program_that_stops_before_it_answers_is_a_500_and_one_that_stops_in_the_middle_of_a_reply_is_too() {
    let (result, _) = Session::new("crash").turn(body()).await;
    assert_eq!(failed(&result, 500, "api_error"), "Claude Code stopped before it answered. fake claude: something broke");
    let (result, recorder) = Session::new("cut").turn(body()).await;
    assert!(failed(&result, 500, "api_error").starts_with("Claude Code stopped in the middle of its reply."));
    assert_eq!(recorder.events.len(), 3, "what was said before it stopped was passed on");
}

#[tokio::test]
async fn a_program_that_says_nothing_is_waited_for_until_the_request_is_cancelled() {
    let session = Session::new("silent");
    let cancel = CancellationToken::new();
    let mut options = session.options.clone();
    options.signal = cancel.clone();
    let run = tokio::spawn(async move {
        let mut recorder = Recorder::default();
        claude_turn(&body(), &options, &mut recorder).await
    });
    let pid = session.ran().await["pid"].as_u64().unwrap();
    assert!(alive(pid));
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(alive(pid), "it was not stopped for being quiet");
    assert!(!run.is_finished());
    cancel.cancel();
    let error = run.await.unwrap().unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (499, "The request was cancelled."));
    until("the program to stop", || !alive(pid)).await;
}

#[tokio::test]
async fn a_turn_dropped_halfway_ends_its_program_and_removes_its_files() {
    let session = Session::new("silent");
    let options = session.options.clone();
    let run = tokio::spawn(async move {
        let mut recorder = Recorder::default();
        claude_turn(&body(), &options, &mut recorder).await
    });
    let log = session.ran().await;
    let pid = log["pid"].as_u64().unwrap();
    assert!(alive(pid));
    run.abort();
    until("the program to stop", || !alive(pid)).await;
    assert!(!Path::new(log["systemFile"].as_str().unwrap()).exists());
}

#[tokio::test]
async fn the_turn_refuses_when_it_has_no_program_no_model_or_no_conversation_to_answer() {
    let mut session = Session::new("text");
    session.options.file = String::new();
    let (result, _) = session.turn(body()).await;
    assert!(failed(&result, 503, "api_error").contains("isn't installed"));
    session.options.file = "claude".to_owned();
    let mut nameless = body();
    nameless["model"] = json!("");
    assert_eq!(failed(&session.turn(nameless).await.0, 400, "invalid_request_error"), "No model was named.");
    let mut last = body();
    last["messages"] = json!([{ "role": "assistant", "content": "x" }]);
    failed(&session.turn(last).await.0, 400, "invalid_request_error");
    assert!(!session.log_file.exists(), "nothing was started");
}

#[tokio::test]
async fn a_program_that_cannot_be_started_is_a_503() {
    let mut session = Session::new("text");
    session.options.launcher = Some(std::sync::Arc::new(|mut launch| {
        launch.command.file = "/no/such/program".to_owned();
        launch
    }));
    let (result, _) = session.turn(body()).await;
    assert_eq!(failed(&result, 503, "api_error"), "Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup.");
}

#[tokio::test]
async fn a_tool_server_that_cannot_open_fails_the_turn_with_its_words() {
    let session = Session::new("text");
    *session.bridge.fail.lock().unwrap() = true;
    let (result, _) = session.turn(body()).await;
    assert_eq!(failed(&result, 500, "api_error"), "The tool server wouldn't start.");
    assert!(!session.log_file.exists());
}
