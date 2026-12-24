//! One OpenCode model step per Chat Completions request. Next owns tool execution.
//! The server belongs to the provider. Only the temporary sessions and MCP endpoint are ours.

use bk_base::{Json, Value, js, json, now_ms};
use bk_gateway::{
    PlanError,
    opencode::{self, Emit, Follow, Natives, OpenCodeRelay, RELAY_AGENT, RelayNames, TranscriptOptions, USAGE_WAIT_MS},
    seams::BoxFuture,
};
use bk_next::{
    bridge::{Bridge, BridgeCall, ToolHandler},
    stream::{EVENT_BYTES, EventCutter, Frame},
};
use bk_plans::opencode_server::{Api, ApiError, Server};
use bk_proto::session::{ToolAnswer, ToolCard};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashSet, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::OnceCell,
    time::{Instant, sleep_until},
};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

type Result<T> = std::result::Result<T, PlanError>;

fn failed(message: impl Into<String>) -> PlanError {
    PlanError::new(502, "api_error", message)
}

fn refused(error: ApiError) -> PlanError {
    opencode::failure(&json!({"message":error.message, "status":error.status}), "OpenCode couldn't take the request.")
}

fn cancelled() -> PlanError {
    PlanError::new(499, "api_error", "The request was cancelled.")
}

// Register the schema with OpenCode but never run the tool. Interrupting the step and closing
// its bridge endpoint releases the parked call. The original caller handles the tool exactly once.
struct Parked;
impl ToolHandler for Parked {
    fn call(&self, _: BridgeCall, cancel: CancellationToken) -> BoxFuture<ToolAnswer> {
        Box::pin(async move {
            cancel.cancelled().await;
            ToolAnswer { content: vec![json!({"type":"text","text":"This call wasn't run here: the program that asked runs its own tools."})], is_error: true }
        })
    }
}

#[derive(Default)]
struct Remembered {
    natives: Arc<Mutex<Natives>>,
    steps: VecDeque<String>,
}

#[derive(Default)]
struct Reservations {
    busy: HashSet<String>,
    keyed: HashSet<String>,
    dirty: HashSet<String>,
    recent: VecDeque<(String, Remembered)>,
}

struct Session {
    id: String,
    name: String,
    shared: Option<String>,
    memory: Remembered,
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut text, "{byte:02x}").unwrap();
    }
    text
}

fn fresh_id() -> String {
    hex(&bk_base::random_bytes::<12>())
}

fn cache_names(body: &Value) -> (String, Option<String>) {
    let first = body.list("messages").iter().find(|m| m.text("role") == Some("user")).map(|m| m.at("content"));
    let system = body.list("messages").iter().filter(|m| m.text("role") == Some("system")).map(|m| m.at("content")).collect::<Vec<_>>();
    let base = Sha256::digest(js::stringify(&json!([system, first])));
    let id = body.text("prompt_cache_key").filter(|key| !key.is_empty()).map(|key| {
        let hash = Sha256::new().chain_update(b"botkins-relay\0").chain_update(key).finalize();
        format!("ses_{}", hex(&hash[..12]))
    });
    (format!("b{}", hex(&base[..3])), id)
}

impl Reservations {
    fn take(&mut self, (base, key): (String, Option<String>)) -> Session {
        let mut name = base.clone();
        let mut n = 2;
        while !self.busy.insert(name.clone()) {
            name = format!("{base}x{n}");
            n += 1;
        }
        // Bounded tombstones. If even this many deletes have failed, use only fresh ids until
        // the server restarts. Never evict a known failed delete and reuse its live session.
        let shared = key.filter(|id| self.dirty.len() < 4096 && !self.dirty.contains(id) && self.keyed.insert(id.clone()));
        let id = shared.clone().unwrap_or_else(|| format!("ses_{}", fresh_id()));
        let memory = self.recent.iter().position(|(key, _)| key == &id).and_then(|i| self.recent.remove(i)).map(|(_, m)| m).unwrap_or_default();
        Session { id, name, shared, memory }
    }

    fn release(&mut self, session: Session, removed: bool) {
        self.busy.remove(&session.name);
        if let Some(key) = session.shared {
            self.keyed.remove(&key);
            if !removed {
                self.dirty.insert(key);
            } else {
                self.recent.push_back((key, session.memory));
                if self.recent.len() > 32 {
                    self.recent.pop_front();
                }
            }
        }
    }
}

struct Inner {
    server: Server,
    dir: PathBuf,
    location: OnceCell<String>,
    project: Mutex<Option<(Weak<Api>, String)>>,
    bridge: OnceCell<Bridge>,
    sessions: Mutex<Reservations>,
    closing: CancellationToken,
    running: TaskTracker,
}

#[derive(Clone)]
pub struct Relay(Arc<Inner>);

impl Relay {
    /// Pass the harness's private data folder.
    pub fn new(server: Server, data_dir: PathBuf) -> Self {
        Self(Arc::new(Inner {
            server,
            dir: data_dir.join("opencode"),
            location: OnceCell::new(),
            project: Mutex::new(None),
            bridge: OnceCell::new(),
            sessions: Mutex::new(Reservations::default()),
            closing: CancellationToken::new(),
            running: TaskTracker::new(),
        }))
    }

    /// Call after closing the gateway, before stopping the provider's server.
    pub async fn shutdown(&self) {
        self.0.closing.cancel();
        self.0.running.close();
        self.0.running.wait().await;
        if let Some(bridge) = self.0.bridge.get() {
            bridge.shutdown().await;
        }
    }
}

impl OpenCodeRelay for Relay {
    fn turn(&self, body: Value, emit: Emit, cancel: CancellationToken) -> BoxFuture<Result<()>> {
        let relay = self.0.clone();
        Box::pin(async move {
            // A dropped HTTP request must still interrupt and remove the imported session.
            let child = cancel.child_token();
            let _cancel_on_drop = child.clone().drop_guard();
            let tracker = relay.running.clone();
            tracker.spawn(async move { relay.run(body, emit, child).await }).await.map_err(|_| failed("OpenCode stopped."))?
        })
    }
}

fn variant(levels: &Value, wanted: &str) -> Option<String> {
    let offered = |level: &str| levels.list("efforts").iter().any(|v| v == level);
    if offered(wanted) {
        return Some(wanted.into());
    }
    let order = ["minimal", "low", "medium", "high", "xhigh", "max"];
    let at = order.iter().position(|level| *level == wanted)?;
    order[..at].iter().rev().chain(&order[at + 1..]).find(|level| offered(level)).map(|s| s.to_string())
}

impl Inner {
    async fn directory(&self) -> Result<&String> {
        self.location
            .get_or_try_init(|| async {
                let fail = |_| failed("OpenCode couldn't prepare the relay folder.");
                tokio::fs::create_dir_all(&self.dir).await.map_err(fail)?;
                tokio::fs::write(self.dir.join("opencode.json"), format!("{}\n", opencode::relay_config())).await.map_err(fail)?;
                Ok(self.dir.to_string_lossy().into_owned())
            })
            .await
    }

    async fn project(&self, api: &Arc<Api>, location: &Value) -> Result<String> {
        let identity = Arc::downgrade(api);
        if let Some((_, id)) = self.project.lock().unwrap().as_ref().filter(|(known, _)| known.ptr_eq(&identity)) {
            return Ok(id.clone());
        }
        let reply = api.post("/api/session", Some(&json!({"location":location,"title":"Botkins"})), None, None).await.map_err(refused)?;
        let data = reply.at("data");
        let id = data
            .filled("id")
            .filter(|id| id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')))
            .ok_or_else(|| failed("OpenCode returned no session id."))?;
        let _ = api.delete(&format!("/api/session/{id}"), None).await;
        let project = data.filled("projectID").ok_or_else(|| failed("OpenCode returned no project id."))?;
        *self.project.lock().unwrap() = Some((identity, project.to_owned()));
        Ok(project.into())
    }

    async fn model(&self, body: &Value, provider: &str, id: &str) -> Value {
        let mut model = json!({"providerID":provider,"id":id});
        if let Some(wanted) = body.filled("reasoning_effort").filter(|v| *v != "none")
            && let Ok(catalog) = self.server.models().await
            && let Some(item) = catalog.iter().find(|m| m.at("id") == body.at("model"))
            && let Some(level) = variant(item, wanted)
        {
            model["variant"] = level.into();
        }
        model
    }

    async fn run(&self, body: Value, emit: Emit, cancel: CancellationToken) -> Result<()> {
        let Some((provider, id)) = body.text("model").and_then(|s| s.split_once('/')).filter(|(p, m)| !p.is_empty() && !m.is_empty()) else {
            return Err(PlanError::new(400, "invalid_request_error", "Name an OpenCode model as <service>/<model>."));
        };
        let _hold = self.server.hold();
        let (api, dir, model) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            _ = self.closing.cancelled() => return Err(cancelled()),
            input = async {
                let api = self.server.api().await.map_err(|err|failed(err.message()))?;
                Ok::<_,PlanError>((api,self.directory().await?,self.model(&body,provider,id).await))
            } => input?,
        };
        let location = json!({"directory":dir});
        let project = self.project(&api, &location).await?;
        let keys = cache_names(&body);
        let mut session = self.sessions.lock().unwrap().take(keys);
        let mut request = Request { api: &api, session: &mut session, dir, bridge: &self.bridge, imported: false, offered: false, interrupted: false };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.closing.cancelled() => Err(cancelled()),
            done = request.answer(body,model,project,location,emit) => done,
        };
        let removed = request.cleanup(result.is_err()).await;
        self.sessions.lock().unwrap().release(session, removed);
        result
    }
}

struct Request<'a> {
    api: &'a Api,
    session: &'a mut Session,
    dir: &'a str,
    bridge: &'a OnceCell<Bridge>,
    imported: bool,
    offered: bool,
    interrupted: bool,
}

impl Request<'_> {
    async fn offer(&mut self, tools: Vec<ToolCard>) -> Result<()> {
        let bridge = self.bridge.get_or_try_init(|| Bridge::start(Arc::new(Parked))).await.map_err(|_| failed("OpenCode couldn't open the tool bridge."))?;
        let name = &self.session.name;
        let endpoint = bridge.open(name, tools, None);
        self.offered = true;
        let body = json!({"config":{"type":"remote","url":endpoint.url,
            "headers":{"Authorization":endpoint.authorization()},"oauth":false,"codemode":false}});
        self.api.put(&format!("/api/experimental/mcp/{name}"), &body, Some(self.dir)).await.map_err(refused)?;
        Ok(())
    }

    async fn interrupt(&mut self) {
        let path = format!("/api/session/{}/interrupt", self.session.id);
        let _ = self.api.post(&path, None, None, Some(Duration::from_secs(10))).await;
        self.interrupted = true;
    }

    async fn cleanup(&mut self, failed: bool) -> bool {
        if self.imported && failed && !self.interrupted {
            self.interrupt().await;
        }
        if self.offered {
            let name = &self.session.name;
            if let Some(bridge) = self.bridge.get() {
                bridge.close(name);
            }
            let _ = self.api.delete(&format!("/api/experimental/mcp/{name}"), Some(self.dir)).await;
        }
        !self.imported || self.api.delete(&format!("/api/session/{}", self.session.id), None).await.is_ok()
    }

    async fn answer(&mut self, body: Value, model: Value, project: String, location: Value, emit: Emit) -> Result<()> {
        let tools: Vec<_> = body
            .list("tools")
            .iter()
            .filter(|tool| tool.text("type") == Some("function"))
            .map(|tool| tool.at("function"))
            .filter(|f| f.filled("name").is_some())
            .collect();
        let listed = tools.iter().map(|f| f.at("name").clone()).collect::<Vec<_>>();
        let names = opencode::relay_names(&self.session.name, &listed)?;
        let now = now_ms();
        let mut transcript = opencode::transcript(
            &body,
            &names,
            TranscriptOptions { model: Some(model.clone()), now, natives: &self.session.memory.natives.lock().unwrap(), id: &mut opencode::message_id },
        )?;
        if let Some(first) = tools.first() {
            let first = first.text("name").unwrap();
            transcript.system.push_str(&format!(
                "\n\nThe tools are offered under the names `{}<tool>`: call `{}` for {}, and so on.",
                names.prefix,
                names.native(first),
                first
            ));
            let cards = tools
                .iter()
                .map(|tool| ToolCard {
                    name: names.listed(tool.text("name").unwrap()),
                    description: tool.text("description").unwrap_or_default().into(),
                    parameters: tool.get("parameters").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!({"type":"object","properties":{}})),
                    ..Default::default()
                })
                .collect();
            self.offer(cards).await?;
        }
        let model_name = body.at("model").clone();
        drop(body);
        let id = &self.session.id;
        let mut import = json!({
            "info":{"id":id,"projectID":project,"agent":RELAY_AGENT,"model":model,"cost":0,
                "tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},
                "time":{"created":now,"updated":now},"title":"Botkins model turn","location":location,
                "permissions":[{"action":"*","resource":"*","effect":"deny"},
                    {"action":format!("{}_*",self.session.name),"resource":"*","effect":"allow"}]},
            "location":location,
        });
        import["messages"] = Value::Array(transcript.messages);
        self.imported = true;
        self.api.post("/api/experimental/session/import", Some(&import), None, None).await.map_err(refused)?;
        drop(import);
        if !transcript.system.is_empty() {
            self.api
                .put(&format!("/api/experimental/session/{id}/instructions/entries/botkins"), &json!({"value":transcript.system.trim()}), None)
                .await
                .map_err(refused)?;
        }
        let response = tokio::time::timeout(
            Duration::from_secs(30),
            self.api.http().get(format!("{}/api/event", self.api.base())).header("authorization", self.api.authorization()).send(),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .ok_or_else(|| failed("Botkins lost its connection to OpenCode."))?;
        if !response.status().is_success() {
            return Err(opencode::failure(&json!({"status":response.status().as_u16()}), "OpenCode refused its event stream."));
        }
        let path = format!("/api/session/{id}/prompt");
        let api = self.api;
        let prompt = async { api.post(&path, Some(&transcript.prompt), None, None).await.map_err(refused) };
        tokio::try_join!(prompt, self.follow(response, names, model_name, emit))?;
        Ok(())
    }

    async fn follow(&mut self, mut response: reqwest::Response, names: RelayNames, model: Value, emit: Emit) -> Result<()> {
        // Follow may finish one event with a delta, a stop and usage. Drain that event completely
        // before reading another, so the client's backpressure reaches the upstream connection.
        let pending = Arc::new(Mutex::new(Vec::new()));
        let sink = pending.clone();
        let mut step = Follow::new(
            &self.session.id,
            format!("chatcmpl-{}", fresh_id()),
            now_ms() / 1000,
            model,
            names,
            self.session.memory.steps.iter().cloned().collect(),
            Box::new(move |v| sink.lock().unwrap().push(v)),
        )
        .remembering(self.session.memory.natives.clone());
        let mut cutter = EventCutter::new(EVENT_BYTES);
        let mut frames = Vec::new();
        let mut deadline = None;
        let result = async {
            loop {
                let chunk = tokio::select! {
                    biased;
                    _ = async { if let Some(at)=deadline { sleep_until(at).await; } else { std::future::pending::<()>().await; } } => {
                        step.expire();
                        drain(&pending,&emit).await?;
                        return Ok(());
                    }
                    chunk = response.chunk() => chunk.ok().flatten(),
                };
                let Some(chunk) = chunk else {
                    if deadline.is_some() {
                        step.expire();
                        return drain(&pending, &emit).await;
                    }
                    return Err(failed("Botkins lost its connection to OpenCode. Send the message again."));
                };
                cutter.push(&chunk, &mut frames);
                for frame in frames.drain(..) {
                    let Frame::Data(data) = frame else { continue };
                    let Ok(event) = serde_json::from_slice::<Value>(&data) else { continue };
                    let taken = step.take(event.text("type").unwrap_or_default(), event.at("data"));
                    if taken.wait && deadline.is_none() {
                        deadline = Some(Instant::now() + Duration::from_millis(USAGE_WAIT_MS));
                    }
                    if taken.stop && !self.interrupted {
                        self.interrupt().await;
                    }
                    drain(&pending, &emit).await?;
                    if let Some(done) = step.outcome() {
                        return done.clone();
                    }
                }
            }
        }
        .await;
        self.session.memory.steps.extend(step.steps());
        while self.session.memory.steps.len() > 50 {
            self.session.memory.steps.pop_front();
        }
        result
    }
}

async fn drain(pending: &Mutex<Vec<Value>>, emit: &Emit) -> Result<()> {
    let chunks = std::mem::take(&mut *pending.lock().unwrap());
    for chunk in chunks {
        emit(chunk).await?;
    }
    Ok(())
}
