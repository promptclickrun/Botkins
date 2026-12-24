//! The network of a decision call: one POST with a time limit, no redirect, over rustls.
//!
//! The decision model gets the key in a header, so a redirect is never followed: it could carry the
//! key to another host. The host offers one of these through `ws.services`, so every part that asks a
//! decision model uses the same client.

use std::time::Duration;

use bk_base::{Error, Map, Result, Value};
use bk_models::decisions::{DecisionFetch, DecisionReply, FetchFailure};

/// The largest answer read. A decision answer is a few hundred bytes.
const MAX_BODY: usize = 1024 * 1024;

/// The real network for [`bk_models::decisions::decide`].
#[derive(Clone)]
pub struct HttpDecisionFetch {
    client: reqwest::Client,
}

impl HttpDecisionFetch {
    pub fn new() -> Result<Self> {
        let client = bk_trust::client()
            .redirect(reqwest::redirect::Policy::none())
            .use_rustls_tls()
            .build()
            .map_err(|error| Error::system(format!("the decision client can't start: {error}")))?;
        Ok(Self { client })
    }
}

impl DecisionFetch for HttpDecisionFetch {
    async fn post(&self, url: &str, headers: &Map, body: &str, timeout: Duration) -> std::result::Result<DecisionReply, FetchFailure> {
        let mut request = self.client.post(url).timeout(timeout).body(body.to_owned());
        for (name, value) in headers {
            if let Some(value) = value.as_str() {
                request = request.header(name.as_str(), value);
            }
        }
        let answer = request.send().await.map_err(failure)?;
        let status = answer.status().as_u16();
        let bytes = answer.bytes().await.map_err(failure)?;
        let body = (bytes.len() <= MAX_BODY).then(|| serde_json::from_slice::<Value>(&bytes).ok()).flatten();
        Ok(DecisionReply { status, body })
    }
}

fn failure(error: reqwest::Error) -> FetchFailure {
    if error.is_timeout() {
        return FetchFailure::Timeout;
    }
    let why = bk_trust::certificate_failure(&error).map(str::to_owned);
    FetchFailure::Network(why.unwrap_or_else(|| error.without_url().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_certificate_that_is_not_trusted_is_said_to_be_that() {
        let runtime = tokio::runtime::Runtime::new().expect("a runtime");
        let failed = runtime.block_on(async {
            let url = format!("https://{}/", bk_trust::testing::untrusted_server().await);
            HttpDecisionFetch::new().expect("a client").post(&url, &Map::new(), "{}", Duration::from_secs(10)).await
        });
        assert!(matches!(&failed, Err(FetchFailure::Network(why)) if why == "its certificate isn't trusted on this computer"), "{:?}", failed.err());
    }
}
