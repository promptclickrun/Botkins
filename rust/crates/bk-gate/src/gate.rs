//! What comes from a device, whichever way it came, and what it gets back.
//!
//! Follows `serve`, `hello`, `pair`, `join`, `profile`, `session` and `rpc` in
//! desktop/desktop/link/server.mjs.

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock, Weak, atomic::Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::BoxFuture;
use bk_link::crypto::{INFO_DEVICE, INFO_PAIR, Key, b64u, boxed, clean_code, hkdf32, new_code, unb64u, unbox};
use bk_linkhost::{Edge, EdgeStatus, JoinBox, LinkHost, Rejected};
use bk_linksync::{
    dispatch::{Came, Dispatch},
    sync::{LinkSync, Push, Via},
};
use bk_proto::edge::{Announce, Hello, Listen};
use bytes::Bytes;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    addresses,
    edge::EdgeProcess,
    failures::Failures,
    guests::{Door, GuestHost},
    relay::RelayStatus,
    sessions::{Asked, Bad, Open, Sessions},
    traffic::{Following, Traffic},
};

const PROTOCOL: u32 = 1;
const PAIR_TTL_MS: i64 = 5 * 60_000;
/// How long a code waits to be shown until the process at the edge knows of it.
const TOLD: std::time::Duration = std::time::Duration::from_secs(2);
/// Wrong tries of the open code: a source gets so many, and after so many of everybody together the
/// code is withdrawn. It has 60 bits, so that stays safe.
const TRIES_PER_SOURCE: u32 = 8;
const TRIES_IN_ALL: u32 = 200;
const MAX_SOURCES: usize = 256;
/// A sealed call may carry a part of a file. The steps of pairing are tiny.
const MAX_CALL: usize = 6 * 1024 * 1024;
const MAX_BODY: usize = 64 * 1024;
const MAX_TEAMWORK: usize = 512 * 1024;
/// Failures in ten seconds after which a whole way in is held back, for the network and the relay.
const BACKSTOP_DIRECT: usize = 200;
const BACKSTOP_AWAY: usize = 400;

/// An answer larger than this goes behind the ones a person waits for.
const BULK_BYTES: usize = 256 * 1024;

/// What a device is answered.
#[derive(Clone, Debug)]
pub struct Served {
    pub status: u16,
    pub body: Vec<u8>,
    /// JSON that anybody may read. Otherwise it is sealed.
    pub json: bool,
    /// "interactive", "stream", "screen" or "bulk", for a way on which one waits for another.
    pub priority: Option<&'static str>,
}

/// Why a request isn't served: what a device is told of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Refused(u16, &'static str);

const FAILED: Refused = Refused(500, "failed");

/// Where the sealed pieces of a follow go.
pub trait Pieces: Send + Sync {
    fn is_ready(&self) -> bool;
    fn ready(&self) -> BoxFuture<()>;
    /// Waits until the way is gone.
    fn closed(&self) -> BoxFuture<()> {
        Box::pin(std::future::pending())
    }
    fn pressure(&self) -> f64;
    fn send(&self, piece: Vec<u8>);
}

/// A request as it came.
pub struct Incoming {
    pub route: String,
    pub session: String,
    pub body: Bytes,
    /// Where from: an address, or a tag of the relay's.
    pub from: String,
    pub via: Via,
    pub gone: CancellationToken,
    pub pieces: Option<Arc<dyn Pieces>>,
}

/// Work that another computer of the person's sends over the same way.
pub trait Teamwork: Send + Sync {
    /// What this run of the host is told apart by.
    fn boot(&self) -> Value;
    fn receive(&self, message: Value) -> BoxFuture<std::result::Result<Value, TeamworkRefusal>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TeamworkRefusal {
    Offline,
    Denied,
}

/// The calls of other services, by the route that was given to each.
pub trait Webhooks: Send + Sync {
    /// The status and the answer.
    fn call(&self, route: String, method: String, headers: Map, body: Bytes) -> BoxFuture<(u16, Value)>;
}

/// How the listener is set up.
#[derive(Clone, Debug)]
pub struct Options {
    /// The app and its version, as anybody on the network reads them.
    pub app: String,
    pub version: String,
    /// The one port to use. The one that was used last when there is none, else a free one.
    pub port: Option<u16>,
    pub bind: Option<String>,
    /// More names or addresses to offer phones, such as a public name. The port is this one.
    pub addresses: Vec<String>,
    /// Whether the computer is announced on the local network.
    pub announce: bool,
    /// The relay is this server's own, so what comes through it came straight here.
    pub own_relay: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            app: "botkins".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            port: None,
            bind: None,
            addresses: Vec::new(),
            announce: true,
            own_relay: false,
        }
    }
}

struct Pairing {
    code: String,
    expires_at: i64,
    tries: u32,
    by: Vec<(String, u32)>,
}

struct Ways {
    direct: Failures,
    relay: Failures,
    peer: Failures,
}

pub struct Gate {
    me: Weak<Self>,
    pub link: Arc<LinkHost>,
    sync: Arc<LinkSync>,
    dispatch: Arc<Dispatch>,
    options: Options,
    sessions: Mutex<Sessions>,
    /// The key each device's requests for a session are sealed with, and the public one it is made of.
    keys: Mutex<HashMap<String, (String, Key)>>,
    pairing: Mutex<Option<Pairing>>,
    failures: Mutex<Ways>,
    pub edge: Arc<EdgeProcess>,
    pub traffic: Arc<Traffic>,
    relay: OnceLock<Arc<dyn RelayStatus>>,
    teamwork: OnceLock<Arc<dyn Teamwork>>,
    /// The workspace's half of guest links, and the sessions of the guests who are in.
    guests: OnceLock<Arc<dyn GuestHost>>,
    door: Door,
    webhooks: OnceLock<Arc<dyn Webhooks>>,
    /// What the settings ask for changed: the keeper looks.
    changed: tokio::sync::Notify,
    /// The process at the edge is told who we are by one at a time: what was true never comes after what is.
    introducing: tokio::sync::Mutex<()>,
    /// Told of each session that ends.
    over: Mutex<Vec<SessionOver>>,
}

/// Hears of a session that ended, and of its device.
type SessionOver = Box<dyn Fn(&str, &str) + Send + Sync>;

fn json_answer(status: u16, value: &Value) -> Served {
    Served { status, body: js::stringify(value).into_bytes(), json: true, priority: None }
}

/// The class of an answer: what a person waits for goes before what is large.
fn priority(method: &str, args: &[Value], size: usize) -> &'static str {
    match method {
        "artifacts.read" | "link.device.file" | "exportChatText" | "exportChatPdf" | "exportChatDocx" => "bulk",
        "link.screen.frame" | "link.screen.video.read" | "artifacts.thumbnail" => "screen",
        "link.screen.tab" if args.first().and_then(Value::as_str).is_some_and(|what| matches!(what, "frame" | "show")) => "screen",
        "link.sync" | "link.follow" => "stream",
        _ if size >= BULK_BYTES => "bulk",
        _ => "interactive",
    }
}

/// The box of somebody who asks to join. Each invitation is one try to open it.
struct Knock<'a> {
    public_key: String,
    shared: [u8; 32],
    sealed: &'a str,
    aad: String,
}

impl Knock<'_> {
    fn key(&self, code: &str) -> Key {
        hkdf32(&self.shared, code.as_bytes(), "botkins-join-v1")
    }
}

impl JoinBox for Knock<'_> {
    fn public_key(&self) -> &str {
        &self.public_key
    }

    fn open(&self, code: &str) -> Option<Value> {
        unbox(&self.key(code), self.sealed, &self.aad).ok()
    }
}

/// The way of one follow: each piece is sealed as it goes.
struct Sealing {
    pieces: Arc<dyn Pieces>,
    session: Arc<Open>,
    seq: u64,
    begun: std::sync::atomic::AtomicBool,
    via: Via,
    traffic: Arc<Traffic>,
    _follows: Option<Following>,
}

impl Push for Sealing {
    fn is_ready(&self) -> bool {
        self.pieces.is_ready()
    }

    fn ready(&self) -> BoxFuture<()> {
        self.pieces.ready()
    }

    fn closed(&self) -> BoxFuture<()> {
        self.pieces.closed()
    }

    fn send(&self, text: String, news: bool) {
        let first = !self.begun.swap(true, Ordering::Relaxed);
        self.pieces.send(self.session.seal_piece(self.seq, first, &text));
        self.traffic.piece(self.via, news);
        self.session.touch();
    }

    fn pressure(&self) -> f64 {
        self.pieces.pressure()
    }
}

impl Gate {
    pub fn new(link: Arc<LinkHost>, sync: Arc<LinkSync>, dispatch: Arc<Dispatch>, options: Options) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            link,
            sync,
            dispatch,
            options,
            sessions: Mutex::default(),
            keys: Mutex::default(),
            pairing: Mutex::new(None),
            failures: Mutex::new(Ways { direct: Failures::new(BACKSTOP_DIRECT), relay: Failures::new(BACKSTOP_AWAY), peer: Failures::new(BACKSTOP_AWAY) }),
            edge: Arc::default(),
            traffic: Arc::default(),
            relay: OnceLock::new(),
            teamwork: OnceLock::new(),
            guests: OnceLock::new(),
            door: Door::new(),
            webhooks: OnceLock::new(),
            changed: tokio::sync::Notify::new(),
            introducing: tokio::sync::Mutex::new(()),
            over: Mutex::default(),
        })
    }

    pub fn set_teamwork(&self, teamwork: Arc<dyn Teamwork>) {
        let _ = self.teamwork.set(teamwork);
        self.changed.notify_one();
    }

    /// Lets guests in: people without Botkins who opened a link to one channel. They come through the relay alone.
    pub fn set_guests(&self, guests: Arc<dyn GuestHost>) {
        let _ = self.guests.set(guests);
        self.changed.notify_one();
    }

    /// Where guest links point, for the workspace that makes them.
    fn tell_guests(&self) {
        let Some(guests) = self.guests.get() else { return };
        let address = self.link.relay_settings().map_or(Value::Null, |url| {
            let room = bk_team::relay_key::room_of(&self.link.store.relay_key().public_key);
            json!({ "url": url, "room": room, "key": b64u(&self.identity().1.public) })
        });
        guests.address(address);
    }

    pub fn set_webhooks(&self, webhooks: Arc<dyn Webhooks>) {
        let _ = self.webhooks.set(webhooks);
    }

    /// Told of each session that ends: its number, and its device.
    pub fn on_session_over(&self, hear: impl Fn(&str, &str) + Send + Sync + 'static) {
        self.over.lock().push(Box::new(hear));
    }

    /// Who keeps the way through the relay.
    pub fn set_relay(&self, relay: Arc<dyn RelayStatus>) {
        let of = relay.clone();
        self.sync.set_relay_pressure(move || of.pressure());
        let _ = self.relay.set(relay);
        self.changed.notify_one();
    }

    // ── what is asked ───────────────────────────────────────────────────────────────────────────

    /// Answers a request. It never fails: whatever goes wrong is told as a status.
    pub async fn serve(&self, asked: Incoming) -> Served {
        match self.answer(asked).await {
            Ok(served) => served,
            Err(Refused(status, code)) => json_answer(status, &json!({"error": code})),
        }
    }

    async fn answer(&self, asked: Incoming) -> std::result::Result<Served, Refused> {
        match &*asked.route {
            "hello" => Ok(json_answer(200, &self.hello(asked.via))),
            "profile" => self.profile(&asked).await,
            "rpc" => {
                // The device may have been removed while its call was on the way.
                let session = self.known(&asked.session).ok_or(Refused(401, "session"))?;
                if asked.body.len() > MAX_CALL {
                    return Err(Refused(413, "too_large"));
                }
                self.call(session, asked).await
            }
            "pair" | "join" | "session" => self.enter(&asked).await,
            _ => Err(Refused(404, "not_found")),
        }
    }

    /// What anybody may know. Through the relay everybody who knows the room can knock, so there it
    /// is only what pairing needs, and not whether a code is open.
    pub fn hello(&self, via: Via) -> Value {
        let (server_id, public_key) = self.link.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let mut hello = json!({"botkins": PROTOCOL, "serverId": server_id, "publicKey": public_key});
        if via == Via::Direct {
            hello.put("name", self.link.store.name());
            hello.put("app", &*self.options.app);
            hello.put("version", &*self.options.version);
            hello.put("pairing", self.pairing_until() > now_ms());
        }
        hello.set("join", (self.join_until() > now_ms()).then_some(true));
        hello.set("teamworkBoot", self.teamwork.get().map(|teamwork| teamwork.boot()));
        hello
    }

    fn pairing_until(&self) -> i64 {
        self.pairing.lock().as_ref().map_or(0, |pairing| pairing.expires_at)
    }

    fn join_until(&self) -> i64 {
        let team = self.link.store.team();
        let live = team.list("invites").iter().filter(|invite| self.link.live_invite(invite));
        live.filter_map(|invite| invite.whole("expiresAt")).max().unwrap_or(0)
    }

    /// Whether there is such a session, whose device is still one of ours.
    pub fn known(&self, id: &str) -> Option<Arc<Open>> {
        let session = self.sessions.lock().get(id)?;
        self.link.principal(&session.device).map(|_| session)
    }

    /// Whether what came this way came straight here, or through this server's own relay.
    fn came_straight(&self, via: Via) -> bool {
        via == Via::Direct || (via == Via::Relay && self.options.own_relay && self.link.relay_settings().is_some())
    }

    /// The steps that nobody has proved anything for yet. Each way in has its own count of failures:
    /// the relay can't use up the network's allowance, nor the other way round.
    async fn enter(&self, asked: &Incoming) -> std::result::Result<Served, Refused> {
        let of = |ways: &mut Ways, look: &dyn Fn(&mut Failures) -> bool| {
            look(match asked.via {
                Via::Direct => &mut ways.direct,
                Via::Relay => &mut ways.relay,
                Via::Peer => &mut ways.peer,
            })
        };
        let blocked = || of(&mut self.failures.lock(), &|failures| failures.blocks(&asked.from));
        let tripped = || of(&mut self.failures.lock(), &|failures| failures.tripped());
        let route = &*asked.route;
        // A source over its limit waits. A session isn't held back before it proved nothing: a
        // stranger behind the same address as a real phone can't keep that out.
        match route {
            "pair" if blocked() => return Err(Refused(429, "pair_wait")),
            "join" if blocked() => return Err(Refused(429, "join_wait")),
            _ => {}
        }
        let bad = |status: u16, code: &'static str| if route == "session" && blocked() { Refused(429, "slow_down") } else { Refused(status, code) };
        let outcome = async {
            if asked.body.len() > MAX_BODY {
                return Err(bad(413, "too_large"));
            }
            let message: Value = serde_json::from_slice(&asked.body).map_err(|_| bad(400, "bad_json"))?;
            if route == "session" {
                return self.session(&message, asked.via, &blocked, &tripped).await;
            }
            // New devices are what a flood from many sources is after.
            if tripped() {
                return Err(Refused(429, "slow_down"));
            }
            let source = format!("{}:{}", way(asked.via), asked.from);
            let straight = self.came_straight(asked.via);
            if route == "pair" { self.pair(&message, &source, straight) } else { self.join(&message, &source, straight) }
        }
        .await;
        // Only a failure counts, not one who is waiting already, nor an outage of our own.
        if let Err(Refused(status, _)) = outcome
            && !matches!(status, 429 | 500..)
        {
            of(&mut self.failures.lock(), &|failures| {
                failures.add(&asked.from);
                false
            });
        }
        outcome.map(|answer| json_answer(200, &answer))
    }

    fn identity(&self) -> (String, bk_link::crypto::KeyPair) {
        (self.link.store.read(|data| data.server_id.clone()), self.link.store.identity())
    }

    /// A device that knows the open code becomes the owner's.
    fn pair(&self, message: &Value, source: &str, straight: bool) -> std::result::Result<Value, Refused> {
        let code = {
            let held = self.pairing.lock();
            let open = held.as_ref().filter(|pairing| pairing.expires_at > now_ms()).ok_or(Refused(403, "pair_closed"))?;
            // Told to wait even with the right code, so a phone can say that these were too many tries.
            if open.by.iter().any(|(name, tries)| name == source && *tries >= TRIES_PER_SOURCE) {
                return Err(Refused(429, "pair_wait"));
            }
            open.code.clone()
        };
        let (server_id, keys) = self.identity();
        let theirs = unb64u(message.text("publicKey").unwrap_or_default()).map_err(|_| Refused(400, "bad_key"))?;
        let shared = keys.agree(&theirs).map_err(|_| Refused(400, "bad_key"))?;
        let key = hkdf32(&shared, clean_code(&code).as_bytes(), INFO_PAIR);
        let Ok(hello) = unbox(&key, message.text("box").unwrap_or_default(), &format!("pair:{server_id}")) else {
            self.wrong_code(&code, source);
            return Err(Refused(403, "pair_failed"));
        };
        // The code is good once. Of two that know it, the first one has it.
        let won = self.pairing.lock().take_if(|pairing| pairing.code == code).is_some();
        if !won {
            return Err(Refused(403, "pair_closed"));
        }
        self.hello_changed();
        let answer = self.link.paired(&hello, &theirs, straight).map_err(|error| {
            tracing::warn!("a device could not be paired: {error}");
            FAILED
        })?;
        self.boxed(&key, &answer, &format!("paired:{server_id}"))
    }

    fn wrong_code(&self, code: &str, source: &str) {
        let mut held = self.pairing.lock();
        let Some(open) = held.as_mut().filter(|pairing| pairing.code == code) else { return };
        let before = open.by.iter().position(|(name, _)| name == source).map_or(0, |at| open.by.remove(at).1);
        open.by.push((source.to_owned(), before + 1));
        let over = open.by.len().saturating_sub(MAX_SOURCES);
        open.by.drain(..over);
        open.tries += 1;
        if open.tries >= TRIES_IN_ALL {
            *held = None;
            drop(held);
            self.hello_changed();
        }
    }

    fn boxed(&self, key: &Key, answer: &Value, aad: &str) -> std::result::Result<Value, Refused> {
        Ok(json!({"box": boxed(key, answer, aad).map_err(|_| FAILED)?}))
    }

    /// Somebody with an invitation asks to join the team.
    fn join(&self, message: &Value, source: &str, straight: bool) -> std::result::Result<Value, Refused> {
        let (server_id, keys) = self.identity();
        let theirs = unb64u(message.text("key").unwrap_or_default()).ok().filter(|key| key.len() == 32).ok_or(Refused(400, "bad_key"))?;
        // Whoever is the owner's already is told so, with no key agreed.
        let shared = keys.agree(&theirs).map_err(|_| Refused(400, "bad_key"))?;
        let knock = Knock { public_key: b64u(&theirs), shared, sealed: message.text("box").unwrap_or_default(), aad: format!("join:{server_id}") };
        let joined = self.link.join(&knock, source, straight).map_err(|refusal| Refused(refusal.status, refusal.code))?;
        self.boxed(&knock.key(&joined.code), &joined.answer, &format!("joined:{server_id}"))
    }

    /// A device of a person's profile, or work of another of their computers.
    async fn profile(&self, asked: &Incoming) -> std::result::Result<Served, Refused> {
        if asked.body.len() > MAX_TEAMWORK {
            return Err(Refused(413, "too_large"));
        }
        let message: Value = serde_json::from_slice(&asked.body).map_err(|_| Refused(400, "bad_json"))?;
        if message.at("guest").as_f64() == Some(1.0) {
            let guests = self.guests.get().filter(|_| asked.via == Via::Relay).ok_or(Refused(404, "not_found"))?;
            let answer = self.door.receive(guests.as_ref(), &self.identity().1, &message, &asked.from).await;
            return Ok(json_answer(200, &answer));
        }
        if message.whole("teamwork") == Some(1) {
            let teamwork = self.teamwork.get().ok_or(Refused(403, "teamwork_unavailable"))?;
            return match teamwork.receive(message).await {
                Ok(answer) => Ok(json_answer(200, &answer)),
                Err(TeamworkRefusal::Offline) => Err(Refused(503, "teamwork_unavailable")),
                Err(TeamworkRefusal::Denied) => Err(Refused(403, "teamwork_unavailable")),
            };
        }
        if asked.body.len() > MAX_BODY {
            return Err(Refused(413, "too_large"));
        }
        let public_key = message.text("publicKey").unwrap_or_default();
        let theirs = unb64u(public_key).map_err(|_| Refused(400, "bad_key"))?;
        let sealed = message.text("box").filter(|_| theirs.len() == 32).ok_or(Refused(400, "bad_profile"))?;
        let (server_id, keys) = self.identity();
        let shared = keys.agree(&theirs).map_err(|_| Refused(400, "bad_key"))?;
        let key = hkdf32(&shared, server_id.as_bytes(), "botkins/profile/v1");
        let request = unbox(&key, sealed, &format!("profile:{server_id}")).map_err(|_| Refused(403, "profile_denied"))?;
        let answer = self.link.enroll_profile(&request, public_key, &theirs).await.map_err(|rejected| match rejected {
            Rejected::Refused(refusal) => Refused(refusal.status, refusal.code),
            Rejected::Failed(error) => {
                tracing::warn!("a device of a profile could not be let in: {}", error.message());
                FAILED
            }
        })?;
        self.boxed(&key, &answer, &format!("profile-ok:{server_id}")).map(|answer| json_answer(200, &answer))
    }

    /// The key that only this computer and a paired device have.
    pub fn device_key(&self, id: &str) -> Option<Key> {
        self.key_of(id, self.link.store.device(id)?.text("publicKey")?)
    }

    /// The key that a device's requests for a session are sealed with.
    fn key_of(&self, id: &str, public_key: &str) -> Option<Key> {
        let mut keys = self.keys.lock();
        if let Some((of, key)) = keys.get(id)
            && of == public_key
        {
            return Some(*key);
        }
        let shared = self.link.store.identity().agree(&unb64u(public_key).ok()?).ok()?;
        let key = hkdf32(&shared, id.as_bytes(), INFO_DEVICE);
        keys.insert(id.to_owned(), (public_key.to_owned(), key));
        Some(key)
    }

    /// Whether the account still knows this device of a profile. One that it revoked is forgotten.
    async fn is_active(&self, device: &str) -> std::result::Result<bool, Refused> {
        self.link.profile_device_allowed(device).await.map_err(|refusal| Refused(refusal.status, refusal.code))
    }

    /// Opens a session for a device that proves its key. One that does is served however many others
    /// failed: only one that fails, or that nobody knows, is held back.
    async fn session(
        &self,
        message: &Value,
        _via: Via,
        blocked: &(dyn Fn() -> bool + Sync),
        tripped: &(dyn Fn() -> bool + Sync),
    ) -> std::result::Result<Value, Refused> {
        let id = js::string(message.at("device"));
        let known = self.link.store.device(&id).and_then(|device| Some((device.text("publicKey")?.to_owned(), device)));
        let Some((public_key, device)) = known else {
            return Err(if blocked() || tripped() { Refused(429, "slow_down") } else { Refused(403, "unknown_device") });
        };
        let (server_id, _) = self.identity();
        let key = self.key_of(&id, &public_key).ok_or(FAILED)?;
        let bad = || if blocked() { Refused(429, "slow_down") } else { Refused(403, "bad_session") };
        let hello = unbox(&key, message.text("box").unwrap_or_default(), &format!("session:{server_id}")).map_err(|_| bad())?;
        let asked = match (hello.text("eph"), hello.text("nonce")) {
            (Some(eph), Some(nonce)) if message.text("eph") == Some(eph) => Asked { eph: eph.to_owned(), nonce: nonce.to_owned() },
            _ => return Err(bad()),
        };
        if !self.is_active(&id).await? {
            return Err(Refused(403, "profile_revoked"));
        }
        let member = device.filled("memberId").map(str::to_owned);
        let (comes, made, gone) = {
            let mut sessions = self.sessions.lock();
            let comes = !bk_linkhost::devices::is_live(sessions.live().at(&id));
            let made = sessions.begin(&id, member, &key, &asked, |session| self.sync.session(session, &id)).ok_or_else(bad)?;
            (comes, made, sessions.prune())
        };
        self.let_go(&gone);
        self.link.store.touch(&id);
        self.link.status_changed();
        // The other devices show which of them are here.
        if comes {
            self.link.changed();
        }
        let answer = json!({
            "session": made.session.id, "eph": made.eph, "nonce": made.nonce, "epoch": self.sync.epoch(), "hosts": self.link.hosts(),
            "uploadOffsets": true, "directUploads": true, "syncPages": 1,
        });
        self.boxed(&key, &answer, &format!("session-ok:{server_id}"))
    }

    /// Opens a call, has it answered and seals the answer.
    async fn call(&self, session: Arc<Open>, asked: Incoming) -> std::result::Result<Served, Refused> {
        if !self.is_active(&session.device).await? {
            self.end(&session.id);
            return Err(Refused(403, "profile_revoked"));
        }
        let call = session.open(&asked.body).map_err(|bad| match bad {
            Bad::Short => Refused(400, "short"),
            Bad::Replay => Refused(400, "replay"),
            Bad::Sealed => Refused(400, "sealed"),
        })?;
        self.link.store.touch(&session.device);
        self.sync.heard(&session.device);
        self.traffic.call(asked.via, asked.via == Via::Direct && addresses::is_tailnet(&asked.from), &call.method, &call.args);
        let push = asked.pieces.map(|pieces| {
            let kind = (call.method == "link.follow").then(|| self.link.store.device(&session.device)).flatten();
            Arc::new(Sealing {
                pieces,
                session: session.clone(),
                seq: call.seq,
                begun: std::sync::atomic::AtomicBool::new(false),
                via: asked.via,
                traffic: self.traffic.clone(),
                _follows: kind.map(|device| self.traffic.follow(device.text("kind").unwrap_or_default(), asked.via)),
            }) as Arc<dyn Push>
        });
        let kind = {
            let args = &call.args;
            let (method, screen) = (call.method.clone(), args.first().filter(|_| call.method == "link.screen.tab").cloned());
            move |size: usize| priority(&method, screen.as_slice(), size)
        };
        let came = Came { session: session.sync.clone(), seq: Some(call.seq), via: asked.via, gone: asked.gone, push };
        let text = self.dispatch.answer(came, &call.method, call.args).await;
        let body = session.seal_answer(call.seq, &text);
        let priority = Some(kind(body.len()));
        Ok(Served { status: 200, body, json: false, priority })
    }

    /// Answers another service's call.
    pub async fn webhook(&self, route: String, method: String, headers: Map, body: Bytes) -> Served {
        match self.webhooks.get() {
            Some(webhooks) => {
                let (status, answer) = webhooks.call(route, method, headers, body).await;
                json_answer(status, &answer)
            }
            None => json_answer(404, &json!({"error": "not_found"})),
        }
    }

    // ── sessions ────────────────────────────────────────────────────────────────────────────────

    fn let_go(&self, sessions: &[Arc<Open>]) {
        for session in sessions {
            self.sync.end_session(&session.id);
            self.edge.session_over(&session.id);
        }
        for hear in self.over.lock().iter() {
            sessions.iter().for_each(|session| hear(&session.id, &session.device));
        }
    }

    fn end(&self, id: &str) {
        let ended = self.sessions.lock().end(id);
        self.let_go(ended.as_slice());
    }

    // ── keeping the sockets as the settings are ─────────────────────────────────────────────────

    fn hello_changed(&self) {
        self.changed.notify_one();
        self.link.status_changed();
    }

    fn wanted(&self) -> Option<Listen> {
        if !self.link.enabled() {
            return None;
        }
        let (server_id, port) = self.link.store.read(|data| (data.server_id.clone(), data.port));
        let announce = self.options.announce.then(|| Announce { name: self.link.store.name(), server_id });
        // A port that was asked for by number is used as given.
        let (port, fallback) = self.options.port.map_or((port, true), |port| (port, false));
        Some(Listen { port, fallback, bind: self.options.bind.clone(), announce })
    }

    /// Tells the process at the network's edge who this computer is, for whoever asks there.
    async fn introduce(&self) {
        let _turn = self.introducing.lock().await;
        let hello = self.hello(Via::Direct);
        let mut known = hello.as_object().cloned().unwrap_or_default();
        known.shift_remove("pairing");
        self.edge.say_hello(Hello { hello: known, pairing_until: self.pairing_until(), join_until: self.join_until() }).await;
    }

    /// Listens as it is asked, and keeps the port that was found, so that the address a phone saved
    /// still works after the next start.
    async fn listen(&self, wanted: &Listen) -> Result<()> {
        // Before anybody can ask: a phone that finds a computer without a name takes it for another.
        self.introduce().await;
        let port = self.edge.listen(wanted).await?;
        if self.options.port.is_none() && port != wanted.port {
            self.link.store.change(|data| data.port = port)?;
        }
        self.link.status_changed();
        Ok(())
    }

    /// Keeps the listener, what anybody may know, and the relay as the settings say, whenever they
    /// change and whenever the process at the edge starts anew. Runs until the host closes.
    pub async fn keep(self: Arc<Self>, closing: CancellationToken) {
        const AGAIN: std::time::Duration = std::time::Duration::from_secs(5);
        let mut arrivals = self.edge.arrivals();
        loop {
            let mut again = false;
            if self.edge.is_here() {
                // In this order: what listens now was either saved as on before, or is still being turned on.
                let listens = self.edge.listens().is_some();
                let opening = self.link.is_opening();
                match self.wanted() {
                    Some(wanted) => {
                        // Moved by a free port that was found before.
                        let now = self.edge.listens();
                        let same = now
                            .as_ref()
                            .is_some_and(|now| now.announce == wanted.announce && now.bind == wanted.bind && (now.port == wanted.port || wanted.port == 0));
                        if !same && let Err(error) = self.listen(&wanted).await {
                            tracing::warn!("phones can't be listened for: {}", error.message());
                            again = true;
                        }
                    }
                    None if listens && !opening => {
                        self.edge.quiet().await;
                        self.end_everybody();
                        self.link.status_changed();
                    }
                    None => {}
                }
                self.introduce().await;
            }
            if let Some(relay) = self.relay.get() {
                relay.apply();
            }
            self.tell_guests();
            tokio::select! {
                () = closing.cancelled() => return,
                () = self.changed.notified() => {}
                changed = arrivals.changed() => if changed.is_err() { return },
                () = tokio::time::sleep(AGAIN), if again => {}
            }
        }
    }

    fn end_everybody(&self) {
        self.pairing.lock().take();
        let ended = self.sessions.lock().end_of(None);
        self.let_go(&ended);
    }

    /// The computer woke, perhaps on another network: the ways to it are looked at again at once.
    pub fn woke(&self) {
        if let Some(relay) = self.relay.get() {
            relay.look_again();
        }
        self.edge.announce_again();
    }

    /// How the announcement on the local network stands: "off", "starting", "on", "blocked" or "failed".
    pub fn nearby(&self) -> String {
        self.edge.nearby()
    }

    /// Something of the Link that only the person sees changed.
    pub(crate) fn shown(&self) {
        self.link.status_changed();
    }

    /// The process at the edge lost its listener: it is asked for a new one.
    pub(crate) fn lost(&self) {
        self.changed.notify_one();
        self.link.status_changed();
    }

    /// The open code as the person is shown it. The link in it holds every way to this computer.
    fn pairing_shown(&self, code: &str, expires_at: i64, mut hosts: Vec<String>) -> Value {
        let (server_id, public_key) = self.link.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        hosts.extend(self.link.relay_entry());
        let url = bk_link::pairing_url(&server_id, &public_key, code, &hosts, &self.link.store.name());
        json!({"code": code, "expiresAt": expires_at, "url": url})
    }

    /// The addresses of this computer on the local network, and `host:port` of each.
    fn reached(&self) -> (Vec<Value>, Vec<String>) {
        let Some(listens) = self.edge.listens() else { return (Vec::new(), Vec::new()) };
        let addresses = addresses::reachable();
        let named = self.options.addresses.iter().map(String::as_str);
        let hosts = addresses.iter().filter_map(|entry| entry.text("address")).chain(named).map(|address| format!("{address}:{}", listens.port)).collect();
        (addresses, hosts)
    }

    fn open_code(&self, ttl_ms: i64) -> Result<Value> {
        if self.edge.listens().is_none() {
            return Err(Error::new("Turn on phone access first."));
        }
        let code = new_code(12).map_err(|error| Error::system(error.to_string()))?;
        let expires_at = now_ms() + ttl_ms;
        *self.pairing.lock() = Some(Pairing { code: code.clone(), expires_at, tries: 0, by: Vec::new() });
        self.hello_changed();
        // Everybody who shows it hears when it is over.
        let (me, own) = (self.me.clone(), code.clone());
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(u64::try_from(ttl_ms).unwrap_or(0))).await;
            if let Some(gate) = me.upgrade() {
                let over = gate.pairing.lock().take_if(|pairing| pairing.code == own).is_some();
                if over {
                    gate.hello_changed();
                }
            }
        });
        Ok(self.pairing_shown(&code, expires_at, self.reached().1))
    }
}

fn way(via: Via) -> &'static str {
    match via {
        Via::Direct => "http",
        Via::Peer => "peer",
        Via::Relay => "relay",
    }
}

impl Edge for Gate {
    fn configure(&self) {
        // A device whose key changed or that is gone has no key here either.
        self.keys.lock().retain(|id, (of, _)| self.link.store.device(id).is_some_and(|device| device.text("publicKey") == Some(&**of)));
        self.changed.notify_one();
    }

    fn start_pairing(&self, ttl_ms: Option<u64>) -> BoxFuture<Result<Value>> {
        let ttl = ttl_ms.and_then(|ttl| i64::try_from(ttl).ok()).unwrap_or(PAIR_TTL_MS);
        let opened = self.open_code(ttl);
        let me = self.me.clone();
        Box::pin(async move {
            // The process at the edge says by itself whether a code is open, and a phone can ask it as
            // soon as the code is shown.
            if opened.is_ok()
                && let Some(gate) = me.upgrade()
            {
                let _ = tokio::time::timeout(TOLD, gate.introduce()).await;
            }
            opened
        })
    }

    fn cancel_pairing(&self) {
        if self.pairing.lock().take().is_some() {
            self.hello_changed();
        }
    }

    fn open(&self) -> BoxFuture<Result<()>> {
        let me = self.me.clone();
        Box::pin(async move {
            let gate = me.upgrade().ok_or_else(|| Error::new("Phone access is still opening. Try again."))?;
            let (server_id, port) = gate.link.store.read(|data| (data.server_id.clone(), data.port));
            let announce = gate.options.announce.then(|| Announce { name: gate.link.store.name(), server_id });
            let (port, fallback) = gate.options.port.map_or((port, true), |port| (port, false));
            gate.listen(&Listen { port, fallback, bind: gate.options.bind.clone(), announce }).await
        })
    }

    fn end_sessions(&self, device: &str) {
        let ended = {
            let mut sessions = self.sessions.lock();
            if self.link.store.device(device).is_none() {
                sessions.forget(device);
            }
            sessions.end_of(Some(device))
        };
        self.let_go(&ended);
    }

    fn status(&self) -> EdgeStatus {
        let (addresses, hosts) = self.reached();
        let open = self.pairing.lock().as_ref().filter(|pairing| pairing.expires_at > now_ms()).map(|pairing| (pairing.code.clone(), pairing.expires_at));
        let relay = self.relay.get();
        EdgeStatus {
            listening: self.edge.listens().is_some(),
            port: self.edge.listens().map_or(0, |listens| listens.port),
            pairing: open.map(|(code, expires_at)| self.pairing_shown(&code, expires_at, hosts.clone())),
            addresses,
            hosts,
            relay_connected: relay.is_some_and(|relay| relay.is_connected()),
            relay_problem: relay.and_then(|relay| relay.problem()),
            live: self.live(),
        }
    }

    fn live(&self) -> Map {
        self.sessions.lock().live()
    }
}
