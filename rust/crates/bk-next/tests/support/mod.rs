//! A scripted stand-in for the engine: a local HTTP server that speaks the engine's API, keeps what it
//! was asked, and plays events when a message arrives. Nothing here reaches a real network or model.

#![allow(dead_code)]
// The harness's own failures are asked for whole, and nothing here is on a hot path.
#![allow(clippy::result_large_err)]

use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes},
    http::{Method, StatusCode, Uri},
    response::Response,
};
use bk_next::{
    Host, Options,
    api::EngineApi,
    gateway::{Address, Connection, ModelFacts, Scripted as ScriptedGateway, Wire},
    host::Launcher,
    install::EngineInstall,
    process::EngineProcess,
    workspace::testing::Scripted as ScriptedWorkspace,
};
use bk_proto::session::{Sent, Spec};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{
    net::TcpListener,
    sync::{Notify, broadcast, watch},
};
use tokio_util::sync::CancellationToken;

/// One thing a script does.
pub enum Step {
    /// An engine event of this type. `sessionID` is added to the data.
    Event(&'static str, Value),
    /// The engine takes the message it was sent (`session.inbox.delivered`).
    Delivered,
    Sleep(u64),
    /// Waits until the test calls [`Fake::open_gate`] with this name.
    Gate(&'static str),
}

pub fn text(delta: &str) -> Vec<Step> {
    vec![
        Step::Event("session.text.started", json!({})),
        Step::Event("session.text.delta", json!({"delta": delta})),
        Step::Event("session.text.ended", json!({"text": delta})),
    ]
}

pub fn step_ended(input: u64, output: u64) -> Step {
    Step::Event(
        "session.step.ended",
        json!({"finish": "stop", "tokens": {"input": input, "output": output, "reasoning": 0, "cache": {"read": 0, "write": 0}}, "cost": 0.0}),
    )
}

/// The usual reply: delivered, executing, some text, a step's usage, done.
pub fn reply(words: &str) -> Vec<Step> {
    let mut steps = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({}))];
    steps.extend(text(words));
    steps.push(step_ended(10, 5));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    steps
}

#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub body: Value,
}

#[derive(Default)]
struct Inner {
    counter: u64,
    sessions: HashMap<String, Value>,
    scripts: VecDeque<Vec<Step>>,
    steers: VecDeque<Vec<Step>>,
    interrupts: VecDeque<Vec<Step>>,
    log: Vec<Request>,
    gates: HashMap<&'static str, Arc<Notify>>,
    /// Paths answered with a fixed JSON body.
    fixed: HashMap<String, Value>,
    /// Requests that fail, by the end of their path.
    refused: Vec<&'static str>,
    /// Requests answered with "not found", by the end of their path.
    missing: Vec<&'static str>,
    /// What a steer waits for before the engine has it.
    steer_gate: Option<&'static str>,
}

/// The engine.
pub struct Fake {
    inner: Mutex<Inner>,
    events: broadcast::Sender<String>,
    /// Ends the event streams that are open now.
    hang_up: broadcast::Sender<()>,
    pub base: String,
    stop: CancellationToken,
}

impl Fake {
    pub async fn start() -> Arc<Fake> {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let base = format!("http://{}", listener.local_addr().expect("an address"));
        let (events, _) = broadcast::channel(1024);
        let (hang_up, _) = broadcast::channel(1);
        let fake = Arc::new(Fake { inner: Mutex::new(Inner::default()), events, hang_up, base, stop: CancellationToken::new() });
        let served = fake.clone();
        let app = Router::new().fallback(move |method: Method, uri: Uri, body: Bytes| {
            let fake = served.clone();
            async move { fake.handle(method, uri, body).await }
        });
        let stop = fake.stop.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).with_graceful_shutdown(async move { stop.cancelled().await }).await;
        });
        fake
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn api(&self) -> Arc<EngineApi> {
        Arc::new(EngineApi::new(self.base.clone(), "secret".into()).expect("an api"))
    }

    /// The next message is answered with these steps.
    pub fn script(&self, steps: Vec<Step>) {
        self.inner().scripts.push_back(steps);
    }

    /// The next steer is answered with these steps.
    pub fn on_steer(&self, steps: Vec<Step>) {
        self.inner().steers.push_back(steps);
    }

    /// Steers reach the engine only once this gate opens.
    pub fn hold_steers(&self, gate: &'static str) {
        self.inner().steer_gate = Some(gate);
    }

    pub fn on_interrupt(&self, steps: Vec<Step>) {
        self.inner().interrupts.push_back(steps);
    }

    pub fn answer(&self, path: &str, body: Value) {
        self.inner().fixed.insert(path.to_owned(), body);
    }

    /// Requests whose path ends this way fail from now on.
    pub fn refuse(&self, ends: &'static str) {
        self.inner().refused.push(ends);
    }

    /// The engine doesn't know this path any more.
    pub fn refuse_missing(&self, ends: &'static str) {
        self.inner().missing.push(ends);
    }

    pub fn open_gate(&self, name: &'static str) {
        self.gate(name).notify_waiters();
        self.gate(name).notify_one();
    }

    fn gate(&self, name: &'static str) -> Arc<Notify> {
        self.inner().gates.entry(name).or_default().clone()
    }

    pub fn requests(&self) -> Vec<Request> {
        self.inner().log.clone()
    }

    /// The requests with a method and a path that ends this way.
    pub fn requests_to(&self, method: &str, ends: &str) -> Vec<Request> {
        self.requests().into_iter().filter(|request| request.method == method && request.path.ends_with(ends)).collect()
    }

    /// Sends one event to whoever listens.
    pub fn emit(&self, kind: &str, data: Value) {
        let _ = self.events.send(json!({"type": kind, "data": data}).to_string());
    }

    /// The event streams drop. The harness follows a new one, and looks at what it may have missed.
    pub fn hang_up(&self) {
        let _ = self.hang_up.send(());
    }

    pub fn session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.inner().sessions.keys().cloned().collect();
        ids.sort();
        ids
    }

    fn play(self: &Arc<Self>, session: String, inbox: String, steps: Vec<Step>) {
        let fake = self.clone();
        tokio::spawn(async move {
            for step in steps {
                match step {
                    Step::Event(kind, mut data) => {
                        if let Some(fields) = data.as_object_mut() {
                            fields.entry("sessionID").or_insert(json!(session));
                        }
                        fake.emit(kind, data);
                    }
                    Step::Delivered => fake.emit("session.inbox.delivered", json!({"sessionID": session, "inboxID": inbox})),
                    Step::Sleep(millis) => tokio::time::sleep(Duration::from_millis(millis)).await,
                    Step::Gate(name) => {
                        let gate = fake.gate(name);
                        tokio::select! {
                            _ = gate.notified() => {}
                            _ = fake.stop.cancelled() => return,
                        }
                    }
                }
            }
        });
    }

    async fn handle(self: Arc<Self>, method: Method, uri: Uri, body: Bytes) -> Response {
        let path = uri.path().to_owned();
        let json_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        if path == "/api/event" {
            return self.stream();
        }
        let request = Request { method: method.to_string(), path: path.clone(), body: json_body.clone() };
        self.inner().log.push(request);
        if self.inner().refused.iter().any(|ends| path.ends_with(ends)) {
            return reply_json(StatusCode::INTERNAL_SERVER_ERROR, json!({"name": "UnknownError", "message": "busy"}));
        }
        if self.inner().missing.iter().any(|ends| path.ends_with(ends)) {
            return reply_json(StatusCode::NOT_FOUND, json!({"name": "NotFound", "message": "not found"}));
        }
        if let Some(fixed) = self.inner().fixed.get(&path).cloned() {
            return reply_json(StatusCode::OK, fixed);
        }
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        match (method.as_str(), parts.as_slice()) {
            ("POST", ["api", "session"]) => {
                let mut inner = self.inner();
                inner.counter += 1;
                let id = format!("ses_{}", inner.counter);
                let info = json!({"id": id, "model": json_body.get("model"), "agent": json_body.get("agent")});
                inner.sessions.insert(id, info.clone());
                reply_json(StatusCode::OK, json!({"data": info}))
            }
            ("GET", ["api", "session", id]) => match self.inner().sessions.get(*id).cloned() {
                Some(info) => reply_json(StatusCode::OK, json!({"data": info})),
                None => reply_json(StatusCode::NOT_FOUND, json!({"name": "NotFound", "message": "no such session"})),
            },
            ("DELETE", ["api", "session", id]) => {
                self.inner().sessions.remove(*id);
                reply_json(StatusCode::OK, json!({"data": true}))
            }
            ("POST", ["api", "session", id, "prompt"]) => {
                let steer = json_body.get("delivery").and_then(Value::as_str) == Some("steer");
                let gate = self.inner().steer_gate.filter(|_| steer);
                if let Some(gate) = gate {
                    self.gate(gate).notified().await;
                }
                let (inbox, steps) = {
                    let mut inner = self.inner();
                    inner.counter += 1;
                    let steps = if steer { inner.steers.pop_front() } else { inner.scripts.pop_front() };
                    (format!("ibx_{}", inner.counter), steps)
                };
                if let Some(steps) = steps {
                    self.play((*id).to_owned(), inbox.clone(), steps);
                }
                reply_json(StatusCode::OK, json!({"data": {"id": inbox}}))
            }
            ("POST", ["api", "session", id, "interrupt"]) => {
                let steps = self.inner().interrupts.pop_front();
                if let Some(steps) = steps {
                    self.play((*id).to_owned(), String::new(), steps);
                } else {
                    self.emit("session.execution.interrupted", json!({"sessionID": id}));
                }
                reply_json(StatusCode::OK, json!({"interrupted": true}))
            }
            ("POST", ["api", "session", ..]) | ("PATCH", ["api", "session", ..]) | ("PUT", ["api", "session", ..]) | ("DELETE", ["api", "session", ..]) => {
                reply_json(StatusCode::OK, json!({"data": {}}))
            }
            ("PUT", ["api", "experimental", "mcp", ..]) | ("POST", ["api", "experimental", "mcp", ..]) | ("DELETE", ["api", "experimental", "mcp", ..]) => {
                reply_json(StatusCode::OK, json!({"data": {}}))
            }
            ("DELETE", ["api", "shell", _]) => reply_json(StatusCode::OK, json!({"data": true})),
            _ => reply_json(StatusCode::NOT_FOUND, json!({"name": "NotFound", "message": "not found"})),
        }
    }

    fn stream(&self) -> Response {
        let mut events = self.events.subscribe();
        let mut hang_up = self.hang_up.subscribe();
        let stop = self.stop.clone();
        let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Bytes, Infallible>>(64);
        tokio::spawn(async move {
            let greeting = format!("data: {}\n\n", json!({"type": "server.connected", "data": {}}));
            if sender.send(Ok(Bytes::from(greeting))).await.is_err() {
                return;
            }
            loop {
                let line = tokio::select! {
                    line = events.recv() => match line {
                        Ok(line) => line,
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => return,
                    },
                    _ = hang_up.recv() => return,
                    _ = stop.cancelled() => return,
                };
                if sender.send(Ok(Bytes::from(format!("data: {line}\n\n")))).await.is_err() {
                    return;
                }
            }
        });
        Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "text/event-stream")
            .body(Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(receiver)))
            .expect("a response")
    }

    pub fn shutdown(&self) {
        self.stop.cancel();
    }
}

fn reply_json(status: StatusCode, body: Value) -> Response {
    Response::builder().status(status).header("content-type", "application/json").body(Body::from(body.to_string())).expect("a response")
}

struct Attach {
    fake: Arc<Fake>,
    exit: Mutex<Option<watch::Sender<bool>>>,
}

#[async_trait::async_trait]
impl Launcher for Attach {
    async fn launch(&self, _dirs: &bk_next::config::EngineDirs) -> bk_next::failure::Outcome<EngineProcess> {
        let (process, exit) = EngineProcess::attached(self.fake.api());
        *self.exit.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(exit);
        Ok(process)
    }
}

/// A host on the fake engine, with its folders.
pub struct Rig {
    pub host: Arc<Host>,
    pub fake: Arc<Fake>,
    pub workspace: Arc<ScriptedWorkspace>,
    pub gateway: Arc<ScriptedGateway>,
    pub dir: TempDir,
    attach: Arc<Attach>,
}

impl Rig {
    pub async fn new() -> Rig {
        Rig::with(|_| {}).await
    }

    pub async fn with(adjust: impl FnOnce(&mut Options)) -> Rig {
        let dir = tempfile::tempdir().expect("a folder");
        let fake = Fake::start().await;
        let workspace = ScriptedWorkspace::new();
        let connection = Connection {
            name: "chatgpt".into(),
            display: Some("ChatGPT".into()),
            wire: Some(Wire::Responses),
            path: "/chatgpt/s/chat".into(),
            models: vec![ModelFacts {
                id: "m1".into(),
                name: Some("M1".into()),
                input: vec!["text".into()],
                reasoning: true,
                max_tokens: Some(8000),
                context_window: Some(200_000),
                max_prompt: None,
            }],
        };
        let gateway = Arc::new(ScriptedGateway::new(Address { base_url: "http://127.0.0.1:1".into(), secret: "gateway-secret".into() }, vec![connection]));
        let attach = Arc::new(Attach { fake: fake.clone(), exit: Mutex::new(None) });
        let data = dir.path().join("botkins-harness");
        let install = EngineInstall::new(data.join("bin")).expect("an install");
        let mut options = Options::new(data, workspace.clone(), gateway.clone(), install);
        options.launcher = Some(attach.clone());
        adjust(&mut options);
        let host = Host::new(options).await.expect("a host");
        Rig { host, fake, workspace, gateway, dir, attach }
    }

    pub fn folder(&self) -> String {
        let folder = self.dir.path().join("work");
        std::fs::create_dir_all(&folder).expect("a folder");
        folder.to_string_lossy().into_owned()
    }

    pub fn spec(&self, id: &str) -> Spec {
        serde_json::from_value(json!({
            "sessionId": id,
            "folder": self.folder(),
            "model": {"model": "m1", "provider": "chatgpt", "source": "chatgpt"},
            "approval": "all",
            "instructions": "Be brief.",
        }))
        .expect("a spec")
    }

    pub async fn call(&self, method: &str, params: Value) -> bk_next::failure::Outcome<Value> {
        bk_next::dispatch(&self.host, method, params, CancellationToken::new()).await
    }

    pub async fn open(&self, id: &str) -> Value {
        self.open_spec(self.spec(id)).await
    }

    pub async fn open_spec(&self, spec: Spec) -> Value {
        self.call(bk_proto::session::call::OPEN, json!({"spec": spec})).await.expect("opened")
    }

    /// Sends a message and waits for its answer.
    pub async fn send(&self, id: &str, turn: &str, prompt: &str) -> bk_next::failure::Outcome<Sent> {
        let value = self.call(bk_proto::session::call::SEND, json!({"sessionId": id, "turn": turn, "message": {"prompt": prompt}})).await?;
        Ok(serde_json::from_value(value).expect("a reply"))
    }

    /// Ends the engine the way a crash would.
    pub fn crash(&self) {
        if let Some(exit) = self.attach.exit.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref() {
            exit.send_replace(true);
        }
    }

    pub fn data_path(&self) -> &Path {
        self.dir.path()
    }
}

/// Waits until a condition holds, or fails the test after a while.
pub async fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    for _ in 0..400 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("never happened: {what}");
}
