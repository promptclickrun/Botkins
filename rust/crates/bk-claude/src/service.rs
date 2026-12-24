//! What the gateway calls for a Claude plan: a Messages request in, a stream of Server-Sent Events (or one
//! message) out (`claudeRequest`, `warm`, `clearClaudeSession`, `onClaudeRequest` and `stop` in
//! harness/gateway.mjs).
//!
//! The Botkins harness never turns tool deferral on for a Claude plan, so a request is served as the
//! JavaScript serves it with deferral off: the `defer_loading` flags the runtime put on its tools are
//! taken off, and nothing else of the request is changed. Tool search, deferred tools and the tool-usage
//! subscription are not part of this crate.
//!
//! A request's turn runs as a task of its own. The answer's head (200 and an event stream, a whole message,
//! or the failure) is known when the first event comes or the turn fails, and that is what [`messages`]
//! waits for. A client that goes away before the reply is whole ends its request, and nothing else.
//!
//! [`messages`]: ClaudeService::messages

use std::{
    collections::{HashMap, VecDeque},
    io,
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{
    Value, js, json,
    json::{Json, truthy},
};
use bytes::Bytes;
use futures_util::{future::BoxFuture, stream::BoxStream};
use regex::Regex;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::{
    Log,
    backlog::Backlog,
    bridge::ToolBridge,
    command::Env,
    disk::DiskReport,
    error::PlanError,
    outline::{ThinkingModels, session_id_for},
    pool::{ClaudePool, PoolOptions, Where, run_files},
    proc::{Launcher, QUEUE_BYTES},
    relay::{ClaudeRelay, Dispatch},
    reply::Assembler,
    tools::is_server_tool,
    turn::{RelayChoice, TurnOptions, TurnSink, claude_turn, system_text},
    wire::stringify,
};

static ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A/claude(?:/s/[^/]+)?(?:/(?:fast|ultrafast))?/v1/messages\z").expect("a fixed pattern"));

/// How many bytes of a reply wait for its client before the turn stops reading from Claude Code.
pub const BACKLOG_BYTES: usize = 4 * 1024 * 1024;

/// How many sessions keep their state (the models that signed their thinking). The one used longest ago goes first.
const MAX_SESSIONS: usize = 200;

/// What the Claude provider gives for each request: the person's Claude Code and how to run it.
#[derive(Clone)]
pub struct RunConfig {
    /// The Claude Code program, or none when it isn't installed.
    pub file: Option<String>,
    /// Its environment (the person's own, as the Claude provider prepares it).
    pub env: Env,
    /// A folder of Botkins' own for it to run in, the same every time (`<data>/harness/claude`).
    pub cwd: PathBuf,
    /// Where its own files go (`<data>/harness/claude-tmp`).
    pub tmp: Option<PathBuf>,
    /// The local tool server, to list the tools.
    pub bridge: Arc<dyn ToolBridge>,
    /// Told what Claude Code says about the models it used, at the end of a run: each one's context window and the most it
    /// may write on this plan.
    pub report: Option<Arc<dyn Fn(Value) + Send + Sync>>,
}

/// Gives the run configuration; called for each request and each [`warm`](ClaudeService::warm).
pub type Provider = Arc<dyn Fn() -> BoxFuture<'static, Result<RunConfig, PlanError>> + Send + Sync>;

/// The model and speed a reply was served with, as Anthropic names them on each message.
#[derive(Clone, Debug, PartialEq)]
pub struct ServedReply {
    /// The model the request named (often an alias such as `opus`).
    pub model: Option<String>,
    pub session: Option<String>,
    /// The speed the reply was served at: what Anthropic says, else "fast" when the request asked for fast mode.
    pub speed: Option<String>,
    /// The model Anthropic says answered.
    pub resolved: Option<String>,
}

/// Told each reply that was served.
pub type OnServed = Arc<dyn Fn(&ServedReply) + Send + Sync>;

/// Told the tool-schema size of each request as it goes out: the session it belongs to and `{ tools, chars, tokens }`, or none
/// when the request lists no tools.
pub type RequestListener = Arc<dyn Fn(&str, Option<&Value>) + Send + Sync>;

/// How the service is run.
#[derive(Clone)]
pub struct ServiceOptions {
    /// How many runs of Claude Code wait for a request. Zero for none.
    pub waiting: usize,
    /// How long after its start a waiting run is taken to have finished starting; the pool's default when none.
    pub settle: Option<Duration>,
    pub log: Log,
    /// Changes what is started (tests pass a stand-in program).
    pub launcher: Option<Launcher>,
    /// Told each reply that was served (the speed ledger).
    pub on_served: Option<OnServed>,
    /// Tells the host's record that a folder couldn't be written to.
    pub disk: Option<DiskReport>,
    /// How many bytes of a reply may wait for a client that reads slowly before the run is not read from any more.
    pub backlog_bytes: usize,
    /// How many bytes of what Claude Code says may wait to be taken by the turn (each run has this much).
    pub read_ahead_bytes: usize,
}

impl ServiceOptions {
    /// The defaults of the JavaScript, logging through `log`.
    pub fn new(log: Log) -> Self {
        Self { waiting: 2, settle: None, log, launcher: None, on_served: None, disk: None, backlog_bytes: BACKLOG_BYTES, read_ahead_bytes: QUEUE_BYTES }
    }
}

/// A Messages request for the Claude plan.
pub struct MessagesRequest {
    /// The gateway path: `/claude[/s/<session>][/fast|/ultrafast]/v1/messages`.
    pub path: String,
    /// The request as the runtime wrote it.
    pub body: Value,
    /// The Botkins session the request belongs to, when it names one.
    pub session_key: Option<String>,
    /// The speed tier resolved for the path's `/fast` or `/ultrafast`: fast mode.
    pub fast_mode: bool,
    /// The session's longer prompt cache ("1h") is wanted.
    pub long_cache: bool,
    /// Told the size of the tools in the request Claude Code sends, once it is sent (null: it has none).
    pub on_schema: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    /// The client hung up.
    pub signal: CancellationToken,
}

/// The answer to a Messages request.
pub struct MessagesResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// The body. A stream of events lasts as long as the reply; the client leaving before it ends ends the request.
    pub body: BoxStream<'static, io::Result<Bytes>>,
}

/// A hold on [`ClaudeService::on_request`]; the listener stays until it is let go.
pub struct Subscription {
    service: Arc<Inner>,
    id: u64,
}

impl Subscription {
    /// Stops the listener.
    pub fn unsubscribe(self) {
        locked(&self.service.listeners).retain(|(id, _)| *id != self.id);
    }
}

#[derive(Default)]
struct Sessions {
    models: HashMap<String, Arc<ThinkingModels>>,
    order: VecDeque<String>,
}

impl Sessions {
    /// A session's state, made when it is new; the one used longest ago is let go beyond the limit.
    fn ensure(&mut self, key: &str) -> Arc<ThinkingModels> {
        self.order.retain(|each| each != key);
        self.order.push_back(key.to_owned());
        let models = self.models.entry(key.to_owned()).or_default().clone();
        while self.models.len() > MAX_SESSIONS {
            let Some(oldest) = self.order.pop_front() else { break };
            if oldest == key {
                self.order.push_front(oldest);
                break;
            }
            self.models.remove(&oldest);
        }
        models
    }

    fn clear(&mut self, key: &str) {
        self.models.remove(key);
        self.order.retain(|each| each != key);
    }
}

struct Inner {
    provider: Provider,
    relay: ClaudeRelay,
    pool: Option<ClaudePool>,
    sessions: Mutex<Sessions>,
    listeners: Mutex<Vec<(u64, RequestListener)>>,
    next_listener: Mutex<u64>,
    /// The bytes of every reply that wait for their client.
    queued: Arc<AtomicUsize>,
    options: ServiceOptions,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The Claude plan as the gateway uses it.
#[derive(Clone)]
pub struct ClaudeService {
    inner: Arc<Inner>,
}

impl ClaudeService {
    pub fn new(provider: Provider, options: ServiceOptions) -> Self {
        let relay = ClaudeRelay::new(options.log.clone(), Env::new());
        let pool = (options.waiting > 0).then(|| {
            let mut pool = PoolOptions::new(options.log.clone());
            pool.size = options.waiting;
            if let Some(settle) = options.settle {
                pool.settle = settle;
            }
            pool.relay = Some(relay.clone());
            pool.launcher = options.launcher.clone();
            pool.disk = options.disk.clone();
            pool.queue_bytes = options.read_ahead_bytes;
            ClaudePool::new(pool)
        });
        let inner = Inner {
            provider,
            relay,
            pool,
            sessions: Mutex::new(Sessions::default()),
            listeners: Mutex::new(Vec::new()),
            next_listener: Mutex::new(0),
            queued: Arc::default(),
            options,
        };
        Self { inner: Arc::new(inner) }
    }

    /// The pool of waiting runs, if there is one.
    pub fn pool(&self) -> Option<&ClaudePool> {
        self.inner.pool.as_ref()
    }

    /// The relay the runs talk through.
    pub fn relay(&self) -> &ClaudeRelay {
        &self.inner.relay
    }

    /// How many bytes of replies wait for the clients that are reading them: each reply is held to
    /// [`backlog_bytes`](ServiceOptions::backlog_bytes) and one event.
    pub fn queued_bytes(&self) -> usize {
        self.inner.queued.load(Ordering::SeqCst)
    }

    /// Forgets a session's state when a chat restarts or is deleted.
    pub fn clear_session(&self, session_key: &str) {
        if !session_key.is_empty() {
            locked(&self.inner.sessions).clear(session_key);
        }
    }

    /// Subscribes to the tool-schema size of each Claude request as it goes out.
    pub fn on_request(&self, listener: RequestListener) -> Subscription {
        let id = {
            let mut next = locked(&self.inner.next_listener);
            *next += 1;
            *next
        };
        locked(&self.inner.listeners).push((id, listener));
        Subscription { service: self.inner.clone(), id }
    }

    /// Starts the waiting runs of Claude Code for a model, so the first request for it is answered by one that has
    /// finished starting. Called when a chat on a Claude plan's model is opened. It never fails: what goes wrong is logged.
    pub async fn warm(&self, model: &str) {
        let Some(pool) = &self.inner.pool else { return };
        let run = match (self.inner.provider)().await {
            Ok(run) => run,
            Err(error) => return (self.inner.options.log)(&format!("gateway: {}", error.message)),
        };
        if let Err(error) = self.inner.relay.start().await {
            return (self.inner.options.log)(&format!("gateway: {error}"));
        }
        let tmp = run.tmp.clone().or_else(|| run_files(&run.cwd)).unwrap_or_default();
        pool.ensure(&Where { file: run.file.unwrap_or_default(), env: run.env, cwd: run.cwd, tmp }, model);
    }

    /// Ends every waiting run and the relay. Nothing of this crate outlives it.
    pub async fn stop(&self) {
        if let Some(pool) = &self.inner.pool {
            pool.close();
        }
        self.inner.relay.stop().await;
    }

    /// Answers one Messages request. A failure before the reply began is the error returned; one after it ends the
    /// event stream with an `error` event, as Anthropic's own would.
    pub async fn messages(&self, request: MessagesRequest) -> Result<MessagesResponse, PlanError> {
        if !ROUTE.is_match(&request.path) {
            return Err(PlanError::new(404, "not_found_error", "Not found"));
        }
        let run = (self.inner.provider)().await?;
        let body = &request.body;
        let first = body.at("messages").as_array().map(|messages| messages.first().cloned().unwrap_or(Value::Null));
        let session =
            request.session_key.clone().filter(|key| !key.is_empty()).unwrap_or_else(|| session_id_for(&system_text(body.at("system")), first.as_ref()));
        let thinking_models = locked(&self.inner.sessions).ensure(&session);
        let outgoing = without_defer_flags(body);
        let streaming = outgoing.at("stream") != &Value::Bool(false);

        // The client leaving before the reply is whole ends this request, and nothing else.
        let cancel = request.signal.child_token();
        let finished = Arc::new(AtomicBool::new(false));
        let backlog = Backlog::new(self.inner.options.backlog_bytes, Some(self.inner.queued.clone()));
        let leaving = Leaving { cancel: cancel.clone(), finished: finished.clone(), backlog: backlog.clone() };

        let on_dispatch: Dispatch = {
            let inner = self.inner.clone();
            let session = session.clone();
            let told = request.on_schema.clone();
            Arc::new(move |schema: Option<Value>| {
                inner.notify(&session, schema.as_ref());
                if let Some(told) = &told {
                    told(schema.unwrap_or(Value::Null));
                }
            })
        };
        let mut turn =
            TurnOptions::new(run.file.clone().unwrap_or_default(), run.env.clone(), run.cwd.clone(), run.bridge.clone(), self.inner.options.log.clone());
        turn.fast_mode = request.fast_mode;
        turn.tmp = run.tmp.clone();
        turn.signal = cancel.clone();
        turn.pool = self.inner.pool.clone();
        turn.relay = RelayChoice::Use(self.inner.relay.clone());
        turn.thinking_models = Some(thinking_models);
        turn.on_dispatch = Some(on_dispatch);
        turn.cache_ttl = request.long_cache.then(|| "1h".to_owned());
        turn.launcher = self.inner.options.launcher.clone();
        turn.disk = self.inner.options.disk.clone();
        turn.queue_bytes = self.inner.options.read_ahead_bytes;

        let (head_sender, head) = oneshot::channel();
        let (chunks, body_chunks) = mpsc::unbounded_channel();
        let sink = ReplySink {
            streaming,
            head: Some(head_sender),
            chunks: Some(chunks),
            backlog: backlog.clone(),
            whole: Assembler::new(),
            began: false,
            finished: finished.clone(),
            served: None,
            requested: body.text("model").map(str::to_owned),
            session: request.session_key.clone(),
            fast_mode: request.fast_mode,
            on_served: self.inner.options.on_served.clone(),
            report: run.report.clone(),
        };
        let relay = self.inner.relay.clone();
        tokio::spawn(async move {
            let mut sink = sink;
            let result = match relay.start().await {
                Ok(_) => claude_turn(&outgoing, &turn, &mut sink).await,
                Err(error) => Err(PlanError::api(error.to_string())),
            };
            sink.conclude(result, &cancel);
        });

        match head.await {
            Ok(Ok(Head::Whole(text))) => {
                let headers = vec![("content-type".to_owned(), "application/json".to_owned()), ("content-length".to_owned(), text.len().to_string())];
                Ok(MessagesResponse { status: 200, headers, body: Box::pin(futures_util::stream::once(async move { Ok(text) })) })
            }
            Ok(Ok(Head::Stream)) => {
                let headers = vec![("content-type".to_owned(), "text/event-stream".to_owned()), ("cache-control".to_owned(), "no-cache".to_owned())];
                let body = futures_util::stream::unfold((body_chunks, leaving), |(mut chunks, leaving)| async move {
                    let chunk = chunks.recv().await?;
                    // The client has it now: the turn may go on once enough has been taken.
                    leaving.backlog.take(chunk.len());
                    Some((Ok(chunk), (chunks, leaving)))
                });
                Ok(MessagesResponse { status: 200, headers, body: Box::pin(body) })
            }
            Ok(Err(error)) => Err(error),
            Err(_) => Err(PlanError::api("Claude Code stopped.")),
        }
    }
}

impl Inner {
    /// Tells the listeners; a listener never disrupts a model request.
    fn notify(&self, session: &str, schema: Option<&Value>) {
        let listeners: Vec<RequestListener> = locked(&self.listeners).iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| listener(session, schema)));
        }
    }
}

/// Ends the request when its client leaves before the reply is whole.
struct Leaving {
    cancel: CancellationToken,
    finished: Arc<AtomicBool>,
    backlog: Arc<Backlog>,
}

impl Drop for Leaving {
    fn drop(&mut self) {
        if !self.finished.load(Ordering::SeqCst) {
            self.cancel.cancel();
        }
        // What waited for this client goes with it.
        self.backlog.close();
    }
}

/// How the answer begins.
enum Head {
    /// 200 and the events that follow.
    Stream,
    /// 200 and the whole message.
    Whole(Bytes),
}

/// Where a turn's reply goes: the answer's head, then its events.
struct ReplySink {
    streaming: bool,
    head: Option<oneshot::Sender<Result<Head, PlanError>>>,
    chunks: Option<mpsc::UnboundedSender<Bytes>>,
    /// What the client has not yet read. The turn waits at its limit; see [`TurnSink::room`].
    backlog: Arc<Backlog>,
    whole: Assembler,
    began: bool,
    finished: Arc<AtomicBool>,
    /// The model and speed the reply really used: (model, speed) as Anthropic names them on each message.
    served: Option<(Option<String>, Option<String>)>,
    requested: Option<String>,
    session: Option<String>,
    fast_mode: bool,
    on_served: Option<OnServed>,
    report: Option<Arc<dyn Fn(Value) + Send + Sync>>,
}

impl ReplySink {
    /// The harness only knows the alias it sent, such as `opus`; Anthropic names the model and the speed on each message.
    fn note(&mut self, event: &Value) {
        match event.text("type") {
            Some("message_start") if truthy(event.at("message")) => {
                let message = event.at("message");
                self.served = Some((message.text("model").map(str::to_owned), message.at("usage").text("speed").map(str::to_owned)));
            }
            Some("message_delta") => {
                if let (Some(served), Some(speed)) = (self.served.as_mut(), event.at("usage").filled("speed")) {
                    served.1 = Some(speed.to_owned());
                }
            }
            Some("message_stop") => {
                if let Some((resolved, speed)) = self.served.take()
                    && let Some(on_served) = &self.on_served
                {
                    let speed = speed.or_else(|| self.fast_mode.then(|| "fast".to_owned()));
                    on_served(&ServedReply { model: self.requested.clone(), session: self.session.clone(), speed, resolved });
                }
            }
            _ => {}
        }
    }

    /// Queues bytes for the client, counted until it reads them.
    fn push(&self, chunk: Bytes) {
        if let Some(chunks) = &self.chunks {
            self.backlog.add(chunk.len());
            if chunks.send(chunk.clone()).is_err() {
                self.backlog.take(chunk.len());
            }
        }
    }

    fn send_head(&mut self, head: Result<Head, PlanError>) {
        if let Some(sender) = self.head.take() {
            let _ = sender.send(head);
        }
    }

    /// The answer is finished as soon as the reply is whole, not when Claude Code's run has ended.
    fn finish(&mut self) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        if self.streaming {
            self.send_head(Ok(Head::Stream));
            self.chunks = None;
        } else {
            let text = stringify(&self.whole.message().unwrap_or(Value::Null));
            self.send_head(Ok(Head::Whole(Bytes::from(text))));
        }
    }

    /// What happens when the turn is over, by how it ended.
    fn conclude(&mut self, result: Result<(), PlanError>, signal: &CancellationToken) {
        match result {
            Ok(()) => self.finish(),
            Err(_) if self.finished.load(Ordering::SeqCst) => {}
            // Before the reply began the failure is the answer; after, it ends the stream as Anthropic's own would.
            Err(error) if !self.began => self.send_head(Err(error)),
            Err(error) => {
                if !signal.is_cancelled() {
                    let event = json!({ "type": "error", "error": { "type": error.kind, "message": error.message } });
                    self.push(Bytes::from(format!("event: error\ndata: {}\n\n", stringify(&event))));
                }
                self.chunks = None;
            }
        }
    }
}

impl TurnSink for ReplySink {
    fn emit(&mut self, event: Value) {
        self.note(&event);
        if !self.streaming {
            self.whole.take(&event);
            return;
        }
        if !self.began {
            self.began = true;
            self.send_head(Ok(Head::Stream));
        }
        self.push(Bytes::from(format!("event: {}\ndata: {}\n\n", js::string(event.at("type")), stringify(&event))));
    }

    fn room(&mut self) -> BoxFuture<'static, ()> {
        let backlog = self.backlog.clone();
        Box::pin(async move { backlog.room().await })
    }

    fn ended(&mut self) {
        self.finish();
    }

    fn wants_report(&self) -> bool {
        self.report.is_some()
    }

    fn report(&mut self, model_usage: Value) {
        if let Some(report) = &self.report {
            report(model_usage);
        }
    }
}

/// The request with the `defer_loading` flags off its tools (deferral is never on for a Claude plan on the Botkins harness).
/// A request without one is passed on as it is.
fn without_defer_flags(body: &Value) -> Value {
    let flagged = |tool: &Value| !is_server_tool(tool) && tool.is_object() && tool.at("defer_loading").is_boolean();
    let tools = body.at("tools").as_array().map_or(&[][..], Vec::as_slice);
    if !tools.iter().any(flagged) {
        return body.clone();
    }
    let mut out = body.clone();
    if let Some(list) = out.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in list.iter_mut().filter(|tool| flagged(tool)) {
            if let Some(fields) = tool.as_object_mut() {
                fields.shift_remove("defer_loading");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use futures_util::FutureExt;

    use super::*;

    #[test]
    fn defer_flags_come_off_custom_tools_only() {
        let body = json!({ "model": "m", "tools": [
            { "name": "a", "input_schema": {}, "defer_loading": true },
            { "name": "b", "input_schema": {}, "defer_loading": false, "description": "d" },
            { "name": "c", "input_schema": {}, "defer_loading": "yes" },
            { "type": "tool_search_tool_bm25_20251119", "name": "search", "defer_loading": false },
            "x", null
        ] });
        let out = without_defer_flags(&body);
        assert_eq!(out["tools"][0], json!({ "name": "a", "input_schema": {} }));
        assert_eq!(out["tools"][1], json!({ "name": "b", "input_schema": {}, "description": "d" }));
        assert_eq!(out["tools"][2], body["tools"][2]);
        assert_eq!(out["tools"][3], body["tools"][3]);
        assert_eq!(out["tools"][4], body["tools"][4]);
        let plain = json!({ "tools": [{ "name": "a", "input_schema": {} }] });
        assert_eq!(without_defer_flags(&plain), plain);
        assert_eq!(without_defer_flags(&json!({})), json!({}));
    }

    #[test]
    fn a_session_keeps_its_state_until_it_is_the_oldest_of_too_many() {
        let mut sessions = Sessions::default();
        let first = sessions.ensure("first");
        first.set("k".to_owned(), json!("m"));
        assert_eq!(sessions.ensure("first").get("k"), Some(json!("m")));
        for number in 0..MAX_SESSIONS {
            sessions.ensure(&format!("s{number}"));
        }
        assert_eq!(sessions.models.len(), MAX_SESSIONS);
        assert!(!sessions.models.contains_key("first"));
        sessions.clear("s5");
        assert!(!sessions.models.contains_key("s5"));
        assert_eq!(sessions.order.len(), sessions.models.len());
    }

    fn idle_service() -> ClaudeService {
        let provider: Provider = Arc::new(|| async { Err(PlanError::api("no run here")) }.boxed());
        let mut options = ServiceOptions::new(Arc::new(|_| {}));
        options.waiting = 0;
        ClaudeService::new(provider, options)
    }

    #[test]
    fn listeners_hear_each_request_until_they_let_go_and_never_disrupt_one() {
        let service = idle_service();
        type Heard = Vec<(String, Option<Value>)>;
        let heard: Arc<Mutex<Heard>> = Arc::default();
        let sink = heard.clone();
        let first = service.on_request(Arc::new(move |session, schema| locked(&sink).push((session.to_owned(), schema.cloned()))));
        service.on_request(Arc::new(|_, _| panic!("a listener that fails")));
        let after = heard.clone();
        service.on_request(Arc::new(move |session, _| locked(&after).push((format!("after {session}"), None))));
        service.inner.notify("chat-1", Some(&json!({ "tools": 2 })));
        service.inner.notify("chat-2", None);
        let names: Vec<String> = locked(&heard).iter().map(|(name, _)| name.clone()).collect();
        assert_eq!(names, ["chat-1", "after chat-1", "chat-2", "after chat-2"]);
        assert_eq!(locked(&heard)[0].1, Some(json!({ "tools": 2 })));
        first.unsubscribe();
        service.inner.notify("chat-3", None);
        assert_eq!(locked(&heard).len(), 5, "only the listener after the failing one was still there");
    }

    #[test]
    fn clearing_a_session_forgets_its_state_and_an_empty_key_clears_nothing() {
        let service = idle_service();
        locked(&service.inner.sessions).ensure("chat-1").set("k".to_owned(), json!("m"));
        service.clear_session("");
        assert!(locked(&service.inner.sessions).models.contains_key("chat-1"));
        service.clear_session("chat-1");
        assert!(locked(&service.inner.sessions).models.is_empty());
    }
}
