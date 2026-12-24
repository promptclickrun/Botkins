//! The process that holds the sockets, as the workspace has it.
//!
//! It may end and start again at any time. What it was asked to do is asked anew when it is there
//! again ([`Gate::keep`]), and everything that went through its sockets is over.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
};

use bk_base::{Error, Result, Value};
use bk_core::BoxFuture;
use bk_ipc::{Answer as Reply, Handler, Incoming as Asked, Peer, RpcError, reply};
use bk_linksync::sync::Via;
use bk_proto::edge::{
    self, Answer, Close, Credit, Dial, Frame, Heartbeat, Hello, Listen, Listening, Of, Peering, Request, Socket, Webhook, What, ask, call, said, tell,
};
use bk_relay::relay::{Event, Incoming as Unread, Message, Out, Reserved, SocketId, Wire};
use bytes::Bytes;
use parking_lot::Mutex;
use serde_json::value::RawValue;
use tokio::sync::{
    Notify,
    mpsc::{self, UnboundedReceiver, UnboundedSender},
    watch,
};
use tokio_util::sync::CancellationToken;

use crate::gate::{Gate, Incoming, Pieces, Served};

/// How long to wait for the process when it isn't there: it needs a second at a start, and a busy computer more.
const COMES: std::time::Duration = std::time::Duration::from_secs(10);

/// The way of a follow through the edge. One piece is on its way at a time.
struct Pipe {
    ready: AtomicBool,
    pressure: AtomicU64,
    moved: Notify,
    pieces: mpsc::Sender<Vec<u8>>,
}

impl Pipe {
    fn credit(&self, credit: Credit) {
        self.pressure.store(credit.pressure.to_bits(), Ordering::Relaxed);
        self.ready.store(credit.ready, Ordering::Release);
        self.moved.notify_waiters();
    }
}

impl Pieces for Arc<Pipe> {
    fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    fn ready(&self) -> BoxFuture<()> {
        let pipe = self.clone();
        Box::pin(async move {
            loop {
                let moved = pipe.moved.notified();
                tokio::pin!(moved);
                moved.as_mut().enable();
                if pipe.is_ready() {
                    return;
                }
                moved.await;
            }
        })
    }

    fn pressure(&self) -> f64 {
        f64::from_bits(self.pressure.load(Ordering::Relaxed))
    }

    fn send(&self, piece: Vec<u8>) {
        self.ready.store(false, Ordering::Release);
        // There is room: the one before it has left.
        let _ = self.pieces.try_send(piece);
    }
}

/// A socket of the relay link's.
struct Held {
    /// Its number at the link.
    of: SocketId,
    events: UnboundedSender<(SocketId, Event)>,
    unread: Arc<Unread>,
    /// The room that what waits to be written takes, in order.
    waits: VecDeque<Reserved>,
}

/// One connection of the process, with everything that is gone when it is.
#[derive(Default)]
struct Connection {
    /// Goes up with each connection, so that what still comes of an earlier one is told apart.
    number: u64,
    peer: Option<Peer>,
    listens: Option<Listen>,
    said: Option<Hello>,
    /// How the announcement on the local network stands. Nothing while there is none.
    nearby: Option<String>,
    /// The direct connections there are: `{ enabled, active }`.
    peers: Option<Value>,
    /// By the process's own number of the call.
    pipes: HashMap<u64, Arc<Pipe>>,
    sockets: HashMap<u64, Held>,
}

impl Connection {
    /// Ends what went through it. Not while anybody holds the place it had.
    fn over(self) {
        for held in self.sockets.into_values() {
            let _ = held.events.send((held.of, Event::Close(1006)));
        }
    }
}

#[derive(Default)]
pub struct EdgeProcess {
    now: Mutex<Connection>,
    /// The number of the connection there is.
    here: watch::Sender<Option<u64>>,
    count: AtomicU64,
}

impl EdgeProcess {
    /// The process as it is connected now, with the number of its connection.
    fn connected(&self) -> Option<(u64, Peer)> {
        let now = self.now.lock();
        now.peer.as_ref().filter(|peer| !peer.is_closed()).map(|peer| (now.number, peer.clone()))
    }

    /// Changes what is kept of a connection, when that is still the one there is.
    fn of<T>(&self, number: u64, change: impl FnOnce(&mut Connection) -> T) -> Option<T> {
        let mut now = self.now.lock();
        (now.number == number).then(|| change(&mut now))
    }

    pub fn is_here(&self) -> bool {
        self.connected().is_some()
    }

    /// Tells of each connection that comes and goes.
    pub fn arrivals(&self) -> watch::Receiver<Option<u64>> {
        self.here.subscribe()
    }

    /// How it listens now, with the port it really has.
    pub fn listens(&self) -> Option<Listen> {
        self.now.lock().listens.clone()
    }

    /// The process as it is connected, waiting for it for a moment when it is about to come: it starts beside the
    /// workspace, and a person who turns phone access on right after a start shouldn't have to ask twice.
    async fn arrived(&self) -> Option<(u64, Peer)> {
        let mut arrivals = self.arrivals();
        let comes = async {
            loop {
                if let Some(now) = self.connected() {
                    return Some(now);
                }
                arrivals.changed().await.ok()?;
            }
        };
        tokio::time::timeout(COMES, comes).await.ok().flatten()
    }

    /// Has it listen, and gives the port.
    pub async fn listen(&self, wanted: &Listen) -> Result<u16> {
        let opening = || Error::new("Phone access is still opening. Try again.");
        let (number, peer) = self.arrived().await.ok_or_else(opening)?;
        let answer: Listening = peer.request(call::LISTEN, wanted).await.map_err(|error| match error.code {
            Some(code) => Error::coded(code, error.message),
            None => Error::new(error.message),
        })?;
        self.of(number, |now| now.listens = Some(Listen { port: answer.port, ..wanted.clone() })).ok_or_else(opening)?;
        Ok(answer.port)
    }

    pub async fn quiet(&self) {
        let peer = {
            let mut now = self.now.lock();
            now.listens = None;
            now.peer.clone()
        };
        if let Some(peer) = peer {
            let _ = peer.request::<_, bool>(call::QUIET, &()).await;
        }
    }

    /// Tells it what anybody may know, when that is something new.
    pub async fn say_hello(&self, hello: Hello) {
        let Some((number, peer)) = self.connected() else { return };
        if self.of(number, |now| now.said.as_ref() == Some(&hello)) == Some(false) && peer.request::<_, bool>(call::HELLO, &hello).await.is_ok() {
            self.of(number, |now| now.said = Some(hello));
        }
    }

    /// Has the process that said hello do the work, for as long as it stays connected. Of two, the
    /// one with the higher number is the later one.
    pub async fn serve(&self, peer: Peer, number: u64) {
        let before = {
            let mut now = self.now.lock();
            if now.number >= number {
                return;
            }
            std::mem::replace(&mut *now, Connection { number, peer: Some(peer.clone()), ..Connection::default() })
        };
        before.over();
        self.here.send_replace(Some(number));
        tracing::info!("the link's process is here");
        peer.closed().await;
        // The number stays: an earlier connection can't come after it.
        let gone = self.of(number, |now| std::mem::replace(now, Connection { number, ..Connection::default() }));
        if let Some(gone) = gone {
            gone.over();
            self.here.send_replace(None);
        }
    }

    /// How many follows of the process are on their way.
    pub fn follows(&self) -> usize {
        self.now.lock().pipes.len()
    }

    /// How the announcement on the local network stands, in a word.
    pub fn nearby(&self) -> String {
        self.now.lock().nearby.clone().unwrap_or_else(|| "off".into())
    }

    /// The direct connections of devices: `{ enabled, active }`, or null while the process isn't there.
    pub fn peers(&self) -> Value {
        self.now.lock().peers.clone().unwrap_or_default()
    }

    /// A device's step towards a direct connection, for its open session.
    pub async fn step(&self, peering: Peering) -> Result<Value> {
        let (_, peer) = self.connected().ok_or_else(|| Error::new("Peer connection setup failed."))?;
        peer.request(call::PEER, &peering).await.map_err(|error| match error.code.as_deref() {
            Some("failure") => Error::new(error.message),
            _ => Error::system(error.message),
        })
    }

    /// A session ended, and with it the direct connections it made.
    pub fn session_over(&self, session: &str) {
        let Some((_, peer)) = self.connected() else { return };
        let said = serde_json::json!({"session": session});
        tokio::spawn(async move { peer.event(tell::PEER_OVER, &said).await });
    }

    /// Announces the computer again at once.
    pub fn announce_again(&self) {
        if let Some((_, peer)) = self.connected() {
            tokio::spawn(async move { peer.event(tell::ANNOUNCE, &Value::Null).await });
        }
    }

    fn happened(&self, number: u64, socket: Socket, bytes: Bytes) {
        let mut now = self.now.lock();
        if now.number != number {
            return;
        }
        let Some(held) = now.sockets.get_mut(&socket.socket) else { return };
        let mut over = false;
        let mut unread = false;
        let event = match socket.what {
            What::Open => Event::Open,
            What::Rtt(ms) => Event::Rtt(ms),
            What::Closed(code) => {
                over = true;
                Event::Close(code)
            }
            What::Sent(mut written) => {
                while held.waits.front().is_some_and(|room| room.size() <= written) {
                    written -= held.waits.pop_front().map_or(0, |room| room.size());
                }
                return;
            }
            What::Text | What::Binary if !held.unread.take(bytes.len()) => {
                // The link doesn't read what comes: the relay is let go, and asked anew.
                (over, unread) = (true, true);
                Event::Close(4010)
            }
            What::Text => Event::Message(Message::Text(String::from_utf8_lossy(&bytes).into_owned())),
            What::Binary => Event::Message(Message::Binary(bytes.to_vec())),
        };
        let _ = held.events.send((held.of, event));
        if over {
            now.sockets.remove(&socket.socket);
        }
        if unread && let Some(peer) = now.peer.clone() {
            tokio::spawn(async move { peer.event(tell::CLOSE, &Close { socket: socket.socket, code: Some(4010) }).await });
        }
    }

    /// Has the edge keep a socket, for as long as somebody gives orders for it.
    async fn keep_socket(self: Arc<Self>, dial: Dial, held: Held, mut orders: UnboundedReceiver<Out>) {
        let id = dial.socket;
        let (of, events) = (held.of, held.events.clone());
        let lost = || {
            let _ = events.send((of, Event::Close(1006)));
        };
        let Some((number, peer)) = self.connected() else { return lost() };
        if self.of(number, |now| now.sockets.insert(id, held)).is_none() {
            return lost();
        }
        // Whoever ends it says so: the socket is taken away once.
        let end = || {
            if self.of(number, |now| now.sockets.remove(&id)).flatten().is_some() {
                lost();
            }
        };
        if peer.event(tell::DIAL, &dial).await.is_err() {
            return end();
        }
        while let Some(order) = orders.recv().await {
            let sent = match order {
                Out::Send(message, room) => {
                    let (text, bytes) = match message {
                        Message::Text(text) => (true, Bytes::from(text)),
                        Message::Binary(bytes) => (false, Bytes::from(bytes)),
                    };
                    // It is taken as long as it waits at the other side.
                    let known = self.of(number, |now| now.sockets.get_mut(&id).map(|held| held.waits.push_back(room)).is_some());
                    if known != Some(true) {
                        return;
                    }
                    peer.event_bytes(tell::SEND, &Frame { socket: id, text }, bytes).await
                }
                Out::Close(code) => {
                    self.of(number, |now| now.sockets.remove(&id));
                    let _ = peer.event(tell::CLOSE, &Close { socket: id, code }).await;
                    return;
                }
                Out::Heartbeat { interval_ms, timeout_ms } => peer.event(tell::HEARTBEAT, &Heartbeat { socket: id, interval_ms, timeout_ms }).await,
                Out::Probe => peer.event(tell::PROBE, &Close { socket: id, code: None }).await,
            };
            if sent.is_err() {
                return end();
            }
        }
        // The link let go of it.
        self.of(number, |now| now.sockets.remove(&id));
        let _ = peer.event(tell::CLOSE, &Close { socket: id, code: None }).await;
    }
}

/// Opens the relay's sockets at the edge.
pub struct Dialer(pub Arc<EdgeProcess>);

impl bk_relay::relay::Dial for Dialer {
    fn dial(&self, socket: SocketId, url: &str, protocols: &[String], events: UnboundedSender<(SocketId, Event)>) -> std::result::Result<Wire, String> {
        let (out, orders) = mpsc::unbounded_channel();
        let unread = Arc::new(Unread::default());
        // The numbers of two relay links in a row can be the same.
        let id = self.0.count.fetch_add(1, Ordering::Relaxed) + 1;
        let held = Held { of: socket, events, unread: unread.clone(), waits: VecDeque::new() };
        let dial = Dial { socket: id, url: url.to_owned(), protocols: protocols.to_vec() };
        tokio::spawn(self.0.clone().keep_socket(dial, held, orders));
        Ok(Wire { out, buffered: Arc::new(AtomicUsize::new(0)), counted: true, incoming: unread, heartbeat: true })
    }
}

/// What the edge asks and tells over one connection.
pub struct FromEdge {
    gate: Weak<Gate>,
    number: u64,
}

impl FromEdge {
    /// `number` is the connection's, as [`EdgeProcess::serve`] is given it.
    pub fn new(gate: &Arc<Gate>, number: u64) -> Self {
        Self { gate: Arc::downgrade(gate), number }
    }
}

fn answered(served: Served) -> std::result::Result<Reply, RpcError> {
    Ok(Reply { value: reply(&Answer { status: served.status, json: served.json })?, bytes: served.body.into() })
}

async fn serve(gate: Arc<Gate>, number: u64, asked: Asked, gone: CancellationToken) -> std::result::Result<Reply, RpcError> {
    let request: Request = asked.parse()?;
    let id = request.call;
    let (pieces, mut waiting) = mpsc::channel(1);
    let pipe = request.follow.then(|| {
        let pipe = Arc::new(Pipe { ready: AtomicBool::new(true), pressure: AtomicU64::new(request.pressure.to_bits()), moved: Notify::new(), pieces });
        gate.edge.of(number, |now| now.pipes.insert(id, pipe.clone()));
        pipe
    });
    let via = match request.via {
        edge::Via::Http => Via::Direct,
        edge::Via::Peer => Via::Peer,
    };
    let incoming = Incoming {
        route: request.route,
        session: request.session,
        body: asked.bytes,
        from: request.from,
        via,
        gone,
        pieces: pipe.map(|pipe| Arc::new(pipe) as Arc<dyn Pieces>),
    };
    // Pieces go the way the call came, also when another process is there by now.
    let peer = gate.edge.of(number, |now| now.peer.clone()).flatten();
    let forward = async |piece: Vec<u8>| {
        if let Some(peer) = &peer {
            let _ = peer.event_bytes(tell::PART, &Of { call: id }, piece.into()).await;
        }
    };
    let served = {
        let serving = gate.serve(incoming);
        tokio::pin!(serving);
        loop {
            tokio::select! {
                biased;
                Some(piece) = waiting.recv() => forward(piece).await,
                served = &mut serving => break served,
            }
        }
    };
    gate.edge.of(number, |now| now.pipes.remove(&id));
    // The last piece goes before the answer.
    while let Ok(piece) = waiting.try_recv() {
        forward(piece).await;
    }
    answered(served)
}

impl Handler for FromEdge {
    fn request(&self, call: Asked, _cancel: CancellationToken) -> BoxFuture<std::result::Result<Box<RawValue>, RpcError>> {
        Box::pin(async move { Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {}", call.method))) })
    }

    fn answer(&self, asked: Asked, cancel: CancellationToken) -> BoxFuture<std::result::Result<Reply, RpcError>> {
        let Some(gate) = self.gate.upgrade() else { return Box::pin(async { Err(RpcError::disconnected()) }) };
        let number = self.number;
        Box::pin(async move {
            match asked.method.as_str() {
                ask::SERVE => serve(gate, number, asked, cancel).await,
                ask::CHECK => {
                    let params: Value = asked.parse()?;
                    let known = params["session"].as_str().is_some_and(|session| gate.known(session).is_some());
                    reply(&known).map(Reply::from)
                }
                ask::WEBHOOK => {
                    let hook: Webhook = asked.parse()?;
                    answered(gate.webhook(hook.route, hook.method, hook.headers, asked.bytes).await)
                }
                other => Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {other}"))),
            }
        })
    }

    fn event(&self, event: Asked) -> BoxFuture<()> {
        let Some(gate) = self.gate.upgrade() else { return Box::pin(async {}) };
        match event.method.as_str() {
            said::CREDIT => {
                if let Ok(credit) = event.parse::<Credit>()
                    && let Some(pipe) = gate.edge.of(self.number, |now| now.pipes.get(&credit.call).cloned()).flatten()
                {
                    pipe.credit(credit);
                }
            }
            said::SOCKET => {
                if let Ok(socket) = event.parse::<Socket>() {
                    gate.edge.happened(self.number, socket, event.bytes);
                }
            }
            said::NEARBY => {
                if let Ok(said) = event.parse::<Value>()
                    && gate.edge.of(self.number, |now| now.nearby = said["state"].as_str().map(str::to_owned)).is_some()
                {
                    gate.shown();
                }
            }
            said::PEERS => {
                let said: Value = event.parse().unwrap_or_default();
                // Whether there can be any is in what a device is told first.
                let before = gate.edge.of(self.number, |now| now.peers.replace(said.clone()));
                if before.is_some_and(|before| before.unwrap_or_default()["enabled"] != said["enabled"]) {
                    gate.link.changed();
                }
                gate.shown();
            }
            said::LOST if gate.edge.of(self.number, |now| now.listens = None).is_some() => gate.lost(),
            _ => {}
        }
        Box::pin(async {})
    }
}
