//! The relay link's state machine: the active seat and its standby, the phones with a request in flight, the answers kept for a replay,
//! and the GitHub notes that ride on the same socket.
//!
//! It is plain code with no sockets or clock of its own: the driver in `mod.rs` feeds it what happened and when, and it answers by
//! writing frames, starting timers and calling the hooks. Follows `RelayHost` in mobile/link-host/relay.mjs; the first version of the
//! protocol (`RelayLink`, used by no server any more) is reached through this class's v2 fallback.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bk_base::{Json, Map, Result, Value, js, json};
use bk_team::relay_key::{RelayKey, room_of};
use indexmap::IndexMap;
use tokio::sync::{mpsc::UnboundedSender, oneshot};
use tokio_util::sync::CancellationToken;

use super::api::{Call, Closed, Dial, Event, Follow, Hooks, Message, Out, Reply, Reserved, Serve, Shared, Wire};
use super::scheduler::{Env, Frame, Priority, Scheduler, SocketId, TimerId, classify_outbound, compute_pressure};
use super::wire::{self, MAX_MESSAGE, MAX_REQUEST_FRAME, Route, github, hex};

const MAX_CONNS: usize = 64;
const PER_CONN: usize = 8;
const IN_ALL: usize = 256;
const TAKEN_AFTER: u32 = 3;
const TAKEN_RETRY_MS: i64 = 10 * 60_000;
const PING_MS: i64 = 25_000;
const DEAD_MS: i64 = 10_000;
const STABLE_MS: i64 = 30_000;
const FIRST_MS: f64 = 1_000.0;
const SLOWEST_MS: f64 = 60_000.0;
const V3_PING_MS: i64 = 5_000;
const V3_DEAD_MS: i64 = 4_000;
// A dead-socket timer that fires this late was held up by the host itself, not by the socket.
const LATE_MS: i64 = 500;
const V3_GRACE_MS: i64 = 15_000;
const V3_CACHE_MS: i64 = 5 * 60_000;
const V3_RESULT_BYTES: i64 = MAX_MESSAGE as i64 - 15;
const V3_CACHE_BYTES: i64 = 48 * V3_RESULT_BYTES;
const V3_RETIRED_MAX: usize = 8192;
const MAX_RTT_SAMPLE_MS: f64 = 10_000.0;
const MAX_PENDING_WRITE: usize = 16 * 1024 * 1024;
/// Room beyond that for the short texts.
const TEXT_ROOM: usize = 64 * 1024;
const GITHUB_RENEW_MS: i64 = 210_000;

/// What the driver tells the state machine, and what the handles ask of it.
pub enum Command {
    /// Opens the seat and keeps it.
    Start,
    /// Closes the sockets and stops trying again.
    Stop,
    /// Runs something against the state machine, and answers with what it left.
    Run(Box<dyn FnOnce(&mut Core) + Send>),
    /// A handler finished a request.
    Served {
        /// The phone's socket on the relay, in hex.
        conn: String,
        /// The request's number.
        id: u32,
        /// Which phone's record it was (a phone that left and came back has another).
        generation: u64,
        /// What it answered.
        result: std::result::Result<Reply, String>,
        /// The request's route.
        route: Route,
        /// Whether it came in over a v3 seat.
        is_v3: bool,
    },
    /// A handler streams a part of the news.
    Follow {
        /// The socket the request came in on.
        socket: SocketId,
        /// The phone's socket on the relay.
        conn: [u8; 8],
        /// The request's number.
        id: u32,
        /// The sealed part.
        part: Vec<u8>,
        /// The room it holds in the line of parts waiting for the link, given back when the link has taken it.
        room: super::api::Reserved,
    },
}

/// A kind of timer.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Kind {
    Ping(SocketId),
    Dead(SocketId, i64),
    DeadNow(SocketId),
    Stable(SocketId),
    Retry,
    StandbyRetry,
    Grace,
    Replay(SocketId),
    GithubRenew,
    GithubTimeout(String),
    Pump,
}

#[derive(Default)]
struct Timers {
    list: Vec<(i64, TimerId, Kind)>,
    next: TimerId,
}

impl Timers {
    fn add(&mut self, due: i64, kind: Kind) -> TimerId {
        self.next += 1;
        self.list.push((due, self.next, kind));
        self.next
    }

    fn clear(&mut self, id: Option<TimerId>) {
        if let Some(id) = id {
            self.list.retain(|(_, timer, _)| *timer != id);
        }
    }

    /// Has a timer run at `now`, if it was to run later.
    fn hurry(&mut self, id: TimerId, now: i64) {
        self.list.iter_mut().filter(|(_, timer, _)| *timer == id).for_each(|(due, ..)| *due = (*due).min(now));
    }

    fn take_due(&mut self, now: i64) -> Option<Kind> {
        let at = self.list.iter().enumerate().filter(|(_, (due, ..))| *due <= now).min_by_key(|(_, (due, id, _))| (*due, *id)).map(|(at, _)| at)?;
        Some(self.list.remove(at).2)
    }

    fn soonest(&self) -> Option<i64> {
        self.list.iter().map(|(due, ..)| *due).min()
    }
}

/// Which seat a socket holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    /// The seat the room sends requests to.
    Active,
    /// The seat kept ready.
    Standby,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    V2,
    V3,
}

struct Meta {
    id: SocketId,
    slot: Slot,
    mode: Mode,
    ping: Option<TimerId>,
    dead: Option<TimerId>,
    stable: Option<TimerId>,
    opened: bool,
    closed: CancellationToken,
    ping_sent_at: Option<i64>,
    out: UnboundedSender<Out>,
    buffered: Arc<AtomicUsize>,
    incoming: Arc<super::api::Incoming>,
    heartbeat: bool,
    counted: bool,
}

impl Meta {
    /// Sends a short text (a ping, a GitHub note). It may use a little room beyond what the frames may fill, so a full line of frames can't
    /// keep a note from going.
    fn write_text(&self, text: String) -> bool {
        let room = if self.counted {
            match Reserved::take(&self.buffered, text.len(), MAX_PENDING_WRITE + TEXT_ROOM) {
                Some(room) => room,
                None => return false,
            }
        } else {
            Reserved::none()
        };
        self.out.send(Out::Send(Message::Text(text), room)).is_ok()
    }
}

/// What the scheduler works in: the sockets, the timers and the clock.
struct Net {
    now: i64,
    sockets: Vec<Meta>,
    socket: Option<SocketId>,
    standby: Option<SocketId>,
    timers: Timers,
    hooks: Arc<dyn Hooks>,
    secret: String,
}

impl Net {
    fn meta(&self, id: SocketId) -> Option<&Meta> {
        self.sockets.iter().find(|meta| meta.id == id)
    }

    fn meta_mut(&mut self, id: SocketId) -> Option<&mut Meta> {
        self.sockets.iter_mut().find(|meta| meta.id == id)
    }

    fn has(&self, id: SocketId) -> bool {
        self.meta(id).is_some()
    }

    fn say(&self, text: &str) {
        let text = if self.secret.is_empty() { text.to_owned() } else { text.replace(&self.secret, "•••") };
        self.hooks.log(&text);
    }
}

impl Env for Net {
    fn is_open(&self, socket: SocketId) -> bool {
        self.has(socket)
    }
    fn resolve(&self, socket: SocketId) -> Option<SocketId> {
        if self.has(socket) { Some(socket) } else { self.socket.or(self.standby) }
    }
    fn send(&mut self, socket: SocketId, bytes: &[u8]) -> bool {
        let Some(meta) = self.meta(socket) else { return false };
        // A socket that counts holds only so much: past that it is too busy to take more. The room is claimed before the bytes are queued.
        let room = if meta.counted {
            match Reserved::take(&meta.buffered, bytes.len(), MAX_PENDING_WRITE) {
                Some(room) => room,
                None => {
                    self.say("relay: The relay socket is busy.");
                    return false;
                }
            }
        } else {
            Reserved::none()
        };
        let sent = meta.out.send(Out::Send(Message::Binary(bytes.to_vec()), room)).is_ok();
        if !sent {
            self.say("relay: The relay socket is closed.");
        }
        sent
    }
    fn buffered(&self, socket: SocketId) -> usize {
        self.meta(socket).map_or(0, |meta| meta.buffered.load(Ordering::Relaxed))
    }
    fn later(&mut self, ms: i64) -> TimerId {
        let due = self.now + ms;
        self.timers.add(due, Kind::Pump)
    }
    fn clear(&mut self, timer: TimerId) {
        self.timers.clear(Some(timer));
    }
    fn now(&self) -> i64 {
        self.now
    }
}

enum Entry {
    Pending { socket: SocketId, is_v3: bool },
    Done { status: u16, body: Arc<Vec<u8>>, priority: Priority, at: i64, sent_at: Option<i64>, deferred: bool },
}

struct ConnState {
    generation: u64,
    left: CancellationToken,
    busy: usize,
    entries: IndexMap<u32, Entry>,
    retired: HashSet<u32>,
    retired_order: VecDeque<u32>,
}

struct CachedToken {
    token: String,
    expires_at: i64,
}

struct PendingGithub {
    reply: oneshot::Sender<std::result::Result<Value, String>>,
    timer: TimerId,
}

/// What the link is made with.
pub struct Config {
    /// The relay's origin, as the person chose it.
    pub url: String,
    /// The relay key pair.
    pub key: RelayKey,
    /// The group the two seats of one runtime share; made when it isn't a whole one.
    pub group: Option<String>,
    /// Whether to fall back to the first version of the protocol when a relay refuses the second.
    pub fallback_v2: bool,
    /// Where requests go.
    pub serve: Arc<dyn Serve>,
    /// What the link tells its owner.
    pub hooks: Arc<dyn Hooks>,
    /// How sockets are opened.
    pub dial: Arc<dyn Dial>,
    /// A number from 0 to 1 for the retry's jitter.
    pub random: Arc<dyn Fn() -> f64 + Send + Sync>,
    /// The GitHub subscriptions at the start.
    pub github_allow_user_token_proof: bool,
}

/// The link.
pub struct Core {
    key: RelayKey,
    room: String,
    endpoint: Option<String>,
    group: String,
    fallback_v2: bool,
    net: Net,
    outbound: Scheduler,
    hooks: Arc<dyn Hooks>,
    serve: Arc<dyn Serve>,
    dial: Arc<dyn Dial>,
    random: Arc<dyn Fn() -> f64 + Send + Sync>,
    events: UnboundedSender<(SocketId, Event)>,
    commands: UnboundedSender<Command>,
    shared: Arc<Shared>,
    running: bool,
    up: bool,
    mode: Mode,
    ever_v3: bool,
    fallback_from_v3: bool,
    attempt: u32,
    retry: Option<TimerId>,
    standby_retry: Option<TimerId>,
    standby_attempt: u32,
    grace: Option<TimerId>,
    replay_timer: Option<TimerId>,
    conns: IndexMap<String, ConnState>,
    cache_bytes: i64,
    reserved_bytes: i64,
    in_flight: usize,
    taken: bool,
    taken_in_a_row: u32,
    rtt_ms: Option<f64>,
    next_socket: SocketId,
    next_generation: u64,
    // GitHub
    github_repos: Vec<String>,
    github_renew: Option<TimerId>,
    github_pending: HashMap<String, PendingGithub>,
    github_tokens: HashMap<String, CachedToken>,
    github_installations: Vec<Value>,
    github_loaded: bool,
    github_app_slug: String,
    github_allow_user_token: bool,
}

fn now_of(core: &Core) -> i64 {
    core.net.now
}

impl Core {
    /// A link that is not yet started.
    pub(crate) fn new(config: Config, events: UnboundedSender<(SocketId, Event)>, commands: UnboundedSender<Command>, shared: Arc<Shared>) -> Self {
        let group = Some(config.group.clone())
            .flatten()
            .filter(|group| group.len() == 43 && group.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
            .unwrap_or_else(|| {
                use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
                URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<32>())
            });
        let net = Net {
            now: 0,
            sockets: Vec::new(),
            socket: None,
            standby: None,
            timers: Timers::default(),
            hooks: config.hooks.clone(),
            secret: config.key.private_key.clone(),
        };
        let mut core = Self {
            room: String::new(),
            endpoint: None,
            group,
            fallback_v2: config.fallback_v2,
            net,
            outbound: Scheduler::default(),
            hooks: config.hooks,
            serve: config.serve,
            dial: config.dial,
            random: config.random,
            events,
            commands,
            shared,
            running: false,
            up: false,
            mode: Mode::V3,
            ever_v3: false,
            fallback_from_v3: false,
            attempt: 0,
            retry: None,
            standby_retry: None,
            standby_attempt: 0,
            grace: None,
            replay_timer: None,
            conns: IndexMap::new(),
            cache_bytes: 0,
            reserved_bytes: 0,
            in_flight: 0,
            taken: false,
            taken_in_a_row: 0,
            rtt_ms: None,
            next_socket: 0,
            next_generation: 0,
            github_repos: Vec::new(),
            github_renew: None,
            github_pending: HashMap::new(),
            github_tokens: HashMap::new(),
            github_installations: Vec::new(),
            github_loaded: false,
            github_app_slug: "botkins-agent".to_owned(),
            github_allow_user_token: config.github_allow_user_token_proof,
            key: config.key,
        };
        match wire::clean_relay_url(&config.url) {
            Err(error) => core.say(&format!("relay: not started: {error}")),
            Ok(_) if !core.key.is_valid() => core.say("relay: not started: no key"),
            Ok(origin) => {
                core.room = room_of(&core.key.public_key);
                core.endpoint = Some(wire::endpoint_of(&origin, &core.room));
            }
        }
        core
    }

    // ── What the driver tells it ───────────────────────────────────────────────────────────────

    /// Sets the clock. Called before anything else at each step.
    pub fn set_now(&mut self, now: i64) {
        self.net.now = now;
    }

    /// When a timer is next due.
    pub fn next_due(&self) -> Option<i64> {
        self.net.timers.soonest()
    }

    /// Runs the timers that are due.
    pub fn fire(&mut self) {
        while let Some(kind) = self.net.timers.take_due(self.net.now) {
            self.timer(kind);
        }
    }

    /// The computer was asleep, and no timer ran: each socket is asked at once whether the relay is still there, and a wait for
    /// the next try is over.
    pub fn look_again(&mut self) {
        for meta in &self.net.sockets {
            let _ = meta.out.send(Out::Probe);
        }
        let now = self.net.now;
        for timer in [self.retry, self.standby_retry].into_iter().flatten() {
            self.net.timers.hurry(timer, now);
        }
    }

    /// Whether the link is up.
    pub fn connected(&self) -> bool {
        self.up
    }

    /// Whether another computer keeps the seat and this one gave up (until the next good connection).
    pub fn is_taken(&self) -> bool {
        self.taken
    }

    /// The room this key holds.
    pub fn room(&self) -> &str {
        &self.room
    }

    /// Does what a command asks.
    pub fn command(&mut self, command: Command) {
        match command {
            Command::Start => self.start(),
            Command::Stop => self.stop(),
            Command::Run(job) => job(self),
            Command::Served { conn, id, generation, result, route, is_v3 } => self.served(&conn, id, generation, result, route, is_v3),
            Command::Follow { socket, conn, id, part, room } => {
                drop(room);
                let mut bytes = wire::follow_header(&conn, id);
                bytes.extend_from_slice(&part);
                let frame = Frame { socket, conn: Some(hex(&conn)), id: None, bytes, priority: Priority::Stream, on_sent: None };
                if !self.enqueue(frame) {
                    self.finish_socket(socket, 4010, false);
                }
            }
        }
    }

    /// Something happened to a socket.
    pub fn event(&mut self, socket: SocketId, event: Event) {
        let Some(meta) = self.net.meta(socket) else { return };
        if let Event::Message(message) = &event {
            meta.incoming.release(match message {
                Message::Text(text) => text.len(),
                Message::Binary(bytes) => bytes.len(),
            });
        }
        match event {
            Event::Open => self.opened(socket),
            Event::Message(message) => self.heard(socket, message),
            Event::Close(code) => self.lost(socket, if code == 0 { 1006 } else { code }),
            Event::Rtt(ms) => self.record_rtt(ms),
        }
        self.apply_written();
    }

    /// How pressed the transport is.
    pub fn pressure(&self) -> super::scheduler::Pressure {
        let buffered = [self.net.socket, self.net.standby].into_iter().flatten().map(|socket| Env::buffered(&self.net, socket)).max().unwrap_or(0);
        compute_pressure(buffered, self.outbound.queued_bytes, self.rtt_ms)
    }

    /// Makes what the handles read without asking up to date.
    pub fn refresh(&self) {
        self.shared.active.store(self.net.socket.unwrap_or(0), Ordering::Relaxed);
        self.shared.interactive_waiting.store(self.outbound.has_higher_queued(Priority::Stream.rank()), Ordering::Relaxed);
        self.shared.pressure.store(self.pressure().level.to_bits(), Ordering::Relaxed);
        self.shared.up.store(self.up, Ordering::Relaxed);
        self.shared.taken.store(self.taken, Ordering::Relaxed);
    }

    // ── Small things ────────────────────────────────────────────────────────────────────────────

    fn say(&self, text: &str) {
        self.net.say(text);
    }

    fn later(&mut self, ms: i64, kind: Kind) -> TimerId {
        let due = self.net.now + ms;
        self.net.timers.add(due, kind)
    }

    fn clear(&mut self, id: Option<TimerId>) {
        self.net.timers.clear(id);
    }

    fn record_rtt(&mut self, sample: f64) {
        if !sample.is_finite() || sample < 0.0 {
            return;
        }
        let bounded = sample.min(MAX_RTT_SAMPLE_MS);
        self.rtt_ms = Some(self.rtt_ms.map_or(bounded, |rtt| rtt * 0.7 + bounded * 0.3));
    }

    fn enqueue(&mut self, frame: Frame) -> bool {
        let accepted = self.outbound.enqueue(frame, &mut self.net);
        self.apply_written();
        accepted
    }

    fn flush(&mut self) {
        self.outbound.flush(&mut self.net);
        self.apply_written();
    }

    /// Notes when an answer was written, for the round trip the room's acknowledgement completes.
    fn apply_written(&mut self) {
        for ((conn, id), at) in std::mem::take(&mut self.outbound.written) {
            if let Some(Entry::Done { sent_at, .. }) = self.conns.get_mut(&conn).and_then(|state| state.entries.get_mut(&id)) {
                *sent_at = Some(at);
            }
        }
    }

    fn sockets_for(&self, slot: Slot) -> Vec<SocketId> {
        self.net.sockets.iter().filter(|meta| meta.slot == slot).map(|meta| meta.id).collect()
    }

    // ── Starting and stopping ───────────────────────────────────────────────────────────────────

    fn start(&mut self) {
        if self.running || self.endpoint.is_none() {
            return;
        }
        self.running = true;
        self.connect(Slot::Active);
    }

    fn stop(&mut self) {
        self.running = false;
        let (retry, standby, replay, grace, renew) =
            (self.retry.take(), self.standby_retry.take(), self.replay_timer.take(), self.grace.take(), self.github_renew.take());
        for timer in [retry, standby, replay, grace, renew] {
            self.clear(timer);
        }
        self.github_loaded = false;
        for (_, pending) in std::mem::take(&mut self.github_pending) {
            self.clear(Some(pending.timer));
            let _ = pending.reply.send(Err("Relay stopped.".to_owned()));
        }
        self.github_tokens.clear();
        self.outbound.clear_all(&mut self.net);
        let ids: Vec<SocketId> = self.net.sockets.iter().map(|meta| meta.id).collect();
        for id in ids {
            self.finish_socket(id, 1000, true);
        }
        let conns: Vec<String> = self.conns.keys().cloned().collect();
        for conn in conns {
            self.leave(&conn);
        }
        self.conns.clear();
        let retry = self.retry.take();
        self.clear(retry);
    }

    fn connect(&mut self, slot: Slot) {
        if !self.running || self.endpoint.is_none() || !self.sockets_for(slot).is_empty() {
            return;
        }
        let seconds = self.net.now.div_euclid(1000);
        let protocols = if self.mode == Mode::V3 { wire::host_offer_v3(&self.key, &self.group, seconds) } else { wire::host_offer(&self.key, seconds) };
        let Some(protocols) = protocols else { return };
        self.next_socket += 1;
        let id = self.next_socket;
        let endpoint = self.endpoint.clone().unwrap_or_default();
        match self.dial.dial(id, &endpoint, &protocols, self.events.clone()) {
            Err(error) => {
                self.say(&format!("relay: couldn't open the socket: {error}"));
                if self.mode == Mode::V3 && self.fallback_v2 && !self.ever_v3 {
                    self.mode = Mode::V2;
                    self.fallback_from_v3 = true;
                    return self.connect(slot);
                }
                if self.mode == Mode::V3 && slot == Slot::Standby {
                    return self.schedule_standby(false);
                }
                self.schedule(1006);
            }
            Ok(Wire { out, buffered, counted, incoming, heartbeat }) => {
                self.net.sockets.push(Meta {
                    id,
                    slot,
                    mode: self.mode,
                    ping: None,
                    dead: None,
                    stable: None,
                    opened: false,
                    closed: CancellationToken::new(),
                    ping_sent_at: None,
                    out,
                    buffered,
                    incoming,
                    heartbeat,
                    counted,
                });
            }
        }
    }

    fn opened(&mut self, socket: SocketId) {
        if !self.running {
            return;
        }
        let Some(meta) = self.net.meta_mut(socket) else { return };
        meta.opened = true;
        if meta.mode == Mode::V3 {
            self.ever_v3 = true;
        }
        let (slot, mode) = (meta.slot, meta.mode);
        let grace = self.grace.take();
        self.clear(grace);
        let was_up = self.up;
        if slot == Slot::Active || self.net.socket.is_none() {
            if let Some(previous) = self.net.socket.and_then(|previous| self.net.meta(previous)) {
                previous.closed.cancel();
            }
            self.net.socket = Some(socket);
            if let Some(meta) = self.net.meta_mut(socket) {
                meta.slot = Slot::Active;
            }
            self.net.standby = None;
            self.up = true;
            self.resend_done(socket, false);
        } else {
            self.net.standby = Some(socket);
            let retry = self.standby_retry.take();
            self.clear(retry);
            self.standby_attempt = 0;
            self.up = true;
        }
        self.arm_stable(socket);
        self.say("relay: connected");
        if !was_up {
            self.hooks.changed(true);
        }
        self.next_ping(socket);
        let slot_now = self.net.meta(socket).map(|meta| meta.slot);
        if slot_now == Some(Slot::Active) && !self.github_repos.is_empty() {
            self.github_subscribe(socket);
        }
        // The relay accepts two sockets for one v3 group. A v2 relay is left with one seat.
        if mode == Mode::V3 && self.net.standby.is_none() && slot_now == Some(Slot::Active) {
            self.schedule_standby(true);
        }
    }

    // ── Timers ──────────────────────────────────────────────────────────────────────────────────

    fn timer(&mut self, kind: Kind) {
        match kind {
            Kind::Ping(socket) => self.ping_due(socket),
            Kind::Dead(socket, due) => {
                if self.net.now - due <= LATE_MS {
                    self.drop_socket(socket);
                } else if self.net.has(socket) {
                    let timer = self.later(0, Kind::DeadNow(socket));
                    if let Some(meta) = self.net.meta_mut(socket) {
                        meta.dead = Some(timer);
                    }
                }
            }
            Kind::DeadNow(socket) => self.drop_socket(socket),
            Kind::Stable(socket) => {
                if !self.net.has(socket) {
                    return;
                }
                self.attempt = 0;
                self.taken_in_a_row = 0;
                if self.taken {
                    self.taken = false;
                    self.say("relay: the seat is ours again");
                    self.hooks.changed(true);
                }
            }
            Kind::Retry => {
                self.retry = None;
                self.connect(Slot::Active);
            }
            Kind::StandbyRetry => {
                self.standby_retry = None;
                self.connect(Slot::Standby);
            }
            Kind::Grace => {
                self.grace = None;
                let conns: Vec<String> = self.conns.keys().cloned().collect();
                for conn in conns {
                    self.leave(&conn);
                }
                self.conns.clear();
            }
            Kind::Replay(socket) => self.resend_done(socket, true),
            Kind::GithubRenew => {
                self.github_renew = None;
                if self.running
                    && !self.github_repos.is_empty()
                    && let Some(socket) = self.net.socket
                {
                    self.github_subscribe(socket);
                }
            }
            Kind::GithubTimeout(request) => {
                if let Some(pending) = self.github_pending.remove(&request) {
                    let _ = pending.reply.send(Err("Relay GitHub request timed out.".to_owned()));
                }
            }
            Kind::Pump => self.outbound.pumped(&mut self.net),
        }
        self.apply_written();
    }

    fn next_ping(&mut self, socket: SocketId) {
        let Some(meta) = self.net.meta(socket) else { return };
        let old = meta.ping;
        let (ping_ms, dead_ms) = if meta.mode == Mode::V3 { (V3_PING_MS, V3_DEAD_MS) } else { (PING_MS, DEAD_MS) };
        let own = meta.heartbeat;
        self.clear(old);
        if own {
            if let Some(meta) = self.net.meta(socket) {
                let _ = meta.out.send(Out::Heartbeat { interval_ms: ping_ms, timeout_ms: dead_ms });
            }
            return;
        }
        let timer = self.later(ping_ms, Kind::Ping(socket));
        if let Some(meta) = self.net.meta_mut(socket) {
            meta.ping = Some(timer);
        }
    }

    fn ping_due(&mut self, socket: SocketId) {
        let Some(meta) = self.net.meta(socket) else { return };
        let dead_ms = if meta.mode == Mode::V3 { V3_DEAD_MS } else { DEAD_MS };
        let sent = meta.write_text("ping".to_owned());
        let old_dead = meta.dead;
        if !sent {
            if let Some(meta) = self.net.meta_mut(socket) {
                meta.ping_sent_at = None;
            }
            return self.drop_socket(socket);
        }
        let now = self.net.now;
        if let Some(meta) = self.net.meta_mut(socket) {
            meta.ping_sent_at = Some(now);
        }
        self.clear(old_dead);
        let timer = self.later(dead_ms, Kind::Dead(socket, now + dead_ms));
        if let Some(meta) = self.net.meta_mut(socket) {
            meta.dead = Some(timer);
        }
        self.next_ping(socket);
    }

    fn arm_stable(&mut self, socket: SocketId) {
        let Some(meta) = self.net.meta(socket).filter(|meta| meta.slot == Slot::Active) else { return };
        let old = meta.stable;
        self.clear(old);
        let timer = self.later(STABLE_MS, Kind::Stable(socket));
        if let Some(meta) = self.net.meta_mut(socket) {
            meta.stable = Some(timer);
        }
    }

    /// A socket that went quiet is let go and replaced.
    fn drop_socket(&mut self, socket: SocketId) {
        let Some(out) = self.net.meta(socket).map(|meta| meta.out.clone()) else { return };
        self.lost(socket, 1006);
        let _ = out.send(Out::Close(None));
    }

    fn finish_socket(&mut self, socket: SocketId, code: u16, _stopping: bool) {
        let Some(out) = self.net.meta(socket).map(|meta| meta.out.clone()) else { return };
        self.lost(socket, code);
        let _ = out.send(Out::Close(Some(code)));
    }

    /// A socket ended (or was let go): the seat may pass to the standby, and a new try is planned.
    fn lost(&mut self, socket: SocketId, code: u16) {
        let Some(at) = self.net.sockets.iter().position(|meta| meta.id == socket) else { return };
        let meta = self.net.sockets.remove(at);
        let (was_opened, taken_code) = (meta.opened, code == 4000);
        if was_opened && meta.mode == Mode::V3 && !taken_code {
            self.attempt = 0;
        }
        for timer in [meta.ping, meta.dead, meta.stable] {
            self.clear(timer);
        }
        meta.closed.cancel();
        // A 4000 is a group-level seat loss. Do not promote the standby: a sibling with the same proof would immediately take the room back
        // from its owner.
        if taken_code {
            let retry = self.standby_retry.take();
            self.clear(retry);
            self.standby_attempt = 0;
            for sibling in std::mem::take(&mut self.net.sockets) {
                for timer in [sibling.ping, sibling.dead, sibling.stable] {
                    self.clear(timer);
                }
                sibling.closed.cancel();
                let _ = sibling.out.send(Out::Close(Some(4000)));
            }
            self.net.socket = None;
            self.net.standby = None;
            self.outbound.clear_all(&mut self.net);
        } else if self.net.socket == Some(socket) {
            self.net.socket = self.net.standby.filter(|standby| self.net.has(*standby));
            if let Some(active) = self.net.socket {
                if let Some(promoted) = self.net.meta_mut(active) {
                    promoted.slot = Slot::Active;
                    self.arm_stable(active);
                    self.outbound.retarget(socket, active, false, &mut self.net);
                    self.resend_done(active, false);
                    self.flush();
                }
                self.net.standby = None;
            }
        } else if self.net.standby == Some(socket) {
            self.net.standby = None;
        }
        let any_open = self.net.sockets.iter().any(|meta| meta.opened);
        if any_open {
            self.up = true;
            if self.mode == Mode::V3 && self.net.standby.is_none() {
                self.schedule_standby(false);
            }
        } else {
            self.up = false;
            self.outbound.clear_all(&mut self.net);
            if self.mode == Mode::V3 {
                if !self.conns.is_empty() {
                    self.arm_grace();
                }
            } else {
                let conns: Vec<String> = self.conns.keys().cloned().collect();
                for conn in conns {
                    self.leave(&conn);
                }
            }
            self.hooks.changed(false);
        }
        if !self.running {
            return;
        }
        // A v3-only relay refuses the v3 seat before `open`; retrying v2 keeps old relays usable.
        if !was_opened && meta.mode == Mode::V3 && self.fallback_v2 && !self.ever_v3 {
            self.say(&format!("relay: disconnected ({code})"));
            self.mode = Mode::V2;
            self.fallback_from_v3 = true;
            return self.connect(meta.slot);
        }
        if self.mode == Mode::V2 && self.fallback_from_v3 && was_opened && !taken_code {
            self.mode = Mode::V3;
            self.ever_v3 = false;
            self.fallback_from_v3 = false;
            return self.schedule(code);
        }
        if taken_code {
            self.taken_in_a_row += 1;
            self.say("relay: another computer took over this room; trying again later");
        } else {
            self.taken_in_a_row = 0;
            self.say(&format!("relay: disconnected ({code})"));
        }
        if self.taken_in_a_row >= TAKEN_AFTER && !self.taken {
            self.taken = true;
            self.say("relay: another computer keeps taking this room with the same key; trying again every 10 minutes");
            self.hooks.taken();
        }
        self.schedule(code);
    }

    fn schedule(&mut self, code: u16) {
        if !self.running || self.retry.is_some() {
            return;
        }
        // 1 second, doubling to 60, with a little jitter. Being replaced (4000) waits the longest, so two computers sharing a key don't
        // keep taking the room from each other.
        let base = if self.taken && code == 4000 {
            TAKEN_RETRY_MS as f64
        } else if code == 4000 {
            SLOWEST_MS
        } else {
            SLOWEST_MS.min(FIRST_MS * 2f64.powi(self.attempt as i32))
        };
        self.attempt = (self.attempt + 1).min(16);
        let wait = base.min(js::round(base * (0.75 + 0.5 * (self.random)())));
        self.retry = Some(self.later(wait as i64, Kind::Retry));
    }

    fn schedule_standby(&mut self, immediate: bool) {
        if !self.running || self.mode != Mode::V3 || self.net.standby.is_some() || self.standby_retry.is_some() || !self.sockets_for(Slot::Standby).is_empty() {
            return;
        }
        let wait = if immediate {
            0.0
        } else {
            let base = SLOWEST_MS.min(FIRST_MS * 2f64.powi(self.standby_attempt as i32));
            self.standby_attempt += 1;
            base.min(js::round(base * (0.75 + 0.5 * (self.random)())))
        };
        self.standby_retry = Some(self.later(wait as i64, Kind::StandbyRetry));
    }

    fn arm_grace(&mut self) {
        if self.grace.is_some() || self.conns.is_empty() {
            return;
        }
        self.grace = Some(self.later(V3_GRACE_MS, Kind::Grace));
    }

    // ── Messages ────────────────────────────────────────────────────────────────────────────────

    fn heard(&mut self, socket: SocketId, message: Message) {
        // Any frame, including pong, proves this transport is alive.
        let Some(meta) = self.net.meta_mut(socket) else { return };
        let dead = meta.dead.take();
        let mode = meta.mode;
        self.clear(dead);
        match message {
            Message::Text(text) => self.heard_text(socket, &text),
            Message::Binary(frame) => {
                if frame.len() > MAX_REQUEST_FRAME || frame.len() < 17 {
                    return;
                }
                let Ok(conn) = <[u8; 8]>::try_from(&frame[0..8]) else { return };
                let conn_hex = hex(&conn);
                match frame[16] {
                    0x04 => self.leave(&conn_hex),
                    0x06 => {
                        if mode == Mode::V3 {
                            self.ack(&frame, &conn_hex);
                        }
                    }
                    0x01 => self.request(socket, &frame, &conn_hex, mode == Mode::V3),
                    _ => {}
                }
            }
        }
    }

    fn heard_text(&mut self, socket: SocketId, data: &str) {
        if data == "pong" {
            let now = self.net.now;
            if let Some(sent) = self.net.meta_mut(socket).and_then(|meta| meta.ping_sent_at.take()) {
                self.record_rtt((now - sent) as f64);
            }
            return;
        }
        if !data.starts_with('{') {
            return;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(data) else { return };
        match parsed.text("type") {
            Some("github-delivery") => self.hooks.github_delivery(&parsed),
            Some("github-installations") => {
                if let Some(slug) = parsed.filled("appSlug") {
                    self.github_app_slug = slug.to_owned();
                }
                self.github_installations = parsed.list("installations").to_vec();
                self.github_loaded = true;
                self.github_tokens.clear();
                self.hooks.github_installations(&json!({"appSlug": self.github_app_slug, "installations": self.github_installations}));
            }
            _ => {
                if let Some(request) = parsed.text("requestId").map(str::to_owned)
                    && let Some(pending) = self.github_pending.remove(&request)
                {
                    self.clear(Some(pending.timer));
                    let _ = pending.reply.send(Ok(parsed));
                }
            }
        }
    }

    /// The v3 room acknowledges an answer after accepting it; keep only a replay tombstone.
    fn ack(&mut self, frame: &[u8], conn: &str) {
        if frame.len() < 21 {
            return;
        }
        let Ok(id) = <[u8; 4]>::try_from(&frame[17..21]) else { return };
        let id = u32::from_be_bytes(id);
        let now = self.net.now;
        let Some(state) = self.conns.get_mut(conn) else { return };
        let Some(Entry::Done { sent_at, body, .. }) = state.entries.get(&id) else { return };
        let (sent, length) = (*sent_at, body.len() as i64);
        state.entries.shift_remove(&id);
        Self::retire(state, id);
        self.reserved_bytes -= V3_RESULT_BYTES;
        self.cache_bytes -= length;
        if let Some(sent) = sent {
            self.record_rtt((now - sent) as f64);
        }
    }

    /// A seat that just became active sends again every answer the room has not acknowledged. The room keeps requests in memory only, so
    /// after a gap it may not ask for them again. It drops a repeat of an answer it already took, and a phone ignores an answer it no longer
    /// waits for.
    fn resend_done(&mut self, socket: SocketId, deferred_only: bool) {
        let timer = self.replay_timer.take();
        self.clear(timer);
        if self.net.meta(socket).map(|meta| meta.mode) != Some(Mode::V3) {
            return;
        }
        let mut replays = Vec::new();
        for (conn, state) in &self.conns {
            for (id, entry) in &state.entries {
                if let Entry::Done { status, body, priority, deferred, .. } = entry
                    && (!deferred_only || *deferred)
                {
                    replays.push((conn.clone(), *id, *status, body.clone(), *priority));
                }
            }
        }
        for (conn, id, status, body, priority) in replays {
            // Deduplicate against the retargeted queue before draining it. A full queue defers only missing replays; it must not evict the
            // newly promoted standby.
            let Some(bytes) = wire::unhex(&conn) else { continue };
            let accepted = self.answer(socket, &bytes, id, status, &body, priority, true);
            if let Some(Entry::Done { deferred, .. }) = self.conns.get_mut(&conn).and_then(|state| state.entries.get_mut(&id)) {
                *deferred = !accepted;
            }
            if !accepted && self.replay_timer.is_none() {
                self.replay_timer = Some(self.later(super::scheduler::OUTBOUND_PUMP_MS, Kind::Replay(socket)));
            }
        }
    }

    fn state_for(&mut self, conn: &str) -> Option<u64> {
        if let Some(state) = self.conns.get(conn) {
            return Some(state.generation);
        }
        if self.conns.len() >= MAX_CONNS {
            return None;
        }
        self.next_generation += 1;
        let generation = self.next_generation;
        self.conns.insert(
            conn.to_owned(),
            ConnState {
                generation,
                left: CancellationToken::new(),
                busy: 0,
                entries: IndexMap::new(),
                retired: HashSet::new(),
                retired_order: VecDeque::new(),
            },
        );
        Some(generation)
    }

    fn prune(&mut self, conn: &str) {
        let now = self.net.now;
        let Some(state) = self.conns.get_mut(conn) else { return };
        let old: Vec<u32> =
            state.entries.iter().filter(|(_, entry)| matches!(entry, Entry::Done { at, .. } if now - at > V3_CACHE_MS)).map(|(id, _)| *id).collect();
        for id in old {
            if let Some(Entry::Done { body, .. }) = state.entries.shift_remove(&id) {
                self.cache_bytes -= body.len() as i64;
            }
            self.reserved_bytes -= V3_RESULT_BYTES;
            Self::retire(state, id);
        }
    }

    fn prune_all(&mut self) {
        let conns: Vec<String> = self.conns.keys().cloned().collect();
        for conn in conns {
            self.prune(&conn);
        }
    }

    fn retire(state: &mut ConnState, id: u32) {
        state.retired.insert(id);
        state.retired_order.push_back(id);
        while state.retired_order.len() > V3_RETIRED_MAX {
            if let Some(old) = state.retired_order.pop_front() {
                state.retired.remove(&old);
            }
        }
    }

    fn slow(&mut self, socket: SocketId, conn: &[u8], id: u32) {
        self.answer(socket, conn, id, 429, br#"{"error":"slow_down"}"#, Priority::Interactive, false);
    }

    fn request(&mut self, socket: SocketId, frame: &[u8], conn: &str, is_v3: bool) {
        let Some(request) = wire::parse_request(frame) else { return };
        let id = request.id;
        // Only the room's active seat receives requests. It can reseat before a local close arrives.
        if is_v3
            && self.net.standby == Some(socket)
            && let Some(active) = self.net.socket
        {
            if let Some(previous) = self.net.meta_mut(active) {
                previous.closed.cancel();
                previous.closed = CancellationToken::new();
                previous.slot = Slot::Standby;
                let stable = previous.stable.take();
                self.clear(stable);
            }
            self.net.standby = Some(active);
            self.net.socket = Some(socket);
            if let Some(meta) = self.net.meta_mut(socket) {
                meta.slot = Slot::Active;
            }
            self.arm_stable(socket);
            self.outbound.retarget(active, socket, false, &mut self.net);
            self.resend_done(socket, false);
            self.flush();
        }
        if is_v3 {
            self.prune_all();
        }
        let Some(generation) = self.state_for(conn) else { return self.slow(socket, &request.conn, id) };
        self.prune(conn);
        let existing = self.conns.get_mut(conn).and_then(|state| state.entries.get_mut(&id));
        match existing {
            Some(Entry::Done { status, body, priority, .. }) => {
                let (status, body, priority) = (*status, body.clone(), *priority);
                self.answer(socket, &request.conn, id, status, &body, priority, false);
                return;
            }
            Some(Entry::Pending { socket: held, .. }) => {
                // A duplicate pending request deliberately does not call serve again, but the latest seat that observed it is the best
                // route for the eventual answer if the original is blackholed.
                *held = socket;
                return;
            }
            None => {}
        }
        let Some(state) = self.conns.get(conn) else { return };
        if state.retired.contains(&id) {
            return self.answer_replay(socket, &request.conn, id);
        }
        if state.busy >= PER_CONN || self.in_flight >= IN_ALL {
            return self.slow(socket, &request.conn, id);
        }
        if is_v3 && self.reserved_bytes + V3_RESULT_BYTES > V3_CACHE_BYTES {
            return self.slow(socket, &request.conn, id);
        }
        if is_v3 {
            self.reserved_bytes += V3_RESULT_BYTES;
        }
        let (socket_closed, buffered) = self
            .net
            .meta(socket)
            .map_or_else(|| (CancellationToken::new(), Arc::new(AtomicUsize::new(0))), |meta| (meta.closed.clone(), meta.buffered.clone()));
        let Some(state) = self.conns.get_mut(conn) else { return };
        let follow = Follow {
            closed: Closed { left: state.left.clone(), socket: socket_closed },
            commands: self.commands.clone(),
            socket,
            conn: request.conn,
            id,
            shared: self.shared.clone(),
            buffered,
        };
        state.entries.insert(id, Entry::Pending { socket, is_v3 });
        state.busy += 1;
        let gone = state.left.clone();
        self.in_flight += 1;
        let route = request.route;
        let call = Call { route, session: request.session, body: request.body, from: hex(&request.from), conn: conn.to_owned(), gone, push: follow };
        let (serve, commands, conn) = (self.serve.clone(), self.commands.clone(), conn.to_owned());
        tokio::spawn(async move {
            let result = match tokio::spawn(serve.serve(call)).await {
                Ok(result) => result,
                Err(_) => Err("the handler stopped".to_owned()),
            };
            let _ = commands.send(Command::Served { conn, id, generation, result, route, is_v3 });
        });
    }

    fn answer_replay(&mut self, socket: SocketId, conn: &[u8], id: u32) {
        self.answer(socket, conn, id, 409, br#"{"error":"replay"}"#, Priority::Interactive, false);
    }

    /// A handler finished: its answer is written, and kept for a replay on a v3 seat.
    fn served(&mut self, conn: &str, id: u32, generation: u64, result: std::result::Result<Reply, String>, route: Route, is_v3: bool) {
        let (status, body, priority) = match result {
            Ok(reply) => (if reply.status == 0 { 500 } else { reply.status }, reply.body, reply.priority),
            Err(error) => {
                self.say(&format!("relay: {error}"));
                (500, br#"{"error":"failed"}"#.to_vec(), Some("interactive".to_owned()))
            }
        };
        self.complete(conn, id, generation, status, body, priority.as_deref(), route, is_v3);
        self.in_flight -= 1;
        let Some(state) = self.conns.get_mut(conn).filter(|state| state.generation == generation) else {
            // The phone left while this ran: its record is gone already.
            return self.apply_written();
        };
        state.busy -= 1;
        if !is_v3 && state.busy == 0 {
            self.conns.shift_remove(conn);
        }
        self.apply_written();
    }

    #[allow(clippy::too_many_arguments)]
    fn complete(&mut self, conn: &str, id: u32, generation: u64, mut status: u16, mut body: Vec<u8>, mut priority: Option<&str>, route: Route, is_v3: bool) {
        let Some(state) = self.conns.get_mut(conn).filter(|state| state.generation == generation) else { return };
        let Some(Entry::Pending { socket: held, .. }) = state.entries.get(&id) else { return };
        let held = *held;
        if body.len() + 15 > MAX_MESSAGE {
            status = 413;
            body = br#"{"error":"too_large"}"#.to_vec();
            priority = Some("interactive");
        }
        let traffic = classify_outbound(route, status, body.len(), priority);
        let destination = if self.net.has(held) { Some(held) } else { self.net.socket.or(self.net.standby) };
        let Some(bytes) = wire::unhex(conn) else { return };
        if !is_v3 {
            if let Some(destination) = destination {
                self.answer(destination, &bytes, id, status, &body, traffic, false);
            }
            if let Some(state) = self.conns.get_mut(conn) {
                state.entries.shift_remove(&id);
            }
            return;
        }
        self.cache_bytes += body.len() as i64;
        let body = Arc::new(body);
        let now = self.net.now;
        if let Some(state) = self.conns.get_mut(conn) {
            state.entries.insert(id, Entry::Done { status, body: body.clone(), priority: traffic, at: now, sent_at: None, deferred: false });
        }
        self.prune(conn);
        if let Some(destination) = destination {
            self.answer(destination, &bytes, id, status, &body, traffic, false);
        }
    }

    /// Writes an answer. False when it was not taken (a phone's answer that cannot be taken ends the socket, unless it is a replay).
    #[allow(clippy::too_many_arguments)]
    fn answer(&mut self, socket: SocketId, conn: &[u8], id: u32, mut status: u16, body: &[u8], mut priority: Priority, replay: bool) -> bool {
        if !self.net.has(socket) {
            return false;
        }
        let mut bytes = wire::answer_frame(conn, id, status, body);
        if bytes.len() > MAX_MESSAGE {
            status = 413;
            bytes = wire::answer_frame(conn, id, status, br#"{"error":"too_large"}"#);
            priority = Priority::Interactive;
        }
        let conn_hex = hex(conn);
        let on_sent = Some((conn_hex.clone(), id));
        let accepted = self.enqueue(Frame { socket, conn: Some(conn_hex), id: Some(id), bytes, priority, on_sent });
        if !accepted && !replay {
            self.finish_socket(socket, 4010, false);
        }
        accepted
    }

    fn leave(&mut self, conn: &str) {
        self.outbound.drop_conn(conn, &mut self.net);
        let Some(mut state) = self.conns.shift_remove(conn) else { return };
        state.left.cancel();
        for entry in state.entries.values() {
            let done = matches!(entry, Entry::Done { .. });
            if done || matches!(entry, Entry::Pending { is_v3: true, .. }) {
                self.reserved_bytes -= V3_RESULT_BYTES;
            }
            if let Entry::Done { body, .. } = entry {
                self.cache_bytes -= body.len() as i64;
            }
        }
        state.entries.clear();
        self.hooks.gone(conn);
    }
}

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────────

/// What asking for an installation token comes to.
pub enum TokenPlan {
    /// No token can be had.
    None,
    /// One is held and still good.
    Cached(String),
    /// One was asked of the relay.
    Waiting {
        /// The answer, when it comes.
        reply: oneshot::Receiver<std::result::Result<Value, String>>,
        /// What the token is held under.
        cache_key: String,
        /// The permissions asked for.
        permissions: Value,
        /// When it was asked.
        now: i64,
    },
}

/// A `owner/repo` the way the relay knows it, or nothing.
pub fn clean_repo(text: &str) -> Option<String> {
    let repo = js::trim(text).to_lowercase();
    let part =
        |part: &str| (1..=100).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'));
    let (owner, name) = repo.split_once('/')?;
    (part(owner) && part(name)).then_some(repo)
}

impl Core {
    /// Sets the host's subscribed GitHub `owner/repo` list (up to 100) and sends or renews signed subscriptions on the relay.
    pub fn set_github_repos(&mut self, repos: &[Value]) {
        let mut clean: Vec<String> = Vec::new();
        for raw in repos {
            let Some(repo) = clean_repo(&if raw.is_null() { String::new() } else { js::string(raw) }) else { continue };
            if clean.contains(&repo) {
                continue;
            }
            clean.push(repo);
            if clean.len() >= 100 {
                break;
            }
        }
        clean.sort();
        if clean == self.github_repos {
            return;
        }
        self.github_repos = clean;
        let renew = self.github_renew.take();
        self.clear(renew);
        if let Some(socket) = self.net.socket.filter(|socket| self.net.has(*socket)) {
            self.github_subscribe(socket);
        }
    }

    /// Controls whether an unbound room (no live Botkins Agent installation binding) may attach a personal `gh` or user token proof to a
    /// subscription. Off by default; never used when the room has an active binding.
    pub fn set_github_allow_user_token_proof(&mut self, allow: bool) {
        if self.github_allow_user_token == allow {
            return;
        }
        self.github_allow_user_token = allow;
        if let Some(socket) = self.net.socket.filter(|socket| self.net.has(*socket) && !self.github_repos.is_empty()) {
            self.github_subscribe(socket);
        }
    }

    /// Seeds known bound installations (for example from saved state before the first relay sync).
    pub fn set_github_installations(&mut self, installations: Vec<Value>) {
        self.github_installations = installations;
    }

    /// The installations the relay told of last, and the slug of its App.
    pub fn github_info(&self) -> Value {
        json!({"appSlug": self.github_app_slug, "installations": self.github_installations})
    }

    /// Whether this host holds at least one live (non-suspended) Botkins Agent binding. Bindings don't expire by age.
    pub fn has_live_github_binding(&self) -> bool {
        self.github_installations.iter().any(|installation| truthy_value(installation) && !installation.truthy("suspended"))
    }

    /// The signed install address of the GitHub App.
    pub fn github_install_url(&self, app_slug: Option<&str>) -> Result<Value> {
        github::install_url(&self.key, app_slug.unwrap_or(&self.github_app_slug), self.net.now)
    }

    fn github_subscribe(&mut self, socket: SocketId) {
        if !self.net.has(socket) || !self.key.is_valid() || self.room.is_empty() {
            return;
        }
        let repos = self.github_repos.clone();
        let wants = !repos.is_empty() && self.github_allow_user_token && self.hooks.has_github_proof();
        let need_list = wants && !self.has_live_github_binding() && !self.github_loaded;
        let need_proof = wants && !self.has_live_github_binding();
        if !need_list && !need_proof {
            self.subscribe_send(socket, &repos, None);
            return;
        }
        // Before an opt-in unbound user token goes out on a freshly opened connection, the relay is asked once for the current bindings, so
        // a bound room never leaks a personal token on reconnect.
        let remote = Remote { commands: self.commands.clone(), hooks: self.hooks.clone() };
        tokio::spawn(async move {
            if need_list {
                let _ = remote.list_installations(Some(socket), 4_000).await;
            }
            let mut proof = None;
            let asked = remote.with({
                let repos = repos.clone();
                move |core| !repos.is_empty() && core.github_allow_user_token && !core.has_live_github_binding() && core.hooks.has_github_proof()
            });
            if asked.await == Some(true)
                && let Some(future) = remote.hooks.github_proof(repos.clone())
            {
                proof = future.await;
            }
            remote.with(move |core| core.subscribe_send(socket, &repos, proof)).await;
        });
    }

    fn subscribe_send(&mut self, socket: SocketId, repos: &[String], proof: Option<Value>) -> bool {
        // Never a personal user token when the room has a live Botkins Agent App binding, and never one unless the person opted in.
        let (mut token, mut repo_tokens) = (None, None);
        match &proof {
            Some(Value::String(text)) if !js::trim(text).is_empty() => token = Some(js::trim(text).to_owned()),
            Some(object @ Value::Object(_)) => {
                token = object.text("githubToken").map(js::trim).filter(|text| !text.is_empty()).map(str::to_owned);
                repo_tokens = object.object("repoTokens").map(|map| Value::Object(map.clone()));
            }
            _ => {}
        }
        if !self.net.has(socket) || !self.running {
            return false;
        }
        let now = self.net.now.div_euclid(1000);
        let exp = now + 300;
        let Some(sig) = self.key.sign(&github::subscribe(&self.room, now, exp, repos)) else { return false };
        let mut note = Map::new();
        for (name, value) in [
            ("type", json!("github-subscribe")),
            ("v", json!(1)),
            ("key", json!(self.key.public_key)),
            ("time", json!(now)),
            ("exp", json!(exp)),
            ("repos", json!(repos)),
            ("sig", json!(sig)),
        ] {
            note.insert(name.to_owned(), value);
        }
        if let Some(token) = token {
            note.insert("githubToken".into(), token.into());
        }
        if let Some(tokens) = repo_tokens {
            note.insert("repoTokens".into(), tokens);
        }
        let sent = self.net.meta(socket).is_some_and(|meta| meta.write_text(js::stringify(&Value::Object(note))));
        if !sent {
            return false;
        }
        let renew = self.github_renew.take();
        self.clear(renew);
        if !repos.is_empty() && self.running {
            // Renew before the 300 second life of the subscription ends.
            self.github_renew = Some(self.later(GITHUB_RENEW_MS, Kind::GithubRenew));
        }
        true
    }

    /// Sends a GitHub control note and waits for the relay's answer with the same `requestId`.
    pub fn github_request(&mut self, payload: Value, timeout_ms: i64, target: Option<SocketId>) -> oneshot::Receiver<std::result::Result<Value, String>> {
        let (reply, answer) = oneshot::channel();
        let socket = target.or(self.net.socket).filter(|socket| self.net.has(*socket) && self.up);
        let Some(socket) = socket else {
            let _ = reply.send(Err("Relay is not connected.".to_owned()));
            return answer;
        };
        let request = payload.text("requestId").unwrap_or_default().to_owned();
        let sent = self.net.meta(socket).is_some_and(|meta| meta.write_text(js::stringify(&payload)));
        if !sent {
            let _ = reply.send(Err("The relay socket is closed.".to_owned()));
            return answer;
        }
        let timer = self.later(timeout_ms, Kind::GithubTimeout(request.clone()));
        self.github_pending.insert(request, PendingGithub { reply, timer });
        answer
    }

    /// Asks the relay for a single-repository installation token, or hands out one held until shortly before it expires.
    pub fn github_token_plan(&mut self, repo: &str, permissions: Option<&Value>) -> TokenPlan {
        let Some(repo) = clean_repo(repo) else { return TokenPlan::None };
        if !self.key.is_valid() || self.room.is_empty() || !self.up {
            return TokenPlan::None;
        }
        let given = permissions.and_then(Value::as_object).cloned();
        let all = given.unwrap_or_else(|| json!({"issues": "write", "metadata": "read", "pull_requests": "write"}).as_object().cloned().unwrap_or_default());
        let mut entries: Vec<(String, String)> = all
            .iter()
            .filter_map(|(name, level)| level.as_str().filter(|level| matches!(*level, "read" | "write")).map(|level| (name.clone(), level.to_owned())))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let perm_key = entries.iter().map(|(name, level)| format!("{name}={level}")).collect::<Vec<_>>().join(",");
        let cache_key = format!("{repo}|{perm_key}");
        let now = self.net.now;
        // Keep a 90-second safety margin before the token expires.
        if let Some(held) = self.github_tokens.get(&cache_key).filter(|held| held.expires_at - now > 90_000) {
            return TokenPlan::Cached(held.token.clone());
        }
        let request_id = github::request_id();
        let time = now.div_euclid(1000);
        let Some(sig) = self.key.sign(&github::token(&self.room, &request_id, &repo, time, &perm_key)) else { return TokenPlan::None };
        let permissions: Map = entries.iter().map(|(name, level)| (name.clone(), Value::from(level.as_str()))).collect();
        let payload = json!({"type": "github-token", "v": 1, "requestId": request_id, "key": self.key.public_key, "time": time, "repo": repo, "permissions": Value::Object(permissions.clone()), "sig": sig});
        TokenPlan::Waiting { reply: self.github_request(payload, 15_000, None), cache_key, permissions: Value::Object(permissions), now }
    }

    /// Keeps the token the relay gave, and answers it.
    pub fn github_token_done(&mut self, cache_key: String, reply: &Value, now: i64) -> Option<String> {
        let token = reply.filled("token").map(js::trim).filter(|token| !token.is_empty())?;
        if !reply.truthy("ok") {
            return None;
        }
        let expires_at = reply.text("expiresAt").and_then(bk_base::time::parse).filter(|at| *at != 0).unwrap_or(now + 50 * 60_000);
        self.github_tokens.insert(cache_key, CachedToken { token: token.to_owned(), expires_at });
        Some(token.to_owned())
    }

    /// Drops any cached installation tokens for `repo` (or all repos when it is none).
    pub fn invalidate_github_tokens(&mut self, repo: Option<&str>) {
        match repo.filter(|repo| !repo.is_empty()) {
            None => self.github_tokens.clear(),
            Some(repo) => {
                let prefix = format!("{}|", js::trim(repo).to_lowercase());
                self.github_tokens.retain(|key, _| !key.starts_with(&prefix));
            }
        }
    }

    /// A signed note the relay answers, or nothing when the link is not ready.
    pub fn github_note(
        &mut self,
        kind: &str,
        challenge: impl FnOnce(&str, &str, i64) -> String,
        extra: Value,
        timeout_ms: i64,
        target: Option<SocketId>,
    ) -> Option<oneshot::Receiver<std::result::Result<Value, String>>> {
        if !self.key.is_valid() || self.room.is_empty() || !self.up {
            return None;
        }
        let request_id = github::request_id();
        let time = self.net.now.div_euclid(1000);
        let sig = self.key.sign(&challenge(&self.room, &request_id, time))?;
        let mut note = Map::new();
        for (name, value) in
            [("type", json!(kind)), ("v", json!(1)), ("requestId", json!(request_id)), ("key", json!(self.key.public_key)), ("time", json!(time))]
        {
            note.insert(name.to_owned(), value);
        }
        for (name, value) in extra.as_object().into_iter().flatten() {
            note.insert(name.clone(), value.clone());
        }
        note.insert("sig".into(), sig.into());
        Some(self.github_request(Value::Object(note), timeout_ms, target))
    }

    /// Keeps the installations the relay listed.
    pub fn github_listed(&mut self, reply: &Value) -> Value {
        if reply.truthy("ok") {
            if let Some(slug) = reply.filled("appSlug") {
                self.github_app_slug = slug.to_owned();
            }
            self.github_installations = reply.list("installations").to_vec();
            self.github_loaded = true;
            self.hooks.github_installations(&self.github_info());
        }
        json!({"ok": reply.truthy("ok"), "appSlug": self.github_app_slug, "installations": self.github_installations})
    }

    /// Keeps the installations the relay answered after an unbinding.
    pub fn github_unbound(&mut self, reply: &Value) {
        self.github_installations = reply.list("installations").to_vec();
        self.github_loaded = true;
        self.github_tokens.clear();
        self.hooks.github_installations(&self.github_info());
    }

    /// Whether the key is whole and the link is up.
    pub fn ready_for_github(&self) -> bool {
        self.key.is_valid() && !self.room.is_empty() && self.up
    }

    /// The socket the active seat holds.
    pub fn active_socket(&self) -> Option<SocketId> {
        self.net.socket
    }

    /// The clock the link was last told.
    pub fn now(&self) -> i64 {
        now_of(self)
    }

    /// The slug of the GitHub App the relay told of, or the default one.
    pub fn github_slug(&self) -> &str {
        &self.github_app_slug
    }

    /// How many installations are known.
    pub fn github_installation_count(&self) -> usize {
        self.github_installations.len()
    }
}

fn truthy_value(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Runs things against the link from outside it.
#[derive(Clone)]
pub struct Remote {
    pub(crate) commands: UnboundedSender<Command>,
    pub(crate) hooks: Arc<dyn Hooks>,
}

impl Remote {
    /// Runs `job` against the link and answers what it returned, or nothing when the link has stopped.
    pub async fn with<R: Send + 'static>(&self, job: impl FnOnce(&mut Core) -> R + Send + 'static) -> Option<R> {
        let (reply, answer) = oneshot::channel();
        self.commands.send(Command::Run(Box::new(move |core| drop(reply.send(job(core)))))).ok()?;
        answer.await.ok()
    }

    /// Fetches the room's bound GitHub App installations from the relay.
    pub async fn list_installations(&self, target: Option<SocketId>, timeout_ms: i64) -> Option<Value> {
        let waiting = self.with(move |core| core.github_note("github-installations-list", github::installations, json!({}), timeout_ms, target)).await?;
        let Some(answer) = waiting else {
            return self.with(|core| json!({"ok": false, "appSlug": core.github_slug(), "installations": core.github_installations})).await;
        };
        let reply = answer.await.ok()?.ok()?;
        self.with(move |core| core.github_listed(&reply)).await
    }
}
