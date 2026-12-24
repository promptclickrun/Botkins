//! What this crate needs of the network: one request, one reply, and nothing kept between them.
//!
//! The clients of Link, Shop and the merchants talk through this, so a test can answer them from a
//! local listener and the host can give them its own way out.

use std::time::Duration;

use bk_base::{Error, Result};
use bk_core::BoxFuture;

/// A request. Redirects are never followed: a reply that redirects is the reply.
#[derive(Clone, Debug)]
pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
    /// The most bytes of a reply that are read. More is refused with the code `too_large`.
    pub max_body: usize,
}

impl Request {
    pub fn new(method: &'static str, url: impl Into<String>) -> Self {
        Self { method, url: url.into(), headers: Vec::new(), body: None, timeout: Duration::from_secs(30), max_body: 4 * 1024 * 1024 }
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = Some(body.into());
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
}

/// A reply.
#[derive(Clone, Debug, Default)]
pub struct Reply {
    pub status: u16,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// The way out to the network.
pub trait Http: Send + Sync {
    /// Sends a request. A reply of any status is `Ok`. No answer at all is an error.
    fn send(&self, request: Request) -> BoxFuture<Result<Reply>>;
}

/// The network as `reqwest` has it.
pub struct Network(reqwest::Client);

impl Network {
    pub fn new() -> Result<Self> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map(Self)
            .map_err(|error| Error::system(format!("The network could not be set up: {error}")))
    }
}

impl Http for Network {
    fn send(&self, request: Request) -> BoxFuture<Result<Reply>> {
        let client = self.0.clone();
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| Error::new("Unknown request method."))?;
            let mut builder = client.request(method, &request.url).timeout(request.timeout);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let mut response = builder.send().await.map_err(|error| Error::coded("network_error", error.without_url().to_string()))?;
            let status = response.status().as_u16();
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| Error::coded("network_error", error.without_url().to_string()))? {
                if body.len() + chunk.len() > request.max_body {
                    return Err(Error::coded("too_large", "The reply is larger than allowed."));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Reply { status, headers, body })
        })
    }
}
