//! The gateway as a running server and what only a running server shows: replies passed on as they come, a client
//! that hangs up ending the upstream request, steering holds, the sign-in file, the Claude plan seam and the
//! direct completions. The wire formats themselves are in the golden scenarios.
mod common;

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_gateway::{
    ClaudeAnswer, ClaudePlan, ClaudeRequest, CodexCli, CodexFuture, DirectEvent, DirectMessage, DirectRequest, Gateway, GatewayError, GatewayOptions, HttpBody,
    HttpClient, HttpFuture, HttpRequest, HttpResponse, PlanError, SessionRoute, Timing, WireApi,
    history::{HistoryAnswer, HistoryHook},
    seams::{BoxFuture, Credentials, Off, RequestListener, UsageListener},
    sessions::Callback,
};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// One reply the network will give: its status and headers, and a pipe the test writes the body into.
struct Reply {
    status: u16,
    headers: BTreeMap<String, String>,
    body: mpsc::UnboundedReceiver<Vec<u8>>,
}

/// A network the test steers: each request takes the next prepared reply, and its cancel token is kept.
#[derive(Clone, Default)]
struct Pipe {
    replies: Arc<Mutex<VecDeque<Reply>>>,
    seen: Arc<Mutex<Vec<(HttpRequest, CancellationToken)>>>,
}

impl Pipe {
    /// Prepares a reply; the sender gives its body piece by piece, and dropping it ends the body.
    fn reply(&self, status: u16, content_type: &str) -> mpsc::UnboundedSender<Vec<u8>> {
        let (sender, body) = mpsc::unbounded_channel();
        let headers = BTreeMap::from([("content-type".to_owned(), content_type.to_owned())]);
        self.replies.lock().expect("replies").push_back(Reply { status, headers, body });
        sender
    }

    fn whole(&self, status: u16, content_type: &str, text: &str) {
        let sender = self.reply(status, content_type);
        sender.send(text.as_bytes().to_vec()).expect("sent");
    }

    fn requests(&self) -> Vec<(HttpRequest, CancellationToken)> {
        self.seen.lock().expect("seen").clone()
    }
}

impl HttpClient for Pipe {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture {
        self.seen.lock().expect("seen").push((request, cancel));
        let reply = self.replies.lock().expect("replies").pop_front();
        Box::pin(async move {
            let Some(reply) = reply else { return Err(GatewayError::Message("no reply prepared".into())) };
            let body: HttpBody =
                Box::pin(futures_util::stream::unfold(reply.body, |mut body| async move { body.recv().await.map(|chunk| (Ok(Bytes::from(chunk)), body)) }));
            Ok(HttpResponse { status: reply.status, headers: reply.headers, body })
        })
    }
}

struct Key(&'static str, &'static str);

impl Credentials for Key {
    fn key(&self, provider: &str) -> BoxFuture<Option<String>> {
        let key = (provider == self.0).then(|| self.1.to_owned());
        Box::pin(async move { key })
    }
}

async fn gateway_with(pipe: &Pipe, options: GatewayOptions, codex: Option<Arc<dyn CodexCli>>) -> Gateway {
    let gateway = Gateway::start_with(options, Arc::new(pipe.clone()), codex).await.expect("starts");
    gateway.set_credentials(Arc::new(Key("openrouter", "sk-live-1")));
    gateway
}

async fn post(gateway: &Gateway, path: &str, body: &Value) -> reqwest::Response {
    post_with(gateway, path, body, &[]).await
}

async fn post_with(gateway: &Gateway, path: &str, body: &Value, headers: &[(&str, &str)]) -> reqwest::Response {
    let mut request =
        reqwest::Client::new().post(format!("{}{path}", gateway.base_url())).header("authorization", format!("Bearer {}", gateway.secret())).json(body);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.send().await.expect("answers")
}

const CHAT: &str = "/key/openrouter/chat/completions";

fn chat() -> Value {
    json!({"model": "m", "messages": [{"role": "user", "content": "hi"}], "stream": true})
}

async fn next_text(stream: &mut (impl futures_util::Stream<Item = reqwest::Result<Bytes>> + Unpin)) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .ok()
        .flatten()
        .and_then(Result::ok)
        .map(|chunk| String::from_utf8_lossy(&chunk).into_owned())
}

#[tokio::test]
async fn a_reply_is_passed_on_as_it_comes() {
    let pipe = Pipe::default();
    let sender = pipe.reply(200, "text/event-stream");
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let response = post(&gateway, CHAT, &chat()).await;
    assert_eq!(response.status(), 200);
    let mut body = response.bytes_stream();
    sender.send(b"data: one\n\n".to_vec()).expect("sent");
    assert_eq!(next_text(&mut body).await.as_deref(), Some("data: one\n\n"), "the first piece arrives before the second is sent");
    sender.send(b"data: two\n\n".to_vec()).expect("sent");
    assert_eq!(next_text(&mut body).await.as_deref(), Some("data: two\n\n"));
    drop(sender);
    assert_eq!(next_text(&mut body).await, None);
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_client_that_hangs_up_ends_the_upstream_request() {
    let pipe = Pipe::default();
    let sender = pipe.reply(200, "text/event-stream");
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let response = post(&gateway, CHAT, &chat()).await;
    let mut body = response.bytes_stream();
    sender.send(b"data: one\n\n".to_vec()).expect("sent");
    assert!(next_text(&mut body).await.is_some());
    let (_, cancel) = pipe.requests().remove(0);
    assert!(!cancel.is_cancelled());
    drop(body);
    tokio::time::timeout(Duration::from_secs(3), cancel.cancelled()).await.expect("the upstream request is told to stop");
    gateway.shutdown().await;
}

#[tokio::test]
async fn the_key_goes_in_the_headers_and_the_secret_does_not() {
    let pipe = Pipe::default();
    pipe.whole(200, "application/json", "{}");
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    post(&gateway, CHAT, &chat()).await;
    let (sent, _) = pipe.requests().remove(0);
    assert_eq!(sent.headers.get("authorization").map(String::as_str), Some("Bearer sk-live-1"));
    assert!(!sent.headers.values().any(|value| value.contains(&gateway.secret())));
    assert_eq!(sent.redirects, bk_gateway::Redirects::Refuse, "a key never follows a redirect");
    gateway.shutdown().await;
}

#[tokio::test]
async fn shutting_down_does_not_wait_for_a_reply_that_never_ends() {
    let pipe = Pipe::default();
    let _open = pipe.reply(200, "text/event-stream");
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let response = post(&gateway, CHAT, &chat()).await;
    let started = std::time::Instant::now();
    gateway.shutdown().await;
    assert!(started.elapsed() < Duration::from_secs(4));
    drop(response);
}

struct Renewing {
    renewed: Mutex<u32>,
}

impl CodexCli for Renewing {
    fn renew(&self) -> CodexFuture<()> {
        *self.renewed.lock().expect("count") += 1;
        Box::pin(async { Ok(()) })
    }

    fn models(&self) -> CodexFuture<Vec<bk_gateway::ModelEntry>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

fn responses_body() -> Value {
    json!({"model": "gpt-6", "instructions": "be brief", "input": [{"role": "user", "content": [{"type": "input_text", "text": "hi"}]}], "stream": true})
}

fn token_ending_in(seconds: i64) -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let claims = json!({"exp": bk_base::now_ms() / 1000 + seconds});
    format!("{}.{}.sig", URL_SAFE_NO_PAD.encode(b"{}"), URL_SAFE_NO_PAD.encode(claims.to_string()))
}

fn options_in(home: &std::path::Path) -> GatewayOptions {
    GatewayOptions { codex_home: Some(home.to_owned()), ..GatewayOptions::default() }
}

#[tokio::test]
async fn the_sign_in_is_read_from_the_codex_file() {
    let home = tempfile::tempdir().expect("a folder");
    let pipe = Pipe::default();
    let codex = Arc::new(Renewing { renewed: Mutex::new(0) });
    let gateway = gateway_with(&pipe, options_in(home.path()), Some(codex.clone())).await;
    let ask = || async { post(&gateway, "/chatgpt/responses", &responses_body()).await };

    let response = ask().await;
    assert_eq!(response.status(), 401);
    assert!(response.text().await.expect("text").contains("ChatGPT isn't signed in"));
    std::fs::write(home.path().join("auth.json"), r#"{"OPENAI_API_KEY":"sk-x"}"#).expect("file");
    assert!(ask().await.text().await.expect("text").contains("set up with an API key"));
    assert!(pipe.requests().is_empty(), "nothing goes out without a sign-in");

    // A token that is about to end is renewed before the request goes out, then read again.
    std::fs::write(home.path().join("auth.json"), json!({"tokens": {"access_token": token_ending_in(60), "account_id": "a1"}}).to_string()).expect("file");
    pipe.whole(200, "text/event-stream", "data: {}\n\n");
    assert_eq!(ask().await.status(), 200);
    assert_eq!(*codex.renewed.lock().expect("count"), 1);
    // A token with time left is used as it is.
    std::fs::write(home.path().join("auth.json"), json!({"tokens": {"access_token": token_ending_in(3600), "account_id": "a1"}}).to_string()).expect("file");
    pipe.whole(200, "text/event-stream", "data: {}\n\n");
    assert_eq!(ask().await.status(), 200);
    assert_eq!(*codex.renewed.lock().expect("count"), 1);
    let sent = pipe.requests();
    assert_eq!(sent[0].0.headers.get("chatgpt-account-id").map(String::as_str), Some("a1"));
    assert_eq!(sent[0].0.url, "https://chatgpt.com/backend-api/codex/responses");
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_refused_token_that_renewal_did_not_change_is_the_endpoints_own_answer() {
    let home = tempfile::tempdir().expect("a folder");
    std::fs::write(home.path().join("auth.json"), json!({"tokens": {"access_token": "tok", "account_id": "a1"}}).to_string()).expect("file");
    let pipe = Pipe::default();
    pipe.whole(401, "application/json", r#"{"error":"expired"}"#);
    let codex = Arc::new(Renewing { renewed: Mutex::new(0) });
    let gateway = gateway_with(&pipe, options_in(home.path()), Some(codex.clone())).await;
    let response = post(&gateway, "/chatgpt/responses", &responses_body()).await;
    assert_eq!(response.status(), 401);
    assert_eq!(response.text().await.expect("text"), r#"{"error":"expired"}"#);
    assert_eq!(*codex.renewed.lock().expect("count"), 1, "renewed once");
    assert_eq!(pipe.requests().len(), 1, "and not sent again with the same token");
    gateway.shutdown().await;
}

/// What the Claude plan was asked.
struct Asked {
    headers: BTreeMap<String, String>,
    session: Option<String>,
    fast: bool,
    cache_ttl: Option<&'static str>,
}

struct Claude {
    seen: Mutex<Vec<Asked>>,
    answer: Mutex<Option<Result<ClaudeAnswer, PlanError>>>,
    cleared: Mutex<Vec<String>>,
}

impl ClaudePlan for Claude {
    fn messages(&self, request: ClaudeRequest) -> BoxFuture<Result<ClaudeAnswer, PlanError>> {
        self.seen.lock().expect("seen").push(Asked {
            headers: request.headers.clone(),
            session: request.session.clone(),
            fast: request.fast,
            cache_ttl: request.cache_ttl,
        });
        if let Some(told) = &request.on_schema {
            told(json!({"tools": 7, "chars": 70, "tokens": 18}));
        }
        let answer = self.answer.lock().expect("answer").take().unwrap_or_else(|| Err(PlanError::new(500, "api_error", "nothing prepared")));
        Box::pin(async move { answer })
    }

    fn warm(&self, _model: &str) -> BoxFuture<()> {
        Box::pin(async {})
    }

    fn set_session_policy(&self, _session: &str, _policy: Value) {}

    fn clear_session(&self, session: &str) {
        self.cleared.lock().expect("cleared").push(session.to_owned());
    }

    fn on_request(&self, _listener: RequestListener) -> Off {
        Box::new(|| {})
    }

    fn on_tool_usage(&self, _listener: UsageListener) -> Off {
        Box::new(|| {})
    }
}

fn claude_answering(answer: Result<ClaudeAnswer, PlanError>) -> Arc<Claude> {
    Arc::new(Claude { seen: Mutex::default(), answer: Mutex::new(Some(answer)), cleared: Mutex::default() })
}

#[tokio::test]
async fn the_claude_plan_answers_through_its_seam() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let events = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    let body: HttpBody = Box::pin(futures_util::stream::iter([Ok(Bytes::from(events))]));
    let plan = claude_answering(Ok(ClaudeAnswer { status: 200, headers: BTreeMap::from([("content-type".to_owned(), "text/event-stream".to_owned())]), body }));
    gateway.set_claude(Some(plan.clone()));
    let response = post_with(
        &gateway,
        "/claude/s/chat%201/fast/v1/messages",
        &json!({"model": "opus", "messages": []}),
        &[("anthropic-version", "2023-06-01"), ("anthropic-beta", "x"), ("x-other", "no")],
    )
    .await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.text().await.expect("text"), events);
    let asked = plan.seen.lock().expect("seen").remove(0);
    assert_eq!(asked.session.as_deref(), Some("chat 1"), "the session is decoded");
    assert_eq!(asked.headers, BTreeMap::from([("anthropic-beta".to_owned(), "x".to_owned()), ("anthropic-version".to_owned(), "2023-06-01".to_owned())]));
    gateway.clear_claude_session("chat 1");
    assert_eq!(*plan.cleared.lock().expect("cleared"), ["chat 1"]);
    gateway.shutdown().await;
}

struct FastTier;

impl bk_gateway::Pricing for FastTier {
    fn speed_tier(&self, _provider: &str, _model: &Value, speed: &str) -> BoxFuture<Option<String>> {
        let tier = (speed == "fast").then(|| "fast".to_owned());
        Box::pin(async move { tier })
    }
}

fn empty_answer() -> Result<ClaudeAnswer, PlanError> {
    let body: HttpBody = Box::pin(futures_util::stream::empty());
    Ok(ClaudeAnswer { status: 200, headers: BTreeMap::new(), body })
}

#[tokio::test]
async fn the_claude_plan_is_told_the_speed_and_a_longer_cache() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    gateway.set_pricing(Arc::new(FastTier));
    let plan = claude_answering(empty_answer());
    gateway.set_claude(Some(plan.clone()));
    post(&gateway, "/claude/fast/v1/messages", &json!({"model": "opus", "messages": []})).await;
    let asked = plan.seen.lock().expect("seen").remove(0);
    assert!(asked.fast && asked.cache_ttl.is_none() && asked.session.is_none());

    // A Botkins session that keeps its cache longer has the plan keep it for an hour.
    let bridge = "botkins-0123456789abcdef";
    *plan.answer.lock().expect("answer") = Some(empty_answer());
    gateway.register_session(
        "ses_1",
        SessionRoute {
            connection: "claude".into(),
            bridge: Some(bridge.into()),
            prompt: "The prompt.".into(),
            routes: BTreeMap::from([("claude".to_owned(), "/claude/s/chat9".to_owned())]),
            ..SessionRoute::default()
        },
    );
    gateway.timings().set_retention(bridge, "long");
    let schemas: Arc<Mutex<Vec<Value>>> = Arc::default();
    let sent = schemas.clone();
    gateway.timings().set(
        bridge,
        Arc::new(move |timing| {
            if let Timing::ToolSchema(schema) = timing {
                sent.lock().expect("schemas").push(schema);
            }
        }),
    );
    let body = json!({"model": "opus", "max_tokens": 100, "system": [{"type": "text", "text": "<<botkins-session-prompt>>"}], "messages": [{"role": "user", "content": "hi"}],
        "tools": [{"name": "botkins-0123456789abcdef_read", "input_schema": {"type": "object"}}]});
    post_with(&gateway, "/botkins/c/claude/v1/messages", &body, &[("x-opencode-session-id", "ses_1")]).await;
    let asked = plan.seen.lock().expect("seen").remove(0);
    assert_eq!((asked.fast, asked.cache_ttl, asked.session.as_deref()), (false, Some("1h"), Some("chat9")));
    // The size of the tools is the one of the request Claude Code sends, not of the engine's.
    assert_eq!(*schemas.lock().expect("schemas"), [json!({"tools": 7, "chars": 70, "tokens": 18})]);
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_refusal_from_the_claude_plan_is_anthropics_shape() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    gateway.set_claude(Some(claude_answering(Err(PlanError::new(429, "rate_limit_error", "Slow down.")))));
    let response = post(&gateway, "/claude/v1/messages", &json!({"model": "opus", "messages": []})).await;
    assert_eq!(response.status(), 429);
    assert_eq!(response.text().await.expect("text"), r#"{"type":"error","error":{"type":"rate_limit_error","message":"Slow down."}}"#);
    gateway.shutdown().await;
}

#[tokio::test]
async fn connections_say_what_can_answer() {
    let home = tempfile::tempdir().expect("a folder");
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, options_in(home.path()), None).await;
    gateway.set_claude(Some(claude_answering(Err(PlanError::new(500, "api_error", "x")))));
    let found = gateway.connections().await;
    let ids: Vec<&str> = found.iter().map(|each| each.id.as_str()).collect();
    assert_eq!(ids, ["chatgpt", "claude", "copilot", "opencode", "openrouter", "foundry", "openai-api"]);
    let by = |id: &str| found.iter().find(|each| each.id == id).expect("a connection");
    assert!(!by("chatgpt").signed_in && by("chatgpt").note.as_deref().is_some_and(|note| note.contains("isn't signed in")));
    assert!(by("claude").signed_in && !by("copilot").signed_in && !by("opencode").signed_in);
    assert_eq!(by("chatgpt").wire, WireApi::Responses);
    assert_eq!(by("claude").wire, WireApi::AnthropicMessages);
    assert_eq!(by("opencode").wire, WireApi::ChatCompletions);
    assert!(by("openrouter").signed_in, "its key is there");
    assert!(!by("openai-api").signed_in && by("openai-api").note.is_some());
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_direct_completion_streams_text_and_usage() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    pipe.whole(
        200,
        "text/event-stream",
        concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":2}}\n\n",
            "data: [DONE]\n\n"
        ),
    );
    let request = DirectRequest {
        connection: "openrouter".into(),
        model: "a/b".into(),
        effort: None,
        system: "Be brief.".into(),
        messages: vec![DirectMessage { role: "user".into(), text: "hi".into() }],
    };
    let mut events = gateway.complete(request, CancellationToken::new()).await.expect("starts");
    let mut got = Vec::new();
    while let Some(event) = events.recv().await {
        got.push(event.expect("an event"));
    }
    assert_eq!(&got[..2], [DirectEvent::Text("Hel".into()), DirectEvent::Text("lo".into())]);
    assert!(got.contains(&DirectEvent::Usage { input: 7, output: 2, cache_read: 0, cache_write: 0 }), "{got:?}");
    assert_eq!(got.last(), Some(&DirectEvent::Done));
    let sent: Value = serde_json::from_slice(&pipe.requests()[0].0.body).expect("json");
    assert_eq!(
        (sent["model"].as_str(), sent["messages"][0]["role"].as_str(), sent["messages"][0]["content"].as_str()),
        (Some("a/b"), Some("system"), Some("Be brief."))
    );
    assert!(!pipe.requests()[0].0.headers.values().any(|value| value.contains(&gateway.secret())));

    let nobody = DirectRequest { connection: "nothing".into(), model: "m".into(), effort: None, system: String::new(), messages: Vec::new() };
    assert!(gateway.complete(nobody, CancellationToken::new()).await.is_err());
    let unkeyed = DirectRequest { connection: "openai-api".into(), model: "m".into(), effort: None, system: String::new(), messages: Vec::new() };
    assert!(matches!(gateway.complete(unkeyed, CancellationToken::new()).await, Err(GatewayError::NotSignedIn(_))));
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_hold_keeps_a_tool_call_from_the_engine_until_the_interrupt_is_acknowledged() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let route = SessionRoute {
        connection: "openrouter".into(),
        bridge: Some("botkins-0123456789abcdef".into()),
        prompt: "The session prompt.".into(),
        routes: BTreeMap::from([("openrouter".to_owned(), "/key/openrouter".to_owned())]),
        ..SessionRoute::default()
    };
    gateway.register_session("ses_1", route.clone());
    assert!(gateway.hold_generation("ses_1").is_none(), "nothing is open before a request");
    let body =
        json!({"model": "m", "stream": true, "messages": [{"role": "system", "content": "<<botkins-session-prompt>>"}, {"role": "user", "content": "hi"}]});
    let text = |text: &str| format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{text}\"}}}}]}}\n\n").into_bytes();

    // Released: the held reply goes on.
    let sender = pipe.reply(200, "text/event-stream");
    let response = post_with(&gateway, "/botkins/c/openrouter/chat/completions", &body, &[("x-opencode-session-id", "ses_1")]).await;
    let mut stream = response.bytes_stream();
    sender.send(text("a")).expect("sent");
    assert!(next_text(&mut stream).await.is_some());
    let hold = gateway.hold_generation("ses_1").expect("the reply is open to steering");
    sender.send(text("b")).expect("sent");
    assert!(tokio::time::timeout(Duration::from_millis(300), stream.next()).await.is_err(), "nothing goes through while held");
    hold.release(false);
    assert!(next_text(&mut stream).await.is_some_and(|piece| piece.contains("\"b\"")));
    // A tool call closes the window: it can no longer be held.
    sender.send(b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0}]}}]}\n\n".to_vec()).expect("sent");
    assert!(next_text(&mut stream).await.is_some());
    assert!(gateway.hold_generation("ses_1").is_none());
    drop(sender);
    while next_text(&mut stream).await.is_some() {}

    // Interrupted: the reply is closed, not finished.
    gateway.register_session("ses_1", route);
    let sender = pipe.reply(200, "text/event-stream");
    let response = post_with(&gateway, "/botkins/c/openrouter/chat/completions", &body, &[("x-opencode-session-id", "ses_1")]).await;
    let mut stream = response.bytes_stream();
    sender.send(text("a")).expect("sent");
    assert!(next_text(&mut stream).await.is_some());
    let hold = gateway.hold_generation("ses_1").expect("open");
    sender.send(text("b")).expect("sent");
    hold.release(true);
    let mut rest = Vec::new();
    while let Ok(Some(item)) = tokio::time::timeout(Duration::from_secs(2), stream.next()).await {
        match item {
            Ok(chunk) => rest.push(String::from_utf8_lossy(&chunk).into_owned()),
            Err(_) => break,
        }
    }
    assert!(!rest.iter().any(|piece| piece.contains("\"b\"")), "the held piece never reaches the engine: {rest:?}");
    gateway.shutdown().await;
}

/// A session can have another prompt from one request on: the first one after a compaction. That request can be steered as
/// any other, and the ones after it keep the prompt.
#[tokio::test]
async fn a_prompt_is_renewed_with_a_request_and_stays() {
    let pipe = Pipe::default();
    let gateway = gateway_with(&pipe, GatewayOptions::default(), None).await;
    let asked = Arc::new(AtomicUsize::new(0));
    let hook: Arc<HistoryHook> = Arc::new(move |_| {
        let second = asked.fetch_add(1, Ordering::SeqCst) == 1;
        Box::pin(async move { HistoryAnswer { prompt: second.then(|| "The current prompt.".into()), ..HistoryAnswer::default() } })
    });
    let route = SessionRoute {
        connection: "openrouter".into(),
        bridge: Some("botkins-0123456789abcdef".into()),
        prompt: "The first prompt.".into(),
        routes: BTreeMap::from([("openrouter".to_owned(), "/key/openrouter".to_owned())]),
        history: Some(Callback(hook)),
        ..SessionRoute::default()
    };
    gateway.register_session("ses_1", route);
    let mark = json!({"type": "ephemeral"});
    let body = json!({"model": "m", "stream": true, "cache_control": mark, "messages": [{"role": "system", "content": "<<botkins-session-prompt>>"}, {"role": "user", "content": "hi"}]});
    for prompt in ["The first prompt.", "The current prompt.", "The current prompt."] {
        let sender = pipe.reply(200, "text/event-stream");
        let response = post_with(&gateway, "/botkins/c/openrouter/chat/completions", &body, &[("x-opencode-session-id", "ses_1")]).await;
        let mut stream = response.bytes_stream();
        sender.send(b"data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n".to_vec()).expect("sent");
        assert!(next_text(&mut stream).await.is_some());
        gateway.hold_generation("ses_1").expect("the reply is open to steering").release(false);
        let sent: Value = serde_json::from_slice(&pipe.requests().last().expect("a request").0.body).expect("json");
        assert_eq!(sent["messages"], json!([{"role": "system", "content": prompt}, {"role": "user", "content": "hi"}]));
        assert_eq!(sent["cache_control"], mark, "the provider is still asked to cache");
    }
    gateway.shutdown().await;
}
