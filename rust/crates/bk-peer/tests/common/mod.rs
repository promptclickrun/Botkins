//! A scripted WebRTC stack and a scripted link, so the rules of a peer are tested without a network.

#![allow(dead_code)]

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_peer::{
    BoxFuture, Candidate, ChannelEvent, ChannelIo, ChunkAssembler, Connected, Connection, Connector, IceConfig, IncomingChannel, MAX_PEER_CHUNK, PcEvent,
    PeerAnswer, PeerCall, PeerHost, PeerLink, PeerOptions, SessionInfo, Timings, encode_chunk_frames,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Default)]
pub struct ChannelState {
    pub sent: Mutex<Vec<Vec<u8>>>,
    pub open: AtomicBool,
    pub buffered: AtomicUsize,
    /// When set, a send waits for a permit, so a test decides how far a transfer gets.
    pub gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
}

/// The channel a peer writes to; the test reads what it wrote.
#[derive(Clone)]
pub struct FakeChannel {
    pub state: Arc<ChannelState>,
}

impl FakeChannel {
    pub fn new() -> Self {
        let state = Arc::new(ChannelState::default());
        state.open.store(true, Ordering::SeqCst);
        Self { state }
    }

    /// The whole frames written so far.
    pub fn frames(&self) -> Vec<Vec<u8>> {
        let mut assembler = ChunkAssembler::new();
        self.state.sent.lock().iter().filter_map(|chunk| assembler.push(chunk).expect("a peer writes well-formed chunks")).collect()
    }

    pub fn is_open(&self) -> bool {
        self.state.open.load(Ordering::SeqCst)
    }
}

impl ChannelIo for FakeChannel {
    fn send(&self, bytes: Vec<u8>) -> BoxFuture<bool> {
        let state = self.state.clone();
        Box::pin(async move {
            let gate = state.gate.lock().clone();
            if let Some(gate) = gate {
                match gate.acquire().await {
                    Ok(permit) => permit.forget(),
                    Err(_) => return false,
                }
            }
            if !state.open.load(Ordering::SeqCst) {
                return false;
            }
            state.sent.lock().push(bytes);
            true
        })
    }
    fn buffered(&self) -> usize {
        self.state.buffered.load(Ordering::SeqCst)
    }
    fn is_open(&self) -> bool {
        self.state.open.load(Ordering::SeqCst)
    }
    fn drained(&self) -> BoxFuture<()> {
        Box::pin(async { tokio::time::sleep(Duration::from_millis(5)).await })
    }
    fn close(&self) -> BoxFuture<()> {
        self.state.open.store(false, Ordering::SeqCst);
        Box::pin(async {})
    }
}

/// What a connection was told, and how to speak for it.
pub struct FakeLine {
    pub candidates: Mutex<Vec<Candidate>>,
    pub closed: AtomicBool,
    pub events: mpsc::UnboundedSender<PcEvent>,
    pub config: IceConfig,
}

pub struct Line(pub Arc<FakeLine>);

impl Connection for Line {
    fn accept(&self, _sdp: String) -> BoxFuture<Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn add_candidate(&self, candidate: Candidate) -> BoxFuture<Result<(), String>> {
        self.0.candidates.lock().push(candidate);
        Box::pin(async { Ok(()) })
    }
    fn answer(&self) -> BoxFuture<Result<String, String>> {
        let events = self.0.events.clone();
        Box::pin(async move {
            let _ = events.send(PcEvent::Candidate(Candidate {
                candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host".into(),
                sdp_mid: Some(Some("0".into())),
                sdp_mline_index: Some(Some(0)),
            }));
            let _ = events.send(PcEvent::GatheringDone);
            Ok("v=0\r\ns=answer\r\n".to_owned())
        })
    }
    fn local_sdp(&self) -> BoxFuture<Option<String>> {
        Box::pin(async { Some("v=0\r\ns=answer with candidates\r\n".to_owned()) })
    }
    fn close(&self) -> BoxFuture<()> {
        self.0.closed.store(true, Ordering::SeqCst);
        Box::pin(async {})
    }
}

#[derive(Default)]
pub struct FakeConnector {
    pub lines: Mutex<Vec<Arc<FakeLine>>>,
    pub fail: AtomicBool,
}

impl FakeConnector {
    pub fn connects(&self) -> usize {
        self.lines.lock().len()
    }
}

impl Connector for FakeConnector {
    fn connect(&self, config: IceConfig) -> BoxFuture<Result<Connected, String>> {
        if self.fail.load(Ordering::SeqCst) {
            return Box::pin(async { Err("no sockets".to_owned()) });
        }
        let (events, rx) = mpsc::unbounded_channel();
        let line = Arc::new(FakeLine { candidates: Mutex::new(Vec::new()), closed: AtomicBool::new(false), events, config });
        self.lines.lock().push(line.clone());
        Box::pin(async move { Ok((Arc::new(Line(line)) as Arc<dyn Connection>, rx)) })
    }
}

type Script = Arc<dyn Fn(PeerCall) -> BoxFuture<PeerAnswer> + Send + Sync>;

/// The link: some open sessions, and a script for what a call is answered with.
pub struct FakeLink {
    pub sessions: Mutex<HashMap<String, SessionInfo>>,
    pub relay: Mutex<Option<String>>,
    pub script: Mutex<Script>,
    pub served: Mutex<Vec<(String, String, String, bool)>>,
    pub changes: AtomicUsize,
}

impl FakeLink {
    pub fn new() -> Arc<Self> {
        let link = Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
            relay: Mutex::new(None),
            script: Mutex::new(Arc::new(|call| Box::pin(async move { PeerAnswer { status: 200, body: call.body } }))),
            served: Mutex::new(Vec::new()),
            changes: AtomicUsize::new(0),
        });
        link.open("s1", "d1", true);
        link
    }

    pub fn open(&self, session: &str, device: &str, may_peer: bool) {
        self.sessions.lock().insert(session.to_owned(), SessionInfo { device: device.to_owned(), may_peer });
    }

    pub fn script(&self, script: impl Fn(PeerCall) -> BoxFuture<PeerAnswer> + Send + Sync + 'static) {
        *self.script.lock() = Arc::new(script);
    }
}

impl PeerLink for FakeLink {
    fn serve(&self, call: PeerCall) -> BoxFuture<PeerAnswer> {
        self.served.lock().push((call.session.clone(), call.device.clone(), call.from.clone(), call.is_local_network()));
        let script = self.script.lock().clone();
        script(call)
    }
    fn session(&self, id: &str) -> Option<SessionInfo> {
        self.sessions.lock().get(id).cloned()
    }
    fn relay(&self) -> Option<String> {
        self.relay.lock().clone()
    }
    fn changed(&self) {
        self.changes.fetch_add(1, Ordering::SeqCst);
    }
}

pub fn fast() -> Timings {
    Timings {
        gather: Duration::from_millis(200),
        handshake: Duration::from_secs(5),
        disconnect_grace: Duration::from_millis(150),
        assembly_idle: Duration::from_millis(200),
    }
}

pub fn options() -> PeerOptions {
    PeerOptions { from_env: false, timings: fast(), ..PeerOptions::default() }
}

pub struct Rig {
    pub host: PeerHost,
    pub link: Arc<FakeLink>,
    pub connector: Arc<FakeConnector>,
}

pub fn new_rig(options: PeerOptions) -> Rig {
    let link = FakeLink::new();
    let connector = Arc::new(FakeConnector::default());
    let host = PeerHost::new(options, link.clone(), connector.clone()).expect("the options are valid");
    Rig { host, link, connector }
}

pub fn offer() -> Value {
    json!({ "type": "offer", "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n" })
}

/// A phone that has offered: its peer id, and what it uses to speak to the peer.
pub struct Phone {
    pub peer_id: String,
    pub line: Arc<FakeLine>,
    pub channel: FakeChannel,
    pub messages: mpsc::UnboundedSender<ChannelEvent>,
    next_msg: u32,
}

impl Rig {
    /// Offers for `session`, as a phone does, and opens the channel.
    pub async fn connect(&self, session: &str) -> Phone {
        let answer = self.host.signal(session, "link.peer.offer", &[offer()]).await.expect("the offer is accepted");
        let peer_id = answer["peerId"].as_str().unwrap().to_owned();
        let line = self.connector.lines.lock().last().unwrap().clone();
        let channel = FakeChannel::new();
        let (messages, events) = mpsc::unbounded_channel();
        line.events.send(PcEvent::Channel(IncomingChannel { label: "botkins-link".into(), io: Arc::new(channel.clone()), events })).unwrap();
        messages.send(ChannelEvent::Open).unwrap();
        let peer = self.host.peer(&peer_id).expect("the peer is listed");
        assert!(peer.wait_open().await);
        Phone { peer_id, line, channel, messages, next_msg: 0 }
    }
}

impl Phone {
    /// Sends one logical frame the way a phone does.
    pub fn send(&mut self, frame: &[u8]) {
        self.next_msg += 1;
        for chunk in encode_chunk_frames(self.next_msg, frame, MAX_PEER_CHUNK).unwrap() {
            self.messages.send(ChannelEvent::Message(chunk)).unwrap();
        }
    }

    /// A call frame: `[1][id][flags][session length][session][body]`.
    pub fn call(&mut self, id: u32, session: &str, push: bool, body: &[u8]) {
        let mut frame = vec![1];
        frame.extend_from_slice(&id.to_be_bytes());
        frame.push(u8::from(push));
        frame.push(session.len() as u8);
        frame.extend_from_slice(session.as_bytes());
        frame.extend_from_slice(body);
        self.send(&frame);
    }

    /// Waits until `check` holds for the frames written so far.
    pub async fn until(&self, what: &str, check: impl Fn(&[Vec<u8>]) -> bool) -> Vec<Vec<u8>> {
        for _ in 0..400 {
            let frames = self.channel.frames();
            if check(&frames) {
                return frames;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}; frames: {:?}", self.channel.frames().iter().map(|frame| (frame[0], frame.len())).collect::<Vec<_>>());
    }
}

/// `(status, body)` of an answer frame.
pub fn answer_of(frame: &[u8]) -> (u32, u16, Vec<u8>) {
    assert_eq!(frame[0], 2, "an answer frame");
    (u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]), u16::from_be_bytes([frame[5], frame[6]]), frame[7..].to_vec())
}

pub async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..400 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}
