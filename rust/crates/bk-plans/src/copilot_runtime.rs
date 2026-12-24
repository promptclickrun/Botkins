//! GitHub's own Copilot runtime, the program Botkins asks about the person's Copilot plan and borrows
//! a request's sign-in from. Follows `providers/copilot/index.mjs` (`startClient`, `status`, `auth`,
//! `usage`, `models`, the account flows) and `providers/copilot/relay.mjs` (`CopilotRelay.borrow`),
//! with the wire protocol of `@microsoft/copilot-sdk` (protocol version 4): `copilot --headless
//! --no-auto-update --stdio`, JSON-RPC with `Content-Length` headers.
//!
//! This module needs no workspace, so the harness process uses it as well: `bk_gateway::copilot::Borrow`
//! is [`Lender`], which keeps one runtime that lends the headers of a request and hides the sign-in
//! in an error. Botkins never reads the person's GitHub sign-in itself (on a Mac only GitHub's signed
//! program may read it without asking); it asks this program.
//!
//! How a borrow works: the runtime is started with a request handler (`llmInference.setProvider`),
//! through which it hands every request it would make to the model API to Botkins. A session of the
//! runtime is sent "." on the model asked for. The runtime signs the model request as it would any
//! other; the handler keeps the request's URL and headers and answers the runtime with a 400 of its own.
//! Nothing is sent to GitHub, nothing is billed. All other requests of the runtime are made here.
//!
//! Which program is started is [`crate::copilot_cli`]'s choice.
//!
//! Left out: the runtime kept inside the process (`forInProcess`), WebSocket requests (they are
//! answered with an error, and the runtime falls back to HTTP), and everything about a turn
//! (sessions, tools, permissions, events).

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
    },
    time::Duration,
};

use base64::Engine as _;
use bk_base::{Json, JsonMut, Map, Value, json};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::ChildStdin,
    sync::{oneshot, watch},
};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{cli_launch, launched},
    rpc::RpcError,
};

/// The protocol version this client speaks. The runtime reports its own, and a different one is refused.
pub const PROTOCOL_VERSION: i64 = 4;
/// The headers of a borrowed request that say who asks. Everything else is the harness's own.
pub const LENT_HEADERS: [&str; 7] =
    ["authorization", "copilot-integration-id", "copilot-harness-id", "editor-version", "user-agent", "x-github-api-version", "x-client-machine-id"];
/// How many borrows one session of the runtime serves before it is replaced.
const BORROWS_PER_SESSION: usize = 40;
/// How long a borrow waits for the runtime to start the request.
const BORROW_LIMIT: Duration = Duration::from_secs(60);
/// How long a call to the runtime waits.
/// How long a runtime that is told to end gets to leave before it is killed.
const GRACE: Duration = Duration::from_secs(2);
const CALL_LIMIT: Duration = Duration::from_secs(60);
/// How long a copy that isn't the shipped one has to start and say its version.
const HANDSHAKE_LIMIT: Duration = Duration::from_secs(15);
/// The variable a token reaches the runtime in, so it is never in an argument.
const TOKEN_VARIABLE: &str = "COPILOT_SDK_AUTH_TOKEN";
/// The runtime's answer to a request it lent: a refusal of Botkins' own, never sent to GitHub.
const LENT_REPLY: &str =
    r#"{"error":{"message":"Botkins borrowed this request's sign-in; it was not sent.","type":"invalid_request_error","code":"botkins_relay"}}"#;
/// The paths of the model API: only a request to one of them lends its headers.
const MODEL_PATHS: [&str; 3] = ["/v1/messages", "/responses", "/chat/completions"];
/// Headers a forwarded request never carries: the transport sets its own.
const FORBIDDEN_HEADERS: [&str; 9] =
    ["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "proxy-connection", "te", "trailer"];

/// A sign-in token. Never shown.
#[derive(Clone)]
pub struct Token(pub String);

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(…)")
    }
}

/// How the runtime is started.
#[derive(Clone, Debug, Default)]
pub struct Launch {
    /// The `copilot` program.
    pub file: String,
    /// The runtime's own folder (`COPILOT_HOME`): its account and its sessions. None uses the person's.
    pub base_directory: Option<PathBuf>,
    /// The folder it starts in.
    pub working_directory: Option<PathBuf>,
    /// The runtime's whole environment.
    pub env: BTreeMap<String, String>,
    /// Whether it loads the person's saved GitHub sign-in. False after the person signed out here.
    pub use_logged_in_user: bool,
    /// Whether it hands the requests it makes to Botkins (a runtime that lends its sign-in).
    pub lend: bool,
    /// A GitHub token to sign in with, in place of the saved sign-in.
    pub token: Option<Token>,
    /// How much it writes to the log in its folder (`BOTKINS_COPILOT_LOG`).
    pub log_level: Option<String>,
    /// The version it must say it is. None for the shipped one, which isn't asked.
    pub version: Option<String>,
    /// What to start in its place when it doesn't start or isn't that version.
    pub or: Option<Box<Launch>>,
}

/// The address and headers of one borrowed request.
#[derive(Clone)]
pub struct Borrowed {
    pub url: String,
    pub headers: BTreeMap<String, String>,
}

/// The headers sign as the person: their names are shown, never their values.
impl std::fmt::Debug for Borrowed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Borrowed").field("url", &self.url).field("headers", &self.headers.keys().collect::<Vec<_>>()).finish()
    }
}

/// Whether a request the runtime makes is one to a model, not a listing or a lookup.
pub fn is_model_request(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else { return false };
    let path = parsed.path().trim_end_matches('/');
    MODEL_PATHS.iter().any(|end| path.ends_with(end))
}

type Waiting = oneshot::Sender<Result<Value, RpcError>>;

/// What the runtime asked for in one request of its own, collected until its body is complete.
#[derive(Default)]
struct Exchange {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    transport: String,
    body: Vec<u8>,
    started: bool,
    ended: bool,
}

struct Inner {
    /// Tells this runtime from the one before it.
    id: u64,
    /// The program that was started.
    program: String,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<i64, Waiting>>,
    next: AtomicI64,
    closed: AtomicBool,
    exited: watch::Receiver<bool>,
    /// Ends the runtime: the supervisor task, which alone waits for the child and kills it, acts on this. Writes give way to it.
    stopping: CancellationToken,
    stderr: Mutex<String>,
    lend: bool,
    /// Sessions waiting for the request they will lend.
    waiting: Mutex<HashMap<String, oneshot::Sender<Borrowed>>>,
    exchanges: Mutex<HashMap<String, Exchange>>,
    http: reqwest::Client,
}

/// One running Copilot runtime. Cheap to clone.
#[derive(Clone)]
pub struct Runtime(Arc<Inner>);

fn failed(code: &str, message: impl Into<String>) -> RpcError {
    RpcError { code: json!(code), message: message.into() }
}

impl Runtime {
    /// Starts the runtime and shakes hands with it (`connect`, else `ping`). When a copy doesn't start
    /// or isn't the version it said it was, `launch.or` is started instead.
    pub async fn start(launch: &Launch) -> Result<Self, RpcError> {
        let mut next = launch;
        loop {
            match Self::start_one(next).await {
                Ok(runtime) => return Ok(runtime),
                Err(error) => {
                    let Some(or) = next.or.as_deref() else { return Err(error) };
                    tracing::warn!("The Copilot runtime at {} didn't start: {}", next.file, error.message);
                    next = or;
                }
            }
        }
    }

    async fn start_one(launch: &Launch) -> Result<Self, RpcError> {
        let runtime = Self::spawn(launch)?;
        let ready = async {
            runtime.shake_hands().await?;
            if let Some(version) = &launch.version
                && runtime.status().await?.text("version") != Some(version.as_str())
            {
                return Err(failed("EPROTO", "The running Copilot CLI does not match the selected runtime."));
            }
            if launch.lend {
                runtime.call("llmInference.setProvider", Some(json!({}))).await?;
            }
            Ok(())
        };
        // A copy that hangs must not keep the shipped one waiting.
        let outcome = match &launch.version {
            Some(_) => tokio::time::timeout(HANDSHAKE_LIMIT, ready).await.unwrap_or_else(|_| Err(failed("ETIMEDOUT", "GitHub Copilot didn't start in time."))),
            None => ready.await,
        };
        match outcome {
            Ok(()) => Ok(runtime),
            Err(error) => {
                runtime.stop().await;
                Err(error)
            }
        }
    }

    /// A number no other runtime of this process has.
    pub fn id(&self) -> u64 {
        self.0.id
    }

    /// The program that was started.
    pub fn program(&self) -> &str {
        &self.0.program
    }

    fn spawn(launch: &Launch) -> Result<Self, RpcError> {
        // The arguments are those of `@microsoft/copilot-sdk`, in its order.
        let mut args = vec!["--headless".to_owned(), "--no-auto-update".to_owned()];
        if let Some(level) = &launch.log_level {
            args.extend(["--log-level".to_owned(), level.clone()]);
        }
        args.push("--stdio".to_owned());
        if launch.token.is_some() {
            args.extend(["--auth-token-env".to_owned(), TOKEN_VARIABLE.to_owned()]);
        }
        if !launch.use_logged_in_user || launch.token.is_some() {
            args.push("--no-auto-login".to_owned());
        }
        let mut env = launch.env.clone();
        if let Some(base) = &launch.base_directory {
            env.insert("COPILOT_HOME".to_owned(), crate::cli::path_of(base));
        }
        if let Some(token) = &launch.token {
            env.insert(TOKEN_VARIABLE.to_owned(), token.0.clone());
        }
        env.insert("COPILOT_RUNTIME_PROCESS_FILE_LOGGING".to_owned(), "1".to_owned());
        // The packages carry the runtime without Microsoft's sign-in library (desktop/scripts/stage-app.mjs). It signs in with a
        // Microsoft work account, and Botkins asks that of no runtime: its sign-in is GitHub's, and it gives it no MCP server.
        env.insert("COPILOT_ENTRA_DISABLE_ONEAUTH".to_owned(), "1".to_owned());
        env.remove("NODE_DEBUG");
        let mut command = launched(&cli_launch(&launch.file, &args, &env, bk_core::platform()).map_err(|message| failed("EINVAL", message))?);
        command.env_clear().envs(&env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        if let Some(cwd) = &launch.working_directory {
            command.current_dir(cwd);
        }
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| failed(&format!("{:?}", error.kind()), error.to_string()))?;
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (done, exited) = watch::channel(false);
        let http = bk_trust::client().redirect(reqwest::redirect::Policy::none()).build().map_err(|error| failed("EINVAL", error.to_string()))?;
        static STARTED: AtomicU64 = AtomicU64::new(1);
        let inner = Arc::new(Inner {
            id: STARTED.fetch_add(1, Ordering::SeqCst),
            program: launch.file.clone(),
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Mutex::default(),
            next: AtomicI64::new(1),
            closed: AtomicBool::new(false),
            exited,
            stopping: CancellationToken::new(),
            stderr: Mutex::default(),
            lend: launch.lend,
            waiting: Mutex::default(),
            exchanges: Mutex::default(),
            http,
        });
        if let Some(pipe) = stderr {
            let reading = inner.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut kept = reading.stderr.lock();
                    kept.push_str(&line);
                    kept.push('\n');
                    let excess = kept.len().saturating_sub(8000);
                    if excess > 0 {
                        let cut = (excess..=kept.len()).find(|at| kept.is_char_boundary(*at)).unwrap_or(kept.len());
                        kept.drain(..cut);
                    }
                }
            });
        }
        // The only owner of the child: it waits for it, and when the runtime is to end it closes the child's input, gives it a
        // moment to leave and then kills it. Nothing else holds the child, so nothing else can block on it.
        let (supervised, stopping) = (inner.clone(), inner.stopping.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                () = stopping.cancelled() => {
                    if tokio::time::timeout(GRACE, child.wait()).await.is_err() {
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                    }
                }
            }
            supervised.close();
            let _ = done.send(true);
        });
        // A runtime that closes its output has nothing more to say, whether or not it keeps running: its calls fail now and
        // the supervisor ends it.
        let reading = inner.clone();
        tokio::spawn(async move {
            if let Some(pipe) = stdout {
                read_frames(&reading, BufReader::new(pipe)).await;
            }
            reading.close();
            reading.stopping.cancel();
        });
        Ok(Self(inner))
    }

    async fn shake_hands(&self) -> Result<(), RpcError> {
        let reply = match self.call("connect", Some(json!({ "supportedTaskKinds": ["agent", "client", "shell"] }))).await {
            Ok(reply) => reply,
            // A runtime older than `connect` answers a ping with its version.
            Err(error) if error.code == json!(-32601) || error.message == "Unhandled method connect" => self.call("ping", Some(json!({}))).await?,
            Err(error) => return Err(error),
        };
        match reply.at("protocolVersion").as_i64() {
            Some(PROTOCOL_VERSION) => Ok(()),
            Some(other) => Err(failed(
                "EPROTO",
                format!(
                    "SDK protocol version mismatch: this client speaks version {PROTOCOL_VERSION}, but the runtime reports version {other}. Please update GitHub Copilot."
                ),
            )),
            None => Err(failed("EPROTO", "The Copilot runtime does not report a protocol version. Please update GitHub Copilot.")),
        }
    }

    /// Whether the runtime has stopped.
    pub fn is_closed(&self) -> bool {
        self.0.closed.load(Ordering::SeqCst)
    }

    /// Ends when the runtime does.
    pub fn exited(&self) -> watch::Receiver<bool> {
        self.0.exited.clone()
    }

    /// What the runtime printed on its error output last (never a sign-in: the runtime doesn't print it).
    pub fn output(&self) -> String {
        self.0.stderr.lock().trim().to_owned()
    }

    /// One call to the runtime.
    pub async fn call(&self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        self.call_within(method, params, CALL_LIMIT).await
    }

    async fn call_within(&self, method: &str, params: Option<Value>, limit: Duration) -> Result<Value, RpcError> {
        if self.is_closed() {
            return Err(RpcError::exit("The Copilot runtime stopped."));
        }
        let id = self.0.next.fetch_add(1, Ordering::SeqCst);
        let (send, receive) = oneshot::channel();
        self.0.pending.lock().insert(id, send);
        let mut message = Map::new();
        message.put("jsonrpc", "2.0");
        message.put("id", id);
        message.put("method", method);
        message.put("params", params.unwrap_or_else(|| json!({})));
        // The time limit counts the write as well: a runtime that has stopped reading its input is as silent as one that doesn't answer.
        let asked = async {
            self.0.write(Value::Object(message)).await?;
            receive.await.unwrap_or_else(|_| Err(RpcError::exit("The Copilot runtime stopped.")))
        };
        match tokio::time::timeout(limit, asked).await {
            Ok(result) => {
                self.0.pending.lock().remove(&id);
                result
            }
            Err(_) => {
                self.0.pending.lock().remove(&id);
                Err(failed("ETIMEDOUT", format!("GitHub Copilot didn't answer {method} in time.")))
            }
        }
    }

    /// `{ version, protocolVersion }`.
    pub async fn status(&self) -> Result<Value, RpcError> {
        self.call("status.get", None).await
    }

    /// `{ isAuthenticated, login?, authType?, host?, copilotPlan? }`.
    pub async fn auth_status(&self) -> Result<Value, RpcError> {
        self.call("auth.getStatus", None).await
    }

    /// The models of the signed-in account, as GitHub lists them.
    pub async fn models(&self) -> Result<Vec<Value>, RpcError> {
        Ok(self.call("models.list", None).await?.list("models").to_vec())
    }

    /// The month's allowances (`account.getQuota`).
    pub async fn quota(&self) -> Result<Value, RpcError> {
        self.call("account.getQuota", None).await
    }

    /// The signed-in account as the runtime holds it, or none when the runtime can't say.
    pub async fn current_auth(&self) -> Option<Value> {
        self.call("account.getCurrentAuth", None).await.ok()
    }

    /// A short-lived session with no tools, which carries the account flows (sign in, sign out) and
    /// the borrow. The session is the runtime's, never one of the person's conversations.
    pub async fn open_session(&self, model: Option<&str>) -> Result<String, RpcError> {
        let mut params = Map::new();
        if let Some(model) = model {
            params.put("model", model);
        }
        params.put("tools", json!({ "availableTools": [] }));
        params.put("permissions", json!({ "request": true }));
        let reply = self.call("session.create", Some(Value::Object(params))).await?;
        reply.text("sessionId").map(str::to_owned).ok_or_else(|| failed("EPROTO", "session.create response did not include a sessionId"))
    }

    /// Ends a session and removes its files.
    pub async fn delete_session(&self, session: &str) {
        let _ = self.call("session.delete", Some(json!({ "sessionId": session }))).await;
    }

    /// Runs `action` with a session, then deletes the session.
    pub async fn with_session<T, F, Fut>(&self, action: F) -> Result<T, RpcError>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<Output = Result<T, RpcError>>,
    {
        let session = self.open_session(None).await?;
        let outcome = action(session.clone()).await;
        self.delete_session(&session).await;
        outcome
    }

    /// Signs the session's active account out.
    pub async fn logout(&self, session: &str) -> Result<Value, RpcError> {
        self.call("session.accounts.logout", Some(json!({ "sessionId": session }))).await
    }

    /// Begins a GitHub sign-in (`method` "web" or "device-code"): `{ flowId, step }`.
    pub async fn login_begin(&self, session: &str, method: &str) -> Result<Value, RpcError> {
        let begin = |kind: &str| Some(json!({ "sessionId": session, "kind": kind, "method": method }));
        match self.call("session.accounts.login.begin", begin("gitHub")).await {
            // Older runtimes named GitHub "githubDotCom".
            Err(error) if error.message.contains("Unknown login provider kind") => self.call("session.accounts.login.begin", begin("githubDotCom")).await,
            other => other,
        }
    }

    /// Waits for the person's approval, or gives the answer to a question the runtime asked: `{ kind, … }`.
    pub async fn login_advance(&self, session: &str, flow: &Value, input: Option<&Value>) -> Result<Value, RpcError> {
        let mut params = Map::new();
        params.put("sessionId", session);
        params.put("flowId", flow.clone());
        if let Some(input) = input {
            params.put("input", input.clone());
        }
        // The runtime holds the call until GitHub says yes or the code expires.
        self.call_within("session.accounts.login.advance", Some(Value::Object(params)), Duration::from_secs(15 * 60 + 30)).await
    }

    /// Ends a sign-in that is open.
    pub async fn login_cancel(&self, session: &str, flow: &Value) -> Result<(), RpcError> {
        self.call("session.accounts.login.cancel", Some(json!({ "sessionId": session, "flowId": flow }))).await.map(|_| ())
    }

    /// Asks the runtime to sign one request to `model` and returns it: its address and the headers
    /// that say who asks. Nothing is sent to GitHub.
    pub async fn borrow(&self, session: &str, model: Option<&str>) -> Result<Borrowed, RpcError> {
        let _ = model;
        if !self.0.lend {
            return Err(failed("EINVAL", "This Copilot runtime does not lend its requests."));
        }
        let (send, receive) = oneshot::channel();
        self.0.waiting.lock().insert(session.to_owned(), send);
        let sent = self.call("session.send", Some(json!({ "sessionId": session, "prompt": "." }))).await;
        let outcome = match sent {
            // The runtime answers a send once it has accepted the message, then makes the request.
            Ok(_) => match tokio::time::timeout(BORROW_LIMIT, receive).await {
                Ok(Ok(lent)) => Ok(lent),
                Ok(Err(_)) => Err(RpcError::exit("The Copilot runtime stopped.")),
                Err(_) => Err(failed("ETIMEDOUT", "GitHub Copilot didn't start the request in time.")),
            },
            Err(error) => Err(error),
        };
        self.0.waiting.lock().remove(session);
        outcome
    }

    /// Stops the runtime: its input is closed, and a program that doesn't leave within a moment is killed. Every call that is
    /// waiting fails. Takes at most a few seconds, whatever the program does.
    pub async fn stop(&self) {
        self.0.close();
        // A write that is blocked holds the input; the kill ends it, so a held input is left to it.
        if let Ok(mut stdin) = self.0.stdin.try_lock() {
            stdin.take();
        }
        self.0.stopping.cancel();
        let mut exited = self.0.exited.clone();
        let _ = tokio::time::timeout(GRACE + Duration::from_secs(3), exited.wait_for(|done| *done)).await;
    }
}

impl Inner {
    /// Marks the runtime as over and fails every call that is waiting for an answer.
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let waiting: Vec<Waiting> = self.pending.lock().drain().map(|(_, waiting)| waiting).collect();
        for waiting in waiting {
            let _ = waiting.send(Err(RpcError::exit("The Copilot runtime stopped.")));
        }
        // A borrow that waits for the runtime to make its request won't get one.
        self.waiting.lock().clear();
    }

    /// Writes one message. Stopping the runtime ends a write that is waiting for room in the pipe.
    async fn write(&self, message: Value) -> Result<(), RpcError> {
        let body = message.to_string();
        let framed = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let stopped = || RpcError::exit("The Copilot runtime stopped.");
        let writing = async {
            let mut stdin = self.stdin.lock().await;
            let Some(stdin) = stdin.as_mut() else { return Err(stopped()) };
            stdin.write_all(framed.as_bytes()).await.map_err(|error| failed("EPIPE", error.to_string()))?;
            stdin.flush().await.map_err(|error| failed("EPIPE", error.to_string()))
        };
        tokio::select! {
            written = writing => written,
            () = self.stopping.cancelled() => Err(stopped()),
        }
    }

    async fn answer(&self, id: &Value, result: Result<Value, RpcError>) {
        let mut message = Map::new();
        message.put("jsonrpc", "2.0");
        message.put("id", id.clone());
        match result {
            Ok(result) => message.put("result", result),
            Err(error) => message.put("error", json!({ "code": -32603, "message": error.message })),
        }
        let _ = self.write(Value::Object(message)).await;
    }
}

/// Reads the runtime's messages until it closes its output.
async fn read_frames<R: tokio::io::AsyncRead + Unpin>(inner: &Arc<Inner>, mut reader: BufReader<R>) {
    loop {
        let mut length: Option<usize> = None;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let line = line.trim_end();
            if line.is_empty() {
                if length.is_some() {
                    break;
                }
                continue;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().ok();
            }
        }
        let Some(length) = length else { continue };
        let mut body = vec![0u8; length];
        if reader.read_exact(&mut body).await.is_err() {
            return;
        }
        let Ok(message) = serde_json::from_slice::<Value>(&body) else { continue };
        receive(inner, message);
    }
}

fn receive(inner: &Arc<Inner>, message: Value) {
    let method = message.text("method").map(str::to_owned);
    let id = message.at("id").clone();
    match (method, id.is_null()) {
        (None, false) => {
            let Some(id) = id.as_i64() else { return };
            let Some(waiting) = inner.pending.lock().remove(&id) else { return };
            let error = message.at("error");
            let result = if error.is_null() {
                Ok(message.at("result").clone())
            } else {
                Err(RpcError {
                    code: error.at("code").clone(),
                    message: error.text("message").unwrap_or("The Copilot runtime refused the request.").to_owned(),
                })
            };
            let _ = waiting.send(result);
        }
        (Some(method), false) => {
            let inner = inner.clone();
            let params = message.at("params").clone();
            tokio::spawn(async move {
                let result = serve(&inner, &method, &params).await;
                inner.answer(&id, result).await;
            });
        }
        // Notifications (session events, account changes) are not followed here.
        (Some(_), true) | (None, true) => {}
    }
}

/// What the runtime asks of Botkins: its model API requests, which are made here.
async fn serve(inner: &Arc<Inner>, method: &str, params: &Value) -> Result<Value, RpcError> {
    match method {
        "llmInference.httpRequestStart" if inner.lend => {
            let Some(request) = params.text("requestId").map(str::to_owned) else { return Ok(json!({})) };
            let mut headers: Vec<(String, String)> = Vec::new();
            if let Some(map) = params.at("headers").as_object() {
                for (name, values) in map {
                    let values = match values {
                        Value::Array(list) => list.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                        Value::String(one) => vec![one.clone()],
                        _ => Vec::new(),
                    };
                    for value in values {
                        headers.push((name.clone(), value));
                    }
                }
            }
            let (url, session, transport) = (
                params.text("url").unwrap_or("").to_owned(),
                params.text("sessionId").map(str::to_owned),
                params.text("transport").unwrap_or("http").to_owned(),
            );
            let lent = session.as_deref().is_some_and(|session| inner.waiting.lock().contains_key(session)) && is_model_request(&url);
            if lent {
                let mut kept = BTreeMap::new();
                for name in LENT_HEADERS {
                    if let Some((_, value)) = headers.iter().find(|(have, value)| have.eq_ignore_ascii_case(name) && !value.is_empty()) {
                        kept.insert(name.to_owned(), value.clone());
                    }
                }
                let lent_url = if let Some(rest) = url.strip_prefix("wss:") {
                    format!("https:{rest}")
                } else if let Some(rest) = url.strip_prefix("ws:") {
                    format!("http:{rest}")
                } else {
                    url.clone()
                };
                if let Some(waiting) = session.as_deref().and_then(|session| inner.waiting.lock().remove(session)) {
                    let _ = waiting.send(Borrowed { url: lent_url, headers: kept });
                }
                let inner = inner.clone();
                tokio::spawn(async move {
                    let _ = respond(&inner, &request, 400, &[("content-type".to_owned(), "application/json".to_owned())], LENT_REPLY.as_bytes(), None).await;
                });
                return Ok(json!({}));
            }
            let mut exchanges = inner.exchanges.lock();
            let exchange = exchanges.entry(request.clone()).or_default();
            exchange.method = params.text("method").unwrap_or("GET").to_uppercase();
            exchange.url = url;
            exchange.headers = headers;
            exchange.transport = transport;
            exchange.started = true;
            let ready = exchange.ended;
            drop(exchanges);
            if ready {
                forward(inner, &request);
            }
            Ok(json!({}))
        }
        "llmInference.httpRequestChunk" if inner.lend => {
            let Some(request) = params.text("requestId").map(str::to_owned) else { return Ok(json!({})) };
            if params.truthy("cancel") {
                inner.exchanges.lock().remove(&request);
                return Ok(json!({}));
            }
            let mut exchanges = inner.exchanges.lock();
            let exchange = exchanges.entry(request.clone()).or_default();
            if let Some(data) = params.text("data").filter(|data| !data.is_empty()) {
                if params.truthy("binary") {
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) {
                        exchange.body.extend(bytes);
                    }
                } else {
                    exchange.body.extend(data.as_bytes());
                }
            }
            let finished = params.truthy("end");
            if finished {
                exchange.ended = true;
            }
            let ready = finished && exchange.started;
            drop(exchanges);
            if ready {
                forward(inner, &request);
            }
            Ok(json!({}))
        }
        other => Err(failed("-32601", format!("Unhandled method {other}"))),
    }
}

/// Makes a request of the runtime's (a model list, a token lookup) and gives it the answer.
fn forward(inner: &Arc<Inner>, request: &str) {
    let Some(exchange) = inner.exchanges.lock().remove(request) else { return };
    let (inner, request) = (inner.clone(), request.to_owned());
    tokio::spawn(async move {
        if exchange.transport != "http" {
            let _ = respond_error(&inner, &request, "Botkins does not carry this connection for the Copilot runtime.").await;
            return;
        }
        let Ok(method) = reqwest::Method::from_bytes(exchange.method.as_bytes()) else {
            let _ = respond_error(&inner, &request, "The Copilot runtime asked with a method that can't be sent.").await;
            return;
        };
        let mut builder = inner.http.request(method.clone(), &exchange.url);
        for (name, value) in &exchange.headers {
            if FORBIDDEN_HEADERS.contains(&name.to_ascii_lowercase().as_str()) || name.to_ascii_lowercase().starts_with("sec-websocket-") {
                continue;
            }
            builder = builder.header(name, value);
        }
        if method != reqwest::Method::GET && method != reqwest::Method::HEAD && !exchange.body.is_empty() {
            builder = builder.body(exchange.body);
        }
        match builder.send().await {
            Ok(mut answer) => {
                let mut headers: Vec<(String, String)> = Vec::new();
                for (name, value) in answer.headers() {
                    if let Ok(value) = value.to_str() {
                        headers.push((name.as_str().to_owned(), value.to_owned()));
                    }
                }
                let status = answer.status().as_u16();
                if respond_start(&inner, &request, status, &headers).await.is_err() {
                    return;
                }
                loop {
                    match answer.chunk().await {
                        Ok(Some(chunk)) => {
                            let data = base64::engine::general_purpose::STANDARD.encode(&chunk);
                            if inner.chunk(&request, json!({ "data": data, "binary": true, "end": false })).await.is_err() {
                                return;
                            }
                        }
                        Ok(None) => break,
                        Err(error) => {
                            let _ = inner.chunk(&request, json!({ "data": "", "end": true, "error": { "message": error.to_string() } })).await;
                            return;
                        }
                    }
                }
                let _ = inner.chunk(&request, json!({ "data": "", "end": true })).await;
            }
            Err(error) => {
                let _ = respond_error(&inner, &request, &format!("Couldn't reach GitHub Copilot ({error}).")).await;
            }
        }
    });
}

impl Inner {
    async fn chunk(&self, request: &str, mut chunk: Value) -> Result<(), RpcError> {
        chunk.put("requestId", request);
        self.request("llmInference.httpResponseChunk", chunk).await
    }

    /// A call this side makes without a runtime handle: used by the handlers.
    async fn request(&self, method: &str, params: Value) -> Result<(), RpcError> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (send, receive) = oneshot::channel();
        self.pending.lock().insert(id, send);
        let mut message = Map::new();
        message.put("jsonrpc", "2.0");
        message.put("id", id);
        message.put("method", method);
        message.put("params", params);
        if let Err(error) = self.write(Value::Object(message)).await {
            self.pending.lock().remove(&id);
            return Err(error);
        }
        match tokio::time::timeout(CALL_LIMIT, receive).await {
            Ok(Ok(result)) => result.map(|_| ()),
            _ => {
                self.pending.lock().remove(&id);
                Err(RpcError::exit("The Copilot runtime stopped."))
            }
        }
    }
}

async fn respond_start(inner: &Arc<Inner>, request: &str, status: u16, headers: &[(String, String)]) -> Result<(), RpcError> {
    let mut multi = Map::new();
    for (name, value) in headers {
        match multi.get_mut(name) {
            Some(Value::Array(list)) => list.push(Value::from(value.as_str())),
            _ => {
                multi.insert(name.clone(), json!([value]));
            }
        }
    }
    inner.request("llmInference.httpResponseStart", json!({ "requestId": request, "status": status, "headers": multi })).await
}

/// A whole answer: its start, its body and its end.
async fn respond(inner: &Arc<Inner>, request: &str, status: u16, headers: &[(String, String)], body: &[u8], error: Option<&str>) -> Result<(), RpcError> {
    respond_start(inner, request, status, headers).await?;
    if !body.is_empty() {
        inner.chunk(request, json!({ "data": base64::engine::general_purpose::STANDARD.encode(body), "binary": true, "end": false })).await?;
    }
    let mut end = json!({ "data": "", "end": true });
    if let Some(message) = error {
        end.put("error", json!({ "message": message }));
    }
    inner.chunk(request, end).await
}

async fn respond_error(inner: &Arc<Inner>, request: &str, message: &str) -> Result<(), RpcError> {
    respond_start(inner, request, 502, &[]).await?;
    inner.chunk(request, json!({ "data": "", "end": true, "error": { "message": message } })).await
}

/// Where a borrow gets its runtime: the host's one.
pub trait Slot: Send + Sync {
    /// The runtime that runs, or a new one.
    fn runtime(&self) -> bk_core::BoxFuture<Result<Runtime, bk_base::Error>>;
}

/// Lends one request's sign-in at a time from the host's runtime. Implements what
/// `bk_gateway::copilot::Borrow` asks: the headers that sign a request to the model API.
///
/// One session serves several borrows: a session started soon after another closed is slow to begin,
/// and it is replaced after a while. A session that failed is not used again.
#[derive(Default)]
pub struct Lender {
    /// One borrow at a time.
    turn: tokio::sync::Mutex<()>,
    session: Mutex<Option<Session>>,
    /// Counts sign-ins and sign-outs: what was borrowed across one is not used.
    generation: AtomicU64,
}

struct Session {
    runtime: u64,
    generation: u64,
    id: String,
    uses: usize,
}

impl Lender {
    /// Borrows one request's address and headers for `model`. A borrow costs nothing, so one that was
    /// lost is made again: once when the runtime ended under it, and after a sign-in or sign-out, so
    /// that the answer is the account that is signed in now.
    pub async fn borrow(&self, slot: &dyn Slot, model: Option<&str>) -> Result<Borrowed, bk_base::Error> {
        let _turn = self.turn.lock().await;
        let (mut died, mut changed) = (false, 0);
        loop {
            let generation = self.generation.load(Ordering::SeqCst);
            let runtime = slot.runtime().await?;
            let outcome = self.once(&runtime, generation, model).await;
            if self.generation.load(Ordering::SeqCst) != generation && changed < 3 {
                changed += 1;
                continue;
            }
            if outcome.is_err() && runtime.is_closed() && !died {
                died = true;
                continue;
            }
            return outcome.map_err(|error| bk_base::Error::new(error.message));
        }
    }

    async fn once(&self, runtime: &Runtime, generation: u64, model: Option<&str>) -> Result<Borrowed, RpcError> {
        let kept = self.session.lock().take();
        let session = match kept {
            Some(kept) if kept.runtime == runtime.id() && kept.generation == generation && kept.uses < BORROWS_PER_SESSION => kept,
            old => {
                // Another runtime's session went with it.
                if let Some(old) = old.filter(|old| old.runtime == runtime.id()) {
                    let runtime = runtime.clone();
                    tokio::spawn(async move { runtime.delete_session(&old.id).await });
                }
                Session { runtime: runtime.id(), generation, id: runtime.open_session(model).await?, uses: 0 }
            }
        };
        let id = session.id.clone();
        // Kept before it is used, so that a stop finds it.
        *self.session.lock() = Some(Session { uses: session.uses + 1, ..session });
        let lent = runtime.borrow(&id, model).await;
        if lent.is_err() && self.session.lock().take_if(|held| held.id == id).is_some() {
            let runtime = runtime.clone();
            tokio::spawn(async move { runtime.delete_session(&id).await });
        }
        lent
    }

    /// The sign-in changed: the next borrow, and one that runs, asks anew.
    pub fn forget(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// The session this runtime holds for borrows, to delete before it is stopped.
    pub fn take_session(&self, runtime: u64) -> Option<String> {
        self.session.lock().take_if(|held| held.runtime == runtime).map(|held| held.id)
    }
}
