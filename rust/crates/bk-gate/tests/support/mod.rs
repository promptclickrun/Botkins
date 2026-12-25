//! A gate over a real workspace, and phones that talk to it as the app does: they open sessions with
//! their key and seal their calls, so that what is tested is what the network would carry.

// Each test file uses its own part of this.
#![allow(dead_code)]

#[path = "../../../bk-engine/tests/common/mod.rs"]
pub mod host;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_core::BoxFuture;
use bk_gate::{
    Gate, Options,
    gate::{Incoming, Pieces},
};
use bk_link::crypto::{INFO_TO_HOST, INFO_TO_PHONE, Key, KeyPair, b64u, boxed, hkdf32, open, push_nonce, random, seal, seq_nonce, unb64u, unbox};
use bk_linkhost::{LinkHost, LinkStore};
use bk_linksync::{
    dispatch::{Desk as LinkDesk, Dispatch, Filled, Folders},
    inbox::Inbox,
    side::{Principal, Side},
    sync::{LinkSync, Via},
};
use host::Host;
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// What the Link keeps of its own, as far as the calls of devices need it.
struct Table {
    link: Arc<LinkHost>,
    changes: watch::Sender<u64>,
}

impl Side for Table {
    fn spaces_seen(&self, _records: &[Value]) {}

    fn principal(&self, device: &str) -> Option<Principal> {
        self.link.principal(device).map(|principal| Principal { value: principal.value })
    }

    fn device_kind(&self, device: &str) -> Option<String> {
        self.link.device(device).map(|device| device.kind)
    }

    fn team(&self) -> Arc<Value> {
        self.link.store.team()
    }

    fn revision(&self) -> u64 {
        *self.changes.borrow()
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    /// What a host says of itself, as far as it decides how a phone follows it: without it the app's
    /// client only asks again and again, and never takes a reply in pieces.
    fn part(&self, name: &str) -> Value {
        match name {
            "meta" => json!({"capabilities": ["sync-stream-v1", "stream-appends-v1", "chat-summary-deltas-v1", "chat-page-deltas-v1"]}),
            _ => Value::Null,
        }
    }
}

impl LinkDesk for Table {
    fn audit(&self, _person: &str, _what: &str, _about: Option<&str>) {}

    fn keep_view(&self, _member: &str, _view: Value) -> Result<()> {
        Ok(())
    }

    fn fill_in(&self, _method: &str, args: Vec<Value>) -> BoxFuture<Result<Filled>> {
        Box::pin(async move { Ok(Filled { args, secrets: Vec::new() }) })
    }

    fn folders(&self) -> Arc<Folders> {
        Arc::new(Folders { home: "/home".into(), allowed: Box::new(|_| Box::pin(async { Err(bk_base::Error::new("No folders here.")) })) })
    }
}

pub struct World {
    pub host: Host,
    pub link: Arc<LinkHost>,
    pub sync: Arc<LinkSync>,
    pub gate: Arc<Gate>,
    pub server_id: String,
    pub folder: tempfile::TempDir,
}

/// A device that is paired, with the key it and the gate know it by.
#[derive(Clone)]
pub struct Device {
    pub id: String,
    pub key: Key,
}

/// A workspace of the engine's tests, with the chats named, and a gate to phones on top of it.
pub fn world(chats: &[&str]) -> World {
    world_saying(chats, |_, _| host::says("Fine."))
}

/// The same, with a harness that answers as the script says.
pub fn world_saying(chats: &[&str], script: impl Fn(&str, &str) -> host::Play + Send + Sync + 'static) -> World {
    let folder = tempfile::tempdir().unwrap();
    let host = host::start(folder.path(), chats, script);
    let link = LinkHost::new(&host.ws, LinkStore::open(&folder.path().join("link"), None));
    let desk = Arc::new(Table { link: link.clone(), changes: watch::channel(1).0 });
    let inbox = std::thread::scope(|threads| threads.spawn(|| Inbox::load(host.ws.store())).join()).expect("no panic").unwrap();
    let sync = LinkSync::new(host.ws.clone(), host.engine.clone(), desk.clone(), "e".into(), inbox);
    tokio::spawn(sync.clone().run());
    let dispatch = Dispatch::new(host.ws.clone(), host.engine.clone(), sync.clone(), desk);
    // Nothing listens: the edge that the tests put in has no socket either.
    let options = Options { announce: false, bind: Some("127.0.0.1".into()), ..Options::default() };
    let gate = Gate::new(link.clone(), sync.clone(), dispatch, options);
    link.set_edge(gate.clone());
    let server_id = link.store.read(|data| data.server_id.clone());
    World { host, link, sync, gate, server_id, folder }
}

impl World {
    /// Pairs a device, and lets it be known by its key.
    pub fn add_device(&self, at: usize) -> Device {
        let pair = KeyPair::generate().unwrap();
        let id = format!("device{at}");
        let mut device = Map::new();
        device.put("id", id.as_str());
        device.put("name", format!("Phone {at}"));
        device.put("platform", "ios");
        device.put("kind", "phone");
        device.put("publicKey", b64u(&pair.public));
        self.link.store.change(|data| data.devices.push(device)).unwrap();
        Device { key: self.gate.device_key(&id).expect("the key of the device"), id }
    }

    /// Opens a session for a device, as its app does.
    pub async fn open_session(&self, device: &Device, via: Via) -> Phone {
        let eph = KeyPair::generate().unwrap();
        let nonce = random::<16>().unwrap();
        let hello = json!({"eph": b64u(&eph.public), "nonce": b64u(&nonce)});
        let aad = format!("session:{}", self.server_id);
        let message = json!({"device": device.id, "eph": b64u(&eph.public), "box": boxed(&device.key, &hello, &aad).unwrap()});
        let served = self.gate.serve(incoming("session", "", serde_json::to_vec(&message).unwrap(), &device.id, via, None)).await;
        assert_eq!(served.status, 200, "{}", String::from_utf8_lossy(&served.body));
        let answer: Value = serde_json::from_slice(&served.body).unwrap();
        let made = unbox(&device.key, answer.text("box").unwrap(), &format!("session-ok:{}", self.server_id)).unwrap();
        let shared = eph.agree(&unb64u(made.text("eph").unwrap()).unwrap()).unwrap();
        let salt = [&nonce[..], &unb64u(made.text("nonce").unwrap()).unwrap()[..]].concat();
        let master = hkdf32(&[shared, device.key].concat(), &salt, "botkins/session/v1");
        Phone {
            session: made.text("session").unwrap().to_owned(),
            device: device.id.clone(),
            to_host: hkdf32(&master, &salt, INFO_TO_HOST),
            to_phone: hkdf32(&master, &salt, INFO_TO_PHONE),
            seq: AtomicU64::new(0),
        }
    }

    pub fn rename(&self, chat: &str, title: &str) {
        self.host.ws.write().chat_mut(chat).unwrap().title = Some(title.into());
    }
}

pub fn incoming(route: &str, session: &str, body: Vec<u8>, from: &str, via: Via, pieces: Option<Arc<dyn Pieces>>) -> Incoming {
    Incoming { route: route.into(), session: session.into(), body: body.into(), from: from.into(), via, gone: CancellationToken::new(), pieces }
}

/// An open session, as the phone holds it.
pub struct Phone {
    pub session: String,
    pub device: String,
    to_host: Key,
    to_phone: Key,
    seq: AtomicU64,
}

impl Phone {
    /// The next number of a call of this session.
    pub fn next(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// A call, sealed.
    pub fn sealed(&self, seq: u64, method: &str, args: Value) -> Vec<u8> {
        let message = json!({"m": method, "a": args});
        let mut body = seq.to_be_bytes().to_vec();
        body.extend(seal(&self.to_host, &seq_nonce(seq), message.to_string().as_bytes(), &format!("rpc:{}", self.session)));
        body
    }

    /// What the gate answered the call with this number: `{ r }` or `{ e }`.
    pub fn read(&self, seq: u64, answer: &[u8]) -> Value {
        let plain = open(&self.to_phone, &seq_nonce(seq), answer, &format!("ok:{}", self.session)).expect("an answer that is sealed for this phone");
        serde_json::from_slice(&plain).unwrap()
    }

    /// The `count`th piece of the follow that the call with this number began, from 1.
    pub fn piece(&self, seq: u64, count: u64, piece: &[u8]) -> Value {
        let aad = format!("push:{}:{seq}:{}", self.session, if count == 1 { "first" } else { "more" });
        assert_eq!(piece[..8], count.to_be_bytes(), "the piece is numbered");
        let plain = open(&self.to_phone, &push_nonce(count), &piece[8..], &aad).expect("a piece that is sealed for this phone");
        serde_json::from_slice(&plain).unwrap()
    }

    /// One call, through the gate itself.
    pub async fn call(&self, world: &World, via: Via, method: &str, args: Value) -> Value {
        let seq = self.next();
        let served = world.gate.serve(incoming("rpc", &self.session, self.sealed(seq, method, args), &self.device, via, None)).await;
        assert_eq!(served.status, 200, "{}", String::from_utf8_lossy(&served.body));
        self.read(seq, &served.body)
    }
}

/// A way for the pieces of a follow, that keeps them.
pub struct Pipe {
    pub pieces: Mutex<Vec<Vec<u8>>>,
    pub ready: AtomicBool,
    pub pressure: Mutex<f64>,
    /// Fired when the way is gone.
    pub gone: CancellationToken,
}

impl Pipe {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { pieces: Mutex::default(), ready: AtomicBool::new(true), pressure: Mutex::new(0.0), gone: CancellationToken::new() })
    }

    pub fn count(&self) -> usize {
        self.pieces.lock().len()
    }
}

impl Pieces for Pipe {
    fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    fn ready(&self) -> BoxFuture<()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(5)))
    }

    fn closed(&self) -> BoxFuture<()> {
        let gone = self.gone.clone();
        Box::pin(async move { gone.cancelled().await })
    }

    fn pressure(&self) -> f64 {
        *self.pressure.lock()
    }

    fn send(&self, piece: Vec<u8>) {
        self.pieces.lock().push(piece);
    }
}

/// Waits until something is so, a limited time.
pub async fn until(what: &str, mut fits: impl FnMut() -> bool) {
    let begun = std::time::Instant::now();
    while !fits() {
        assert!(begun.elapsed() < Duration::from_secs(20), "{what}: not in time");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}
