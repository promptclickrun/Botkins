//! The transport for addresses on the computer's own network: HTTP, and a direct follow streamed as
//! frames (`stream.ts`; the plain request is the phone's own `fetch`).
//!
//! A follow ("link.follow") on a direct address is answered as one long response whose body is a
//! stream of frames `[kind u8][length u32 BE][bytes]`: `0x07` is one sealed follow part (the same
//! bytes the relay carries), `0x02` is the call's answer, `[status u16 BE][sealed answer]`, and ends
//! the stream.

use async_trait::async_trait;

use crate::error::Failure;
use crate::relay::is_relay_host;
use crate::wire::{Fetch, Method, PartSink, Request, Response, split_url};

/// The header that asks for a streamed answer.
pub const STREAM_HEADER: &str = "x-botkins-stream";
/// What it asks for.
pub const STREAM_FORMAT: &str = "frames-v1";
/// The content type of a streamed answer.
pub const STREAM_TYPE: &str = "application/x-botkins-frames";
const PART: u8 = 0x07;
const END: u8 = 0x02;
/// A sealed follow part is at most this big (the relay's own limit).
const MAX_FRAME: usize = 8 * 1024 * 1024;

/// HTTP on the network. A relay entry is not carried here: wrap this in [`crate::socket::RelayFetch`].
#[derive(Clone)]
pub struct HttpFetch {
    client: reqwest::Client,
}

impl HttpFetch {
    /// A transport that never follows a redirect and has no deadline of its own: callers set theirs.
    pub fn new() -> Result<Self, Failure> {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| Failure::transport(e.to_string()))?;
        Ok(Self { client })
    }

    async fn stream(&self, mut response: reqwest::Response, on_part: &PartSink, request: &Request) -> Result<Response, Failure> {
        let mut held: Vec<u8> = Vec::new();
        loop {
            while held.len() >= 5 {
                let kind = held[0];
                let length = u32::from_be_bytes([held[1], held[2], held[3], held[4]]) as usize;
                if length > MAX_FRAME || (kind != PART && kind != END) {
                    return Err(Failure::transport("The stream is malformed"));
                }
                if held.len() < 5 + length {
                    break;
                }
                let bytes = held[5..5 + length].to_vec();
                held.drain(..5 + length);
                if kind == PART {
                    on_part(&bytes)?;
                    continue;
                }
                if bytes.len() < 2 {
                    return Err(Failure::transport("The stream is malformed"));
                }
                return Ok(Response::new(u16::from_be_bytes([bytes[0], bytes[1]]), bytes[2..].to_vec()));
            }
            let chunk = tokio::select! {
                () = request.cancel.cancelled() => return Err(Failure::Cancelled),
                chunk = response.chunk() => chunk.map_err(|e| Failure::transport(e.to_string()))?,
            };
            match chunk {
                Some(bytes) => held.extend_from_slice(&bytes),
                None => return Err(Failure::transport("The stream ended early")),
            }
        }
    }
}

#[async_trait]
impl Fetch for HttpFetch {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        if request.cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        let route = split_url(&request.url);
        if route.is_some_and(|(host, _)| is_relay_host(host)) {
            return Err(Failure::transport("That is a relay address"));
        }
        let streaming = request.on_part.is_some() && route.is_some_and(|(_, route)| route == "rpc");
        let mut builder = match request.method {
            Method::Get => self.client.get(&request.url),
            Method::Post => self.client.post(&request.url).body(request.body.clone()),
        };
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        if streaming {
            builder = builder.header(STREAM_HEADER, STREAM_FORMAT);
        }
        let work = async {
            let response = builder.send().await.map_err(|e| Failure::transport(e.to_string()))?;
            if streaming {
                let kind = response.headers().get("content-type").and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
                // An older computer answers the follow plainly (it refuses it); hand that answer back as it is.
                if !kind.starts_with(STREAM_TYPE) {
                    if response.status().as_u16() == 200 {
                        return Err(Failure::StreamUnavailable);
                    }
                } else if let Some(sink) = &request.on_part {
                    return self.stream(response, sink, &request).await;
                }
            }
            let status = response.status().as_u16();
            let body = response.bytes().await.map_err(|e| Failure::transport(e.to_string()))?;
            Ok(Response::new(status, body.to_vec()))
        };
        tokio::select! {
            () = request.cancel.cancelled() => Err(Failure::Cancelled),
            done = work => done,
        }
    }

    fn supports_stream(&self) -> bool {
        true
    }
}
