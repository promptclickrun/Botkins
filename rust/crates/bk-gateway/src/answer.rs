//! What the gateway writes back to the engine, and the steps an answer passes through on the way.
//!
//! In the JavaScript gateway these steps patch the Node response (`renameAnswer`, `tapCacheWrites`,
//! the timing hook, `trackGeneration`). Here an answer is a value, and [`Post`] is applied to it: the
//! upstream's bytes go to the cache-write tap, then the namer that gives the engine its tool names
//! back, then the steering gate, then the client.

use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use axum::{body::Body, http::StatusCode, response::Response};
use bytes::Bytes;
use futures_util::Stream;
use tokio_util::sync::DropGuard;

use crate::{
    GatewayError, HttpBody,
    cache_writes::CacheWriteReader,
    names::EngineNamer,
    sessions::Generation,
    timing::{Timing, TimingHook},
};

/// Header names and values, in the order they are written.
pub(crate) type Headers = Vec<(String, String)>;

/// One answer to one request.
pub(crate) enum Answer {
    /// The whole body is known.
    Whole { status: u16, headers: Headers, body: Vec<u8> },
    /// The body comes as the upstream sends it.
    Stream { status: u16, headers: Headers, body: HttpBody },
    /// The client left: nothing is written.
    Gone,
}

impl Answer {
    /// A JSON body.
    pub(crate) fn json(status: u16, text: String) -> Self {
        Self::Whole { status, headers: vec![("content-type".into(), "application/json".into())], body: text.into_bytes() }
    }
}

fn header<'a>(headers: &'a Headers, name: &str) -> Option<&'a str> {
    headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
}

/// What happens to an answer after the route made it.
#[derive(Default)]
pub(crate) struct Post {
    pub namer: Option<EngineNamer>,
    pub tap: Option<CacheWriteReader>,
    /// Told when the answer's head is written.
    pub timing: Option<TimingHook>,
    /// The response being given to the session: open to steering.
    pub generation: Option<Arc<Generation>>,
    /// Runs once the answer ended whole with status 200 (the cache keep-alive's usage).
    pub on_finish: Option<Box<dyn FnOnce() + Send>>,
}

impl Post {
    /// `failed` is an answer the gateway made itself (a refusal): the upstream said nothing.
    pub(crate) fn apply(mut self, answer: Answer, failed: bool, guard: Option<DropGuard>) -> Answer {
        match answer {
            Answer::Whole { status, mut headers, body } => {
                let kind = header(&headers, "content-type").map(str::to_owned);
                if let Some(tap) = self.tap.as_mut() {
                    tap.set_type(kind.as_deref());
                    tap.push(&body);
                    tap.end();
                }
                let body = match self.namer.as_mut() {
                    Some(namer) => {
                        namer.set_type(kind.as_deref());
                        headers.retain(|(key, _)| !key.eq_ignore_ascii_case("content-length"));
                        let mut text = namer.push(&body);
                        text.push_str(&namer.flush());
                        text.into_bytes()
                    }
                    None => body,
                };
                self.head(failed);
                if !failed
                    && status == 200
                    && let Some(finish) = self.on_finish.take()
                {
                    finish();
                }
                if let Some(generation) = &self.generation {
                    generation.finish();
                }
                drop(guard);
                Answer::Whole { status, headers, body }
            }
            Answer::Stream { status, headers, body } => {
                let kind = header(&headers, "content-type").map(str::to_owned);
                if let Some(tap) = self.tap.as_mut() {
                    tap.set_type(kind.as_deref());
                }
                if let Some(namer) = self.namer.as_mut() {
                    namer.set_type(kind.as_deref());
                }
                self.head(failed);
                let on_finish = if status == 200 && !failed { self.on_finish.take() } else { None };
                let body: HttpBody = Box::pin(PostBody {
                    inner: body,
                    tap: self.tap.take(),
                    namer: self.namer.take(),
                    generation: self.generation.take(),
                    on_finish,
                    out: Vec::new(),
                    done: false,
                    _guard: guard,
                });
                Answer::Stream { status, headers, body }
            }
            Answer::Gone => {
                if let Some(generation) = &self.generation {
                    generation.finish();
                }
                Answer::Gone
            }
        }
    }

    /// The answer's head is written.
    fn head(&self, failed: bool) {
        if let Some(hook) = self.timing.as_ref().filter(|_| !failed) {
            hook(Timing::Response(bk_base::now_ms()));
        }
    }
}

/// An answer's body passed through the steps, a piece at a time.
struct PostBody {
    inner: HttpBody,
    tap: Option<CacheWriteReader>,
    namer: Option<EngineNamer>,
    generation: Option<Arc<Generation>>,
    on_finish: Option<Box<dyn FnOnce() + Send>>,
    out: Vec<u8>,
    done: bool,
    /// Ends the upstream request when the body is dropped.
    _guard: Option<DropGuard>,
}

impl Stream for PostBody {
    type Item = Result<Bytes, GatewayError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        loop {
            // Not while a steering interrupt holds the response, and never after one.
            if let Some(generation) = self.generation.clone() {
                match generation.gate(cx.waker()) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(())) => {
                        self.done = true;
                        return Poll::Ready(Some(Err(GatewayError::Cancelled)));
                    }
                    Poll::Ready(Ok(())) => {}
                }
            }
            if !self.out.is_empty() {
                return Poll::Ready(Some(Ok(Bytes::from(std::mem::take(&mut self.out)))));
            }
            if self.done {
                return Poll::Ready(None);
            }
            match self.inner.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(chunk))) => {
                    if let Some(tap) = self.tap.as_mut() {
                        tap.push(&chunk);
                    }
                    let piece = match self.namer.as_mut() {
                        Some(namer) => namer.push(&chunk).into_bytes(),
                        None => chunk.to_vec(),
                    };
                    self.out = piece;
                }
                Poll::Ready(Some(Err(error))) => {
                    self.done = true;
                    return Poll::Ready(Some(Err(error)));
                }
                Poll::Ready(None) => {
                    self.done = true;
                    if let Some(tap) = self.tap.as_mut() {
                        tap.end();
                    }
                    if let Some(namer) = self.namer.as_mut() {
                        self.out = namer.flush().into_bytes();
                    }
                    if let Some(finish) = self.on_finish.take() {
                        finish();
                    }
                }
            }
        }
    }
}

impl Drop for PostBody {
    fn drop(&mut self) {
        if let Some(generation) = &self.generation {
            generation.finish();
        }
    }
}

/// The answer as the server writes it.
pub(crate) fn response(answer: Answer) -> Response {
    let (status, headers, body) = match answer {
        Answer::Whole { status, headers, body } => {
            let mut headers = headers;
            headers.retain(|(key, _)| !key.eq_ignore_ascii_case("content-length"));
            headers.push(("content-length".into(), body.len().to_string()));
            (status, headers, Body::from(body))
        }
        Answer::Stream { status, headers, body } => (status, headers, Body::from_stream(body)),
        Answer::Gone => (499, Vec::new(), Body::empty()),
    };
    let mut out = Response::new(body);
    *out.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in headers {
        if let (Ok(name), Ok(value)) = (axum::http::HeaderName::from_bytes(name.as_bytes()), axum::http::HeaderValue::from_str(&value)) {
            out.headers_mut().append(name, value);
        }
    }
    out
}
