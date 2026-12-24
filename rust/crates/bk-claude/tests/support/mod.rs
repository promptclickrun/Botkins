//! What the tests of the engine share: a stand-in for Claude Code (tests/fixtures/fake-claude.mjs, run with Node), a tool
//! server that is only an address, and a few readers. Nothing here starts the real Claude Code or reaches the network.

#![allow(dead_code)]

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
    Log,
    bridge::{Endpoint, ToolBridge},
    command::Env,
    error::PlanError,
    proc::Launcher,
    service::{ClaudeService, MessagesRequest, Provider, RunConfig, ServiceOptions},
    tools::ListedTool,
};
use bytes::Bytes;
use futures_util::{FutureExt, StreamExt, future::BoxFuture};
use tokio_util::sync::CancellationToken;

/// The Node that runs the stand-in program.
pub fn node() -> String {
    if let Ok(node) = std::env::var("NODE") {
        return node;
    }
    for dir in std::env::var("PATH").unwrap_or_default().split(':') {
        let candidate = Path::new(dir).join("node");
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    "/opt/homebrew/opt/node@24/bin/node".to_owned()
}

pub fn fake_program() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-claude.mjs").to_string_lossy().into_owned()
}

/// A copy of the stand-in in `dir`, so that the processes of one test can be told from another's by the path they run.
pub fn copy_fake(dir: &Path) -> String {
    let copy = dir.join("fake-claude.mjs");
    std::fs::copy(fake_program(), &copy).unwrap();
    copy.to_string_lossy().into_owned()
}

/// Starts the stand-in program where Claude Code would be started.
pub fn launcher(fake: &str) -> Launcher {
    launcher_recording(fake, Arc::new(Mutex::new(Vec::new())))
}

/// As [`launcher`], keeping the arguments of every start.
pub fn launcher_recording(fake: &str, started: Arc<Mutex<Vec<Vec<String>>>>) -> Launcher {
    let node = node();
    let fake = fake.to_owned();
    Arc::new(move |mut launch| {
        started.lock().unwrap().push(launch.command.args.clone());
        launch.command.args.insert(0, fake.clone());
        launch.command.file = node.clone();
        launch
    })
}

/// How many processes of the stand-in copy in `dir` are running.
pub fn running(dir: &Path) -> usize {
    let pattern = dir.join("fake-claude.mjs").to_string_lossy().into_owned();
    let out = std::process::Command::new("pgrep").args(["-f", &pattern]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter(|line| !line.trim().is_empty()).count()
}

pub fn log() -> Log {
    Arc::new(|_| {})
}

/// A log that keeps what it is told.
pub fn kept_log() -> (Log, Arc<Mutex<Vec<String>>>) {
    let kept = Arc::new(Mutex::new(Vec::new()));
    let sink = kept.clone();
    (Arc::new(move |line| sink.lock().unwrap().push(line.to_owned())), kept)
}

/// A tool server's address that is only an address; it counts how often it is closed.
pub struct FakeEndpoint {
    url: String,
    headers: Value,
    pub closed: AtomicUsize,
}

impl FakeEndpoint {
    pub fn is_open(&self) -> bool {
        self.closed.load(Ordering::SeqCst) == 0
    }
}

impl Endpoint for FakeEndpoint {
    fn url(&self) -> &str {
        &self.url
    }
    fn headers(&self) -> &Value {
        &self.headers
    }
    fn close(&self) {
        self.closed.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub struct FakeBridge {
    pub opened: Mutex<Vec<Vec<String>>>,
    pub endpoints: Mutex<Vec<Arc<FakeEndpoint>>>,
    pub fail: Mutex<bool>,
    servers: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl FakeBridge {
    /// How many tool server addresses are open.
    pub fn open_endpoints(&self) -> usize {
        self.endpoints.lock().unwrap().iter().filter(|endpoint| endpoint.is_open()).count()
    }
}

impl ToolBridge for FakeBridge {
    fn open<'a>(&'a self, tools: &'a [ListedTool]) -> BoxFuture<'a, Result<Arc<dyn Endpoint>, PlanError>> {
        async move {
            if *self.fail.lock().unwrap() {
                return Err(PlanError::api("The tool server wouldn't start."));
            }
            let names: Vec<String> = tools.iter().map(|tool| tool.name.clone()).collect();
            self.opened.lock().unwrap().push(names.clone());
            let url = serve_tools(names, &self.servers).await;
            let endpoint = Arc::new(FakeEndpoint { url, headers: json!({ "x-secret": "made-up" }), closed: AtomicUsize::new(0) });
            self.endpoints.lock().unwrap().push(endpoint.clone());
            Ok(endpoint as Arc<dyn Endpoint>)
        }
        .boxed()
    }
}

/// A tool server on the loopback that lists the given tools and refuses to run any, as the real one does.
async fn serve_tools(names: Vec<String>, servers: &Mutex<Vec<tokio::task::JoinHandle<()>>>) -> String {
    use axum::{Router, body::Bytes, routing::post};
    let app = Router::new().route(
        "/mcp",
        post(move |raw: Bytes| {
            let names = names.clone();
            async move {
                let request: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                let result = match request["method"].as_str() {
                    Some("tools/list") => json!({ "tools": names.iter().map(|name| json!({ "name": name })).collect::<Vec<_>>() }),
                    _ => json!({ "isError": true, "content": [{ "type": "text", "text": "Denied: Botkins runs its own tools." }] }),
                };
                ([("content-type", "application/json")], json!({ "jsonrpc": "2.0", "id": request["id"], "result": result }).to_string())
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://127.0.0.1:{}/mcp", listener.local_addr().unwrap().port());
    servers.lock().unwrap().push(tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    }));
    url
}

impl Drop for FakeBridge {
    fn drop(&mut self) {
        for server in self.servers.lock().unwrap().drain(..) {
            server.abort();
        }
    }
}

/// A folder, the stand-in's environment and the service that uses them.
pub struct Fixture {
    pub dir: tempfile::TempDir,
    pub env: Arc<Mutex<Env>>,
    pub bridge: Arc<FakeBridge>,
    pub reports: Arc<Mutex<Vec<Value>>>,
    pub service: ClaudeService,
    pub log_file: PathBuf,
}

impl Fixture {
    pub fn new(mode: &str, waiting: usize) -> Self {
        Self::with(mode, waiting, |_| {})
    }

    pub fn with(mode: &str, waiting: usize, change: impl FnOnce(&mut ServiceOptions)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("fake.json");
        let mut env = BTreeMap::new();
        env.insert("FAKE_CLAUDE".to_owned(), mode.to_owned());
        env.insert("FAKE_CLAUDE_LOG".to_owned(), log_file.to_string_lossy().into_owned());
        env.insert("FAKE_CLAUDE_ACK_MS".to_owned(), "10".to_owned());
        let env = Arc::new(Mutex::new(env));
        let bridge = Arc::new(FakeBridge::default());
        let reports = Arc::new(Mutex::new(Vec::new()));
        let provider: Provider = {
            let (env, bridge, reports) = (env.clone(), bridge.clone(), reports.clone());
            let root = dir.path().to_path_buf();
            Arc::new(move || {
                let config = RunConfig {
                    file: Some("claude".to_owned()),
                    env: env.lock().unwrap().clone(),
                    cwd: root.join("harness").join("claude"),
                    tmp: Some(root.join("harness").join("claude-tmp")),
                    bridge: bridge.clone(),
                    report: Some({
                        let reports = reports.clone();
                        Arc::new(move |usage| reports.lock().unwrap().push(usage))
                    }),
                };
                async move { Ok(config) }.boxed()
            })
        };
        let mut options = ServiceOptions::new(log());
        options.waiting = waiting;
        options.settle = Some(Duration::ZERO);
        options.launcher = Some(launcher(&copy_fake(dir.path())));
        change(&mut options);
        let service = ClaudeService::new(provider, options);
        Self { dir, env, bridge, reports, service, log_file }
    }

    pub fn set_env(&self, name: &str, value: &str) {
        self.env.lock().unwrap().insert(name.to_owned(), value.to_owned());
    }

    /// What the stand-in wrote about its run (it writes it when its input ends).
    pub async fn ran(&self) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(text) = std::fs::read_to_string(&self.log_file)
                && let Ok(value) = serde_json::from_str::<Value>(&text)
            {
                return value;
            }
            assert!(Instant::now() < deadline, "the stand-in never wrote its log");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// A Messages request for the Claude plan, with one question.
pub fn question(text: &str) -> Value {
    json!({ "model": "claude-fake", "max_tokens": 1000, "system": "You are a test.", "messages": [{ "role": "user", "content": text }] })
}

pub fn request(body: Value) -> MessagesRequest {
    MessagesRequest {
        path: "/claude/s/chat-1/v1/messages".to_owned(),
        body,
        session_key: Some("chat-1".to_owned()),
        fast_mode: false,
        long_cache: false,
        on_schema: None,
        signal: CancellationToken::new(),
    }
}

/// The whole body of a response, as text.
pub async fn text_of(mut body: futures_util::stream::BoxStream<'static, std::io::Result<Bytes>>) -> String {
    let mut out = Vec::new();
    while let Some(chunk) = body.next().await {
        out.extend_from_slice(&chunk.unwrap());
    }
    String::from_utf8(out).unwrap()
}

/// The events of an event stream: (event name, data).
pub fn events(text: &str) -> Vec<(String, Value)> {
    text.split("\n\n")
        .filter(|block| !block.is_empty())
        .map(|block| {
            let name = block.lines().find_map(|line| line.strip_prefix("event: ")).unwrap().to_owned();
            let data = block.lines().find_map(|line| line.strip_prefix("data: ")).unwrap();
            (name, serde_json::from_str(data).unwrap())
        })
        .collect()
}

/// Whether a process of this id is running.
pub fn alive(pid: u64) -> bool {
    std::process::Command::new("kill").args(["-0", &pid.to_string()]).stderr(std::process::Stdio::null()).status().is_ok_and(|status| status.success())
}

/// Waits until `check` is true.
pub async fn until(what: &str, mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !check() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A reply's sink that keeps what it is told, in order.
#[derive(Default)]
pub struct Recorder {
    pub events: Vec<Value>,
    /// "event:<type>", "ended" and "report" in the order they came.
    pub order: Vec<String>,
    pub reports: Vec<Value>,
    pub wants_report: bool,
}

impl bk_claude::turn::TurnSink for Recorder {
    fn emit(&mut self, event: Value) {
        self.order.push(format!("event:{}", event["type"].as_str().unwrap_or("")));
        self.events.push(event);
    }
    fn ended(&mut self) {
        self.order.push("ended".to_owned());
    }
    fn wants_report(&self) -> bool {
        self.wants_report
    }
    fn report(&mut self, usage: Value) {
        self.order.push("report".to_owned());
        self.reports.push(usage);
    }
}

/// The request the turn tests send.
pub fn body() -> Value {
    json!({
        "model": "claude-test",
        "system": [{ "type": "text", "text": "Be brief." }, { "type": "text", "text": "Use the tools." }],
        "messages": [{ "role": "user", "content": "hi" }],
        "tools": [{ "name": "lookup", "description": "Looks something up.", "input_schema": { "type": "object", "properties": { "query": { "type": "string" } } } }],
    })
}

/// One run of `claude_turn` against the stand-in, in a folder of its own.
pub struct Session {
    pub dir: tempfile::TempDir,
    pub bridge: Arc<FakeBridge>,
    pub options: bk_claude::turn::TurnOptions,
    pub log_file: PathBuf,
}

impl Session {
    pub fn new(mode: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("log.json");
        let mut env = Env::new();
        for (name, value) in [
            ("FAKE_CLAUDE", mode),
            ("CLAUDE_CODE_ENTRYPOINT", "cli"),
            ("CLAUDE_CODE_TETHER_LIVE", "1"),
            ("CLAUDE_CODE_EXTRA_BODY", "{\"x\":1}"),
            ("CLAUDE_CODE_EFFORT_LEVEL", "max"),
            ("FAKE_CLAUDE_ACK_MS", "80"),
        ] {
            env.insert(name.to_owned(), value.to_owned());
        }
        env.insert("FAKE_CLAUDE_LOG".to_owned(), log_file.to_string_lossy().into_owned());
        let bridge = Arc::new(FakeBridge::default());
        let mut options = bk_claude::turn::TurnOptions::new("claude", env, dir.path().join("cwd"), bridge.clone(), log());
        options.launcher = Some(launcher(&copy_fake(dir.path())));
        Self { dir, bridge, options, log_file }
    }

    pub fn set_env(&mut self, name: &str, value: &str) {
        self.options.env.insert(name.to_owned(), value.to_owned());
    }

    pub async fn turn(&self, body: Value) -> (Result<(), PlanError>, Recorder) {
        let mut recorder = Recorder::default();
        let result = bk_claude::turn::claude_turn(&body, &self.options, &mut recorder).await;
        (result, recorder)
    }

    /// What the stand-in wrote about its run.
    pub async fn ran(&self) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(text) = std::fs::read_to_string(&self.log_file)
                && let Ok(value) = serde_json::from_str::<Value>(&text)
            {
                return value;
            }
            assert!(Instant::now() < deadline, "the stand-in never wrote its log");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// The turns of a conversation as a run is sent them (tools named as in [`body`]).
pub fn sent_frames(messages: &Value) -> Vec<Value> {
    let names = bk_claude::tools::ToolNames::new(&json!([{ "name": "lookup", "input_schema": {} }])).unwrap();
    bk_claude::frames::frames(messages, &names, None, false).unwrap()
}

/// The tool call the stand-in makes, and a result for it.
pub fn call() -> Value {
    json!({ "role": "assistant", "content": [{ "type": "tool_use", "id": "toolu_fake", "name": "lookup", "input": { "query": "x" } }] })
}

pub fn result(text: &str) -> Value {
    json!({ "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_fake", "content": text }] })
}

/// A conversation `rounds` tool calls in: the person's turn, then a call and its result for each.
pub fn talk(rounds: usize) -> Value {
    talk_from("hi", rounds)
}

pub fn talk_from(first: &str, rounds: usize) -> Value {
    let mut messages = vec![json!({ "role": "user", "content": first })];
    for round in 0..rounds {
        messages.push(call());
        messages.push(result(&format!("result {round}")));
    }
    Value::Array(messages)
}

pub fn with_messages(messages: Value) -> Value {
    let mut request = body();
    request["messages"] = messages;
    request
}

/// What kind of block a reply began with.
pub fn replied(events: &[Value]) -> Option<String> {
    events.iter().find(|event| event["type"] == "content_block_start").and_then(|event| event["content_block"]["type"].as_str()).map(str::to_owned)
}

/// The same turn run again and again with a pool of stand-ins that wait for requests.
pub struct Pooled {
    pub session: Session,
    pub pool: bk_claude::pool::ClaudePool,
    /// The arguments of every start.
    pub started: Arc<Mutex<Vec<Vec<String>>>>,
    pub lines: Arc<Mutex<Vec<String>>>,
}

impl Pooled {
    pub fn new(rounds: usize) -> Self {
        Self::with(rounds, &[], |_| {})
    }

    pub fn with(rounds: usize, env: &[(&str, &str)], change: impl FnOnce(&mut bk_claude::pool::PoolOptions)) -> Self {
        let mut session = Session::new(&format!("rounds:{rounds}"));
        session.set_env("FAKE_CLAUDE_ACK_MS", "5");
        for (name, value) in env {
            session.set_env(name, value);
        }
        let started = Arc::new(Mutex::new(Vec::new()));
        let launcher = launcher_recording(&copy_fake(session.dir.path()), started.clone());
        let (kept, lines) = kept_log();
        let mut options = bk_claude::pool::PoolOptions::new(kept);
        options.settle = Duration::ZERO;
        options.launcher = Some(launcher.clone());
        change(&mut options);
        let pool = bk_claude::pool::ClaudePool::new(options);
        session.options.launcher = Some(launcher);
        session.options.pool = Some(pool.clone());
        Self { session, pool, started, lines }
    }

    pub fn set_env(&mut self, name: &str, value: &str) {
        self.session.set_env(name, value);
    }

    pub fn where_(&self) -> bk_claude::pool::Where {
        let options = &self.session.options;
        bk_claude::pool::Where {
            file: options.file.clone(),
            env: options.env.clone(),
            cwd: options.cwd.clone(),
            tmp: options.cwd.parent().unwrap().join("claude-tmp"),
        }
    }

    pub fn ensure(&self) {
        self.pool.ensure(&self.where_(), "claude-test");
    }

    pub async fn turn(&self, request: Value) -> (Result<(), PlanError>, Recorder) {
        self.session.turn(request).await
    }

    pub async fn turn_with(&self, request: Value, change: impl FnOnce(&mut bk_claude::turn::TurnOptions)) -> (Result<(), PlanError>, Recorder) {
        let mut options = self.session.options.clone();
        change(&mut options);
        let mut recorder = Recorder::default();
        let result = bk_claude::turn::claude_turn(&request, &options, &mut recorder).await;
        (result, recorder)
    }

    /// The waiting runs that were told a request ahead.
    pub fn told(&self) -> Vec<Arc<bk_claude::pool::Run>> {
        self.pool.runs().into_iter().filter(|run| run.was_told()).collect()
    }

    /// The run that was told a request ahead, once it has taken all of it in.
    pub async fn ready(&self) -> Arc<bk_claude::pool::Run> {
        let pool = self.pool.clone();
        until("a run to be told", || pool.runs().iter().any(|run| run.was_told())).await;
        let run = self.told().remove(0);
        assert!(run.told(Duration::from_secs(10)).await.unwrap().taken_in, "it took in what it was told");
        run
    }

    pub fn starts(&self) -> usize {
        self.started.lock().unwrap().len()
    }

    pub fn running(&self) -> usize {
        running(self.session.dir.path())
    }
}
