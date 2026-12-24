//! One peer: a data channel bound to the one Link session (and device) that negotiated it. It follows
//! `HostPeerSession` of `mobile/link-host/peer.mjs` and the limits of `peer-worker.mjs`.
//!
//! A call that arrives names its session; any other session than this peer's is answered 401 and
//! nothing is served. What is served is always this peer's own session and device, never a name taken
//! from a frame. A peer that breaks the framing, or lets a half-sent frame hang, is closed.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use tokio::{
    sync::{Notify, mpsc},
    time::sleep_until,
};
use tokio_util::sync::CancellationToken;

use crate::{
    chunk::{ChunkAssembler, MAX_PEER_CHUNK, MAX_PEER_FRAME, encode_chunk_frames},
    frame::{
        FRAME_BYE, FRAME_FOLLOW_PART, FRAME_PING, FRAME_PONG, FRAME_RPC_CANCEL, FRAME_RPC_REQ, encode_follow_part, encode_pong, encode_rpc_answer, frame_id,
        parse_request,
    },
    ice::PEER_CHANNEL_LABEL,
    link::{PeerAnswer, PeerCall, PeerLink, Push},
    signal::Candidate,
    transport::{ChannelEvent, ChannelIo, ConnState, Connection, IncomingChannel, PcEvent},
};

/// Calls a peer may have under way at once.
pub const MAX_REQUESTS_PER_PEER: usize = 16;
/// Local candidates kept for the phone to fetch.
pub const MAX_BUFFERED_CANDIDATES: usize = 48;
const MAX_ASSEMBLING_BYTES: usize = 16 * 1024 * 1024;
/// A follow piece is held back while the peer has this much waiting to be sent.
const PEER_PUSH_BUFFER_LIMIT: usize = 256 * 1024;
const SEND_HIGH_WATER: usize = 256 * 1024;
/// How many small answers may pass a large transfer that is being sent.
const MAX_URGENT: usize = 64;
/// All peers together: calls being served, and the bytes of them.
const MAX_IN_FLIGHT: usize = 64;
const MAX_PENDING_BYTES: usize = 24 * 1024 * 1024;

/// How long things take, so tests can shorten them.
#[derive(Clone, Copy, Debug)]
pub struct Timings {
    /// How long a new offer waits for local candidates.
    pub gather: Duration,
    /// How long the data channel has to open after the offer.
    pub handshake: Duration,
    /// How long a connection may stay disconnected before the peer is closed.
    pub disconnect_grace: Duration,
    /// How long a half-received frame may wait for its next chunk.
    pub assembly_idle: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            gather: Duration::from_millis(800),
            handshake: Duration::from_secs(20),
            disconnect_grace: Duration::from_secs(5),
            assembly_idle: Duration::from_secs(30),
        }
    }
}

/// The calls under way in all peers, so that one busy peer can't take the whole host.
#[derive(Default)]
pub struct Admission {
    in_flight: AtomicUsize,
    pending_bytes: AtomicUsize,
}

impl Admission {
    fn enter(self: &Arc<Self>, bytes: usize) -> Option<AdmissionGuard> {
        if self.in_flight.load(Ordering::Relaxed) >= MAX_IN_FLIGHT || self.pending_bytes.load(Ordering::Relaxed) + bytes > MAX_PENDING_BYTES {
            return None;
        }
        self.in_flight.fetch_add(1, Ordering::Relaxed);
        self.pending_bytes.fetch_add(bytes, Ordering::Relaxed);
        Some(AdmissionGuard { admission: self.clone(), bytes })
    }
}

struct AdmissionGuard {
    admission: Arc<Admission>,
    bytes: usize,
}

impl Drop for AdmissionGuard {
    fn drop(&mut self) {
        self.admission.in_flight.fetch_sub(1, Ordering::Relaxed);
        self.admission.pending_bytes.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

struct Queued {
    chunks: Vec<Vec<u8>>,
    len: usize,
}

#[derive(Default)]
struct Outbox {
    queue: VecDeque<Queued>,
    /// Single-message answers that may pass the transfer being sent, between two of its messages.
    urgent: VecDeque<Vec<u8>>,
    draining: bool,
}

#[derive(Default)]
struct State {
    channel: Option<Arc<dyn ChannelIo>>,
    requests: HashMap<u32, CancellationToken>,
    candidates: Vec<Candidate>,
    gathering_done: bool,
    next_msg_id: u32,
}

/// What the phone is told of its candidates since it last asked.
pub struct Drained {
    pub candidates: Vec<Candidate>,
    pub done: bool,
}

struct Shared {
    id: String,
    session_id: String,
    device_id: String,
    link: Arc<dyn PeerLink>,
    admission: Arc<Admission>,
    connection: Arc<dyn Connection>,
    timings: Timings,
    closed: AtomicBool,
    open: AtomicBool,
    /// Ends the tasks of this peer.
    stop: CancellationToken,
    state: Mutex<State>,
    outbox: Mutex<Outbox>,
    wake: Notify,
    gathered: Notify,
    opened: Notify,
    queued_bytes: AtomicUsize,
    on_closed: Mutex<Option<OnClosed>>,
}

/// A peer connection, bound to its session and device.
#[derive(Clone)]
pub struct PeerSession {
    shared: Arc<Shared>,
    pub(crate) serial: u64,
    pub(crate) created: Instant,
}

/// Everything a new peer is made of.
pub struct NewPeer {
    pub id: String,
    pub session_id: String,
    pub device_id: String,
    pub serial: u64,
    pub link: Arc<dyn PeerLink>,
    pub admission: Arc<Admission>,
    pub connection: Arc<dyn Connection>,
    pub events: mpsc::UnboundedReceiver<PcEvent>,
    pub timings: Timings,
    /// Called once, when the peer has closed, with the reason.
    pub on_closed: OnClosed,
}

impl PeerSession {
    /// Makes the peer and starts its tasks. They end when it closes.
    pub fn start(new: NewPeer) -> Self {
        let shared = Arc::new(Shared {
            id: new.id,
            session_id: new.session_id,
            device_id: new.device_id,
            link: new.link,
            admission: new.admission,
            connection: new.connection,
            timings: new.timings,
            closed: AtomicBool::new(false),
            open: AtomicBool::new(false),
            stop: CancellationToken::new(),
            state: Mutex::new(State::default()),
            outbox: Mutex::new(Outbox::default()),
            wake: Notify::new(),
            gathered: Notify::new(),
            opened: Notify::new(),
            queued_bytes: AtomicUsize::new(0),
            on_closed: Mutex::new(Some(new.on_closed)),
        });
        tokio::spawn(run(shared.clone(), new.events));
        tokio::spawn(send_loop(shared.clone()));
        Self { shared, serial: new.serial, created: Instant::now() }
    }

    pub fn id(&self) -> &str {
        &self.shared.id
    }

    pub fn session_id(&self) -> &str {
        &self.shared.session_id
    }

    pub fn device_id(&self) -> &str {
        &self.shared.device_id
    }

    pub fn is_open(&self) -> bool {
        self.shared.open.load(Ordering::Acquire)
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::Acquire)
    }

    /// The local candidates gathered since the last time, and whether gathering is over.
    pub fn drain_candidates(&self) -> Drained {
        let mut state = self.shared.state.lock();
        Drained { candidates: std::mem::take(&mut state.candidates), done: state.gathering_done }
    }

    /// Waits for local candidates, up to `limit`, or until gathering ends or the peer closes.
    pub async fn wait_gather(&self, limit: Duration) {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            let notified = self.shared.gathered.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.shared.state.lock().gathering_done || self.is_closed() || limit.is_zero() {
                return;
            }
            tokio::select! {
                () = &mut notified => {}
                () = tokio::time::sleep_until(deadline) => return,
            }
        }
    }

    /// Waits until the data channel is open or the peer has closed. For tests and callers that must know.
    pub async fn wait_open(&self) -> bool {
        loop {
            let notified = self.shared.opened.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_open() {
                return true;
            }
            if self.is_closed() {
                return false;
            }
            notified.await;
        }
    }

    /// Hands the phone's candidate to the connection. A late or repeated one is harmless.
    pub async fn add_candidate(&self, candidate: Candidate) {
        if self.is_closed() {
            return;
        }
        let _ = self.shared.connection.add_candidate(candidate).await;
    }

    /// Closes the peer. With `bye`, the phone is told first. Closing twice does nothing.
    pub async fn close(&self, reason: &str, bye: bool) {
        close(&self.shared, reason, bye).await;
    }

    /// [`close`](Self::close) without waiting for it; the peer counts as closed at once.
    pub fn close_later(&self, reason: &'static str, bye: bool) {
        if self.shared.closed.load(Ordering::Acquire) {
            return;
        }
        let shared = self.shared.clone();
        tokio::spawn(async move { close(&shared, reason, bye).await });
    }
}

impl Shared {
    fn log(&self, line: &str) {
        self.link.log(line);
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn channel_open(&self) -> bool {
        self.state.lock().channel.as_ref().is_some_and(|channel| channel.is_open())
    }

    /// Queues one logical frame. A small answer may pass a large transfer (`interactive`); everything else keeps its order.
    fn send_frame(&self, mut frame: Vec<u8>, interactive: bool) {
        if self.is_closed() || !self.channel_open() {
            return;
        }
        // A large completed response must not tear down unrelated calls. Reserve space for control
        // packets, and report a lost result rather than inviting a blind write retry.
        if frame.len() > MAX_PEER_CHUNK && self.queued_bytes.load(Ordering::Relaxed) + frame.len() > MAX_ASSEMBLING_BYTES {
            let id = frame_id(&frame).unwrap_or(0);
            if frame[0] == FRAME_FOLLOW_PART
                && let Some(token) = self.state.lock().requests.remove(&id)
            {
                token.cancel();
            }
            frame = encode_rpc_answer(id, 503, br#"{"error":"busy"}"#);
        }
        let msg_id = {
            let mut state = self.state.lock();
            state.next_msg_id = state.next_msg_id.wrapping_add(1);
            if state.next_msg_id == 0 {
                state.next_msg_id = 1;
            }
            state.next_msg_id
        };
        let Ok(chunks) = encode_chunk_frames(msg_id, &frame, MAX_PEER_CHUNK) else {
            // Too large to send: the call it belongs to is told so, instead of a frame that can't be read.
            self.log("peer: a frame was too large to send");
            if let Some(id) = frame_id(&frame) {
                self.send_frame(encode_rpc_answer(id, 413, br#"{"error":"too_large"}"#), false);
            }
            return;
        };
        let mut outbox = self.outbox.lock();
        // Only independent, single-packet answers can pass a bulk transfer. Follow parts and the
        // response that ends their stream must remain in their original order.
        if interactive && chunks.len() == 1 && outbox.draining && outbox.urgent.len() < MAX_URGENT {
            outbox.urgent.extend(chunks);
            drop(outbox);
            self.wake.notify_one();
            return;
        }
        self.queued_bytes.fetch_add(frame.len(), Ordering::Relaxed);
        outbox.queue.push_back(Queued { chunks, len: frame.len() });
        drop(outbox);
        self.wake.notify_one();
    }

    fn handle_packet(self: &Arc<Self>, assembler: &mut ChunkAssembler, packet: &[u8]) {
        if self.is_closed() {
            return;
        }
        let frame = match assembler.push(packet) {
            Ok(Some(frame)) => frame,
            Ok(None) => return,
            Err(error) => {
                self.log(&format!("peer: closing malformed channel: {error}"));
                self.close_in_background("malformed");
                return;
            }
        };
        let Some(&kind) = frame.first() else { return };
        match kind {
            FRAME_BYE => self.close_in_background("bye"),
            FRAME_PING => {
                if frame.len() == 5
                    && let Some(id) = frame_id(&frame)
                {
                    self.send_frame(encode_pong(id), true);
                }
            }
            FRAME_PONG => {}
            FRAME_RPC_CANCEL => {
                if frame.len() == 5
                    && let Some(id) = frame_id(&frame)
                    && let Some(token) = self.state.lock().requests.remove(&id)
                {
                    token.cancel();
                }
            }
            FRAME_RPC_REQ => self.handle_request(&frame),
            _ => self.close_in_background("unknown-frame"),
        }
    }

    fn close_in_background(self: &Arc<Self>, reason: &'static str) {
        if self.is_closed() {
            return;
        }
        let shared = self.clone();
        tokio::spawn(async move { close(&shared, reason, false).await });
    }

    fn handle_request(self: &Arc<Self>, frame: &[u8]) {
        let request = match parse_request(frame) {
            Ok(request) => request,
            Err(unreadable) => return self.close_in_background(unreadable.reason()),
        };
        let id = request.id;
        // Strict binding: a peer data channel only serves calls for the exact session that negotiated it.
        if request.session != self.session_id {
            self.send_frame(encode_rpc_answer(id, 401, br#"{"error":"session"}"#), false);
            return;
        }
        // A child of the peer's own token: when the peer closes, every call it had is told.
        let token = self.stop.child_token();
        {
            let mut state = self.state.lock();
            if state.requests.contains_key(&id) {
                return;
            }
            if state.requests.len() >= MAX_REQUESTS_PER_PEER || self.queued_bytes.load(Ordering::Relaxed) >= MAX_ASSEMBLING_BYTES {
                drop(state);
                self.send_frame(encode_rpc_answer(id, 429, br#"{"error":"busy"}"#), false);
                return;
            }
            state.requests.insert(id, token.clone());
        }
        // All peers together serve at most 64 calls and 24 MiB of them.
        let Some(guard) = self.admission.enter(request.body.len()) else {
            self.state.lock().requests.remove(&id);
            self.send_frame(encode_rpc_answer(id, 429, br#"{"error":"busy"}"#), false);
            return;
        };
        let wants_push = request.push;
        let push = wants_push.then(|| Push::new(PushTarget { shared: self.clone() }, id, token.clone()));
        let call = PeerCall {
            session: self.session_id.clone(),
            device: self.device_id.clone(),
            from: format!("peer:{}", self.id),
            body: request.body.to_vec(),
            gone: token.clone(),
            push,
        };
        let shared = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            // The call runs on its own task, so that one that panics is answered as failed, as a rejected promise is.
            let link = shared.link.clone();
            let served = tokio::spawn(async move { link.serve(call).await }).await;
            shared.state.lock().requests.remove(&id);
            if shared.is_closed() || token.is_cancelled() {
                return;
            }
            match served {
                Ok(PeerAnswer { status, body }) => {
                    if body.len() + 7 > MAX_PEER_FRAME {
                        shared.send_frame(encode_rpc_answer(id, 413, br#"{"error":"too_large"}"#), false);
                    } else {
                        shared.send_frame(encode_rpc_answer(id, status, &body), !wants_push);
                    }
                }
                Err(_) => {
                    shared.log("peer: rpc error: the call failed");
                    shared.send_frame(encode_rpc_answer(id, 500, br#"{"error":"failed"}"#), false);
                }
            }
        });
    }
}

/// What a follow's pieces are written to: this peer's channel.
pub(crate) struct PushTarget {
    shared: Arc<Shared>,
}

impl PushTarget {
    pub(crate) fn ready(&self, token: &CancellationToken) -> bool {
        let shared = &self.shared;
        let buffered = shared.state.lock().channel.as_ref().map_or(usize::MAX, |channel| channel.buffered());
        !shared.is_closed()
            && !token.is_cancelled()
            && shared.channel_open()
            && shared.queued_bytes.load(Ordering::Relaxed).saturating_add(buffered) <= PEER_PUSH_BUFFER_LIMIT
    }

    pub(crate) fn send(&self, id: u32, token: &CancellationToken, part: &[u8]) {
        if self.shared.is_closed() || token.is_cancelled() || !self.shared.channel_open() {
            return;
        }
        self.shared.send_frame(encode_follow_part(id, part), false);
    }
}

/// How long a goodbye may take to leave before the channel is closed anyway.
const BYE_FLUSH: Duration = Duration::from_secs(1);

async fn close(shared: &Arc<Shared>, reason: &str, bye: bool) {
    if shared.closed.swap(true, Ordering::AcqRel) {
        return;
    }
    shared.open.store(false, Ordering::Release);
    let (channel, requests) = {
        let mut state = shared.state.lock();
        state.candidates.clear();
        (state.channel.take(), std::mem::take(&mut state.requests))
    };
    if bye
        && let Some(channel) = &channel
        && channel.is_open()
    {
        let msg_id = {
            let mut state = shared.state.lock();
            state.next_msg_id = state.next_msg_id.wrapping_add(1);
            if state.next_msg_id == 0 {
                state.next_msg_id = 1;
            }
            state.next_msg_id
        };
        for chunk in encode_chunk_frames(msg_id, &[FRAME_BYE], MAX_PEER_CHUNK).unwrap_or_default() {
            if !channel.send(chunk).await {
                break;
            }
        }
        // Closing at once would cut the goodbye off; give it a moment to leave.
        let _ = tokio::time::timeout(BYE_FLUSH, async {
            while channel.buffered() > 0 && channel.is_open() {
                channel.drained().await;
            }
        })
        .await;
    }
    for token in requests.values() {
        token.cancel();
    }
    shared.stop.cancel();
    shared.outbox.lock().queue.clear();
    shared.outbox.lock().urgent.clear();
    shared.gathered.notify_waiters();
    shared.opened.notify_waiters();
    if let Some(channel) = channel {
        channel.close().await;
    }
    shared.connection.close().await;
    let on_closed = shared.on_closed.lock().take();
    if let Some(on_closed) = on_closed {
        on_closed(reason);
    }
}

/// Waits for the next event of an optional receiver; never, when there is none.
async fn next<T>(receiver: &mut Option<mpsc::UnboundedReceiver<T>>) -> Option<T> {
    match receiver {
        Some(receiver) => receiver.recv().await,
        None => std::future::pending().await,
    }
}

async fn at(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// The task that reacts to the connection and the channel. Its timers exist only while they matter.
async fn run(shared: Arc<Shared>, mut events: mpsc::UnboundedReceiver<PcEvent>) {
    let mut channel_events: Option<mpsc::UnboundedReceiver<ChannelEvent>> = None;
    let mut assembler = ChunkAssembler::new();
    let mut handshake = Some(tokio::time::Instant::now() + shared.timings.handshake);
    let mut disconnect: Option<tokio::time::Instant> = None;
    let mut state = ConnState::Other;
    loop {
        let assembly = assembler.deadline(shared.timings.assembly_idle).map(tokio::time::Instant::from_std);
        tokio::select! {
            () = shared.stop.cancelled() => break,
            event = events.recv() => {
                let Some(event) = event else { break };
                match event {
                    PcEvent::Candidate(candidate) => {
                        let mut held = shared.state.lock();
                        if held.candidates.len() < MAX_BUFFERED_CANDIDATES {
                            held.candidates.push(candidate);
                        }
                    }
                    PcEvent::GatheringDone => {
                        shared.state.lock().gathering_done = true;
                        shared.gathered.notify_waiters();
                    }
                    PcEvent::State(next_state) => {
                        state = next_state;
                        match next_state {
                            ConnState::Failed | ConnState::Closed => {
                                shared.close_in_background(if next_state == ConnState::Failed { "connection-failed" } else { "connection-closed" });
                            }
                            ConnState::Disconnected => {
                                if disconnect.is_none() {
                                    disconnect = Some(tokio::time::Instant::now() + shared.timings.disconnect_grace);
                                }
                            }
                            ConnState::Connected => disconnect = None,
                            ConnState::Other => {}
                        }
                    }
                    PcEvent::Channel(incoming) => {
                        let IncomingChannel { label, io, events: ch_events } = incoming;
                        let taken = shared.state.lock().channel.is_some();
                        if label != PEER_CHANNEL_LABEL || taken || shared.is_closed() {
                            // Only the one channel of the protocol is kept; any other is closed at once.
                            tokio::spawn(async move { io.close().await });
                            continue;
                        }
                        shared.state.lock().channel = Some(io);
                        channel_events = Some(ch_events);
                    }
                }
            }
            event = next(&mut channel_events) => {
                match event {
                    None | Some(ChannelEvent::Closed) => {
                        channel_events = None;
                        shared.close_in_background("channel-closed");
                    }
                    Some(ChannelEvent::Open) => {
                        if !shared.is_closed() && !shared.open.swap(true, Ordering::AcqRel) {
                            shared.link.changed();
                            handshake = None;
                            shared.opened.notify_waiters();
                        }
                    }
                    Some(ChannelEvent::Message(bytes)) => shared.handle_packet(&mut assembler, &bytes),
                    Some(ChannelEvent::Text) => {
                        shared.log("peer: closing malformed channel: Short chunk header");
                        shared.close_in_background("malformed");
                    }
                }
            }
            () = at(handshake) => {
                handshake = None;
                if !shared.open.load(Ordering::Acquire) {
                    shared.close_in_background("handshake-timeout");
                }
            }
            () = at(disconnect) => {
                disconnect = None;
                if matches!(state, ConnState::Disconnected | ConnState::Failed | ConnState::Closed) {
                    shared.close_in_background("disconnected");
                }
            }
            () = at(assembly) => {
                // A frame that was started and never finished: the phone is not following the protocol.
                shared.log("peer: closing a channel that left a frame unfinished");
                assembler.clear();
                shared.close_in_background("unfinished-frame");
            }
        }
    }
}

/// What is told when the peer has closed: the reason.
pub type OnClosed = Box<dyn FnOnce(&str) + Send>;

/// The task that writes the queue to the channel, a message at a time, waiting while its buffer is full.
async fn send_loop(shared: Arc<Shared>) {
    loop {
        let job = {
            let mut outbox = shared.outbox.lock();
            let job = outbox.queue.pop_front();
            outbox.draining = job.is_some();
            job
        };
        let Some(job) = job else {
            tokio::select! {
                () = shared.stop.cancelled() => return,
                () = shared.wake.notified() => continue,
            }
        };
        let mut index = 0;
        loop {
            let next = {
                let mut outbox = shared.outbox.lock();
                match outbox.urgent.pop_front() {
                    Some(chunk) => Some(chunk),
                    None if index < job.chunks.len() => {
                        index += 1;
                        Some(job.chunks[index - 1].clone())
                    }
                    None => {
                        outbox.draining = false;
                        None
                    }
                }
            };
            let Some(chunk) = next else { break };
            let channel = shared.state.lock().channel.clone();
            let Some(channel) = channel.filter(|channel| channel.is_open()) else { break };
            while !shared.is_closed() && channel.is_open() && channel.buffered() > SEND_HIGH_WATER {
                tokio::select! {
                    () = channel.drained() => {}
                    () = tokio::time::sleep(Duration::from_millis(50)) => {}
                    () = shared.stop.cancelled() => break,
                }
            }
            if shared.is_closed() || !channel.is_open() {
                break;
            }
            if !channel.send(chunk).await {
                if !shared.is_closed() {
                    shared.close_in_background("send-error");
                }
                break;
            }
        }
        shared.queued_bytes.fetch_sub(job.len, Ordering::Relaxed);
        if shared.is_closed() {
            return;
        }
    }
}
