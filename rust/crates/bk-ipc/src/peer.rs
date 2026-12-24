//! A bidirectional endpoint over any byte stream: either side may send requests and events.
//!
//! One reader task and one writer task serialize everything on the wire. A request is answered by
//! exactly one reply; dropping the future of a request, or cancelling its token, sends an `abort`
//! so the other side can stop the work. When the stream ends, every waiting request fails with
//! `DISCONNECTED` and every running handler is cancelled.
//!
//! # Order
//!
//! What one side sends is seen by the other in the order it was sent. Events are handed to the
//! handler one at a time; a reply reaches its caller, and a request's handler starts, only after
//! every event sent before it has been handled. So when a long request such as a model turn
//! returns, everything the turn reported through events is already applied. Requests themselves
//! run side by side once started.
//!
//! One rule follows: an event handler must not wait for a request on the same connection, because
//! that request's reply is queued behind the event being handled. Hand such work to a task. Who
//! holds a lock while it waits for a reply uses [`Peer::request_now`]: the event may need the lock.
//!
//! # Threads
//!
//! The connection's own tasks run where [`Peer::connect_for`] is called, and what the handler does
//! runs on the runtime that it is given. With two of them a reply arrives although every thread that
//! works is waiting for something, and it may be the reply that all of them wait for.
//!
//! # Limits
//!
//! What waits to be written, and what was read and waits for its turn, is bounded in bytes as well
//! as in number. A side that falls behind slows the other one down: whoever sends waits.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    runtime::Handle,
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
};
use tokio_util::sync::CancellationToken;

use crate::{
    codec::{MAX_FRAME, read_frame, write_frame},
    envelope::{Envelope, Kind, RpcError, decode, encode},
};

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A request or an event as the receiving side sees it.
#[derive(Debug)]
pub struct Incoming {
    /// The other side's number for it.
    pub id: u64,
    pub method: String,
    pub params: Box<RawValue>,
    /// What came with it that is no JSON. Mostly nothing.
    pub bytes: Bytes,
}

impl Incoming {
    pub fn parse<T: DeserializeOwned>(&self) -> Result<T, RpcError> {
        serde_json::from_str(self.params.get()).map_err(|error| RpcError::coded("INVALID", format!("Invalid arguments for {}: {error}", self.method)))
    }
}

/// An answer, with bytes beside it when it has any.
#[derive(Debug)]
pub struct Answer {
    pub value: Box<RawValue>,
    pub bytes: Bytes,
}

impl From<Box<RawValue>> for Answer {
    fn from(value: Box<RawValue>) -> Self {
        Self { value, bytes: Bytes::new() }
    }
}

/// What a process does with what the other side sends.
pub trait Handler: Send + Sync + 'static {
    /// Answers one request. `cancel` fires when the other side aborts it or the connection ends. One
    /// that panics is answered with the code `FAULT`.
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>>;
    /// [`Handler::request`], for a side that answers with bytes too.
    fn answer(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
        let answer = self.request(call, cancel);
        Box::pin(async move { answer.await.map(Answer::from) })
    }
    /// Takes one event. Events are handed over one at a time, in the order they were sent, and
    /// before any reply or request that was sent after them. Do not wait here for a request on the
    /// same connection (see the module's note on order).
    fn event(&self, event: Incoming) -> BoxFuture<()>;
    /// The answer to the request with this id is on its way, behind everything that was sent before
    /// it. What must reach the other side after the answer can be sent from here on. Not called when
    /// the connection closed first.
    fn replied(&self, _id: u64) {}
    /// The connection ended. No answer, event or request of it follows.
    fn closed(&self) {}
}

/// A handler that answers every request with "unknown method" and ignores events.
pub struct Mute;

impl Handler for Mute {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        Box::pin(async move { Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {}", call.method))) })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub max_frame: usize,
    /// Requests from the other side that may run at once; more are refused.
    pub max_inbound: usize,
    /// Frames waiting to be written before a sender has to wait.
    pub outbox: usize,
    /// Events, replies and requests waiting their turn before the reader has to wait.
    pub event_queue: usize,
    /// Bytes that may wait in each of the two.
    pub waiting_bytes: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self { max_frame: MAX_FRAME, max_inbound: 1024, outbox: 1024, event_queue: 4096, waiting_bytes: 16 << 20 }
    }
}

type Reply = Result<Answer, RpcError>;

/// Room for bytes that wait. One that is larger than all of it waits until it is empty.
#[derive(Clone)]
struct Room {
    left: Arc<Semaphore>,
    whole: u32,
}

impl Room {
    fn new(bytes: usize) -> Self {
        let whole = u32::try_from(bytes / 1024).unwrap_or(u32::MAX).clamp(1, u32::MAX >> 3);
        Self { left: Arc::new(Semaphore::new(whole as usize)), whole }
    }

    fn of(&self, bytes: usize) -> u32 {
        u32::try_from(bytes / 1024 + 1).unwrap_or(u32::MAX).min(self.whole)
    }

    /// Takes room for so many bytes, which is free again when what it gives is dropped.
    async fn take(&self, bytes: usize) -> Option<OwnedSemaphorePermit> {
        self.left.clone().acquire_many_owned(self.of(bytes)).await.ok()
    }
}

/// A frame that waits to be written.
struct Frame {
    body: Vec<u8>,
    _room: Option<OwnedSemaphorePermit>,
}

/// What the writer is given.
enum Out {
    Frame(Frame),
    /// Nobody here holds the connection any more: it ends once what was sent before is written.
    Last,
}

/// What the reader hands on, in wire order.
enum Ordered {
    Event(Incoming),
    Reply { id: u64, reply: Reply },
    Request { id: u64, call: Incoming, token: CancellationToken },
}

/// Who waits for a reply.
struct Pending {
    reply: oneshot::Sender<Reply>,
    /// It is given the reply as soon as that was read, ahead of the events before it.
    now: bool,
}

struct Shared {
    out: mpsc::Sender<Out>,
    room: Room,
    pending: Mutex<HashMap<u64, Pending>>,
    running: Mutex<HashMap<u64, CancellationToken>>,
    next: AtomicU64,
    closed: watch::Sender<bool>,
    root: CancellationToken,
    slow: OnceLock<Slow>,
}

/// Who hears of a request that waits for its reply for longer than this.
struct Slow {
    after: Duration,
    tell: Box<dyn Fn(&str) + Send + Sync>,
}

impl Shared {
    /// Puts an envelope behind the others that wait to be written. False when nothing is written
    /// any more.
    async fn send(&self, envelope: &Envelope, bytes: &Bytes) -> bool {
        let body = match encode(envelope, bytes) {
            Ok(body) => body,
            Err(error) => {
                tracing::error!(%error, "could not encode an envelope");
                return true;
            }
        };
        let sent = async {
            let room = self.room.take(body.len()).await;
            self.out.send(Out::Frame(Frame { body, _room: room })).await.is_ok()
        };
        tokio::select! {
            sent = sent => sent,
            _ = self.root.cancelled() => false,
        }
    }

    fn close(&self) {
        self.root.cancel();
        self.closed.send_replace(true);
        let waiting: Vec<_> = self.pending.lock().expect("pending lock").drain().collect();
        for (_, waiting) in waiting {
            let _ = waiting.reply.send(Err(RpcError::disconnected()));
        }
    }
}

/// The connection, for whoever sends on it. It ends with [`Peer::close`], when the stream ends, or when the last clone is
/// dropped: its own tasks hold the stream, so one that is only let go of would stay open for ever. What was sent before is
/// still written. A handler that is to be asked for longer than anybody sends holds a clone.
#[derive(Clone)]
pub struct Peer {
    shared: Arc<Shared>,
    _held: Arc<Held>,
}

/// Closes the connection when the last clone of a [`Peer`] goes.
struct Held(Arc<Shared>);

impl Drop for Held {
    fn drop(&mut self) {
        // The other side doesn't read when there is no room: it isn't waited for.
        if self.0.out.try_send(Out::Last).is_err() {
            self.0.close();
        }
    }
}

/// Removes a request that is no longer awaited and tells the other side to stop it.
struct Waiting {
    shared: Arc<Shared>,
    id: u64,
    done: bool,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        let still_waiting = self.shared.pending.lock().expect("pending lock").remove(&self.id).is_some();
        if still_waiting && let Ok(runtime) = Handle::try_current() {
            // It goes behind the request, however many wait.
            let (shared, id) = (self.shared.clone(), self.id);
            runtime.spawn(async move { shared.send(&Envelope::abort(id), &Bytes::new()).await });
        }
    }
}

impl Peer {
    /// Starts the reader and writer tasks and returns at once.
    pub fn connect<R, W, H>(reader: R, writer: W, handler: H, options: Options) -> Peer
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        H: Handler,
    {
        Self::connect_for(Handle::current(), reader, writer, handler, options)
    }

    /// [`Peer::connect`], where what the handler does runs on `work` and not here.
    pub fn connect_for<R, W, H>(work: Handle, reader: R, writer: W, handler: H, options: Options) -> Peer
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        H: Handler,
    {
        let (out, mut outbox) = mpsc::channel::<Out>(options.outbox);
        let (closed, _) = watch::channel(false);
        let shared = Arc::new(Shared {
            out,
            room: Room::new(options.waiting_bytes),
            pending: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
            next: AtomicU64::new(0),
            closed,
            root: CancellationToken::new(),
            slow: OnceLock::new(),
        });
        let handler = Arc::new(handler);

        // Writer: the only task that writes, so frames never interleave.
        let writer_shared = shared.clone();
        tokio::spawn(async move {
            let mut writer = writer;
            loop {
                // Closing wins over anything still queued: a closed peer writes nothing more.
                tokio::select! {
                    biased;
                    _ = writer_shared.root.cancelled() => break,
                    next = outbox.recv() => {
                        let Some(Out::Frame(frame)) = next else { break };
                        // The other side may never read it: a peer that is closed doesn't wait for that.
                        let written = tokio::select! {
                            biased;
                            _ = writer_shared.root.cancelled() => break,
                            written = write_frame(&mut writer, &frame.body, options.max_frame) => written,
                        };
                        if let Err(error) = written {
                            tracing::debug!(%error, "ipc write ended");
                            break;
                        }
                    }
                }
            }
            writer_shared.close();
        });

        // Everything read is acted on by one task, in wire order, off the reader's task: an event
        // is handled to its end, a reply is given to its caller, a request's handler is started.
        let (ordered, mut ordered_rx) = mpsc::channel::<(Ordered, Option<OwnedSemaphorePermit>)>(options.event_queue);
        let ordered_shared = shared.clone();
        tokio::spawn(async move {
            loop {
                let (item, _room) = tokio::select! {
                    biased;
                    _ = ordered_shared.root.cancelled() => break,
                    next = ordered_rx.recv() => match next {
                        Some(item) => item,
                        // The stream ended and what it carried has been acted on.
                        None => break,
                    },
                };
                match item {
                    Ordered::Event(event) => {
                        // An event that panics is that event's: this task goes on with what comes after it, and
                        // the connection with it. It is a task of its own for that, and is waited for.
                        let handler = handler.clone();
                        let mut handling = work.spawn(async move { handler.event(event).await });
                        tokio::select! {
                            biased;
                            _ = ordered_shared.root.cancelled() => {
                                handling.abort();
                                break;
                            }
                            handled = &mut handling => {
                                if handled.is_err() {
                                    tracing::error!("an event could not be handled");
                                }
                            }
                        }
                    }
                    Ordered::Reply { id, reply } => {
                        let waiting = ordered_shared.pending.lock().expect("pending lock").remove(&id);
                        if let Some(waiting) = waiting {
                            let _ = waiting.reply.send(reply);
                        }
                    }
                    Ordered::Request { id, call, token } => {
                        let shared = ordered_shared.clone();
                        let handler = handler.clone();
                        work.spawn(async move {
                            // One that panics is answered too: whoever asked would wait forever.
                            let answering = handler.clone();
                            let answer = tokio::spawn(async move { answering.answer(call, token).await });
                            let outcome = answer.await.unwrap_or_else(|_| Err(RpcError::coded("FAULT", "The request could not be worked on.")));
                            shared.running.lock().expect("running lock").remove(&id);
                            let (envelope, bytes) = match outcome {
                                Ok(Answer { value, bytes }) => (Envelope::reply_ok(id, value), bytes),
                                Err(error) => (Envelope::reply_err(id, error), Bytes::new()),
                            };
                            if shared.send(&envelope, &bytes).await {
                                handler.replied(id);
                            }
                        });
                    }
                }
            }
            ordered_shared.close();
            work.spawn(async move { handler.closed() });
        });

        // Reader. When the stream ends it only stops feeding the ordered task, which closes the
        // peer once it has acted on what was already read: a reply that arrived is never lost to
        // the end of the stream. A frame that breaks the protocol closes the peer at once.
        let reader_shared = shared.clone();
        let reading = Room::new(options.waiting_bytes);
        tokio::spawn(async move {
            let mut reader = reader;
            loop {
                let frame = tokio::select! {
                    frame = read_frame(&mut reader, options.max_frame) => frame,
                    _ = reader_shared.root.cancelled() => return,
                };
                let body = match frame {
                    Ok(Some(body)) => body,
                    Ok(None) => return,
                    Err(error) => {
                        tracing::debug!(%error, "ipc read ended");
                        return;
                    }
                };
                let size = body.len();
                let (envelope, bytes) = match decode(body) {
                    Ok(decoded) => decoded,
                    Err(error) => {
                        tracing::warn!(%error, "dropping the connection: a frame was not an envelope");
                        break;
                    }
                };
                let room = tokio::select! {
                    room = reading.take(size) => room,
                    _ = reader_shared.root.cancelled() => return,
                };
                if !dispatch(&reader_shared, &ordered, envelope, bytes, room, options.max_inbound).await {
                    break;
                }
            }
            reader_shared.close();
        });

        Peer { _held: Arc::new(Held(shared.clone())), shared }
    }

    /// Calls `tell` with a request's method when it has waited for its reply for `after`, once for each request. It goes on
    /// waiting. The first one that is set stays.
    pub fn on_slow(&self, after: Duration, tell: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.shared.slow.set(Slow { after, tell: Box::new(tell) });
    }

    /// Sends a request and waits for its reply. Dropping the returned future aborts the request.
    pub async fn request_raw(&self, method: &str, params: Box<RawValue>) -> Result<Box<RawValue>, RpcError> {
        self.request_inner(method, params, Bytes::new(), None, false).await.map(|answer| answer.value)
    }

    /// Like [`Peer::request_raw`], and a cancelled `cancel` token aborts the request and returns `CANCELLED`.
    pub async fn request_raw_cancellable(&self, method: &str, params: Box<RawValue>, cancel: &CancellationToken) -> Result<Box<RawValue>, RpcError> {
        self.request_inner(method, params, Bytes::new(), Some(cancel), false).await.map(|answer| answer.value)
    }

    /// [`Peer::request`] with bytes beside it, and in the answer.
    pub async fn request_bytes<P: Serialize, T: DeserializeOwned>(&self, method: &str, params: &P, bytes: Bytes) -> Result<(T, Bytes), RpcError> {
        let answer = self.request_inner(method, serde_json::value::to_raw_value(params)?, bytes, None, false).await?;
        Ok((serde_json::from_str(answer.value.get())?, answer.bytes))
    }

    pub async fn request<P: Serialize, T: DeserializeOwned>(&self, method: &str, params: &P) -> Result<T, RpcError> {
        let raw = serde_json::value::to_raw_value(params)?;
        let value = self.request_raw(method, raw).await?;
        Ok(serde_json::from_str(value.get())?)
    }

    /// [`Peer::request`] whose reply doesn't wait until the events that were sent before it are handled. For who holds
    /// something meanwhile that such an event may be waiting for.
    pub async fn request_now<P: Serialize, T: DeserializeOwned>(&self, method: &str, params: &P) -> Result<T, RpcError> {
        let answer = self.request_inner(method, serde_json::value::to_raw_value(params)?, Bytes::new(), None, true).await?;
        Ok(serde_json::from_str(answer.value.get())?)
    }

    pub async fn request_cancellable<P: Serialize, T: DeserializeOwned>(&self, method: &str, params: &P, cancel: &CancellationToken) -> Result<T, RpcError> {
        let raw = serde_json::value::to_raw_value(params)?;
        let value = self.request_raw_cancellable(method, raw, cancel).await?;
        Ok(serde_json::from_str(value.get())?)
    }

    async fn request_inner(&self, method: &str, params: Box<RawValue>, bytes: Bytes, cancel: Option<&CancellationToken>, now: bool) -> Reply {
        if *self.shared.closed.borrow() {
            return Err(RpcError::disconnected());
        }
        let id = self.shared.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        self.shared.pending.lock().expect("pending lock").insert(id, Pending { reply: tx, now });
        let mut guard = Waiting { shared: self.shared.clone(), id, done: false };
        if !self.shared.send(&Envelope::request(id, method, params), &bytes).await {
            guard.done = true;
            self.shared.pending.lock().expect("pending lock").remove(&id);
            return Err(RpcError::disconnected());
        }
        let reply = async {
            let Some(Slow { after, tell }) = self.shared.slow.get() else { return rx.await };
            let mut rx = rx;
            tokio::select! {
                biased;
                reply = &mut rx => return reply,
                () = tokio::time::sleep(*after) => tell(method),
            }
            rx.await
        };
        let result = match cancel {
            Some(token) => {
                tokio::select! {
                    reply = reply => reply,
                    _ = token.cancelled() => return Err(RpcError::cancelled()),
                }
            }
            None => reply.await,
        };
        guard.done = true;
        match result {
            Ok(reply) => reply,
            Err(_) => Err(RpcError::disconnected()),
        }
    }

    /// Tells the other side something. It is never answered.
    pub async fn event<P: Serialize>(&self, method: &str, params: &P) -> Result<(), RpcError> {
        let raw = serde_json::value::to_raw_value(params)?;
        self.event_raw(method, raw).await
    }

    pub async fn event_raw(&self, method: &str, params: Box<RawValue>) -> Result<(), RpcError> {
        self.event_inner(method, params, &Bytes::new()).await
    }

    /// [`Peer::event`] with bytes beside it.
    pub async fn event_bytes<P: Serialize>(&self, method: &str, params: &P, bytes: Bytes) -> Result<(), RpcError> {
        self.event_inner(method, serde_json::value::to_raw_value(params)?, &bytes).await
    }

    async fn event_inner(&self, method: &str, params: Box<RawValue>, bytes: &Bytes) -> Result<(), RpcError> {
        let id = self.shared.next.fetch_add(1, Ordering::Relaxed) + 1;
        if self.shared.send(&Envelope::event(id, method, params), bytes).await { Ok(()) } else { Err(RpcError::disconnected()) }
    }

    pub fn close(&self) {
        self.shared.close();
    }

    pub fn is_closed(&self) -> bool {
        *self.shared.closed.borrow()
    }

    /// Resolves when the connection has ended, for either side's reason.
    pub async fn closed(&self) {
        let mut watcher = self.shared.closed.subscribe();
        while !*watcher.borrow_and_update() {
            if watcher.changed().await.is_err() {
                break;
            }
        }
    }
}

/// What isn't there reads as null: that is how a null arrives.
fn null() -> Box<RawValue> {
    RawValue::from_string("null".into()).expect("null is JSON")
}

/// Sorts one incoming envelope. Returns false when the connection must end.
///
/// An abort acts at once (it only cancels a token), and so does the reply of [`Peer::request_now`]; everything else waits
/// its turn in `ordered`.
/// A request's token is registered here, so an abort that follows it on the wire always finds it,
/// even before its handler has started.
async fn dispatch(
    shared: &Arc<Shared>,
    ordered: &mpsc::Sender<(Ordered, Option<OwnedSemaphorePermit>)>,
    envelope: Envelope,
    bytes: Bytes,
    room: Option<OwnedSemaphorePermit>,
    max_inbound: usize,
) -> bool {
    if envelope.id == 0 {
        tracing::warn!("dropping the connection: a frame had id 0");
        return false;
    }
    match envelope.kind {
        Kind::Reply => {
            let Some(ok) = envelope.ok else {
                tracing::warn!("dropping the connection: a reply had no ok");
                return false;
            };
            let reply = if ok {
                Ok(Answer { value: envelope.value.unwrap_or_else(null), bytes })
            } else {
                Err(RpcError { message: envelope.error.unwrap_or_else(|| "The request failed.".into()), code: envelope.code, data: envelope.data })
            };
            let at_once = {
                let mut pending = shared.pending.lock().expect("pending lock");
                if pending.get(&envelope.id).is_some_and(|waiting| waiting.now) { pending.remove(&envelope.id) } else { None }
            };
            if let Some(waiting) = at_once {
                let _ = waiting.reply.send(reply);
                return true;
            }
            ordered.send((Ordered::Reply { id: envelope.id, reply }, room)).await.is_ok()
        }
        Kind::Abort => {
            if let Some(token) = shared.running.lock().expect("running lock").get(&envelope.id) {
                token.cancel();
            }
            true
        }
        Kind::Event => {
            let Some(method) = envelope.method else {
                tracing::warn!("dropping the connection: an event had no method");
                return false;
            };
            let params = envelope.params.unwrap_or_else(null);
            ordered.send((Ordered::Event(Incoming { id: envelope.id, method, params, bytes }), room)).await.is_ok()
        }
        Kind::Request => {
            let Some(method) = envelope.method else {
                tracing::warn!("dropping the connection: a request had no method");
                return false;
            };
            let params = envelope.params.unwrap_or_else(null);
            let id = envelope.id;
            let token = shared.root.child_token();
            // The lock is released before anything is awaited.
            let admitted = {
                let mut running = shared.running.lock().expect("running lock");
                if running.contains_key(&id) {
                    None
                } else if running.len() >= max_inbound {
                    Some(false)
                } else {
                    running.insert(id, token.clone());
                    Some(true)
                }
            };
            match admitted {
                None => {
                    tracing::warn!(id, "dropping the connection: duplicate request id");
                    false
                }
                Some(false) => {
                    shared.send(&Envelope::reply_err(id, RpcError::coded("BUSY", "Too many requests are running.")), &Bytes::new()).await;
                    true
                }
                Some(true) => ordered.send((Ordered::Request { id, call: Incoming { id, method, params, bytes }, token }, room)).await.is_ok(),
            }
        }
    }
}

/// A handler made of two closures, for small processes and tests.
pub struct FnHandler<Q, E> {
    pub request: Q,
    pub event: E,
}

impl<Q, E> Handler for FnHandler<Q, E>
where
    Q: Fn(Incoming, CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> + Send + Sync + 'static,
    E: Fn(Incoming) -> BoxFuture<()> + Send + Sync + 'static,
{
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        (self.request)(call, cancel)
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        (self.event)(event)
    }
}

/// Wraps a serializable value as a reply.
pub fn reply<T: Serialize>(value: &T) -> Result<Box<RawValue>, RpcError> {
    Ok(serde_json::value::to_raw_value(value)?)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    type Raw = Result<Box<RawValue>, RpcError>;

    fn pair<A: Handler, B: Handler>(a: A, b: B) -> (Peer, Peer) {
        let (left, right) = tokio::io::duplex(64 * 1024);
        let (lr, lw) = tokio::io::split(left);
        let (rr, rw) = tokio::io::split(right);
        (Peer::connect(lr, lw, a, Options::default()), Peer::connect(rr, rw, b, Options::default()))
    }

    fn echo() -> impl Handler {
        FnHandler {
            request: |call: Incoming, _cancel: CancellationToken| -> BoxFuture<Raw> {
                Box::pin(async move {
                    match call.method.as_str() {
                        "echo" => Ok(call.params),
                        "fail" => Err(RpcError::coded("NOPE", "It failed.")),
                        other => Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {other}"))),
                    }
                })
            },
            event: |_event: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
        }
    }

    #[tokio::test]
    async fn a_connection_that_nobody_holds_ends_after_what_was_sent() {
        let (told, mut hear) = mpsc::unbounded_channel();
        let far = FnHandler {
            request: |_call: Incoming, _cancel: CancellationToken| -> BoxFuture<Raw> { Box::pin(std::future::pending()) },
            event: move |event: Incoming| -> BoxFuture<()> {
                let _ = told.send(event.method);
                Box::pin(async {})
            },
        };
        let (near, far) = pair(Mute, far);
        let other = near.clone();
        drop(near);
        other.event("one", &json!({})).await.unwrap();
        assert!(!far.is_closed(), "somebody still holds it");
        // A question that is given up is the usual end of one that takes too long.
        assert!(tokio::time::timeout(Duration::from_millis(20), other.request::<_, bool>("wait", &json!({}))).await.is_err());
        other.event("two", &json!({})).await.unwrap();
        drop(other);
        tokio::time::timeout(Duration::from_secs(5), far.closed()).await.expect("the other side hears that it ended");
        assert_eq!((hear.recv().await.as_deref(), hear.recv().await.as_deref()), (Some("one"), Some("two")));
    }

    #[tokio::test]
    async fn a_connection_that_nobody_reads_ends_when_it_is_closed() {
        let (left, right) = tokio::io::duplex(64);
        let (lr, lw) = tokio::io::split(left);
        let near = Peer::connect(lr, lw, Mute, Options::default());
        near.event("long", &"x".repeat(1000)).await.unwrap();
        tokio::task::yield_now().await;
        near.close();
        // Its tasks let go of the stream, so the other end reads what came and then the end of it.
        let mut right = right;
        let mut read = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), tokio::io::AsyncReadExt::read_to_end(&mut right, &mut read)).await.expect("the end").unwrap();
    }

    #[tokio::test]
    async fn a_request_gets_its_reply_and_an_error_keeps_its_code() {
        let (client, _server) = pair(Mute, echo());
        let value: serde_json::Value = client.request("echo", &json!({"a": [1, 2]})).await.unwrap();
        assert_eq!(value, json!({"a": [1, 2]}));
        let error = client.request::<_, serde_json::Value>("fail", &json!({})).await.unwrap_err();
        assert_eq!(error.code.as_deref(), Some("NOPE"));
        assert_eq!(error.message, "It failed.");
        let error = client.request::<_, serde_json::Value>("nothing", &json!({})).await.unwrap_err();
        assert_eq!(error.code.as_deref(), Some("UNKNOWN_METHOD"));
    }

    /// Answers with the bytes it was given, the other way round.
    struct Turns(Mutex<Vec<(String, Bytes)>>);

    impl Handler for Arc<Turns> {
        fn request(&self, _call: Incoming, _cancel: CancellationToken) -> BoxFuture<Raw> {
            Box::pin(async { reply(&"without bytes") })
        }

        fn answer(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
            Box::pin(async move {
                let turned: Vec<u8> = call.bytes.iter().rev().copied().collect();
                Ok(Answer { value: call.params, bytes: turned.into() })
            })
        }

        fn event(&self, event: Incoming) -> BoxFuture<()> {
            self.0.lock().unwrap().push((event.method, event.bytes));
            Box::pin(async {})
        }
    }

    #[tokio::test]
    async fn bytes_go_beside_a_request_an_answer_and_an_event() {
        let turns = Arc::new(Turns(Mutex::default()));
        let (client, _server) = pair(Mute, turns.clone());
        let large: Vec<u8> = (0..3_000_000u32).map(|at| (at % 251) as u8).collect();
        let (value, back) = client.request_bytes::<_, serde_json::Value>("turn", &json!({"a": 1}), large.clone().into()).await.unwrap();
        assert_eq!(value, json!({"a": 1}));
        assert!(back.iter().rev().eq(large.iter()));
        client.event_bytes("part", &json!({}), Bytes::from_static(b"\x00\x01")).await.unwrap();
        client.event("plain", &json!({})).await.unwrap();
        let (_, nothing) = client.request_bytes::<_, serde_json::Value>("turn", &json!({}), Bytes::new()).await.unwrap();
        assert!(nothing.is_empty());
        assert_eq!(*turns.0.lock().unwrap(), [("part".to_owned(), Bytes::from_static(b"\x00\x01")), ("plain".to_owned(), Bytes::new())]);
    }

    #[tokio::test]
    async fn requests_run_side_by_side_and_replies_find_their_caller() {
        let handler = FnHandler {
            request: |call: Incoming, _c: CancellationToken| -> BoxFuture<Raw> {
                Box::pin(async move {
                    let n: u64 = call.parse().unwrap();
                    tokio::time::sleep(Duration::from_millis(30 - n * 10)).await;
                    reply(&n)
                })
            },
            event: |_e: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
        };
        let (client, _server) = pair(Mute, handler);
        let (a, b, c) =
            tokio::join!(client.request::<_, u64>("slow", &0u64), client.request::<_, u64>("slow", &1u64), client.request::<_, u64>("slow", &2u64),);
        assert_eq!((a.unwrap(), b.unwrap(), c.unwrap()), (0, 1, 2));
    }

    #[tokio::test]
    async fn events_arrive_in_order() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let handler = FnHandler {
            request: |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> { Box::pin(async { reply(&true) }) },
            event: move |event: Incoming| -> BoxFuture<()> {
                let sink = sink.clone();
                let tx = tx.clone();
                Box::pin(async move {
                    let n: u64 = event.parse().unwrap();
                    sink.lock().unwrap().push(n);
                    if n == 99 {
                        let _ = tx.send(());
                    }
                })
            },
        };
        let (client, _server) = pair(Mute, handler);
        for n in 0..100u64 {
            client.event("tick", &n).await.unwrap();
        }
        rx.recv().await.unwrap();
        assert_eq!(*seen.lock().unwrap(), (0..100).collect::<Vec<_>>());
    }

    /// A turn reports its work through events and ends with a reply. The caller must find every
    /// event applied when the reply reaches it, however slow the event handler is.
    #[tokio::test]
    async fn a_reply_never_overtakes_the_events_sent_before_it() {
        let applied = Arc::new(Mutex::new(Vec::new()));
        let sink = applied.clone();
        // The caller's side: a slow event handler.
        let caller_handler = FnHandler {
            request: |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> { Box::pin(async { reply(&true) }) },
            event: move |event: Incoming| -> BoxFuture<()> {
                let sink = sink.clone();
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    sink.lock().unwrap().push(event.parse::<u64>().unwrap());
                })
            },
        };
        // The worker's side: it needs its own peer to send events, so it gets it through a slot.
        let slot: Arc<Mutex<Option<Peer>>> = Arc::new(Mutex::new(None));
        let worker_slot = slot.clone();
        let worker_handler = FnHandler {
            request: move |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> {
                let slot = worker_slot.clone();
                Box::pin(async move {
                    let me = slot.lock().unwrap().clone().expect("the worker's peer");
                    for n in 0..20u64 {
                        me.event("delta", &n).await.unwrap();
                    }
                    reply(&"done")
                })
            },
            event: |_e: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
        };
        let (caller, worker) = pair(caller_handler, worker_handler);
        *slot.lock().unwrap() = Some(worker);
        let answer: String = caller.request("turn", &json!({})).await.unwrap();
        assert_eq!(answer, "done");
        assert_eq!(*applied.lock().unwrap(), (0..20).collect::<Vec<_>>(), "every event was applied before the reply arrived");
    }

    /// A request's handler starts only after the events sent before it were handled.
    #[tokio::test]
    async fn a_request_starts_after_the_events_sent_before_it() {
        let applied = Arc::new(Mutex::new(0u64));
        let (sink, seen) = (applied.clone(), applied.clone());
        let handler = FnHandler {
            request: move |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> {
                let seen = seen.clone();
                Box::pin(async move { reply(&*seen.lock().unwrap()) })
            },
            event: move |_e: Incoming| -> BoxFuture<()> {
                let sink = sink.clone();
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    *sink.lock().unwrap() += 1;
                })
            },
        };
        let (client, _server) = pair(Mute, handler);
        for n in 0..10u64 {
            client.event("tick", &n).await.unwrap();
        }
        let count: u64 = client.request("count", &json!({})).await.unwrap();
        assert_eq!(count, 10);
    }

    /// The other side answers and hangs up at once: the answer still reaches its caller.
    #[tokio::test]
    async fn a_reply_that_arrived_survives_the_end_of_the_stream() {
        for _ in 0..50 {
            let slot: Arc<Mutex<Option<Peer>>> = Arc::new(Mutex::new(None));
            let server_slot = slot.clone();
            let handler = FnHandler {
                request: move |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> {
                    let slot = server_slot.clone();
                    Box::pin(async move {
                        // Close our side shortly after the reply was written.
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(2)).await;
                            if let Some(me) = slot.lock().unwrap().clone() {
                                me.close();
                            }
                        });
                        reply(&"bye")
                    })
                },
                event: |_e: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
            };
            let (client, server) = pair(Mute, handler);
            *slot.lock().unwrap() = Some(server);
            let answer: String = client.request("stop", &json!({})).await.unwrap();
            assert_eq!(answer, "bye");
        }
    }

    #[tokio::test]
    async fn dropping_a_request_aborts_the_work_on_the_other_side() {
        let (cancelled_tx, mut cancelled_rx) = mpsc::unbounded_channel();
        let handler = FnHandler {
            request: move |_c: Incoming, cancel: CancellationToken| -> BoxFuture<Raw> {
                let cancelled_tx = cancelled_tx.clone();
                Box::pin(async move {
                    cancel.cancelled().await;
                    let _ = cancelled_tx.send(());
                    Err(RpcError::cancelled())
                })
            },
            event: |_e: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
        };
        let (client, _server) = pair(Mute, handler);
        let token = CancellationToken::new();
        let waiting = {
            let client = client.clone();
            let token = token.clone();
            tokio::spawn(async move { client.request_cancellable::<_, serde_json::Value>("hang", &json!({}), &token).await })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        token.cancel();
        assert_eq!(waiting.await.unwrap().unwrap_err().code.as_deref(), Some("CANCELLED"));
        tokio::time::timeout(Duration::from_secs(2), cancelled_rx.recv()).await.expect("the handler was told to stop").unwrap();
    }

    #[tokio::test]
    async fn a_lost_connection_fails_waiting_requests_and_later_ones() {
        let handler = FnHandler {
            request: |_c: Incoming, cancel: CancellationToken| -> BoxFuture<Raw> {
                Box::pin(async move {
                    cancel.cancelled().await;
                    Err(RpcError::cancelled())
                })
            },
            event: |_e: Incoming| -> BoxFuture<()> { Box::pin(async {}) },
        };
        let (client, server) = pair(Mute, handler);
        let waiting = {
            let client = client.clone();
            tokio::spawn(async move { client.request::<_, serde_json::Value>("hang", &json!({})).await })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        server.close();
        assert_eq!(waiting.await.unwrap().unwrap_err().code.as_deref(), Some("DISCONNECTED"));
        tokio::time::timeout(Duration::from_secs(2), client.closed()).await.expect("the client saw the end");
        assert_eq!(client.request::<_, serde_json::Value>("echo", &json!(1)).await.unwrap_err().code.as_deref(), Some("DISCONNECTED"));
    }

    #[tokio::test]
    async fn large_payloads_pass_through_unparsed() {
        let (client, _server) = pair(Mute, echo());
        let big = "x".repeat(3 * 1024 * 1024);
        let value: String = client.request("echo", &big).await.unwrap();
        assert_eq!(value.len(), big.len());
    }

    /// A side that doesn't get on with its events holds the sender back, and loses nothing.
    #[tokio::test]
    async fn what_waits_for_a_slow_side_is_bounded_in_bytes() {
        let (let_go, held) = tokio::sync::watch::channel(false);
        let seen = Arc::new(AtomicU64::new(0));
        let handler = FnHandler {
            request: |_c: Incoming, _t: CancellationToken| -> BoxFuture<Raw> { Box::pin(async { reply(&()) }) },
            event: {
                let seen = seen.clone();
                move |event: Incoming| -> BoxFuture<()> {
                    let (mut held, seen) = (held.clone(), seen.clone());
                    Box::pin(async move {
                        let _ = held.wait_for(|go| *go).await;
                        let (at, _): (u64, String) = event.parse().unwrap();
                        assert_eq!(seen.fetch_add(1, Ordering::SeqCst), at);
                    })
                }
            },
        };
        let (left, right) = tokio::io::duplex(64 * 1024);
        let ((lr, lw), (rr, rw)) = (tokio::io::split(left), tokio::io::split(right));
        let options = Options { waiting_bytes: 1 << 20, ..Options::default() };
        let (client, _server) = (Peer::connect(lr, lw, Mute, options), Peer::connect(rr, rw, handler, options));
        let sent = Arc::new(AtomicU64::new(0));
        let sending = {
            let (client, sent) = (client.clone(), sent.clone());
            tokio::spawn(async move {
                for at in 0..400_u64 {
                    client.event("tick", &(at, "x".repeat(64 * 1024))).await.unwrap();
                    sent.fetch_add(1, Ordering::SeqCst);
                }
                // One that is larger than all the room there is goes through as well.
                client.event("tick", &(400, "x".repeat(3 << 20))).await.unwrap();
            })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        let waiting = sent.load(Ordering::SeqCst);
        assert!((8..=40).contains(&waiting), "{waiting} of 64 KB wait");
        let_go.send(true).unwrap();
        sending.await.unwrap();
        client.request::<_, ()>("after", &()).await.unwrap();
        assert_eq!(seen.load(Ordering::SeqCst), 401, "the answer came after every event");
    }

    /// A connection whose handler works on a runtime with one thread, and the far side of it.
    fn beside(work: &tokio::runtime::Runtime, handler: impl Handler, far: impl Handler) -> (Peer, Peer) {
        let (left, right) = tokio::io::duplex(64 * 1024);
        let (lr, lw) = tokio::io::split(left);
        let (rr, rw) = tokio::io::split(right);
        (Peer::connect_for(work.handle().clone(), lr, lw, handler, Options::default()), Peer::connect(rr, rw, far, Options::default()))
    }

    #[test]
    fn a_reply_arrives_while_all_who_work_wait_for_who_asked() {
        let work = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let reads = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        // What the one who asks holds. An event and a request of the other side both need it.
        let held = Arc::new(Mutex::new(()));
        let (began, waits) = std::sync::mpsc::channel();
        let (needs, also) = (held.clone(), held.clone());
        let handler = FnHandler {
            request: move |_call: Incoming, _cancel: CancellationToken| -> BoxFuture<Raw> {
                let needs = needs.clone();
                Box::pin(async move { reply(&needs.lock().map(|_| true).unwrap()) })
            },
            event: move |_event: Incoming| -> BoxFuture<()> {
                let (also, began) = (also.clone(), began.clone());
                Box::pin(async move {
                    began.send(()).unwrap();
                    drop(also.lock());
                })
            },
        };
        let (near, far) = {
            let _there = reads.enter();
            beside(&work, handler, echo())
        };
        let holding = held.lock().unwrap();
        reads.block_on(far.event("needs it", &json!({}))).unwrap();
        waits.recv_timeout(Duration::from_secs(5)).expect("the event is being handled");
        let (answered, hear) = std::sync::mpsc::channel();
        let there = reads.handle().clone();
        let asks = near.clone();
        std::thread::spawn(move || answered.send(there.block_on(asks.request_now::<_, serde_json::Value>("echo", &json!({"a": 1})))));
        let answer = hear.recv_timeout(Duration::from_secs(5)).expect("the reply waits neither for the thread that works nor for the event");
        assert_eq!(answer.unwrap(), json!({"a": 1}));
        drop(holding);
        // What waited goes on.
        assert!(reads.block_on(async { tokio::time::timeout(Duration::from_secs(5), far.request::<_, bool>("needs it", &json!({}))).await }).unwrap().unwrap());
    }

    #[tokio::test]
    async fn a_reply_that_waits_its_turn_comes_after_the_events_before_it() {
        let (go, gate) = watch::channel(false);
        let near = FnHandler {
            request: |_call: Incoming, _cancel: CancellationToken| -> BoxFuture<Raw> { Box::pin(async { reply(&true) }) },
            event: move |_event: Incoming| -> BoxFuture<()> {
                let mut gate = gate.clone();
                Box::pin(async move { drop(gate.wait_for(|open| *open).await) })
            },
        };
        let (near, far) = pair(near, echo());
        far.event("first", &json!({})).await.unwrap();
        let (usual, now) = (near.clone(), near.clone());
        let mut usual = tokio::spawn(async move { usual.request::<_, serde_json::Value>("echo", &json!(1)).await });
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), now.request_now::<_, serde_json::Value>("echo", &json!(2))).await.expect("at once").unwrap(),
            json!(2)
        );
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut usual).await.is_err(), "it waits for the event");
        go.send_replace(true);
        assert_eq!(usual.await.unwrap().unwrap(), json!(1));
    }
}
