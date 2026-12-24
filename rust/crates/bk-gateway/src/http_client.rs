use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use tokio_util::sync::CancellationToken;

use crate::GatewayError;

/// The body of an answer, piece by piece as it arrives.
pub type HttpBody = Pin<Box<dyn Stream<Item = Result<Bytes, GatewayError>> + Send + 'static>>;
/// What sending a request gives back.
pub type HttpFuture = Pin<Box<dyn Future<Output = Result<HttpResponse, GatewayError>> + Send>>;

/// What a request does with an answer that sends it elsewhere.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Redirects {
    /// Goes where it is sent (the ChatGPT plan's service).
    #[default]
    Follow,
    /// Is an error, so a credential is never sent to an address nobody chose.
    Refuse,
}

/// A request the gateway sends upstream.
#[derive(Clone, Debug)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
    pub redirects: Redirects,
}

impl HttpRequest {
    /// A request with no body and no headers.
    pub fn new(method: &str, url: impl Into<String>) -> Self {
        Self { method: method.to_owned(), url: url.into(), headers: BTreeMap::new(), body: Vec::new(), redirects: Redirects::Follow }
    }

    /// A `GET`.
    pub fn get(url: impl Into<String>) -> Self {
        Self::new("GET", url)
    }

    /// A `POST` with a body.
    pub fn post(url: impl Into<String>, body: Vec<u8>) -> Self {
        Self { body, ..Self::new("POST", url) }
    }
}

/// An upstream answer: its status and headers, and its body as it arrives.
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: HttpBody,
}

/// The gateway's only network boundary. Tests can replace it without exposing credentials.
pub trait HttpClient: Send + Sync + 'static {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture;
}

/// Only reaching the service has a time limit: a model that is still thinking is not an error.
const CONNECT_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

pub(crate) struct ReqwestHttp {
    follow: reqwest::Client,
    refuse: reqwest::Client,
}

impl ReqwestHttp {
    pub(crate) fn new() -> Result<Self, GatewayError> {
        let build = |policy| {
            bk_trust::client()
                .redirect(policy)
                .connect_timeout(CONNECT_WAIT)
                .build()
                .map_err(|error| GatewayError::Message(format!("The HTTP client could not start: {error}")))
        };
        Ok(Self { follow: build(reqwest::redirect::Policy::limited(20))?, refuse: build(reqwest::redirect::Policy::none())? })
    }
}

impl HttpClient for ReqwestHttp {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture {
        let client = if request.redirects == Redirects::Refuse { self.refuse.clone() } else { self.follow.clone() };
        let refuse = request.redirects == Redirects::Refuse;
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|_| GatewayError::Message("The gateway made an invalid upstream request.".into()))?;
            let mut outgoing = client.request(method, &request.url).body(request.body);
            for (name, value) in request.headers {
                outgoing = outgoing.header(name, value);
            }
            let response = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(GatewayError::Cancelled),
                response = outgoing.send() => response.map_err(|error| {
                    let why = bk_trust::certificate_failure(&error).map_or_else(|| error.to_string(), |why| format!("{why}."));
                    GatewayError::Message(format!("The model service could not be reached: {why}"))
                })?,
            };
            let status = response.status().as_u16();
            if refuse && response.status().is_redirection() && response.headers().contains_key(reqwest::header::LOCATION) {
                return Err(GatewayError::Message("The service answered with a redirect.".into()));
            }
            let headers = response
                .headers()
                .iter()
                .filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str().to_ascii_lowercase(), value.to_owned())))
                .collect();
            let stream =
                response.bytes_stream().map(|chunk| chunk.map_err(|error| GatewayError::Message(format!("The model service's reply ended early: {error}"))));
            Ok(HttpResponse { status, headers, body: Box::pin(stream) })
        })
    }
}

pub(crate) fn shared_default() -> Result<Arc<dyn HttpClient>, GatewayError> {
    Ok(Arc::new(ReqwestHttp::new()?))
}

/// The whole of a body, up to `limit` bytes.
pub(crate) async fn collect_bytes(mut body: HttpBody, cancel: &CancellationToken, limit: usize) -> Result<Vec<u8>, GatewayError> {
    let mut out = Vec::new();
    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(GatewayError::Cancelled),
            next = body.next() => next,
        };
        let Some(chunk) = next else { break };
        let chunk = chunk?;
        if out.len().saturating_add(chunk.len()) > limit {
            return Err(GatewayError::Message("The model service's reply was too large.".into()));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_certificate_that_is_not_trusted_is_said_to_be_that() {
        let url = format!("https://{}/", bk_trust::testing::untrusted_server().await);
        let failed = ReqwestHttp::new().expect("a client").send(HttpRequest::new("GET", url), CancellationToken::new()).await;
        assert_eq!(
            failed.err().map(|error| error.to_string()).as_deref(),
            Some("The model service could not be reached: its certificate isn't trusted on this computer.")
        );
    }
}
