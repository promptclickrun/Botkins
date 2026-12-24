//! A Chrome DevTools Protocol client.
//!
//! Follows `desktop/desktop/browser/cdp-pipe.mjs`. Chromium started with `--remote-debugging-pipe`
//! reads commands on descriptor 3 and writes answers on descriptor 4, each message a UTF-8 JSON
//! text ended by a NUL byte. No port is opened: only the process that holds the pipe can talk to
//! the browser. The client itself speaks in whole messages, so the same client serves a pipe
//! ([`CdpClient::from_pipe`]), the pane of the app's window, or a scripted peer in a test
//! ([`CdpClient::from_frames`]).

use std::{
    collections::{HashMap, VecDeque},
    fmt,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, js, json};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{Notify, mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;

/// How long a command may take unless the caller says.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
/// Most bytes of a message that may wait for its end: room for a full-page screenshot. A larger one is
/// skipped.
pub const MAX_BUFFER_BYTES: usize = 24 * 1024 * 1024;
/// Most bytes of commands that may wait to be written. A command that doesn't fit is refused at
/// once, rather than held for a browser that isn't reading.
pub const MAX_QUEUE_BYTES: usize = 16 * 1024 * 1024;

/// How much of a message is kept to say which one it was, when the rest is too large to hold.
const HEAD_BYTES: usize = 1024;

/// Reads a message from the browser as JavaScript does, which is how Chromium means it. A page's text
/// can hold half of a surrogate pair (an emoji cut in two, or the bytes of an upload shown as text), and
/// a page's document can be nested deeply.
pub(crate) fn read_message(bytes: &[u8]) -> Option<Value> {
    js::parse_deep(&String::from_utf8_lossy(bytes)).ok()
}

/// What a message that can't be read is: the command it answers, or its event.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Label {
    pub(crate) id: Option<u64>,
    pub(crate) method: Option<String>,
}

impl Label {
    /// Reads the plain fields a message starts with, and stops at the first that holds others. A page
    /// can't choose these, so nothing of the content is in a label.
    pub(crate) fn of(message: &[u8]) -> Self {
        let head = String::from_utf8_lossy(&message[..message.len().min(HEAD_BYTES)]);
        let mut label = Self::default();
        let mut rest = head.trim_start().strip_prefix('{');
        while let Some((key, after)) = rest.and_then(plain) {
            let Some((value, after)) = after.trim_start().strip_prefix(':').and_then(plain) else { break };
            match key.as_str() {
                Some("id") => label.id = value.as_u64(),
                Some("method") => label.method = value.as_str().filter(|name| is_method(name)).map(str::to_owned),
                _ => {}
            }
            rest = after.trim_start().strip_prefix(',');
        }
        label
    }
}

/// The text or number that `text` starts with, and what follows it.
fn plain(text: &str) -> Option<(Value, &str)> {
    let text = text.trim_start();
    if !text.starts_with(|first: char| first == '"' || first.is_ascii_digit()) {
        return None;
    }
    let mut values = serde_json::Deserializer::from_str(text).into_iter::<Value>();
    let value = values.next()?.ok()?;
    Some((value, &text[values.byte_offset()..]))
}

/// Whether a text has the form of a protocol method, such as `Page.frameNavigated`.
fn is_method(name: &str) -> bool {
    (1..=80).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')
}

/// Why a command didn't give an answer.
#[derive(Clone, Debug, PartialEq)]
pub struct CdpError {
    pub message: String,
    /// The protocol's own code, when the browser answered with an error.
    pub code: Option<i64>,
    pub method: Option<String>,
    pub data: Option<Value>,
}

impl CdpError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: None, method: None, data: None }
    }

    fn of(method: &str, message: impl Into<String>) -> Self {
        Self { method: Some(method.to_owned()), ..Self::new(message) }
    }
}

impl fmt::Display for CdpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CdpError {}

impl From<CdpError> for bk_base::Error {
    fn from(error: CdpError) -> Self {
        match error.code {
            Some(code) => bk_base::Error::coded(code.to_string(), error.message),
            None => bk_base::Error::new(error.message),
        }
    }
}

/// How one command is sent.
#[derive(Clone, Debug)]
pub struct SendOptions {
    /// The page session of a flattened target, or nothing for the browser itself.
    pub session: Option<String>,
    pub timeout: Duration,
    /// Ends the wait with "Stopped." when it is cancelled.
    pub cancel: Option<CancellationToken>,
}

impl Default for SendOptions {
    fn default() -> Self {
        Self { session: None, timeout: DEFAULT_TIMEOUT, cancel: None }
    }
}

impl SendOptions {
    pub fn session(session: &str) -> Self {
        Self { session: Some(session.to_owned()), ..Self::default() }
    }

    pub fn within(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn millis(self, ms: u64) -> Self {
        self.within(Duration::from_millis(ms))
    }

    pub fn stoppable(mut self, cancel: &CancellationToken) -> Self {
        self.cancel = Some(cancel.clone());
        self
    }

    pub fn stoppable_by(mut self, cancel: Option<&CancellationToken>) -> Self {
        self.cancel = cancel.cloned();
        self
    }
}

/// Which events a listener hears.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Filter {
    Any,
    /// Only the browser's own events, not a page's.
    Browser,
    Session(String),
}

impl Filter {
    fn admits(&self, session: Option<&str>) -> bool {
        match self {
            Self::Any => true,
            Self::Browser => session.is_none(),
            Self::Session(wanted) => session == Some(wanted.as_str()),
        }
    }
}

type Handler = Arc<dyn Fn(&str, &Value, Option<&str>) + Send + Sync>;
type CloseHandler = Arc<dyn Fn(&CdpError) + Send + Sync>;

struct Pending {
    method: String,
    done: oneshot::Sender<Result<Value, CdpError>>,
}

/// A command waiting to be written.
struct Frame {
    id: u64,
    payload: String,
    /// Cancelled when nobody waits for the answer any more.
    gone: CancellationToken,
}

impl Frame {
    /// The bytes it takes on the pipe: the message and its NUL.
    fn weight(&self) -> usize {
        self.payload.len() + 1
    }
}

/// Why a command wasn't queued.
enum Refused {
    Closed,
    Full,
    TooLarge,
}

#[derive(Default)]
struct Held {
    frames: VecDeque<Frame>,
    bytes: usize,
    closed: bool,
}

/// The commands that wait to be written, bounded in bytes.
struct Queue {
    held: Mutex<Held>,
    ready: Notify,
    limit: usize,
}

impl Queue {
    fn new(limit: usize) -> Self {
        Self { held: Mutex::new(Held::default()), ready: Notify::new(), limit }
    }

    fn push(&self, frame: Frame) -> Result<(), Refused> {
        let weight = frame.weight();
        {
            let mut held = self.held.lock();
            if held.closed {
                return Err(Refused::Closed);
            }
            if weight > self.limit {
                return Err(Refused::TooLarge);
            }
            if held.bytes + weight > self.limit {
                return Err(Refused::Full);
            }
            held.bytes += weight;
            held.frames.push_back(frame);
        }
        self.ready.notify_one();
        Ok(())
    }

    /// Takes a command back that wasn't written yet.
    fn remove(&self, id: u64) {
        let mut held = self.held.lock();
        if let Some(at) = held.frames.iter().position(|frame| frame.id == id)
            && let Some(frame) = held.frames.remove(at)
        {
            held.bytes -= frame.weight();
        }
    }

    fn close(&self) {
        let mut held = self.held.lock();
        held.closed = true;
        held.frames.clear();
        held.bytes = 0;
    }

    fn len(&self) -> usize {
        self.held.lock().frames.len()
    }

    /// The next command to write. Waits for one.
    async fn next(&self) -> Frame {
        loop {
            {
                let mut held = self.held.lock();
                if let Some(frame) = held.frames.pop_front() {
                    held.bytes -= frame.weight();
                    return frame;
                }
            }
            self.ready.notified().await;
        }
    }
}

#[derive(Default)]
struct State {
    closed: bool,
    pending: HashMap<u64, Pending>,
    listeners: Vec<(u64, Filter, Handler)>,
    close_listeners: Vec<(u64, CloseHandler)>,
    next_listener: u64,
}

struct Inner {
    seq: AtomicU64,
    state: Mutex<State>,
    queue: Queue,
    stop: CancellationToken,
}

/// Holds the entry of a command that waits for its answer. When it is dropped (answered, expired,
/// stopped, or the caller's future dropped) the entry goes, and a command not yet written is
/// never written.
struct Waiting {
    inner: Arc<Inner>,
    id: u64,
    gone: CancellationToken,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.gone.cancel();
        self.inner.state.lock().pending.remove(&self.id);
        self.inner.queue.remove(self.id);
    }
}

/// The sizes a client keeps to.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Most bytes of one message from the browser.
    pub read: usize,
    /// Most bytes of commands waiting to be written.
    pub write: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { read: MAX_BUFFER_BYTES, write: MAX_QUEUE_BYTES }
    }
}

/// A connection to a browser's DevTools. Cheap to clone: the clones are the same connection.
#[derive(Clone)]
pub struct CdpClient {
    inner: Arc<Inner>,
}

/// An event listener or a close listener. It is taken off when this is dropped.
#[must_use = "the listener is taken off when this is dropped"]
pub struct Subscription {
    inner: Option<Arc<Inner>>,
    id: u64,
    close: bool,
}

impl Subscription {
    fn none() -> Self {
        Self { inner: None, id: 0, close: false }
    }

    /// Takes the listener off now.
    pub fn off(self) {}
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.take() {
            let mut state = inner.state.lock();
            if self.close {
                state.close_listeners.retain(|(id, _)| *id != self.id);
            } else {
                state.listeners.retain(|(id, _, _)| *id != self.id);
            }
        }
    }
}

impl CdpClient {
    fn new(limits: Limits) -> Self {
        Self {
            inner: Arc::new(Inner {
                seq: AtomicU64::new(0),
                state: Mutex::new(State::default()),
                queue: Queue::new(limits.write),
                stop: CancellationToken::new(),
            }),
        }
    }

    /// A client over whole messages: what it sends goes to `out`, what comes from the browser
    /// arrives on `input`. Both channels are bounded, so a side that doesn't keep up holds the
    /// other back; a command whose caller has given up is not sent. The end of `input` closes the
    /// client, and so does the end of `out`. Must be made inside a runtime.
    pub fn from_frames(out: mpsc::Sender<String>, mut input: mpsc::Receiver<String>) -> Self {
        let client = Self::new(Limits::default());
        let writing = client.clone();
        tokio::spawn(async move {
            loop {
                let frame = tokio::select! {
                    () = writing.inner.stop.cancelled() => return,
                    frame = writing.inner.queue.next() => frame,
                };
                // Reserving a place is safe to stop: nothing is sent until the place is held.
                let place = tokio::select! {
                    biased;
                    () = writing.inner.stop.cancelled() => return,
                    () = frame.gone.cancelled() => continue,
                    place = out.reserve() => place,
                };
                match place {
                    Ok(place) => place.send(frame.payload),
                    Err(_) => {
                        writing.fail_all(CdpError::new("Chromium CDP pipe closed."));
                        return;
                    }
                }
            }
        });
        let reading = client.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = reading.inner.stop.cancelled() => return,
                    frame = input.recv() => match frame {
                        Some(frame) => {
                            if !reading.take(frame.as_bytes()) {
                                return;
                            }
                        }
                        None => {
                            reading.fail_all(CdpError::new("Chromium CDP pipe ended."));
                            return;
                        }
                    },
                }
            }
        });
        client
    }

    /// A client over a pipe pair: NUL-ended messages written to `writer`, read from `reader`.
    ///
    /// Nothing but the pipe's own buffer holds a message that was read: each is handled as it
    /// arrives. A command is written whole, and only while its caller still waits; when the caller
    /// goes away in the middle of a write, the connection is closed, so the half message can never
    /// be finished into a command the caller was told had failed.
    pub fn from_pipe<R, W>(reader: R, writer: W, limits: Limits) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let client = Self::new(limits);
        let writing = client.clone();
        tokio::spawn(async move { writing.write_pipe(writer).await });
        let reading = client.clone();
        tokio::spawn(async move { reading.read_pipe(reader, limits.read).await });
        client
    }

    async fn write_pipe<W: AsyncWrite + Unpin>(&self, mut writer: W) {
        loop {
            let frame = tokio::select! {
                () = self.inner.stop.cancelled() => return,
                frame = self.inner.queue.next() => frame,
            };
            if frame.gone.is_cancelled() {
                continue;
            }
            let mut bytes = frame.payload.into_bytes();
            bytes.push(0);
            let outcome = tokio::select! {
                biased;
                () = self.inner.stop.cancelled() => return,
                () = frame.gone.cancelled() => Err(CdpError::new("CDP command was given up while it was being written.")),
                written = async {
                    writer.write_all(&bytes).await?;
                    writer.flush().await
                } => written.map_err(|error| CdpError::new(error.to_string())),
            };
            if let Err(error) = outcome {
                // Part of a message may be on the pipe: nothing may follow it.
                self.fail_all(error);
                return;
            }
        }
    }

    async fn read_pipe<R: AsyncRead + Unpin>(&self, mut reader: R, max_buffer: usize) {
        let mut buffered: Vec<u8> = Vec::new();
        // The bytes let go of a message that is too large to hold. Its start stays in `buffered`.
        let mut dropped = 0;
        let mut scanned = 0;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let read = tokio::select! {
                () = self.inner.stop.cancelled() => return,
                read = reader.read(&mut chunk) => read,
            };
            let count = match read {
                Ok(0) => {
                    self.fail_all(CdpError::new("Chromium CDP pipe ended."));
                    return;
                }
                Err(error) => {
                    self.fail_all(CdpError::new(error.to_string()));
                    return;
                }
                Ok(count) => count,
            };
            buffered.extend_from_slice(&chunk[..count]);
            while let Some(found) = buffered[scanned..].iter().position(|byte| *byte == 0) {
                let end = scanned + found;
                let frame: Vec<u8> = buffered.drain(..=end).collect();
                scanned = 0;
                let body = &frame[..frame.len() - 1];
                if dropped > 0 {
                    self.skip(body, dropped + body.len());
                    dropped = 0;
                } else if !body.is_empty() && !self.take(body) {
                    return;
                }
            }
            if dropped > 0 || buffered.len() > max_buffer {
                let head = buffered[..buffered.len().min(HEAD_BYTES).min(max_buffer)].to_vec();
                dropped += buffered.len() - head.len();
                buffered = head;
            }
            scanned = buffered.len();
        }
    }

    /// Whether two handles are the same connection.
    pub fn same(&self, other: &CdpClient) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    pub fn is_closed(&self) -> bool {
        self.inner.state.lock().closed
    }

    /// Waits until the connection has ended.
    pub async fn closed(&self) {
        self.inner.stop.cancelled().await;
    }

    /// How many commands wait for an answer, and how many of them are not written yet.
    pub fn waiting(&self) -> (usize, usize) {
        (self.inner.state.lock().pending.len(), self.inner.queue.len())
    }

    /// Takes one message from the browser as it came. False when the client closed.
    fn take(&self, bytes: &[u8]) -> bool {
        match read_message(bytes) {
            Some(message) => self.accept(&message),
            None => {
                self.skip(bytes, bytes.len());
                !self.is_closed()
            }
        }
    }

    /// Passes over a message that can't be read or held. The messages after it are whole, so the
    /// browser goes on: only the command it answers fails.
    fn skip(&self, start: &[u8], size: usize) {
        let label = Label::of(start);
        let job = label.id.and_then(|id| self.inner.state.lock().pending.remove(&id));
        let method = job.as_ref().map(|job| job.method.clone()).or(label.method);
        tracing::warn!("Skipped a message from Chromium that could not be read: {}, {size} bytes.", method.as_deref().unwrap_or("no method"));
        if let Some(job) = job {
            let error = CdpError::of(&job.method, format!("The browser's answer to {} could not be read.", job.method));
            let _ = job.done.send(Err(error));
        }
    }

    /// Takes one message from the browser. False when the client closed.
    fn accept(&self, message: &Value) -> bool {
        if !message.is_object() {
            return true;
        }
        if let Some(id) = message.at("id").as_u64() {
            let job = self.inner.state.lock().pending.remove(&id);
            let Some(job) = job else { return true };
            let answer = match message.object("error") {
                Some(error) => {
                    let said = error.text("message").filter(|text| !text.is_empty()).map_or_else(|| format!("CDP {} failed", job.method), str::to_owned);
                    let data = error.at("data");
                    let detail = if bk_base::json::truthy(data) { format!(": {}", js::string(data)) } else { String::new() };
                    Err(CdpError {
                        message: format!("{said}{detail}"),
                        code: error.at("code").as_i64(),
                        method: Some(job.method.clone()),
                        data: bk_base::json::truthy(data).then(|| data.clone()),
                    })
                }
                None => Ok(match message.at("result") {
                    Value::Null => json!({}),
                    result => result.clone(),
                }),
            };
            let _ = job.done.send(answer);
            return true;
        }
        if let Some(method) = message.text("method") {
            let params = match message.at("params") {
                Value::Null => json!({}),
                params => params.clone(),
            };
            let session = message.text("sessionId").map(str::to_owned);
            let heard: Vec<Handler> = self
                .inner
                .state
                .lock()
                .listeners
                .iter()
                .filter(|(_, filter, _)| filter.admits(session.as_deref()))
                .map(|(_, _, handler)| handler.clone())
                .collect();
            for handler in heard {
                handler(method, &params, session.as_deref());
            }
        }
        !self.is_closed()
    }

    /// Ends the connection and answers every waiting command with the reason.
    fn fail_all(&self, error: CdpError) {
        let (pending, listeners) = {
            let mut state = self.inner.state.lock();
            if state.closed {
                return;
            }
            state.closed = true;
            state.listeners.clear();
            (std::mem::take(&mut state.pending), std::mem::take(&mut state.close_listeners))
        };
        self.inner.queue.close();
        self.inner.stop.cancel();
        for (_, job) in pending {
            let _ = job.done.send(Err(error.clone()));
        }
        for (_, listener) in listeners {
            listener(&error);
        }
    }

    /// Closes the client, and the pipe with it. Commands still waiting fail with `reason`.
    pub fn close(&self, reason: &str) {
        self.fail_all(CdpError::new(reason));
    }

    /// Sends a command and waits for its result. When the wait ends for any reason (answer,
    /// timeout, stop, or the caller dropping this future) nothing of the command stays behind, and
    /// a command that was not written yet is never written.
    pub async fn send(&self, method: &str, params: Value, options: SendOptions) -> Result<Value, CdpError> {
        let SendOptions { session, timeout, cancel } = options;
        let closed = || CdpError::of(method, format!("CDP pipe closed before {method}."));
        if self.is_closed() {
            return Err(closed());
        }
        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return Err(CdpError::of(method, "Stopped."));
        }
        let id = self.inner.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let mut payload = json!({"id": id, "method": method, "params": if params.is_null() { json!({}) } else { params }});
        if let Some(session) = session.filter(|session| !session.is_empty()) {
            payload["sessionId"] = Value::String(session);
        }
        let (done, mut answered) = oneshot::channel();
        {
            let mut state = self.inner.state.lock();
            if state.closed {
                return Err(closed());
            }
            state.pending.insert(id, Pending { method: method.to_owned(), done });
        }
        let waiting = Waiting { inner: self.inner.clone(), id, gone: CancellationToken::new() };
        let frame = Frame { id, payload: js::stringify(&payload), gone: waiting.gone.clone() };
        match self.inner.queue.push(frame) {
            Ok(()) => {}
            Err(Refused::Closed) => return Err(closed()),
            Err(Refused::Full) => return Err(CdpError::of(method, format!("CDP {method} was not sent: the browser is not reading commands."))),
            Err(Refused::TooLarge) => return Err(CdpError::of(method, "Chromium CDP message exceeded maximum buffer size.")),
        }
        let stopped = async {
            match &cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        let outcome = tokio::select! {
            answer = &mut answered => answer.unwrap_or_else(|_| Err(CdpError::of(method, "Chromium CDP pipe closed."))),
            () = tokio::time::sleep(timeout) => Err(CdpError::of(method, format!("CDP {method} timed out after {}ms.", timeout.as_millis()))),
            () = stopped => Err(CdpError::of(method, "Stopped.")),
        };
        drop(waiting);
        outcome
    }

    /// Listens to events. A listener runs on the thread that reads the browser's messages: it
    /// must not wait.
    pub fn on_event(&self, filter: Filter, handler: impl Fn(&str, &Value, Option<&str>) + Send + Sync + 'static) -> Subscription {
        let mut state = self.inner.state.lock();
        if state.closed {
            return Subscription::none();
        }
        state.next_listener += 1;
        let id = state.next_listener;
        state.listeners.push((id, filter, Arc::new(handler)));
        Subscription { inner: Some(self.inner.clone()), id, close: false }
    }

    /// Listens for the connection to end. Told at once when it already has.
    pub fn on_close(&self, handler: impl Fn(&CdpError) + Send + Sync + 'static) -> Subscription {
        let mut state = self.inner.state.lock();
        if state.closed {
            drop(state);
            handler(&CdpError::new("Chromium CDP pipe already closed."));
            return Subscription::none();
        }
        state.next_listener += 1;
        let id = state.next_listener;
        state.close_listeners.push((id, Arc::new(handler)));
        Subscription { inner: Some(self.inner.clone()), id, close: true }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};

    use super::*;

    fn pipe(buffer: usize, write_limit: usize) -> (CdpClient, DuplexStream, DuplexStream) {
        let (client_out, browser_in) = duplex(buffer);
        let (browser_out, client_in) = duplex(64 * 1024);
        let client = CdpClient::from_pipe(client_in, client_out, Limits { read: MAX_BUFFER_BYTES, write: write_limit });
        (client, browser_in, browser_out)
    }

    fn big(n: usize) -> Value {
        json!({"expression": "x".repeat(n)})
    }

    async fn drained(mut peer: DuplexStream) -> Vec<u8> {
        let mut all = Vec::new();
        let _ = tokio::time::timeout(Duration::from_millis(500), peer.read_to_end(&mut all)).await;
        all
    }

    #[tokio::test]
    async fn a_command_that_expired_before_it_was_written_never_reaches_the_other_side() {
        let (client, mut browser_in, mut browser_out) = pipe(32, MAX_QUEUE_BYTES);
        // The first command is written slowly: the pipe holds 32 bytes and nobody reads.
        let first = tokio::spawn({
            let client = client.clone();
            async move { client.send("Runtime.evaluate", big(200), SendOptions::default().millis(10_000)).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let late = client.send("Page.reload", json!({}), SendOptions::default().millis(60)).await;
        assert_eq!(late.unwrap_err().message, "CDP Page.reload timed out after 60ms.");
        assert_eq!(client.waiting(), (1, 0), "the expired call left nothing behind, in the queue or the table");
        // Now the browser reads, and answers the first command.
        let mut received = Vec::new();
        let mut chunk = [0u8; 512];
        while !received.contains(&0) {
            let count = browser_in.read(&mut chunk).await.unwrap();
            received.extend_from_slice(&chunk[..count]);
        }
        let text = String::from_utf8(received[..received.len() - 1].to_vec()).unwrap();
        assert!(text.contains("Runtime.evaluate"));
        browser_out.write_all(b"{\"id\":1,\"result\":{\"ok\":true}}\0").await.unwrap();
        assert_eq!(first.await.unwrap().unwrap(), json!({"ok": true}));
        client.close("done");
        let rest = drained(browser_in).await;
        assert!(!String::from_utf8_lossy(&rest).contains("Page.reload"), "the expired command was written late");
        assert_eq!(client.waiting(), (0, 0));
    }

    #[tokio::test]
    async fn a_write_given_up_in_the_middle_closes_the_connection_and_finishes_no_command() {
        let (client, browser_in, _browser_out) = pipe(32, MAX_QUEUE_BYTES);
        let started = Instant::now();
        let error = client.send("Runtime.evaluate", big(500), SendOptions::default().millis(60)).await.unwrap_err();
        assert_eq!(error.message, "CDP Runtime.evaluate timed out after 60ms.");
        // The writer sees the caller is gone while the message is half written.
        tokio::time::timeout(Duration::from_secs(2), async {
            while !client.is_closed() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the connection closes");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(client.waiting(), (0, 0));
        let after = client.send("Page.reload", json!({}), SendOptions::default()).await.unwrap_err();
        assert_eq!(after.message, "CDP pipe closed before Page.reload.");
        let seen = drained(browser_in).await;
        assert!(!seen.contains(&0), "a half command must never be finished");
    }

    #[tokio::test]
    async fn close_does_not_wait_for_a_pipe_that_does_not_move() {
        let (client, _browser_in, _browser_out) = pipe(16, MAX_QUEUE_BYTES);
        let waiting = tokio::spawn({
            let client = client.clone();
            async move { client.send("Runtime.evaluate", big(300), SendOptions::default().millis(30_000)).await }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        let began = Instant::now();
        client.close("Chromium closed.");
        assert!(began.elapsed() < Duration::from_millis(200));
        let error = tokio::time::timeout(Duration::from_secs(2), waiting).await.expect("answers").unwrap().unwrap_err();
        assert_eq!(error.message, "Chromium closed.");
        assert_eq!(client.waiting(), (0, 0));
    }

    #[tokio::test]
    async fn the_queue_holds_a_number_of_bytes_and_no_more() {
        let (client, _browser_in, _browser_out) = pipe(16, 700);
        let first = tokio::spawn({
            let client = client.clone();
            async move { client.send("Runtime.evaluate", big(400), SendOptions::default().millis(30_000)).await }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        // The first is being written, so the queue is empty: one fits, the next does not.
        let second = tokio::spawn({
            let client = client.clone();
            async move { client.send("Runtime.evaluate", big(400), SendOptions::default().millis(30_000)).await }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(client.waiting().1, 1);
        let third = client.send("Runtime.evaluate", big(400), SendOptions::default()).await.unwrap_err();
        assert_eq!(third.message, "CDP Runtime.evaluate was not sent: the browser is not reading commands.");
        let huge = client.send("Runtime.evaluate", big(2000), SendOptions::default()).await.unwrap_err();
        assert_eq!(huge.message, "Chromium CDP message exceeded maximum buffer size.");
        assert_eq!(client.waiting(), (2, 1), "a refused command leaves no entry");
        client.close("done");
        let _ = first.await;
        let _ = second.await;
        assert_eq!(client.waiting(), (0, 0));
    }

    #[tokio::test]
    async fn dropping_the_waiting_future_removes_its_entry() {
        let (client, _browser_in, _browser_out) = pipe(64 * 1024, MAX_QUEUE_BYTES);
        let call = client.send("Page.enable", json!({}), SendOptions::default());
        tokio::select! {
            _ = call => unreachable!("no answer comes"),
            () = tokio::time::sleep(Duration::from_millis(30)) => {}
        }
        assert_eq!(client.waiting(), (0, 0));
    }

    #[tokio::test]
    async fn frames_answer_events_and_close_as_before() {
        let (out, mut sent) = mpsc::channel::<String>(8);
        let (feed, input) = mpsc::channel::<String>(8);
        let client = CdpClient::from_frames(out, input);
        let heard = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = heard.clone();
        let _listen = client.on_event(Filter::Session("s1".into()), move |method, _, _| log.lock().push(method.to_owned()));
        let call = tokio::spawn({
            let client = client.clone();
            async move { client.send("Page.enable", json!({}), SendOptions::session("s1")).await }
        });
        let message: Value = serde_json::from_str(&sent.recv().await.unwrap()).unwrap();
        assert_eq!(message.at("sessionId"), "s1");
        feed.send(json!({"method": "Page.loadEventFired", "params": {}, "sessionId": "s1"}).to_string()).await.unwrap();
        feed.send(json!({"method": "Page.loadEventFired", "params": {}, "sessionId": "s2"}).to_string()).await.unwrap();
        feed.send(json!({"id": message.at("id"), "error": {"code": -32000, "message": "No way", "data": "x"}}).to_string()).await.unwrap();
        let error = call.await.unwrap().unwrap_err();
        assert_eq!((error.message.as_str(), error.code), ("No way: x", Some(-32000)));
        assert_eq!(*heard.lock(), vec!["Page.loadEventFired".to_owned()]);
        drop(feed);
        tokio::time::timeout(Duration::from_secs(1), async {
            while !client.is_closed() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the end of the input closes");
    }

    /// What a page's upload looks like in the event that holds it. Taken from a real one: the site's own values are
    /// replaced, the order of the fields and the start of the gzip data are as Chromium wrote them.
    const UPLOAD: &str = r#"{"method":"Fetch.requestPaused","params":{"requestId":"interception-job-7.0","request":{"url":"https://example.com/t","method":"POST","headers":{},"postData":"\u001f\b\u0000\u0000\ud93d7\udbac\udfa5\udb5bt\ude04\u335e","hasPostData":true,"postDataEntries":[{"bytes":"H4sIAAAAAAAAAw=="}],"initialPriority":"High","referrerPolicy":"strict-origin-when-cross-origin"},"frameId":"F","resourceType":"XHR","networkId":"7.1"},"sessionId":"s1"}"#;

    /// Sends a command and waits until it is on the pipe, so that commands get their numbers in order.
    async fn sent(client: &CdpClient, browser_in: &mut DuplexStream, method: &'static str) -> tokio::task::JoinHandle<Result<Value, CdpError>> {
        let call = tokio::spawn({
            let client = client.clone();
            async move { client.send(method, json!({}), SendOptions::default().millis(5000)).await }
        });
        while browser_in.read_u8().await.unwrap() != 0 {}
        call
    }

    #[tokio::test]
    async fn an_upload_with_half_characters_is_heard_and_the_browser_goes_on() {
        assert!(serde_json::from_str::<Value>(UPLOAD).is_err(), "the frame that closed the browser");
        let (client, mut browser_in, mut browser_out) = pipe(64 * 1024, MAX_QUEUE_BYTES);
        let heard = Arc::new(Mutex::new(Vec::new()));
        let log = heard.clone();
        let _listen = client.on_event(Filter::Session("s1".into()), move |method, params, _| log.lock().push((method.to_owned(), params.clone())));
        let call = sent(&client, &mut browser_in, "Runtime.evaluate").await;
        browser_out.write_all(format!("{UPLOAD}\0{{\"id\":1,\"result\":{{\"value\":\"cut \\ud83d\"}}}}\0").as_bytes()).await.unwrap();
        assert_eq!(call.await.unwrap().unwrap(), json!({"value": "cut \u{fffd}"}));
        assert!(!client.is_closed());
        let heard = heard.lock();
        let (method, params) = &heard[0];
        assert_eq!((heard.len(), method.as_str(), params.text("requestId")), (1, "Fetch.requestPaused", Some("interception-job-7.0")));
        // A whole pair stays the character it is.
        assert_eq!(params.at("request").text("postData"), Some("\u{1f}\u{8}\0\0\u{fffd}7\u{fb3a5}\u{fffd}t\u{fffd}\u{335e}"));
    }

    #[tokio::test]
    async fn a_message_that_cannot_be_read_fails_only_the_command_it_answers() {
        let (client, mut browser_in, mut browser_out) = pipe(64 * 1024, MAX_QUEUE_BYTES);
        let first = sent(&client, &mut browser_in, "DOM.getDocument").await;
        let second = sent(&client, &mut browser_in, "Page.enable").await;
        // An event, a text with no fields, and an answer.
        browser_out.write_all(b"{\"method\":\"Page.frameNavigated\",\"params\":{\"id\":2,}}\0not JSON\0{\"id\":1,\"result\":{\"id\":2,}}\0").await.unwrap();
        let error = first.await.unwrap().unwrap_err();
        assert_eq!((error.message.as_str(), error.method.as_deref()), ("The browser's answer to DOM.getDocument could not be read.", Some("DOM.getDocument")));
        assert_eq!(client.waiting(), (1, 0), "the other command still waits");
        // Bytes that are no UTF-8 are read as JavaScript reads them.
        browser_out.write_all(b"{\"id\":2,\"result\":{\"value\":\"a\xffb\"}}\0").await.unwrap();
        assert_eq!(second.await.unwrap().unwrap(), json!({"value": "a\u{fffd}b"}));
        assert!(!client.is_closed());
    }

    #[tokio::test]
    async fn a_document_as_deep_as_chromium_sends_is_read() {
        let (client, mut browser_in, mut browser_out) = pipe(64 * 1024, MAX_QUEUE_BYTES);
        let call = sent(&client, &mut browser_in, "DOM.getDocument").await;
        let deep = format!("{{\"id\":1,\"result\":{{\"root\":{}1{}}}}}\0", "[".repeat(298), "]".repeat(298));
        browser_out.write_all(deep.as_bytes()).await.unwrap();
        assert!(call.await.unwrap().unwrap().at("root").is_array());
    }

    #[tokio::test]
    async fn a_message_too_large_to_hold_is_skipped_and_the_next_one_is_read() {
        let (client_out, mut browser_in) = duplex(64 * 1024);
        let (mut browser_out, client_in) = duplex(64 * 1024);
        let client = CdpClient::from_pipe(client_in, client_out, Limits { read: 100_000, write: MAX_QUEUE_BYTES });
        let first = sent(&client, &mut browser_in, "Page.captureScreenshot").await;
        let second = sent(&client, &mut browser_in, "Page.enable").await;
        let large = format!("{{\"id\":1,\"result\":{{\"data\":\"{}\"}}}}\0", "x".repeat(1_000_000));
        browser_out.write_all(large.as_bytes()).await.unwrap();
        browser_out.write_all(b"{\"id\":2,\"result\":{\"ok\":true}}\0").await.unwrap();
        assert_eq!(first.await.unwrap().unwrap_err().message, "The browser's answer to Page.captureScreenshot could not be read.");
        assert_eq!(second.await.unwrap().unwrap(), json!({"ok": true}));
        assert!(!client.is_closed());
    }

    #[test]
    fn a_label_holds_the_number_or_the_event_and_nothing_a_page_wrote() {
        let label = |text: &str| {
            let Label { id, method } = Label::of(text.as_bytes());
            (id, method)
        };
        assert_eq!(label(r#"{"id":12,"result":{"id":13}"#), (Some(12), None));
        assert_eq!(label(r#" { "sessionId" : "s" , "id" : 12 , "error":"#), (Some(12), None));
        assert_eq!(label(UPLOAD), (None, Some("Fetch.requestPaused".to_owned())));
        assert_eq!(label(r#"{"params":{"id":12,"method":"Page.enable"},"id":13}"#), (None, None));
        assert_eq!(label(r#"{"method":"my secret words","id":1}"#), (Some(1), None));
        for nothing in ["", "{", "[1]", "id 12", r#"{"id":-1"#, r#"{"id":"12""#, r#"{"id""#] {
            assert_eq!(label(nothing), (None, None), "{nothing}");
        }
    }
}
