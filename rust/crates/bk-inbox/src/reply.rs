//! What a route of the HTTP API hands the server: the request as the route sees it, and the answer it
//! gives back (a JSON body, nothing, or a stream of events).

use std::{
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll},
};

use bk_base::Value;
use bytes::Bytes;
use http::HeaderMap;
use hyper::body::{Body, Frame};
use tokio::sync::{Notify, mpsc};
use tokio_util::sync::CancellationToken;

use crate::api::Scoped;

/// The most bytes of events waiting for a slow reader; past it the stream is dropped.
pub const MAX_BUFFERED: usize = 36 * 1024 * 1024;

/// How many bytes may wait before a writer that cares about a slow reader holds back (Node's default
/// high-water mark for a response).
pub const HIGH_WATER: usize = 16 * 1024;

/// What a route gets: the caller's API, the body, and what the connection says.
pub struct Call {
    pub api: Scoped,
    pub body: Value,
    pub headers: HeaderMap,
    /// The port the request arrived on.
    pub local_port: u16,
    /// Cancelled when the listener stops.
    pub signal: CancellationToken,
}

/// What a route answers.
pub enum Answer {
    /// A JSON body with a status and extra headers.
    Json { status: u16, body: Value, headers: Vec<(&'static str, String)> },
    /// A status and no body.
    Empty(u16),
    /// Server-sent events.
    Stream(Sse),
}

impl Answer {
    pub fn json(body: Value) -> Self {
        Self::Json { status: 200, body, headers: Vec::new() }
    }
}

/// The writing end of a stream of server-sent events.
#[derive(Clone)]
pub struct Sender {
    tx: mpsc::UnboundedSender<Option<Bytes>>,
    pending: Arc<AtomicUsize>,
    drained: Arc<Notify>,
}

/// The body of a stream of events, read by the server.
pub struct Sse {
    rx: mpsc::UnboundedReceiver<Option<Bytes>>,
    pending: Arc<AtomicUsize>,
    drained: Arc<Notify>,
}

/// A stream of events: its two ends.
pub fn sse() -> (Sender, Sse) {
    let (tx, rx) = mpsc::unbounded_channel();
    let pending = Arc::new(AtomicUsize::new(0));
    let drained = Arc::new(Notify::new());
    (Sender { tx, pending: pending.clone(), drained: drained.clone() }, Sse { rx, pending, drained })
}

impl Sender {
    /// Writes text to the stream. False when the reader is gone or too far behind (the stream is then dropped).
    pub fn write(&self, text: String) -> bool {
        let bytes = Bytes::from(text);
        let size = bytes.len();
        if self.pending.fetch_add(size, Ordering::SeqCst) + size > MAX_BUFFERED {
            self.abort();
            return false;
        }
        self.tx.send(Some(bytes)).is_ok()
    }

    /// Whether so much waits for the reader that a writer should hold back.
    pub fn is_full(&self) -> bool {
        self.pending.load(Ordering::SeqCst) >= HIGH_WATER
    }

    /// Resolves once the reader has taken what waited (or has gone).
    pub async fn drained(&self) {
        loop {
            let notified = self.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !self.is_full() || self.tx.is_closed() {
                return;
            }
            notified.await;
        }
    }

    /// Whether the reader has gone.
    pub fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }

    /// Resolves when the reader has gone.
    pub async fn closed(&self) {
        self.tx.closed().await;
    }

    /// Cuts the stream off, so the connection is dropped rather than ended.
    pub fn abort(&self) {
        let _ = self.tx.send(None);
    }
}

impl Body for Sse {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Some(bytes))) => {
                self.pending.fetch_sub(bytes.len(), Ordering::SeqCst);
                self.drained.notify_waiters();
                Poll::Ready(Some(Ok(Frame::data(bytes))))
            }
            Poll::Ready(Some(None)) => Poll::Ready(Some(Err(std::io::Error::other("The stream was cut off.")))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}
