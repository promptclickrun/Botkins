//! A JSON-RPC peer on a child process's standard input and output, one message per line
//! (`StdioRpc` of `providers/cli.mjs`). Codex's app server speaks it. What the child asks of Botkins
//! is refused as unsupported, unless [`Rpc::on_request`] says who answers.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    pin::Pin,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
    sync::{broadcast, oneshot, watch},
};

use crate::cli::{cli_launch, launched};

/// Why a request got no result.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    /// The peer's error code, or "ETIMEDOUT" / "BOTKINS_PROVIDER_EXIT" for ours.
    pub code: Value,
    pub message: String,
}

impl RpcError {
    pub fn exit(message: impl Into<String>) -> Self {
        Self { code: json!("BOTKINS_PROVIDER_EXIT"), message: message.into() }
    }

    pub fn is(&self, code: &str) -> bool {
        self.code == json!(code)
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

type Waiting = oneshot::Sender<Result<Value, RpcError>>;

/// Answers what the child asks: `(method, params)` to a result, or to `(code, message)`.
pub type Serve = Arc<dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = Result<Value, (i64, String)>> + Send>> + Send + Sync>;

/// Hears what the child tells, in the reading itself: a notification is heard before the answer that
/// follows it is given, and none is ever dropped. So it must not wait.
pub type Hear = Arc<dyn Fn(&str, &Value) + Send + Sync>;

/// One running tool that is talked to.
pub struct Rpc {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, Waiting>>>,
    next: AtomicU64,
    jsonrpc: bool,
    closed: Arc<AtomicBool>,
    notices: broadcast::Sender<(String, Value)>,
    exited: watch::Receiver<Option<RpcError>>,
    child: Arc<tokio::sync::Mutex<Child>>,
    stderr: Arc<Mutex<String>>,
    serve: Mutex<Option<Serve>>,
    hear: Mutex<Option<Hear>>,
}

impl Rpc {
    /// Starts the tool. `jsonrpc` adds `"jsonrpc": "2.0"` to each message (Codex's app server leaves it out).
    pub fn spawn(file: &str, args: &[String], env: &BTreeMap<String, String>, cwd: Option<&str>, jsonrpc: bool) -> Result<Arc<Self>, RpcError> {
        let launch = cli_launch(file, args, env, bk_core::platform()).map_err(|message| RpcError { code: json!("EINVAL"), message })?;
        let mut command = launched(&launch);
        command.env_clear().envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| RpcError { code: json!(code_of(&error)), message: error.to_string() })?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let (notices, _) = broadcast::channel(64);
        let (done, exited) = watch::channel(None);
        let rpc = Arc::new(Self {
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Arc::default(),
            next: AtomicU64::new(1),
            jsonrpc,
            closed: Arc::default(),
            notices,
            exited,
            child: Arc::new(tokio::sync::Mutex::new(child)),
            stderr: Arc::default(),
            serve: Mutex::default(),
            hear: Mutex::default(),
        });
        if let Some(pipe) = stderr_pipe {
            let kept = rpc.stderr.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut kept = kept.lock();
                    kept.push_str(&line);
                    kept.push('\n');
                    let keep = bk_bytes_from(&kept, 8000);
                    *kept = keep;
                }
            });
        }
        let reading = rpc.clone();
        tokio::spawn(async move {
            if let Some(pipe) = stdout {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    reading.receive(&line).await;
                }
            }
            let child = reading.child.clone();
            let _ = child.lock().await.wait().await;
            reading.finish(&done);
        });
        Ok(rpc)
    }

    fn finish(&self, done: &watch::Sender<Option<RpcError>>) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let lines: Vec<String> = self.stderr.lock().trim().split('\n').map(str::to_owned).collect();
        let last: Vec<&str> = lines.iter().rev().take(3).rev().map(String::as_str).collect();
        let reason = RpcError::exit(if last.join("\n").trim().is_empty() { "The model provider's process stopped.".to_owned() } else { last.join("\n") });
        for (_, waiting) in self.pending.lock().drain() {
            let _ = waiting.send(Err(reason.clone()));
        }
        let _ = done.send(Some(reason));
    }

    async fn receive(self: &Arc<Self>, line: &str) {
        // A tool may print a plain line before it starts talking.
        let Ok(message) = serde_json::from_str::<Value>(line) else { return };
        if !message.is_object() {
            return;
        }
        let method = message.text("method");
        let id = message.at("id");
        if let Some(method) = method {
            if !id.is_null() {
                let serve = self.serve.lock().clone();
                let Some(serve) = serve else {
                    let answer = json!({"id": id, "error": {"code": -32601, "message": format!("Unsupported request: {method}")}});
                    let _ = self.write(answer).await;
                    return;
                };
                // Beside the reading: what answers it may wait long, and the child goes on talking.
                let asked = serve(method.to_owned(), message.get("params").cloned().unwrap_or_else(|| json!({})));
                let (rpc, id) = (self.clone(), id.clone());
                tokio::spawn(async move {
                    let answer = match asked.await {
                        Ok(result) => json!({"id": id, "result": result}),
                        Err((code, message)) => json!({"id": id, "error": {"code": code, "message": message}}),
                    };
                    let _ = rpc.write(answer).await;
                });
            } else {
                let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
                let hear = self.hear.lock().clone();
                if let Some(hear) = hear {
                    hear(method, &params);
                }
                let _ = self.notices.send((method.to_owned(), params));
            }
            return;
        }
        let Some(id) = id.as_u64() else { return };
        let Some(waiting) = self.pending.lock().remove(&id) else { return };
        let result = match message.get("error").filter(|error| !error.is_null()) {
            Some(error) => Err(RpcError {
                code: error.at("code").clone(),
                message: error.filled("message").unwrap_or("The model provider refused the request.").to_owned(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = waiting.send(result);
    }

    async fn write(&self, message: Value) -> Result<(), RpcError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(RpcError { code: Value::Null, message: "The model provider's process has stopped.".into() });
        }
        let mut message = message;
        if self.jsonrpc {
            let mut with = bk_base::Map::new();
            with.insert("jsonrpc".into(), json!("2.0"));
            if let Some(fields) = message.as_object() {
                with.extend(fields.clone());
            }
            message = Value::Object(with);
        }
        let mut line = serde_json::to_vec(&message).map_err(|error| RpcError { code: Value::Null, message: error.to_string() })?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        let Some(pipe) = stdin.as_mut() else { return Err(RpcError { code: Value::Null, message: "The model provider's process has stopped.".into() }) };
        pipe.write_all(&line).await.map_err(|error| RpcError { code: Value::Null, message: error.to_string() })
    }

    /// Asks the child and waits for its result.
    pub async fn request(&self, method: &str, params: Option<Value>, timeout: Duration) -> Result<Value, RpcError> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (send, receive) = oneshot::channel();
        self.pending.lock().insert(id, send);
        let mut message = json!({"id": id, "method": method});
        if let Some(params) = params {
            message["params"] = params;
        }
        if let Err(error) = self.write(message).await {
            self.pending.lock().remove(&id);
            return Err(error);
        }
        let waited = if timeout.is_zero() { Ok(receive.await) } else { tokio::time::timeout(timeout, receive).await };
        match waited {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(RpcError::exit("The model provider's process stopped.")),
            Err(_) => {
                self.pending.lock().remove(&id);
                Err(RpcError { code: json!("ETIMEDOUT"), message: format!("The model provider didn't answer in time ({method}).") })
            }
        }
    }

    /// Tells the child something that wants no answer.
    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), RpcError> {
        let mut message = json!({"method": method});
        if let Some(params) = params {
            message["params"] = params;
        }
        self.write(message).await
    }

    /// Says who answers what the child asks from here on.
    pub fn on_request(&self, serve: Serve) {
        *self.serve.lock() = Some(serve);
    }

    /// Says who hears each notification as it arrives.
    pub fn on_notification(&self, hear: Hear) {
        *self.hear.lock() = Some(hear);
    }

    /// What the child tells, as it tells it.
    pub fn notifications(&self) -> broadcast::Receiver<(String, Value)> {
        self.notices.subscribe()
    }

    /// Ends when the child's process has ended.
    pub fn exited(&self) -> watch::Receiver<Option<RpcError>> {
        self.exited.clone()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Whether the child's process has ended, even where something it started still holds its output open.
    pub fn has_ended(&self) -> bool {
        self.child.try_lock().is_ok_and(|mut child| matches!(child.try_wait(), Ok(Some(_))))
    }

    /// Ends the child at once.
    pub async fn kill(&self) {
        let _ = self.child.lock().await.start_kill();
    }

    /// Ends the child from where nothing can be waited for.
    pub fn kill_now(&self) {
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.start_kill();
        }
    }

    /// Closes the child's input and gives it a moment to end.
    pub async fn close(&self) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        self.stdin.lock().await.take();
        let mut exited = self.exited.clone();
        if tokio::time::timeout(Duration::from_millis(1500), exited.wait_for(Option::is_some)).await.is_err() {
            self.kill().await;
        }
    }
}

fn code_of(error: &std::io::Error) -> &'static str {
    match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        _ => "EIO",
    }
}

/// The last `limit` UTF-16 units of the text, as the JavaScript host keeps a child's last words.
fn bk_bytes_from(text: &str, limit: usize) -> String {
    bk_base::js::tail(text, limit).to_owned()
}
