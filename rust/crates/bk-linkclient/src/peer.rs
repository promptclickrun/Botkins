//! The seam for the optional WebRTC path (`peer.ts`).
//!
//! While a relay session carries the link, a computer that says "peer-v1" may be reached over a
//! WebRTC data channel as well, which is faster and spares the relay. The client decides when to try,
//! when to give up and how long to wait before trying again; the WebRTC itself is not part of this
//! crate. Whoever wires it in supplies a [`PeerConnector`]: it runs the signaling the client hands it
//! and answers with an open [`PeerChannel`]. Without one, the client never tries.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::error::Failure;
use crate::relay::{RelayHost, parse_relay_host};
use crate::wire::{BoxFut, PartSink, Response};

/// What a computer lists in its capabilities when it can answer over a peer channel.
pub const PEER_CAPABILITY: &str = "peer-v1";

/// How the link currently reaches the computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkTransport {
    Direct,
    Peer,
    Relay,
}

impl LinkTransport {
    pub fn name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Peer => "peer",
            Self::Relay => "relay",
        }
    }
}

/// Where the optional peer path stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeerState {
    Idle,
    Connecting,
    Open,
    Failed,
}

/// Why a request over the channel did not complete.
pub struct PeerTransportError {
    /// Nothing had gone out yet, so the request may be sent another way.
    pub before_send: bool,
    /// For a follow refused before it went out: resolves when what was ahead of it is done.
    pub drained: Option<BoxFut<'static, ()>>,
}

/// Why a channel could not be opened.
#[derive(Clone, Debug, PartialEq)]
pub enum PeerFailure {
    /// The computer or this device has peer turned off: don't try again soon.
    Disabled,
    /// It did not work this time.
    Failed(String),
    /// The attempt was cancelled.
    Cancelled,
}

/// An open channel to the computer.
#[async_trait]
pub trait PeerChannel: Send + Sync {
    fn is_open(&self) -> bool;
    /// Whether requests are in flight on it.
    fn has_active_calls(&self) -> bool;
    /// Sends a sealed request and reads the answer. `on_part` receives a follow's pushed parts.
    async fn request(&self, session_id: &str, wire: &[u8], cancel: &CancellationToken, on_part: Option<PartSink>) -> Result<Response, PeerTransportError>;
    fn close(&self, reason: &str, force: bool);
    /// Calls `listener` once when the channel closes; the returned function stops that.
    fn on_close(&self, listener: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send + Sync>;
}

/// The calls a channel is negotiated with. They ride the session's base transport, never the channel.
#[async_trait]
pub trait PeerSignaling: Send + Sync {
    async fn config(&self, cancel: &CancellationToken) -> Result<Value, Failure>;
    async fn offer(&self, input: Value, cancel: &CancellationToken) -> Result<Value, Failure>;
    async fn candidate(&self, input: Value, cancel: &CancellationToken) -> Result<Value, Failure>;
    async fn close(&self, input: Value) -> Result<Value, Failure>;
}

/// Opens channels.
#[async_trait]
pub trait PeerConnector: Send + Sync {
    /// Negotiates a channel with the computer behind `relay_host` (the lower-case host of the relay
    /// entry the session runs on) and answers when it is open.
    async fn connect(&self, relay_host: &str, signaling: Arc<dyn PeerSignaling>, cancel: &CancellationToken) -> Result<Arc<dyn PeerChannel>, PeerFailure>;
}

/// What the client needs to try the peer path.
#[derive(Clone)]
pub struct PeerOptions {
    /// Turn it on or off (default on when there is a connector).
    pub enabled: bool,
    pub connector: Option<Arc<dyn PeerConnector>>,
    /// The first wait before trying again after a failure (default 15 s).
    pub retry_ms: Option<u64>,
    /// The longest wait (default 30 min).
    pub max_retry_ms: Option<u64>,
    /// Told each time the state changes.
    pub on_state: Option<Arc<dyn Fn(PeerState) + Send + Sync>>,
}

impl Default for PeerOptions {
    fn default() -> Self {
        Self { enabled: true, connector: None, retry_ms: None, max_retry_ms: None, on_state: None }
    }
}

/// The relay's host (lower case) of a relay entry.
pub fn relay_host_of(entry: &str) -> String {
    parse_relay_host(entry).map(|RelayHost { host, .. }| host.to_lowercase()).unwrap_or_default()
}
