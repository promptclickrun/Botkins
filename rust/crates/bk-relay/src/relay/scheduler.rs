//! The order frames leave in: four classes of traffic, each with its own limit on what may wait in the socket, and a guard so a long
//! screen stream never starves a bulk transfer.
//!
//! Follows `classifyOutbound`, `computeRelayPressure` and `OutboundScheduler` in mobile/link-host/relay.mjs.

use std::collections::VecDeque;

use bk_base::js;

use super::wire::{MAX_MESSAGE, Route};

/// A timer's number.
pub type TimerId = u64;
/// A socket's number.
pub type SocketId = u64;

/// How long the pump waits before it tries again.
pub const OUTBOUND_PUMP_MS: i64 = 20;
/// A bulk frame that waited this long gets a turn before the screen.
pub const BULK_AGE_MS: i64 = 1500;
/// A body this large, with no class named, is bulk.
pub const BULK_AUTO_BYTES: usize = 64 * 1024;
/// What may wait in the socket for each class (interactive, stream, screen, bulk), and what a paused class waits to drain to.
pub const WATER: [usize; 4] = [2 * 1024 * 1024, 256 * 1024, 192 * 1024, 128 * 1024];
/// What a paused class waits to drain to before it sends again.
pub const LOW_WATER: usize = 64 * 1024;
const MAX_FRAMES: usize = 256;

/// What a frame is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    /// Commands and errors.
    Interactive,
    /// Follow parts.
    Stream,
    /// A screen.
    Screen,
    /// Large bodies.
    Bulk,
}

impl Priority {
    /// The class's rank: 0 goes first.
    pub fn rank(self) -> usize {
        self as usize
    }

    /// The class named, or nothing for a name that is none.
    pub fn named(name: &str) -> Option<Self> {
        Some(match name {
            "interactive" => Self::Interactive,
            "stream" => Self::Stream,
            "screen" => Self::Screen,
            "bulk" => Self::Bulk,
            _ => return None,
        })
    }

    /// The class's name.
    pub fn name(self) -> &'static str {
        ["interactive", "stream", "screen", "bulk"][self.rank()]
    }
}

/// Resolves an outbound frame's traffic class. Commands and errors stay interactive; large unclassified bodies default to bulk.
pub fn classify_outbound(route: Route, status: u16, body_len: usize, priority: Option<&str>) -> Priority {
    if let Some(named) = priority.and_then(Priority::named) {
        return named;
    }
    if status >= 400 || route != Route::Rpc {
        return Priority::Interactive;
    }
    if body_len >= BULK_AUTO_BYTES { Priority::Bulk } else { Priority::Interactive }
}

/// How hard the transport is pressed.
#[derive(Clone, Debug, PartialEq)]
pub struct Pressure {
    /// 0 to 1.
    pub level: f64,
    /// What waits in the socket.
    pub buffered_bytes: usize,
    /// What waits in the queue.
    pub queued_bytes: usize,
    /// The round trip, in milliseconds, when it is known.
    pub rtt_ms: Option<i64>,
    /// Whether anything waits.
    pub congested: bool,
}

/// Normalized 0..1 transport pressure from socket buffer, outbound queue depth and measured round trip.
pub fn compute_pressure(buffered_bytes: usize, queued_bytes: usize, rtt_ms: Option<f64>) -> Pressure {
    let mut level: f64 = 0.0;
    if buffered_bytes >= 512 * 1024 {
        level = level.max(1.0);
    } else if buffered_bytes >= 256 * 1024 {
        level = level.max(0.65);
    } else if buffered_bytes >= 64 * 1024 {
        level = level.max(0.35);
    }
    if queued_bytes > 0 {
        level = level.max((0.35 + (queued_bytes as f64 / (512.0 * 1024.0)) * 0.65).min(1.0));
    }
    let rtt = rtt_ms.filter(|rtt| rtt.is_finite());
    if let Some(rtt) = rtt.filter(|rtt| *rtt > 150.0) {
        level = if rtt >= 700.0 { level.max(1.0) } else { level.max((((rtt - 150.0) / 550.0) * 0.95).min(1.0)) };
    }
    Pressure {
        level: level.clamp(0.0, 1.0),
        buffered_bytes,
        queued_bytes,
        rtt_ms: rtt.map(|rtt| js::round(rtt) as i64),
        congested: buffered_bytes >= WATER[3] || queued_bytes > 0,
    }
}

/// What the scheduler needs of the link it works for.
pub trait Env {
    /// Whether the socket is open.
    fn is_open(&self, socket: SocketId) -> bool;
    /// The socket a frame for `socket` goes to now, if any.
    fn resolve(&self, socket: SocketId) -> Option<SocketId>;
    /// Writes the frame. False when it could not be.
    fn send(&mut self, socket: SocketId, bytes: &[u8]) -> bool;
    /// What waits in the socket.
    fn buffered(&self, socket: SocketId) -> usize;
    /// Starts the pump's timer.
    fn later(&mut self, ms: i64) -> TimerId;
    /// Stops a timer.
    fn clear(&mut self, timer: TimerId);
    /// Now, in milliseconds.
    fn now(&self) -> i64;
}

/// Which answer a frame is, to note when it was written.
pub type Sent = (String, u32);

struct Queued {
    socket: SocketId,
    conn: Option<String>,
    id: Option<u32>,
    bytes: Vec<u8>,
    enqueued_at: i64,
    on_sent: Option<Sent>,
}

/// What to send, to whom, and how.
pub struct Frame {
    /// The socket it was meant for.
    pub socket: SocketId,
    /// The phone it is for (hex), when it is one.
    pub conn: Option<String>,
    /// The request's number, when it answers one.
    pub id: Option<u32>,
    /// The bytes.
    pub bytes: Vec<u8>,
    /// The class.
    pub priority: Priority,
    /// What to note when it was written.
    pub on_sent: Option<Sent>,
}

/// Priority outbound frame scheduler with per-class socket backpressure and bulk starvation protection. Commands are never dropped;
/// frames only drop when their peer disconnects or the link stops.
#[derive(Default)]
pub struct Scheduler {
    buckets: [VecDeque<Queued>; 4],
    paused: [bool; 4],
    /// What waits in the queue.
    pub queued_bytes: usize,
    /// How many frames wait in the queue.
    pub queued_frames: usize,
    pump: Option<TimerId>,
    /// Answers written since the last look, and when.
    pub written: Vec<(Sent, i64)>,
}

impl Scheduler {
    /// Whether a frame of this class may be written now. A class over its limit waits until the socket has drained to the low mark.
    pub fn can_send(&mut self, rank: usize, socket: SocketId, env: &dyn Env) -> bool {
        if !env.is_open(socket) {
            return false;
        }
        let buffered = env.buffered(socket);
        if self.paused[rank] {
            if buffered > LOW_WATER {
                return false;
            }
            self.paused[rank] = false;
        }
        if buffered >= WATER[rank] {
            self.paused[rank] = true;
            return false;
        }
        true
    }

    /// Whether a class ahead of `rank` has a frame waiting.
    pub fn has_higher_queued(&self, rank: usize) -> bool {
        self.buckets[..rank].iter().any(|bucket| !bucket.is_empty())
    }

    /// Enqueues a frame or sends it immediately when its class has headroom and no higher-priority work waits.
    pub fn enqueue(&mut self, frame: Frame, env: &mut dyn Env) -> bool {
        let rank = frame.priority.rank();
        let Some(target) = env.resolve(frame.socket).filter(|target| env.is_open(*target)) else { return false };
        // Deduplicate replays of the same answer already sitting in the queue.
        if let (Some(conn), Some(id)) = (&frame.conn, frame.id) {
            for bucket in &mut self.buckets {
                if let Some(existing) = bucket.iter_mut().find(|item| item.conn.as_ref() == Some(conn) && item.id == Some(id)) {
                    existing.socket = target;
                    return true;
                }
            }
        }
        if !self.has_higher_queued(rank) && self.buckets[rank].is_empty() && self.can_send(rank, target, env) {
            return self.write(target, &frame.bytes, rank, frame.on_sent, env);
        }
        if self.queued_frames >= MAX_FRAMES || self.queued_bytes + frame.bytes.len() > 3 * MAX_MESSAGE {
            return false;
        }
        self.queued_bytes += frame.bytes.len();
        self.queued_frames += 1;
        self.buckets[rank].push_back(Queued {
            socket: target,
            conn: frame.conn,
            id: frame.id,
            bytes: frame.bytes,
            enqueued_at: env.now(),
            on_sent: frame.on_sent,
        });
        self.schedule_pump(env);
        true
    }

    fn write(&mut self, socket: SocketId, bytes: &[u8], rank: usize, on_sent: Option<Sent>, env: &mut dyn Env) -> bool {
        let ok = env.send(socket, bytes);
        if ok {
            if env.buffered(socket) >= WATER[rank] {
                self.paused[rank] = true;
            }
            if let Some(sent) = on_sent {
                self.written.push((sent, env.now()));
            }
        }
        ok
    }

    fn schedule_pump(&mut self, env: &mut dyn Env) {
        if self.pump.is_some() || self.queued_frames == 0 {
            return;
        }
        self.pump = Some(env.later(OUTBOUND_PUMP_MS));
    }

    /// The pump's timer fired.
    pub fn pumped(&mut self, env: &mut dyn Env) {
        self.pump = None;
        self.flush(env);
    }

    fn pick_next(&self, now: i64) -> Option<usize> {
        if !self.buckets[0].is_empty() {
            return Some(0);
        }
        if !self.buckets[1].is_empty() {
            return Some(1);
        }
        let (screen, bulk) = (&self.buckets[2], &self.buckets[3]);
        // Prevent bulk starvation under continuous screen streaming without ever preempting interactive or live stream frames.
        if bulk.front().is_some_and(|head| now - head.enqueued_at >= BULK_AGE_MS) && !screen.is_empty() {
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

    /// Writes what can be written, in order of class.
    pub fn flush(&mut self, env: &mut dyn Env) {
        while self.queued_frames > 0 {
            let Some(first) = self.pick_next(env.now()) else { break };
            // When aged bulk wins over screen, hold screen until bulk gets a turn so continuous frames cannot pin the buffer.
            let order: &[usize] = if first == 3 { &[3] } else { &[0, 1, 2, 3] };
            let mut sent = false;
            for &rank in order {
                let Some(head) = self.buckets[rank].front() else { continue };
                let target = env.resolve(head.socket).filter(|target| env.is_open(*target));
                let Some(target) = target else {
                    if let Some(head) = self.buckets[rank].pop_front() {
                        self.queued_bytes -= head.bytes.len();
                        self.queued_frames -= 1;
                    }
                    sent = true;
                    break;
                };
                if !self.can_send(rank, target, env) {
                    continue;
                }
                let Some(head) = self.buckets[rank].pop_front() else { continue };
                self.queued_bytes -= head.bytes.len();
                self.queued_frames -= 1;
                self.write(target, &head.bytes, rank, head.on_sent, env);
                sent = true;
                break;
            }
            if !sent {
                break;
            }
        }
        if self.queued_frames > 0 {
            self.schedule_pump(env);
        }
    }

    /// Moves queued frames from a dropped socket onto a promoted standby socket.
    pub fn retarget(&mut self, from: SocketId, to: SocketId, should_flush: bool, env: &mut dyn Env) {
        if !env.is_open(to) {
            return;
        }
        for bucket in &mut self.buckets {
            for item in bucket.iter_mut().filter(|item| item.socket == from) {
                item.socket = to;
            }
        }
        if should_flush && self.queued_frames > 0 {
            self.flush(env);
        }
    }

    /// Drops queued frames for a phone socket that disconnected.
    pub fn drop_conn(&mut self, conn: &str, env: &mut dyn Env) {
        for bucket in &mut self.buckets {
            let mut kept = VecDeque::with_capacity(bucket.len());
            for item in bucket.drain(..) {
                if item.conn.as_deref() == Some(conn) {
                    self.queued_bytes -= item.bytes.len();
                    self.queued_frames -= 1;
                } else {
                    kept.push_back(item);
                }
            }
            *bucket = kept;
        }
        if self.queued_frames == 0
            && let Some(timer) = self.pump.take()
        {
            env.clear(timer);
        }
    }

    /// Forgets everything that waits, and stops the pump.
    pub fn clear_all(&mut self, env: &mut dyn Env) {
        if let Some(timer) = self.pump.take() {
            env.clear(timer);
        }
        for bucket in &mut self.buckets {
            bucket.clear();
        }
        self.paused = [false; 4];
        self.queued_bytes = 0;
        self.queued_frames = 0;
    }

    /// How many frames wait in each class (interactive, stream, screen, bulk).
    pub fn waiting(&self) -> [usize; 4] {
        [self.buckets[0].len(), self.buckets[1].len(), self.buckets[2].len(), self.buckets[3].len()]
    }
}
