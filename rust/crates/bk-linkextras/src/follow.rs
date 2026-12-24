//! The direct follow of the link's HTTP: a call that asks with `x-botkins-stream: frames-v1` is answered as a
//! stream of frames, and the guard that closes a stream whose phone stopped reading. It follows
//! `mobile/link-host/http.mjs` (`streamFrame`, `streamPush`, the public `hello`); the listener itself is
//! `bk-link`'s.
//!
//! Frame: `[kind u8][length u32 BE][bytes]`. Kind 7 is one sealed follow part, the same bytes the relay
//! carries; kind 2 is the call's answer, `[status u16 BE][sealed answer]`, and ends the stream.

use bk_base::{Map, Value};

/// A call that asks with this header may be answered as a stream of frames.
pub const STREAM_HEADER: &str = "x-botkins-stream";
/// The header's value.
pub const STREAM_FORMAT: &str = "frames-v1";
/// The content type of a stream.
pub const STREAM_TYPE: &str = "application/x-botkins-frames";
/// A frame that carries one sealed follow part.
pub const STREAM_PART: u8 = 0x07;
/// The frame that carries the call's answer and ends the stream.
pub const STREAM_END: u8 = 0x02;
/// A stream with more than this buffered is closed. The phone opens a new follow from what it already has.
pub const STREAM_MAX_BUFFERED: usize = 4 * 1024 * 1024;
/// A stream that hasn't drained for this long is closed (milliseconds).
pub const STREAM_STUCK_MS: i64 = 30_000;
/// How long a pressure reading lingers after the socket was last full (milliseconds).
pub const PRESSURE_DECAY_MS: i64 = 3_000;
/// A sealed call may carry a file part (4 MB, as base64 and sealed); the pairing steps are tiny.
pub const MAX_RPC_BODY: usize = 6 * 1024 * 1024;
/// The most a pairing step may send.
pub const MAX_BODY: usize = 64 * 1024;
/// The most a team-work profile call may send.
pub const MAX_TEAMWORK_BODY: usize = 512 * 1024;
/// Connections one address may hold open.
pub const MAX_PER_ADDRESS: usize = 24;

/// One frame of a direct follow's stream.
pub fn stream_frame(kind: u8, bytes: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(5 + bytes.len());
    frame.push(kind);
    frame.extend_from_slice(&u32::try_from(bytes.len()).unwrap_or(u32::MAX).to_be_bytes());
    frame.extend_from_slice(bytes);
    frame
}

/// The last frame of a stream: the call's answer with its status.
pub fn answer_frame(status: u16, body: &[u8]) -> Vec<u8> {
    let mut inner = status.to_be_bytes().to_vec();
    inner.extend_from_slice(body);
    stream_frame(STREAM_END, &inner)
}

/// What the socket of a stream looks like now.
#[derive(Clone, Copy, Debug, Default)]
pub struct Socket {
    /// The connection is closed.
    pub destroyed: bool,
    /// The socket's buffer is full and waits to drain.
    pub need_drain: bool,
    /// Bytes written and not yet sent.
    pub buffered: usize,
}

/// What to do with a stream after looking at its socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Verdict {
    /// Whether a part may be written now. A slow reader skips the in-between text and steps: parts are never
    /// queued for it, since each push reads the newest state.
    pub ready: bool,
    /// Close the connection.
    pub destroy: bool,
}

/// The guard of one stream: how long it has been unable to drain, and when it last was full.
#[derive(Debug, Default)]
pub struct FollowGuard {
    stuck_since: Option<i64>,
    last_backpressure_at: i64,
}

impl FollowGuard {
    /// Whether a part may be written now (`ready` of the JavaScript's stream), at `now` milliseconds.
    pub fn ready(&mut self, now: i64, socket: Socket) -> Verdict {
        if socket.destroyed {
            return Verdict { ready: false, destroy: false };
        }
        if !socket.need_drain {
            self.stuck_since = None;
            return Verdict { ready: true, destroy: false };
        }
        let since = *self.stuck_since.get_or_insert(now);
        self.last_backpressure_at = now;
        Verdict { ready: false, destroy: socket.buffered > STREAM_MAX_BUFFERED || now - since >= STREAM_STUCK_MS }
    }

    /// How full the stream is, from 0 to 1: what the sender uses to send less often (`pressure`).
    pub fn pressure(&mut self, now: i64, socket: Socket) -> f64 {
        if socket.destroyed {
            return 1.0;
        }
        let mut level: f64 = 0.0;
        if socket.need_drain || socket.buffered >= 256 * 1024 {
            self.last_backpressure_at = now;
            level = level.max(0.85);
        } else if socket.buffered >= 64 * 1024 {
            level = level.max(0.5);
        } else if socket.buffered >= 16 * 1024 {
            level = level.max(0.25);
        }
        if let Some(since) = self.stuck_since {
            level = level.max(1f64.min(0.6 + (now - since) as f64 / 2000.0));
        }
        if self.last_backpressure_at > 0 {
            let age = now - self.last_backpressure_at;
            if age < PRESSURE_DECAY_MS {
                level = level.max(0.5 * (1.0 - age as f64 / PRESSURE_DECAY_MS as f64));
            }
        }
        level.clamp(0.0, 1.0)
    }

    /// A part was written. `wrote_all` is what the write answered (false: the socket is full); `socket` is how it
    /// looks afterwards. Answers whether to close the connection.
    pub fn sent(&mut self, now: i64, wrote_all: bool, socket: Socket) -> bool {
        if socket.destroyed {
            return false;
        }
        if !wrote_all || socket.need_drain {
            self.last_backpressure_at = now;
        }
        socket.buffered > STREAM_MAX_BUFFERED
    }
}

/// What `GET hello` answers anyone near: the computer's hello with whether pairing is open now, and the
/// invite only while one is live. `pairing_until` and `join_until` are the times the snapshot was made with.
pub fn public_hello(hello: &Value, pairing_until: i64, join_until: i64, now: i64) -> Value {
    let mut out: Map = hello.as_object().cloned().unwrap_or_default();
    out.insert("pairing".into(), (pairing_until > now).into());
    if join_until <= now {
        out.shift_remove("join");
    }
    Value::Object(out)
}
