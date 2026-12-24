//! The web for model prices and decision models: `reqwest` behind `bk_models`' `PriceFetch`
//! (`desktop/pricing/refresh.mjs`) and `DecisionFetch` (`desktop/decisions.mjs`).
//!
//! Every call is one future that owns its request, so dropping it (a stop, a shutdown) closes the
//! connection and leaves nothing running. The time a caller gives covers the whole exchange, body
//! included. A body is read only up to a limit. Nothing here logs, and an error says one of a few
//! fixed words, never a reply's text, an address or a header: a key can be in any of them.
//! Connections are kept and reused by the two clients of one [`ModelHttp`], so keep one and clone it.

use std::{borrow::Cow, error::Error as StdError, fmt, future::Future, io, net::Ipv4Addr, time::Duration};

use bk_base::{Map, Value};
use bk_models::{
    decisions::{DecisionFetch, DecisionReply, FetchFailure},
    pricing::{PriceAnswer, PriceFetch, PriceRefresh},
};
use reqwest::{
    Client, RequestBuilder, Response, Url,
    header::{ACCEPT, CONTENT_TYPE, ETAG, HeaderMap, HeaderName, HeaderValue, IF_NONE_MATCH, LOCATION},
    redirect::Policy,
};

/// The most of LiteLLM's price file that is read (it is a few MB).
pub const PRICE_BODY_LIMIT: usize = 16 * 1024 * 1024;
/// The most of a decision model's answer that is read (an answer is a few hundred bytes).
pub const DECISION_BODY_LIMIT: usize = 1024 * 1024;
/// The most of a decision request that is sent (its state is clipped far below this).
pub const DECISION_REQUEST_LIMIT: usize = 1024 * 1024;
/// The most of a failed price answer that is read, so the connection can be used again.
const ERROR_BODY_LIMIT: usize = 64 * 1024;
const ETAG_LIMIT: usize = 256;
const CONNECT_WAIT: Duration = Duration::from_secs(10);
/// No call waits longer than this, whatever it is given.
const MAX_WAIT: Duration = Duration::from_secs(600);
const IDLE_KEPT: Duration = Duration::from_secs(60);
const MAX_REDIRECTS: usize = 5;
/// Headers the connection itself writes. A caller's copy would only make the request disagree with its body.
const FRAMING: [&str; 3] = ["host", "content-length", "transfer-encoding"];

/// Why the web client couldn't be made. It holds no address or secret.
#[derive(Debug)]
pub struct ModelHttpError(String);

impl fmt::Display for ModelHttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "The model web client couldn't start: {}", self.0)
    }
}

impl StdError for ModelHttpError {}

/// The network of the price refresh and of decision models. Cheap to clone: the clones share their connections.
#[derive(Clone, Debug)]
pub struct ModelHttp {
    prices: Client,
    decisions: Client,
    price_limit: usize,
    decision_limit: usize,
    /// Test only: the price file's address answers from here instead, so no test reaches the internet.
    #[cfg(test)]
    reroute: Option<(String, String)>,
}

impl ModelHttp {
    /// A client for each job. Prices follow a few redirects, to https or this computer only; a decision never
    /// follows one. The system's proxy settings apply.
    pub fn new() -> Result<Self, ModelHttpError> {
        Self::make(true)
    }

    fn make(system_proxy: bool) -> Result<Self, ModelHttpError> {
        let follow = Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_REDIRECTS || !allowed(attempt.url()) { attempt.error("redirect refused") } else { attempt.follow() }
        });
        Ok(Self {
            prices: client(follow, system_proxy)?,
            decisions: client(Policy::none(), system_proxy)?,
            price_limit: PRICE_BODY_LIMIT,
            decision_limit: DECISION_BODY_LIMIT,
            #[cfg(test)]
            reroute: None,
        })
    }

    /// Puts the saved (else shipped) prices in use with the person's overrides, then fetches the price file when the
    /// saved one is a day old. Gives whether the table changed. A refresh that fails changes nothing and tells `log`
    /// why (without an address). Call it when the host starts and when a day has gone by; it starts nothing itself.
    pub async fn refresh_prices(&self, prices: &mut PriceRefresh, overrides: &Value, now: i64, log: &(dyn Fn(&str) + Sync)) -> bool {
        prices.apply(overrides);
        prices.refresh(self, now, false, log).await
    }

    #[cfg(test)]
    fn address<'a>(&self, url: &'a str) -> Cow<'a, str> {
        match &self.reroute {
            Some((from, to)) if from == url => Cow::Owned(to.clone()),
            _ => Cow::Borrowed(url),
        }
    }

    #[cfg(not(test))]
    fn address<'a>(&self, url: &'a str) -> Cow<'a, str> {
        Cow::Borrowed(url)
    }

    fn target(&self, url: &str) -> Result<Url, &'static str> {
        let url = Url::parse(&self.address(url)).map_err(|_| "invalid address")?;
        if allowed(&url) { Ok(url) } else { Err("address must be https or on this computer") }
    }

    fn price_request(&self, url: &str, if_none_match: Option<&str>) -> Result<RequestBuilder, &'static str> {
        let mut request = self.prices.get(self.target(url)?).header(ACCEPT, "application/json");
        // A tag that can't be sent just means the whole file is fetched.
        if let Some(tag) = if_none_match.and_then(|tag| HeaderValue::from_str(tag).ok()) {
            request = request.header(IF_NONE_MATCH, tag);
        }
        Ok(request)
    }

    fn decision_request(&self, url: &str, headers: &Map, body: &str) -> Result<RequestBuilder, &'static str> {
        if body.len() > DECISION_REQUEST_LIMIT {
            return Err("request too large");
        }
        let url = self.target(url)?;
        let mut sent = HeaderMap::new();
        sent.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        sent.insert(ACCEPT, HeaderValue::from_static("application/json"));
        for (name, value) in headers {
            if FRAMING.iter().any(|framing| name.eq_ignore_ascii_case(framing)) {
                continue;
            }
            let Some(text) = header_text(value) else { continue };
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "invalid header")?;
            let mut value = HeaderValue::from_str(text.trim()).map_err(|_| "invalid header")?;
            // The key is in here: keep it out of any debug print.
            value.set_sensitive(true);
            sent.insert(name, value);
        }
        Ok(self.decisions.post(url).headers(sent).body(body.to_owned()))
    }
}

// The futures own everything they use, so they may outlive the borrows the trait signature allows for.
#[allow(refining_impl_trait)]
impl PriceFetch for ModelHttp {
    fn fetch(&self, url: &str, if_none_match: Option<&str>, timeout: Duration) -> impl Future<Output = Result<PriceAnswer, String>> + Send + use<> {
        let request = self.price_request(url, if_none_match);
        let limit = self.price_limit;
        async move {
            let request = request.map_err(str::to_owned)?;
            let got = send(request, timeout, |status| match status {
                304 => None,
                200..=299 => Some(limit),
                _ => Some(ERROR_BODY_LIMIT),
            })
            .await
            .map_err(|failure| match failure {
                Failure::Timeout => format!("took longer than {} ms", timeout.as_millis()),
                Failure::Network(why) => why,
            })?;
            let success = (200..300).contains(&got.status);
            let body = match got.body {
                Body::Skipped => Ok(Value::Null),
                Body::Complete(bytes) if success => serde_json::from_slice(&bytes).map_err(|_| "the price file isn't JSON".to_owned()),
                Body::Complete(_) => Err("not a price file".to_owned()),
                Body::TooLarge if success => return Err("response too large".to_owned()),
                Body::TooLarge => Err("not a price file".to_owned()),
            };
            Ok(PriceAnswer { status: got.status, etag: got.etag, body })
        }
    }
}

#[allow(refining_impl_trait)]
impl DecisionFetch for ModelHttp {
    fn post(&self, url: &str, headers: &Map, body: &str, timeout: Duration) -> impl Future<Output = Result<DecisionReply, FetchFailure>> + Send + use<> {
        let request = self.decision_request(url, headers, body);
        let limit = self.decision_limit;
        async move {
            let request = request.map_err(|why| FetchFailure::Network(why.to_owned()))?;
            let got = send(request, timeout, |status| if is_redirect(status) { None } else { Some(limit) }).await.map_err(|failure| match failure {
                Failure::Timeout => FetchFailure::Timeout,
                Failure::Network(why) => FetchFailure::Network(why),
            })?;
            if got.location && is_redirect(got.status) {
                return Err(FetchFailure::Network("unexpected redirect".to_owned()));
            }
            let body = match got.body {
                Body::Complete(bytes) => serde_json::from_slice(&bytes).ok(),
                Body::TooLarge if (200..300).contains(&got.status) => return Err(FetchFailure::Network("response too large".to_owned())),
                Body::TooLarge | Body::Skipped => None,
            };
            Ok(DecisionReply { status: got.status, body })
        }
    }
}

fn client(policy: Policy, system_proxy: bool) -> Result<Client, ModelHttpError> {
    let mut builder = bk_trust::client()
        .user_agent(concat!("Botkins/", env!("CARGO_PKG_VERSION")))
        .redirect(policy)
        .connect_timeout(CONNECT_WAIT)
        .pool_idle_timeout(IDLE_KEPT)
        .pool_max_idle_per_host(2);
    if !system_proxy {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|error| ModelHttpError(error.without_url().to_string()))
}

/// Whether a request may go there: https anywhere, or http to this computer alone (as `decisionEndpoint` has it).
fn allowed(url: &Url) -> bool {
    match url.scheme() {
        "https" => url.host_str().is_some_and(|host| !host.is_empty()),
        "http" => url.host_str().is_some_and(|host| {
            let host = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host).to_ascii_lowercase();
            host == "localhost" || host == "::1" || host.parse::<Ipv4Addr>().is_ok_and(|address| address.is_loopback())
        }),
        _ => false,
    }
}

/// A header's value as a text, as JavaScript's `String()` makes one of a string, number or boolean. Nothing else is sent.
fn header_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// What fetch (undici) takes for a redirect when it carries a `Location`.
fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

enum Failure {
    Timeout,
    /// A fixed word: a system code such as `ECONNREFUSED`, or a short phrase.
    Network(String),
}

enum Body {
    /// Not read: the status needs none.
    Skipped,
    Complete(Vec<u8>),
    TooLarge,
}

struct Got {
    status: u16,
    etag: Option<String>,
    location: bool,
    body: Body,
}

/// Sends `request` and reads the body `limit` allows for the status, all within `timeout`.
async fn send(request: RequestBuilder, timeout: Duration, limit: impl FnOnce(u16) -> Option<usize>) -> Result<Got, Failure> {
    let exchange = async {
        let mut response = request.send().await.map_err(|error| classify(&error))?;
        let status = response.status().as_u16();
        let etag = response.headers().get(ETAG).and_then(|tag| tag.to_str().ok()).filter(|tag| !tag.is_empty() && tag.len() <= ETAG_LIMIT).map(str::to_owned);
        let location = response.headers().contains_key(LOCATION);
        let body = match limit(status) {
            Some(most) => read(&mut response, most).await?,
            None => Body::Skipped,
        };
        Ok(Got { status, etag, location, body })
    };
    tokio::time::timeout(timeout.min(MAX_WAIT), exchange).await.unwrap_or(Err(Failure::Timeout))
}

/// The body up to `most` bytes. A longer one, by its length or by what arrives, is dropped with its connection.
async fn read(response: &mut Response, most: usize) -> Result<Body, Failure> {
    let declared = response.content_length();
    if declared.is_some_and(|length| length > most as u64) {
        return Ok(Body::TooLarge);
    }
    let mut out = Vec::with_capacity(declared.map_or(0, |length| length as usize).min(64 * 1024));
    while let Some(chunk) = response.chunk().await.map_err(|error| classify(&error))? {
        if out.len() + chunk.len() > most {
            return Ok(Body::TooLarge);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(Body::Complete(out))
}

/// Why a request failed, in one of a few words. The error's own text can carry the address, which can carry a key.
fn classify(error: &reqwest::Error) -> Failure {
    if error.is_timeout() {
        return Failure::Timeout;
    }
    if error.is_redirect() {
        return Failure::Network("unexpected redirect".to_owned());
    }
    if let Some(why) = bk_trust::certificate_failure(error) {
        return Failure::Network(why.to_owned());
    }
    let mut source: Option<&(dyn StdError + 'static)> = Some(error);
    while let Some(current) = source {
        if let Some(failed) = current.downcast_ref::<io::Error>() {
            use io::ErrorKind::{ConnectionAborted, ConnectionRefused, ConnectionReset, TimedOut};
            match failed.kind() {
                ConnectionRefused => return Failure::Network("ECONNREFUSED".to_owned()),
                ConnectionReset => return Failure::Network("ECONNRESET".to_owned()),
                ConnectionAborted => return Failure::Network("ECONNABORTED".to_owned()),
                TimedOut => return Failure::Network("ETIMEDOUT".to_owned()),
                _ => {}
            }
        }
        let text = current.to_string().to_ascii_lowercase();
        if text.contains("dns error") || text.contains("failed to lookup") {
            return Failure::Network("ENOTFOUND".to_owned());
        }
        if text.contains("certificate") || text.contains("tls") || text.contains("handshake") {
            return Failure::Network("TLS error".to_owned());
        }
        source = current.source();
    }
    Failure::Network("fetch failed".to_owned())
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        net::SocketAddr,
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::Instant,
    };

    use bk_models::{
        decisions::{Answer, Ask, Endpoint, decide},
        pricing::{LITELLM_URL, RateTable},
    };
    use serde_json::json;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        task::{JoinHandle, JoinSet},
    };

    use super::*;

    const SECRET: &str = "sk-live-0123456789";

    #[derive(Clone, Debug)]
    struct Seen {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl Seen {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers.iter().find(|(each, _)| each == name).map(|(_, value)| value.as_str())
        }
    }

    /// What the scripted server does with the next request it reads.
    enum Step {
        Reply(Vec<u8>),
        /// Reads the request and never answers.
        Hang,
        /// Sends these bytes, then stops.
        Partial(Vec<u8>),
        /// A chunked answer of about this many body bytes, with no length up front.
        Stream(usize),
    }

    fn http(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Step {
        let mut head = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\n", body.len());
        for (name, value) in headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        head.push_str("\r\n");
        let mut bytes = head.into_bytes();
        bytes.extend_from_slice(body);
        Step::Reply(bytes)
    }

    fn json_ok(body: &Value) -> Step {
        http("200 OK", &[("content-type", "application/json")], body.to_string().as_bytes())
    }

    /// A server on loopback that answers from a script, one step for each request in order, across connections.
    struct Server {
        addr: SocketAddr,
        seen: Arc<Mutex<Vec<Seen>>>,
        accepted: Arc<AtomicUsize>,
        task: JoinHandle<()>,
    }

    impl Server {
        async fn start(script: Vec<Step>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let script = Arc::new(Mutex::new(VecDeque::from(script)));
            let seen = Arc::new(Mutex::new(Vec::new()));
            let accepted = Arc::new(AtomicUsize::new(0));
            let task = tokio::spawn({
                let (seen, accepted) = (seen.clone(), accepted.clone());
                async move {
                    let mut connections = JoinSet::new();
                    while let Ok((stream, _)) = listener.accept().await {
                        accepted.fetch_add(1, Ordering::SeqCst);
                        connections.spawn(serve(stream, script.clone(), seen.clone()));
                    }
                }
            });
            Self { addr, seen, accepted, task }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.addr)
        }

        fn seen(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }

        fn accepted(&self) -> usize {
            self.accepted.load(Ordering::SeqCst)
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn serve(mut stream: TcpStream, script: Arc<Mutex<VecDeque<Step>>>, seen: Arc<Mutex<Vec<Seen>>>) {
        let mut buffer = Vec::new();
        while let Some(request) = read_request(&mut stream, &mut buffer).await {
            seen.lock().unwrap().push(request);
            let step = script.lock().unwrap().pop_front();
            match step.unwrap_or_else(|| http("500 Internal Server Error", &[], b"script ended")) {
                Step::Reply(bytes) => {
                    if stream.write_all(&bytes).await.is_err() {
                        return;
                    }
                }
                Step::Hang => std::future::pending::<()>().await,
                Step::Partial(bytes) => {
                    let _ = stream.write_all(&bytes).await;
                    std::future::pending::<()>().await;
                }
                Step::Stream(total) => {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n").await;
                    let chunk = format!("400\r\n{}\r\n", "x".repeat(1024));
                    for _ in 0..total.div_ceil(1024) {
                        if stream.write_all(chunk.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                    let _ = stream.write_all(b"0\r\n\r\n").await;
                }
            }
        }
    }

    async fn read_request(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Option<Seen> {
        let end = loop {
            if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                break at;
            }
            let mut chunk = [0u8; 4096];
            let read = stream.read(&mut chunk).await.ok().filter(|read| *read > 0)?;
            buffer.extend_from_slice(&chunk[..read]);
        };
        let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
        let mut lines = head.split("\r\n");
        let mut first = lines.next()?.split(' ');
        let (method, path) = (first.next()?.to_owned(), first.next()?.to_owned());
        let headers: Vec<(String, String)> =
            lines.filter_map(|line| line.split_once(": ")).map(|(name, value)| (name.to_ascii_lowercase(), value.to_owned())).collect();
        let length = headers.iter().find(|(name, _)| name == "content-length").and_then(|(_, value)| value.parse::<usize>().ok()).unwrap_or(0);
        let total = end + 4 + length;
        while buffer.len() < total {
            let mut chunk = [0u8; 4096];
            let read = stream.read(&mut chunk).await.ok().filter(|read| *read > 0)?;
            buffer.extend_from_slice(&chunk[..read]);
        }
        let body = buffer[end + 4..total].to_vec();
        buffer.drain(..total);
        Some(Seen { method, path, headers, body })
    }

    fn local() -> ModelHttp {
        ModelHttp::make(false).unwrap()
    }

    /// A loopback address nothing listens on.
    async fn closed_address() -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap()
    }

    const WAIT: Duration = Duration::from_secs(5);

    fn assert_send<T: Send>(_: &T) {}

    #[tokio::test]
    async fn price_fetch_gives_status_etag_and_json() {
        let server = Server::start(vec![http("200 OK", &[("etag", "\"v1\"")], br#"{"a":1}"#)]).await;
        let future = local().fetch(&server.url("/prices.json"), None, WAIT);
        assert_send(&future);
        let answer = future.await.unwrap();
        assert_eq!((answer.status, answer.etag.as_deref()), (200, Some("\"v1\"")));
        assert_eq!(answer.body.unwrap(), json!({ "a": 1 }));
        let seen = server.seen();
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("GET", "/prices.json"));
        assert_eq!(seen[0].header("accept"), Some("application/json"));
        assert!(seen[0].header("user-agent").is_some_and(|agent| agent.starts_with("Botkins/")));
        assert_eq!(seen[0].header("if-none-match"), None);
    }

    #[tokio::test]
    async fn price_fetch_sends_the_etag_and_reads_a_304_without_a_body() {
        let server = Server::start(vec![http("304 Not Modified", &[], b""), http("200 OK", &[], b"{}")]).await;
        let http = local();
        let answer = http.fetch(&server.url("/p"), Some("W/\"v1\""), WAIT).await.unwrap();
        assert_eq!((answer.status, answer.body.unwrap()), (304, Value::Null));
        // A tag that can't be a header is left out and the file is fetched whole.
        assert_eq!(http.fetch(&server.url("/p"), Some("bad\ntag"), WAIT).await.unwrap().status, 200);
        let seen = server.seen();
        assert_eq!(seen[0].header("if-none-match"), Some("W/\"v1\""));
        assert_eq!(seen[1].header("if-none-match"), None);
    }

    #[tokio::test]
    async fn price_fetch_reports_bad_bodies_and_statuses_and_reuses_one_connection() {
        let server = Server::start(vec![http("200 OK", &[], b"<html>"), http("503 Service Unavailable", &[], b"down"), json_ok(&json!([1]))]).await;
        let http = local();
        let first = http.fetch(&server.url("/p"), None, WAIT).await.unwrap();
        assert_eq!(first.status, 200);
        assert!(first.body.is_err());
        let second = http.fetch(&server.url("/p"), None, WAIT).await.unwrap();
        assert_eq!(second.status, 503);
        assert_eq!(http.fetch(&server.url("/p"), None, WAIT).await.unwrap().body.unwrap(), json!([1]));
        assert_eq!(server.accepted(), 1);
    }

    #[tokio::test]
    async fn price_fetch_refuses_a_body_past_the_limit_by_length_or_by_stream() {
        let server = Server::start(vec![http("200 OK", &[], &[b' '; 5000]), Step::Stream(5000), json_ok(&json!({}))]).await;
        let http = ModelHttp { price_limit: 1000, ..local() };
        assert_eq!(http.fetch(&server.url("/p"), None, WAIT).await.unwrap_err(), "response too large");
        assert_eq!(http.fetch(&server.url("/p"), None, WAIT).await.unwrap_err(), "response too large");
        assert_eq!(http.fetch(&server.url("/p"), None, WAIT).await.unwrap().status, 200);
    }

    #[tokio::test]
    async fn the_time_given_covers_the_body_too() {
        let partial = b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n0123456789".to_vec();
        let server = Server::start(vec![Step::Partial(partial.clone()), Step::Hang, Step::Partial(partial)]).await;
        let http = local();
        let started = Instant::now();
        let price = http.fetch(&server.url("/p"), None, Duration::from_millis(200)).await.unwrap_err();
        assert!(price.starts_with("took longer than"), "{price}");
        assert!(matches!(http.post(&server.url("/d"), &Map::new(), "{}", Duration::from_millis(200)).await, Err(FetchFailure::Timeout)));
        assert!(matches!(http.post(&server.url("/d"), &Map::new(), "{}", Duration::from_millis(200)).await, Err(FetchFailure::Timeout)));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn a_dropped_call_closes_its_connection_and_leaves_the_client_usable() {
        let server = Server::start(vec![Step::Hang, json_ok(&json!({ "ok": true }))]).await;
        let http = local();
        let abandoned = tokio::time::timeout(Duration::from_millis(100), http.post(&server.url("/d"), &Map::new(), "{}", WAIT)).await;
        assert!(abandoned.is_err());
        let reply = http.post(&server.url("/d"), &Map::new(), "{}", WAIT).await.unwrap();
        assert_eq!((reply.status, reply.body), (200, Some(json!({ "ok": true }))));
        assert_eq!(server.accepted(), 2);
    }

    #[tokio::test]
    async fn price_fetch_follows_a_few_redirects_to_this_computer_only() {
        let hop = |to: &str| http("302 Found", &[("location", to)], b"");
        let server = Server::start(vec![
            hop("/next"),
            json_ok(&json!({ "moved": true })),
            hop("http://example.invalid/prices.json"),
            hop("/again"),
            hop("/again"),
            hop("/again"),
            hop("/again"),
            hop("/again"),
            hop("/again"),
            hop("/again"),
        ])
        .await;
        let http = local();
        let answer = http.fetch(&server.url("/start"), None, WAIT).await.unwrap();
        assert_eq!(answer.body.unwrap(), json!({ "moved": true }));
        assert_eq!(server.seen().iter().map(|seen| seen.path.clone()).collect::<Vec<_>>(), ["/start", "/next"]);
        assert_eq!(http.fetch(&server.url("/start"), None, WAIT).await.unwrap_err(), "unexpected redirect");
        let looped = http.fetch(&server.url("/start"), None, WAIT).await;
        assert!(looped.is_err());
        // The first request of a chain and its five followed hops, and no more.
        assert_eq!(server.seen().len(), 2 + 1 + 1 + MAX_REDIRECTS);
    }

    #[tokio::test]
    async fn cleartext_is_refused_off_this_computer_before_anything_is_sent() {
        let http = local();
        assert!(http.fetch("http://example.com/prices.json", None, WAIT).await.is_err());
        assert!(http.fetch("file:///etc/passwd", None, WAIT).await.is_err());
        assert!(http.fetch("not a url", None, WAIT).await.is_err());
        let refused = http.post("http://example.com/decisions", &Map::new(), "{}", WAIT).await;
        assert!(matches!(refused, Err(FetchFailure::Network(_))), "{refused:?}");
    }

    #[tokio::test]
    async fn a_decision_post_sends_the_body_and_the_connections_headers() {
        let server = Server::start(vec![json_ok(&json!({ "answers": {} }))]).await;
        let headers = json!({ "authorization": format!("Bearer {SECRET}"), "Content-Type": "application/json; charset=utf-8", "x-count": 3, "x-skip": null, "content-length": "1" });
        let body = r#"{"model":"m","state":{},"questions":{}}"#;
        let future = local().post(&server.url("/api/alpha/decisions?v=1"), headers.as_object().unwrap(), body, WAIT);
        assert_send(&future);
        let reply = future.await.unwrap();
        assert_eq!((reply.status, reply.body), (200, Some(json!({ "answers": {} }))));
        let seen = &server.seen()[0];
        assert_eq!((seen.method.as_str(), seen.path.as_str()), ("POST", "/api/alpha/decisions?v=1"));
        assert_eq!(seen.body, body.as_bytes());
        assert_eq!(seen.header("authorization"), Some(format!("Bearer {SECRET}").as_str()));
        assert_eq!(seen.header("content-type"), Some("application/json; charset=utf-8"));
        assert_eq!((seen.header("accept"), seen.header("x-count"), seen.header("x-skip")), (Some("application/json"), Some("3"), None));
    }

    #[tokio::test]
    async fn a_decision_never_follows_a_redirect_and_the_target_is_not_asked() {
        let target = Server::start(vec![json_ok(&json!({ "answers": {} }))]).await;
        let server = Server::start(vec![http("307 Temporary Redirect", &[("location", &target.url("/steal"))], b"")]).await;
        let headers = json!({ "authorization": format!("Bearer {SECRET}") });
        let outcome = local().post(&server.url("/d"), headers.as_object().unwrap(), "{}", WAIT).await;
        assert!(matches!(&outcome, Err(FetchFailure::Network(why)) if why == "unexpected redirect"), "{outcome:?}");
        assert_eq!((target.accepted(), target.seen().len()), (0, 0));
    }

    #[tokio::test]
    async fn a_decision_gives_error_statuses_with_json_bodies_and_limits_big_ones() {
        let error = json!({ "error": { "message": "bad key" } });
        let server = Server::start(vec![
            http("401 Unauthorized", &[], error.to_string().as_bytes()),
            http("500 Oops", &[], b"not json"),
            http("200 OK", &[], &[b' '; 3000]),
            http("500 Oops", &[], &[b' '; 3000]),
        ])
        .await;
        let http = ModelHttp { decision_limit: 1000, ..local() };
        let ask = || http.post(&server.url("/d"), &Map::new(), "{}", WAIT);
        let reply = ask().await.unwrap();
        assert_eq!((reply.status, reply.body), (401, Some(error)));
        let reply = ask().await.unwrap();
        assert_eq!((reply.status, reply.body), (500, None));
        assert!(matches!(ask().await, Err(FetchFailure::Network(why)) if why == "response too large"));
        let reply = ask().await.unwrap();
        assert_eq!((reply.status, reply.body), (500, None));
    }

    #[tokio::test]
    async fn a_certificate_that_is_not_trusted_is_said_to_be_that() {
        let url = format!("https://{}/d", bk_trust::testing::untrusted_server().await);
        let http = local();
        let failure = http.post(&url, &Map::new(), "{}", WAIT).await.unwrap_err();
        assert!(matches!(&failure, FetchFailure::Network(why) if why == "its certificate isn't trusted on this computer"), "{failure:?}");
        assert_eq!(http.fetch(&url, None, WAIT).await.unwrap_err(), "its certificate isn't trusted on this computer");
    }

    #[tokio::test]
    async fn errors_say_a_word_and_never_the_address_or_a_key() {
        let address = closed_address().await;
        let url = format!("http://{address}/providers/microsoft/v1/systemone?api-key={SECRET}");
        let headers = json!({ "authorization": format!("Bearer {SECRET}") });
        let http = local();
        let failure = http.post(&url, headers.as_object().unwrap(), "{}", WAIT).await.unwrap_err();
        assert!(matches!(&failure, FetchFailure::Network(why) if why == "ECONNREFUSED"), "{failure:?}");
        let price = http.fetch(&url, None, WAIT).await.unwrap_err();
        assert_eq!(price, "ECONNREFUSED");
        for text in [format!("{failure:?}"), price] {
            assert!(!text.contains(SECRET) && !text.contains(&address.port().to_string()), "{text}");
        }
        let bad = json!({ "bad name": SECRET });
        let refused = http.post(&url, bad.as_object().unwrap(), "{}", WAIT).await.unwrap_err();
        assert!(matches!(&refused, FetchFailure::Network(why) if why == "invalid header"), "{refused:?}");
        assert!(!format!("{refused:?}").contains(SECRET));
    }

    #[tokio::test]
    async fn bk_models_decide_reads_answers_and_names_failures_without_the_key() {
        let state = json!({ "message": "hello" });
        let questions = json!({ "needs_planning": { "type": "boolean", "instructions": "Plan?", "optional": true } });
        let reply = json!({ "answers": { "needs_planning": { "noul": 0.9 } }, "usage": { "input_tokens": 12, "output_tokens": 1 } });
        let server =
            Server::start(vec![json_ok(&reply), http("401 Unauthorized", &[], br#"{"error":{"message":"bad key sk-live-0123456789"}}"#), Step::Hang]).await;
        let http = local();
        let ask = |url: String, timeout: Duration| {
            let endpoint = Endpoint { url, headers: Some(json!({ "authorization": format!("Bearer {SECRET}") })), secrets: Some(json!([SECRET])) };
            let (http, state, questions) = (http.clone(), state.clone(), questions.clone());
            async move { decide(&http, Ask { endpoint: &endpoint, model: "decider-1", state: &state, questions: &questions, timeout }, &|| bk_base::now_ms()).await }
        };

        let decided = ask(server.url("/decisions"), WAIT).await.unwrap();
        assert_eq!(decided.answers["needs_planning"], Answer::Noul { p: 0.9 });
        assert_eq!((decided.usage.input, decided.usage.output, decided.model.as_str()), (12.0, 1.0, "decider-1"));
        let sent: Value = serde_json::from_slice(&server.seen()[0].body).unwrap();
        assert_eq!(sent, json!({ "model": "decider-1", "state": state, "questions": { "needs_planning": { "type": "noul", "instructions": "Plan?" } } }));

        let unauthorized = ask(server.url("/decisions"), WAIT).await.unwrap_err();
        assert_eq!(unauthorized.code(), Some("DECISION_AUTH"));
        assert!(!unauthorized.message().contains(SECRET), "{}", unauthorized.message());

        let slow = ask(server.url("/decisions"), Duration::from_millis(150)).await.unwrap_err();
        assert_eq!(slow.code(), Some("DECISION_TIMEOUT"));

        let address = closed_address().await;
        let unreachable = ask(format!("http://{address}/decisions?api-key={SECRET}"), WAIT).await.unwrap_err();
        assert_eq!(unreachable.code(), Some("DECISION_NETWORK"));
        assert_eq!(unreachable.message(), "Couldn't reach the decision model: ECONNREFUSED");
    }

    /// A price file with as many chat models as the shipped one, so a refresh doesn't take it for a broken download.
    fn price_file() -> Value {
        let mut models = Map::new();
        for index in 0..RateTable::shipped().len() {
            models.insert(format!("zz-model-{index}"), json!({ "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6 }));
        }
        Value::Object(models)
    }

    #[tokio::test]
    async fn bk_models_price_refresh_saves_revalidates_and_keeps_its_prices_on_failure() {
        const DAY: i64 = 86_400_000;
        let server = Server::start(vec![
            http("200 OK", &[("etag", "\"v1\""), ("content-type", "application/json")], price_file().to_string().as_bytes()),
            http("304 Not Modified", &[], b""),
            http("503 Service Unavailable", &[], b"down"),
        ])
        .await;
        let http = ModelHttp { reroute: Some((LITELLM_URL.to_owned(), server.url("/prices.json"))), ..local() };
        let dir = tempfile::tempdir().unwrap();
        let logged = Mutex::new(Vec::<String>::new());
        let log = |line: &str| logged.lock().unwrap().push(line.to_owned());
        let mut prices = PriceRefresh::open(dir.path());
        assert_eq!(prices.source().kind, "shipped");

        let start = 10 * DAY;
        fn send<F: Future + Send>(future: F) -> F {
            future
        }
        assert!(send(http.refresh_prices(&mut prices, &Value::Null, start, &log)).await);
        assert_eq!((prices.source().kind, prices.source().fetched_at), ("litellm", Some(start)));
        assert!(dir.path().join("pricing/prices.json").exists() && dir.path().join("pricing/meta.json").exists());

        // Not due: no request.
        assert!(!http.refresh_prices(&mut prices, &Value::Null, start + DAY / 2, &log).await);
        assert_eq!(server.seen().len(), 1);

        // Due: revalidates with the saved tag and the 304 only moves the date.
        assert!(!http.refresh_prices(&mut prices, &Value::Null, start + 2 * DAY, &log).await);
        assert_eq!(server.seen()[1].header("if-none-match"), Some("\"v1\""));
        assert_eq!(PriceRefresh::open(dir.path()).source().fetched_at, Some(start + 2 * DAY));

        // A failure changes nothing and is logged without the address.
        assert!(!http.refresh_prices(&mut prices, &Value::Null, start + 4 * DAY, &log).await);
        assert_eq!(prices.source().kind, "litellm");
        let lines = logged.lock().unwrap().clone();
        assert_eq!(lines, ["pricing: couldn't refresh prices (HTTP 503); keeping the ones in use"]);
        assert_eq!(server.accepted(), 1);
    }

    #[tokio::test]
    async fn bk_models_price_refresh_keeps_the_shipped_prices_when_unreachable() {
        let address = closed_address().await;
        let http = ModelHttp { reroute: Some((LITELLM_URL.to_owned(), format!("http://{address}/prices.json?token={SECRET}"))), ..local() };
        let dir = tempfile::tempdir().unwrap();
        let logged = Mutex::new(Vec::<String>::new());
        let log = |line: &str| logged.lock().unwrap().push(line.to_owned());
        let mut prices = PriceRefresh::open(dir.path());
        assert!(!http.refresh_prices(&mut prices, &Value::Null, 1_000, &log).await);
        assert_eq!(prices.source().kind, "shipped");
        assert!(!dir.path().join("pricing/prices.json").exists());
        assert_eq!(logged.lock().unwrap().clone(), ["pricing: couldn't refresh prices (ECONNREFUSED); keeping the ones in use"]);
    }

    #[test]
    fn new_builds_without_the_network() {
        assert!(ModelHttp::new().is_ok());
    }
}
