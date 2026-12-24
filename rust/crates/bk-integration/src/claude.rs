//! The Claude plan the gateway asks for, answered by `bk-claude` (`claudeRequest`, `warm`, `clearClaudeSession`
//! and `onClaudeRequest` in desktop/desktop/harness/gateway.mjs).
//!
//! [`ClaudeSeam`] only translates. A [`ClaudeRequest`] becomes the service's [`MessagesRequest`], the service's
//! answer becomes a [`ClaudeAnswer`], and its failures become the gateway's [`PlanError`]. Everything else is
//! the service's own and is not repeated here:
//!
//! - **Streaming.** The body is the service's body, mapped chunk by chunk and never read ahead, so a client that
//!   reads slowly holds the run at the service's backlog limit and a client that hangs up (the body dropped) ends
//!   its request. A failure after the reply began is the service's `error` event, in Anthropic's shape.
//! - **Cancel.** The request's `cancel` token is the service's `signal`; a hang-up before the reply began is the
//!   service's 499.
//! - **Speed ledger.** The gateway reads the served model and speed out of the event stream and records them itself,
//!   so a service built here ([`ClaudeSeam::with_provider`]) never has `on_served`, and one given to
//!   [`ClaudeSeam::new`] must not have it either, or each reply is recorded twice.
//!
//! Left to the service's own limits, as in its documentation: the `anthropic-version` and `anthropic-beta` headers
//! are not sent on (Claude Code makes its own request), a `contextBreakdown` hook is never called, and tool
//! deferral is never on for a Claude plan, so [`ClaudePlan::set_session_policy`] and [`ClaudePlan::on_tool_usage`]
//! have nothing to do.

use std::sync::Arc;

use bk_claude::service::{ClaudeService, MessagesRequest, Provider, ServiceOptions};
use bk_gateway::{
    GatewayError, PlanError,
    seams::{BoxFuture, ClaudeAnswer, ClaudePlan, ClaudeRequest, Off, RequestListener, UsageListener},
};
use futures_util::StreamExt;

/// The path the service checks for its route; the session and speed travel as fields of the request.
const MESSAGES_PATH: &str = "/claude/v1/messages";

/// The Claude plan as the gateway uses it, answered by a [`ClaudeService`].
#[derive(Clone)]
pub struct ClaudeSeam {
    service: ClaudeService,
}

impl ClaudeSeam {
    /// The plan answered by this service. Its options must not have `on_served` (see the module notes).
    pub fn new(service: ClaudeService) -> Self {
        Self { service }
    }

    /// The plan answered by a service of this provider and these options; `on_served` is taken off the options
    /// because the gateway records each reply's speed.
    pub fn with_provider(provider: Provider, mut options: ServiceOptions) -> Self {
        options.on_served = None;
        Self::new(ClaudeService::new(provider, options))
    }

    /// The service, for the host to read (`queued_bytes`, the pool).
    pub fn service(&self) -> &ClaudeService {
        &self.service
    }

    /// This plan as the gateway takes it: `gateway.set_claude(Some(seam.plan()))`.
    pub fn plan(&self) -> Arc<dyn ClaudePlan> {
        Arc::new(self.clone())
    }

    /// Ends every waiting run and the relay. Call it once the gateway has shut down.
    pub async fn stop(&self) {
        self.service.stop().await;
    }
}

/// The service's request for the gateway's.
fn asked(request: ClaudeRequest) -> MessagesRequest {
    MessagesRequest {
        path: MESSAGES_PATH.to_owned(),
        body: request.body,
        session_key: request.session,
        fast_mode: request.fast,
        long_cache: request.cache_ttl == Some("1h"),
        on_schema: request.on_schema,
        signal: request.cancel,
    }
}

/// A refusal of the service as the gateway answers it.
fn refusal(error: bk_claude::error::PlanError) -> PlanError {
    PlanError::new(error.status, &error.kind, error.message)
}

impl ClaudePlan for ClaudeSeam {
    fn messages(&self, request: ClaudeRequest) -> BoxFuture<Result<ClaudeAnswer, PlanError>> {
        let service = self.service.clone();
        Box::pin(async move {
            let answer = service.messages(asked(request)).await.map_err(refusal)?;
            let headers = answer.headers.into_iter().map(|(name, value)| (name.to_ascii_lowercase(), value)).collect();
            Ok(ClaudeAnswer { status: answer.status, headers, body: Box::pin(answer.body.map(|chunk| chunk.map_err(GatewayError::Io))) })
        })
    }

    fn warm(&self, model: &str) -> BoxFuture<()> {
        let (service, model) = (self.service.clone(), model.to_owned());
        Box::pin(async move { service.warm(&model).await })
    }

    fn set_session_policy(&self, _session: &str, _policy: bk_base::Value) {}

    fn clear_session(&self, session: &str) {
        self.service.clear_session(session);
    }

    fn on_request(&self, listener: RequestListener) -> Off {
        let subscription = self.service.on_request(listener);
        Box::new(move || subscription.unsubscribe())
    }

    fn on_tool_usage(&self, _listener: UsageListener) -> Off {
        Box::new(|| {})
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{
        collections::BTreeMap,
        path::{Path, PathBuf},
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use bk_base::{Value, json};
    use bk_claude::{
        bridge::{Endpoint, ToolBridge},
        command::Env,
        proc::Launcher,
        service::RunConfig,
        tools::ListedTool,
    };
    use bytes::Bytes;
    use futures_util::{FutureExt, future::BoxFuture as Boxed};
    use tokio_util::sync::CancellationToken;

    use super::*;

    /// A tool server's address that nothing listens at: the stand-in program asks it for tools and carries on
    /// when it can't be reached.
    struct NoServer;

    struct Address {
        headers: Value,
    }

    impl Endpoint for Address {
        fn url(&self) -> &str {
            "http://127.0.0.1:9/mcp"
        }
        fn headers(&self) -> &Value {
            &self.headers
        }
        fn close(&self) {}
    }

    impl ToolBridge for NoServer {
        fn open<'a>(&'a self, _tools: &'a [ListedTool]) -> Boxed<'a, Result<Arc<dyn Endpoint>, bk_claude::error::PlanError>> {
            async { Ok(Arc::new(Address { headers: json!({}) }) as Arc<dyn Endpoint>) }.boxed()
        }
    }

    fn node() -> String {
        if let Ok(node) = std::env::var("NODE") {
            return node;
        }
        std::env::var("PATH")
            .unwrap_or_default()
            .split(':')
            .map(|dir| Path::new(dir).join("node"))
            .find(|candidate| candidate.is_file())
            .map_or_else(|| "node".to_owned(), |candidate| candidate.to_string_lossy().into_owned())
    }

    /// bk-claude's own scripted stand-in for Claude Code (its tests run it with Node); nothing here starts the real one.
    fn fake_program() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../bk-claude/tests/fixtures/fake-claude.mjs")
    }

    fn launcher(fake: &str) -> Launcher {
        let (node, fake) = (node(), fake.to_owned());
        Arc::new(move |mut launch| {
            launch.command.args.insert(0, fake.clone());
            launch.command.file = node.clone();
            launch
        })
    }

    /// How many processes of the stand-in copy in `dir` are running.
    fn running(dir: &Path) -> usize {
        let pattern = dir.join("fake-claude.mjs").to_string_lossy().into_owned();
        let out = std::process::Command::new("pgrep").args(["-f", &pattern]).output().expect("pgrep");
        String::from_utf8_lossy(&out.stdout).lines().filter(|line| !line.trim().is_empty()).count()
    }

    async fn until(what: &str, mut check: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !check() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// A folder, the stand-in's environment and the plan that runs it. The environment holds only what the stand-in is told.
    struct Fixture {
        dir: tempfile::TempDir,
        env: Arc<Mutex<Env>>,
        seam: ClaudeSeam,
    }

    impl Fixture {
        fn new(mode: &str, waiting: usize) -> Self {
            Self::with(mode, waiting, |_| {})
        }

        fn with(mode: &str, waiting: usize, change: impl FnOnce(&mut ServiceOptions)) -> Self {
            let dir = tempfile::tempdir().expect("a folder");
            let copy = dir.path().join("fake-claude.mjs");
            std::fs::copy(fake_program(), &copy).expect("the stand-in program");
            let env = Arc::new(Mutex::new(Env::from([
                ("FAKE_CLAUDE".to_owned(), mode.to_owned()),
                ("FAKE_CLAUDE_ACK_MS".to_owned(), "10".to_owned()),
                ("FAKE_CLAUDE_LOG".to_owned(), dir.path().join("fake.json").to_string_lossy().into_owned()),
            ])));
            let provider: Provider = {
                let (env, root) = (env.clone(), dir.path().to_path_buf());
                Arc::new(move || {
                    let run = RunConfig {
                        file: Some("claude".to_owned()),
                        env: env.lock().expect("env").clone(),
                        cwd: root.join("harness").join("claude"),
                        tmp: Some(root.join("harness").join("claude-tmp")),
                        bridge: Arc::new(NoServer),
                        report: None,
                    };
                    async move { Ok(run) }.boxed()
                })
            };
            let mut options = ServiceOptions::new(Arc::new(|_| {}));
            options.waiting = waiting;
            options.settle = Some(Duration::ZERO);
            options.launcher = Some(launcher(&copy.to_string_lossy()));
            change(&mut options);
            Self { dir, env, seam: ClaudeSeam::with_provider(provider, options) }
        }

        fn set_mode(&self, mode: &str) {
            self.env.lock().expect("env").insert("FAKE_CLAUDE".to_owned(), mode.to_owned());
        }
    }

    fn question(stream: Option<bool>) -> Value {
        let mut body = json!({ "model": "claude-fake", "max_tokens": 1000, "system": "You are a test.", "messages": [{ "role": "user", "content": "Hi" }] });
        if let Some(stream) = stream {
            body["stream"] = json!(stream);
        }
        body
    }

    fn request(body: Value) -> ClaudeRequest {
        ClaudeRequest {
            body,
            headers: BTreeMap::from([("anthropic-version".to_owned(), "2023-06-01".to_owned())]),
            session: Some("chat-1".to_owned()),
            fast: false,
            cache_ttl: None,
            on_breakdown: None,
            on_schema: None,
            cancel: CancellationToken::new(),
        }
    }

    async fn text_of(mut answer: ClaudeAnswer) -> String {
        let mut out = Vec::new();
        while let Some(chunk) = answer.body.next().await {
            out.extend_from_slice(&chunk.expect("a chunk"));
        }
        String::from_utf8(out).expect("text")
    }

    /// The events of an event stream: (event name, data).
    fn events(text: &str) -> Vec<(String, Value)> {
        text.split("\n\n")
            .filter(|block| !block.is_empty())
            .map(|block| {
                let name = block.lines().find_map(|line| line.strip_prefix("event: ")).expect("an event name").to_owned();
                let data = block.lines().find_map(|line| line.strip_prefix("data: ")).expect("data");
                (name, serde_json::from_str(data).expect("JSON"))
            })
            .collect()
    }

    async fn refused(plan: &ClaudeSeam, request: ClaudeRequest) -> PlanError {
        match plan.messages(request).await {
            Ok(_) => panic!("the request was answered"),
            Err(error) => error,
        }
    }

    #[test]
    fn a_request_goes_to_the_service_with_its_session_speed_cache_and_hang_up() {
        let cancel = CancellationToken::new();
        let mut given = request(question(None));
        given.session = Some("chat 1/with a slash".to_owned());
        given.fast = true;
        given.cache_ttl = Some("1h");
        given.cancel = cancel.clone();
        given.on_schema = Some(Arc::new(|_| {}));
        let sent = asked(given);
        assert!(sent.on_schema.is_some(), "the gateway hears the size of what Claude Code sends");
        assert_eq!(sent.session_key.as_deref(), Some("chat 1/with a slash"));
        assert!(sent.fast_mode && sent.long_cache);
        assert_eq!(sent.body, question(None));
        cancel.cancel();
        assert!(sent.signal.is_cancelled(), "the client's hang-up is the service's signal");
        let plain = asked(request(question(None)));
        assert!(!plain.fast_mode && !plain.long_cache && plain.session_key.as_deref() == Some("chat-1"));
        assert_eq!((plain.path.as_str(), sent.path.as_str()), (MESSAGES_PATH, MESSAGES_PATH), "a session of any characters is a field, not a part of the path");
    }

    #[tokio::test]
    async fn a_question_is_answered_as_an_event_stream_with_lowercase_headers() {
        let fixture = Fixture::new("text", 0);
        let plan = fixture.seam.plan();
        let answer = plan.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        assert_eq!(answer.status, 200);
        assert_eq!(
            answer.headers,
            BTreeMap::from([("cache-control".to_owned(), "no-cache".to_owned()), ("content-type".to_owned(), "text/event-stream".to_owned())])
        );
        let seen = events(&text_of(answer).await);
        let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
        assert_eq!(seen[2].1["delta"]["text"], "Hello");
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_request_that_says_it_is_not_streaming_gets_one_message() {
        let fixture = Fixture::new("text", 0);
        let answer = fixture.seam.messages(request(question(Some(false)))).await.map_err(|error| error.to_string()).expect("an answer");
        assert_eq!(answer.status, 200);
        assert_eq!(answer.headers.get("content-type").map(String::as_str), Some("application/json"));
        let text = text_of(answer).await;
        let message: Value = serde_json::from_str(&text).expect("one message");
        assert_eq!(message["content"], json!([{ "type": "text", "text": "Hello" }]));
        assert_eq!(message["stop_reason"], "end_turn");
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_failure_before_the_reply_is_the_gateways_refusal_in_anthropics_shape() {
        let fixture = Fixture::new("auth", 0);
        let error = refused(&fixture.seam, request(question(None))).await;
        assert_eq!((error.status, error.kind.as_str()), (401, "authentication_error"));
        let body: Value = serde_json::from_str(&error.body(true)).expect("JSON");
        assert_eq!(body, json!({ "type": "error", "error": { "type": "authentication_error", "message": error.message } }));
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_program_that_is_not_installed_is_a_503_and_a_provider_that_fails_is_its_own_error() {
        let missing: Provider = Arc::new(|| {
            async { Ok(RunConfig { file: None, env: Env::new(), cwd: std::env::temp_dir(), tmp: None, bridge: Arc::new(NoServer), report: None }) }.boxed()
        });
        let seam = ClaudeSeam::with_provider(missing, ServiceOptions::new(Arc::new(|_| {})));
        let error = refused(&seam, request(question(None))).await;
        assert_eq!(error.status, 503);
        assert!(error.message.starts_with("Claude Code isn't installed."), "{}", error.message);
        let failing: Provider = Arc::new(|| async { Err(bk_claude::error::PlanError::new(500, "api_error", "The finder said no.")) }.boxed());
        let seam = ClaudeSeam::with_provider(failing, ServiceOptions::new(Arc::new(|_| {})));
        assert_eq!(refused(&seam, request(question(None))).await, PlanError::new(500, "api_error", "The finder said no."));
    }

    #[tokio::test]
    async fn a_failure_after_the_reply_began_ends_the_stream_with_an_error_event() {
        let fixture = Fixture::new("cut", 0);
        let answer = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        assert_eq!(answer.status, 200);
        let seen = events(&text_of(answer).await);
        assert_eq!(seen[0].0, "message_start");
        let (name, data) = seen.last().expect("an event");
        assert_eq!(name, "error");
        assert_eq!(data["error"]["type"], "api_error");
        assert!(data["error"]["message"].as_str().expect("a message").starts_with("Claude Code stopped in the middle of its reply."));
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_hang_up_before_the_reply_began_is_a_499_and_ends_the_run() {
        let fixture = Fixture::new("silent", 0);
        let asked = request(question(None));
        let hang_up = asked.cancel.clone();
        let plan = fixture.seam.plan();
        let waiting = tokio::spawn(async move { plan.messages(asked).await.map(|_| ()) });
        until("the program to start", || running(fixture.dir.path()) == 1).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!waiting.is_finished(), "a quiet model is not a failed one");
        hang_up.cancel();
        let error = waiting.await.expect("the task").expect_err("a refusal");
        assert_eq!((error.status, error.message.as_str()), (499, "The request was cancelled."));
        until("the program to stop", || running(fixture.dir.path()) == 0).await;
        fixture.set_mode("text");
        let again = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("the next request is answered");
        assert_eq!(again.status, 200);
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_body_dropped_by_the_client_ends_the_run() {
        let fixture = Fixture::new("text", 0);
        let answer = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        drop(answer);
        until("no program to run", || running(fixture.dir.path()) == 0).await;
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn a_slow_reader_holds_the_run_instead_of_the_reply_piling_up() {
        let fixture = Fixture::with("text", 0, |options| options.backlog_bytes = 1);
        let mut answer = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        let first: Bytes = answer.body.next().await.expect("an event").expect("a chunk");
        tokio::time::sleep(Duration::from_millis(400)).await;
        let waiting = fixture.seam.service().queued_bytes();
        assert!(waiting <= 1 + first.len().max(400), "the run waits for the reader: {waiting} bytes are queued");
        let rest = text_of(answer).await;
        assert_eq!(events(&format!("{}{rest}", String::from_utf8_lossy(&first))).len(), 6, "and nothing is lost by waiting");
        until("the queue to empty", || fixture.seam.service().queued_bytes() == 0).await;
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn the_gateway_records_the_speed_so_the_service_is_never_given_the_ledger() {
        let told = Arc::new(AtomicUsize::new(0));
        let counted = told.clone();
        let fixture = Fixture::with("text", 0, move |options| {
            options.on_served = Some(Arc::new(move |_| {
                counted.fetch_add(1, Ordering::SeqCst);
            }))
        });
        let answer = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        text_of(answer).await;
        assert_eq!(told.load(Ordering::SeqCst), 0);
        fixture.seam.stop().await;
    }

    #[tokio::test]
    async fn warming_starts_waiting_runs_and_stop_leaves_none() {
        let fixture = Fixture::new("text", 2);
        fixture.seam.plan().warm("claude-fake").await;
        until("two waiting programs", || running(fixture.dir.path()) == 2).await;
        let answer = fixture.seam.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        assert_eq!(events(&text_of(answer).await)[0].0, "message_start");
        fixture.seam.stop().await;
        until("no program left", || running(fixture.dir.path()) == 0).await;
    }

    #[tokio::test]
    async fn session_policy_and_tool_usage_have_nothing_to_do_and_listeners_can_be_taken_away() {
        let fixture = Fixture::new("text", 0);
        let plan = fixture.seam.plan();
        plan.set_session_policy("chat-1", json!({ "enabled": true }));
        plan.clear_session("chat-1");
        plan.clear_session("");
        plan.on_tool_usage(Arc::new(|_, _| panic!("no tool usage is ever reported")))();
        plan.on_request(Arc::new(|_, _| {}))();
        let answer = plan.messages(request(question(None))).await.map_err(|error| error.to_string()).expect("an answer");
        assert_eq!(answer.status, 200);
        text_of(answer).await;
        fixture.seam.stop().await;
    }
}
