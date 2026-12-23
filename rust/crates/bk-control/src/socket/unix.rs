//! The socket itself and the HTTP on it.

use std::{
    convert::Infallible,
    os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt},
    path::Path,
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Map, Result, Value, js, json};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, Response, body::Incoming, header::CONTENT_TYPE, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

use super::{API, Dispatch, Info, Listening, MAX_BODY, MAX_SOCKET_PATH};

/// How long the host waits for a request's head, and for the whole of it.
const HEADERS_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// True when something answers on the socket.
async fn answers(path: &Path) -> bool {
    let ask = async {
        let mut stream = UnixStream::connect(path).await.ok()?;
        stream.write_all(b"GET /v1/hello HTTP/1.1\r\nhost: botkins\r\nconnection: close\r\n\r\n").await.ok()?;
        let mut first = [0u8; 1];
        (stream.read(&mut first).await.ok()? > 0).then_some(())
    };
    timeout(Duration::from_secs(2), ask).await.is_ok_and(|answered| answered.is_some())
}

/// Listens on the control socket.
///
/// The socket's folder is made 0700 when it is missing. A socket left by a host that was killed is
/// replaced; one that answers, or a file that is no socket, is refused.
pub async fn listen(path: &Path, dispatch: Arc<dyn Dispatch>, info: Info) -> Result<Listening> {
    let shown = path.to_string_lossy().into_owned();
    if shown.len() > MAX_SOCKET_PATH {
        return Err(Error::coded(
            "SOCKET_PATH",
            format!("The control socket's path is too long for this system ({shown}). Choose a shorter data folder, or name a socket with BOTKINS_SOCKET."),
        ));
    }
    if let Some(folder) = path.parent() {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
    }
    if let Ok(entry) = std::fs::symlink_metadata(path) {
        if !entry.file_type().is_socket() {
            return Err(Error::coded("SOCKET_PATH", format!("{shown} is in the way of the control socket and is not a socket.")));
        }
        if answers(path).await {
            return Err(Error::coded("ALREADY_RUNNING", "Botkins is already running on this data folder."));
        }
        // Left by a host that was killed: nothing listens on it.
        std::fs::remove_file(path)?;
    }
    let listener = bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let stop = CancellationToken::new();
    let accepting = tokio::spawn(accept(listener, dispatch, info, stop.clone()));
    Ok(Listening { path: path.to_owned(), stop, accepting })
}

/// Binds so that the socket is 0600 from its first moment. In the host's own folder (0700) nobody
/// else can reach the file between the bind and the `chmod`, so the mask stays alone: it is the
/// whole process's, and a thread that makes a folder while it is set would get one it can't enter.
/// Anywhere else the mask covers that time, as it does in the JavaScript host.
fn bind(path: &Path) -> Result<UnixListener> {
    let closed = path.parent().and_then(|parent| std::fs::metadata(parent).ok()).is_some_and(|meta| meta.permissions().mode() & 0o077 == 0);
    if closed {
        return Ok(UnixListener::bind(path)?);
    }
    // SAFETY: `umask` only sets this process's file-creation mask; it reads and writes no memory.
    let before = unsafe { libc::umask(0o177) };
    let bound = UnixListener::bind(path);
    // SAFETY: as above; this puts the earlier mask back.
    unsafe { libc::umask(before) };
    Ok(bound?)
}

async fn accept(listener: UnixListener, dispatch: Arc<dyn Dispatch>, info: Info, stop: CancellationToken) {
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            () = stop.cancelled() => break,
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else {
                    // Out of files for a moment: it would be tried again at once, over and over.
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    continue;
                };
                let (dispatch, info, stop) = (dispatch.clone(), info.clone(), stop.clone());
                connections.spawn(async move {
                    let service = service_fn(move |request| answer(request, dispatch.clone(), info.clone()));
                    let serving = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(HEADERS_TIMEOUT).serve_connection(TokioIo::new(stream), service);
                    tokio::select! {
                        _ = serving => {}
                        () = stop.cancelled() => {}
                    }
                });
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    // Dropping the set ends every connection, and so every call that still waits.
    connections.shutdown().await;
}

fn reply(status: u16, value: &Value) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(js::stringify(value))));
    *response.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or(hyper::StatusCode::OK);
    response.headers_mut().insert(CONTENT_TYPE, hyper::header::HeaderValue::from_static("application/json"));
    response
}

fn failure(error: &Error) -> Response<Full<Bytes>> {
    if error.is_system() {
        tracing::warn!("a control call failed: {}", error.message());
    }
    let mut fields = Map::new();
    fields.insert("message".into(), json!(error.shown()));
    if let Some(code) = error.code() {
        fields.insert("code".into(), json!(code));
    }
    reply(200, &json!({"ok": false, "error": fields}))
}

async fn answer(request: Request<Incoming>, dispatch: Arc<dyn Dispatch>, info: Info) -> Result<Response<Full<Bytes>>, Infallible> {
    if request.method() == Method::GET && request.uri().path_and_query().is_some_and(|target| target.as_str() == "/v1/hello") {
        let mut fields = Map::new();
        fields.insert("app".into(), json!("botkins"));
        fields.insert("api".into(), json!(API));
        fields.extend(info());
        return Ok(reply(200, &Value::Object(fields)));
    }
    if request.method() != Method::POST || request.uri().path_and_query().is_none_or(|target| target.as_str() != "/v1/call") {
        return Ok(reply(404, &json!({"ok": false, "error": {"message": "Unknown request.", "code": "UNKNOWN_REQUEST"}})));
    }
    // A caller that hangs up drops this future, and with it the guard: the call stops waiting.
    let gone = CancellationToken::new();
    let _hang_up = gone.clone().drop_guard();
    Ok(match call(request, &dispatch, gone).await {
        Ok(value) => reply(200, &json!({"ok": true, "value": value})),
        Err(error) => failure(&error),
    })
}

/// The body as JSON, or what `JSON.parse` says of it.
fn parse(body: &[u8]) -> Result<Value> {
    let text = String::from_utf8_lossy(body);
    serde_json::from_str(&text).map_err(|_| Error::new(crate::json_error::message(&text).unwrap_or_else(|| "Unexpected end of JSON input".into())))
}

async fn call(request: Request<Incoming>, dispatch: &Arc<dyn Dispatch>, gone: CancellationToken) -> Result<Value> {
    let body = timeout(REQUEST_TIMEOUT, body(request.into_body(), MAX_BODY)).await.map_err(|_| Error::coded("TIMEOUT", "The request took too long."))??;
    let sent: Value = parse(&body)?;
    let (method, args) = (sent.get("method"), sent.get("args"));
    let args = match args {
        None => Some(Vec::new()),
        Some(Value::Array(items)) => Some(items.clone()),
        Some(_) => None,
    };
    let (Some(Value::String(method)), Some(args)) = (method, args) else {
        return Err(Error::coded("BAD_REQUEST", "A call names a method and a list of arguments."));
    };
    dispatch.call(method.clone(), args, gone).await
}

/// The whole of a body, or the refusal when it is longer than `limit`.
pub(crate) async fn body(mut stream: impl hyper::body::Body<Data = Bytes, Error = hyper::Error> + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut kept = Vec::new();
    while let Some(frame) = stream.frame().await {
        let Ok(frame) = frame else { return Err(Error::coded("BAD_REQUEST", "The request was cut short.")) };
        if let Some(data) = frame.data_ref() {
            if kept.len() + data.len() > limit {
                return Err(Error::coded("TOO_LARGE", "That request is too large."));
            }
            kept.extend_from_slice(data);
        }
    }
    Ok(kept)
}
