//! One request of computer use to a plan (`computer-inference.mjs`): sent once, and the sign-in
//! never leaves the gateway.
mod common;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_gateway::{CodexCli, CodexFuture, Gateway, GatewayError, GatewayOptions, Redirects};
use common::{Answer, FakeHttp};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Codex {
    renewed: AtomicUsize,
}

impl CodexCli for Codex {
    fn renew(&self) -> CodexFuture<()> {
        self.renewed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn models(&self) -> CodexFuture<Vec<bk_gateway::ModelEntry>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

async fn gateway(home: &std::path::Path, http: FakeHttp, codex: Arc<Codex>) -> Gateway {
    std::fs::write(home.join("auth.json"), json!({"tokens": {"access_token": "plan-token", "account_id": "acct-1"}}).to_string()).expect("auth.json");
    let options = GatewayOptions { codex_home: Some(home.to_owned()), keyed_dir: Some(home.join("keyed")), ..GatewayOptions::default() };
    Gateway::start_with(options, Arc::new(http), Some(codex)).await.expect("the gateway starts")
}

fn request() -> Value {
    json!({"model": "gpt-5.5", "stream": true, "store": false, "instructions": "Look.", "input": [{"role": "user", "content": [{"type": "input_text", "text": "What is there?"}]}]})
}

async fn read(body: bk_gateway::HttpBody) -> String {
    let pieces: Vec<_> = body.map(|piece| piece.expect("a piece")).collect().await;
    String::from_utf8(pieces.concat()).expect("text")
}

#[tokio::test]
async fn a_turned_down_chatgpt_sign_in_is_not_renewed_and_its_words_stay() {
    let home = tempfile::tempdir().expect("a folder");
    let http = FakeHttp::new(|_, _| Answer::json(401, &bk_base::json!({"error": {"message": "plan-token was refused"}})));
    let codex = Arc::new(Codex::default());
    let gateway = gateway(home.path(), http.clone(), codex.clone()).await;

    let answer = gateway.once("codex", "responses", request(), &CancellationToken::new()).await.expect("an answer");

    assert_eq!(answer.status, 401);
    assert_eq!(read(answer.body).await, "");
    assert_eq!(codex.renewed.load(Ordering::SeqCst), 0);
    let sent = http.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].redirects, Redirects::Refuse);
    assert_eq!(sent[0].headers["authorization"], "Bearer plan-token");
    gateway.shutdown().await;
}

#[tokio::test]
async fn the_chatgpt_stream_comes_as_it_is() {
    let home = tempfile::tempdir().expect("a folder");
    let http = FakeHttp::new(|_, _| Answer { status: 200, chunks: vec![b"data: {\"a\":".to_vec(), b"1}\n\n".to_vec()], ..Answer::default() });
    let gateway = gateway(home.path(), http.clone(), Arc::default()).await;

    let answer = gateway.once("codex", "responses", request(), &CancellationToken::new()).await.expect("an answer");

    assert_eq!((answer.status, answer.content_type), (200, None));
    assert_eq!(read(answer.body).await, "data: {\"a\":1}\n\n");
    let body: Value = serde_json::from_slice(&http.requests()[0].body).expect("a request");
    assert_eq!(body["store"], false);
    assert!(body.get("service_tier").is_none());
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_plan_that_is_not_there_refuses_and_nothing_is_sent() {
    let home = tempfile::tempdir().expect("a folder");
    let http = FakeHttp::new(|_, _| Answer::default());
    let gateway = gateway(home.path(), http.clone(), Arc::default()).await;
    let cancel = CancellationToken::new();

    // Claude is asked through Claude Code, which this gateway was not given.
    let claude = gateway.once("claude", "messages", json!({"model": "opus", "stream": true}), &cancel).await.expect("a refusal");
    assert_eq!(claude.status, 503);
    let other = gateway.once("elsewhere", "responses", request(), &cancel).await.expect("a refusal");
    assert_eq!(other.status, 404);
    assert!(matches!(gateway.once("copilot", "responses", request(), &cancel).await, Err(GatewayError::Message(_))));
    assert!(gateway.copilot_api("gpt-5.5").await.is_none());
    assert!(http.requests().is_empty());
    gateway.shutdown().await;
}
