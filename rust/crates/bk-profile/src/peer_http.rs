//! The direct transport of the sealed channel between hosts (`boundedResponse` and `redirect: "error"` of
//! `teamwork-peers.mjs`).
//!
//! A stale address on the local network can answer a hello before anybody knows who it is, so the body is
//! read with a limit and a redirect is an error, not something to follow. A relay entry is carried by
//! [`RelayFetch`], whose answers are bounded by the relay's frame limit.

use std::sync::Arc;

use async_trait::async_trait;
use bk_linkclient::{
    error::Failure,
    relay::is_relay_host,
    socket::{RelayFetch, RelaySettings},
    wire::{Fetch, Method, Request, Response, split_url},
};

/// The most a computer may answer.
pub const MAX_REPLY_BYTES: usize = 1024 * 1024;

/// HTTP to an address on the network, with the body limited and redirects refused.
pub struct PeerHttp {
    client: reqwest::Client,
}

impl PeerHttp {
    pub fn new() -> Result<Self, Failure> {
        let refuse = reqwest::redirect::Policy::custom(|attempt| attempt.error("A teamwork request is not redirected."));
        let client = reqwest::Client::builder().redirect(refuse).build().map_err(|error| Failure::transport(error.to_string()))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl Fetch for PeerHttp {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        if request.cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        if split_url(&request.url).is_some_and(|(host, _)| is_relay_host(host)) {
            return Err(Failure::transport("That is a relay address"));
        }
        let mut builder = match request.method {
            Method::Get => self.client.get(&request.url),
            Method::Post => self.client.post(&request.url).body(request.body.clone()),
        };
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let work = async {
            let mut response = builder.send().await.map_err(|error| Failure::transport(error.to_string()))?;
            let status = response.status().as_u16();
            let mut body: Vec<u8> = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| Failure::transport(error.to_string()))? {
                if body.len() + chunk.len() > MAX_REPLY_BYTES {
                    return Err(Failure::transport("Teamwork response is too large."));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Response::new(status, body))
        };
        tokio::select! {
            () = request.cancel.cancelled() => Err(Failure::Cancelled),
            done = work => done,
        }
    }
}

/// What a host carries teamwork requests with: this transport for the network and a relay socket for a relay entry.
pub fn peer_transport(settings: RelaySettings) -> Result<Arc<dyn Fetch>, Failure> {
    Ok(Arc::new(RelayFetch::new(Arc::new(PeerHttp::new()?), settings)))
}
