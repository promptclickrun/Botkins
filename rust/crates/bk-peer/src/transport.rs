//! What a peer needs from a WebRTC stack, as small traits, so the rules of a peer (binding, limits,
//! framing, timers) are the same whatever carries the bytes and can be tested without a network.
//! [`crate::rtc`] has the implementation on `webrtc`.

use std::{future::Future, pin::Pin, sync::Arc};

use tokio::sync::mpsc;

use crate::{
    ice::{IcePolicy, IceServer},
    signal::Candidate,
};

/// A future that may be handed to another task.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// The servers and policy one connection is made with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IceConfig {
    pub servers: Vec<IceServer>,
    pub policy: Option<IcePolicy>,
}

/// How the connection as a whole is doing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnState {
    Connected,
    Disconnected,
    Failed,
    Closed,
    /// New, connecting, checking: nothing to act on.
    Other,
}

impl ConnState {
    /// The word a close reason is made of.
    pub fn word(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::Disconnected => "disconnected",
            Self::Failed => "failed",
            Self::Closed => "closed",
            Self::Other => "other",
        }
    }
}

/// What a connection tells its peer.
pub enum PcEvent {
    /// A local candidate was gathered.
    Candidate(Candidate),
    /// No more local candidates will come.
    GatheringDone,
    State(ConnState),
    /// The phone opened a data channel.
    Channel(IncomingChannel),
}

/// A data channel the phone opened.
pub struct IncomingChannel {
    pub label: String,
    pub io: Arc<dyn ChannelIo>,
    pub events: mpsc::UnboundedReceiver<ChannelEvent>,
}

/// What a data channel tells its peer.
#[derive(Debug, PartialEq, Eq)]
pub enum ChannelEvent {
    Open,
    /// One binary message.
    Message(Vec<u8>),
    /// A text message: the peer speaks only binary, so this ends it.
    Text,
    Closed,
}

/// Writing to a data channel.
pub trait ChannelIo: Send + Sync {
    /// Sends one message. False when the channel is gone.
    fn send(&self, bytes: Vec<u8>) -> BoxFuture<bool>;
    /// Bytes handed to the channel that the network has not taken yet.
    fn buffered(&self) -> usize;
    fn is_open(&self) -> bool;
    /// Resolves when the buffer has emptied below its low mark, or the channel closed.
    fn drained(&self) -> BoxFuture<()>;
    fn close(&self) -> BoxFuture<()>;
}

/// A connection to one phone.
pub trait Connection: Send + Sync {
    /// Takes the phone's offer.
    fn accept(&self, sdp: String) -> BoxFuture<Result<(), String>>;
    fn add_candidate(&self, candidate: Candidate) -> BoxFuture<Result<(), String>>;
    /// Makes the answer and applies it: its description.
    fn answer(&self) -> BoxFuture<Result<String, String>>;
    /// The local description now, with the candidates gathered so far.
    fn local_sdp(&self) -> BoxFuture<Option<String>>;
    fn close(&self) -> BoxFuture<()>;
}

/// A new connection and the events it will raise.
pub type Connected = (Arc<dyn Connection>, mpsc::UnboundedReceiver<PcEvent>);

/// Makes connections. It is asked only when a phone offers, so nothing runs before.
pub trait Connector: Send + Sync {
    fn connect(&self, config: IceConfig) -> BoxFuture<Result<Connected, String>>;
}
