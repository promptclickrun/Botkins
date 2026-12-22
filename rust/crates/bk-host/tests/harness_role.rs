//! A workspace speaking the harness role's real IPC contract, with no external providers.

use std::{
    convert::Infallible,
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    response::{Sse, sse::Event},
    routing::{get, post},
};
use bk_gateway::{CodexCli, CodexFuture, GatewayOptions, HttpClient, HttpFuture, HttpRequest, HttpResponse, KeyedConfig, ModelEntry};
use bk_host::harness_role::{HarnessRole, run, run_with};
use bk_ipc::{BoxFuture, Handler, Incoming, Options, Peer, RpcError, reply};
use bk_next::{
    api::EngineApi,
    config::{EngineDirs, connection_url},
    failure::{Failure, Outcome},
    gateway::{Address, GatewayPort},
    host::Launcher,
    plans::Plans,
    process::EngineProcess,
};
use bk_proto::{
    PROTOCOL,
    role::{HELLO, HOST_STOPPING, Hello, HelloReply, Role},
    session::{Sent, Told, call, tell},
};
use bk_rt::{Paths, RoleContext, hub::Listener};
use futures_util::stream;
use serde_json::{Value, json, value::RawValue};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    task::{AbortHandle, JoinHandle},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const BOOT: &str = "harness-role-fixture";
const LIMIT: Duration = Duration::from_secs(10);
const UPSTREAM: &str = "https://harness-provider.invalid/v1";
const PROVIDER: &str = "openai-api";
/// The connection of the engine that its models are reached by: they speak the Responses API.
const CONNECTION: &str = "botkins-openai-api-responses";
const FIRST_KEY: &str = "sk-fixture-before-list";
const SECOND_KEY: &str = "sk-fixture-after-list";
const MODEL: &str = "gpt-harness-role-fixture";
const SESSION: &str = "workspace-chat";
const TURN: &str = "workspace-turn";
const ENGINE_SESSION: &str = "ses_harness_role";
const PROMPT: &str = "The workspace's scripted question";
const ANSWER: &str = "The stub provider answered.";
const CHATGPT: &str = "https://chatgpt.com/backend-api/codex/responses";
const PLAN_TOKEN: &str = "plan-token-fixture";
const PLAN_REPLY: &str = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Seen.\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n";
/// [`PLAN_REPLY`] as `inference.read` carries it.
const PLAN_REPLY_BASE64: &str =
    "ZGF0YTogeyJ0eXBlIjoicmVzcG9uc2Uub3V0cHV0X3RleHQuZGVsdGEiLCJkZWx0YSI6IlNlZW4uIn0KCmRhdGE6IHsidHlwZSI6InJlc3BvbnNlLmNvbXBsZXRlZCIsInJlc3BvbnNlIjp7fX0KCg==";

async fn within<T>(action: &str, future: impl Future<Output = T>) -> T {
    timeout(LIMIT, future).await.unwrap_or_else(|_| panic!("timed out: {action}"))
}

#[derive(Clone)]
struct Workspace {
    hello_seen: CancellationToken,
    reply_to_hello: CancellationToken,
    events: mpsc::UnboundedSender<(String, Value)>,
}

impl Handler for Workspace {
    fn request(&self, incoming: Incoming, _: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let workspace = self.clone();
        Box::pin(async move {
            if incoming.method != HELLO {
                return Err(RpcError::coded("UNKNOWN_METHOD", format!("Unexpected harness request: {}", incoming.method)));
            }
            let hello: Hello = incoming.parse()?;
            assert_eq!(hello.role, Role::Harness);
            assert_eq!(hello.boot, BOOT);
            workspace.hello_seen.cancel();
            workspace.reply_to_hello.cancelled().await;
            reply(&HelloReply { epoch: "fixture".into(), version: "fixture".into(), data_dir: "fixture".into(), protocol: PROTOCOL })
        })
    }

    fn event(&self, incoming: Incoming) -> BoxFuture<()> {
        let events = self.events.clone();
        Box::pin(async move {
            events.send((incoming.method.clone(), incoming.parse().expect("valid event JSON"))).expect("workspace reads events");
        })
    }
}

struct RoleFixture {
    peer: Peer,
    events: mpsc::UnboundedReceiver<(String, Value)>,
    task: JoinHandle<bk_base::Result<()>>,
}

impl RoleFixture {
    async fn connect(mut listener: Listener, task: JoinHandle<bk_base::Result<()>>, initial_key: Option<&str>) -> Self {
        let (read, write) = within("the harness connects to the workspace", bk_rt::hub::accept(&mut listener)).await.unwrap();
        let (events, received) = mpsc::unbounded_channel();
        let workspace = Workspace { hello_seen: CancellationToken::new(), reply_to_hello: CancellationToken::new(), events };
        let peer = Peer::connect(read, write, workspace.clone(), Options::default());
        let fixture = Self { peer, events: received, task };
        within("the harness says hello", workspace.hello_seen.cancelled()).await;
        if let Some(key) = initial_key {
            fixture.keys(json!({(PROVIDER): key})).await;
        }
        workspace.reply_to_hello.cancel();
        // The socket accepts calls while the host is still creating its tool bridge.
        within("the harness finishes starting", async {
            loop {
                match fixture.peer.request::<_, String>(call::VERSION, &json!({})).await {
                    Ok(version) => {
                        assert!(version.starts_with("Botkins harness "), "{version}");
                        break;
                    }
                    Err(error) if error.message.contains("is starting") => tokio::time::sleep(Duration::from_millis(10)).await,
                    Err(error) => panic!("harness.version: {error}"),
                }
            }
        })
        .await;
        fixture
    }

    async fn keys(&self, keys: Value) {
        within("send harness.keys", self.peer.event(call::KEYS, &json!({"keys": keys}))).await.unwrap();
    }

    async fn request(&self, method: &str, params: Value) -> Value {
        within(method, self.peer.request(method, &params)).await.unwrap_or_else(|error| panic!("{method}: {error}"))
    }

    async fn ended(&mut self) -> bk_base::Result<()> {
        within("the harness role exits", &mut self.task).await.expect("role task did not panic")
    }
}

impl Drop for RoleFixture {
    fn drop(&mut self) {
        self.peer.close();
        self.task.abort();
    }
}

struct NoCodex;

impl CodexCli for NoCodex {
    fn renew(&self) -> CodexFuture<()> {
        panic!("this fixture never renews a sign-in")
    }

    fn models(&self) -> CodexFuture<Vec<ModelEntry>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

#[derive(Default)]
struct Upstream(Mutex<Vec<HttpRequest>>);

impl HttpClient for Upstream {
    fn send(&self, request: HttpRequest, _: CancellationToken) -> HttpFuture {
        if request.url == CHATGPT {
            // A model called "turned-down" is refused, as a sign-in that no longer works is.
            let sent: Value = serde_json::from_slice(&request.body).unwrap();
            let status = if sent["model"] == "turned-down" { 401 } else { 200 };
            self.0.lock().unwrap().push(request);
            return Box::pin(async move {
                let body = if status == 200 { PLAN_REPLY.to_owned() } else { format!("{PLAN_TOKEN} was refused") };
                Ok(HttpResponse { status, headers: Default::default(), body: Box::pin(stream::once(async move { Ok(body.into()) })) })
            });
        }
        let key = request.headers.get("authorization").and_then(|value| value.strip_prefix("Bearer "));
        let value = match (request.method.as_str(), request.url.strip_prefix(UPSTREAM), key) {
            ("GET", Some("/models"), Some(FIRST_KEY | SECOND_KEY)) => json!({"data": [{"id": MODEL}]}),
            ("POST", Some("/responses"), Some(FIRST_KEY | SECOND_KEY)) => {
                let sent: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(sent["model"], MODEL);
                assert!(
                    sent["input"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|message| { message["role"] == "user" && message["content"][0]["text"].as_str().is_some_and(|text| text.ends_with(PROMPT)) }),
                    "the scripted turn must send the workspace prompt"
                );
                json!({
                    "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": ANSWER}]}],
                    "usage": {"input_tokens": 17, "output_tokens": 6}
                })
            }
            _ => panic!("unexpected fixture request: {} {} (fixture authorization did not match)", request.method, request.url),
        };
        self.0.lock().unwrap().push(request);
        Box::pin(async move {
            Ok(HttpResponse {
                status: 200,
                headers: [("content-type".into(), "application/json".into())].into(),
                body: Box::pin(stream::once(async move { Ok(value.to_string().into()) })),
            })
        })
    }
}

struct Engine {
    config: PathBuf,
    gateway: Address,
    http: reqwest::Client,
    events: mpsc::UnboundedSender<Event>,
    stream: Mutex<Option<mpsc::UnboundedReceiver<Event>>>,
    finish_turn: bool,
}

impl Engine {
    fn event(&self, kind: &str, mut data: Value) {
        data["sessionID"] = json!(ENGINE_SESSION);
        let wire = Event::default().data(json!({"type": kind, "data": data}).to_string());
        self.events.send(wire).expect("Next listens to the engine stream");
    }
}

async fn engine_events(State(engine): State<Arc<Engine>>) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let stream = engine.stream.lock().unwrap().take().expect("one engine stream");
    engine.event("server.connected", json!({}));
    Sse::new(stream::unfold(stream, |mut stream| async move { stream.recv().await.map(|event| (Ok(event), stream)) }))
}

async fn engine_prompt(State(engine): State<Arc<Engine>>, Path(id): Path<String>, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(id, ENGINE_SESSION);
    let config: Value = serde_json::from_slice(&tokio::fs::read(&engine.config).await.unwrap()).unwrap();
    let settings = &config["providers"][CONNECTION]["settings"];
    let base = connection_url(&engine.gateway.base_url, CONNECTION);
    assert_eq!(settings["baseURL"], base);
    assert_eq!(settings["apiKey"], engine.gateway.secret);
    engine.event("session.execution.started", json!({}));
    let answer: Value = engine
        .http
        .post(format!("{base}/responses"))
        .bearer_auth(&engine.gateway.secret)
        .header(bk_gateway::SESSION_HEADER, id)
        .json(&json!({"model": MODEL, "input": [{"role": "user", "content": [{"type": "input_text", "text": body["text"]}]}], "stream": false}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let text = &answer["output"][0]["content"][0]["text"];
    engine.event("session.text.delta", json!({"delta": text}));
    engine.event("session.text.ended", json!({"text": text}));
    if engine.finish_turn {
        let usage = &answer["usage"];
        engine.event("session.step.ended", json!({
            "finish": "stop", "tokens": {"input": usage["input_tokens"], "output": usage["output_tokens"], "reasoning": 0, "cache": {"read": 0, "write": 0}}, "cost": 0
        }));
        engine.event("session.execution.succeeded", json!({}));
    }
    Json(json!({"data": {"id": "ibx_fixture"}}))
}

struct Attached {
    exit: watch::Sender<bool>,
    server: AbortHandle,
    events: mpsc::UnboundedSender<Event>,
}

impl Drop for Attached {
    fn drop(&mut self) {
        self.server.abort();
    }
}

type EngineSlot = Arc<Mutex<Option<Attached>>>;

struct Attach {
    plans: Arc<Plans>,
    engine: EngineSlot,
    finish_turn: bool,
}

#[async_trait::async_trait]
impl Launcher for Attach {
    async fn launch(&self, dirs: &EngineDirs) -> Outcome<EngineProcess> {
        let gateway = self.plans.address().ok_or_else(|| Failure::new("Next must start the fixture's gateway before the engine."))?;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (events, stream) = mpsc::unbounded_channel();
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let state = Arc::new(Engine {
            config: dirs.file.clone(),
            gateway,
            http,
            events: events.clone(),
            stream: Mutex::new(Some(stream)),
            finish_turn: self.finish_turn,
        });
        let app = Router::new()
            .route("/api/event", get(engine_events))
            .route("/api/model", get(|| async { Json(json!({"data": [{"providerID": CONNECTION, "modelID": MODEL}]})) }))
            .route(
                "/api/session",
                post(|Json(body): Json<Value>| async move { Json(json!({"data": {"id": ENGINE_SESSION, "model": body["model"], "agent": body["agent"]}})) }),
            )
            .route("/api/session/{id}/prompt", post(engine_prompt))
            .route("/api/session/{id}/interrupt", post(|| async { Json(json!({"interrupted": true})) }))
            .with_state(state);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }).abort_handle();
        let (process, exit) = EngineProcess::attached(Arc::new(EngineApi::new(url, "fixture-engine-password".into())?));
        *self.engine.lock().unwrap() = Some(Attached { exit, server, events });
        Ok(process)
    }
}

/// A folder whose paths stay short: a socket's path may be no longer than about a hundred bytes. A pipe on Windows is not a path.
fn short_folder() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    builder.prefix("bk");
    #[cfg(unix)]
    return builder.tempdir_in("/tmp").unwrap();
    #[cfg(windows)]
    return builder.tempdir().unwrap();
}

fn workspace(root: &std::path::Path) -> (RoleContext, HarnessRole, Listener) {
    let paths = Paths::new(root);
    paths.ensure().unwrap();
    let listener = bk_rt::hub::listen(&bk_rt::hub::address(&paths, BOOT)).unwrap();
    (RoleContext { paths, boot: BOOT.into() }, HarnessRole { connect_patience: LIMIT, download_engine: false, trial: true }, listener)
}

async fn start_fixture(root: &std::path::Path, upstream: Arc<Upstream>, slot: EngineSlot, finish_turn: bool, stop: CancellationToken) -> RoleFixture {
    let (ctx, options, listener) = workspace(root);
    let codex_home = root.join("codex");
    std::fs::create_dir(&codex_home).unwrap();
    let keys = [PROVIDER, "openrouter"]
        .into_iter()
        .map(|id| (id.into(), KeyedConfig { api_key: "unused-fixture-option".into(), base_url: Some(UPSTREAM.into()) }))
        .collect();
    let gateway = GatewayOptions { codex_home: Some(codex_home), keys, ..Default::default() };
    let task = tokio::spawn(run_with(ctx, options, stop, gateway, move |plans| {
        let mut plans = plans.with_http(upstream).with_codex(Arc::new(NoCodex));
        for id in ["claude", "copilot", "opencode"] {
            plans = plans.with_models(id, Arc::new(|_| Box::pin(async { Vec::new() })));
        }
        let plans = Arc::new(plans);
        (plans.clone(), Some(Arc::new(Attach { plans, engine: slot, finish_turn })))
    }));
    RoleFixture::connect(listener, task, Some(FIRST_KEY)).await
}

async fn open(role: &RoleFixture, folder: &std::path::Path) {
    role.request(
        call::OPEN,
        json!({"spec": {
            "sessionId": SESSION, "folder": folder, "nativePlan": true, "approval": "read",
            "model": {"model": MODEL, "provider": PROVIDER, "source": PROVIDER}
        }}),
    )
    .await;
}

fn send_params() -> Value {
    json!({"sessionId": SESSION, "turn": TURN, "message": {"prompt": PROMPT}})
}

#[tokio::test]
async fn the_role_uses_keys_before_and_after_first_list_and_tells_billing_before_turn_usage() {
    let root = short_folder();
    let upstream = Arc::new(Upstream::default());
    let engine = EngineSlot::default();
    let stop = CancellationToken::new();
    let mut role = start_fixture(root.path(), upstream.clone(), engine.clone(), true, stop.clone()).await;
    let assert_model = |models: Value| {
        let [entry] = models.as_array().unwrap().as_slice() else { panic!("expected only the fixture model: {models}") };
        assert_eq!(entry["id"], MODEL);
        assert_eq!(entry["provider"], PROVIDER);
        assert_eq!(entry["available"], true);
    };
    assert_model(role.request(call::MODELS, json!({})).await);
    {
        let requests = upstream.0.lock().unwrap();
        let [list] = requests.as_slice() else { panic!("expected one upstream model list") };
        assert_eq!(list.method, "GET");
        assert_eq!(list.url, format!("{UPSTREAM}/models"));
        assert_eq!(list.headers["authorization"], format!("Bearer {FIRST_KEY}"));
    }
    role.keys(json!({})).await;
    assert_eq!(role.request(call::MODELS, json!({})).await, json!([]));
    role.keys(json!({(PROVIDER): SECOND_KEY})).await;
    assert_model(role.request(call::MODELS, json!({})).await);

    open(&role, root.path()).await;
    let sent: Sent = serde_json::from_value(role.request(call::SEND, send_params()).await).unwrap();
    assert_eq!(sent.text, ANSWER);
    let mut ordered = Vec::new();
    while let Ok((method, value)) = role.events.try_recv() {
        match method.as_str() {
            tell::BILLING => {
                assert_eq!(value, json!({"kind": "local", "provider": PROVIDER, "local": false}));
                ordered.push("billing");
            }
            tell::EVENT if value["type"] == "assistant.usage" => {
                let usage: Told = serde_json::from_value(value).unwrap();
                assert_eq!((usage.session_id.as_str(), usage.turn.as_str()), (SESSION, TURN));
                assert_eq!(usage.data["inputTokens"], 17);
                assert_eq!(usage.data["outputTokens"], 6);
                ordered.push("usage");
            }
            _ => {}
        }
    }
    assert_eq!(ordered, ["billing", "usage"]);
    {
        let requests = upstream.0.lock().unwrap();
        let posts: Vec<_> = requests.iter().filter(|request| request.method == "POST").collect();
        let [post] = posts.as_slice() else { panic!("expected one provider request, got {}", posts.len()) };
        assert_eq!(post.headers["authorization"], format!("Bearer {SECOND_KEY}"));
    }
    stop.cancel();
    within("role closes the workspace peer", role.peer.closed()).await;
    engine.lock().unwrap().as_ref().unwrap().exit.send_replace(true);
    role.ended().await.unwrap();
}

#[tokio::test]
async fn cancelling_the_role_closes_an_open_turn_and_engine_stream() {
    let root = short_folder();
    let engine = EngineSlot::default();
    let stop = CancellationToken::new();
    let mut role = start_fixture(root.path(), Arc::new(Upstream::default()), engine.clone(), false, stop.clone()).await;
    open(&role, root.path()).await;
    let peer = role.peer.clone();
    let turn = tokio::spawn(async move { peer.request::<_, Sent>(call::SEND, &send_params()).await });
    within("the actual turn has begun streaming", async {
        loop {
            let (method, value) = role.events.recv().await.expect("workspace has an active peer");
            if method == tell::EVENT && value["type"] == "assistant.message_delta" {
                assert_eq!(value["sessionId"], SESSION);
                assert_eq!(value["turn"], TURN);
                break;
            }
        }
    })
    .await;
    let events = engine.lock().unwrap().as_ref().unwrap().events.clone();
    assert!(!events.is_closed() && !turn.is_finished(), "shutdown must interrupt a live stream");
    stop.cancel();
    within("role closes the workspace peer", role.peer.closed()).await;
    engine.lock().unwrap().as_ref().unwrap().exit.send_replace(true);
    role.ended().await.unwrap();
    let error = within("the in-flight send ends", turn).await.unwrap().expect_err("the open turn lost its connection");
    assert_eq!(error.code.as_deref(), Some("DISCONNECTED"));
    within("the role drops its engine stream", events.closed()).await;
}

#[tokio::test]
async fn production_run_exits_cleanly_after_the_workspace_announces_shutdown() {
    let root = short_folder();
    let (ctx, options, listener) = workspace(root.path());
    let mut role = RoleFixture::connect(listener, tokio::spawn(run(ctx, options, CancellationToken::new())), None).await;
    assert_eq!(role.request(HOST_STOPPING, json!({})).await, true);
    role.peer.close();
    role.ended().await.unwrap();
}

#[tokio::test]
async fn an_unannounced_workspace_disconnect_is_a_role_failure() {
    let root = short_folder();
    let mut role = start_fixture(root.path(), Arc::new(Upstream::default()), EngineSlot::default(), false, CancellationToken::new()).await;
    role.peer.close();
    let error = role.ended().await.expect_err("the supervisor must see a failure after workspace loss");
    assert!(error.to_string().contains("workspace connection ended"), "{error}");
}

/// Computer use in the workspace asks a plan's model here, where the sign-in is.
#[tokio::test]
async fn computer_use_asks_a_plan_once_and_only_its_reply_comes_back() {
    let root = short_folder();
    let upstream = Arc::new(Upstream::default());
    let stop = CancellationToken::new();
    let mut role = start_fixture(root.path(), upstream.clone(), EngineSlot::default(), false, stop.clone()).await;
    std::fs::write(root.path().join("codex/auth.json"), json!({"tokens": {"access_token": PLAN_TOKEN, "account_id": "acct"}}).to_string()).unwrap();
    let ask = |id: &str, model: &str| {
        json!({"id": id, "plan": "codex", "api": "responses", "body": {"model": model, "stream": true, "instructions": "Look.",
            "input": [{"role": "user", "content": [{"type": "input_text", "text": "What is there?"}]}]}})
    };

    let opened = role.request(call::INFERENCE_OPEN, ask("a", "gpt-5.5")).await;
    assert_eq!(opened, json!({"status": 200, "contentType": null}));
    assert_eq!(role.request(call::INFERENCE_READ, json!({"id": "a"})).await, json!({"data": PLAN_REPLY_BASE64}));
    assert_eq!(role.request(call::INFERENCE_READ, json!({"id": "a"})).await, Value::Null);

    // A refusal is its status alone: no second try with a renewed sign-in, and none of its words.
    let refused = role.request(call::INFERENCE_OPEN, ask("b", "turned-down")).await;
    assert_eq!(refused, json!({"status": 401, "contentType": null}));
    assert_eq!(role.request(call::INFERENCE_READ, json!({"id": "b"})).await, Value::Null);
    role.request(call::INFERENCE_CLOSE, json!({"id": "b"})).await;
    {
        let requests = upstream.0.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|request| request.headers["authorization"] == format!("Bearer {PLAN_TOKEN}")));
    }
    stop.cancel();
    within("role closes the workspace peer", role.peer.closed()).await;
    role.ended().await.unwrap();
}
