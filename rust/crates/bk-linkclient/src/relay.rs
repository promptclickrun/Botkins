//! Relay addresses, request priorities and how fast a transfer goes (`relay.ts`, without the socket).
//!
//! A relay address is one more entry in the saved host list: `relay!<room>@<authority>`. The socket
//! that carries such requests is in [`crate::socket`].

use crate::pairing::is_key_text;

/// A parsed `relay!<room>@<authority>` entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayHost {
    /// The entry as saved.
    pub entry: String,
    pub room: String,
    /// The relay's address: host, and port when it has one.
    pub authority: String,
    pub host: String,
    /// The socket to open: `wss://<authority>/v1/room/<room>` (`ws://` only for loopback).
    pub url: String,
}

/// Reads a `relay!<room>@<authority>` entry. Nothing when it is not one, or is malformed.
pub fn parse_relay_host(entry: &str) -> Option<RelayHost> {
    let rest = entry.strip_prefix("relay!")?;
    let (room, authority) = rest.split_once('@')?;
    if !is_key_text(room) || authority.is_empty() || authority.chars().any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')) {
        return None;
    }
    let (host, port) = if let Some(after) = authority.strip_prefix("[::1]") {
        ("[::1]", after.strip_prefix(':'))
    } else if let Some((host, port)) = authority.split_once(':') {
        (host, Some(port))
    } else {
        (authority, None)
    };
    if authority.starts_with("[::1]") && !(authority == "[::1]" || port.is_some()) {
        return None;
    }
    if host != "[::1]" {
        let bytes = host.as_bytes();
        let edge = |b: u8| b.is_ascii_alphanumeric();
        let inside = |b: &u8| b.is_ascii_alphanumeric() || *b == b'.' || *b == b'-';
        if bytes.is_empty() || !edge(bytes[0]) || !edge(bytes[bytes.len() - 1]) || !bytes.iter().all(inside) || host.contains("..") {
            return None;
        }
    }
    if let Some(port) = port {
        if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let number: u32 = port.parse().ok()?;
        if !(1..=65535).contains(&number) {
            return None;
        }
    }
    let loopback = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") || host == "[::1]";
    Some(RelayHost {
        entry: entry.to_owned(),
        room: room.to_owned(),
        authority: authority.to_owned(),
        host: host.to_owned(),
        url: format!("{}{authority}/v1/room/{room}", if loopback { "ws://" } else { "wss://" }),
    })
}

/// Whether an address is a relay entry.
pub fn is_relay_host(entry: &str) -> bool {
    parse_relay_host(entry).is_some()
}

/// The saved entry for a room on a relay.
pub fn make_relay_host(room: &str, authority: &str) -> String {
    format!("relay!{room}@{authority}")
}

/// How urgent a request to the computer is, which decides what goes first on a busy relay socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    Interactive,
    Stream,
    Screen,
    Bulk,
}

impl Priority {
    pub fn rank(self) -> usize {
        match self {
            Self::Interactive => 0,
            Self::Stream => 1,
            Self::Screen => 2,
            Self::Bulk => 3,
        }
    }
    pub fn name(self) -> &'static str {
        ["interactive", "stream", "screen", "bulk"][self.rank()]
    }
}

/// Unlabelled bodies above this size are scheduled as bulk, so a large upload never starves a command.
pub const BULK_BODY_BYTES: usize = 32 * 1024;

/// Classifies a request: by an explicit hint, by route, by whether it follows, or by its size.
pub fn classify_request_priority(route: &str, body_bytes: usize, has_on_part: bool, hint: Option<&str>) -> Priority {
    match hint.map(str::to_lowercase).as_deref() {
        Some("interactive") => return Priority::Interactive,
        Some("stream") => return Priority::Stream,
        Some("screen") => return Priority::Screen,
        Some("bulk") => return Priority::Bulk,
        _ => {}
    }
    if route != "rpc" {
        Priority::Interactive
    } else if has_on_part {
        Priority::Stream
    } else if body_bytes > BULK_BODY_BYTES {
        Priority::Bulk
    } else {
        Priority::Interactive
    }
}

/// How busy a relay socket is, 0 to 1, and why.
#[derive(Clone, Debug, PartialEq)]
pub struct Pressure {
    pub level: f64,
    pub buffered_bytes: f64,
    pub queued_bytes: f64,
    pub queued_frames: f64,
    pub bulk_in_flight: f64,
    pub rtt_ms: Option<f64>,
    pub congested: bool,
}

/// What a socket may hold unsent before more of a kind of request waits.
pub const WATER_BULK: f64 = 128.0 * 1024.0;

/// A normalised 0..1 pressure snapshot for a relay socket (`computeRelayPressure`).
pub fn compute_pressure(buffered: f64, queued_bytes: f64, queued_frames: f64, bulk_in_flight: f64, rtt_ms: Option<f64>) -> Pressure {
    let buffered_bytes = buffered.max(0.0);
    let queued_bytes = queued_bytes.max(0.0);
    let queued_frames = queued_frames.max(0.0);
    let bulk_in_flight = bulk_in_flight.max(0.0);
    let rtt = rtt_ms.filter(|rtt| rtt.is_finite());
    let mut level: f64 = 0.0;
    if buffered_bytes >= 512.0 * 1024.0 {
        level = level.max(1.0);
    } else if buffered_bytes >= 256.0 * 1024.0 {
        level = level.max(0.65);
    } else if buffered_bytes >= 64.0 * 1024.0 {
        level = level.max(0.35);
    }
    if queued_bytes > 0.0 {
        level = level.max((0.35 + (queued_bytes / (512.0 * 1024.0)) * 0.65).min(1.0));
    }
    if bulk_in_flight > 0.0 {
        level = level.max(0.3);
    }
    if let Some(rtt) = rtt
        && rtt > 150.0
    {
        if rtt >= 700.0 {
            level = level.max(1.0);
        } else {
            level = level.max((((rtt - 150.0) / 550.0) * 0.95).min(1.0));
        }
    }
    Pressure {
        level: level.clamp(0.0, 1.0),
        buffered_bytes,
        queued_bytes,
        queued_frames,
        bulk_in_flight,
        rtt_ms: rtt.map(js_round),
        congested: buffered_bytes >= WATER_BULK || queued_bytes > 0.0,
    }
}

/// `Math.round`: halves go up.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// Which way a transfer goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Upload,
    Download,
}

/// The route a transfer takes, as far as its sizes are concerned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    Direct,
    Relay,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChunkBounds {
    pub min: usize,
    pub initial: usize,
    pub max: usize,
}

/// Default raw-byte chunk bounds per route and direction (before base64 expansion).
pub fn transfer_chunk_bounds(way: Way, direction: Direction) -> ChunkBounds {
    const K: usize = 1024;
    match (way, direction) {
        (Way::Relay, Direction::Upload) => ChunkBounds { min: 64 * K, initial: 192 * K, max: 384 * K },
        (Way::Relay, Direction::Download) => ChunkBounds { min: 64 * K, initial: 128 * K, max: 256 * K },
        (Way::Direct, Direction::Upload) => ChunkBounds { min: 192 * K, initial: 768 * K, max: 2 * 1024 * K },
        (Way::Direct, Direction::Download) => ChunkBounds { min: 128 * K, initial: 256 * K, max: 512 * K },
    }
}

/// The next raw chunk size from the last chunk's round trip and the transport's pressure (0..1).
/// A healthy link steps up gently; a slow or congested one shrinks quickly so commands can interleave.
pub fn next_transfer_chunk_bytes(current: Option<usize>, way: Way, direction: Direction, rtt_ms: Option<f64>, pressure: f64, cap: Option<usize>) -> usize {
    let bounds = transfer_chunk_bounds(way, direction);
    let max = cap.map_or(bounds.max, |cap| cap.min(bounds.max).max(bounds.min));
    let pressure = if pressure.is_finite() { pressure.clamp(0.0, 1.0) } else { 0.0 };
    let size = current.unwrap_or_else(|| bounds.initial.min(max)) as f64;
    let size = if pressure >= 0.65 || rtt_ms.is_some_and(|rtt| rtt >= 900.0) {
        js_round(size * 0.5)
    } else if pressure >= 0.35 || rtt_ms.is_some_and(|rtt| rtt >= 450.0) {
        js_round(size * 0.75)
    } else if pressure < 0.2 && rtt_ms.is_some_and(|rtt| rtt <= 220.0) {
        js_round(size * 1.25)
    } else {
        size
    };
    let step = 16.0 * 1024.0;
    let aligned = js_round(size / step) * step;
    let aligned = if aligned == 0.0 { bounds.min as f64 } else { aligned };
    (aligned.min(max as f64).max(bounds.min as f64)) as usize
}

/// A breathing pause (ms) between chunks under pressure, so commands and live text get turns.
pub fn transfer_yield_ms(way: Way, rtt_ms: f64, pressure: f64) -> u64 {
    let clamped = if pressure.is_finite() { pressure.clamp(0.0, 1.0) } else { 0.0 };
    if clamped < 0.3 && rtt_ms < 450.0 {
        return 0;
    }
    let relay = way == Way::Relay;
    let from_pressure = if clamped >= 0.3 { js_round(((clamped - 0.3) / 0.7) * if relay { 180.0 } else { 80.0 }) } else { 0.0 };
    let from_rtt = if rtt_ms >= 450.0 { (if relay { 200.0_f64 } else { 100.0 }).min(js_round((rtt_ms - 350.0) * 0.2)) } else { 0.0 };
    from_pressure.max(from_rtt) as u64
}
