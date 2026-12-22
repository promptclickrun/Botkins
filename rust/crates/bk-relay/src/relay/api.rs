//! What the relay link is given and what it hands out: the way a socket is opened, the handler a request goes to, the hooks the link
//! calls, and the handle a handler gets to stream follow parts.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use bk_base::{Error, Result, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

use super::host::Command;
use super::scheduler::{SocketId, WATER};
use super::wire::{MAX_MESSAGE, Route};

/// One message on the socket.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Message {
    /// Text: "ping", "pong" and the relay's GitHub notes.
    Text(String),
    /// A frame.
    Binary(Vec<u8>),
}

/// What happens to a socket.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// The relay accepted the seat.
    Open,
    /// A message came.
    Message(Message),
    /// The socket ended with this code.
    Close(u16),
    /// A round trip took this many milliseconds (from a socket that keeps its own heartbeat).
    Rtt(f64),
}

/// A claim on room in a queue of bytes. It is made before what it stands for is queued and given back when that has been written or dropped,
/// wherever that happens: the claim travels with the thing, so a count can't be off by what was lost on the way.
pub struct Reserved {
    counter: Option<Arc<AtomicUsize>>,
    size: usize,
    told: Option<Box<dyn FnOnce(usize) + Send>>,
}

impl Reserved {
    /// A claim on nothing (for a queue nobody counts).
    pub fn none() -> Self {
        Self { counter: None, size: 0, told: None }
    }

    /// A claim whose end is told, with how many bytes it stood for: for somebody in another process who counts them.
    pub fn telling(size: usize, told: impl FnOnce(usize) + Send + 'static) -> Self {
        Self { counter: None, size, told: Some(Box::new(told)) }
    }

    /// Claims `size` bytes of the room in `counter`, which holds at most `limit`. Nothing when there is not that much room.
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    pub fn take(counter: &Arc<AtomicUsize>, size: usize, limit: usize) -> Option<Self> {
        counter.fetch_update(Ordering::AcqRel, Ordering::Acquire, |held| held.checked_add(size).filter(|total| *total <= limit)).ok()?;
        Some(Self { counter: Some(counter.clone()), size, told: None })
    }

    /// How many bytes this claim stands for.
    pub fn size(&self) -> usize {
        self.size
    }
}

impl Drop for Reserved {
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    fn drop(&mut self) {
        if let Some(counter) = &self.counter {
            // A count the test or the socket set on its own may be lower than what is given back: it stops at nothing.
            let _ = counter.fetch_update(Ordering::AcqRel, Ordering::Acquire, |held| Some(held.saturating_sub(self.size)));
        }
        if let Some(told) = self.told.take() {
            told(self.size);
        }
    }
}

impl std::fmt::Debug for Reserved {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "Reserved({})", self.size)
    }
}

/// What the link asks a socket to do.
#[derive(Debug)]
pub enum Out {
    /// Send this. The claim is let go when it has been written, or when it is dropped without being written.
    Send(Message, Reserved),
    /// Close with this code.
    Close(Option<u16>),
    /// Keep a heartbeat: ping every `interval_ms` and end the socket when no answer comes within `timeout_ms`.
    Heartbeat {
        /// How often to ping.
        interval_ms: i64,
        /// How long to wait for the answer.
        timeout_ms: i64,
    },
    /// Ping now, whenever the next one was due: the socket may have died while nobody could tell.
    Probe,
}

/// What a socket has handed over that the link has not yet read.
#[derive(Default)]
pub struct Incoming {
    bytes: AtomicUsize,
    frames: AtomicUsize,
}

impl Incoming {
    const MAX_BYTES: usize = 16 * 1024 * 1024;
    const MAX_FRAMES: usize = 512;

    /// Takes a frame in. False when too much is waiting: the socket is then ended with 4010.
    pub fn take(&self, size: usize) -> bool {
        let bytes = self.bytes.fetch_add(size, Ordering::Relaxed) + size;
        let frames = self.frames.fetch_add(1, Ordering::Relaxed) + 1;
        bytes <= Self::MAX_BYTES && frames <= Self::MAX_FRAMES
    }

    /// The link has read a frame.
    pub fn release(&self, size: usize) {
        self.bytes.fetch_sub(size.min(self.bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
        let frames = self.frames.load(Ordering::Relaxed);
        self.frames.store(frames.saturating_sub(1), Ordering::Relaxed);
    }
}

/// A socket that is being opened. Its events come on the channel the link gave.
pub struct Wire {
    /// Where the link's orders go.
    pub out: tokio::sync::mpsc::UnboundedSender<Out>,
    /// How much waits in the socket to be written. With `counted`, the link claims the room before it sends (a [`Reserved`] goes with the
    /// message, and the socket lets it go when the message is written or dropped); otherwise nobody claims room here and the number is
    /// whatever the socket says.
    pub buffered: Arc<AtomicUsize>,
    /// Whether the link keeps the count of `buffered` (see there).
    pub counted: bool,
    /// What the socket has handed over that the link has not yet read.
    pub incoming: Arc<Incoming>,
    /// Whether the socket keeps its own heartbeat (it then answers [`Out::Heartbeat`]); else the link pings.
    pub heartbeat: bool,
}

/// Opens sockets. A socket that cannot be opened is reported as a [`Event::Close`] of 1006, as a browser does.
pub trait Dial: Send + Sync {
    /// Starts to open a socket. Its events are sent, tagged with `socket`, on `events`.
    fn dial(&self, socket: SocketId, url: &str, protocols: &[String], events: UnboundedSender<(SocketId, Event)>) -> std::result::Result<Wire, String>;
}

/// What a request is asked, as the handler gets it.
pub struct Call {
    /// What it asks for.
    pub route: Route,
    /// The session it names.
    pub session: String,
    /// What it carries.
    pub body: Vec<u8>,
    /// Where it came from, in hex.
    pub from: String,
    /// The phone's socket on the relay, in hex.
    pub conn: String,
    /// Cancelled when that phone's socket closed or ours dropped.
    pub gone: CancellationToken,
    /// Where the handler streams follow parts to.
    pub push: Follow,
}

/// What the handler answers.
pub struct Reply {
    /// The HTTP status (500 when it is 0).
    pub status: u16,
    /// The body.
    pub body: Vec<u8>,
    /// The class of traffic, when the handler names one: "interactive", "stream", "screen" or "bulk".
    pub priority: Option<String>,
}

/// What a handler is waited for with.
pub type Served = Pin<Box<dyn Future<Output = std::result::Result<Reply, String>> + Send + 'static>>;

/// The handler of requests.
pub trait Serve: Send + Sync {
    /// Answers one request.
    fn serve(&self, call: Call) -> Served;
}

/// What the link tells its owner.
pub trait Hooks: Send + Sync {
    /// The link came up or went down.
    fn changed(&self, _connected: bool) {}
    /// A phone with a request in flight left, or ours dropped.
    fn gone(&self, _conn: &str) {}
    /// Another computer keeps taking the room.
    fn taken(&self) {}
    /// A GitHub delivery came.
    fn github_delivery(&self, _frame: &Value) {}
    /// The room's GitHub App installations changed (`{ appSlug, installations }`).
    fn github_installations(&self, _info: &Value) {}
    /// A line for the log. The private key is never in one.
    fn log(&self, _line: &str) {}
    /// Whether the owner can give a proof of read access to GitHub repositories.
    fn has_github_proof(&self) -> bool {
        false
    }
    /// A proof of read access for the repositories: a token, or `{ githubToken, repoTokens }`.
    fn github_proof(&self, _repos: Vec<String>) -> Option<Pin<Box<dyn Future<Output = Option<Value>> + Send>>> {
        None
    }
}

/// What the link shares with the handles it gave out, read without asking it.
#[derive(Default)]
pub(crate) struct Shared {
    /// The active socket, or 0.
    pub active: AtomicU64,
    /// Whether an interactive frame waits.
    pub interactive_waiting: AtomicBool,
    /// The pressure, as the bits of a float.
    pub pressure: AtomicU64,
    /// Whether a seat is up.
    pub up: AtomicBool,
    /// Whether another computer keeps the seat and this one gave up.
    pub taken: AtomicBool,
    /// The bytes of follow parts that wait to reach the link.
    pub follow_room: Arc<AtomicUsize>,
}

/// The most bytes of follow parts that may wait to reach the link at once.
pub(crate) const FOLLOW_ROOM: usize = 2 * MAX_MESSAGE;

/// Closed when the phone left or the socket it came on ended.
#[derive(Clone)]
pub struct Closed {
    pub(crate) left: CancellationToken,
    pub(crate) socket: CancellationToken,
}

impl Closed {
    /// Waits until either has happened.
    pub async fn cancelled(&self) {
        tokio::select! {
            () = self.left.cancelled() => {}
            () = self.socket.cancelled() => {}
        }
    }

    /// Whether either has happened.
    pub fn is_closed(&self) -> bool {
        self.left.is_cancelled() || self.socket.is_cancelled()
    }
}

/// Where a handler streams news to while it answers.
#[derive(Clone)]
pub struct Follow {
    /// Closed when the phone left or the socket it came on ended.
    pub closed: Closed,
    pub(crate) commands: UnboundedSender<Command>,
    pub(crate) socket: SocketId,
    pub(crate) conn: [u8; 8],
    pub(crate) id: u32,
    pub(crate) shared: Arc<Shared>,
    pub(crate) buffered: Arc<AtomicUsize>,
}

impl Follow {
    /// Whether a part may be sent now without waiting: the socket is the active one, has room in its buffer, and nothing more urgent waits.
    pub fn ready(&self) -> bool {
        self.shared.active.load(Ordering::Relaxed) == self.socket
            && self.buffered.load(Ordering::Relaxed) < WATER[1]
            && !self.shared.interactive_waiting.load(Ordering::Relaxed)
    }

    /// How pressed the transport is, 0 to 1.
    pub fn pressure(&self) -> f64 {
        f64::from_bits(self.shared.pressure.load(Ordering::Relaxed))
    }

    /// Sends one part of the news. The part is already sealed. It is refused when it is larger than the relay passes.
    pub fn send(&self, part: Vec<u8>) -> Result<()> {
        if part.len() + 13 > MAX_MESSAGE {
            return Err(Error::new("Follow part too large"));
        }
        // The room is claimed before the part is queued, so a handler that outruns the link is told to wait instead of piling up memory.
        let room = Reserved::take(&self.shared.follow_room, part.len(), FOLLOW_ROOM).ok_or_else(|| Error::new("The relay link is busy."))?;
        self.commands
            .send(Command::Follow { socket: self.socket, conn: self.conn, id: self.id, part, room })
            .map_err(|_| Error::new("The relay link has stopped."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn follow() -> (Follow, tokio::sync::mpsc::UnboundedReceiver<Command>) {
        let (commands, received) = tokio::sync::mpsc::unbounded_channel();
        let closed = Closed { left: CancellationToken::new(), socket: CancellationToken::new() };
        let follow = Follow { closed, commands, socket: 1, conn: [0; 8], id: 1, shared: Arc::new(Shared::default()), buffered: Arc::new(AtomicUsize::new(0)) };
        (follow, received)
    }

    #[test]
    fn a_handler_that_outruns_the_link_is_told_to_wait_and_the_room_comes_back() {
        let (follow, mut received) = follow();
        let part = vec![7u8; 1024 * 1024];
        let mut sent = 0;
        while follow.send(part.clone()).is_ok() {
            sent += 1;
            assert!(sent <= 20, "the line of parts has no end");
        }
        assert!(sent >= 15, "{sent} parts fit");
        assert_eq!(follow.send(part.clone()).unwrap_err().to_string(), "The relay link is busy.");
        // The link takes the parts in: their room is free again.
        while let Ok(command) = received.try_recv() {
            drop(command);
        }
        assert_eq!(follow.shared.follow_room.load(Ordering::Relaxed), 0);
        assert!(follow.send(part).is_ok());
    }

    #[test]
    fn a_claim_is_given_back_whatever_becomes_of_it() {
        let counter = Arc::new(AtomicUsize::new(0));
        let one = Reserved::take(&counter, 10, 25).expect("room");
        let two = Reserved::take(&counter, 10, 25).expect("room");
        assert!(Reserved::take(&counter, 10, 25).is_none());
        assert_eq!(counter.load(Ordering::Relaxed), 20);
        drop(one);
        assert_eq!(counter.load(Ordering::Relaxed), 10);
        // A count that was set lower by someone else stops at nothing.
        counter.store(3, Ordering::Relaxed);
        drop(two);
        assert_eq!(counter.load(Ordering::Relaxed), 0);
        assert_eq!(Reserved::none().size(), 0);
    }
}
