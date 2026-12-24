//! Requests with a deadline and the turn's Stop (`send`, `bounded` and `readBody` of `images/common.mjs`).
//!
//! The network is one trait, [`Transport`], so a test plays a provider with a list of answers and a
//! local listener plays one over real sockets. A request that carries a key never follows a
//! redirect; a picture a provider left at an address is read with no key, and only from a public
//! address.

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use bk_base::{Value, js};
use bk_core::BoxFuture;
use futures_util::{Stream, StreamExt};
use tokio_util::sync::CancellationToken;

use crate::{
    common::clean_detail,
    error::{ImageError, Kind},
};

/// The most bytes a JSON answer may have (base64 pictures inside it, four at most).
pub const MAX_ANSWER_BYTES: usize = 4 * 36 * 1024 * 1024;
/// How long one request may take. Providers say a picture can take minutes.
pub const REQUEST_MS: u64 = 6 * 60_000;

/// What a request does with an answer that sends it somewhere else.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Redirect {
    /// It is an error, so a key is never sent to an address nobody chose.
    Refuse,
    /// It is followed, but only to a public `https` address.
    Public,
}

/// A part of a form.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Part {
    Field { name: String, value: String },
    File { name: String, filename: String, mime: String, bytes: Vec<u8> },
}

/// The body of a request.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Body {
    #[default]
    None,
    /// Text that was written out already (JSON).
    Text(String),
    /// `multipart/form-data`.
    Form(Vec<Part>),
}

impl Body {
    /// The body as the bytes that are sent, with the content type a form needs.
    pub fn encode(&self, boundary: &str) -> (Vec<u8>, Option<String>) {
        match self {
            Body::None => (Vec::new(), None),
            Body::Text(text) => (text.clone().into_bytes(), None),
            Body::Form(parts) => {
                let mut out = Vec::new();
                for part in parts {
                    out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                    match part {
                        Part::Field { name, value } => {
                            out.extend_from_slice(format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n{value}\r\n", escaped(name)).as_bytes());
                        }
                        Part::File { name, filename, mime, bytes } => {
                            out.extend_from_slice(
                                format!(
                                    "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: {mime}\r\n\r\n",
                                    escaped(name),
                                    escaped(filename)
                                )
                                .as_bytes(),
                            );
                            out.extend_from_slice(bytes);
                            out.extend_from_slice(b"\r\n");
                        }
                    }
                }
                out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
                (out, Some(format!("multipart/form-data; boundary={boundary}")))
            }
        }
    }
}

/// A name in a form's header: a quote or a line break would end it early.
fn escaped(name: &str) -> String {
    name.replace('\n', "%0A").replace('\r', "%0D").replace('"', "%22")
}

/// One request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Body,
    pub redirect: Redirect,
}

impl Request {
    pub fn get(url: impl Into<String>) -> Self {
        Self { method: "GET", url: url.into(), headers: Vec::new(), body: Body::None, redirect: Redirect::Refuse }
    }

    pub fn post(url: impl Into<String>, body: Body) -> Self {
        Self { method: "POST", body, ..Self::get(url) }
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub fn headers(mut self, headers: &[(String, String)]) -> Self {
        self.headers.extend(headers.iter().cloned());
        self
    }

    pub fn following(mut self) -> Self {
        self.redirect = Redirect::Public;
        self
    }
}

/// Why a request didn't get an answer: `code` is what a system says ("ECONNREFUSED").
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    pub code: Option<String>,
    pub message: String,
}

pub type Chunks = Pin<Box<dyn Stream<Item = Result<Vec<u8>, Failure>> + Send>>;

/// An answer whose body is still on its way.
pub struct Response {
    pub status: u16,
    /// Names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: Chunks,
}

impl Response {
    /// An answer that has its whole body.
    pub fn whole(status: u16, headers: Vec<(String, String)>, body: Vec<u8>) -> Self {
        Self { status, headers, body: Box::pin(futures_util::stream::iter(std::iter::once(Ok(body)))) }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

/// The network. A test replaces it.
pub trait Transport: Send + Sync {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Failure>>;
}

/// An answer, read.
#[derive(Clone, Debug)]
pub struct Answer {
    pub status: u16,
    /// The body as JSON, or nothing when it isn't.
    pub json: Option<Value>,
    pub text: String,
    pub bytes: Vec<u8>,
}

impl Answer {
    /// The JSON, or null.
    pub fn json(&self) -> &Value {
        static NULL: Value = Value::Null;
        self.json.as_ref().unwrap_or(&NULL)
    }

    /// Whether the status is 2xx.
    pub fn ok(&self) -> bool {
        (200..=299).contains(&self.status)
    }
}

/// How one request is bounded.
#[derive(Clone, Debug, Default)]
pub struct Limits {
    /// Ends when the person stops the turn.
    pub cancel: Option<CancellationToken>,
    /// The deadline; [`REQUEST_MS`] when none is given.
    pub timeout: Option<Duration>,
    /// Texts that must not leave this module, besides what looks like a key.
    pub secrets: Vec<String>,
    /// The most bytes of an answer; [`MAX_ANSWER_BYTES`] when none is given.
    pub max: Option<usize>,
}

impl Limits {
    pub fn new(cancel: &CancellationToken, timeout: Option<Duration>, secrets: &[String]) -> Self {
        Self { cancel: Some(cancel.clone()), timeout, secrets: secrets.to_vec(), max: None }
    }

    pub fn max(mut self, max: usize) -> Self {
        self.max = Some(max);
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }
}

/// Runs `work` with a deadline and the caller's stop. A stop is "stopped", the deadline "timeout".
pub async fn bounded<T>(work: impl Future<Output = Result<T, ImageError>>, limits: &Limits) -> Result<T, ImageError> {
    let stopped = limits.cancel.clone().unwrap_or_default();
    if stopped.is_cancelled() {
        return Err(ImageError::new(Kind::Stopped));
    }
    let deadline = limits.timeout.unwrap_or(Duration::from_millis(REQUEST_MS));
    tokio::select! {
        biased;
        () = stopped.cancelled() => Err(ImageError::new(Kind::Stopped)),
        () = tokio::time::sleep(deadline) => Err(ImageError::new(Kind::Timeout)),
        done = work => done,
    }
}

/// Reads a body, refusing one larger than `max`.
pub async fn read_body(mut response: Response, max: usize) -> Result<Vec<u8>, ImageError> {
    let too_large = || ImageError::with(Kind::Invalid, Kind::Invalid.words(), "The answer is too large.");
    if let Some(declared) = response.header("content-length") {
        let declared = js::parse_number(declared);
        if declared.is_finite() && declared > max as f64 {
            return Err(too_large());
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = response.body.next().await {
        let chunk = chunk.map_err(|failure| transport_error(&failure, &[]))?;
        if out.len() + chunk.len() > max {
            return Err(too_large());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// A network failure as the item shows it.
pub fn transport_error(failure: &Failure, secrets: &[String]) -> ImageError {
    let said = failure.code.as_deref().unwrap_or(&failure.message);
    ImageError::with(Kind::Provider, "Couldn't reach the image provider.", clean_detail(said, secrets))
}

/// The body as JSON, or nothing when it isn't.
pub fn as_json(text: &str) -> Option<Value> {
    serde_json::from_str(text).ok()
}

/// One request with the deadline and the stop. The caller judges the status.
pub async fn send(transport: &dyn Transport, request: Request, limits: &Limits) -> Result<Answer, ImageError> {
    let max = limits.max.unwrap_or(MAX_ANSWER_BYTES);
    bounded(
        async {
            let response = transport.send(request).await.map_err(|failure| transport_error(&failure, &limits.secrets))?;
            let status = response.status;
            let bytes = read_body(response, max).await?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            Ok(Answer { status, json: as_json(&text), text, bytes })
        },
        limits,
    )
    .await
}

/// Sends a request nobody waits for (a stop that reaches the provider's own queue).
pub fn fire(transport: &Arc<dyn Transport>, request: Request) {
    let transport = transport.clone();
    tokio::spawn(async move {
        let _ = transport.send(request).await;
    });
}

/// A network that reaches nothing, for a host whose network couldn't start: every request fails and says so.
pub struct Closed;

impl Transport for Closed {
    fn send(&self, _request: Request) -> BoxFuture<Result<Response, Failure>> {
        Box::pin(async { Err(Failure { code: None, message: "The network couldn't start.".into() }) })
    }
}

// ── The real network ────────────────────────────────────────────────────────────────────────────

/// What the person's computer reaches over the network.
pub struct Network {
    refusing: reqwest::Client,
    public: reqwest::Client,
}

impl Network {
    pub fn new() -> Result<Self, ImageError> {
        let failed = |error: reqwest::Error| ImageError::with(Kind::Setup, "The network couldn't start.", clean_detail(&error.to_string(), &[]));
        let refusing = bk_trust::client().redirect(reqwest::redirect::Policy::none()).build().map_err(failed)?;
        let public = bk_trust::client()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                let reachable =
                    attempt.previous().len() < 10 && attempt.url().scheme() == "https" && attempt.url().host_str().is_some_and(|host| !is_private_host(host));
                if reachable { attempt.follow() } else { attempt.error("the picture moved to an address that isn't public") }
            }))
            .dns_resolver(Arc::new(PublicOnly))
            .build()
            .map_err(failed)?;
        Ok(Self { refusing, public })
    }
}

impl Transport for Network {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Failure>> {
        let client = if request.redirect == Redirect::Public { self.public.clone() } else { self.refusing.clone() };
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|error| Failure { code: None, message: error.to_string() })?;
            let boundary = format!("----botkins{}", bk_base::uuid().replace('-', ""));
            let (bytes, form) = request.body.encode(&boundary);
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(content_type) = form {
                builder = builder.header("content-type", content_type);
            }
            if request.body != Body::None {
                builder = builder.body(bytes);
            }
            let response = builder.send().await.map_err(failure_of)?;
            let status = response.status().as_u16();
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let body = futures_util::stream::unfold(response, |mut response| async move {
                match response.chunk().await {
                    Ok(Some(chunk)) => Some((Ok(chunk.to_vec()), response)),
                    Ok(None) => None,
                    Err(error) => Some((Err(failure_of(error)), response)),
                }
            });
            Ok(Response { status, headers, body: Box::pin(body) })
        })
    }
}

/// What a system says of a failed request, as Node names it.
fn failure_of(error: reqwest::Error) -> Failure {
    if let Some(why) = bk_trust::certificate_failure(&error) {
        return Failure { code: None, message: why.into() };
    }
    let mut code = None;
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&error);
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            code = match io.kind() {
                std::io::ErrorKind::ConnectionRefused => Some("ECONNREFUSED"),
                std::io::ErrorKind::ConnectionReset => Some("ECONNRESET"),
                std::io::ErrorKind::TimedOut => Some("ETIMEDOUT"),
                std::io::ErrorKind::NotFound => Some("ENOTFOUND"),
                _ => None,
            };
        }
        if cause.to_string().contains("dns error") {
            code = Some("ENOTFOUND");
        }
        source = cause.source();
    }
    Failure { code: code.map(str::to_owned), message: "fetch failed".into() }
}

/// Resolves a name only to addresses of the public internet.
struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let public: Vec<SocketAddr> = found.filter(|address| !is_private_ip(address.ip())).collect();
            if public.is_empty() {
                return Err("the name stands for an address that isn't public".into());
            }
            Ok(Box::new(public.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Whether a host, as a web address writes it, is this computer or the private network.
pub fn is_private_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".lan")
        || !host.contains('.') && host.parse::<IpAddr>().is_err()
    {
        return true;
    }
    host.parse::<IpAddr>().is_ok_and(is_private_ip)
}

/// Whether an address is not on the public internet.
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_private_v4(ip),
        IpAddr::V6(ip) => ip.to_ipv4_mapped().is_some_and(is_private_v4) || is_private_v6(ip),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || a == 0
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_certificate_that_is_not_trusted_is_said_to_be_that() {
        let url = format!("https://{}/", bk_trust::testing::untrusted_server().await);
        let failed = Network::new().expect("a network").send(Request::get(url)).await;
        assert_eq!(failed.err().map(|failure| failure.message).as_deref(), Some("its certificate isn't trusted on this computer"));
    }

    #[test]
    fn private_places_are_told_from_public_ones() {
        for private in [
            "localhost",
            "a.localhost",
            "printer.local",
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "[::1]",
            "[fd12::1]",
            "[fe80::1]",
            "[::ffff:127.0.0.1]",
            "0.0.0.0",
            "100.64.0.1",
            "intranet",
        ] {
            assert!(is_private_host(private), "{private}");
        }
        for public in ["example.com", "api.openai.com", "8.8.8.8", "172.32.0.1", "[2606:4700::1111]", "100.128.0.1"] {
            assert!(!is_private_host(public), "{public}");
        }
    }

    #[test]
    fn a_form_is_written_part_by_part() {
        let body = Body::Form(vec![
            Part::Field { name: "model".into(), value: "m".into() },
            Part::File { name: "image".into(), filename: "a.png".into(), mime: "image/png".into(), bytes: vec![1, 2] },
        ]);
        let (bytes, content_type) = body.encode("XX");
        assert_eq!(content_type.as_deref(), Some("multipart/form-data; boundary=XX"));
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.starts_with("--XX\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nm\r\n--XX\r\n"));
        assert!(text.contains("name=\"image\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n"));
        assert!(text.ends_with("\r\n--XX--\r\n"));
    }

    #[tokio::test]
    async fn an_answer_larger_than_the_limit_is_cut_off_while_it_is_read() {
        let pieces: Vec<Result<Vec<u8>, Failure>> = vec![Ok(vec![0; 600]), Ok(vec![0; 600]), Ok(vec![0; 600])];
        let response = Response { status: 200, headers: vec![], body: Box::pin(futures_util::stream::iter(pieces)) };
        let error = read_body(response, 1000).await.unwrap_err();
        assert_eq!((error.kind, error.detail.as_deref()), (Kind::Invalid, Some("The answer is too large.")));
        let declared = Response::whole(200, vec![("content-length".into(), "5000".into())], vec![]);
        assert_eq!(read_body(declared, 1000).await.unwrap_err().kind, Kind::Invalid);
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_ends_at_its_deadline_or_when_it_is_stopped() {
        let limits = Limits { timeout: Some(Duration::from_secs(5)), ..Limits::default() };
        let slow = bounded(std::future::pending::<Result<(), ImageError>>(), &limits).await.unwrap_err();
        assert_eq!(slow.kind, Kind::Timeout);
        let cancel = CancellationToken::new();
        let limits = Limits::new(&cancel, None, &[]);
        cancel.cancel();
        assert_eq!(bounded(async { Ok(()) }, &limits).await.unwrap_err().kind, Kind::Stopped);
    }
}
