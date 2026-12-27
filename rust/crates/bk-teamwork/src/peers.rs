//! Host-to-host teamwork: the owner's computers asking each other for teammates and jobs.
//!
//! Follows teamwork-peers.mjs. A peer has its own keys and a short list of operations; it never
//! becomes a paired device. The profile service says which computers belong to the owner, and
//! what it says is checked again before anything is acted on or revealed. Sealing is the Link's
//! ([`bk_link::crypto`]); what is not in this crate (the profile service, finding a computer's
//! address, the HTTP post, the handlers of an operation) is behind [`Profile`], [`Transport`] and
//! [`Handlers`].

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use bk_core::BoxFuture;
use bk_link::crypto::{KeyPair, b64u, boxed, hkdf32, random, unb64u, unbox};
use parking_lot::Mutex;

use crate::text::sha256_hex;

/// What teamwork asks of the other computers.
pub trait Peers: Send + Sync {
    /// Whether this computer is linked to an owner profile now.
    fn available(&self) -> bool {
        false
    }
    fn self_id(&self) -> String {
        String::new()
    }
    /// The owner's other computers, with the pin of each when asked.
    fn hosts(&self, _with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// One operation on one computer. A computer that can't be reached ends with code `TEAMWORK_OFFLINE`.
    fn call(&self, _server: &str, _operation: &str, _payload: Value, _pin: Option<&str>) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("These computers must both belong to the same Botkins profile.")) })
    }
}

/// A computer of the owner.
#[derive(Clone, Debug, PartialEq)]
pub struct PeerHost {
    pub server_id: String,
    pub name: String,
    pub pin: Option<String>,
}

pub struct NoPeers;

impl Peers for NoPeers {}

/// The message that says a computer can't be reached now.
pub const OFFLINE: &str = "The computer or profile service is temporarily unreachable.";
pub const OFFLINE_CODE: &str = "TEAMWORK_OFFLINE";

pub fn offline() -> Error {
    Error::coded(OFFLINE_CODE, OFFLINE)
}

pub fn is_offline(error: &Error) -> bool {
    error.code() == Some(OFFLINE_CODE)
}

fn denied() -> Error {
    Error::new("These computers must both belong to the same Botkins profile.")
}

/// Every operation a peer may ask for.
pub const OPERATIONS: &[&str] = &[
    "list",
    "submit",
    "status",
    "cancel",
    "capabilities",
    "job.submit",
    "job.status",
    "job.cancel",
    "job.answer",
    "control.status",
    "control.submit",
    "control.poll",
    "control.cancel",
    "channel.bots",
    "channel.submit",
    "channel.status",
    "channel.cancel",
    "channel.later",
    "migrate.begin",
    "migrate.chunk",
    "migrate.blob.start",
    "migrate.blob.chunk",
    "migrate.blob.commit",
    "migrate.commit",
    "migrate.verify",
    "migrate.activate",
    "migrate.rollback",
    "simulator.rpc",
];
/// The ones the node host answers.
pub const NODE_OPERATIONS: &[&str] = &[
    "capabilities",
    "job.submit",
    "job.status",
    "job.cancel",
    "job.answer",
    "control.status",
    "control.submit",
    "control.poll",
    "control.cancel",
    "migrate.begin",
    "migrate.chunk",
    "migrate.blob.start",
    "migrate.blob.chunk",
    "migrate.blob.commit",
    "migrate.commit",
    "migrate.verify",
    "migrate.activate",
    "migrate.rollback",
    "simulator.rpc",
];
pub const CHANNEL_OPERATIONS: &[&str] = &["channel.bots", "channel.submit", "channel.status", "channel.cancel", "channel.later"];
const TRACKED: &[&str] = &["submit", "status", "job.submit", "job.status", "job.answer", "control.submit", "control.poll", "channel.submit", "channel.status"];
const CANCELS: &[&str] = &["cancel", "job.cancel", "control.cancel", "channel.cancel"];

/// How long a request may be from the clock, and how long the directory is kept for status polls.
const WINDOW_MS: i64 = 60_000;
const STATUS_CACHE: Duration = Duration::from_secs(10);
const MAX_REPLY_BYTES: usize = 1024 * 1024;
const MAX_ACTIVE: usize = 24;
const MAX_USED: usize = 4096;
const MAX_BODY: usize = 512 * 1024;

fn is_pending(value: Option<&Value>) -> bool {
    value.is_some_and(|value| matches!(value.text("status"), Some("pending") | Some("working")))
}

/// Whether a job or turn that still works has something to show already: what it printed, a question, or interim lines
/// of a channel's turn that the computer that asks hasn't got (it says how many it has, `told`). Without it only the
/// status travels, and the other computer isn't looked up again.
fn tells_more(value: Option<&Value>, told: usize) -> bool {
    value.is_some_and(|value| value.truthy("output") || value.truthy("ask") || value.list("lines").len() > told)
}

fn told(payload: &Value) -> usize {
    payload.at("told").as_u64().and_then(|told| usize::try_from(told).ok()).unwrap_or(0)
}

fn valid_key(value: &str) -> bool {
    value.len() == 43
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && unb64u(value).map(|bytes| b64u(&bytes) == value).unwrap_or(false)
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && js::len(value) <= 160
}

fn valid_nonce(value: &str) -> bool {
    value.len() == 22 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn nonce() -> Result<String> {
    random::<16>().map(|bytes| b64u(&bytes)).map_err(|error| Error::system(error.to_string()))
}

/// `routeAddress`: an address a computer offers, when it is one we may try.
pub fn route_address(route: &Value) -> Option<String> {
    let route = route.as_str()?;
    if js::len(route) > 320 {
        return None;
    }
    let bracketed = regex::Regex::new(r"^\[([^\]]+)\]:([0-9]{1,5})$").ok()?;
    if let Some(found) = bracketed.captures(route) {
        let port: u32 = found[2].parse().ok()?;
        if found[1].parse::<std::net::Ipv6Addr>().is_ok() && port > 0 && port <= 65535 {
            return Some(route.to_owned());
        }
    }
    let plain = regex::RegexBuilder::new(r"^[a-z0-9.-]+(:[0-9]{1,5})?$").case_insensitive(true).build().ok()?;
    if !route.starts_with("relay!") && !plain.is_match(route) {
        return None;
    }
    Some(route.trim().to_lowercase())
}

/// The identity that pins one computer to another: change either's key and the pin changes.
pub fn pin_for(profile: &str, source: (&str, &str), target: (&str, &str)) -> String {
    sha256_hex(&js::stringify(&json!([profile, source.0, source.1, target.0, target.1])))
}

fn session_key(keys: &KeyPair, other_key: &str, profile: &str, source: &str, target: &str) -> Result<[u8; 32]> {
    let shared = keys.agree(&unb64u(other_key).map_err(|_| denied())?).map_err(|_| denied())?;
    Ok(hkdf32(&shared, js::stringify(&json!([profile, source, target])).as_bytes(), "botkins/teamwork-host/v1"))
}

// ── what is outside this crate ──────────────────────────────────────────────────────────────────

/// A row of the owner's directory of computers.
#[derive(Clone, Debug)]
pub struct Row {
    pub server_id: String,
    pub server_key: String,
    pub name: String,
    /// Addresses it may be reached at.
    pub hosts: Vec<Value>,
    /// A member's computer (a team member's), which never counts.
    pub member: bool,
}

/// What the profile service gives.
pub struct Home {
    pub profile_id: String,
    pub hosts: Vec<Row>,
}

/// This computer's link to the owner's profile.
pub trait Profile: Send + Sync {
    /// The owner's profile id, when this computer is linked to it and signed in.
    fn owner(&self) -> Result<String>;
    fn token(&self) -> Option<String>;
    fn home(&self, token: &str) -> BoxFuture<Result<Home>>;
    fn server_id(&self) -> String;
    fn keys(&self) -> KeyPair;
}

/// Finding a computer and talking to it.
pub trait Transport: Send + Sync {
    /// Picks the address that answers for `remote`: `(host, teamwork boot nonce)`.
    fn find(&self, routes: Vec<String>, remote: &Row) -> BoxFuture<Result<(String, String)>>;
    /// Posts the body and gives the status and the JSON of the answer.
    fn post(&self, host: &str, body: String, timeout: Duration) -> BoxFuture<Result<(u16, Value)>>;
}

/// The computer that sent a request, as the directory knows it.
#[derive(Clone, Debug)]
pub struct Peer {
    pub profile_id: String,
    pub server_id: String,
    pub server_key: String,
    pub name: String,
    pub target_id: String,
    pub target_key: String,
    pub target_name: String,
}

/// What answers a request that arrived: the node host, the channels, and host dispatch.
pub trait Handlers: Send + Sync {
    fn node(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>>;
    fn channel(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>>;
    /// `verify` checks again that the computer is still the owner's: dispatch asks it before it
    /// starts work for the peer and while it does.
    fn dispatch(&self, peer: Peer, verify: Verify, operation: String, payload: Value) -> BoxFuture<Result<Value>>;
}

/// Checks the directory again for the computer that sent a request.
pub type Verify = Arc<dyn Fn() -> BoxFuture<Result<()>> + Send + Sync>;

/// What a computer tells another before the request: the boot nonce a request must carry.
struct Directory {
    profile_id: String,
    local: Row,
    rows: Vec<Row>,
}

impl Directory {
    fn unique(&self, id: &str) -> Result<&Row> {
        let found: Vec<&Row> = self.rows.iter().filter(|row| row.server_id == id).collect();
        match found.as_slice() {
            [row] if !row.member && valid_id(&row.server_id) && valid_key(&row.server_key) => Ok(row),
            _ => Err(denied()),
        }
    }

    fn other(&self, id: &str) -> Result<&Row> {
        let remote = self.unique(id)?;
        if remote.server_id == self.local.server_id || remote.server_key == self.local.server_key {
            return Err(denied());
        }
        Ok(remote)
    }
}

struct Cached {
    token: String,
    until: Instant,
    profile: String,
    rows: Vec<Row>,
}

struct Inner {
    profile: Arc<dyn Profile>,
    transport: Arc<dyn Transport>,
    handlers: Arc<dyn Handlers>,
    /// What a request must carry, so one from before this run is refused.
    boot: String,
    used: Mutex<HashMap<String, i64>>,
    active: Mutex<usize>,
    cached: Mutex<Option<Cached>>,
}

impl Inner {
    fn new(profile: Arc<dyn Profile>, transport: Arc<dyn Transport>, handlers: Arc<dyn Handlers>) -> Result<Self> {
        Ok(Self { profile, transport, handlers, boot: nonce()?, used: Mutex::new(HashMap::new()), active: Mutex::new(0), cached: Mutex::new(None) })
    }

    fn owner(&self) -> Result<String> {
        self.profile.owner().map_err(|_| denied())
    }

    /// A pending status carries only its state, so it may come from a read up to ten seconds old;
    /// everything else needs a lookup of its own.
    async fn directory(&self, mode: &str) -> Result<Directory> {
        let profile_id = self.owner()?;
        let token = self.profile.token().ok_or_else(denied)?;
        let cacheable = matches!(mode, "status" | "job.status" | "channel.status" | "simulator.rpc");
        let held = {
            let cached = self.cached.lock();
            cached
                .as_ref()
                .filter(|cached| cacheable && cached.token == token && Instant::now() < cached.until)
                .map(|cached| (cached.profile.clone(), cached.rows.clone()))
        };
        let (profile, rows) = match held {
            Some(held) => held,
            None => {
                *self.cached.lock() = None;
                let home = match self.profile.home(&token).await {
                    Ok(home) => home,
                    Err(error) if matches!(error.code(), Some("401") | Some("403")) => return Err(denied()),
                    Err(_) => return Err(offline()),
                };
                *self.cached.lock() =
                    Some(Cached { token: token.clone(), until: Instant::now() + STATUS_CACHE, profile: home.profile_id.clone(), rows: home.hosts.clone() });
                (home.profile_id, home.hosts)
            }
        };
        if self.owner()? != profile_id || self.profile.token().as_deref() != Some(token.as_str()) || profile != profile_id {
            return Err(denied());
        }
        let mut directory = Directory {
            profile_id,
            local: Row { server_id: String::new(), server_key: String::new(), name: String::new(), hosts: Vec::new(), member: false },
            rows,
        };
        let local = directory.unique(&self.profile.server_id())?.clone();
        if local.server_key != b64u(&self.profile.keys().public) {
            return Err(denied());
        }
        directory.local = local;
        Ok(directory)
    }

    /// Checks again that the computer a reply came from or goes to is still the owner's.
    async fn verify(&self, peer: &Peer) -> Result<()> {
        let directory = self.directory("fresh").await?;
        if directory.profile_id != peer.profile_id
            || directory.local.server_id != peer.target_id
            || directory.local.server_key != peer.target_key
            || directory.other(&peer.server_id)?.server_key != peer.server_key
        {
            return Err(denied());
        }
        Ok(())
    }

    /// A request from another computer: opens it, checks it, runs it and seals the reply.
    async fn receive(self: &Arc<Self>, message: &Value) -> Result<Value> {
        let profile_id = self.owner()?;
        {
            let active = self.active.lock();
            if *active >= MAX_ACTIVE {
                return Err(offline());
            }
        }
        let (public, from, sealed) = (message.text("publicKey").unwrap_or_default(), message.text("from").unwrap_or_default(), message.text("box"));
        let Some(sealed) = sealed else { return Err(denied()) };
        if !valid_key(public) || !valid_id(from) {
            return Err(denied());
        }
        let keys = self.profile.keys();
        let target_id = self.profile.server_id();
        let key = session_key(&keys, public, &profile_id, from, &target_id)?;
        let request = unbox(&key, sealed, "teamwork/request").map_err(|_| denied())?;
        let id = request.text("id").unwrap_or_default().to_owned();
        let at = request.at("at").as_i64();
        let operation = request.text("operation").unwrap_or_default().to_owned();
        let fresh = at.is_some_and(|at| (now_ms() - at).abs() <= WINDOW_MS);
        if request.text("boot") != Some(self.boot.as_str())
            || !valid_nonce(&id)
            || self.used.lock().contains_key(&id)
            || !fresh
            || !OPERATIONS.contains(&operation.as_str())
        {
            return Err(denied());
        }
        *self.active.lock() += 1;
        let result = self.run(&profile_id, &keys, &key, &target_id, from, public, &request, &id, at.unwrap_or(0), &operation).await;
        *self.active.lock() -= 1;
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run(
        self: &Arc<Self>,
        profile_id: &str,
        keys: &KeyPair,
        key: &[u8; 32],
        target_id: &str,
        from: &str,
        public: &str,
        request: &Value,
        id: &str,
        at: i64,
        operation: &str,
    ) -> Result<Value> {
        let directory = self.directory(operation).await?;
        let source = directory.other(from)?;
        if directory.local.server_id != target_id
            || directory.local.server_key != b64u(&keys.public)
            || source.server_key != public
            || profile_id != directory.profile_id
        {
            return Err(denied());
        }
        {
            let now = now_ms();
            let mut used = self.used.lock();
            used.retain(|_, expiry| *expiry >= now);
            if at + WINDOW_MS < now || used.contains_key(id) {
                return Err(denied());
            }
            if used.len() >= MAX_USED {
                return Err(offline());
            }
            used.insert(id.to_owned(), at + WINDOW_MS);
        }
        let peer = Peer {
            profile_id: profile_id.to_owned(),
            server_id: source.server_id.clone(),
            server_key: source.server_key.clone(),
            name: source.name.clone(),
            target_id: target_id.to_owned(),
            target_key: directory.local.server_key.clone(),
            target_name: directory.local.name.clone(),
        };
        let payload = request.at("payload").clone();
        let told = told(&payload);
        let answered = if NODE_OPERATIONS.contains(&operation) {
            self.handlers.node(peer.clone(), operation.to_owned(), payload).await
        } else if CHANNEL_OPERATIONS.contains(&operation) {
            self.handlers.channel(peer.clone(), operation.to_owned(), payload).await
        } else {
            let (me, who) = (self.clone(), peer.clone());
            let verify: Verify = Arc::new(move || {
                let (me, who) = (me.clone(), who.clone());
                Box::pin(async move { me.verify(&who).await })
            });
            self.handlers.dispatch(peer.clone(), verify, operation.to_owned(), payload).await
        };
        let mut reply = match answered {
            Ok(value) => json!({"value": value}),
            Err(error) => {
                let said = if error.message().is_empty() { "The teamwork request failed." } else { error.shown() };
                json!({"error": js::head(said, 360)})
            }
        };
        if TRACKED.contains(&operation) {
            // A pending job's approval (ask) is shown to the owner on the asking computer, so it is sent only after the peer checks out, as output is.
            let value = reply.get("value").cloned();
            if is_pending(value.as_ref()) && !tells_more(value.as_ref(), told) {
                reply = json!({"value": {"status": value.as_ref().map(|value| value.at("status").clone()).unwrap_or(Value::Null)}});
            } else {
                self.verify(&peer).await?;
            }
        }
        if CANCELS.contains(&operation) && reply.truthy("value") {
            reply = json!({"value": {"status": reply.at("value").at("status").clone()}});
        }
        let aad = format!("teamwork/reply/{id}");
        let sealed = boxed(key, &reply, &aad).map_err(|error| Error::system(error.to_string()))?;
        if sealed.len() + 10 > MAX_REPLY_BYTES {
            let small = boxed(key, &json!({"error": "Teamwork response is too large."}), &aad).map_err(|error| Error::system(error.to_string()))?;
            return Ok(json!({"box": small}));
        }
        Ok(json!({"box": sealed}))
    }
}

/// The peer link of this computer.
pub struct LinkPeers(Arc<Inner>);

impl LinkPeers {
    pub fn new(profile: Arc<dyn Profile>, transport: Arc<dyn Transport>, handlers: Arc<dyn Handlers>) -> Result<Arc<Self>> {
        Ok(Arc::new(Self(Arc::new(Inner::new(profile, transport, handlers)?))))
    }

    /// What this computer says in its hello, so a peer's request can name this run.
    pub fn boot(&self) -> &str {
        &self.0.boot
    }

    /// A request from another computer, as it arrived in the body of a profile POST.
    pub async fn receive(&self, message: &Value) -> Result<Value> {
        self.0.receive(message).await
    }
}

impl Peers for LinkPeers {
    fn available(&self) -> bool {
        self.0.profile.owner().is_ok()
    }

    fn self_id(&self) -> String {
        self.0.profile.server_id()
    }

    fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        let me = self.0.clone();
        Box::pin(async move {
            let directory = me.directory("live").await?;
            let mut hosts = Vec::new();
            for row in &directory.rows {
                if let Ok(remote) = directory.other(&row.server_id) {
                    let pin = with_pin.then(|| {
                        pin_for(&directory.profile_id, (&directory.local.server_id, &directory.local.server_key), (&remote.server_id, &remote.server_key))
                    });
                    hosts.push(PeerHost { server_id: remote.server_id.clone(), name: remote.name.clone(), pin });
                }
            }
            Ok(hosts)
        })
    }

    fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
        let (server, operation, pin) = (server.to_owned(), operation.to_owned(), pin.map(str::to_owned));
        let me = self.0.clone();
        Box::pin(async move {
            if !OPERATIONS.contains(&operation.as_str()) {
                return Err(Error::new("Unknown teamwork operation."));
            }
            let directory = me.directory(&operation).await?;
            let remote = directory.other(&server)?.clone();
            let local = directory.local.clone();
            if let Some(pin) = &pin
                && *pin != pin_for(&directory.profile_id, (&local.server_id, &local.server_key), (&remote.server_id, &remote.server_key))
            {
                return Err(denied());
            }
            let routes: Vec<String> = remote.hosts.iter().take(16).filter_map(route_address).collect();
            let (host, boot) = me.transport.find(routes, &remote).await.map_err(|_| offline())?;
            if !valid_nonce(&boot) {
                return Err(Error::new("Update Botkins on the other computer to use host teamwork."));
            }
            if me.owner()? != directory.profile_id {
                return Err(denied());
            }
            let key = session_key(&me.profile.keys(), &remote.server_key, &directory.profile_id, &local.server_id, &server)?;
            let id = nonce()?;
            let told = told(&payload);
            let request = json!({"id": id, "boot": boot, "at": now_ms(), "operation": operation, "payload": payload});
            let sealed = boxed(&key, &request, "teamwork/request").map_err(|error| Error::system(error.to_string()))?;
            let body = js::stringify(&json!({"teamwork": 1, "from": local.server_id, "publicKey": local.server_key, "box": sealed}));
            if body.len() > MAX_BODY {
                return Err(Error::new("That teamwork request is too large."));
            }
            let timeout = if operation == "simulator.rpc" && payload.text("action") == Some("boot") { 45 } else { 12 };
            let (status, sealed) = me.transport.post(&host, body, Duration::from_secs(timeout)).await.map_err(|_| offline())?;
            if status == 429 || status >= 500 {
                return Err(offline());
            }
            if !(200..300).contains(&status) {
                return Err(denied());
            }
            let reply = unbox(&key, sealed.text("box").unwrap_or_default(), &format!("teamwork/reply/{id}")).map_err(|_| denied())?;
            if TRACKED.contains(&operation.as_str()) {
                let value = reply.get("value");
                if is_pending(value) && !tells_more(value, told) {
                    return Ok(json!({"status": value.map(|value| value.at("status").clone()).unwrap_or(Value::Null)}));
                }
                me.verify(&Peer {
                    profile_id: directory.profile_id.clone(),
                    server_id: server.clone(),
                    server_key: remote.server_key.clone(),
                    name: String::new(),
                    target_id: local.server_id.clone(),
                    target_key: local.server_key.clone(),
                    target_name: String::new(),
                })
                .await?;
            }
            if let Some(error) = reply.text("error") {
                return Err(Error::new(error));
            }
            Ok(reply.get("value").cloned().unwrap_or(Value::Null))
        })
    }
}
