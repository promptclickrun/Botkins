//! The loopback relay that Claude Code's requests go through on their way to Anthropic
//! (`ClaudeRelay` in harness/claude-relay.mjs).
//!
//! Each run of Claude Code gets its own route, `/r/<run id>/…`, as its `ANTHROPIC_BASE_URL`, so a run that was started ahead
//! of time can be bound to its request right before the request is sent. A `POST /v1/messages` body goes through
//! [`transform_messages_body`](super::body::transform_messages_body); everything else is passed on as it came, a stream
//! unbuffered. A request from a web page (it has an `Origin`) is refused. There is no time limit on anything here: a turn is
//! never failed for being quiet, and the relay ends when it is stopped or dropped.

use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Mutex, PoisonError},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    response::Response,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Map, Value, js, json};
use flate2::read::GzDecoder;
use futures_util::{StreamExt, TryStreamExt, stream};
use http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use tokio::{net::TcpListener, task::JoinHandle};
use tokio_util::sync::CancellationToken;
use url::Url;

use super::body::{self, Transform};
use crate::{Log, command::Env};

/// Where requests go when a run names no other address.
pub const DEFAULT_UPSTREAM: &str = "https://api.anthropic.com";
/// The largest request body that is read (and, of a compressed one, decompressed).
const MAX_BODY: usize = 64 * 1024 * 1024;
const HOP_BY_HOP: [&str; 9] =
    ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/// Told, once, the tool-schema size of the request that holds the queried turn, as it was sent (none when it lists no tools).
pub type Dispatch = Arc<dyn Fn(Option<Value>) + Send + Sync>;

/// What a run's request is rewritten with and told about.
#[derive(Clone, Default)]
pub struct Queried {
    /// Botkins' system prompt, put in place of Claude Code's own.
    pub system_prompt: Option<String>,
    /// Message cache marks are dropped.
    pub one_shot: bool,
    /// What earlier tool results held, by tool use id.
    pub tool_references: Option<Map>,
    pub on_dispatch: Option<Dispatch>,
    /// The time to live ("1h") each cache mark is given.
    pub cache_ttl: Option<String>,
}

/// A route opened for one run.
#[derive(Clone, Debug)]
pub struct OpenRun {
    pub run_id: String,
    /// The run's `ANTHROPIC_BASE_URL`.
    pub url: String,
}

struct RunState {
    queried: Value,
    options: Queried,
}

struct Run {
    upstream: Url,
    env: Env,
    state: Mutex<RunState>,
}

struct Listening {
    base_url: String,
    stop: CancellationToken,
    task: JoinHandle<()>,
}

struct Inner {
    log: Log,
    env: Env,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    listening: tokio::sync::Mutex<Option<Listening>>,
    base_url: Mutex<Option<String>>,
    stop: Mutex<CancellationToken>,
    clients: Mutex<HashMap<Option<String>, reqwest::Client>>,
}

/// The loopback relay shared by the runs of Claude Code.
#[derive(Clone)]
pub struct ClaudeRelay {
    inner: Arc<Inner>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.stop.lock().unwrap_or_else(PoisonError::into_inner).cancel();
        if let Some(listening) = self.listening.get_mut().take() {
            listening.task.abort();
        }
    }
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl ClaudeRelay {
    /// A relay that logs through `log`; `env` is the environment of a run that names none (its proxy settings).
    pub fn new(log: Log, env: Env) -> Self {
        let inner = Inner {
            log,
            env,
            runs: Mutex::new(HashMap::new()),
            listening: tokio::sync::Mutex::new(None),
            base_url: Mutex::new(None),
            stop: Mutex::new(CancellationToken::new()),
            clients: Mutex::new(HashMap::new()),
        };
        Self { inner: Arc::new(inner) }
    }

    /// The address the relay listens on, while it does.
    pub fn base_url(&self) -> Option<String> {
        locked(&self.inner.base_url).clone()
    }

    /// Starts listening on 127.0.0.1 on a port the system chooses. Gives the base URL; a relay that listens already gives its own.
    pub async fn start(&self) -> std::io::Result<String> {
        let mut listening = self.inner.listening.lock().await;
        if let Some(listening) = listening.as_ref() {
            return Ok(listening.base_url.clone());
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let base_url = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
        let stop = CancellationToken::new();
        *locked(&self.inner.stop) = stop.clone();
        let app = Router::new().fallback(handle).with_state(self.inner.clone());
        let ended = stop.clone();
        let log = self.inner.log.clone();
        let task = tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app).with_graceful_shutdown(ended.cancelled_owned()).await {
                log(&format!("claude-relay: {error}"));
            }
        });
        *locked(&self.inner.base_url) = Some(base_url.clone());
        *listening = Some(Listening { base_url: base_url.clone(), stop, task });
        Ok(base_url)
    }

    /// Stops the relay and forgets every run's route. Requests that are being answered are ended.
    pub async fn stop(&self) {
        locked(&self.inner.runs).clear();
        *locked(&self.inner.base_url) = None;
        let Some(listening) = self.inner.listening.lock().await.take() else { return };
        listening.stop.cancel();
        // Connections that were quiet end at once; the ones that carried a stream were cut by `stop`.
        if tokio::time::timeout(std::time::Duration::from_secs(5), listening.task).await.is_err() {
            self.inner.log.as_ref()("claude-relay: some connections were still open five seconds after stopping");
        }
    }

    /// Opens a route that sends a run's requests to `upstream` (Anthropic's address when none is named). `env` is the run's environment.
    pub fn open_run(&self, upstream: Option<&str>, env: Option<&Env>) -> std::io::Result<OpenRun> {
        let Some(base_url) = self.base_url() else { return Err(std::io::Error::other("ClaudeRelay must be started before opening a run.")) };
        let run_id = URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<18>());
        let run = Run {
            upstream: resolve_upstream(upstream),
            env: env.unwrap_or(&self.inner.env).clone(),
            state: Mutex::new(RunState { queried: Value::Null, options: Queried::default() }),
        };
        locked(&self.inner.runs).insert(run_id.clone(), Arc::new(run));
        let url = format!("{base_url}/r/{run_id}");
        Ok(OpenRun { run_id, url })
    }

    /// Sets the turn a run's request carries, and what its body is rewritten with, before the request is sent.
    pub fn set_queried(&self, run_id: &str, queried: Value, options: Queried) {
        if let Some(run) = locked(&self.inner.runs).get(run_id) {
            *locked(&run.state) = RunState { queried, options };
        }
    }

    /// Forgets a run's route when its process ends.
    pub fn release(&self, run_id: &str) {
        locked(&self.inner.runs).remove(run_id);
    }
}

/// The address a run's requests go to: the one named when it is an http or https address, else Anthropic's.
fn resolve_upstream(raw: Option<&str>) -> Url {
    let candidate = raw.map(js::trim).filter(|raw| !raw.is_empty()).unwrap_or(DEFAULT_UPSTREAM);
    Url::parse(candidate)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
        .unwrap_or_else(|| Url::parse(DEFAULT_UPSTREAM).expect("a fixed address"))
}

/// Whether `no_proxy` says a request to this host and port goes direct.
fn proxy_bypassed(hostname: &str, port: u16, no_proxy: &str) -> bool {
    let host = hostname.to_lowercase();
    let host_port = format!("{host}:{port}");
    for raw in no_proxy.split(|c: char| js::is_space(c) || c == ',').filter(|raw| !raw.is_empty()) {
        let entry = js::trim(raw).to_lowercase();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            return true;
        }
        let clean = entry.strip_prefix('.').unwrap_or(&entry);
        if entry.contains(':') {
            if host_port == clean {
                return true;
            }
        } else if host == clean || host.ends_with(&format!(".{clean}")) {
            return true;
        }
    }
    false
}

/// The proxy a run's requests to `upstream` go through, from the run's environment: only for https, never for a host
/// `no_proxy` names, and only an http proxy. The address keeps its user and password, which become Basic authorization.
fn resolve_proxy(upstream: &Url, env: &Env) -> Option<String> {
    if upstream.scheme() != "https" {
        return None;
    }
    let no_proxy = env.get("no_proxy").or_else(|| env.get("NO_PROXY")).map_or("", String::as_str);
    if proxy_bypassed(upstream.host_str()?, upstream.port().unwrap_or(443), no_proxy) {
        return None;
    }
    let raw = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"].iter().find_map(|name| env.get(*name).filter(|value| !value.is_empty()))?;
    let url = Url::parse(&if raw.contains("://") { raw.clone() } else { format!("http://{raw}") }).ok()?;
    (url.scheme() == "http" && url.host_str().is_some_and(|host| !host.is_empty())).then(|| url.to_string())
}

fn json_error(status: u16, kind: &str, message: &str) -> Response {
    let body = json!({ "type": "error", "error": { "type": kind, "message": message } }).to_string();
    Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, body.len())
        .body(Body::from(body))
        .unwrap_or_default()
}

/// The word Node gives for why a connection failed, or the error's own words. A certificate is said in words.
fn error_code(error: &reqwest::Error) -> String {
    if let Some(why) = bk_trust::certificate_failure(error) {
        return why.to_owned();
    }
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(current) = source {
        if let Some(io) = current.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind::{ConnectionAborted, ConnectionRefused, ConnectionReset, TimedOut};
            match io.kind() {
                ConnectionRefused => return "ECONNREFUSED".to_owned(),
                ConnectionReset => return "ECONNRESET".to_owned(),
                ConnectionAborted => return "ECONNABORTED".to_owned(),
                TimedOut => return "ETIMEDOUT".to_owned(),
                _ => {}
            }
        }
        let text = current.to_string();
        if text.contains("dns error") || text.contains("failed to lookup") {
            return "ENOTFOUND".to_owned();
        }
        source = current.source();
    }
    error.to_string()
}

fn forwarded(headers: &HeaderMap, without_length: bool) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.as_str();
        if lower == "host" || lower == "expect" || HOP_BY_HOP.contains(&lower) || (without_length && lower == "content-length") {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out
}

/// The body of a gzip-compressed request, or none when it isn't gzip or is larger than is read.
fn gunzip(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    GzDecoder::new(raw).take(MAX_BODY as u64 + 1).read_to_end(&mut out).ok().filter(|read| *read <= MAX_BODY)?;
    Some(out)
}

async fn handle(State(inner): State<Arc<Inner>>, request: Request) -> Response {
    match inner.route(request).await {
        Ok(response) => response,
        Err(message) => {
            (inner.log)(&format!("claude-relay: {message}"));
            json_error(500, "api_error", &format!("Claude relay failed: {message}"))
        }
    }
}

impl Inner {
    fn client(&self, proxy: Option<&str>) -> Result<reqwest::Client, String> {
        let mut clients = locked(&self.clients);
        if let Some(client) = clients.get(&proxy.map(str::to_owned)) {
            return Ok(client.clone());
        }
        // A redirect is the client's to follow. Nothing is decoded: bytes and headers go through as they are.
        let builder = bk_trust::client().redirect(reqwest::redirect::Policy::none());
        let builder = match proxy {
            Some(proxy) => builder.proxy(reqwest::Proxy::https(proxy).map_err(|error| error.to_string())?),
            None => builder.no_proxy(),
        };
        let client = builder.build().map_err(|error| error.to_string())?;
        clients.insert(proxy.map(str::to_owned), client.clone());
        Ok(client)
    }

    async fn route(&self, request: Request) -> Result<Response, String> {
        if request.headers().get(header::ORIGIN).is_some_and(|origin| !origin.is_empty()) {
            return Ok(json_error(403, "permission_error", "Forbidden"));
        }
        let target = request.uri().path_and_query().map_or("/", |target| target.as_str()).to_owned();
        let parsed = Url::parse("http://127.0.0.1").and_then(|base| base.join(&target)).map_err(|error| error.to_string())?;
        let (run_id, sub_path) = match parsed.path().strip_prefix("/r/") {
            Some(rest) => match rest.find('/') {
                Some(at) => (&rest[..at], &rest[at..]),
                None => (rest, "/"),
            },
            None => ("", "/"),
        };
        let run = (!run_id.is_empty()).then(|| locked(&self.runs).get(run_id).cloned()).flatten();
        let Some(run) = run else { return Ok(json_error(404, "not_found_error", "Not found")) };

        let mut target_url = run.upstream.clone();
        let _ = target_url.set_username("");
        let _ = target_url.set_password(None);
        target_url.set_path(&format!("{}{sub_path}", run.upstream.path().trim_end_matches('/')));
        target_url.set_query(parsed.query());
        target_url.set_fragment(None);

        let method = request.method().clone();
        let is_messages = method == http::Method::POST && sub_path.trim_end_matches('/') == "/v1/messages";
        let mut headers = forwarded(request.headers(), is_messages);
        let has_body =
            request.headers().contains_key(header::TRANSFER_ENCODING) || request.headers().get(header::CONTENT_LENGTH).is_some_and(|length| length != "0");
        let (outgoing, decoded) = if is_messages {
            let raw = match to_bytes(request.into_body(), MAX_BODY).await {
                Ok(raw) => raw,
                Err(_) => return Ok(json_error(413, "request_too_large", "The request is too large.")),
            };
            let gzip =
                headers.get(header::CONTENT_ENCODING).is_some_and(|value| value.to_str().is_ok_and(|value| js::trim(value).eq_ignore_ascii_case("gzip")));
            let (queried, options) = {
                let state = locked(&run.state);
                (state.queried.clone(), state.options.clone())
            };
            let transform = Transform {
                system_prompt: options.system_prompt.as_deref(),
                one_shot: options.one_shot,
                tool_references: options.tool_references.as_ref(),
                cache_ttl: options.cache_ttl.as_deref(),
            };
            let (sent, decoded) = match gzip.then(|| gunzip(&raw)).flatten() {
                Some(plain) => {
                    let transformed = body::transform_messages_body(&plain, &queried, &transform);
                    match transformed {
                        std::borrow::Cow::Borrowed(_) => (raw.to_vec(), plain),
                        std::borrow::Cow::Owned(changed) => {
                            headers.remove(header::CONTENT_ENCODING);
                            (changed.clone(), changed)
                        }
                    }
                }
                None => {
                    let transformed = body::transform_messages_body(&raw, &queried, &transform).into_owned();
                    (transformed.clone(), transformed)
                }
            };
            (reqwest::Body::from(sent), Some(decoded))
        } else if has_body {
            (reqwest::Body::wrap_stream(request.into_body().into_data_stream()), None)
        } else {
            (reqwest::Body::from(Vec::new()), None)
        };

        let proxy = resolve_proxy(&run.upstream, &run.env);
        let client = self.client(proxy.as_deref())?;
        let mut pending = client.request(method, target_url).headers(headers);
        if is_messages || has_body {
            pending = pending.body(outgoing);
        }
        let stop = locked(&self.stop).clone();
        let sent = tokio::select! {
            sent = pending.send() => sent,
            () = stop.cancelled() => return Ok(json_error(502, "api_error", "The relay was stopped.")),
        };
        let upstream = match sent {
            Ok(upstream) => upstream,
            Err(error) => {
                let code = error_code(&error);
                (self.log)(&format!("claude-relay: upstream error: {error}"));
                return Ok(match proxy {
                    Some(_) if error.is_connect() && !code.starts_with("ENOTFOUND") => {
                        json_error(502, "api_error", &format!("Couldn't reach upstream proxy ({code})."))
                    }
                    _ => json_error(502, "api_error", &format!("Couldn't reach upstream ({code}).")),
                });
            }
        };

        // The request's own body is on its way: the one request that holds the queried turn tells the observer what it asked for.
        if let Some(decoded) = decoded {
            self.dispatched(&run, &decoded);
        }

        let mut response = Response::builder().status(upstream.status());
        for (name, value) in upstream.headers() {
            if !HOP_BY_HOP.contains(&name.as_str()) {
                response = response.header(name, value);
            }
        }
        let chunks = upstream.bytes_stream().map_err(std::io::Error::other);
        // The relay's stop cuts a stream short with an error, so the client never takes a cut stream for a whole one.
        let chunks = stream::unfold(Some((chunks.boxed(), stop)), |state| async move {
            let (mut chunks, stop) = state?;
            tokio::select! {
                () = stop.cancelled() => Some((Err(std::io::Error::other("The relay was stopped.")), None)),
                next = chunks.next() => next.map(|item| (item, Some((chunks, stop)))),
            }
        });
        response.body(Body::from_stream(chunks)).map_err(|error| error.to_string())
    }

    /// Tells a run's observer, once, the tool-schema size of the request that holds the queried turn.
    fn dispatched(&self, run: &Run, decoded: &[u8]) {
        let (observer, queried) = {
            let state = locked(&run.state);
            (state.options.on_dispatch.clone(), state.queried.clone())
        };
        let Some(observer) = observer else { return };
        let Some(schema) = body::main_request_schema(decoded, &queried) else { return };
        {
            let mut state = locked(&run.state);
            if !state.options.on_dispatch.as_ref().is_some_and(|current| Arc::ptr_eq(current, &observer)) {
                return;
            }
            state.options.on_dispatch = None;
        }
        // Telemetry never affects a request.
        let _ = catch_unwind(AssertUnwindSafe(|| observer(schema)));
    }
}

/// The headers of a response as a plain list, for tests and logs.
pub fn header_pairs(headers: &HeaderMap) -> BTreeMap<String, String> {
    headers.iter().filter_map(|(name, value): (&HeaderName, &HeaderValue)| Some((name.to_string(), value.to_str().ok()?.to_owned()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect()
    }

    #[test]
    fn the_upstream_is_a_web_address_or_anthropics() {
        assert_eq!(resolve_upstream(None).as_str(), "https://api.anthropic.com/");
        assert_eq!(resolve_upstream(Some("  ")).as_str(), "https://api.anthropic.com/");
        assert_eq!(resolve_upstream(Some(" http://127.0.0.1:9/base ")).as_str(), "http://127.0.0.1:9/base");
        assert_eq!(resolve_upstream(Some("ftp://example.test")).as_str(), "https://api.anthropic.com/");
        assert_eq!(resolve_upstream(Some("not a url")).as_str(), "https://api.anthropic.com/");
        assert_eq!(resolve_upstream(Some("file:///etc/passwd")).as_str(), "https://api.anthropic.com/");
    }

    #[test]
    fn no_proxy_names_what_goes_direct() {
        assert!(proxy_bypassed("api.anthropic.com", 443, "*"));
        assert!(proxy_bypassed("api.anthropic.com", 443, "anthropic.com"));
        assert!(proxy_bypassed("api.anthropic.com", 443, ".anthropic.com"));
        assert!(proxy_bypassed("API.Anthropic.com", 443, "x.test, ANTHROPIC.COM"));
        assert!(proxy_bypassed("api.anthropic.com", 443, "api.anthropic.com:443"));
        assert!(!proxy_bypassed("api.anthropic.com", 443, "api.anthropic.com:8443"));
        assert!(!proxy_bypassed("notanthropic.com", 443, "anthropic.com"));
        assert!(!proxy_bypassed("api.anthropic.com", 443, ""));
        assert!(proxy_bypassed("api.anthropic.com", 443, "a.test\tanthropic.com\n"));
    }

    #[test]
    fn a_proxy_is_for_https_only_and_is_an_http_proxy() {
        let https = Url::parse("https://api.anthropic.com").unwrap();
        let http = Url::parse("http://127.0.0.1:9").unwrap();
        assert_eq!(resolve_proxy(&http, &env(&[("https_proxy", "http://p:1")])), None);
        assert_eq!(resolve_proxy(&https, &env(&[])), None);
        assert_eq!(resolve_proxy(&https, &env(&[("https_proxy", "http://p:3128")])).as_deref(), Some("http://p:3128/"));
        assert_eq!(resolve_proxy(&https, &env(&[("HTTPS_PROXY", "p:3128")])).as_deref(), Some("http://p:3128/"));
        assert_eq!(resolve_proxy(&https, &env(&[("HTTP_PROXY", "http://u%40x:pw@p:3128")])).as_deref(), Some("http://u%40x:pw@p:3128/"));
        assert_eq!(resolve_proxy(&https, &env(&[("https_proxy", ""), ("http_proxy", "http://q:1")])).as_deref(), Some("http://q:1/"));
        assert_eq!(resolve_proxy(&https, &env(&[("https_proxy", "socks5://p:1")])), None);
        assert_eq!(resolve_proxy(&https, &env(&[("https_proxy", "http://p:1"), ("no_proxy", "api.anthropic.com")])), None);
        assert_eq!(
            resolve_proxy(&https, &env(&[("https_proxy", "http://p:1"), ("no_proxy", ""), ("NO_PROXY", "api.anthropic.com")])).as_deref(),
            Some("http://p:1/")
        );
    }

    #[test]
    fn a_gzip_body_is_read_up_to_its_limit() {
        use flate2::{Compression, write::GzEncoder};
        use std::io::Write;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(b"{\"a\":1}").unwrap();
        let packed = encoder.finish().unwrap();
        assert_eq!(gunzip(&packed).as_deref(), Some(&b"{\"a\":1}"[..]));
        assert_eq!(gunzip(b"not gzip"), None);
    }
}
