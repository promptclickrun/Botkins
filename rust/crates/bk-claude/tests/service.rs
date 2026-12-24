//! The service answering Messages requests with the stand-in for Claude Code (ported from the gateway and harness tests
//! of the JavaScript: desktop/test/harness.test.mjs).

#![cfg(unix)]

mod support;

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::{Value, json};
use bk_claude::{
    command::Env,
    error::PlanError,
    service::{ClaudeService, MessagesResponse, Provider, RunConfig, ServedReply, ServiceOptions},
};
use futures_util::FutureExt;
use support::*;

#[tokio::test]
async fn a_question_is_answered_as_an_event_stream() {
    let fixture = Fixture::new("text", 0);
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.headers, vec![("content-type".to_owned(), "text/event-stream".to_owned()), ("cache-control".to_owned(), "no-cache".to_owned())]);
    let seen = events(&text_of(response.body).await);
    let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert_eq!(seen[2].1["delta"]["text"], "Hello");
    let ran = fixture.ran().await;
    assert_eq!(ran["env"]["CLAUDE_CODE_ENTRYPOINT"], "botkins");
    assert_eq!(ran["systemPrompt"], "You are a test.");
    assert!(ran["env"]["ANTHROPIC_BASE_URL"].as_str().unwrap().contains("/r/"));
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_request_is_told_the_size_of_the_tools_claude_code_sends() {
    let upstream = axum::Router::new().fallback(|| async { "{}" });
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let fixture = Fixture::new("text", 0);
    fixture.set_env("ANTHROPIC_BASE_URL", &url);
    fixture.set_env("FAKE_CLAUDE_SEND", "1");
    let told: Arc<Mutex<Vec<Value>>> = Arc::default();
    let mut asked = request(question("Hi"));
    asked.on_schema = Some({
        let told = told.clone();
        Arc::new(move |schema| told.lock().unwrap().push(schema))
    });
    let response = fixture.service.messages(asked).await.unwrap();
    text_of(response.body).await;
    let told = told.lock().unwrap().clone();
    assert_eq!((told.len(), &told[0]["tools"]), (1, &json!(1)), "{told:?}");
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_request_that_says_it_is_not_streaming_gets_one_message() {
    let fixture = Fixture::new("text", 0);
    let mut body = question("Hi");
    body["stream"] = json!(false);
    let response = fixture.service.messages(request(body)).await.unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.headers[0], ("content-type".to_owned(), "application/json".to_owned()));
    let text = text_of(response.body).await;
    assert_eq!(response.headers[1].1, text.len().to_string());
    let message: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(message["content"], json!([{ "type": "text", "text": "Hello" }]));
    assert_eq!(message["stop_reason"], "end_turn");
    fixture.service.stop().await;
}

fn failure(result: Result<MessagesResponse, PlanError>) -> PlanError {
    match result {
        Ok(_) => panic!("the request was answered"),
        Err(error) => error,
    }
}

#[tokio::test]
async fn a_path_that_is_not_the_claude_route_is_a_404() {
    let fixture = Fixture::new("text", 0);
    for path in ["/claude/v1/models", "/claude/s//v1/messages", "/openai/v1/messages", "/claude/s/a/b/v1/messages", "/claude/s/a/v1/messages/"] {
        let mut asked = request(question("Hi"));
        asked.path = path.to_owned();
        let error = failure(fixture.service.messages(asked).await);
        assert_eq!((error.status, error.message.as_str()), (404, "Not found"), "{path}");
    }
    for path in ["/claude/v1/messages", "/claude/fast/v1/messages", "/claude/s/chat-1/ultrafast/v1/messages"] {
        let mut asked = request(question("Hi"));
        asked.path = path.to_owned();
        assert_eq!(fixture.service.messages(asked).await.unwrap().status, 200, "{path}");
    }
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_failure_before_the_reply_is_the_error_returned() {
    let fixture = Fixture::new("auth", 0);
    let error = failure(fixture.service.messages(request(question("Hi"))).await);
    assert_eq!((error.status, error.kind.as_str()), (401, "authentication_error"));
    assert_eq!(error.body()["type"], "error");
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_program_that_is_not_installed_is_a_503() {
    let fixture = Fixture::new("text", 0);
    let service = {
        let provider: Provider = Arc::new(|| {
            async { Ok(RunConfig { file: None, env: Env::new(), cwd: std::env::temp_dir(), tmp: None, bridge: Arc::new(FakeBridge::default()), report: None }) }
                .boxed()
        });
        ClaudeService::new(provider, ServiceOptions::new(log()))
    };
    let error = failure(service.messages(request(question("Hi"))).await);
    assert_eq!(error.status, 503);
    assert_eq!(
        error.message,
        "Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup, then sign in under Settings › Model providers."
    );
    // A provider that fails fails the request with its own error.
    let provider: Provider = Arc::new(|| async { Err(PlanError::new(500, "api_error", "The finder said no.")) }.boxed());
    let error = failure(ClaudeService::new(provider, ServiceOptions::new(log())).messages(request(question("Hi"))).await);
    assert_eq!(error.message, "The finder said no.");
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_failure_after_the_reply_began_ends_the_stream_with_an_error_event() {
    let fixture = Fixture::new("cut", 0);
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    assert_eq!(response.status, 200);
    let seen = events(&text_of(response.body).await);
    let (name, data) = seen.last().unwrap();
    assert_eq!(name, "error");
    assert_eq!(data["type"], "error");
    assert_eq!(data["error"]["type"], "api_error");
    assert!(data["error"]["message"].as_str().unwrap().starts_with("Claude Code stopped in the middle of its reply."));
    assert_eq!(seen[0].0, "message_start");
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_client_that_hangs_up_ends_its_request_and_nothing_else() {
    let fixture = Fixture::new("silent", 0);
    let asked = request(question("Hi"));
    let hang_up = asked.signal.clone();
    let service = fixture.service.clone();
    let waiting = tokio::spawn(async move { service.messages(asked).await });
    let pid = fixture.ran().await["pid"].as_u64().unwrap();
    assert!(alive(pid));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!waiting.is_finished(), "a quiet model is not a failed one");
    hang_up.cancel();
    let error = failure(waiting.await.unwrap());
    assert_eq!((error.status, error.message.as_str()), (499, "The request was cancelled."));
    until("the program to stop", || !alive(pid)).await;
    // The service still answers the next request.
    fixture.set_env("FAKE_CLAUDE", "text");
    assert_eq!(fixture.service.messages(request(question("Again"))).await.unwrap().status, 200);
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_stream_dropped_by_its_client_ends_the_run() {
    let fixture = Fixture::new("text", 0);
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    drop(response);
    // Nothing is left over: the run ends by itself, and its files are gone.
    until("no program to run", || running(fixture.dir.path()) == 0).await;
    fixture.service.stop().await;
}

#[tokio::test]
async fn warmed_runs_wait_for_a_request_and_stop_leaves_none() {
    let fixture = Fixture::new("text", 2);
    fixture.service.warm("claude-fake").await;
    until("two waiting programs", || running(fixture.dir.path()) == 2).await;
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    assert_eq!(events(&text_of(response.body).await)[0].0, "message_start");
    fixture.service.stop().await;
    until("no program left", || running(fixture.dir.path()) == 0).await;
    assert_eq!(fixture.service.relay().base_url(), None);
}

#[tokio::test]
async fn warming_never_fails_a_chat() {
    let provider: Provider = Arc::new(|| async { Err(PlanError::api("no run here")) }.boxed());
    let service = ClaudeService::new(provider, ServiceOptions::new(log()));
    service.warm("claude-fake").await;
    // And with no waiting runs it does nothing at all.
    let fixture = Fixture::new("text", 0);
    fixture.service.warm("claude-fake").await;
    assert_eq!(running(fixture.dir.path()), 0);
    service.stop().await;
    fixture.service.stop().await;
}

#[tokio::test]
async fn each_reply_is_told_to_the_ledger_with_the_model_and_speed_it_was_served_at() {
    let served: Arc<Mutex<Vec<ServedReply>>> = Arc::default();
    let sink = served.clone();
    let fixture = Fixture::with("text", 0, move |options| options.on_served = Some(Arc::new(move |reply| sink.lock().unwrap().push(reply.clone()))));
    let mut asked = request(question("Hi"));
    asked.fast_mode = true;
    text_of(fixture.service.messages(asked).await.unwrap().body).await;
    let told = served.lock().unwrap().clone();
    assert_eq!(
        told,
        vec![ServedReply {
            model: Some("claude-fake".to_owned()),
            session: Some("chat-1".to_owned()),
            speed: Some("fast".to_owned()),
            resolved: Some("claude-fake".to_owned())
        }]
    );
    fixture.service.stop().await;
}

#[tokio::test]
async fn what_claude_code_says_about_its_models_reaches_the_host() {
    let fixture = Fixture::new("text", 0);
    text_of(fixture.service.messages(request(question("Hi"))).await.unwrap().body).await;
    until("the report", || !fixture.reports.lock().unwrap().is_empty()).await;
    let report = fixture.reports.lock().unwrap()[0].clone();
    assert_eq!(report["claude-fake"]["contextWindow"], 1_000_000);
    fixture.service.stop().await;
}

#[tokio::test]
async fn requests_in_parallel_each_get_their_own_run() {
    let fixture = Fixture::new("text", 0);
    let service = fixture.service.clone();
    let mut all = Vec::new();
    for number in 0..4 {
        let service = service.clone();
        all.push(tokio::spawn(async move {
            let mut asked = request(question(&format!("Question {number}")));
            asked.session_key = Some(format!("chat-{number}"));
            text_of(service.messages(asked).await.unwrap().body).await
        }));
    }
    for each in all {
        assert!(events(&each.await.unwrap()).iter().any(|(name, _)| name == "message_stop"));
    }
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_request_without_a_session_key_still_gets_a_session() {
    let fixture = Fixture::new("text", 0);
    let mut asked = request(question("Hi"));
    asked.session_key = None;
    assert_eq!(fixture.service.messages(asked).await.unwrap().status, 200);
    fixture.service.stop().await;
}
