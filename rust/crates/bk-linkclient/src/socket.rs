//! The phone's end of the relay socket (`relay.ts`: `relayFetch` and its `Conn`).
//!
//! A phone away from the computer's network reaches it through a relay: the computer keeps a socket
//! open to the relay, the phone opens one too, and the relay passes the link's own, already sealed
//! requests, the `0x07` follow parts and the final answers between them. [`RelayFetch`] carries every
//! request for a `relay!…` entry over such a socket, one socket per entry, opened on first use and
//! closed when idle, and hands everything else to the transport it wraps.
//!
//! Each socket is one task that owns its state; nothing else touches the queues. What goes out is
//! ordered by priority (interactive, stream, screen, bulk) and held back while the socket has too much
//! unsent, so a big upload never starves a tap and live text still gets its turn.

use std::collections::{HashMap, VecDeque};
use std::future::pending;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::error::Failure;
use crate::relay::{Pressure, RelayHost, classify_request_priority, compute_pressure, parse_relay_host};
use crate::wire::{Fetch, PartSink, Request, Response, split_url};

/// The subprotocol a phone speaks to the relay.
pub const PHONE_PROTOCOL: &str = "botkins.phone.v1";
/// The relay closes a socket that sends more than this.
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// What a socket may hold unsent before more of a kind of request waits: interactive, stream, screen, bulk.
const WATERS: [usize; 4] = [2 * 1024 * 1024, 256 * 1024, 192 * 1024, 128 * 1024];
/// A held-back kind starts again once the socket has this little unsent.
const WATER_LOW: usize = 64 * 1024;
/// Most bulk calls at once on one socket, keeping slots free under the computer's 8-per-socket cap.
const MAX_BULK_IN_FLIGHT: usize = 2;
const BULK_SLOT_HEADROOM: usize = 5;
const SCREEN_SLOT_HEADROOM: usize = 6;
const OUTBOUND_PUMP_MS: u64 = 20;
const BULK_AGE_MS: u64 = 1500;
/// Most requests that may wait unsent on one socket.
const MAX_UNSENT_FRAMES: usize = 256;
/// How long a closing socket gives its writer to say goodbye before it is cancelled.
const CLOSE_GRACE_MS: u64 = 500;
const MAX_RTT_SAMPLE_MS: f64 = 10_000.0;
/// How long `check` waits to hear from a socket.
pub const CHECK_MS: u64 = 3000;
/// The header that tags a request's traffic class; it never goes on the wire.
pub const PRIORITY_HEADER: &str = "x-botkins-priority";

fn route_code(route: &str) -> Option<u8> {
    Some(match route {
        "hello" => 1,
        "pair" => 2,
        "session" => 3,
        "rpc" => 4,
        "join" => 5,
        "profile" => 6,
        _ => return None,
    })
}

/// The times a relay socket works by.
#[derive(Clone, Copy, Debug)]
pub struct RelaySettings {
    /// A socket with nothing pending closes after this long.
    pub idle_ms: u64,
    /// A socket that has not opened by then has failed.
    pub connect_ms: u64,
    /// While a request is pending, "ping" is sent this often.
    pub ping_ms: u64,
    /// A socket that has heard nothing this long after a ping is dead.
    pub dead_ms: u64,
}

impl Default for RelaySettings {
    fn default() -> Self {
        Self { idle_ms: 30_000, connect_ms: 8_000, ping_ms: 25_000, dead_ms: 10_000 }
    }
}

/// Room in a socket's queue that a request holds from before it is queued until its frame is handed to
/// the writer (or the request is dropped). Taken by the caller, so a burst can't pile frames up in the
/// command channel before the socket task has looked at their size.
struct Reserved {
    shared: Arc<Shared>,
    bytes: usize,
}

impl Reserved {
    /// Holds room for a frame of `bytes` when the socket has room: at most `limit` unsent bytes and
    /// [`MAX_UNSENT_FRAMES`] unsent frames.
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    fn take(shared: &Arc<Shared>, bytes: usize, limit: usize) -> Option<Self> {
        shared.unsent_bytes.fetch_update(Ordering::AcqRel, Ordering::Acquire, |held| (held + bytes <= limit).then_some(held + bytes)).ok()?;
        if shared.unsent_frames.fetch_update(Ordering::AcqRel, Ordering::Acquire, |held| (held < MAX_UNSENT_FRAMES).then_some(held + 1)).is_err() {
            shared.unsent_bytes.fetch_sub(bytes, Ordering::AcqRel);
            return None;
        }
        Some(Self { shared: shared.clone(), bytes })
    }
}

impl Drop for Reserved {
    fn drop(&mut self) {
        self.shared.unsent_bytes.fetch_sub(self.bytes, Ordering::AcqRel);
        self.shared.unsent_frames.fetch_sub(1, Ordering::AcqRel);
    }
}

struct Pending {
    on_part: Option<PartSink>,
    reply: oneshot::Sender<Result<Response, Failure>>,
    /// The frame, until it is handed to the writer.
    frame: Vec<u8>,
    /// The frame's length, which stays after the frame is gone.
    bytes: usize,
    /// Whether it is a hello (route 1).
    hello: bool,
    /// Room held in the socket's queue while the frame is unsent.
    reserved: Option<Reserved>,
    rank: usize,
    sent: bool,
    enqueued_at: Instant,
}

enum Cmd {
    Add(u32, Box<Pending>),
    Forget(u32),
    Check(u64),
    Finish(String),
}

/// What the outside may see of a socket.
struct Shared {
    dead: AtomicBool,
    waiting: AtomicUsize,
    /// Bytes and frames of requests that hold room in the queue and are not yet with the writer.
    unsent_bytes: AtomicUsize,
    unsent_frames: AtomicUsize,
    pressure: Mutex<Pressure>,
}

struct Handle {
    tx: mpsc::UnboundedSender<Cmd>,
    shared: Arc<Shared>,
    next_id: AtomicU32,
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// One socket's state. It is owned by the task that runs it.
struct Conn {
    room: RelayHost,
    settings: RelaySettings,
    opened: bool,
    dead: bool,
    /// A check is under way: the socket must be heard from before its deadline.
    checking: bool,
    unanswered_hello: bool,
    pending: HashMap<u32, Pending>,
    buckets: [VecDeque<u32>; 4],
    paused: [bool; 4],
    queued_bytes: usize,
    queued_frames: usize,
    sent_count: usize,
    bulk_in_flight: usize,
    rtt_ms: Option<f64>,
    ping_sent_at: Option<Instant>,
    writer: Option<mpsc::UnboundedSender<Message>>,
    /// The task that writes to the socket, which a peer that doesn't read can keep waiting.
    writer_task: Option<tokio::task::JoinHandle<()>>,
    buffered: Arc<AtomicUsize>,
    connect_at: Option<Instant>,
    idle_at: Option<Instant>,
    ping_at: Option<Instant>,
    dead_at: Option<Instant>,
    pump_at: Option<Instant>,
    shared: Arc<Shared>,
}

fn after(ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(ms)
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(when) => tokio::time::sleep_until(when).await,
        None => pending::<()>().await,
    }
}

impl Conn {
    fn buffered_bytes(&self) -> usize {
        self.buffered.load(Ordering::Relaxed)
    }

    fn record_rtt(&mut self, sample_ms: f64) {
        if !sample_ms.is_finite() || sample_ms < 0.0 {
            return;
        }
        let bounded = sample_ms.min(MAX_RTT_SAMPLE_MS);
        self.rtt_ms = Some(match self.rtt_ms {
            None => bounded,
            Some(held) => held * 0.7 + bounded * 0.3,
        });
    }

    fn pressure(&self) -> Pressure {
        compute_pressure(self.buffered_bytes() as f64, self.queued_bytes as f64, self.queued_frames as f64, self.bulk_in_flight as f64, self.rtt_ms)
    }

    fn publish(&self) {
        self.shared.waiting.store(self.pending.len(), Ordering::Relaxed);
        *self.shared.pressure.lock() = self.pressure();
    }

    fn has_higher_queued(&self, rank: usize) -> bool {
        self.buckets[..rank].iter().any(|bucket| !bucket.is_empty())
    }

    fn can_transmit(&mut self, rank: usize) -> bool {
        if !self.opened || self.dead || self.writer.is_none() {
            return false;
        }
        let buffered = self.buffered_bytes();
        if self.paused[rank] {
            if buffered > WATER_LOW {
                return false;
            }
            self.paused[rank] = false;
        }
        if buffered >= WATERS[rank] {
            self.paused[rank] = true;
            return false;
        }
        if rank == 3 && (self.bulk_in_flight >= MAX_BULK_IN_FLIGHT || self.sent_count >= BULK_SLOT_HEADROOM) {
            return false;
        }
        if rank == 2 && self.sent_count >= SCREEN_SLOT_HEADROOM {
            return false;
        }
        true
    }

    fn schedule_pump(&mut self) {
        if self.dead || !self.opened || self.pump_at.is_some() || self.queued_frames == 0 {
            return;
        }
        self.pump_at = Some(after(OUTBOUND_PUMP_MS));
    }

    fn clear_queue(&mut self) {
        self.pump_at = None;
        for bucket in &mut self.buckets {
            bucket.clear();
        }
        self.paused = [false; 4];
        self.queued_bytes = 0;
        self.queued_frames = 0;
    }

    fn pick_next_rank(&self, now: Instant) -> Option<usize> {
        if !self.buckets[0].is_empty() {
            return Some(0);
        }
        if !self.buckets[1].is_empty() {
            return Some(1);
        }
        let (screen, bulk) = (&self.buckets[2], &self.buckets[3]);
        if let (Some(first), false) = (bulk.front(), screen.is_empty())
            && let Some(oldest) = self.pending.get(first)
            && now.duration_since(oldest.enqueued_at) >= Duration::from_millis(BULK_AGE_MS)
        {
            return Some(3);
        }
        if !screen.is_empty() {
            return Some(2);
        }
        if !bulk.is_empty() {
            return Some(3);
        }
        None
    }

    fn dequeued(&mut self, bytes: usize) {
        self.queued_bytes = self.queued_bytes.saturating_sub(bytes);
        self.queued_frames = self.queued_frames.saturating_sub(1);
    }

    fn flush(&mut self) {
        if !self.opened || self.dead {
            return;
        }
        while self.queued_frames > 0 && !self.dead {
            let Some(first) = self.pick_next_rank(Instant::now()) else { break };
            let order: &[usize] = if first == 3 { &[3] } else { &[0, 1, 2, 3] };
            let mut moved = false;
            for &rank in order {
                let Some(&id) = self.buckets[rank].front() else { continue };
                let state = self.pending.get(&id).map(|pending| (pending.sent, pending.bytes));
                match state {
                    None | Some((true, _)) => {
                        self.buckets[rank].pop_front();
                        if let Some((_, bytes)) = state {
                            self.queued_bytes = self.queued_bytes.saturating_sub(bytes);
                        }
                        self.queued_frames = self.queued_frames.saturating_sub(1);
                        moved = true;
                        break;
                    }
                    Some((false, bytes)) => {
                        if !self.can_transmit(rank) {
                            continue;
                        }
                        self.buckets[rank].pop_front();
                        self.dequeued(bytes);
                        self.transmit(id);
                        moved = true;
                        break;
                    }
                }
            }
            if !moved {
                break;
            }
        }
        if self.queued_frames > 0 && !self.dead {
            self.schedule_pump();
        }
    }

    fn transmit(&mut self, id: u32) {
        let Some(pending) = self.pending.get_mut(&id) else { return };
        pending.sent = true;
        // The frame moves to the writer, and the room it held is free again.
        let (rank, frame) = (pending.rank, std::mem::take(&mut pending.frame));
        pending.reserved = None;
        self.sent_count += 1;
        if rank == 3 {
            self.bulk_in_flight += 1;
        }
        let sent = self.writer.as_ref().is_some_and(|writer| {
            self.buffered.fetch_add(frame.len(), Ordering::Relaxed);
            writer.send(Message::Binary(frame.into())).is_ok()
        });
        if sent {
            if self.buffered_bytes() >= WATERS[rank] {
                self.paused[rank] = true;
            }
            return;
        }
        self.sent_count = self.sent_count.saturating_sub(1);
        if rank == 3 {
            self.bulk_in_flight = self.bulk_in_flight.saturating_sub(1);
        }
        if let Some(pending) = self.pending.remove(&id) {
            let _ = pending.reply.send(Err(Failure::transport("The relay can't be reached")));
        }
        self.finish("The relay connection failed");
    }

    fn add(&mut self, id: u32, pending: Pending) {
        let limit = if pending.rank == 0 { 3 * MAX_MESSAGE } else { 2 * MAX_MESSAGE };
        if self.pending.len() >= 256 || self.queued_bytes + pending.bytes > limit {
            let _ = pending.reply.send(Err(Failure::transport("The relay queue is full. Try again when the connection catches up.")));
            return;
        }
        let rank = pending.rank;
        let is_hello = pending.hello;
        let bytes = pending.bytes;
        self.pending.insert(id, pending);
        // Short hellos can expire before the first keepalive on every automatic retry. Check
        // the socket on reuse, not when a faster direct path cancels the relay attempt.
        if self.unanswered_hello && is_hello {
            self.check(CHECK_MS);
        }
        if self.dead {
            return;
        }
        if self.opened && !self.has_higher_queued(rank) && self.buckets[rank].is_empty() && self.can_transmit(rank) {
            self.transmit(id);
        } else {
            self.buckets[rank].push_back(id);
            self.queued_bytes += bytes;
            self.queued_frames += 1;
            if self.opened {
                self.schedule_pump();
            }
        }
        self.watch();
    }

    fn forget(&mut self, id: u32) -> Option<Pending> {
        let pending = self.pending.remove(&id);
        if let Some(pending) = &pending
            && self.opened
            && pending.hello
        {
            self.unanswered_hello = true;
        }
        if let Some(pending) = &pending {
            if pending.sent {
                self.sent_count = self.sent_count.saturating_sub(1);
                if pending.rank == 3 {
                    self.bulk_in_flight = self.bulk_in_flight.saturating_sub(1);
                }
                self.flush();
            } else if let Some(at) = self.buckets[pending.rank].iter().position(|held| *held == id) {
                self.buckets[pending.rank].remove(at);
                self.dequeued(pending.bytes);
                if self.queued_frames == 0 {
                    self.pump_at = None;
                }
            }
        }
        self.watch();
        pending
    }

    fn open(&mut self, writer: mpsc::UnboundedSender<Message>) {
        if self.dead {
            return;
        }
        self.writer = Some(writer);
        self.opened = true;
        self.connect_at = None;
        self.flush();
        self.watch();
    }

    fn settle_one(&mut self, pending: &Pending) {
        if pending.sent {
            self.sent_count = self.sent_count.saturating_sub(1);
            if pending.rank == 3 {
                self.bulk_in_flight = self.bulk_in_flight.saturating_sub(1);
            }
        }
    }

    fn heard(&mut self) {
        // Anything at all from the relay shows the socket is alive.
        self.unanswered_hello = false;
        self.checking = false;
        self.dead_at = None;
    }

    fn message(&mut self, message: Message) {
        if self.dead {
            return;
        }
        self.heard();
        let bytes = match message {
            Message::Text(text) => {
                if text.as_str() == "pong"
                    && let Some(sent) = self.ping_sent_at.take()
                {
                    self.record_rtt(sent.elapsed().as_secs_f64() * 1000.0);
                }
                return;
            }
            Message::Binary(bytes) => bytes,
            _ => return,
        };
        if bytes.first() == Some(&0x05) {
            // The computer's own socket to the relay closed: nothing that is waiting will be answered.
            self.clear_queue();
            self.sent_count = 0;
            self.bulk_in_flight = 0;
            for (_, pending) in self.pending.drain() {
                let _ = pending.reply.send(Err(Failure::transport("Your computer left the relay")));
            }
            return self.watch();
        }
        if bytes.len() < 5 {
            return;
        }
        let id = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
        // An answer for a request that was given up on is ignored.
        if !self.pending.contains_key(&id) {
            return;
        }
        match bytes[0] {
            0x07 => {
                let sink = self.pending.get(&id).and_then(|pending| pending.on_part.clone());
                if let Some(sink) = sink
                    && let Err(error) = sink(&bytes[5..])
                    && let Some(pending) = self.forget(id)
                {
                    let _ = pending.reply.send(Err(error));
                }
            }
            0x02 if bytes.len() >= 7 => {
                if let Some(pending) = self.pending.remove(&id) {
                    self.settle_one(&pending);
                    let status = u16::from_be_bytes([bytes[5], bytes[6]]);
                    let _ = pending.reply.send(Ok(Response::new(status, bytes[7..].to_vec())));
                }
                self.flush();
                self.watch();
            }
            0x03 => {
                if let Some(pending) = self.pending.remove(&id) {
                    self.settle_one(&pending);
                    let _ = pending.reply.send(Err(Failure::transport("Your computer isn't connected to the relay")));
                }
                self.flush();
                self.watch();
            }
            _ => {}
        }
    }

    /// Starts or stops the timers to match what is pending.
    fn watch(&mut self) {
        if self.dead || !self.opened {
            return;
        }
        if !self.pending.is_empty() {
            self.idle_at = None;
            if self.ping_at.is_none() {
                self.ping_at = Some(after(self.settings.ping_ms));
            }
        } else {
            self.ping_at = None;
            // A check keeps its deadline even with nothing waiting: the next request must not land on a dead socket.
            if !self.checking {
                self.dead_at = None;
            }
            if self.idle_at.is_none() {
                self.idle_at = Some(after(self.settings.idle_ms));
            }
        }
    }

    fn ping(&mut self) -> bool {
        self.ping_sent_at = Some(Instant::now());
        let sent = self.writer.as_ref().is_some_and(|writer| writer.send(Message::text("ping")).is_ok());
        if !sent {
            self.ping_sent_at = None;
            self.finish("The relay connection failed");
        }
        sent
    }

    /// Proves the socket is alive now: a ping, and the end of the socket when nothing is heard within
    /// `ms`. A socket the system closed under a suspended app still says it is open, and without this
    /// a request waits on it until the next regular ping.
    fn check(&mut self, ms: u64) {
        if self.dead || !self.opened || self.checking {
            return;
        }
        if !self.ping() {
            return;
        }
        self.checking = true;
        self.dead_at = Some(after(ms));
    }

    /// Ends this socket for good: stops every timer, closes it, and fails what was waiting.
    fn finish(&mut self, message: &str) {
        if self.dead {
            return;
        }
        self.dead = true;
        self.shared.dead.store(true, Ordering::Relaxed);
        self.clear_queue();
        self.sent_count = 0;
        self.bulk_in_flight = 0;
        self.ping_sent_at = None;
        self.connect_at = None;
        self.idle_at = None;
        self.ping_at = None;
        self.dead_at = None;
        if let Some(writer) = self.writer.take() {
            let _ = writer.send(Message::Close(None));
        }
        for (_, pending) in self.pending.drain() {
            let _ = pending.reply.send(Err(Failure::transport(message)));
        }
        self.publish();
    }
}

type Stream = SplitStream<Socket>;
type Sink = SplitSink<Socket, Message>;

/// Writes what the socket task hands over, and tells how much is still unwritten.
async fn write(
    mut sink: Sink,
    mut frames: mpsc::UnboundedReceiver<Message>,
    buffered: Arc<AtomicUsize>,
    failed: mpsc::UnboundedSender<Cmd>,
    shared: Arc<Shared>,
) {
    while let Some(frame) = frames.recv().await {
        let size = if let Message::Binary(bytes) = &frame { bytes.len() } else { 0 };
        let closing = matches!(frame, Message::Close(_));
        // Once the socket has ended, what was still waiting is never written: only the goodbye.
        if shared.dead.load(Ordering::Relaxed) && !closing {
            buffered.fetch_sub(size.min(buffered.load(Ordering::Relaxed)), Ordering::Relaxed);
            continue;
        }
        let result = sink.send(frame).await;
        buffered.fetch_sub(size.min(buffered.load(Ordering::Relaxed)), Ordering::Relaxed);
        if result.is_err() {
            let _ = failed.send(Cmd::Finish("The relay connection failed".into()));
            return;
        }
        if closing {
            let _ = sink.close().await;
            return;
        }
    }
    let _ = sink.close().await;
}

/// The life of one socket: from the first connect to the close. A later request makes a new one.
async fn run(mut conn: Conn, mut commands: mpsc::UnboundedReceiver<Cmd>, own: mpsc::UnboundedSender<Cmd>) {
    let request = match conn.room.url.as_str().into_client_request() {
        Ok(mut request) => {
            if let Ok(value) = PHONE_PROTOCOL.parse() {
                request.headers_mut().insert("Sec-WebSocket-Protocol", value);
            }
            Some(request)
        }
        Err(_) => None,
    };
    let Some(request) = request else {
        conn.finish("The relay can't be reached");
        return;
    };
    conn.connect_at = Some(after(conn.settings.connect_ms));
    let mut connecting = Some(Box::pin(tokio_tungstenite::connect_async(request)));
    let mut stream: Option<Stream> = None;
    while !conn.dead {
        tokio::select! {
            command = commands.recv() => match command {
                Some(Cmd::Add(id, pending)) => conn.add(id, *pending),
                Some(Cmd::Forget(id)) => { conn.forget(id); }
                Some(Cmd::Check(ms)) => conn.check(ms),
                Some(Cmd::Finish(message)) => conn.finish(&message),
                None => conn.finish("The relay connection was lost"),
            },
            connected = async { match connecting.as_mut() { Some(connect) => connect.await, None => pending().await } }, if connecting.is_some() => {
                connecting = None;
                match connected {
                    Ok((socket, _)) => {
                        let (sink, reader) = socket.split();
                        let (frames, queue) = mpsc::unbounded_channel();
                        conn.writer_task = Some(tokio::spawn(write(sink, queue, conn.buffered.clone(), own.clone(), conn.shared.clone())));
                        stream = Some(reader);
                        conn.open(frames);
                    }
                    Err(_) => conn.finish("The relay connection closed"),
                }
            }
            read = async { match stream.as_mut() { Some(reader) => reader.next().await, None => pending().await } }, if stream.is_some() => match read {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => conn.finish("The relay connection closed"),
                Some(Ok(message)) => conn.message(message),
            },
            () = at(conn.connect_at) => conn.finish("The relay didn't answer"),
            () = at(conn.idle_at) => conn.finish("The relay connection was idle"),
            () = at(conn.ping_at) => {
                conn.ping_at = Some(after(conn.settings.ping_ms));
                if conn.ping() && conn.dead_at.is_none() {
                    conn.dead_at = Some(after(conn.settings.dead_ms));
                }
            }
            () = at(conn.dead_at) => conn.finish("The relay stopped answering"),
            () = at(conn.pump_at) => { conn.pump_at = None; conn.flush(); }
        }
        conn.publish();
    }
    conn.publish();
    // The goodbye is queued. A peer that doesn't read can't take it, and must not hold the writer for
    // good: give it a moment, then cancel the writer and wait until it has stopped.
    if let Some(mut task) = conn.writer_task.take()
        && tokio::time::timeout(Duration::from_millis(CLOSE_GRACE_MS), &mut task).await.is_err()
    {
        task.abort();
        let _ = task.await;
    }
}

/// Carries requests for relay entries over a relay socket, and hands every other URL to the
/// transport it wraps. One socket per relay entry, opened on first use and closed when idle.
pub struct RelayFetch {
    inner: Arc<dyn Fetch>,
    settings: RelaySettings,
    conns: Mutex<HashMap<String, Arc<Handle>>>,
}

impl RelayFetch {
    pub fn new(inner: Arc<dyn Fetch>, settings: RelaySettings) -> Self {
        Self { inner, settings, conns: Mutex::new(HashMap::new()) }
    }

    fn live(&self, room: &RelayHost) -> Arc<Handle> {
        let mut conns = self.conns.lock();
        conns.retain(|_, handle| !handle.shared.dead.load(Ordering::Relaxed));
        if let Some(handle) = conns.get(&room.entry) {
            return handle.clone();
        }
        let (tx, commands) = mpsc::unbounded_channel();
        let shared = Arc::new(Shared {
            dead: AtomicBool::new(false),
            waiting: AtomicUsize::new(0),
            unsent_bytes: AtomicUsize::new(0),
            unsent_frames: AtomicUsize::new(0),
            pressure: Mutex::new(compute_pressure(0.0, 0.0, 0.0, 0.0, None)),
        });
        let conn = Conn {
            room: room.clone(),
            settings: self.settings,
            opened: false,
            dead: false,
            checking: false,
            unanswered_hello: false,
            pending: HashMap::new(),
            buckets: Default::default(),
            paused: [false; 4],
            queued_bytes: 0,
            queued_frames: 0,
            sent_count: 0,
            bulk_in_flight: 0,
            rtt_ms: None,
            ping_sent_at: None,
            writer: None,
            writer_task: None,
            buffered: Arc::new(AtomicUsize::new(0)),
            connect_at: None,
            idle_at: None,
            ping_at: None,
            dead_at: None,
            pump_at: None,
            shared: shared.clone(),
        };
        tokio::spawn(run(conn, commands, tx.clone()));
        let handle = Arc::new(Handle { tx, shared, next_id: AtomicU32::new(0) });
        conns.insert(room.entry.clone(), handle.clone());
        handle
    }

    /// Pings the socket of one relay entry (or all), ending it when nothing is heard within `ms`.
    pub fn check_within(&self, ms: u64, entry: Option<&str>) {
        for (key, handle) in self.conns.lock().iter() {
            if entry.is_none_or(|wanted| wanted == key) {
                let _ = handle.tx.send(Cmd::Check(ms));
            }
        }
    }

    /// How busy the relay socket of an entry is, or the busiest of all.
    pub fn pressure_of(&self, entry: Option<&str>) -> Pressure {
        let mut worst: Option<Pressure> = None;
        for (key, handle) in self.conns.lock().iter() {
            if entry.is_some_and(|wanted| wanted != key) {
                continue;
            }
            let snapshot = handle.shared.pressure.lock().clone();
            let heavier = worst
                .as_ref()
                .is_none_or(|held| snapshot.level > held.level || (snapshot.level == held.level && snapshot.buffered_bytes > held.buffered_bytes));
            if heavier {
                worst = Some(snapshot);
            }
        }
        worst.unwrap_or_else(|| compute_pressure(0.0, 0.0, 0.0, 0.0, None))
    }
}

#[async_trait]
impl Fetch for RelayFetch {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        let Some((host, route)) = split_url(&request.url) else { return self.inner.send(request).await };
        let Some(room) = parse_relay_host(host) else { return self.inner.send(request).await };
        let Some(code) = route_code(route) else { return self.inner.send(request).await };
        if request.cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        let session = request.header("x-botkins-session").unwrap_or("");
        let priority = classify_request_priority(route, request.body.len(), request.on_part.is_some(), request.header(PRIORITY_HEADER));
        if !session.bytes().all(|b| (0x20..=0x7e).contains(&b)) || session.len() > 255 {
            return Err(Failure::transport("That session can't be sent"));
        }
        let mut frame = Vec::with_capacity(7 + session.len() + request.body.len());
        frame.extend_from_slice(&[0x01, 0, 0, 0, 0, code, session.len() as u8]);
        frame.extend_from_slice(session.as_bytes());
        frame.extend_from_slice(&request.body);
        if frame.len() > MAX_MESSAGE {
            return Err(Failure::transport("That is too large to send"));
        }
        let handle = self.live(&room);
        let id = handle.next_id.fetch_add(1, Ordering::Relaxed);
        frame[1..5].copy_from_slice(&id.to_be_bytes());
        let (reply, answer) = oneshot::channel();
        // Room is taken here, before the frame goes to the socket task: a burst that the socket can't hold
        // is refused now and not queued without a bound.
        let rank = priority.rank();
        let bytes = frame.len();
        let limit = if rank == 0 { 3 * MAX_MESSAGE } else { 2 * MAX_MESSAGE };
        let Some(reserved) = Reserved::take(&handle.shared, bytes, limit) else {
            return Err(Failure::transport("The relay queue is full. Try again when the connection catches up."));
        };
        let hello = code == 1;
        let pending =
            Pending { on_part: request.on_part.clone(), reply, frame, bytes, hello, reserved: Some(reserved), rank, sent: false, enqueued_at: Instant::now() };
        if handle.tx.send(Cmd::Add(id, Box::new(pending))).is_err() {
            return Err(Failure::transport("The relay connection was lost"));
        }
        tokio::select! {
            () = request.cancel.cancelled() => {
                let _ = handle.tx.send(Cmd::Forget(id));
                Err(Failure::Cancelled)
            }
            result = answer => result.unwrap_or_else(|_| Err(Failure::transport("The relay connection was lost"))),
        }
    }

    fn supports_push(&self) -> bool {
        true
    }

    fn supports_stream(&self) -> bool {
        self.inner.supports_stream()
    }

    fn check(&self, entry: &str) {
        self.check_within(CHECK_MS, Some(entry));
    }

    fn rest(&self, force: bool) {
        for handle in self.conns.lock().values() {
            if force || handle.shared.waiting.load(Ordering::Relaxed) == 0 {
                let _ = handle.tx.send(Cmd::Finish("The app went to the background".into()));
            }
        }
    }

    fn pressure(&self) -> Pressure {
        self.pressure_of(None)
    }
}
