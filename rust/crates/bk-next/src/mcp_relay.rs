//! The sign-in relay: a loopback address in front of an MCP server whose sign-in renews.
//!
//! The engine keeps its HTTP connection and its config warm, so it can't be given a token that
//! expires. It is given an address on this relay instead, and every request asks an open session
//! for a current token (`providers/shared/direct-mcp-oauth.mjs`). A call that fails sign-in is
//! answered as a tool result with `isError`, never as an HTTP 401 or a closed socket: either would
//! make the engine's client sign in on its own and replay a call that may already have taken effect.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderName, HeaderValue, Method, StatusCode, header},
    response::Response,
};
use futures_util::{StreamExt, future::BoxFuture};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    host::lock,
    jsre::js_re,
    session::Session,
};

/// The request headers of an MCP exchange that reach the server.
const MCP_HEADERS: [&str; 5] = ["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id"];
/// The most a request or a held reply may carry.
const MAX_BODY: usize = 8_000_000;
/// Requests an MCP client may make before it has a tool to call, on a route that isn't passthrough.
const PASSIVE_REQUESTS: [&str; 6] = ["initialize", "ping", "tools/list", "resources/list", "resources/templates/list", "prompts/list"];
const SIGN_IN: &str = "This MCP tool needs sign-in. Use the tool's sign-in controls, not the chat.";
const REJECTED: &str = "The MCP server rejected this call's sign-in. The call was not replayed. Check whether it took effect before trying again.";
const FAILED: &str = "The MCP request failed. The call was not replayed. Check whether it took effect before trying again.";
const NOT_APPROVED: &str = "This MCP tool call was not approved for this turn.";

/// A token for the server: what the person's sign-in gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub access_token: String,
    pub token_type: Option<String>,
}

impl Token {
    /// Reads the `{accessToken, tokenType}` the workspace answers with. No access token is no token.
    pub fn from_value(value: &Value) -> Option<Self> {
        let access_token = value.get("accessToken").and_then(Value::as_str).filter(|token| !token.is_empty())?;
        let token_type = value.get("tokenType").and_then(Value::as_str).filter(|kind| !kind.is_empty()).map(str::to_owned);
        Some(Self { access_token: access_token.to_owned(), token_type })
    }
}

/// Asks for a token: the reason (`initial`, `reauth` or `upscope`) and the token the server turned down.
pub type Auth = Arc<dyn Fn(String, Option<String>) -> BoxFuture<'static, Option<Token>> + Send + Sync>;
/// Takes the say-so for one tool call. A token cancelled to stop the call; `None` refuses it.
pub type Grant = Arc<dyn Fn(&Value, &Value) -> Option<CancellationToken> + Send + Sync>;

/// Asks for a token for a projected server: `{ server, serverId, url, reason, rejectedAccessToken? }`.
pub type ProjectAuth = Arc<dyn Fn(Value) -> BoxFuture<'static, Option<Token>> + Send + Sync>;
/// Takes the say-so for one tool call of the named server, as [`Grant`] does.
pub type ProjectGrant = Arc<dyn Fn(&str, &Value, &Value) -> Option<CancellationToken> + Send + Sync>;

/// Whether an HTTP MCP server record has to go through the relay: its sign-in renews, or it has headers
/// of its own that a native client would keep as a snapshot.
pub fn needs_direct_mcp_proxy(config: &Value) -> bool {
    let Some(config) = config.as_object() else { return false };
    if config.get("type").and_then(Value::as_str) == Some("sse") || !config.get("url").is_some_and(bk_base::json::truthy) {
        return false;
    }
    if config.get("oauthId").is_some_and(bk_base::json::truthy) {
        return true;
    }
    config.get("headers").and_then(Value::as_object).is_some_and(|headers| !headers.is_empty())
}

/// What a standing route forwards to and how it asks.
pub struct RouteConfig {
    pub url: String,
    pub headers: Option<Map<String, Value>>,
    pub auth: Option<Auth>,
    pub take_grant: Option<Grant>,
    /// Forward every message and `DELETE` as sent, not only the calls the relay itself knows.
    pub passthrough: bool,
}

/// What a route asks and sends, which a projection changes without changing the route's address.
struct Shape {
    headers: Option<Map<String, Value>>,
    auth: Option<Auth>,
    take_grant: Option<Grant>,
}

/// One address on the relay.
pub struct Route {
    path: String,
    /// What makes two projections the same route: the address stays with it (`project`).
    key: String,
    url: String,
    shape: Mutex<Shape>,
    passthrough: bool,
    /// The last token the server turned down: it isn't offered again until it changes.
    rejected: Mutex<Option<String>>,
    /// The address the engine is given.
    pub local: String,
}

/// The loopback server and its routes.
pub struct Relay {
    port: u16,
    routes: Mutex<HashMap<String, Arc<Route>>>,
    client: reqwest::Client,
    closed: CancellationToken,
}

impl Route {
    fn headers(&self) -> Option<Map<String, Value>> {
        lock(&self.shape).headers.clone()
    }

    fn auth(&self) -> Option<Auth> {
        lock(&self.shape).auth.clone()
    }

    fn take_grant(&self) -> Option<Grant> {
        lock(&self.shape).take_grant.clone()
    }
}

impl Relay {
    /// Starts listening on a free loopback port.
    pub async fn listen() -> Outcome<Arc<Self>> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|error| Failure::new(format!("The MCP relay couldn't start: {error}")))?;
        let port = listener.local_addr().map_err(|error| Failure::new(format!("The MCP relay couldn't start: {error}")))?.port();
        // A 3xx from the server is an error, as the call must not be sent again somewhere else.
        let client = bk_trust::client()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| Failure::new(format!("The MCP relay couldn't start: {error}")))?;
        let relay = Arc::new(Self { port, routes: Mutex::new(HashMap::new()), client, closed: CancellationToken::new() });
        let app = Router::new().fallback(handle).with_state(relay.clone());
        let stop = relay.closed.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).with_graceful_shutdown(stop.cancelled_owned()).await;
        });
        Ok(relay)
    }

    /// Adds a standing route, until the relay closes.
    pub fn route(&self, config: RouteConfig) -> Outcome<Arc<Route>> {
        let path = format!("/mcp/{}", random_hex()?);
        let local = format!("http://127.0.0.1:{}{path}", self.port);
        let route = Arc::new(Route {
            path: path.clone(),
            key: path.clone(),
            url: config.url,
            shape: Mutex::new(Shape { headers: config.headers, auth: config.auth, take_grant: config.take_grant }),
            passthrough: config.passthrough,
            rejected: Mutex::new(None),
            local,
        });
        lock(&self.routes).insert(path, route.clone());
        Ok(route)
    }

    /// The config an engine is given for each server that has to go through the relay (`project`): an address
    /// that asks `auth` for a token on every request, or adds the server's own headers. A server that
    /// needs neither is left as it is. A server that is the same as in the last projection keeps its address
    /// (and the token it refused), and every route of an earlier projection that is not in this one goes.
    pub fn project(&self, servers: &[(String, Value)], auth: ProjectAuth, take_grant: ProjectGrant) -> Outcome<Map<String, Value>> {
        let mut out = Map::new();
        let mut routes = lock(&self.routes);
        let old: HashMap<String, Arc<Route>> = routes.values().map(|route| (route.key.clone(), route.clone())).collect();
        routes.clear();
        for (name, config) in servers {
            if !needs_direct_mcp_proxy(config) {
                out.insert(name.clone(), config.clone());
                continue;
            }
            let mut native = config.as_object().cloned().unwrap_or_default();
            let oauth_id = native.remove("oauthId").unwrap_or(Value::Null);
            let url = native.remove("url").unwrap_or(Value::Null);
            let headers = native.remove("headers").and_then(|headers| headers.as_object().cloned());
            let oauth_id = if oauth_id.is_null() { Value::Null } else { oauth_id };
            let key = json!([name, oauth_id, url, headers]).to_string();
            let route = match old.get(&key) {
                Some(route) => route.clone(),
                None => {
                    let path = format!("/mcp/{}", random_hex()?);
                    Arc::new(Route {
                        path: path.clone(),
                        key: key.clone(),
                        url: url.as_str().unwrap_or_default().to_owned(),
                        shape: Mutex::new(Shape { headers: None, auth: None, take_grant: None }),
                        passthrough: false,
                        rejected: Mutex::new(None),
                        local: format!("http://127.0.0.1:{}{path}", self.port),
                    })
                }
            };
            {
                let mut shape = lock(&route.shape);
                shape.headers = headers;
                shape.auth = bk_base::json::truthy(&oauth_id).then(|| {
                    let (auth, server, id, url) = (auth.clone(), name.clone(), oauth_id.clone(), url.clone());
                    let ask: Auth = Arc::new(move |reason, rejected| {
                        let mut request = json!({"server": server, "serverId": id, "url": url, "reason": reason});
                        if let Some(rejected) = rejected {
                            request["rejectedAccessToken"] = json!(rejected);
                        }
                        auth(request)
                    });
                    ask
                });
                let (grant, server) = (take_grant.clone(), name.clone());
                shape.take_grant = Some(Arc::new(move |params, id| grant(&server, params, id)));
            }
            routes.insert(route.path.clone(), route.clone());
            native.insert("url".into(), json!(route.local));
            out.insert(name.clone(), Value::Object(native));
        }
        Ok(out)
    }

    /// Ends the relay: its routes go and what is in flight is cut off.
    pub fn close(&self) {
        self.closed.cancel();
        lock(&self.routes).clear();
    }

    fn entry(&self, path: &str) -> Option<Arc<Route>> {
        lock(&self.routes).get(path).cloned()
    }

    fn holds(&self, route: &Arc<Route>) -> bool {
        self.entry(&route.path).is_some_and(|now| Arc::ptr_eq(&now, route))
    }
}

/// 32 random bytes as 64 hex digits: the part of an address nobody can guess.
fn random_hex() -> Outcome<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| Failure::new(format!("Secure randomness is unavailable: {error}")))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn send(status: StatusCode, body: Option<String>) -> Response {
    let mut builder = Response::builder().status(status).header(header::CACHE_CONTROL, "no-store");
    let body = match body {
        Some(text) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(text)
        }
        None => Body::empty(),
    };
    builder.body(body).unwrap_or_default()
}

/// Answers a refused or failed call. A tool call gets a valid tool result, so the native client
/// doesn't sign in or reconnect on its own and send a call that may have side effects again.
fn refused(rpc: Option<&Value>, status: StatusCode, text: &str) -> Response {
    if let Some(rpc) = rpc
        && rpc.get("method").and_then(Value::as_str) == Some("tools/call")
        && rpc.get("id").is_some_and(|id| !id.is_null())
    {
        let reply = json!({"jsonrpc": "2.0", "id": rpc["id"], "result": {"isError": true, "content": [{"type": "text", "text": text}]}});
        return send(StatusCode::OK, Some(reply.to_string()));
    }
    send(status, None)
}

/// A parameter of a `WWW-Authenticate` challenge, as `oauth.mjs` reads it.
fn challenge_param(header: &str, name: &str) -> Option<String> {
    let pattern = format!(r#"(?:^|[\s,]){}\s*=\s*(?:"([^"]*)"|([^\s,]+))"#, regex::escape(name));
    let found = crate::jsre::pattern(&pattern, true).captures(header)?;
    found.get(1).or_else(|| found.get(2)).map(|part| part.as_str().to_owned())
}

/// Whether `id` is a string or a safe integer, as a JSON-RPC id the relay will carry.
fn has_id(id: Option<&Value>) -> bool {
    match id {
        Some(Value::String(_)) => true,
        Some(Value::Number(number)) => {
            number.as_i64().is_some_and(|n| n.unsigned_abs() < (1 << 53))
                || number.as_f64().is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        }
        _ => false,
    }
}

/// The reply to a tool call out of an upstream reply, held until it is whole.
///
/// A partial reply a client may retry is not passed on: the call may already have taken effect.
async fn tool_reply(response: reqwest::Response, id: &Value) -> Option<Value> {
    let mime = response.headers().get(header::CONTENT_TYPE)?.to_str().ok()?.split(';').next()?.trim().to_lowercase();
    let sse = match mime.as_str() {
        "application/json" => false,
        "text/event-stream" => true,
        _ => return None,
    };
    let result = |text: &str| -> Option<Value> {
        let reply: Value = serde_json::from_str(text).ok()?;
        let body = reply.get("result").filter(|result| result.is_object())?;
        (reply.get("jsonrpc").and_then(Value::as_str) == Some("2.0") && reply.get("id") == Some(id))
            .then(|| json!({"jsonrpc": "2.0", "id": id, "result": body}))
    };
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut data: Vec<String> = Vec::new();
    let mut total = 0usize;
    let mut done = false;
    loop {
        match stream.next().await {
            Some(Ok(chunk)) => {
                total += chunk.len();
                if total > MAX_BODY {
                    return None;
                }
                buffer.extend_from_slice(&chunk);
            }
            Some(Err(_)) => return None,
            None => done = true,
        }
        if !sse {
            if done {
                return result(&String::from_utf8_lossy(&buffer));
            }
            continue;
        }
        while let Some(at) = buffer.iter().position(|byte| *byte == b'\r' || *byte == b'\n') {
            // A carriage return at the end may be half of a CRLF still to come.
            if !done && buffer[at] == b'\r' && at == buffer.len() - 1 {
                break;
            }
            let line = String::from_utf8_lossy(&buffer[..at]).into_owned();
            let skip = if buffer[at] == b'\r' && buffer.get(at + 1) == Some(&b'\n') { 2 } else { 1 };
            buffer.drain(..at + skip);
            if line.is_empty() && !data.is_empty() {
                if let Some(reply) = result(&data.join("\n")) {
                    return Some(reply);
                }
                data.clear();
            } else if line == "data" {
                data.push(String::new());
            } else if let Some(rest) = line.strip_prefix("data:") {
                data.push(rest.strip_prefix(' ').unwrap_or(rest).to_owned());
            }
        }
        if done {
            return None;
        }
    }
}

/// The request's headers for the server: the route's own, then the MCP ones the client sent.
fn upstream_headers(route: &Route, request: &axum::http::HeaderMap) -> Option<reqwest::header::HeaderMap> {
    let mut headers = reqwest::header::HeaderMap::new();
    let own = route.headers();
    for (name, value) in own.iter().flatten() {
        let text = match value {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            _ => continue,
        };
        headers.insert(HeaderName::from_bytes(name.as_bytes()).ok()?, HeaderValue::from_str(&text).ok()?);
    }
    for name in MCP_HEADERS {
        if let Some(value) = request.get(name) {
            headers.insert(HeaderName::from_static(name), value.clone());
        }
    }
    Some(headers)
}

async fn handle(State(relay): State<Arc<Relay>>, request: Request) -> Response {
    let path = request.uri().path_and_query().map(|part| part.as_str().to_owned()).unwrap_or_default();
    let Some(route) = relay.entry(&path) else {
        return send(StatusCode::FORBIDDEN, None);
    };
    let headers = request.headers();
    if headers.contains_key(header::ORIGIN) || headers.get(header::HOST).and_then(|host| host.to_str().ok()) != Some(&format!("127.0.0.1:{}", relay.port)) {
        return send(StatusCode::FORBIDDEN, None);
    }
    let method = request.method().clone();
    if !(method == Method::POST || method == Method::GET || (route.passthrough && method == Method::DELETE)) {
        return send(StatusCode::METHOD_NOT_ALLOWED, None);
    }
    let closed = relay.closed.clone();
    tokio::select! {
        response = forward(&relay, &route, request) => response,
        () = closed.cancelled() => send(StatusCode::BAD_GATEWAY, None),
    }
}

/// Checks a POSTed message and, if it may go on, returns what to send.
///
/// `Err` is the answer to give instead. `Ok` holds the body and the call's stop signal, if a grant gave one.
fn admit(route: &Route, rpc: &Value, body: String) -> Result<(String, Option<CancellationToken>), Response> {
    let is_object = rpc.is_object();
    let method = rpc.get("method");
    if rpc.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || !is_object
        || !(method.is_some_and(Value::is_string) || (route.passthrough && rpc.get("id").is_some()))
    {
        return Err(send(StatusCode::BAD_REQUEST, None));
    }
    let id_ok = has_id(rpc.get("id"));
    let method = method.and_then(Value::as_str);
    if method == Some("tools/call") {
        let params = rpc.get("params");
        let arguments = params.and_then(|params| params.get("arguments"));
        let valid =
            id_ok && params.and_then(|params| params.get("name")).is_some_and(Value::is_string) && arguments.is_none_or(|arguments| arguments.is_object());
        if !valid {
            return Err(send(StatusCode::BAD_REQUEST, None));
        }
        let params = params.cloned().unwrap_or(Value::Null);
        let mut stop = None;
        if let Some(grant) = route.take_grant() {
            match grant(&params, &rpc["id"]) {
                Some(token) => stop = Some(token),
                None => return Err(refused(Some(rpc), StatusCode::FORBIDDEN, NOT_APPROVED)),
            }
        }
        // Only what was approved goes on, not extra parameters or another reading of the wire JSON.
        if !route.passthrough {
            let arguments = arguments.cloned().unwrap_or_else(|| json!({}));
            let sent = json!({"jsonrpc": "2.0", "id": rpc["id"], "method": "tools/call", "params": {"name": params["name"], "arguments": arguments}});
            return Ok((sent.to_string(), stop));
        }
        return Ok((body, stop));
    }
    if !route.passthrough {
        let initialized = method == Some("notifications/initialized") && rpc.get("id").is_none();
        if !(initialized || (id_ok && method.is_some_and(|method| PASSIVE_REQUESTS.contains(&method)))) {
            return Err(send(StatusCode::FORBIDDEN, None));
        }
        let mut sent = Map::new();
        sent.insert("jsonrpc".into(), json!("2.0"));
        if let Some(id) = rpc.get("id") {
            sent.insert("id".into(), id.clone());
        }
        sent.insert("method".into(), json!(method));
        if let Some(params) = rpc.get("params") {
            sent.insert("params".into(), params.clone());
        }
        return Ok((Value::Object(sent).to_string(), None));
    }
    Ok((body, None))
}

async fn forward(relay: &Arc<Relay>, route: &Arc<Route>, request: Request) -> Response {
    let method = request.method().clone();
    let (parts, body) = request.into_parts();
    let mut rpc: Option<Value> = None;
    let mut payload: Option<String> = None;
    let mut stop: Option<CancellationToken> = None;
    if method == Method::POST {
        let Ok(bytes) = to_bytes(body, MAX_BODY).await else {
            return send(StatusCode::PAYLOAD_TOO_LARGE, None);
        };
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
            return send(StatusCode::BAD_GATEWAY, None);
        };
        match admit(route, &parsed, text) {
            Ok((sent, signal)) => (payload, stop) = (Some(sent), signal),
            Err(answer) => return answer,
        }
        rpc = Some(parsed);
    }
    let rpc = rpc.as_ref();
    let cancelled = || stop.as_ref().is_some_and(CancellationToken::is_cancelled);
    let Some(mut headers) = upstream_headers(route, &parts.headers) else {
        return refused(rpc, StatusCode::BAD_GATEWAY, FAILED);
    };
    let mut token = None;
    if let Some(auth) = route.auth() {
        let rejected = lock(&route.rejected).clone();
        let mut found = auth("initial".into(), None).await;
        if let (Some(now), Some(old)) = (&found, &rejected)
            && &now.access_token == old
        {
            found = auth("reauth".into(), Some(old.clone())).await;
        }
        if cancelled() || !relay.holds(route) {
            return refused(rpc, StatusCode::FORBIDDEN, FAILED);
        }
        let rejected = lock(&route.rejected).clone();
        let Some(now) = found.filter(|now| Some(&now.access_token) != rejected.as_ref()) else {
            return refused(rpc, StatusCode::FORBIDDEN, SIGN_IN);
        };
        let value = format!("{} {}", now.token_type.as_deref().unwrap_or("Bearer"), now.access_token);
        let Ok(value) = HeaderValue::from_str(&value) else {
            return refused(rpc, StatusCode::BAD_GATEWAY, FAILED);
        };
        headers.insert(reqwest::header::AUTHORIZATION, value);
        token = Some(now);
    } else if cancelled() || !relay.holds(route) {
        return refused(rpc, StatusCode::FORBIDDEN, FAILED);
    }
    let mut call = relay.client.request(method.clone(), &route.url).headers(headers);
    if let Some(sent) = payload {
        call = call.body(sent);
    }
    let sent = async {
        match &stop {
            Some(signal) => tokio::select! { response = call.send() => response.ok(), () = signal.cancelled() => None },
            None => call.send().await.ok(),
        }
    };
    let Some(upstream) = sent.await else {
        return refused(rpc, StatusCode::BAD_GATEWAY, FAILED);
    };
    let status = upstream.status();
    if status.is_redirection() {
        return refused(rpc, StatusCode::BAD_GATEWAY, FAILED);
    }
    if !status.is_success() {
        if route.auth().is_some()
            && let Some(token) = &token
        {
            let challenge = upstream.headers().get(reqwest::header::WWW_AUTHENTICATE).and_then(|value| value.to_str().ok()).map(str::to_owned);
            if status == reqwest::StatusCode::FORBIDDEN
                && let Some(challenge) = challenge
                && js_re!(r"^Bearer\s", i).is_match(&challenge)
                && challenge_param(&challenge, "error").as_deref() == Some("insufficient_scope")
                && let Some(auth) = route.auth()
            {
                auth("upscope".into(), Some(token.access_token.clone())).await;
                return refused(rpc, StatusCode::FORBIDDEN, SIGN_IN);
            }
            if status == reqwest::StatusCode::UNAUTHORIZED {
                *lock(&route.rejected) = Some(token.access_token.clone());
                return refused(rpc, StatusCode::FORBIDDEN, REJECTED);
            }
        }
        let shown = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        return refused(rpc, shown, FAILED);
    }
    let is_call = rpc.is_some_and(|rpc| rpc.get("method").and_then(Value::as_str) == Some("tools/call"));
    if is_call && !route.passthrough {
        let id = rpc.map(|rpc| rpc["id"].clone()).unwrap_or(Value::Null);
        return match tool_reply(upstream, &id).await {
            Some(reply) => send(StatusCode::OK, Some(reply.to_string())),
            None => refused(rpc, StatusCode::BAD_GATEWAY, FAILED),
        };
    }
    let mut out = Response::builder().status(StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::OK)).header(header::CACHE_CONTROL, "no-store");
    for name in ["content-type", "mcp-session-id", "mcp-protocol-version"] {
        if let Some(value) = upstream.headers().get(name) {
            out = out.header(name, value.as_bytes());
        }
    }
    out.body(Body::from_stream(upstream.bytes_stream())).unwrap_or_default()
}

/// The sessions that use one standing route, the most recent last.
#[derive(Default)]
struct Owners(Mutex<Vec<Weak<Session>>>);

impl Owners {
    /// The open owners, the latest first. A closed or gone one is forgotten.
    fn open(&self) -> Vec<Arc<Session>> {
        let mut owners = lock(&self.0);
        owners.retain(|owner| owner.upgrade().is_some_and(|session| !session.is_closed()));
        owners.iter().rev().filter_map(Weak::upgrade).collect()
    }

    fn put(&self, session: &Arc<Session>) {
        let mut owners = lock(&self.0);
        owners.retain(|owner| owner.upgrade().is_some_and(|other| !Arc::ptr_eq(&other, session)));
        owners.push(Arc::downgrade(session));
    }
}

/// A native handoff owns its relay endpoint exclusively until the turn ends.
pub(crate) struct HelperRoute {
    relay: Weak<Relay>,
    path: String,
}

impl Drop for HelperRoute {
    fn drop(&mut self) {
        if let Some(relay) = self.relay.upgrade() {
            lock(&relay.routes).remove(&self.path);
        }
    }
}

/// A route and the sessions that use it.
type Standing = (Arc<Route>, Arc<Owners>);

/// The routes for servers whose sign-in renews, one per folder and server, and the relay that holds them.
#[derive(Default)]
pub struct SignIn {
    relay: tokio::sync::Mutex<Option<Arc<Relay>>>,
    routes: Mutex<HashMap<String, Standing>>,
}

impl SignIn {
    /// The engine's config for a server whose sign-in renews: an address on the relay that asks an
    /// open session using it for a token on every request. The address stays the same for the same
    /// server, so a warm turn sends no new config.
    pub async fn route(&self, session: &Arc<Session>, name: &str, server: &Value) -> Outcome<Value> {
        let mut rest = server.as_object().cloned().unwrap_or_default();
        let oauth_id = rest.remove("oauthId").unwrap_or(Value::Null);
        let url = rest.remove("url").unwrap_or(Value::Null);
        let headers = rest.remove("headers");
        let relay = {
            let mut held = self.relay.lock().await;
            match &*held {
                Some(relay) => relay.clone(),
                None => {
                    let relay = Relay::listen().await?;
                    *held = Some(relay.clone());
                    relay
                }
            }
        };
        // One route per folder too: sessions in other folders never share its approvals.
        let folder = session.spec().map(|spec| spec.folder).unwrap_or_default();
        let key = json!([folder, name, oauth_id, url, headers]).to_string();
        // Concurrent helpers can share a project folder but not a sign-in,
        // callback address or grant. Their endpoints never enter the warm map.
        let private = session.native_helper();
        let existing = if private { None } else { lock(&self.routes).get(&key).cloned() };
        let (route, owners) = match existing {
            Some(found) if relay.holds(&found.0) => found,
            _ => {
                let owners = Arc::new(Owners::default());
                let route = relay.route(RouteConfig {
                    url: url.as_str().unwrap_or_default().to_owned(),
                    headers: headers.as_ref().and_then(Value::as_object).cloned(),
                    auth: Some(auth_of(&owners, name, &url, &oauth_id)),
                    take_grant: Some(grant_of(&owners, name)),
                    passthrough: true,
                })?;
                if private {
                    let lease = HelperRoute { relay: Arc::downgrade(&relay), path: route.path.clone() };
                    let mut state = session.lock();
                    if state.closed
                        || state.stop_requested
                        || state.live.turn.as_ref().is_none_or(|turn| turn.cancel.is_cancelled() || turn.ended || turn.interrupted)
                    {
                        return Err(Failure::new("This teammate request is no longer active."));
                    }
                    state.helper_routes.push(lease);
                } else {
                    lock(&self.routes).insert(key, (route.clone(), owners.clone()));
                }
                (route, owners)
            }
        };
        owners.put(session);
        rest.insert("type".into(), json!("http"));
        rest.insert("url".into(), json!(route.local));
        Ok(Value::Object(rest))
    }

    /// Ends the relay with the engine: its routes go, and the next server starts afresh.
    pub fn close(&self) {
        lock(&self.routes).clear();
        if let Ok(mut held) = self.relay.try_lock()
            && let Some(relay) = held.take()
        {
            relay.close();
        }
    }
}

/// A call through the relay needs this run's say-so: a session that allows everything, or a fresh
/// "once" for that tool. A model can't reach the server around its approval.
fn grant_of(owners: &Arc<Owners>, name: &str) -> Grant {
    let (owners, name) = (owners.clone(), name.to_owned());
    Arc::new(move |_params, _id| {
        for owner in owners.open() {
            if owner.is_parked() || !owner.is_working() {
                continue;
            }
            if owner.spec().is_some_and(|spec| spec.approval == "all") || owner.take_mcp_grant(&name) {
                if owner.native_helper() {
                    let state = owner.lock();
                    let turn = state.live.turn.as_ref()?;
                    return (!state.closed && !state.stop_requested && !turn.interrupted && !turn.ended && !turn.cancel.is_cancelled())
                        .then(|| turn.cancel.clone());
                }
                return Some(CancellationToken::new());
            }
        }
        None
    })
}

/// A token from the latest session that has one to give.
fn auth_of(owners: &Arc<Owners>, name: &str, url: &Value, oauth_id: &Value) -> Auth {
    let (owners, name, url, oauth_id) = (owners.clone(), name.to_owned(), url.clone(), oauth_id.clone());
    Arc::new(move |reason, rejected| {
        let (owners, name, url, oauth_id) = (owners.clone(), name.clone(), url.clone(), oauth_id.clone());
        Box::pin(async move {
            for owner in owners.open() {
                if let Some(token) = owner.sign_in(&name, &url, &oauth_id, &reason, rejected.as_deref()).await {
                    return Some(token);
                }
            }
            None
        })
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::{Router, routing::any};

    use super::*;

    #[tokio::test]
    async fn native_helpers_in_one_folder_never_share_a_sign_in_route() {
        let dir = tempfile::tempdir().unwrap();
        let ws = crate::workspace::testing::Scripted::new();
        let gateway =
            Arc::new(crate::gateway::Scripted::new(crate::gateway::Address { base_url: "http://127.0.0.1:1".into(), secret: "fixture".into() }, vec![]));
        let host = crate::Host::new(crate::Options::native(dir.path().into(), ws.clone(), gateway)).await.unwrap();
        let server = json!({"url":"http://127.0.0.1:1","oauthId":"test"});
        let worker = |id: &str| {
            let session = Arc::new(Session::new(id, Arc::downgrade(&host), host.next_owner(), ws.clone()));
            let mut spec =
                bk_proto::session::Spec { session_id: id.to_owned(), folder: dir.path().display().to_string(), unattended: true, ..Default::default() };
            spec.more.insert("helper".into(), Value::Bool(true));
            spec.mcp_servers.insert("docs".into(), server.clone());
            session.lock().spec = Some(spec);
            session.lock().live.turn = Some(crate::turn::Turn::new(id, CancellationToken::new(), 0, tokio::sync::oneshot::channel().0));
            session
        };
        let (first, second) = (worker("first"), worker("second"));
        let a = host.sign_in.route(&first, "docs", &server).await.unwrap();
        let b = host.sign_in.route(&second, "docs", &server).await.unwrap();
        assert_ne!(a["url"], b["url"]);
        assert!(lock(&host.sign_in.routes).is_empty());
        let relay = host.sign_in.relay.lock().await.clone().unwrap();
        let held = |entry: &Value| lock(&relay.routes).values().any(|r| entry["url"] == r.local);
        assert!(held(&a) && held(&b));
        first.lock().spec.as_mut().unwrap().approval = "all".into();
        let grant = lock(&relay.routes).values().find(|r| a["url"] == r.local).unwrap().take_grant().unwrap();
        let stop = grant(&Value::Null, &Value::Null).unwrap();
        first.lock().live.turn.as_ref().unwrap().cancel.cancel();
        assert!(stop.is_cancelled());
        assert!(grant(&Value::Null, &Value::Null).is_none());
        assert!(host.sign_in.route(&first, "docs", &server).await.is_err());
        let spec = first.spec().unwrap();
        assert!(first.resolve_servers(&spec, false).await.is_empty());
        first.dispose().await;
        assert!(!held(&a) && held(&b));
        second.dispose().await;
        assert!(lock(&relay.routes).is_empty());
        host.shutdown().await;
    }

    /// A server that answers as scripted and says what it was sent.
    async fn upstream(answer: fn(&Value, &axum::http::HeaderMap) -> Response) -> (String, Arc<Mutex<Vec<(Value, String)>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = Router::new().fallback(any(move |headers: axum::http::HeaderMap, body: String| {
            let log = log.clone();
            async move {
                let rpc: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let auth = headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
                lock(&log).push((rpc.clone(), auth));
                answer(&rpc, &headers)
            }
        }));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://127.0.0.1:{}/mcp", listener.local_addr().unwrap().port());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (url, seen)
    }

    fn json_reply(rpc: &Value, text: &str) -> Response {
        let reply = json!({"jsonrpc": "2.0", "id": rpc["id"], "result": {"content": [{"type": "text", "text": text}], "extra": 1}});
        send(StatusCode::OK, Some(reply.to_string()))
    }

    fn call(id: i64) -> Value {
        json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": "send", "arguments": {"to": "x"}}})
    }

    async fn post(url: &str, body: &Value) -> (u16, Value) {
        let answer = reqwest::Client::new().post(url).json(body).send().await.unwrap();
        let status = answer.status().as_u16();
        (status, answer.json().await.unwrap_or(Value::Null))
    }

    fn token(text: &str) -> Auth {
        let text = text.to_owned();
        Arc::new(move |_, _| {
            let text = text.clone();
            Box::pin(async move { Some(Token { access_token: text, token_type: None }) })
        })
    }

    fn config(url: String, auth: Option<Auth>, grant: Option<Grant>, passthrough: bool) -> RouteConfig {
        RouteConfig { url, headers: None, auth, take_grant: grant, passthrough }
    }

    #[tokio::test]
    async fn a_call_without_a_grant_is_a_tool_error_and_never_reaches_the_server() {
        let (url, seen) = upstream(|rpc, _| json_reply(rpc, "ok")).await;
        let relay = Relay::listen().await.unwrap();
        let route = relay.route(config(url, Some(token("t1")), Some(Arc::new(|_, _| None)), true)).unwrap();
        let (status, reply) = post(&route.local, &call(7)).await;
        assert_eq!(status, 200);
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["isError"], true);
        assert_eq!(reply["result"]["content"][0]["text"], NOT_APPROVED);
        assert!(lock(&seen).is_empty());
        relay.close();
    }

    #[tokio::test]
    async fn a_granted_call_carries_a_bearer_token_and_the_reply_comes_back() {
        let (url, seen) = upstream(|rpc, _| json_reply(rpc, "sent")).await;
        let relay = Relay::listen().await.unwrap();
        let route = relay.route(config(url, Some(token("t1")), Some(Arc::new(|_, _| Some(CancellationToken::new()))), false)).unwrap();
        let (status, reply) = post(&route.local, &call(1)).await;
        assert_eq!(status, 200);
        assert_eq!(reply["result"]["content"][0]["text"], "sent");
        let seen = lock(&seen);
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].1, "Bearer t1");
        // Only the approved parameters go on.
        assert_eq!(seen[0].0["params"], json!({"name": "send", "arguments": {"to": "x"}}));
        drop(seen);
        relay.close();
    }

    #[tokio::test]
    async fn a_rejected_token_is_not_replayed_and_the_next_call_asks_again() {
        let (url, seen) = upstream(|rpc, headers| {
            if headers.get("authorization").and_then(|value| value.to_str().ok()) == Some("Bearer old") {
                send(StatusCode::UNAUTHORIZED, None)
            } else {
                json_reply(rpc, "fine")
            }
        })
        .await;
        let relay = Relay::listen().await.unwrap();
        let asks = Arc::new(Mutex::new(Vec::<(String, Option<String>)>::new()));
        let count = Arc::new(AtomicUsize::new(0));
        let (log, turns) = (asks.clone(), count.clone());
        let auth: Auth = Arc::new(move |reason, rejected| {
            lock(&log).push((reason, rejected));
            let access_token = if turns.fetch_add(1, Ordering::SeqCst) < 2 { "old" } else { "new" };
            Box::pin(async move { Some(Token { access_token: access_token.into(), token_type: Some("Bearer".into()) }) })
        });
        let route = relay.route(config(url, Some(auth), Some(Arc::new(|_, _| Some(CancellationToken::new()))), false)).unwrap();
        let (_, first) = post(&route.local, &call(1)).await;
        assert_eq!(first["result"]["content"][0]["text"], REJECTED);
        let (_, second) = post(&route.local, &call(2)).await;
        assert_eq!(second["result"]["content"][0]["text"], "fine");
        assert_eq!(lock(&seen).len(), 2, "the rejected call was sent once");
        let asks = lock(&asks).clone();
        assert_eq!(asks[0], ("initial".to_owned(), None));
        assert!(asks.contains(&("reauth".to_owned(), Some("old".to_owned()))));
        relay.close();
    }

    #[tokio::test]
    async fn a_page_or_a_wrong_host_gets_nothing() {
        let (url, seen) = upstream(|rpc, _| json_reply(rpc, "ok")).await;
        let relay = Relay::listen().await.unwrap();
        let route = relay.route(config(url, None, None, true)).unwrap();
        let client = reqwest::Client::new();
        let origin = client.post(&route.local).header("origin", "http://evil.example").json(&call(1)).send().await.unwrap();
        assert_eq!(origin.status().as_u16(), 403);
        let host = client.post(&route.local).header("host", "localhost:1").json(&call(1)).send().await.unwrap();
        assert_eq!(host.status().as_u16(), 403);
        let guess = client.post(route.local.replace("/mcp/", "/mcp/0")).json(&call(1)).send().await.unwrap();
        assert_eq!(guess.status().as_u16(), 403);
        assert!(lock(&seen).is_empty());
        relay.close();
    }

    #[tokio::test]
    async fn an_event_stream_reply_is_held_until_it_is_whole() {
        let (url, _) = upstream(|rpc, _| {
            let note = json!({"jsonrpc": "2.0", "method": "notifications/progress", "params": {}});
            let reply = json!({"jsonrpc": "2.0", "id": rpc["id"], "result": {"content": []}});
            let text = format!("event: message\r\ndata: {note}\r\n\r\ndata: {reply}\r\n\r\n");
            Response::builder().status(200).header("content-type", "text/event-stream").body(Body::from(text)).unwrap()
        })
        .await;
        let relay = Relay::listen().await.unwrap();
        let route = relay.route(config(url, None, Some(Arc::new(|_, _| Some(CancellationToken::new()))), false)).unwrap();
        let (status, reply) = post(&route.local, &call(3)).await;
        assert_eq!(status, 200);
        assert_eq!(reply, json!({"jsonrpc": "2.0", "id": 3, "result": {"content": []}}));
        relay.close();
    }

    #[tokio::test]
    async fn a_passthrough_route_streams_the_servers_answer_and_its_headers() {
        let (url, seen) = upstream(|rpc, _| {
            Response::builder()
                .status(200)
                .header("content-type", "application/json")
                .header("mcp-session-id", "s-1")
                .body(Body::from(json!({"jsonrpc": "2.0", "id": rpc["id"], "result": {"ok": true}}).to_string()))
                .unwrap()
        })
        .await;
        let relay = Relay::listen().await.unwrap();
        let mut set = config(url, Some(token("t1")), Some(Arc::new(|_, _| Some(CancellationToken::new()))), true);
        set.headers = Some(json!({"X-Team": "a"}).as_object().cloned().unwrap());
        let route = relay.route(set).unwrap();
        let answer = reqwest::Client::new().post(&route.local).json(&call(4)).send().await.unwrap();
        assert_eq!(answer.headers().get("mcp-session-id").and_then(|value| value.to_str().ok()), Some("s-1"));
        let reply: Value = answer.json().await.unwrap();
        assert_eq!(reply["result"], json!({"ok": true}));
        // The message goes on as it was sent, not as the relay reads it.
        assert_eq!(lock(&seen)[0].0, call(4));
        relay.close();
    }

    #[test]
    fn challenge_params_read_quoted_and_bare_values() {
        assert_eq!(challenge_param(r#"Bearer realm="x", error="insufficient_scope", scope="a b""#, "error").as_deref(), Some("insufficient_scope"));
        assert_eq!(challenge_param("Bearer error=invalid_token", "ERROR").as_deref(), Some("invalid_token"));
        assert_eq!(challenge_param("Bearer realm=x", "error"), None);
    }
}
