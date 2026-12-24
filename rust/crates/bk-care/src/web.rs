//! The network, as the care of the host needs it: one request, one answer. Tests give their own
//! (a listener on this computer); the real one is [`Net`].

use std::{collections::BTreeMap, time::Duration};

use bk_core::BoxFuture;

/// A request. Redirects are followed only when `follow` says so; otherwise the answer is the
/// redirect itself, as `fetch(url, { redirect: "manual" })` gives it.
#[derive(Clone, Debug)]
pub struct WebRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub follow: bool,
    pub timeout: Duration,
}

impl WebRequest {
    pub fn new(method: &'static str, url: impl Into<String>, timeout: Duration) -> Self {
        Self { method, url: url.into(), headers: Vec::new(), body: None, follow: true, timeout }
    }
}

/// An answer, with header names in lower case.
#[derive(Clone, Debug, Default)]
pub struct WebResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl WebResponse {
    /// Whether the status is one of success (`response.ok`).
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

/// Why nothing came: what JavaScript's `error.cause?.code ?? error.name` would say ("ECONNREFUSED",
/// "TimeoutError"), or in words what is wrong with a certificate. It is for a person to read in a
/// sentence, and for nothing else.
pub type WebFailure = String;

/// Sends requests.
pub trait Web: Send + Sync {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>>;
}

/// The real network.
pub struct Net {
    client: reqwest::Client,
}

const MOST_REDIRECTS: usize = 20;

impl Net {
    pub fn new() -> Self {
        let client = bk_trust::client().redirect(reqwest::redirect::Policy::none()).user_agent("Botkins").build().unwrap_or_default();
        Self { client }
    }
}

impl Default for Net {
    fn default() -> Self {
        Self::new()
    }
}

fn failure(error: &reqwest::Error) -> WebFailure {
    if error.is_timeout() {
        return "TimeoutError".into();
    }
    if let Some(why) = bk_trust::certificate_failure(error) {
        return why.into();
    }
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(next) = source {
        if let Some(io) = next.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
                std::io::ErrorKind::ConnectionReset => "ECONNRESET",
                std::io::ErrorKind::TimedOut => "ETIMEDOUT",
                _ => "ENOTFOUND",
            }
            .into();
        }
        source = next.source();
    }
    if error.is_connect() { "ENOTFOUND".into() } else { "TypeError".into() }
}

impl Web for Net {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let client = self.client.clone();
        Box::pin(async move {
            let mut url = request.url.clone();
            for _ in 0..=MOST_REDIRECTS {
                let method = reqwest::Method::from_bytes(request.method.as_bytes()).unwrap_or(reqwest::Method::GET);
                let mut builder = client.request(method, &url).timeout(request.timeout);
                for (name, value) in &request.headers {
                    builder = builder.header(name, value);
                }
                if let Some(body) = &request.body {
                    builder = builder.body(body.clone());
                }
                let response = builder.send().await.map_err(|error| failure(&error))?;
                let status = response.status().as_u16();
                let headers: BTreeMap<String, String> =
                    response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
                if request.follow
                    && (300..400).contains(&status)
                    && let Some(location) = headers.get("location")
                {
                    match reqwest::Url::parse(&url).and_then(|base| base.join(location)) {
                        Ok(next) => {
                            url = next.to_string();
                            continue;
                        }
                        Err(_) => return Err("ERR_INVALID_URL".into()),
                    }
                }
                let body = if request.method == "HEAD" { Vec::new() } else { response.bytes().await.map_err(|error| failure(&error))?.to_vec() };
                return Ok(WebResponse { status, headers, body });
            }
            Err("ERR_TOO_MANY_REDIRECTS".into())
        })
    }
}
