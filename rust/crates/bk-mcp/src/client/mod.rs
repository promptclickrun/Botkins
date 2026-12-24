//! A client for MCP servers: what `@modelcontextprotocol/client` is to the JavaScript host.
//!
//! One [`Connection`] is one server. It speaks both eras of the protocol: the 2026-07-28 revision, found by a
//! `server/discover` probe (every request then carries who is asking and what they can do), and the older
//! ones, which start with `initialize`. It reaches a server over standard input and output, Streamable HTTP
//! or the older SSE transport. A connection holds no timers and polls nothing while it is idle: the server's
//! notices arrive on a stream that costs nothing until the server writes to it.

pub mod error;
pub mod http;
pub mod sse;
pub mod stdio;
pub mod wire;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use bk_base::{Json, JsonMut, Map, Value, json};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

pub use error::{ClientError, ClientResult, Drop, Kind};
pub use http::{Auth, Timing};
pub use stdio::Program;

use http::{Http, INBOX_DEPTH, Inbound, MAX_BODY, Origin, Sse};
use stdio::Process;
use wire::{LEGACY, MODERN, TASKS_EXTENSION};

/// How long a request waits for its answer when its caller doesn't say.
pub const REQUEST_MS: u64 = 60_000;
/// How long the `server/discover` probe is given before the connection falls back to `initialize`.
pub const PROBE_MS: u64 = 2500;
/// How long the notice that a request is no longer waited for may take to go out.
pub const CANCEL_MS: u64 = 2000;
/// The most pages of a list read.
const LIST_PAGES: usize = 64;

/// Where a server is.
#[derive(Clone, Debug)]
pub enum Target {
    Stdio(Program),
    Http { url: String, headers: Vec<(String, String)> },
    Sse { url: String, headers: Vec<(String, String)> },
}

/// How a connection is made.
#[derive(Clone)]
pub struct Options {
    /// Who is asking (`clientInfo.name`).
    pub name: String,
    pub version: String,
    /// What the client can do, in the shape of the protocol's `capabilities`.
    pub capabilities: Value,
    /// The header for a remote server's sign-in.
    pub auth: Option<Auth>,
    /// Told the `Server-Timing` of each `tools/call` answer.
    pub timing: Option<Timing>,
    /// Whether the modern revision and the tasks extension are offered (neither is on SSE).
    pub tasks: bool,
    /// Told when the server says its tools changed.
    pub on_list_changed: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Told once when the connection ends, by itself or by a close.
    pub on_close: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The most bytes of one answer, or of one line a program writes, that are read.
    pub max_body: usize,
}

impl Options {
    pub fn new(name: &str, version: &str) -> Self {
        Self {
            name: name.to_owned(),
            version: version.to_owned(),
            capabilities: wire::view_capabilities(),
            auth: None,
            timing: None,
            tasks: true,
            on_list_changed: None,
            on_close: None,
            max_body: MAX_BODY,
        }
    }
}

/// How one request waits.
#[derive(Clone, Default)]
pub struct Request {
    /// The wait for an answer; `None` is [`REQUEST_MS`]. With `reset`, each progress notice starts it again.
    pub timeout: Option<Duration>,
    pub reset: bool,
    /// The wait that no progress extends.
    pub max_total: Option<Duration>,
    /// Asks the server for progress notices.
    pub progress: bool,
    pub cancel: Option<CancellationToken>,
    /// Added to the request's `_meta` (a modern request's envelope entries of the same name are replaced by these).
    pub meta: Option<Map>,
    /// Added to the request's headers.
    pub headers: Vec<(String, String)>,
}

impl Request {
    pub fn within(timeout: Duration) -> Self {
        Self { timeout: Some(timeout), ..Self::default() }
    }
}

/// Which era a connection speaks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Era {
    /// Not yet decided.
    Unknown,
    Legacy(String),
    Modern,
}

struct Waiting {
    answer: oneshot::Sender<ClientResult<Value>>,
    progress: Arc<Notify>,
}

enum Wire {
    Process(Process),
    Http(Http),
    Sse(Sse),
}

impl Wire {
    /// A request is no longer waited for: whatever is still reading its answer is let go of.
    fn forget(&self, id: &Value) {
        if let Self::Http(http) = self {
            http.forget(id);
        }
    }
}

/// A request that waits for its answer. However the wait ends (an answer, a limit, a stop, or the caller no longer
/// being there at all), the entry goes with it.
struct Pending {
    inner: Arc<Inner>,
    name: String,
    id: u64,
}

impl std::ops::Drop for Pending {
    fn drop(&mut self) {
        self.inner.pending.lock().remove(&self.name);
        self.inner.wire.forget(&json!(self.id));
    }
}

/// Why the wait for an answer ended without one.
enum Ended {
    Answer(ClientResult<Value>),
    TimedOut,
    Aborted,
    Stopped,
}

struct Inner {
    options: Options,
    sse: bool,
    stdio: bool,
    wire: Wire,
    pending: Mutex<HashMap<String, Waiting>>,
    next: AtomicU64,
    era: Mutex<Era>,
    server: Mutex<Value>,
    closed: AtomicBool,
    stop: CancellationToken,
    declarations: Mutex<HashMap<String, Vec<wire::Declaration>>>,
}

/// One connection to one server.
pub struct Connection {
    inner: Arc<Inner>,
}

fn key(id: &Value) -> String {
    id.to_string()
}

impl Connection {
    /// Starts the transport: the program, or the stream. The handshake is [`Connection::handshake`].
    pub fn start(target: &Target, options: Options) -> ClientResult<Self> {
        let (inbox, mut inbound) = mpsc::channel::<Inbound>(INBOX_DEPTH);
        let wire = match target {
            Target::Stdio(program) => Wire::Process(Process::start(program, inbox, options.max_body)?),
            Target::Http { url, headers } => {
                Wire::Http(Http::new(Origin::new(url, headers.clone(), options.auth.clone(), options.timing.clone())?.limited(options.max_body), inbox))
            }
            Target::Sse { url, headers } => {
                Wire::Sse(Sse::open(Origin::new(url, headers.clone(), options.auth.clone(), options.timing.clone())?.limited(options.max_body), inbox))
            }
        };
        let inner = Arc::new(Inner {
            options,
            sse: matches!(target, Target::Sse { .. }),
            stdio: matches!(target, Target::Stdio(_)),
            wire,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            era: Mutex::new(Era::Unknown),
            server: Mutex::new(Value::Null),
            closed: AtomicBool::new(false),
            stop: CancellationToken::new(),
            declarations: Mutex::new(HashMap::new()),
        });
        let weak: Weak<Inner> = Arc::downgrade(&inner);
        tokio::spawn(async move {
            while let Some(item) = inbound.recv().await {
                let Some(inner) = weak.upgrade() else { return };
                match item {
                    Inbound::Message(message) => inner.on_message(message),
                    Inbound::Failed(id, error) => inner.fail(&id, error),
                    Inbound::Closed => {
                        inner.ended();
                        return;
                    }
                }
            }
        });
        Ok(Self { inner })
    }

    pub fn era(&self) -> Era {
        self.inner.era.lock().clone()
    }

    /// What the server said it can do.
    pub fn capabilities(&self) -> Value {
        self.inner.server.lock().at("capabilities").clone()
    }

    pub fn instructions(&self) -> Option<String> {
        self.inner.server.lock().text("instructions").map(str::to_owned)
    }

    /// The session the server issued (Streamable HTTP only).
    pub fn session(&self) -> Option<String> {
        match &self.inner.wire {
            Wire::Http(http) => http.session(),
            _ => None,
        }
    }

    /// Whether a call may answer with a task: the modern revision, a server that has the extension, a transport that carries it.
    pub fn accepts_tasks(&self) -> bool {
        self.inner.options.tasks && !self.inner.sse && self.era() == Era::Modern && self.capabilities().at("extensions").has(TASKS_EXTENSION)
    }

    /// How many requests are still waiting for an answer.
    pub fn waiting(&self) -> usize {
        self.inner.pending.lock().len()
    }

    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::SeqCst)
    }

    /// Finds the revision and agrees on it with the server.
    pub async fn handshake(&self) -> ClientResult<()> {
        let inner = &self.inner;
        if let Wire::Sse(sse) = &inner.wire {
            sse.ready().await?;
        }
        if !inner.sse && inner.options.tasks {
            let probe = Request::within(Duration::from_millis(PROBE_MS));
            if let Ok(found) = self.modern("server/discover", json!({}), &probe).await
                && found.list("supportedVersions").iter().any(|version| version.as_str() == Some(MODERN))
            {
                *inner.server.lock() = found;
                *inner.era.lock() = Era::Modern;
                return Ok(());
            }
        }
        self.initialize().await
    }

    async fn initialize(&self) -> ClientResult<()> {
        let inner = &self.inner;
        let params = json!({
            "protocolVersion": LEGACY[0],
            "capabilities": inner.options.capabilities,
            "clientInfo": { "name": inner.options.name, "version": inner.options.version },
        });
        let result = self.send_request("initialize", params, &Request::default()).await?;
        let Some(version) = result.text("protocolVersion").map(str::to_owned) else {
            return Err(ClientError::other(format!("Server sent invalid initialize result: {result}")));
        };
        if !LEGACY.contains(&version.as_str()) {
            return Err(ClientError::other(format!("Server's protocol version is not supported: {version}")));
        }
        *inner.server.lock() = result;
        *inner.era.lock() = Era::Legacy(version.clone());
        if let Wire::Http(http) = &inner.wire {
            http.set_version(&version);
        }
        self.notify("notifications/initialized", None).await
    }

    /// Sends a notification (no answer).
    pub async fn notify(&self, method: &str, params: Option<Value>) -> ClientResult<()> {
        let mut message = json!({ "jsonrpc": "2.0", "method": method });
        if let Some(params) = params {
            message.put("params", params);
        }
        self.inner.send(&message, &[]).await
    }

    /// A request in the revision the connection speaks.
    pub async fn request(&self, method: &str, params: Value, how: &Request) -> ClientResult<Value> {
        if self.era() == Era::Modern { self.modern(method, params, how).await } else { self.send_request(method, params, how).await }
    }

    /// A request with the modern revision's envelope in its `_meta`.
    async fn modern(&self, method: &str, mut params: Value, how: &Request) -> ClientResult<Value> {
        let mut meta = wire::envelope(&self.inner.options.name, &self.inner.options.version, &self.inner.options.capabilities);
        let held = params.get("_meta").and_then(Value::as_object).cloned();
        for (name, value) in held.iter().flatten().chain(how.meta.iter().flatten()) {
            meta.insert(name.clone(), value.clone());
        }
        params.put("_meta", Value::Object(meta));
        self.send_request(method, params, how).await
    }

    async fn send_request(&self, method: &str, mut params: Value, how: &Request) -> ClientResult<Value> {
        let inner = &self.inner;
        if inner.closed.load(Ordering::SeqCst) {
            return Err(ClientError::not_connected());
        }
        let id = inner.next.fetch_add(1, Ordering::SeqCst);
        if how.progress {
            params.fields().entry("_meta").or_insert_with(|| json!({})).put("progressToken", id);
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let (answer, mut receive) = oneshot::channel();
        let progress = Arc::new(Notify::new());
        let name = key(&json!(id));
        inner.pending.lock().insert(name.clone(), Waiting { answer, progress: progress.clone() });
        let _waiting = Pending { inner: inner.clone(), name, id };
        let timeout = how.timeout.unwrap_or(Duration::from_millis(REQUEST_MS));
        let started = tokio::time::Instant::now();
        let ceiling = how.max_total.map(|max| started + max);
        let from = |at: tokio::time::Instant| ceiling.map_or(at + timeout, |ceiling| (at + timeout).min(ceiling));
        let mut deadline = from(started);
        let never = CancellationToken::new();
        let cancel = how.cancel.as_ref().unwrap_or(&never);
        // The send and the wait for the answer are one wait: a server that never answers the POST, or stops in the
        // middle of its body, ends at the deadline like one that is silent after it.
        let mut sending = Box::pin(inner.send(&message, &how.headers));
        let mut sent = false;
        let ended = loop {
            tokio::select! {
                biased;
                received = &mut receive => break Ended::Answer(received.unwrap_or_else(|_| Err(ClientError::closed()))),
                result = &mut sending, if !sent => match result {
                    Ok(()) => sent = true,
                    Err(error) => break Ended::Answer(Err(error)),
                },
                () = progress.notified(), if how.reset => deadline = from(tokio::time::Instant::now()),
                () = tokio::time::sleep_until(deadline) => break Ended::TimedOut,
                () = cancel.cancelled() => break Ended::Aborted,
                () = inner.stop.cancelled() => break Ended::Stopped,
            }
        };
        drop(sending);
        match ended {
            Ended::Answer(outcome) => outcome,
            Ended::TimedOut => {
                inner.cancelled(id, "Request timed out").await;
                Err(ClientError::timeout("Request timed out"))
            }
            Ended::Aborted => {
                inner.cancelled(id, "Request aborted").await;
                Err(ClientError::new(Kind::Aborted, "Request aborted"))
            }
            Ended::Stopped => Err(ClientError::closed()),
        }
    }

    /// Every tool the server lists, in its order, all pages (at most 64).
    pub async fn list_tools(&self, how: &Request) -> ClientResult<Vec<Value>> {
        if self.capabilities().at("tools").is_null() {
            return Ok(Vec::new());
        }
        let mut tools: Vec<Value> = Vec::new();
        let mut previous: Option<Vec<Value>> = None;
        let mut cursor: Option<Value> = None;
        let mut pages = 0;
        loop {
            let params = match &cursor {
                Some(cursor) => json!({ "cursor": cursor }),
                None => json!({}),
            };
            let page = self.request("tools/list", params, how).await?;
            let items = page.list("tools").to_vec();
            let next = page.get("nextCursor").filter(|next| !next.is_null()).cloned();
            pages += 1;
            if cursor.is_some() && next == cursor && previous.as_ref() == Some(&items) {
                break;
            }
            tools.extend(items.iter().cloned());
            previous = Some(items);
            cursor = next;
            if cursor.is_none() {
                break;
            }
            if pages >= LIST_PAGES {
                return Err(ClientError::other(format!("tools/list: exceeded listMaxPages ({LIST_PAGES}); server pagination did not terminate")));
            }
        }
        // A tool whose input says it mirrors a property into a header must say it right, or it is left out.
        let mirrored = self.era() == Era::Modern && !self.inner.stdio;
        let mut declarations = HashMap::new();
        tools.retain(|tool| {
            if !mirrored {
                return true;
            }
            match wire::scan_declarations(tool.at("inputSchema")) {
                Ok(found) => {
                    if let Some(name) = tool.text("name") {
                        declarations.insert(name.to_owned(), found);
                    }
                    true
                }
                Err(_) => false,
            }
        });
        *self.inner.declarations.lock() = declarations;
        Ok(tools)
    }

    /// `tools/call`. The result is the server's, as it answered (a task handle too: see [`Connection::accepts_tasks`]).
    pub async fn call_tool(&self, params: Value, how: &Request) -> ClientResult<Value> {
        let mut how = how.clone();
        if self.era() == Era::Modern {
            let declared = self.inner.declarations.lock().get(params.text("name").unwrap_or("")).cloned();
            if let Some(declared) = declared {
                how.headers.extend(wire::param_headers(&declared, params.at("arguments")));
            }
        }
        self.request("tools/call", params, &how).await
    }

    /// `resources/read`.
    pub async fn read_resource(&self, uri: &str, how: &Request) -> ClientResult<Value> {
        self.request("resources/read", json!({ "uri": uri }), how).await
    }

    /// `tasks/get`.
    pub async fn task_get(&self, id: &str, how: &Request) -> ClientResult<Value> {
        self.request("tasks/get", json!({ "taskId": id }), how).await
    }

    /// `tasks/update`: answers a task's outstanding input requests.
    pub async fn task_update(&self, id: &str, responses: &Value, how: &Request) -> ClientResult<()> {
        self.request("tasks/update", json!({ "taskId": id, "inputResponses": responses }), how).await.map(drop)
    }

    /// `tasks/cancel`: asks; the task may still settle.
    pub async fn task_cancel(&self, id: &str, how: &Request) -> ClientResult<()> {
        self.request("tasks/cancel", json!({ "taskId": id }), how).await.map(drop)
    }

    /// Tells the server the session is over (Streamable HTTP's `DELETE`), best effort.
    pub async fn terminate_session(&self) {
        if let Wire::Http(http) = &self.inner.wire {
            http.terminate().await;
        }
    }

    /// Opens the stream the server tells of changed tools on, when it has one: a `subscriptions/listen` request
    /// on a modern connection (the older revisions open theirs at the handshake).
    pub async fn watch_tools(&self) {
        if self.era() != Era::Modern || self.capabilities().at("tools").at("listChanged") != &json!(true) {
            return;
        }
        let id = format!("listen:{}", self.inner.next.fetch_add(1, Ordering::SeqCst));
        let meta = wire::envelope(&self.inner.options.name, &self.inner.options.version, &self.inner.options.capabilities);
        let message =
            json!({ "jsonrpc": "2.0", "id": id, "method": "subscriptions/listen", "params": { "_meta": meta, "notifications": { "toolsListChanged": true } } });
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let _ = inner.send(&message, &[]).await;
        });
    }

    /// Closes the connection: the program is stopped, the streams end, requests waiting fail. Settles when it is done.
    pub async fn close(&self) {
        let inner = &self.inner;
        inner.stop.cancel();
        match &inner.wire {
            Wire::Process(process) => process.close().await,
            Wire::Http(http) => http.close(),
            Wire::Sse(sse) => sse.close(),
        }
        inner.ended();
    }
}

impl Inner {
    async fn send(&self, message: &Value, extra: &[(String, String)]) -> ClientResult<()> {
        match &self.wire {
            Wire::Process(process) => process.send(message),
            Wire::Http(http) => http.send(message, extra).await,
            Wire::Sse(sse) => sse.send(message).await,
        }
    }

    /// Tells the server a request is no longer waited for. A server that is not answering is not waited for here
    /// either: the notice has [`CANCEL_MS`].
    async fn cancelled(&self, id: u64, reason: &str) {
        let message = json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": id, "reason": reason } });
        let _ = tokio::time::timeout(Duration::from_millis(CANCEL_MS), self.send(&message, &[])).await;
    }

    fn on_message(&self, message: Value) {
        match (message.text("method"), message.has("id")) {
            (None, true) => {
                let waiting = self.pending.lock().remove(&key(message.at("id")));
                if let Some(waiting) = waiting {
                    let outcome = if message.has("error") { Err(ClientError::rpc(message.at("error"))) } else { Ok(message.at("result").clone()) };
                    let _ = waiting.answer.send(outcome);
                }
            }
            (Some(method), true) => self.answer_request(method, message.at("id").clone()),
            (Some("notifications/progress"), false) => {
                if let Some(waiting) = self.pending.lock().get(&key(message.at("params").at("progressToken"))) {
                    waiting.progress.notify_one();
                }
            }
            (Some("notifications/tools/list_changed"), false) => {
                if let Some(changed) = &self.options.on_list_changed {
                    changed();
                }
            }
            _ => {}
        }
    }

    /// A request of the server's own. Only `ping` is answered, and only over a program's pipe: the client declares
    /// no ability a server could ask for, and the HTTP transports carry no answer back without a request of their own.
    fn answer_request(&self, method: &str, id: Value) {
        if *self.era.lock() == Era::Modern {
            return;
        }
        let message = if method == "ping" {
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        } else {
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } })
        };
        match &self.wire {
            Wire::Process(process) => drop(process.send(&message)),
            Wire::Http(_) | Wire::Sse(_) => {}
        }
    }

    fn fail(&self, id: &Value, error: ClientError) {
        if id.is_null() {
            self.fail_all(error);
            return;
        }
        if let Some(waiting) = self.pending.lock().remove(&key(id)) {
            let _ = waiting.answer.send(Err(error));
        }
    }

    fn fail_all(&self, error: ClientError) {
        let all: Vec<Waiting> = self.pending.lock().drain().map(|(_, waiting)| waiting).collect();
        for waiting in all {
            let _ = waiting.answer.send(Err(error.clone()));
        }
    }

    /// The transport is gone: every request waiting fails, and the owner is told once.
    fn ended(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.fail_all(ClientError::closed());
        if let Some(closed) = &self.options.on_close {
            closed();
        }
    }
}

/// A sign-in header source from an async closure.
pub fn auth_from<F, Fut>(work: F) -> Auth
where
    F: Fn(&'static str) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Option<String>> + Send + 'static,
{
    Arc::new(move |reason| -> BoxFuture<'static, Option<String>> { Box::pin(work(reason)) })
}
