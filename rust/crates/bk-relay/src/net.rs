//! The one way this crate reaches a web address: a small seam, so the tests answer in place of the network.
//!
//! The push route, the shared spaces' links and the relay's own settings all send requests through [`Net`]. [`Http`] is the real one.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

/// One request.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    /// "GET", "POST", "PUT" or "DELETE".
    pub method: &'static str,
    /// The whole address.
    pub url: String,
    /// The headers, in the order they are made.
    pub headers: Vec<(String, String)>,
    /// What is sent, if anything.
    pub body: Option<Vec<u8>>,
    /// Give up after this long, in milliseconds.
    pub timeout_ms: i64,
}

/// What came back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    /// The HTTP status.
    pub status: u16,
    /// The body, as far as it was read.
    pub body: Vec<u8>,
}

/// A request that went nowhere: it could not connect, ran out of time, or the address was not one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unreached;

/// What an answer is waited for with.
pub type Reply<'a> = Pin<Box<dyn Future<Output = Result<Answer, Unreached>> + Send + 'a>>;

/// Sends requests.
pub trait Net: Send + Sync {
    /// Sends one request and waits for the answer.
    fn send(&self, call: Call) -> Reply<'_>;
}

/// The real network, through the system's roots of trust.
pub struct Http {
    client: reqwest::Client,
}

impl Http {
    /// A client with no redirects followed: the relay answers where it means to.
    pub fn new() -> Self {
        Self { client: reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap_or_default() }
    }
}

impl Default for Http {
    fn default() -> Self {
        Self::new()
    }
}

impl Net for Http {
    fn send(&self, call: Call) -> Reply<'_> {
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(call.method.as_bytes()).map_err(|_| Unreached)?;
            let mut request = self.client.request(method, &call.url).timeout(Duration::from_millis(call.timeout_ms.max(1) as u64));
            for (name, value) in &call.headers {
                request = request.header(name, value);
            }
            if let Some(body) = call.body {
                request = request.body(body);
            }
            let response = request.send().await.map_err(|_| Unreached)?;
            let status = response.status().as_u16();
            let body = response.bytes().await.map(|body| body.to_vec()).unwrap_or_default();
            Ok(Answer { status, body })
        })
    }
}
