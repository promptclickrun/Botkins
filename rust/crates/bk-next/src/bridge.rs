//! The tool bridge: Botkins' own tools, offered to the engine as an MCP server on the loopback
//! (`providers/toolbridge.mjs`).
//!
//! The address answers on 127.0.0.1 only, and only to the secret the session was given. A
//! conversation can keep its address from turn to turn (`key`): closing it keeps the tools listed but
//! refuses their calls until the next turn's `set`, so an engine that keeps a conversation loaded
//! never caches an empty list.

use std::{
    collections::HashMap,
    convert::Infallible,
    net::{Ipv4Addr, SocketAddr},
    pin::Pin,
    sync::{Arc, Mutex, RwLock},
    task::{Context, Poll},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Path as AxumPath, State},
    http::{HeaderMap, Method, Request, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_ipc::BoxFuture;
use bk_proto::session::{ToolAnswer, ToolCard};
use futures_util::Stream;
use serde_json::{Map, Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{broadcast, mpsc},
    task::JoinHandle,
};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;

const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY: usize = 8_000_000;
/// How often a waiting call is told that it is still being worked on.
pub const HEARTBEAT: Duration = Duration::from_secs(15);
/// What a call to a tool that is gone answers.
pub const GONE: &str = "This tool is not available right now.";
/// What a call between turns answers.
pub const IDLE: &str = "No turn is running in this chat right now. Try again in a moment.";

/// What one `tools/call` asks for.
#[derive(Debug)]
pub struct BridgeCall {
    /// The endpoint's name (the session's bridge name).
    pub endpoint: String,
    pub tool: String,
    /// The engine's id for this call: the progress token, else the JSON-RPC request id.
    pub call_id: String,
    pub input: Value,
}

/// Runs a bridged tool. `cancel` fires when the engine drops the call or the endpoint closes.
pub trait ToolHandler: Send + Sync + 'static {
    fn call(&self, call: BridgeCall, cancel: CancellationToken) -> BoxFuture<ToolAnswer>;
}

/// Where the engine connects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    /// `http://127.0.0.1:<port>/mcp/<id>`
    pub url: String,
    /// The Bearer secret.
    pub secret: String,
}

impl Endpoint {
    /// The `Authorization` header value.
    pub fn authorization(&self) -> String {
        format!("Bearer {}", self.secret)
    }
}

struct EndpointState {
    name: String,
    id: String,
    secret: String,
    tools: RwLock<Vec<ToolCard>>,
    idle: Mutex<bool>,
    events: broadcast::Sender<String>,
    running: Mutex<HashMap<String, CancellationToken>>,
    root: CancellationToken,
}

#[derive(Default)]
struct Endpoints {
    by_id: HashMap<String, Arc<EndpointState>>,
    by_name: HashMap<String, String>,
    /// Addresses that stay with a conversation: key → endpoint id.
    kept: HashMap<String, String>,
}

struct Shared {
    handler: Arc<dyn ToolHandler>,
    endpoints: RwLock<Endpoints>,
    address: SocketAddr,
    heartbeat: Duration,
    shutdown: CancellationToken,
}

/// The bridge's server.
pub struct Bridge {
    shared: Arc<Shared>,
    server: Mutex<Option<JoinHandle<std::io::Result<()>>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn random_hex(bytes: usize) -> String {
    let mut random = vec![0u8; bytes];
    // A failing system source would also fail every secret in the harness; nothing sensible follows.
    if getrandom::fill(&mut random).is_err() {
        random = bk_base::uuid().into_bytes().into_iter().take(bytes).collect();
    }
    hex::encode(random)
}

impl Bridge {
    /// Binds `127.0.0.1:0` and starts serving.
    pub async fn start(handler: Arc<dyn ToolHandler>) -> std::io::Result<Bridge> {
        Self::start_with_heartbeat(handler, HEARTBEAT).await
    }

    /// Starts with another heartbeat, for tests.
    pub async fn start_with_heartbeat(handler: Arc<dyn ToolHandler>, heartbeat: Duration) -> std::io::Result<Bridge> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        let shutdown = CancellationToken::new();
        let shared = Arc::new(Shared { handler, endpoints: RwLock::new(Endpoints::default()), address, heartbeat, shutdown: shutdown.clone() });
        let app = Router::new().route("/mcp/{id}", any(handle)).with_state(shared.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).with_graceful_shutdown(shutdown.cancelled_owned()).await });
        Ok(Bridge { shared, server: Mutex::new(Some(server)) })
    }

    /// Opens an address for one session. With a `key` the address is the conversation's and stays the
    /// same each time it is opened.
    pub fn open(&self, name: &str, tools: Vec<ToolCard>, key: Option<&str>) -> Endpoint {
        let mut endpoints = write(&self.shared.endpoints);
        let kept = key.and_then(|key| endpoints.kept.get(key)).and_then(|id| endpoints.by_id.get(id)).cloned();
        let state = match kept {
            Some(state) => state,
            None => {
                let (events, _) = broadcast::channel(64);
                let state = Arc::new(EndpointState {
                    name: name.to_owned(),
                    id: random_hex(12),
                    secret: URL_SAFE_NO_PAD.encode(hex::decode(random_hex(24)).unwrap_or_default()),
                    tools: RwLock::new(Vec::new()),
                    idle: Mutex::new(false),
                    events,
                    running: Mutex::new(HashMap::new()),
                    root: self.shared.shutdown.child_token(),
                });
                endpoints.by_id.insert(state.id.clone(), state.clone());
                if let Some(key) = key {
                    endpoints.kept.insert(key.to_owned(), state.id.clone());
                }
                state
            }
        };
        endpoints.by_name.insert(name.to_owned(), state.id.clone());
        drop(endpoints);
        set_tools_of(&state, tools);
        Endpoint { url: format!("http://{}/mcp/{}", self.shared.address, state.id), secret: state.secret.clone() }
    }

    fn state(&self, name: &str) -> Option<Arc<EndpointState>> {
        let endpoints = read(&self.shared.endpoints);
        endpoints.by_name.get(name).and_then(|id| endpoints.by_id.get(id)).cloned()
    }

    /// Replaces an open endpoint's tools (a session kept between turns gets each turn's own) and
    /// tells the engine when the list changed.
    pub fn set_tools(&self, name: &str, tools: Vec<ToolCard>) {
        if let Some(state) = self.state(name) {
            set_tools_of(&state, tools);
        }
    }

    /// Ends this use of an endpoint: a kept one goes idle, any other is dropped.
    pub fn close(&self, name: &str) {
        let Some(state) = self.state(name) else { return };
        let kept = read(&self.shared.endpoints).kept.values().any(|id| *id == state.id);
        if kept {
            *lock(&state.idle) = true;
        } else {
            self.drop_state(&state);
        }
    }

    /// Removes a conversation's kept address, when the conversation is deleted or let go.
    pub fn forget(&self, key: &str) {
        let state = {
            let mut endpoints = write(&self.shared.endpoints);
            let Some(id) = endpoints.kept.remove(key) else { return };
            endpoints.by_id.get(&id).cloned()
        };
        if let Some(state) = state {
            self.drop_state(&state);
        }
    }

    fn drop_state(&self, state: &Arc<EndpointState>) {
        {
            let mut endpoints = write(&self.shared.endpoints);
            endpoints.by_id.remove(&state.id);
            if endpoints.by_name.get(&state.name) == Some(&state.id) {
                endpoints.by_name.remove(&state.name);
            }
        }
        state.root.cancel();
    }

    /// Active endpoint bearer secrets, for the host's redaction of tool output.
    pub fn secrets(&self) -> Vec<String> {
        read(&self.shared.endpoints).by_id.values().map(|state| state.secret.clone()).collect()
    }

    /// Stops serving and fails every running call.
    pub async fn shutdown(&self) {
        self.shared.shutdown.cancel();
        let ended = std::mem::take(&mut *write(&self.shared.endpoints));
        for state in ended.by_id.values() {
            state.root.cancel();
        }
        let handle = lock(&self.server).take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shared.shutdown.cancel();
    }
}

fn set_tools_of(state: &EndpointState, tools: Vec<ToolCard>) {
    let changed = signature(&read(&state.tools)) != signature(&tools);
    *write(&state.tools) = tools;
    *lock(&state.idle) = false;
    // An engine that keeps its connection lists the tools once; it is told when they change.
    if changed {
        let _ = state.events.send(list_changed_event());
    }
}

/// What an engine lists: each tool's name, description, schema and deferral hint.
fn signature(tools: &[ToolCard]) -> String {
    tools
        .iter()
        .map(|tool| format!("{}\0{}\0{}\0{}\n", tool.name, tool.description, typed_schema(&tool.parameters), tool.defer.as_deref().unwrap_or("never")))
        .collect()
}

const SCHEMA_VALUES: [&str; 4] = ["enum", "const", "default", "examples"];
const SCHEMA_MAPS: [&str; 5] = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];

/// The one JSON Schema type of all these values, or none when they differ or are null.
fn value_type(values: &[Value]) -> Option<&'static str> {
    let kind = |value: &Value| match value {
        Value::Number(number) if number.is_i64() || number.is_u64() || number.as_f64().is_some_and(|float| float.fract() == 0.0) => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Bool(_) => "boolean",
        Value::Null => "object",
        Value::Array(_) | Value::Object(_) => "object",
    };
    let mut kinds: Vec<&'static str> = values.iter().map(kind).collect();
    kinds.sort_unstable();
    kinds.dedup();
    if kinds == ["integer", "number"] {
        return Some("number");
    }
    match kinds.as_slice() {
        [only] if matches!(*only, "string" | "integer" | "number" | "boolean") => Some(only),
        _ => None,
    }
}

/// A tool's schema with a `type` on every `enum` and `const` that has none, taken from its values
/// (`typedSchema`). Gemini models turn a whole request down when one tool has an untyped enum.
pub fn typed_schema(schema: &Value) -> Value {
    match schema {
        Value::Array(items) => Value::Array(items.iter().map(typed_schema).collect()),
        Value::Object(fields) => {
            let mut out = Map::new();
            for (key, value) in fields {
                if SCHEMA_VALUES.contains(&key.as_str()) {
                    out.insert(key.clone(), value.clone());
                } else if SCHEMA_MAPS.contains(&key.as_str()) && value.is_object() {
                    let named: Map<String, Value> =
                        value.as_object().map(|map| map.iter().map(|(name, entry)| (name.clone(), typed_schema(entry))).collect()).unwrap_or_default();
                    out.insert(key.clone(), Value::Object(named));
                } else {
                    out.insert(key.clone(), typed_schema(value));
                }
            }
            if !out.contains_key("type") {
                let values: Option<Vec<Value>> = match out.get("enum") {
                    Some(Value::Array(list)) => Some(list.clone()),
                    _ => out.get("const").map(|value| vec![value.clone()]),
                };
                if let Some(values) = values.filter(|values| !values.is_empty())
                    && let Some(kind) = value_type(&values)
                {
                    out.insert("type".into(), kind.into());
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub(crate) fn input_schema(tool: &ToolCard) -> Value {
    if tool.parameters.is_null() { json!({ "type": "object", "properties": {} }) } else { typed_schema(&tool.parameters) }
}

/// Optional MCP `_meta` hints for engines that support per-tool deferral.
fn tool_meta(tool: &ToolCard) -> Option<Value> {
    let mut meta = Map::new();
    match tool.defer.as_deref() {
        Some("auto") => meta.insert("anthropic/alwaysLoad".into(), false.into()),
        Some("never") => meta.insert("anthropic/alwaysLoad".into(), true.into()),
        _ => None,
    };
    if let Some(hint) = tool.search_hint.as_deref().map(bk_base::js::trim).filter(|hint| !hint.is_empty()) {
        meta.insert("anthropic/searchHint".into(), hint.into());
    }
    (!meta.is_empty()).then_some(Value::Object(meta))
}

async fn handle(State(shared): State<Arc<Shared>>, AxumPath(id): AxumPath<String>, request: Request<Body>) -> Response {
    // A page in a browser must never reach the tools: no browser request carries the secret, and one
    // that names an origin is turned away before anything is read.
    if request.headers().contains_key(header::ORIGIN) {
        return json_status(StatusCode::FORBIDDEN, json!({ "error": "Forbidden" }));
    }
    let endpoint = read(&shared.endpoints).by_id.get(id.trim_end_matches('/')).cloned();
    let Some(endpoint) = endpoint.filter(|endpoint| authorized(request.headers(), &endpoint.secret)) else {
        return json_status(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    };
    match *request.method() {
        Method::DELETE => json_status(StatusCode::OK, json!({})),
        Method::GET => event_stream(endpoint, request.headers()),
        Method::POST => post_rpc(shared, endpoint, request).await,
        _ => json_status(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" })),
    }
}

/// The event stream: the only thing it carries is that the tools changed.
fn event_stream(endpoint: Arc<EndpointState>, headers: &HeaderMap) -> Response {
    if !accepts_sse(headers) {
        return json_status(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let mut events = endpoint.events.subscribe();
    let root = endpoint.root.clone();
    let (sender, receiver) = mpsc::channel::<Result<Bytes, Infallible>>(32);
    tokio::spawn(async move {
        if sender.send(Ok(Bytes::from_static(b": open\n\n"))).await.is_err() {
            return;
        }
        loop {
            tokio::select! {
                biased;
                _ = root.cancelled() => break,
                event = events.recv() => {
                    let text = match event {
                        Ok(event) => event,
                        Err(broadcast::error::RecvError::Lagged(_)) => list_changed_event(),
                        Err(broadcast::error::RecvError::Closed) => break,
                    };
                    if sender.send(Ok(Bytes::from(text))).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut response = Response::new(Body::from_stream(ReceiverStream::new(receiver)));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/event-stream"));
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

async fn post_rpc(shared: Arc<Shared>, endpoint: Arc<EndpointState>, request: Request<Body>) -> Response {
    let wants_stream = accepts_sse(request.headers());
    let Ok(bytes) = to_bytes(request.into_body(), MAX_BODY).await else {
        return json_status(StatusCode::PAYLOAD_TOO_LARGE, json!({ "error": "Too large" }));
    };
    let Ok(message) = serde_json::from_slice::<Value>(&bytes) else {
        return json_status(StatusCode::BAD_REQUEST, json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } }));
    };
    let batch = message.is_array();
    let messages: Vec<Value> = match message {
        Value::Array(list) => list,
        single => vec![single],
    };
    let waiting = messages.iter().any(|m| m.get("method").and_then(Value::as_str) == Some("tools/call") && m.get("id").is_some_and(|id| !id.is_null()));
    let stream = waiting && !batch && wants_stream;
    let progress_token = messages.first().and_then(|m| m.pointer("/params/_meta/progressToken")).cloned().filter(|token| !token.is_null());
    if !waiting {
        let never = CancellationToken::new();
        let replies = futures_util::future::join_all(messages.iter().map(|m| dispatch(&shared, &endpoint, m, &never))).await;
        let replies: Vec<Value> = replies.into_iter().flatten().collect();
        // Notifications and responses get no reply.
        if replies.is_empty() {
            return (StatusCode::ACCEPTED, [(header::CACHE_CONTROL, "no-store")], "").into_response();
        }
        return json_status(StatusCode::OK, if batch { Value::Array(replies) } else { replies.into_iter().next().unwrap_or(Value::Null) });
    }
    // A call that waits: the response opens at once and a pulse keeps it alive until the answer.
    let cancel = endpoint.root.child_token();
    let ids: Vec<String> =
        messages.iter().filter(|m| m.get("method").and_then(Value::as_str) == Some("tools/call")).filter_map(|m| m.get("id")).map(rpc_id).collect();
    for id in &ids {
        lock(&endpoint.running).insert(id.clone(), cancel.clone());
    }
    let (sender, receiver) = mpsc::channel::<Result<Bytes, Infallible>>(32);
    let guard = cancel.clone();
    let heartbeat = shared.heartbeat;
    tokio::spawn(async move {
        let opened = if stream { ": open\n\n" } else { "\n" };
        if sender.send(Ok(Bytes::from_static(opened.as_bytes()))).await.is_err() {
            cancel.cancel();
            return;
        }
        let work = futures_util::future::join_all(messages.iter().map(|m| dispatch_with_token(&shared, &endpoint, m, &cancel, progress_token.as_ref())));
        tokio::pin!(work);
        let mut interval = tokio::time::interval(heartbeat);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        let mut progress = 0u64;
        let replies = loop {
            tokio::select! {
                replies = &mut work => break replies,
                _ = interval.tick() => {
                    progress += 1;
                    let pulse = if !stream {
                        "\n".to_owned()
                    } else if let Some(token) = &progress_token {
                        sse_message(&json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken": token, "progress": progress } }))
                    } else {
                        ": waiting\n\n".to_owned()
                    };
                    if sender.send(Ok(Bytes::from(pulse))).await.is_err() {
                        cancel.cancel();
                    }
                }
            }
        };
        for id in &ids {
            lock(&endpoint.running).remove(id);
        }
        let replies: Vec<Value> = replies.into_iter().flatten().collect();
        let text = if stream {
            sse_message(replies.first().unwrap_or(&Value::Null))
        } else if batch {
            Value::Array(replies).to_string()
        } else {
            replies.first().cloned().unwrap_or(Value::Null).to_string()
        };
        let _ = sender.send(Ok(Bytes::from(text))).await;
    });
    let mut response = Response::new(Body::from_stream(CancelOnDrop { inner: ReceiverStream::new(receiver), cancel: guard }));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static(if stream { "text/event-stream" } else { "application/json" }));
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

async fn dispatch(shared: &Shared, endpoint: &EndpointState, message: &Value, cancel: &CancellationToken) -> Option<Value> {
    dispatch_with_token(shared, endpoint, message, cancel, None).await
}

async fn dispatch_with_token(
    shared: &Shared,
    endpoint: &EndpointState,
    message: &Value,
    cancel: &CancellationToken,
    progress: Option<&Value>,
) -> Option<Value> {
    let method = message.get("method")?.as_str()?;
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let Some(id) = message.get("id").filter(|id| !id.is_null()).cloned() else {
        // The engine dropped a call: only that call is cancelled.
        if method == "notifications/cancelled"
            && let Some(request) = params.get("requestId").map(rpc_id)
            && let Some(token) = lock(&endpoint.running).get(&request).cloned()
        {
            token.cancel();
        }
        return None;
    };
    let ok = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).filter(|asked| PROTOCOLS.contains(asked)).unwrap_or(PROTOCOLS[0]);
            ok(json!({ "protocolVersion": asked, "capabilities": { "tools": { "listChanged": true } }, "serverInfo": { "name": "botkins", "version": "1" } }))
        }
        "ping" => ok(json!({})),
        "tools/list" => {
            let tools: Vec<Value> = read(&endpoint.tools)
                .iter()
                .map(|tool| {
                    let mut entry = json!({ "name": tool.name, "description": tool.description, "inputSchema": input_schema(tool) });
                    if let Some(meta) = tool_meta(tool) {
                        entry["_meta"] = meta;
                    }
                    entry
                })
                .collect();
            ok(json!({ "tools": tools }))
        }
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
            let known = read(&endpoint.tools).iter().any(|tool| tool.name == name);
            // A tool that is gone, or called between turns, fails as a tool error, so the model reads why.
            let refused = if !known {
                Some(GONE)
            } else if *lock(&endpoint.idle) {
                Some(IDLE)
            } else {
                None
            };
            if let Some(text) = refused {
                return ok(json!({ "content": [{ "type": "text", "text": text }], "isError": true }));
            }
            let token = progress.cloned().or_else(|| params.pointer("/_meta/progressToken").cloned());
            let call = BridgeCall {
                endpoint: endpoint.name.clone(),
                tool: name,
                call_id: token.as_ref().map_or_else(|| rpc_id(&id), rpc_id),
                input: params.get("arguments").cloned().filter(|arguments| !arguments.is_null()).unwrap_or_else(|| json!({})),
            };
            let answer = shared.handler.call(call, cancel.clone()).await;
            ok(json!({ "content": answer.content, "isError": answer.is_error }))
        }
        "resources/list" => ok(json!({ "resources": [] })),
        "resources/templates/list" => ok(json!({ "resourceTemplates": [] })),
        "prompts/list" => ok(json!({ "prompts": [] })),
        other => Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {other}") } })),
    }
}

fn json_status(status: StatusCode, value: Value) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], value.to_string()).into_response()
}

fn authorized(headers: &HeaderMap, wanted: &str) -> bool {
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, secret)| secret)
        .unwrap_or_default();
    given.len() == wanted.len() && bool::from(given.as_bytes().ct_eq(wanted.as_bytes()))
}

fn accepts_sse(headers: &HeaderMap) -> bool {
    headers.get(header::ACCEPT).and_then(|value| value.to_str().ok()).is_some_and(|accept| accept.to_ascii_lowercase().contains("text/event-stream"))
}

fn rpc_id(value: &Value) -> String {
    value.as_str().map_or_else(|| value.to_string(), str::to_owned)
}

fn list_changed_event() -> String {
    sse_message(&json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }))
}

fn sse_message(value: &Value) -> String {
    format!("event: message\ndata: {value}\n\n")
}

/// Cancels the calls of a response whose connection was dropped.
struct CancelOnDrop<S> {
    inner: S,
    cancel: CancellationToken,
}

impl<S: Stream + Unpin> Stream for CancelOnDrop<S> {
    type Item = S::Item;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.inner).poll_next(cx)
    }
}

impl<S> Drop for CancelOnDrop<S> {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Echo;

    impl ToolHandler for Echo {
        fn call(&self, call: BridgeCall, cancel: CancellationToken) -> BoxFuture<ToolAnswer> {
            Box::pin(async move {
                if call.tool == "wait" {
                    cancel.cancelled().await;
                    return ToolAnswer { content: vec![json!({"type": "text", "text": "cancelled"})], is_error: true };
                }
                ToolAnswer { content: vec![json!({"type": "text", "text": format!("{} {} {}", call.endpoint, call.call_id, call.input)})], is_error: false }
            })
        }
    }

    fn card(name: &str) -> ToolCard {
        serde_json::from_value(
            json!({"name": name, "description": "d", "parameters": {"type": "object", "properties": {"n": {"type": "number"}}}, "skipPermission": false}),
        )
        .expect("a card")
    }

    async fn rpc(endpoint: &Endpoint, secret: Option<&str>, body: Value) -> (u16, Value) {
        let mut request = reqwest::Client::new().post(&endpoint.url).json(&body);
        if let Some(secret) = secret {
            request = request.header("authorization", format!("Bearer {secret}"));
        }
        let answer = request.send().await.expect("answer");
        (answer.status().as_u16(), answer.json().await.unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn only_the_secret_and_no_browser_origin_reaches_the_tools() {
        let bridge = Bridge::start(Arc::new(Echo)).await.expect("started");
        let endpoint = bridge.open("a", vec![card("one")], None);
        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        assert_eq!(rpc(&endpoint, None, ping.clone()).await.0, 401);
        assert_eq!(rpc(&endpoint, Some("wrong"), ping.clone()).await.0, 401);
        let origin = reqwest::Client::new()
            .post(&endpoint.url)
            .header("authorization", endpoint.authorization())
            .header("origin", "http://x.example")
            .json(&ping)
            .send()
            .await
            .expect("answer");
        assert_eq!(origin.status().as_u16(), 403);
        assert_eq!(rpc(&endpoint, Some(&endpoint.secret), ping).await.0, 200);
        bridge.shutdown().await;
    }

    #[tokio::test]
    async fn tools_are_listed_and_called_with_the_progress_token_or_request_id() {
        let bridge = Bridge::start(Arc::new(Echo)).await.expect("started");
        let endpoint = bridge.open("chat", vec![card("one")], None);
        let secret = endpoint.secret.clone();
        let (_, init) =
            rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}})).await;
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        let (_, listed) = rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})).await;
        assert_eq!(listed["result"]["tools"][0]["name"], "one");
        let (_, called) =
            rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "one", "arguments": {"n": 1}}})).await;
        assert_eq!(called["result"]["content"][0]["text"], r#"chat 3 {"n":1}"#);
        let (_, tokened) = rpc(
            &endpoint,
            Some(&secret),
            json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "one", "_meta": {"progressToken": "p-9"}}}),
        )
        .await;
        assert_eq!(tokened["result"]["content"][0]["text"], "chat p-9 {}");
        let (_, gone) = rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "two"}})).await;
        assert_eq!(gone["result"]["isError"], true);
        assert_eq!(gone["result"]["content"][0]["text"], GONE);
        let (_, unknown) = rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 6, "method": "nope"})).await;
        assert_eq!(unknown["error"]["code"], -32601);
        bridge.shutdown().await;
    }

    #[tokio::test]
    async fn a_kept_address_stays_and_answers_that_no_turn_runs_between_turns() {
        let bridge = Bridge::start(Arc::new(Echo)).await.expect("started");
        let first = bridge.open("a", vec![card("one")], Some("chat-1"));
        bridge.close("a");
        let (_, between) = rpc(&first, Some(&first.secret), json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "one"}})).await;
        assert_eq!(between["result"]["content"][0]["text"], IDLE);
        let again = bridge.open("a", vec![card("one")], Some("chat-1"));
        assert_eq!(again, first);
        let (_, now) = rpc(&again, Some(&again.secret), json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "one"}})).await;
        assert_eq!(now["result"]["isError"], false);
        bridge.shutdown().await;
    }

    #[tokio::test]
    async fn the_engine_dropping_a_waiting_call_cancels_only_that_call() {
        let bridge = Bridge::start_with_heartbeat(Arc::new(Echo), Duration::from_millis(20)).await.expect("started");
        let endpoint = bridge.open("a", vec![card("wait")], None);
        let secret = endpoint.secret.clone();
        let waiting = {
            let (endpoint, secret) = (endpoint.clone(), secret.clone());
            tokio::spawn(
                async move { rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "wait"}})).await },
            )
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (status, _) = rpc(&endpoint, Some(&secret), json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 7}})).await;
        assert_eq!(status, 202);
        let (_, answer) = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("answered").expect("joined");
        assert_eq!(answer["result"]["content"][0]["text"], "cancelled");
        bridge.shutdown().await;
    }

    #[test]
    fn a_schema_gets_a_type_where_the_javascript_gives_one() {
        let typed = typed_schema(&json!({"type": "object", "properties": {"a": {"enum": ["x", "y"]}, "b": {"const": 1}}}));
        assert_eq!(typed["properties"]["a"]["type"], "string");
        assert_eq!(typed["properties"]["b"]["type"], "integer");
    }
}
