//! The host as the command line sees it (`controlClient` of `socket.mjs`): for tests and for a
//! program that talks to a running host.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use bk_base::{Error, Result, Value, json};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{Method, Request, client::conn::http1, header::CONTENT_TYPE};
use hyper_util::rt::TokioIo;
use tokio::{net::UnixStream, time::timeout};

use crate::socket::body;

/// The host on a socket.
#[derive(Clone, Debug)]
pub struct Client {
    path: PathBuf,
    timeout: Duration,
}

impl Client {
    /// A client that gives a call 60 seconds.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into(), timeout: Duration::from_secs(60) }
    }

    /// A client with its own time limit for a call.
    pub fn with_timeout(mut self, limit: Duration) -> Self {
        self.timeout = limit;
        self
    }

    pub fn socket(&self) -> &Path {
        &self.path
    }

    /// `/v1/hello`: what the host says of itself.
    pub async fn hello(&self) -> Result<Value> {
        self.exchange(Method::GET, "/v1/hello", None, Duration::from_secs(5)).await
    }

    /// Whether a Botkins host answers.
    pub async fn running(&self) -> bool {
        self.hello().await.is_ok_and(|hello| hello.get("app") == Some(&json!("botkins")))
    }

    /// One call: the value, or the host's own sentence with its code.
    pub async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        let limit = if method == "projects.clone" { self.timeout.max(Duration::from_secs(300)) } else { self.timeout };
        let answer = self.exchange(Method::POST, "/v1/call", Some(json!({"method": method, "args": args})), limit).await?;
        if answer.get("ok") == Some(&json!(true)) {
            return Ok(answer.get("value").cloned().unwrap_or(Value::Null));
        }
        let message = answer.pointer("/error/message").and_then(Value::as_str).unwrap_or("The service refused that call.");
        Err(Error::coded(answer.pointer("/error/code").and_then(Value::as_str).unwrap_or("FAILED"), message))
    }

    async fn exchange(&self, method: Method, target: &str, payload: Option<Value>, limit: Duration) -> Result<Value> {
        let path = self.path.display();
        let work = async {
            let stream = UnixStream::connect(&self.path).await.map_err(|error| self.unreachable(&error))?;
            let (mut sender, connection) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(stream))
                .await
                .map_err(|error| Error::coded("UNREACHABLE", format!("The service can't be reached: {error}")))?;
            let driving = tokio::spawn(connection);
            let mut request = Request::builder().method(method).uri(target).header("host", "botkins").header("connection", "close");
            let bytes = payload.map(|payload| Bytes::from(bk_base::js::stringify(&payload)));
            if bytes.is_some() {
                request = request.header(CONTENT_TYPE, "application/json");
            }
            let request = request.body(Full::new(bytes.unwrap_or_default())).map_err(|error| Error::system(error.to_string()))?;
            let response = sender.send_request(request).await.map_err(|error| Error::coded("UNREACHABLE", format!("The service can't be reached: {error}")))?;
            let read = body(response.into_body(), 256 * 1024 * 1024).await;
            driving.abort();
            let text = read?;
            serde_json::from_slice(&text).map_err(|error| {
                Error::coded("BAD_ANSWER", format!("The service sent an answer that isn't JSON ({error}). Is something else listening on {path}?"))
            })
        };
        timeout(limit, work).await.map_err(|_| Error::coded("TIMEOUT", "The service didn't answer in time."))?
    }

    fn unreachable(&self, error: &std::io::Error) -> Error {
        let path = self.path.display();
        match error.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => Error::coded(
                "NOT_RUNNING",
                format!(
                    "Botkins isn't running here (no service answers on {path}). Start it with `botkins service start`, or `botkins serve` in another terminal."
                ),
            ),
            std::io::ErrorKind::PermissionDenied => Error::coded(
                "DENIED",
                format!(
                    "This user may not talk to the Botkins service ({path} belongs to the user the service runs as). Run the command as that user, for example with `sudo -u botkins`, or as root."
                ),
            ),
            _ => Error::coded("UNREACHABLE", format!("The service can't be reached: {error}")),
        }
    }
}
