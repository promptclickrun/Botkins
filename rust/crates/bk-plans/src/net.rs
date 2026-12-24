//! The web, for the model lists of the providers that answer on a key. The gateway asks for an
//! [`HttpClient`] and offers none of its own to other crates, so this is the same client again: no
//! redirects when the caller refuses them, and a limit on the time it takes to reach the service
//! only (a model that is still thinking is not an error).

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Result, Value};
use bk_gateway::{GatewayError, HttpClient, HttpFuture, HttpRequest, HttpResponse, Redirects};
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;

const CONNECT_WAIT: Duration = Duration::from_secs(10);

/// reqwest behind the gateway's [`HttpClient`].
pub struct Net {
    follow: reqwest::Client,
    refuse: reqwest::Client,
}

impl Net {
    pub fn new() -> Self {
        let build = |policy| bk_trust::client().redirect(policy).connect_timeout(CONNECT_WAIT).build().unwrap_or_default();
        Self { follow: build(reqwest::redirect::Policy::limited(20)), refuse: build(reqwest::redirect::Policy::none()) }
    }

    pub fn shared() -> Arc<dyn HttpClient> {
        Arc::new(Self::new())
    }
}

impl Default for Net {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpClient for Net {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture {
        let refuse = request.redirects == Redirects::Refuse;
        let client = if refuse { self.refuse.clone() } else { self.follow.clone() };
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| GatewayError::Message("An invalid request was made.".into()))?;
            let mut outgoing = client.request(method, &request.url).body(request.body);
            for (name, value) in request.headers {
                outgoing = outgoing.header(name, value);
            }
            let response = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(GatewayError::Cancelled),
                response = outgoing.send() => response.map_err(|error| {
                    let why = bk_trust::certificate_failure(&error).map_or_else(|| error.to_string(), |why| format!("{why}."));
                    GatewayError::Message(format!("The service could not be reached: {why}"))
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
            let stream = response.bytes_stream().map(|chunk| chunk.map_err(|error| GatewayError::Message(format!("The service's reply ended early: {error}"))));
            Ok(HttpResponse { status, headers, body: Box::pin(stream) })
        })
    }
}

/// `GET url` as JSON. `name` is the service, for the sentence of what went wrong.
pub async fn get_json(http: &dyn HttpClient, url: &str, headers: Vec<(String, String)>, name: &str, wait: Duration) -> Result<Value> {
    let mut request = HttpRequest::get(url);
    request.redirects = Redirects::Refuse;
    request.headers.insert("accept".into(), "application/json".into());
    request.headers.extend(headers);
    let cancel = CancellationToken::new();
    let answer = tokio::time::timeout(wait, http.send(request, cancel.clone()))
        .await
        .map_err(|_| Error::new(format!("{name} didn't answer in time.")))?
        .map_err(|error| Error::new(error.to_string()))?;
    if !(200..300).contains(&answer.status) {
        return Err(Error::new(format!("{name} answered {} to the model list.", answer.status)));
    }
    let mut body = answer.body;
    let mut bytes = Vec::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|error| Error::new(error.to_string()))?;
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err(Error::new("The service's reply was too large."));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(Error::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_certificate_that_is_not_trusted_is_said_to_be_that() {
        let url = format!("https://{}/", bk_trust::testing::untrusted_server().await);
        let failed = Net::new().send(HttpRequest::new("GET", url), CancellationToken::new()).await;
        assert_eq!(
            failed.err().map(|error| error.to_string()).as_deref(),
            Some("The service could not be reached: its certificate isn't trusted on this computer.")
        );
    }
}
