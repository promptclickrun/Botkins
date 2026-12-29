//! One server's connection, opened when something needs it and closed when nothing has for a while.
//!
//! Follows `class Upstream` of `desktop/desktop/mcp-apps.mjs`. It holds a [`Connection`] of the client in
//! `client/`, shares the opening and the tool list between callers, counts the requests in flight (an idle
//! close leaves a busy connection alone) and lets go of a connection that dropped under a request, so the
//! next request makes a fresh one. Nothing here polls: an idle connection sends nothing and holds no timer.

use std::{
    collections::HashMap,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use parking_lot::Mutex;
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    client::{Auth, ClientError, Connection, Era, Kind, Options, Program, Request, Target, wire},
    names::{CallError, Fault},
    spans::server_timing_ms,
};

/// How long a call waits for its answer, and how long progress notices may stretch that.
pub const CALL_MS: u64 = 120_000;
pub const MAX_CALL_MS: u64 = 600_000;
/// How long a connection is given to finish its handshake, and a list or a read to answer.
pub const OPEN_MS: u64 = 15_000;
/// How long stopping a connection is waited for.
pub const CLOSE_MS: u64 = 3000;

/// Checked before and after every wait of a turn's work: it fails once the turn may no longer go on.
pub type Alive = Arc<dyn Fn() -> Result<(), Fault> + Send + Sync>;

/// An [`Alive`] that never fails.
pub fn always_alive() -> Alive {
    Arc::new(|| Ok(()))
}

/// The folders a program is looked for in (the login shell's too: an app opened from Finder has a short `PATH`).
pub type SearchPath = Arc<dyn Fn() -> BoxFuture<'static, Option<String>> + Send + Sync>;

/// What the person's tasks need of a call that may be handed to the server as a task (`mcp-tasks.mjs` `tracking`).
pub trait Tracking: Send + Sync {
    /// Whether the person can be asked a form while the task runs.
    fn forms(&self) -> bool;
    /// Starts it. A receipt when the call was already sent before; `Uncertain` when it may have been.
    fn begin(&self) -> Began;
    /// What a task answer becomes (a receipt, or the result of a call that finished at once). Why not, when the handle
    /// can't be trusted.
    fn accept(&self, answer: Value) -> Result<Value, String>;
    /// Whether the call now goes on without the turn: what was answered is a receipt.
    fn detached(&self) -> bool;
    /// Whether the call was handed over, so a failure after it can't just be repeated.
    fn sent(&self) -> bool;
    /// The server proved it never made a task of it.
    fn discard(&self);
    /// It may have made one.
    fn unknown(&self);
    /// Waits until what [`Self::begin`] or [`Self::accept`] wrote is on disk. False when the disk won't take it.
    fn settle(&self) -> BoxFuture<'static, bool>;
}

/// What [`Tracking::begin`] says.
pub enum Began {
    Fresh,
    Receipt(Value),
    Uncertain,
    /// The call may not be handed over, and why.
    Refused(String),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    Idle,
    Opening,
    Open,
    Closing,
    Closed,
}

/// A connection, with the requests that run on it.
pub struct Link {
    id: u64,
    conn: Connection,
    inflight: AtomicUsize,
    drained: Notify,
}

impl Link {
    /// The connection.
    pub fn connection(&self) -> &Connection {
        &self.conn
    }
    /// The modern revision, or whichever the handshake settled on.
    pub fn era(&self) -> Era {
        self.conn.era()
    }
    /// Whether the server takes tasks.
    pub fn accepts_tasks(&self) -> bool {
        self.conn.accepts_tasks()
    }
}

type Opened = Result<Arc<Link>, Fault>;
type Listed = Result<Arc<Vec<Value>>, Fault>;

/// A connection let go of, still being stopped.
struct Held {
    link: Arc<Link>,
    release: CancellationToken,
    done: watch::Receiver<bool>,
}

struct Core {
    state: State,
    link: Option<Arc<Link>>,
    pending: Option<Arc<Link>>,
    opening: Option<Shared<BoxFuture<'static, Opened>>>,
    cancel_opening: Option<CancellationToken>,
    listing: Option<Shared<BoxFuture<'static, Listed>>>,
    list: Option<Arc<Vec<Value>>>,
    list_version: u64,
    used: i64,
    let_go: Vec<Held>,
    closing: Option<Shared<BoxFuture<'static, ()>>>,
}

/// The connection to one server.
pub struct Upstream {
    /// The server's id and name, as the person's list has them.
    pub id: String,
    pub name: String,
    /// What the server's settings were when this was made (`serverKey`).
    pub key: String,
    target: Target,
    version: String,
    auth: Option<Auth>,
    search: Option<SearchPath>,
    call_ms: u64,
    max_call_ms: u64,
    /// How long a whole listing is given.
    list_ms: u64,
    /// tool name → the last `Server-Timing` figure (ms) its `tools/call` answer carried.
    times: Arc<Mutex<HashMap<String, f64>>>,
    next: AtomicU64,
    core: Mutex<Core>,
    me: Weak<Upstream>,
    /// The managed Mail account this was started with: a send is only good for the one the person is shown.
    pub mail_account: OnceLock<String>,
    /// Told when the server says its tools changed.
    list_changed: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// A concurrent view-discovery pass must leave this connection open.
    pub used_for_reads: AtomicBool,
}

/// What an [`Upstream`] is made of.
pub struct Made {
    pub id: String,
    pub name: String,
    pub key: String,
    pub target: Target,
    pub version: String,
    pub auth: Option<Auth>,
    pub search: Option<SearchPath>,
}

fn disconnected(name: &str) -> Fault {
    Fault::Plain(format!("{name} was disconnected. Try again."))
}

async fn bounded<F: std::future::Future<Output = ()>>(work: F) {
    let _ = tokio::time::timeout(Duration::from_millis(CLOSE_MS), work).await;
}

struct Counted(Arc<Link>);

impl Drop for Counted {
    fn drop(&mut self) {
        if self.0.inflight.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.drained.notify_waiters();
        }
    }
}

impl Upstream {
    pub fn new(made: Made) -> Arc<Self> {
        Self::with_limits(made, CALL_MS, MAX_CALL_MS)
    }

    /// As [`Upstream::new`], with other waits for a call (tests).
    pub fn with_limits(made: Made, call_ms: u64, max_call_ms: u64) -> Arc<Self> {
        Self::with_waits(made, call_ms, max_call_ms, OPEN_MS)
    }

    /// As [`Upstream::with_limits`], with another wait for a whole listing too (tests).
    pub fn with_waits(made: Made, call_ms: u64, max_call_ms: u64, list_ms: u64) -> Arc<Self> {
        let Made { id, name, key, target, version, auth, search } = made;
        Arc::new_cyclic(|me| Self {
            id,
            name,
            key,
            target,
            version,
            auth,
            search,
            call_ms,
            max_call_ms,
            list_ms,
            times: Arc::new(Mutex::new(HashMap::new())),
            next: AtomicU64::new(1),
            core: Mutex::new(Core {
                state: State::Idle,
                link: None,
                pending: None,
                opening: None,
                cancel_opening: None,
                listing: None,
                list: None,
                list_version: 0,
                used: now_ms(),
                let_go: Vec::new(),
                closing: None,
            }),
            me: me.clone(),
            mail_account: OnceLock::new(),
            list_changed: Mutex::new(None),
            used_for_reads: AtomicBool::new(false),
        })
    }

    fn strong(&self) -> Arc<Self> {
        self.me.upgrade().expect("an Upstream is only used through its Arc")
    }

    /// What to do when the server says its tools changed.
    pub fn on_list_changed(&self, then: Arc<dyn Fn() + Send + Sync>) {
        *self.list_changed.lock() = Some(then);
    }

    /// When it was last used, in ms.
    pub fn used(&self) -> i64 {
        self.core.lock().used
    }

    pub fn touch(&self) {
        self.core.lock().used = now_ms();
    }

    /// Requests in flight on the current connection.
    pub fn busy(&self) -> usize {
        self.core.lock().link.as_ref().map_or(0, |link| link.inflight.load(Ordering::SeqCst))
    }

    /// The current connection, if there is one.
    pub fn link(&self) -> Option<Arc<Link>> {
        self.core.lock().link.clone()
    }

    /// The tool list this connection holds, if it has one.
    pub fn list(&self) -> Option<Arc<Vec<Value>>> {
        self.core.lock().list.clone()
    }

    /// Forgets the held list, so the next `tools()` asks the server.
    pub fn forget_list(&self) {
        self.core.lock().list = None;
    }

    /// The last `Server-Timing` figure of a tool's call, in ms.
    pub fn server_time(&self, tool: &str) -> Option<f64> {
        self.times.lock().get(tool).copied()
    }

    /// Whether this was retired (closed for good, or closing): it never opens again. An idle close is not this.
    pub fn closed(&self) -> bool {
        matches!(self.core.lock().state, State::Closing | State::Closed)
    }

    fn options(&self, id: u64) -> Options {
        let mut options = Options::new("Botkins", &self.version);
        options.auth = self.auth.clone();
        let times = self.times.clone();
        options.timing = Some(Arc::new(move |name: &str, header: &str| {
            if let Some(ms) = server_timing_ms(header) {
                times.lock().insert(name.to_owned(), ms);
            }
        }));
        options.tasks = !matches!(self.target, Target::Sse { .. });
        let weak = self.me.clone();
        options.on_list_changed = Some(Arc::new(move || {
            let Some(up) = weak.upgrade() else { return };
            {
                let mut core = up.core.lock();
                core.list = None;
                core.list_version += 1;
            }
            let then = up.list_changed.lock().clone();
            if let Some(then) = then {
                then();
            }
        }));
        let weak = self.me.clone();
        // The connection ended by itself (the program exited, the stream closed): the next request reconnects.
        options.on_close = Some(Arc::new(move || {
            let Some(up) = weak.upgrade() else { return };
            let link = up.core.lock().link.clone();
            if let Some(link) = link.filter(|link| link.id == id) {
                tokio::spawn(async move { up.disconnect(&link, false).await });
            }
        }));
        options
    }

    /// Connects once; a second caller waits for the first. A connection that dropped or was closed for being idle
    /// opens again on the next request; one closed for good never does.
    pub async fn open(&self, alive: &Alive) -> Opened {
        self.touch();
        alive()?;
        let shared = {
            let mut core = self.core.lock();
            if matches!(core.state, State::Closing | State::Closed) {
                return Err(disconnected(&self.name));
            }
            if let Some(link) = &core.link {
                return Ok(link.clone());
            }
            match &core.opening {
                Some(opening) => opening.clone(),
                None => {
                    core.state = State::Opening;
                    let me = self.strong();
                    // A task of its own: callers that stop waiting don't leave the state stuck on "opening".
                    let task = tokio::spawn(async move { me.connect().await });
                    let opening = async move { task.await.unwrap_or_else(|_| Err(Fault::Plain("The connection stopped.".into()))) }.boxed().shared();
                    core.opening = Some(opening.clone());
                    opening
                }
            }
        };
        let link = shared.await?;
        alive()?;
        Ok(link)
    }

    async fn connect(self: Arc<Self>) -> Opened {
        let outcome = self.connect_inner().await;
        let mut core = self.core.lock();
        core.opening = None;
        core.pending = None;
        core.cancel_opening = None;
        if core.state == State::Opening {
            core.state = State::Idle;
        }
        outcome
    }

    async fn connect_inner(&self) -> Opened {
        let target = match (&self.target, &self.search) {
            (Target::Stdio(program), Some(search)) => {
                let path = search().await;
                Target::Stdio(Program { path: path.or_else(|| program.path.clone()), ..program.clone() })
            }
            (target, _) => target.clone(),
        };
        // Closed while it looked for the program: nothing is made or started.
        if self.core.lock().state != State::Opening {
            return Err(disconnected(&self.name));
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let link = Arc::new(Link { id, conn: Connection::start(&target, self.options(id))?, inflight: AtomicUsize::new(0), drained: Notify::new() });
        let cancel = CancellationToken::new();
        let still = {
            let mut core = self.core.lock();
            let still = core.state == State::Opening;
            if still {
                core.pending = Some(link.clone());
                core.cancel_opening = Some(cancel.clone());
            }
            still
        };
        if !still {
            bounded(link.conn.close()).await;
            return Err(disconnected(&self.name));
        }
        // Bounded and cancellable: a server that starts a stream and never finishes the handshake is given up on
        // at OPEN_MS, or at once when `close` cancels it.
        let outcome = tokio::select! {
            shaken = tokio::time::timeout(Duration::from_millis(OPEN_MS), link.conn.handshake()) => match shaken {
                Ok(done) => done.map_err(Fault::from),
                Err(_) => Err(Fault::Plain(format!("{} didn't finish connecting within {}s.", self.name, OPEN_MS / 1000))),
            },
            () = cancel.cancelled() => Err(disconnected(&self.name)),
        };
        if let Err(error) = outcome {
            bounded(link.conn.close()).await;
            return Err(error);
        }
        let kept = {
            let mut core = self.core.lock();
            let kept = core.state == State::Opening;
            if kept {
                core.link = Some(link.clone());
                core.state = State::Open;
                core.pending = None;
            }
            kept
        };
        if kept {
            link.conn.watch_tools().await;
            return Ok(link);
        }
        bounded(link.conn.close()).await;
        Err(disconnected(&self.name))
    }

    /// Runs one request on `link`, counted as in flight, and lets go of the connection when it dropped under it.
    async fn request<T>(&self, link: &Arc<Link>, work: impl std::future::Future<Output = Result<T, ClientError>>) -> Result<T, Fault> {
        link.inflight.fetch_add(1, Ordering::SeqCst);
        let _count = Counted(link.clone());
        // Whether the server had issued a session when the request went out (a 404 for it proves it was rejected).
        let session = link.conn.session().is_some();
        match work.await {
            Ok(value) => Ok(value),
            Err(mut error) => {
                if let Some(drop) = error.dropped(session) {
                    error.drop = Some(drop);
                    // The next request makes a fresh connection (a new session, a new program).
                    let me = self.strong();
                    let link = link.clone();
                    tokio::spawn(async move { me.disconnect(&link, false).await });
                }
                Err(Fault::Client(error))
            }
        }
    }

    /// The server's tools, every page of them. Concurrent callers share one pass.
    pub async fn tools(&self, alive: &Alive) -> Listed {
        self.touch();
        let shared = {
            let mut core = self.core.lock();
            if let Some(list) = &core.list {
                return Ok(list.clone());
            }
            match &core.listing {
                Some(listing) => listing.clone(),
                None => {
                    let me = self.strong();
                    let task = tokio::spawn(async move { me.list_pass().await });
                    let listing = async move { task.await.unwrap_or_else(|_| Err(Fault::Plain("The listing stopped.".into()))) }.boxed().shared();
                    core.listing = Some(listing.clone());
                    listing
                }
            }
        };
        let list = shared.await?;
        alive()?;
        Ok(list)
    }

    async fn list_pass(self: Arc<Self>) -> Listed {
        let outcome = self.list_inner().await;
        self.core.lock().listing = None;
        outcome
    }

    async fn list_inner(&self) -> Listed {
        let version = self.core.lock().list_version;
        let link = self.open(&always_alive()).await?;
        // The whole pass has OPEN_MS, however many pages it reads. A connection that cannot list in that time is let
        // go of, so the next listing starts on a fresh one.
        let limit = Duration::from_millis(self.list_ms);
        let how = Request { timeout: Some(limit), max_total: Some(limit), ..Request::default() };
        let pass = async {
            match tokio::time::timeout(limit, link.conn.list_tools(&how)).await {
                Ok(found) => found,
                Err(_) => Err(ClientError::timeout("Request timed out")),
            }
        };
        let found = match self.request(&link, pass).await {
            Ok(found) => found,
            Err(error) => {
                if matches!(&error, Fault::Client(client) if client.kind == Kind::Timeout) {
                    let me = self.strong();
                    let stuck = link.clone();
                    tokio::spawn(async move { me.disconnect(&stuck, false).await });
                }
                return Err(error);
            }
        };
        let out: Vec<Value> = found.into_iter().filter(|tool| tool.text("name").is_some_and(|name| js::len(name) <= 128)).collect();
        let list = Arc::new(out);
        let mut core = self.core.lock();
        if matches!(core.state, State::Closing | State::Closed) || core.link.as_ref().is_none_or(|current| current.id != link.id) {
            return Err(disconnected(&self.name));
        }
        if core.list_version == version {
            core.list = Some(list.clone());
        }
        Ok(list)
    }

    /// One `tools/call`. The timeout starts again with each progress notice the server sends, up to `max_call_ms`
    /// in all. A drop under it is marked on the error (`drop`) and the connection let go of, so the caller can
    /// decide whether to send it again on a fresh one. The span is the caller's.
    pub async fn call(
        &self,
        name: &str,
        args: &Value,
        alive: &Alive,
        before_send: Option<&(dyn Fn() + Send + Sync)>,
        tracking: Option<&dyn Tracking>,
    ) -> Result<Value, Fault> {
        let link = self.open(alive).await?;
        alive()?;
        self.times.lock().remove(name);
        let cancel = CancellationToken::new();
        let work = async {
            if let Some(before) = before_send {
                before();
            }
            let mut how = Request {
                timeout: Some(Duration::from_millis(self.call_ms)),
                reset: true,
                max_total: Some(Duration::from_millis(MAX_CALL_MS)),
                progress: true,
                cancel: Some(cancel.clone()),
                ..Request::default()
            };
            let mut params = json!({ "name": name, "arguments": if args.is_null() { json!({}) } else { args.clone() } });
            let mut tracked = false;
            if link.era() == Era::Modern {
                // Capabilities are per request. Never detach a view, a scoped/background read or an operation whose
                // caller depends on an immediate result, even on a shared connection.
                let mut capabilities = wire::view_capabilities();
                if let Some(tracking) = tracking.filter(|_| link.accepts_tasks()) {
                    if let Some(extensions) = capabilities.get_mut("extensions").and_then(Value::as_object_mut) {
                        extensions.insert(wire::TASKS_EXTENSION.to_owned(), json!({}));
                    }
                    if tracking.forms() {
                        capabilities.put("elicitation", json!({ "form": {} }));
                    }
                    tracked = true;
                }
                let mut meta = Map::new();
                meta.insert("io.modelcontextprotocol/clientCapabilities".into(), capabilities);
                how.meta = Some(meta);
                if tracked && let Some(tracking) = tracking {
                    match tracking.begin() {
                        Began::Uncertain => {
                            return Err(Fault::Call(CallError::new(
                                "mcp_outcome_unknown",
                                &self.name,
                                "No confirmed task receipt. Check the server before retrying.".into(),
                                "",
                                false,
                            )));
                        }
                        Began::Receipt(receipt) => return Ok(receipt),
                        Began::Refused(why) => return Err(Fault::Plain(why)),
                        // On disk before the server hears of it: a host that ends in between never sends it again.
                        Began::Fresh => {
                            let saved = tracking.settle().await;
                            if let Err(stopped) = alive() {
                                tracking.discard();
                                return Err(stopped);
                            }
                            if !saved {
                                tracking.discard();
                                return Err(Fault::Plain("Botkins could not save the call, so it was not sent.".into()));
                            }
                        }
                    }
                }
            }
            params.put("name", name);
            let request = self.request(&link, link.conn.call_tool(params, &how));
            let answer = crate::dispatch::issue(alive, request).await?;
            if tracked && let Some(tracking) = tracking {
                let receipt = tracking.accept(answer).map_err(Fault::Plain)?;
                tracking.settle().await;
                return Ok(receipt);
            }
            if answer.text("resultType") == Some("task") {
                return Err(Fault::Plain("Unexpected MCP task handle. Check the server before retrying.".into()));
            }
            Ok(answer)
        };
        // A wall clock of its own, apart from the client's timeout (which progress starts again): a call never runs past `max_call_ms`.
        match tokio::time::timeout(Duration::from_millis(self.max_call_ms), work).await {
            Ok(done) => done,
            Err(_) => {
                cancel.cancel();
                let mut error = ClientError::new(Kind::Timeout, format!("{name} ran past {}s", (self.max_call_ms as f64 / 1000.0).round()));
                error.drop = None;
                Err(Fault::Client(error))
            }
        }
    }

    /// `tasks/get`, `tasks/update` or `tasks/cancel`, on a connection made again if need be.
    pub async fn task_request(&self, method: &str, id: &str, answers: &Value, alive: &Alive, cancel: Option<CancellationToken>) -> Result<Value, Fault> {
        let link = self.open(alive).await?;
        alive()?;
        if !link.accepts_tasks() {
            let mut error = ClientError::other("MCP Tasks unavailable on reconnect.");
            error.rpc_code = None;
            return Err(Fault::Client(error));
        }
        let how = Request { timeout: Some(Duration::from_millis(OPEN_MS)), cancel, ..Request::default() };
        match method {
            "update" => self.request(&link, async { link.conn.task_update(id, answers, &how).await.map(|()| Value::Null) }).await,
            "cancel" => self.request(&link, async { link.conn.task_cancel(id, &how).await.map(|()| Value::Null) }).await,
            _ => self.request(&link, link.conn.task_get(id, &how)).await,
        }
    }

    /// `resources/read`. `alive` runs after each wait.
    pub async fn read(&self, uri: &str, alive: &Alive) -> Result<Value, Fault> {
        let link = self.open(alive).await?;
        alive()?;
        let result = self.request(&link, link.conn.read_resource(uri, &Request::within(Duration::from_millis(OPEN_MS)))).await?;
        alive()?;
        Ok(result)
    }

    /// Closes the connection only (an idle sweep, a drop): the program stops or the HTTP session ends (with a
    /// best-effort `DELETE` when `terminate`), and this stays as it is, cold, so the next request connects again.
    /// A connection with requests in flight stops once they end. A `link` that is no longer the current one is
    /// left as it is.
    pub async fn disconnect(&self, link: &Arc<Link>, terminate: bool) {
        let (release, mut done) = {
            let mut core = self.core.lock();
            if core.link.as_ref().is_none_or(|current| current.id != link.id) {
                return;
            }
            core.link = None;
            if core.state == State::Open {
                core.state = State::Idle;
            }
            core.list = None;
            core.list_version += 1;
            let release = CancellationToken::new();
            let (finished, done) = watch::channel(false);
            core.let_go.push(Held { link: link.clone(), release: release.clone(), done: done.clone() });
            let held = link.clone();
            let stop = release.clone();
            let me = self.strong();
            tokio::spawn(async move {
                loop {
                    let drained = held.drained.notified();
                    if held.inflight.load(Ordering::SeqCst) == 0 {
                        break;
                    }
                    tokio::select! { () = drained => {}, () = stop.cancelled() => break }
                }
                if terminate {
                    bounded(held.conn.terminate_session()).await;
                }
                bounded(held.conn.close()).await;
                me.core.lock().let_go.retain(|other| other.link.id != held.id);
                let _ = finished.send(true);
            });
            (release, done)
        };
        let _ = release;
        let _ = done.wait_for(|finished| *finished).await;
    }

    /// Closes for good, in any state: an open connection, one still opening (stopped at once, so a program that
    /// hangs in its handshake dies too), and settles once all of it is cleaned up.
    pub async fn close(&self) {
        let closing = {
            let mut core = self.core.lock();
            if let Some(closing) = &core.closing {
                closing.clone()
            } else {
                core.state = State::Closing;
                let current = core.link.take();
                let pending = core.pending.take();
                let opening = core.opening.clone();
                core.list = None;
                core.list_version += 1;
                // An open attempt still waiting on its handshake ends now, whatever the transport does.
                if let Some(cancel) = &core.cancel_opening {
                    cancel.cancel();
                }
                // Connections let go of earlier stop now too, even with requests still in flight.
                let held: Vec<watch::Receiver<bool>> = core
                    .let_go
                    .iter()
                    .map(|held| {
                        held.release.cancel();
                        held.done.clone()
                    })
                    .collect();
                let me = self.strong();
                let task = tokio::spawn(async move {
                    for link in [current, pending].into_iter().flatten() {
                        bounded(link.conn.close()).await;
                    }
                    for mut done in held {
                        let _ = done.wait_for(|finished| *finished).await;
                    }
                    if let Some(opening) = opening {
                        let _ = opening.await;
                    }
                    me.core.lock().state = State::Closed;
                });
                let closing = async move {
                    let _ = task.await;
                }
                .boxed()
                .shared();
                core.closing = Some(closing.clone());
                closing
            }
        };
        closing.await;
    }
}
