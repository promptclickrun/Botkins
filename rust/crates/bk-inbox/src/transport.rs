//! The HTTP listener outside agents reach the Inbox through, on the address the person's settings
//! name (the host only starts it when they switched it on). Follows
//! `external-agents/transport.mjs`: the same routes, limits, headers and errors.
//!
//! Order of the checks, which a caller can see: a request with an `Origin` header is refused (a
//! browser page must not call it); an unknown route is 404; a token that is not valid is 401; a POST
//! needs a JSON content type, and a body no larger than the limit; then the route runs.

use std::{future::Future, io, net::SocketAddr, pin::Pin, sync::Arc, time::Duration};

use bk_base::{Map, Value, js, json};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, Request, Response, header};
use http_body_util::{BodyExt, Full, combinators::UnsyncBoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use tokio::{net::TcpListener, sync::oneshot};
use tokio_util::sync::CancellationToken;

use crate::{
    a2a,
    a2a_client::start_peers,
    a2a_peer::{PeerProfile, configured_peers},
    api,
    api::{Bots, Scoped},
    contract::{self, INBOX_VERSION, is_uuid},
    fault::{Done, Fault},
    mcp,
    notifications::Notifications,
    principals::Principals,
    reply::{Answer, Call},
    service::InboxService,
    util::js_number,
    webhook_delivery::{Target, WebhookDelivery, destinations},
};

const DISCOVERY: &str = "/.well-known/botkins-external";
const ENROLL: &str = "/v1/enroll";
const MCP: &str = "/mcp";
/// The largest body of an enrollment.
const ENROLL_LIMIT: usize = 16384;
/// The largest body of any other request.
const BODY_LIMIT: usize = 36 * 1024 * 1024;
const HEADERS_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

type Body = UnsyncBoxBody<Bytes, io::Error>;

/// Order plans an agent may list and run (the payments feature plugs in here).
pub trait Purchases: Send + Sync {
    /// The plans the caller may run.
    fn list(&self, api: &Scoped) -> Done<Value>;
    /// Runs one plan as the caller. Any failure is told to the agent as one refusal.
    fn run(&self, id: &str, api: Scoped) -> Pin<Box<dyn Future<Output = Result<Value, ()>> + Send>>;
}

/// What the listener needs.
pub struct ListenOptions {
    /// Where to listen. The host uses the loopback address and the port of its settings; port 0 picks one.
    pub address: SocketAddr,
    pub principals: Arc<Principals>,
    pub service: Arc<InboxService>,
    /// The bots of this host: `(id, name)`.
    pub bots: Bots,
    /// Order plans, when the host has them.
    pub purchases: Option<Arc<dyn Purchases>>,
    /// Added to the `extensions` of the discovery document, before `notifications`.
    pub extensions: Map,
    /// Where webhooks go; the operator's setting (`BOTKINS_EXTERNAL_WEBHOOKS`) by default.
    pub webhooks: Option<std::collections::HashMap<String, Target>>,
    /// The client webhooks are sent with; one that only reaches public addresses by default.
    pub client: Option<reqwest::Client>,
    /// The data folder, where the journal of the peer connections is kept.
    pub dir: std::path::PathBuf,
    /// The A2A peers to ask; the person's private peers file (`BOTKINS_A2A_PEERS_FILE`) by default.
    pub peers: Option<Vec<PeerProfile>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Route {
    Bots,
    Read,
    Available,
    Get,
    Upload,
    Attachment,
    Mutate,
    Mcp,
    Card,
    A2a,
    Subscribe,
    Unsubscribe,
    Plans,
    Execute,
}

struct State {
    principals: Arc<Principals>,
    service: Arc<InboxService>,
    bots: Bots,
    purchases: Option<Arc<dyn Purchases>>,
    notifications: Arc<Notifications>,
    discovery: Value,
    signal: CancellationToken,
    port: u16,
}

/// A running listener.
pub struct Listener {
    port: u16,
    signal: CancellationToken,
    notifications: Arc<Notifications>,
    done: Mutex<Option<oneshot::Receiver<()>>>,
}

impl Listener {
    /// The port it listens on.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Whether it still accepts connections.
    pub fn active(&self) -> bool {
        !self.signal.is_cancelled()
    }

    /// `{ streams, observed }` for a principal.
    pub fn stream_status(&self, principal_id: &str) -> Value {
        self.notifications.stream_status(principal_id)
    }

    /// Stops listening and drops every connection.
    pub async fn close(&self) {
        self.signal.cancel();
        let done = self.done.lock().take();
        if let Some(done) = done {
            let _ = done.await;
        }
    }
}

fn status_of(code: &str) -> u16 {
    match code {
        "FORBIDDEN" => 403,
        "NOT_FOUND" => 404,
        "INVALID_INPUT" | "UNSUPPORTED_VERSION" => 400,
        "UNAVAILABLE" => 503,
        "INTERNAL" => 500,
        _ => 409,
    }
}

fn response(status: u16, content_type: Option<&str>, extra: &[(&'static str, String)], body: Body) -> Response<Body> {
    let mut builder = Response::builder().status(status).header(header::CACHE_CONTROL, "no-store");
    if let Some(kind) = content_type {
        builder = builder.header(header::CONTENT_TYPE, kind);
    }
    for (name, value) in extra {
        builder = builder.header(*name, value.as_str());
    }
    builder.body(body).unwrap_or_else(|_| Response::new(empty()))
}

fn empty() -> Body {
    Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()
}

fn json_response(status: u16, value: &Value, extra: &[(&'static str, String)]) -> Response<Body> {
    let text = serde_json::to_string(&fix_numbers(value)).unwrap_or_else(|_| "null".into());
    response(status, Some("application/json"), extra, Full::new(Bytes::from(text)).map_err(|never| match never {}).boxed_unsync())
}

/// Whole numbers print as JavaScript prints them (`1`, not `1.0`).
fn fix_numbers(value: &Value) -> Value {
    match value {
        Value::Number(_) => js_number(value),
        Value::Array(list) => Value::Array(list.iter().map(fix_numbers).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), fix_numbers(item))).collect()),
        other => other.clone(),
    }
}

fn refuse(status: u16, code: &str, extra: &[(&'static str, String)]) -> Response<Body> {
    json_response(status, &json!({"error": {"code": code, "retryable": false}}), extra)
}

fn failed(fault: &Fault) -> Response<Body> {
    let (code, _) = api::failure(fault);
    json_response(status_of(code), &api::failure_body(fault), &[])
}

/// What a header holds, read as Node reads it: one byte, one character.
fn latin1(value: &HeaderValue) -> String {
    value.as_bytes().iter().map(|byte| char::from(*byte)).collect()
}

/// `/^Bearer (\S+)$/i`.
fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = latin1(headers.get(header::AUTHORIZATION)?);
    let (word, token) = value.split_at_checked(7)?;
    if !word.eq_ignore_ascii_case("bearer ") || token.is_empty() || token.chars().any(js::is_space) {
        return None;
    }
    Some(token.to_owned())
}

/// `/^application\/json(?:;|$)/i`.
fn json_type(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(header::CONTENT_TYPE) else { return false };
    let value = latin1(value).to_ascii_lowercase();
    value == "application/json" || value.starts_with("application/json;")
}

fn route_of(method: &Method, url: &str, purchases: bool, hooks: bool) -> Option<Route> {
    Some(match (method.as_str(), url) {
        ("POST", "/v1/inbox/bots") => Route::Bots,
        ("POST", "/v1/inbox/read") => Route::Read,
        ("POST", "/v1/inbox/available") => Route::Available,
        ("POST", "/v1/inbox/get") => Route::Get,
        ("POST", "/v1/inbox/upload") => Route::Upload,
        ("POST", "/v1/inbox/attachment") => Route::Attachment,
        ("POST", "/v1/inbox/mutate") => Route::Mutate,
        ("POST", "/v1/purchases/plans") if purchases => Route::Plans,
        ("POST", "/v1/purchases/execute") if purchases => Route::Execute,
        ("POST", MCP) => Route::Mcp,
        ("GET", "/.well-known/agent-card.json") => Route::Card,
        ("POST", "/a2a") => Route::A2a,
        ("POST", crate::notifications::SUBSCRIBE) => Route::Subscribe,
        ("POST", crate::notifications::UNSUBSCRIBE) if hooks => Route::Unsubscribe,
        _ => return None,
    })
}

/// Reads a body up to the limit; none when it is larger.
async fn read_body(body: Incoming, limit: usize) -> Result<Option<Vec<u8>>, hyper::Error> {
    let mut body = body;
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame?.into_data() {
            if bytes.len() + data.len() > limit {
                return Ok(None);
            }
            bytes.extend_from_slice(&data);
        }
    }
    Ok(Some(bytes))
}

fn answer(done: Done<Answer>) -> Response<Body> {
    match done {
        Ok(Answer::Json { status, body, headers }) => json_response(status, &body, &headers),
        Ok(Answer::Empty(status)) => response(status, None, &[], empty()),
        Ok(Answer::Stream(stream)) => {
            let extra = [("x-accel-buffering", "no".to_owned())];
            response(200, Some("text/event-stream"), &extra, stream.boxed_unsync())
        }
        Err(fault) => failed(&fault),
    }
}

impl State {
    fn scoped(&self, caller: crate::principals::Caller) -> Scoped {
        Scoped::new(caller, self.principals.clone(), self.service.external.clone(), self.service.host.clone(), self.bots.clone())
    }

    async fn handle(&self, request: Request<Incoming>) -> Response<Body> {
        let (parts, body) = request.into_parts();
        if parts.headers.contains_key(header::ORIGIN) {
            return refuse(403, "FORBIDDEN", &[]);
        }
        let url = if parts.uri.scheme().is_some() {
            parts.uri.to_string()
        } else {
            parts.uri.path_and_query().map_or_else(|| parts.uri.path().to_owned(), |path| path.as_str().to_owned())
        };
        if parts.method == Method::GET && url == DISCOVERY {
            let mut map = Map::new();
            map.insert("version".into(), json!(INBOX_VERSION));
            map.insert("enroll".into(), json!(ENROLL));
            map.insert("inbox".into(), json!("/v1/inbox"));
            map.insert("mcp".into(), json!(MCP));
            map.insert("extensions".into(), self.discovery.clone());
            return json_response(200, &Value::Object(map), &[]);
        }
        let enroll = parts.method == Method::POST && url == ENROLL;
        let route = route_of(&parts.method, &url, self.purchases.is_some(), self.notifications.has_webhooks());
        if route.is_none() && !enroll {
            if url == MCP {
                return refuse(405, "METHOD_NOT_ALLOWED", &[("allow", "POST".to_owned())]);
            }
            return refuse(404, "NOT_FOUND", &[]);
        }
        let mut caller = None;
        if !enroll {
            let token = bearer(&parts.headers);
            match self.principals.authenticate(token.as_deref()) {
                Ok(Ok(found)) => caller = Some(found),
                Ok(Err(_)) => return refuse(401, "UNAUTHENTICATED", &[("www-authenticate", "Bearer realm=\"Botkins Inbox\"".to_owned())]),
                Err(fault) => return failed(&fault),
            }
        }
        let mut value = Value::Null;
        if parts.method == Method::POST {
            if !json_type(&parts.headers) {
                return refuse(415, "INVALID_INPUT", &[]);
            }
            let limit = if enroll { ENROLL_LIMIT } else { BODY_LIMIT };
            let bytes = match tokio::time::timeout(REQUEST_TIMEOUT, read_body(body, limit)).await {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => return refuse(413, "INVALID_INPUT", &[("connection", "close".to_owned())]),
                Ok(Err(_)) => return response(400, None, &[("connection", "close".to_owned())], empty()),
                Err(_) => return response(408, None, &[("connection", "close".to_owned())], empty()),
            };
            match serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) {
                Ok(parsed) => value = parsed,
                Err(_) if matches!(route, Some(Route::Mcp | Route::A2a)) => return json_response(400, &mcp::parse_error(), &[]),
                Err(_) => return refuse(400, "INVALID_INPUT", &[]),
            }
        }
        if self.signal.is_cancelled() {
            return response(503, None, &[], empty());
        }
        if enroll {
            return self.enroll(&value);
        }
        let (Some(route), Some(caller)) = (route, caller) else { return refuse(404, "NOT_FOUND", &[]) };
        let call = Call { api: self.scoped(caller), body: value, headers: parts.headers, local_port: self.port, signal: self.signal.clone() };
        answer(self.run(route, call).await)
    }

    fn enroll(&self, body: &Value) -> Response<Body> {
        let outcome = (|| -> Done<Option<Value>> {
            let valid = body.as_object().filter(|map| map.keys().all(|key| key == "code" || key == "profile"));
            let code = valid.and_then(|map| map.get("code")).and_then(Value::as_str).filter(|code| (1..=256).contains(&js::len(code)));
            let profile =
                valid.and_then(|map| map.get("profile")).filter(|profile| profile.as_object().is_some_and(|map| map.get("name").is_some_and(Value::is_string)));
            let (Some(code), Some(profile)) = (code, profile) else { return Err(contract::invalid()) };
            Ok(self.principals.enroll(&json!(code), profile)?.ok().map(|issued| {
                let mut result = Map::new();
                result.insert("ok".into(), json!(true));
                if let Value::Object(fields) = issued.to_value() {
                    result.extend(fields);
                }
                Value::Object(result)
            }))
        })();
        match outcome {
            Ok(Some(result)) => json_response(200, &result, &[]),
            Ok(None) => refuse(403, "INVITATION_CLOSED", &[]),
            Err(fault) => failed(&fault),
        }
    }

    async fn run(&self, route: Route, call: Call) -> Done<Answer> {
        let (api, body) = (&call.api, &call.body);
        let value = |result: Done<Value>| result.map(Answer::json);
        match route {
            Route::Bots => value(api::invoke(api, "bots", body)),
            Route::Read => value(api::invoke(api, "read", body)),
            Route::Available => value(api::invoke(api, "available", body)),
            Route::Get => value(api::invoke(api, "get", body)),
            Route::Upload => value(api::invoke(api, "upload", body)),
            Route::Attachment => value(api::invoke(api, "attachment", body)),
            Route::Mutate => {
                let (bot, command) = contract::loose_bot(body)?;
                value(api::Calls::mutate(api, &bot, &command))
            }
            Route::Mcp => {
                let version = call.headers.get("mcp-protocol-version").map(latin1);
                let reply = mcp::handle(api, body, version.as_deref());
                Ok(match reply.body {
                    Some(body) => Answer::Json { status: reply.status, body, headers: Vec::new() },
                    None => Answer::Empty(reply.status),
                })
            }
            Route::Card => a2a::agent_card(call),
            Route::A2a => a2a::handle(call).await,
            Route::Subscribe => self.notifications.subscribe(call),
            Route::Unsubscribe => self.notifications.unsubscribe(&call),
            Route::Plans => {
                if !body.as_object().is_some_and(Map::is_empty) {
                    return Err(contract::invalid());
                }
                let purchases = self.purchases.as_ref().ok_or_else(contract::invalid)?;
                value(purchases.list(api))
            }
            Route::Execute => {
                let id = body.as_object().filter(|map| map.len() == 1).and_then(|map| map.get("id")).and_then(Value::as_str).filter(|id| is_uuid(id));
                let (Some(id), Some(purchases)) = (id, self.purchases.as_ref()) else { return Err(contract::invalid()) };
                let run = purchases.run(id, api.clone()).await;
                run.map(Answer::json).map_err(|()| Fault::inbox("FORBIDDEN", "This order plan is unavailable."))
            }
        }
    }
}

async fn serve(stream: tokio::net::TcpStream, state: Arc<State>, signal: CancellationToken) {
    let service = service_fn(move |request: Request<Incoming>| {
        let state = state.clone();
        async move { Ok::<_, std::convert::Infallible>(state.handle(request).await) }
    });
    let connection = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(HEADERS_TIMEOUT).serve_connection(TokioIo::new(stream), service);
    tokio::select! {
        _ = connection => {}
        () = signal.cancelled() => {}
    }
}

/// Starts listening. Fails when the address is taken; a busy port must not stop the app, so the
/// caller reports it and goes on.
pub async fn listen(options: ListenOptions) -> Done<Listener> {
    let ListenOptions { address, principals, service, bots, purchases, extensions, webhooks, client, dir, peers } = options;
    let listener = TcpListener::bind(address).await.map_err(|error| Fault::Internal(format!("Cannot listen: {error}")))?;
    let port = listener.local_addr().map_err(|error| Fault::Internal(error.to_string()))?.port();
    let signal = CancellationToken::new();
    let targets = webhooks.unwrap_or_else(|| destinations(std::env::var("BOTKINS_EXTERNAL_WEBHOOKS").ok().as_deref()));
    let client = client.unwrap_or_else(|| crate::net::public_client(crate::net::system_lookup(), false, Duration::from_secs(5)));
    let hooks = Arc::new(WebhookDelivery::new(service.host.clone(), targets, client, signal.clone()));
    let notifications = Arc::new(Notifications::new(service.host.clone(), hooks, signal.clone()));
    let mut discovery = extensions;
    discovery.insert("notifications".into(), notifications.discovery());
    let state = Arc::new(State {
        principals,
        service,
        bots,
        purchases,
        notifications: notifications.clone(),
        discovery: Value::Object(discovery),
        signal: signal.clone(),
        port,
    });
    if let Err(error) = notifications.start() {
        signal.cancel();
        return Err(error);
    }
    let configured = match peers {
        Some(peers) => Ok(peers),
        None => configured_peers(),
    };
    match configured {
        Ok(peers) => {
            let authenticate = |token: &str| match state.principals.authenticate(Some(token)) {
                Ok(Ok(caller)) => Ok(state.scoped(caller)),
                Ok(Err(_)) => Err(Fault::Internal("Unknown A2A principal.".into())),
                Err(fault) => Err(fault),
            };
            if let Err(fault) = start_peers(&dir, &peers, authenticate, &signal) {
                tracing::error!(code = fault.code().unwrap_or("Check the private peer configuration."), "A2A peers unavailable");
            }
        }
        Err(message) => tracing::error!(code = message.as_str(), "A2A peers unavailable"),
    }
    let (finished, done) = oneshot::channel();
    let accepting = (state.clone(), signal.clone());
    tokio::spawn(async move {
        let (state, signal) = accepting;
        loop {
            tokio::select! {
                () = signal.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else {
                        // Out of files for a moment: it would be tried again at once, over and over.
                        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                        continue;
                    };
                    tokio::spawn(serve(stream, state.clone(), signal.clone()));
                }
            }
        }
        drop(listener);
        let _ = finished.send(());
    });
    Ok(Listener { port, signal, notifications, done: Mutex::new(Some(done)) })
}
