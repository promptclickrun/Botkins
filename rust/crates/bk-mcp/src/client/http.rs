//! The two ways to talk to a remote MCP server: Streamable HTTP (one POST for each message, answered with
//! JSON or a stream of events) and the older SSE transport (one stream down, POSTs up).
//!
//! The server's headers and its sign-in's token go to its own address only; a redirect is an error, not
//! followed (the JavaScript client passes `redirect: "error"`). A refused token is renewed once.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use bk_base::{Json, Value};
use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, Response, StatusCode};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::error::{ClientError, ClientResult, Kind};
use super::sse::Parser;

/// Gives the `Authorization` header's value for a request, or none. `reason` is `"initial"` or `"reauth"`.
pub type Auth = Arc<dyn Fn(&'static str) -> BoxFuture<'static, Option<String>> + Send + Sync>;
/// Told the `Server-Timing` header of a `tools/call` answer: the tool's name and the header.
pub type Timing = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// What a transport hands up to its connection.
pub enum Inbound {
    /// A message of the server.
    Message(Value),
    /// A stream that should have answered request `id` ended without it.
    Failed(Value, ClientError),
    /// The transport is gone.
    Closed,
}

/// Where a transport puts what it hears. It is bounded: a transport that is faster than the connection's reader waits
/// for it, so the messages in flight never pile up in memory.
pub type Inbox = mpsc::Sender<Inbound>;

/// How many messages wait between a transport and its connection.
pub const INBOX_DEPTH: usize = 256;
/// The most bytes of one answer, or of one line of a program's output, that are read.
pub const MAX_BODY: usize = 32 * 1024 * 1024;
/// How much of an error's body is kept to say what went wrong.
const MAX_NOTE: usize = 64 * 1024;
/// How long the one-off request that ends a session is waited for.
const TERMINATE_MS: u64 = 2000;

const RECONNECT_INITIAL_MS: u64 = 1000;
const RECONNECT_MAX_MS: u64 = 30_000;
const RECONNECT_RETRIES: u32 = 2;

fn failed_to_send(error: reqwest::Error) -> ClientError {
    let error = error.without_url();
    let mut text = error.to_string();
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(&error);
    let mut refused = false;
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            refused |= io.kind() == std::io::ErrorKind::ConnectionRefused;
        }
        source = cause.source();
    }
    if refused {
        ClientError::new(Kind::Refused, format!("fetch failed: {text}"))
    } else if error.is_timeout() {
        ClientError::timeout(format!("fetch failed: {text}"))
    } else {
        ClientError::new(Kind::Reset, format!("fetch failed: {text}"))
    }
}

/// What both transports share: the address, its headers and its sign-in.
pub struct Origin {
    client: reqwest::Client,
    url: url::Url,
    headers: Vec<(String, String)>,
    auth: Option<Auth>,
    timing: Option<Timing>,
    max_body: usize,
}

impl Origin {
    pub fn new(url: &str, headers: Vec<(String, String)>, auth: Option<Auth>, timing: Option<Timing>) -> ClientResult<Self> {
        let url = url::Url::parse(url).map_err(|_| ClientError::other("Invalid URL"))?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| ClientError::other(error.without_url().to_string()))?;
        Ok(Self { client, url, headers, auth, timing, max_body: MAX_BODY })
    }

    /// The most bytes of an answer that are read.
    pub fn limited(mut self, max_body: usize) -> Self {
        self.max_body = max_body;
        self
    }

    /// One request: the transport's own headers first, then the server's where those left a name free, then the token.
    async fn fetch(&self, method: Method, url: &url::Url, own: &[(String, String)], body: Option<&str>) -> ClientResult<Response> {
        let same = url.origin() == self.url.origin();
        let mut map = HeaderMap::new();
        let put = |map: &mut HeaderMap, name: &str, value: &str, replace: bool| {
            if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value))
                && (replace || !map.contains_key(&name))
            {
                map.insert(name, value);
            }
        };
        for (name, value) in own {
            put(&mut map, name, value, true);
        }
        for (name, value) in &self.headers {
            put(&mut map, name, value, false);
        }
        let auth = if same { self.auth.as_ref() } else { None };
        if let Some(auth) = auth
            && let Some(token) = auth("initial").await
        {
            put(&mut map, "authorization", &token, true);
        }
        let send = |map: &HeaderMap| {
            let mut request = self.client.request(method.clone(), url.clone()).headers(map.clone());
            if let Some(body) = body {
                request = request.body(body.to_owned());
            }
            request.send()
        };
        let mut response = send(&map).await.map_err(failed_to_send)?;
        if response.status() == StatusCode::UNAUTHORIZED
            && let Some(auth) = auth
            && let Some(token) = auth("reauth").await
        {
            put(&mut map, "authorization", &token, true);
            response = send(&map).await.map_err(failed_to_send)?;
        }
        if let (Some(timing), Some(body)) = (&self.timing, body)
            && body.contains("\"tools/call\"")
        {
            let header = response.headers().get("server-timing").and_then(|value| value.to_str().ok());
            let name = serde_json::from_str::<Value>(body).ok().and_then(|message| message.at("params").text("name").map(str::to_owned));
            if let (Some(header), Some(name)) = (header, name) {
                timing(&name, header);
            }
        }
        Ok(response)
    }
}

/// The whole body of an answer, or a refusal when it is longer than `limit`.
async fn read_body(response: Response, limit: usize) -> ClientResult<String> {
    let mut stream = response.bytes_stream();
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(failed_to_send)?;
        if body.len() + chunk.len() > limit {
            return Err(ClientError::other("The server's answer is too large."));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

/// The start of a body, for a message about what went wrong; what is left is not read.
async fn text_of(response: Response) -> String {
    let mut stream = response.bytes_stream();
    let mut body: Vec<u8> = Vec::new();
    while let Some(Ok(chunk)) = stream.next().await {
        let room = MAX_NOTE - body.len();
        body.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if body.len() >= MAX_NOTE {
            break;
        }
    }
    String::from_utf8_lossy(&body).into_owned()
}

fn essence(response: &Response) -> String {
    response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or("").trim().to_lowercase())
        .unwrap_or_default()
}

fn post_failed(status: StatusCode, text: &str) -> ClientError {
    ClientError::http(status.as_u16(), format!("Error POSTing to endpoint: {text}"))
}

/// Pushes what a stream of events says; `watch_id` is the request the stream was opened to answer.
async fn read_events(response: Response, inbox: Inbox, watch_id: Option<Value>, last_event: Arc<Mutex<Option<String>>>, stop: CancellationToken) -> bool {
    let mut parser = Parser::default();
    let mut stream = response.bytes_stream();
    let mut answered = watch_id.is_none();
    loop {
        let chunk = tokio::select! {
            () = stop.cancelled() => return true,
            chunk = stream.next() => chunk,
        };
        let Some(Ok(bytes)) = chunk else { return answered };
        for event in parser.feed(&bytes) {
            if let Some(id) = &event.id {
                *last_event.lock() = Some(id.clone());
            }
            if !(event.name.is_empty() || event.name == "message") || event.data.is_empty() {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(&event.data) else { continue };
            if let Some(watch) = &watch_id
                && message.has("id")
                && !message.has("method")
                && message.at("id") == watch
            {
                answered = true;
            }
            if inbox.send(Inbound::Message(message)).await.is_err() {
                return true;
            }
        }
    }
}

/// Streamable HTTP.
pub struct Http {
    origin: Arc<Origin>,
    inbox: Inbox,
    session: Mutex<Option<String>>,
    version: Mutex<Option<String>>,
    last_event: Arc<Mutex<Option<String>>>,
    stop: CancellationToken,
    /// The streams that answer requests still waited for: each ends when its request does.
    streams: Arc<Mutex<HashMap<String, CancellationToken>>>,
}

impl Http {
    pub fn new(origin: Origin, inbox: Inbox) -> Self {
        Self {
            origin: Arc::new(origin),
            inbox,
            session: Mutex::new(None),
            version: Mutex::new(None),
            last_event: Arc::new(Mutex::new(None)),
            stop: CancellationToken::new(),
            streams: Arc::default(),
        }
    }

    /// A request is no longer waited for: the stream that was to answer it is let go of.
    pub fn forget(&self, id: &Value) {
        if let Some(stream) = self.streams.lock().remove(&id.to_string()) {
            stream.cancel();
        }
    }

    pub fn session(&self) -> Option<String> {
        self.session.lock().clone()
    }

    pub fn set_version(&self, version: &str) {
        *self.version.lock() = Some(version.to_owned());
    }

    fn common(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if let Some(session) = self.session() {
            out.push(("mcp-session-id".to_owned(), session));
        }
        if let Some(version) = self.version.lock().clone() {
            out.push(("mcp-protocol-version".to_owned(), version));
        }
        out
    }

    /// Sends one message; the answer arrives through the inbox. `extra` are the headers a call adds (`Mcp-Param-*`).
    pub async fn send(&self, message: &Value, extra: &[(String, String)]) -> ClientResult<()> {
        if self.stop.is_cancelled() {
            return Err(ClientError::not_connected());
        }
        let handshake = message.text("method") == Some("initialize");
        let mut headers = self.common();
        if handshake {
            headers.retain(|(name, _)| name != "mcp-session-id");
        }
        for (name, value) in super::wire::body_headers(message) {
            headers.retain(|(held, _)| *held != name);
            headers.push((name, value));
        }
        headers.extend(extra.iter().cloned());
        headers.push(("content-type".to_owned(), "application/json".to_owned()));
        headers.push(("accept".to_owned(), "application/json, text/event-stream".to_owned()));
        let body = message.to_string();
        let response = tokio::select! {
            () = self.stop.cancelled() => return Err(ClientError::not_connected()),
            response = self.origin.fetch(Method::POST, &self.origin.url, &headers, Some(&body)) => response?,
        };
        let status = response.status();
        if handshake && status.is_success() {
            *self.session.lock() =
                response.headers().get("mcp-session-id").and_then(|value| value.to_str().ok()).filter(|value| !value.is_empty()).map(str::to_owned);
        }
        if !status.is_success() {
            let text = text_of(response).await;
            if status == StatusCode::BAD_REQUEST
                && message.at("params").at("_meta").has(super::wire::PROTOCOL_KEY)
                && let Ok(parsed) = serde_json::from_str::<Value>(&text)
                && parsed.has("error")
                && parsed.at("id") == message.at("id")
            {
                let _ = self.inbox.send(Inbound::Message(parsed)).await;
                return Ok(());
            }
            return Err(post_failed(status, &text));
        }
        if status == StatusCode::ACCEPTED {
            let _ = text_of(response).await;
            if message.text("method") == Some("notifications/initialized") {
                self.start_stream();
            }
            return Ok(());
        }
        if !(message.has("method") && message.has("id")) {
            let _ = text_of(response).await;
            return Ok(());
        }
        match essence(&response).as_str() {
            "text/event-stream" => {
                let id = message.at("id").clone();
                let name = id.to_string();
                let token = self.stop.child_token();
                self.streams.lock().insert(name.clone(), token.clone());
                let transport = self.clone_parts(token.clone());
                let streams = self.streams.clone();
                tokio::spawn(async move {
                    let answered = read_events(response, transport.inbox.clone(), Some(id.clone()), transport.last_event.clone(), token.clone()).await;
                    if !answered && !token.is_cancelled() {
                        transport.resume_or_fail(id).await;
                    }
                    streams.lock().remove(&name);
                });
                Ok(())
            }
            "application/json" => {
                let text = read_body(response, self.origin.max_body).await?;
                let parsed: Value = serde_json::from_str(&text).map_err(|error| ClientError::other(error.to_string()))?;
                match parsed {
                    Value::Array(items) => {
                        for item in items {
                            let _ = self.inbox.send(Inbound::Message(item)).await;
                        }
                    }
                    other => {
                        let _ = self.inbox.send(Inbound::Message(other)).await;
                    }
                }
                Ok(())
            }
            other => Err(ClientError::other(format!("Unexpected content type: {other}"))),
        }
    }

    fn clone_parts(&self, stop: CancellationToken) -> Arc<Resume> {
        Arc::new(Resume { origin: self.origin.clone(), inbox: self.inbox.clone(), last_event: self.last_event.clone(), stop, common: self.common() })
    }

    /// The stream the server sends its own notices on (not answers), opened once the handshake is done. A server
    /// without one answers 405. It reconnects a couple of times with the last event's id when it drops.
    fn start_stream(&self) {
        let transport = self.clone_parts(self.stop.clone());
        tokio::spawn(async move {
            let mut attempt = 0u32;
            let mut resume = false;
            loop {
                let mut headers = transport.common.clone();
                headers.push(("accept".to_owned(), "text/event-stream".to_owned()));
                let last = transport.last_event.lock().clone();
                if let (true, Some(last)) = (resume, last) {
                    headers.push(("last-event-id".to_owned(), last));
                }
                let response = tokio::select! {
                    () = transport.stop.cancelled() => return,
                    response = transport.origin.fetch(Method::GET, &transport.origin.url, &headers, None) => response,
                };
                match response {
                    Ok(response) if response.status().is_success() && essence(&response) == "text/event-stream" => {
                        attempt = 0;
                        read_events(response, transport.inbox.clone(), None, transport.last_event.clone(), transport.stop.clone()).await;
                    }
                    Ok(_) | Err(_) if attempt >= RECONNECT_RETRIES => return,
                    Ok(response) if response.status() == StatusCode::METHOD_NOT_ALLOWED => return,
                    _ => {}
                }
                if transport.stop.is_cancelled() || attempt >= RECONNECT_RETRIES {
                    return;
                }
                let delay = (RECONNECT_INITIAL_MS as f64 * 1.5f64.powi(attempt as i32)).min(RECONNECT_MAX_MS as f64) as u64;
                attempt += 1;
                resume = true;
                tokio::select! {
                    () = transport.stop.cancelled() => return,
                    () = tokio::time::sleep(Duration::from_millis(delay)) => {}
                }
            }
        });
    }

    /// Ends the session at the server (`DELETE`); a server that doesn't allow it (405) is left as it is.
    pub async fn terminate(&self) {
        let Some(session) = self.session() else { return };
        let mut headers = self.common();
        headers.retain(|(name, _)| name != "mcp-session-id");
        headers.push(("mcp-session-id".to_owned(), session));
        let _ = tokio::time::timeout(Duration::from_millis(TERMINATE_MS), self.origin.fetch(Method::DELETE, &self.origin.url, &headers, None)).await;
    }

    pub fn close(&self) {
        self.stop.cancel();
        let _ = self.inbox.try_send(Inbound::Closed);
    }
}

/// What a stream that ended early needs to try again.
struct Resume {
    origin: Arc<Origin>,
    inbox: Inbox,
    last_event: Arc<Mutex<Option<String>>>,
    stop: CancellationToken,
    common: Vec<(String, String)>,
}

impl Resume {
    /// A request's stream ended without its answer: asks for the rest from the last event on (when the server gave
    /// ids), else says the connection closed.
    async fn resume_or_fail(&self, id: Value) {
        for attempt in 0..RECONNECT_RETRIES {
            let Some(last) = self.last_event.lock().clone() else { break };
            let delay = (RECONNECT_INITIAL_MS as f64 * 1.5f64.powi(attempt as i32)).min(RECONNECT_MAX_MS as f64) as u64;
            tokio::select! {
                () = self.stop.cancelled() => return,
                () = tokio::time::sleep(Duration::from_millis(delay)) => {}
            }
            let mut headers = self.common.clone();
            headers.push(("accept".to_owned(), "text/event-stream".to_owned()));
            headers.push(("last-event-id".to_owned(), last));
            let fetched = tokio::select! {
                () = self.stop.cancelled() => return,
                fetched = self.origin.fetch(Method::GET, &self.origin.url, &headers, None) => fetched,
            };
            if let Ok(response) = fetched
                && response.status().is_success()
                && essence(&response) == "text/event-stream"
                && read_events(response, self.inbox.clone(), Some(id.clone()), self.last_event.clone(), self.stop.clone()).await
            {
                return;
            }
        }
        let _ = self.inbox.send(Inbound::Failed(id, ClientError::closed())).await;
    }
}

/// The older SSE transport.
pub struct Sse {
    origin: Arc<Origin>,
    inbox: Inbox,
    endpoint: watch::Sender<Option<url::Url>>,
    stop: CancellationToken,
}

impl Sse {
    /// Opens the stream. Its first event names where messages are posted; `ready` waits for it.
    pub fn open(origin: Origin, inbox: Inbox) -> Self {
        let origin = Arc::new(origin);
        let (endpoint, _) = watch::channel(None);
        let stop = CancellationToken::new();
        let this = Self { origin: origin.clone(), inbox: inbox.clone(), endpoint: endpoint.clone(), stop: stop.clone() };
        tokio::spawn(async move {
            let headers = vec![("accept".to_owned(), "text/event-stream".to_owned())];
            let response = tokio::select! {
                () = stop.cancelled() => return,
                response = origin.fetch(Method::GET, &origin.url, &headers, None) => response,
            };
            let response = match response {
                Ok(response) if response.status().is_success() => response,
                Ok(response) => {
                    let _ = inbox
                        .send(Inbound::Failed(
                            Value::Null,
                            ClientError::http(response.status().as_u16(), format!("SSE error: Non-200 status code ({})", response.status().as_u16())),
                        ))
                        .await;
                    return;
                }
                Err(error) => {
                    let _ = inbox.send(Inbound::Failed(Value::Null, error)).await;
                    return;
                }
            };
            let mut parser = Parser::default();
            let mut stream = response.bytes_stream();
            loop {
                let chunk = tokio::select! {
                    () = stop.cancelled() => return,
                    chunk = stream.next() => chunk,
                };
                let Some(Ok(bytes)) = chunk else { break };
                for event in parser.feed(&bytes) {
                    match event.name.as_str() {
                        "endpoint" => match origin.url.join(&event.data) {
                            Ok(url) if url.origin() == origin.url.origin() => {
                                endpoint.send_replace(Some(url));
                            }
                            Ok(url) => {
                                let _ = inbox
                                    .send(Inbound::Failed(
                                        Value::Null,
                                        ClientError::other(format!("Endpoint origin does not match connection origin: {}", url.origin().ascii_serialization())),
                                    ))
                                    .await;
                                return;
                            }
                            Err(_) => {}
                        },
                        "message" | "" if !event.data.is_empty() => {
                            if let Ok(message) = serde_json::from_str::<Value>(&event.data)
                                && inbox.send(Inbound::Message(message)).await.is_err()
                            {
                                return;
                            }
                        }
                        _ => {}
                    }
                }
            }
            let _ = inbox.send(Inbound::Closed).await;
        });
        this
    }

    /// Waits for the endpoint event (the connection bounds this by its own timeout).
    pub async fn ready(&self) -> ClientResult<()> {
        let mut seen = self.endpoint.subscribe();
        loop {
            if seen.borrow().is_some() {
                return Ok(());
            }
            tokio::select! {
                () = self.stop.cancelled() => return Err(ClientError::not_connected()),
                changed = seen.changed() => if changed.is_err() { return Err(ClientError::closed()) },
            }
        }
    }

    pub async fn send(&self, message: &Value) -> ClientResult<()> {
        let Some(url) = self.endpoint.borrow().clone() else { return Err(ClientError::not_connected()) };
        let headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        let response = self.origin.fetch(Method::POST, &url, &headers, Some(&message.to_string())).await?;
        let status = response.status();
        if !status.is_success() {
            let text = text_of(response).await;
            return Err(ClientError::http(status.as_u16(), format!("Error POSTing to endpoint (HTTP {}): {text}", status.as_u16())));
        }
        let _ = text_of(response).await;
        Ok(())
    }

    pub fn close(&self) {
        self.stop.cancel();
        let _ = self.inbox.try_send(Inbound::Closed);
    }
}
