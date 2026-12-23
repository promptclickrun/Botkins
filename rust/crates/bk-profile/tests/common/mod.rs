//! What the tests of two real hosts share: a stand-in profile service, a small HTTP server, a host of the profile that answers on a port
//! of its own, and a request made by hand. Nothing leaves the machine.

#![allow(dead_code)]

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::Engine;
use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{BoxFuture, Headless, Opening, Registry, Workspace};
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_gate::gate::{Teamwork, TeamworkRefusal};
use bk_link::crypto::{KeyPair, b64u, boxed, hkdf32, unb64u, unbox};
use bk_linkclient::{keys::Pairing, wire::Fetch};
use bk_linkhost::{Edge, LinkHost, LinkStore};
use bk_profile::{
    HostView, Options, ProfileManager, Remote, Wiring,
    peer_http::PeerHttp,
    peers::{Answers, PeerLink},
};
use bk_relay::net::{Answer, Call as Request, Net, Reply, Unreached};
use bk_teamwork::peers::{Handlers, Peer, Verify};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Semaphore,
};
use tokio_util::sync::CancellationToken;

const DENIED: &str = "These computers must both belong to the same Botkins profile.";

// ── a keychain, a small HTTP server and the profile service ─────────────────────────────────────

pub struct Keys;

impl KeyStore for Keys {
    fn wrap(&self, text: &str) -> Result<String> {
        Ok(format!("sealed:{}", base64::engine::general_purpose::STANDARD.encode(text)))
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(wrapped.strip_prefix("sealed:")?).ok()?;
        Some(Secret::new(String::from_utf8(bytes).ok()?))
    }
}

pub struct Req {
    pub method: String,
    pub path: String,
    pub token: Option<String>,
    pub body: Vec<u8>,
}

pub struct Reply2 {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Reply2 {
    pub fn json(status: u16, body: &Value) -> Self {
        Self { status, body: js::stringify(body).into_bytes() }
    }
}

pub async fn read_request(stream: &mut tokio::net::TcpStream) -> Option<Req> {
    let mut data = Vec::new();
    let mut chunk = [0u8; 8192];
    let end = loop {
        if let Some(at) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&data[..end]).to_string();
    let mut lines = head.lines();
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_owned(), first.next()?.to_owned());
    let (mut length, mut token) = (0usize, None);
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse().ok()?,
            "authorization" => token = value.trim().strip_prefix("Bearer ").map(str::to_owned),
            _ => {}
        }
    }
    while data.len() < end + length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&chunk[..read]);
    }
    Some(Req { method, path, token, body: data[end..end + length].to_vec() })
}

/// Listens on an address that is taken already, and answers each request with `handler`.
pub fn serve<F, Fut>(listener: TcpListener, handler: F)
where
    F: Fn(Req) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Reply2> + Send + 'static,
{
    let handler = Arc::new(handler);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let handler = handler.clone();
            tokio::spawn(async move {
                let Some(request) = read_request(&mut stream).await else { return };
                let reply = handler(request).await;
                let head = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    reply.status,
                    reply.body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&reply.body).await;
                let _ = stream.shutdown().await;
            });
        }
    });
}

pub async fn bind() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let addr = listener.local_addr().expect("an address");
    (listener, addr)
}

/// The profile service: who is signed in with which token, and the computers each profile lists.
#[derive(Default)]
pub struct Service {
    pub tokens: Mutex<HashMap<String, String>>,
    pub rows: Mutex<Vec<(String, Value)>>,
    /// The status the service answers every call with, when it is set.
    pub broken: Mutex<Option<u16>>,
    /// Whether it gives no more tickets for now, as it does to an address that asks more than sixty times a minute.
    pub limited: AtomicBool,
    /// How many tickets it was asked for, those it refused included.
    pub asked: AtomicUsize,
}

impl Service {
    pub fn handle(&self, path: &str, token: Option<&str>, body: &Value) -> (u16, Value) {
        if path == "proofs/issue" {
            self.asked.fetch_add(1, Ordering::SeqCst);
            if self.limited.load(Ordering::SeqCst) {
                return (429, json!({"error": "Too many attempts. Try again in a minute."}));
            }
        }
        if let Some(status) = *self.broken.lock() {
            return (status, json!({"error": "down"}));
        }
        let profile = token.and_then(|token| self.tokens.lock().get(token).cloned());
        let signed = |profile: Option<String>| profile.ok_or((401, json!({"error": "Sign in again."})));
        let answer = match path {
            "home" => signed(profile).map(|profile| {
                let hosts: Vec<Value> = self.rows.lock().iter().filter(|(owner, _)| *owner == profile).map(|(_, row)| row.clone()).collect();
                json!({"profile": {"id": profile}, "hosts": hosts, "devices": [], "pending": []})
            }),
            "hosts/put" => signed(profile).map(|profile| {
                let mut rows = self.rows.lock();
                rows.retain(|(owner, row)| !(*owner == profile && row.text("serverId") == body.text("serverId")));
                rows.push((
                    profile,
                    json!({"serverId": body.at("serverId"), "serverKey": body.at("serverKey"), "name": body.at("name"), "hosts": body.at("hosts")}),
                ));
                json!({})
            }),
            "hosts/remove" => signed(profile).map(|profile| {
                self.rows.lock().retain(|(owner, row)| !(*owner == profile && row.text("serverId") == body.text("serverId")));
                json!({})
            }),
            // A ticket is of the device that asked for it, whichever computer it is for.
            "proofs/issue" => signed(profile).map(|profile| json!({"ticket": format!("{profile}|{}", token.unwrap_or_default())})),
            "proofs/redeem" => {
                let ticket = body.text("ticket").unwrap_or_default();
                let (profile, device) = ticket.split_once('|').unwrap_or_default();
                Ok(json!({"profileId": profile, "deviceId": format!("device-{device}"), "name": "Test Person", "statusKey": format!("status-{device}")}))
            }
            "devices/status" => Ok(json!({"active": true})),
            _ => Err((404, json!({"error": "unknown"}))),
        };
        match answer {
            Ok(value) => (200, value),
            Err(refused) => refused,
        }
    }
}

/// What the Link asks the profile service through: the service itself, with no network.
pub struct ServiceNet(Arc<Service>);

impl Net for ServiceNet {
    fn send(&self, call: Request) -> Reply<'_> {
        let path = call.url.strip_prefix("https://profile.botkins.app/v1/").map(str::to_owned);
        let body = call.body.as_deref().and_then(|body| serde_json::from_slice::<Value>(body).ok()).unwrap_or(Value::Null);
        let answered = path.map(|path| self.0.handle(&path, None, &body));
        Box::pin(async move {
            let (status, value) = answered.ok_or(Unreached)?;
            Ok(Answer { status, body: js::stringify(&value).into_bytes() })
        })
    }
}

// ── what answers an operation ───────────────────────────────────────────────────────────────────

pub struct State {
    pub seen: Mutex<Vec<(&'static str, Peer, String, Value)>>,
    /// Gives a request that carries `hold` its turn only when a permit is added.
    pub gate: Semaphore,
    pub verified: AtomicUsize,
}

#[derive(Clone, Default)]
pub struct Recorder(Arc<State>);

impl Default for State {
    fn default() -> Self {
        Self { seen: Mutex::new(Vec::new()), gate: Semaphore::new(0), verified: AtomicUsize::new(0) }
    }
}

impl std::ops::Deref for Recorder {
    type Target = State;

    fn deref(&self) -> &State {
        &self.0
    }
}

impl State {
    pub async fn answer(&self, kind: &'static str, peer: Peer, operation: String, payload: Value) -> Result<Value> {
        self.seen.lock().push((kind, peer, operation.clone(), payload.clone()));
        if payload.truthy("hold") {
            let _ = self.gate.acquire().await.map(|permit| permit.forget());
        }
        if payload.truthy("big") {
            return Ok(json!({"blob": "x".repeat(1_200_000)}));
        }
        if payload.truthy("fail") {
            return Err(Error::new("That did not work."));
        }
        if operation.ends_with("status") {
            return Ok(json!({"status": "done", "output": "all good"}));
        }
        Ok(json!({"answered": operation, "by": kind, "payload": payload}))
    }

    pub fn count(&self) -> usize {
        self.seen.lock().len()
    }
}

impl Handlers for Recorder {
    fn node(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let state = self.0.clone();
        Box::pin(async move { state.answer("node", peer, operation, payload).await })
    }

    fn channel(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let state = self.0.clone();
        Box::pin(async move { state.answer("channel", peer, operation, payload).await })
    }

    fn dispatch(&self, peer: Peer, verify: Verify, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let state = self.0.clone();
        Box::pin(async move {
            // The host dispatch asks again whether the sender still is the owner's, as it does before it starts work.
            verify().await?;
            state.verified.fetch_add(1, Ordering::SeqCst);
            state.answer("dispatch", peer, operation, payload).await
        })
    }
}

// ── a host ──────────────────────────────────────────────────────────────────────────────────────

pub struct Up(String);

impl Edge for Up {
    fn status(&self) -> bk_linkhost::EdgeStatus {
        bk_linkhost::EdgeStatus { listening: true, hosts: vec![self.0.clone()], ..Default::default() }
    }
}

/// A computer with a window.
struct Desktop;

impl bk_core::Host for Desktop {
    fn kind(&self) -> &'static str {
        "desktop"
    }

    fn headless(&self) -> bool {
        false
    }
}

/// The computers a host is paired to: what each pairing says of the computer, which may be old, and its Link.
#[derive(Default)]
pub struct Paired(Mutex<Vec<(HostView, Arc<LinkHost>)>>);

impl Paired {
    pub fn add(&self, other: &Host, name: &str, hosts: &[&str]) {
        let view = HostView {
            server_id: other.id.clone(),
            server_key: other.key.clone(),
            name: name.to_owned(),
            hosts: hosts.iter().map(|host| (*host).to_owned()).collect(),
            member: false,
        };
        self.0.lock().push((view, other.link.clone()));
    }

    /// The name this side gives a paired computer.
    pub fn rename(&self, id: &str, name: &str) {
        for (view, _) in self.0.lock().iter_mut().filter(|(view, _)| view.server_id == id) {
            view.name = name.to_owned();
        }
    }

    fn find(&self, id: &str) -> Result<(HostView, Arc<LinkHost>)> {
        self.0.lock().iter().find(|(view, _)| view.server_id == id).cloned().ok_or_else(|| Error::new("That computer isn't paired."))
    }
}

#[async_trait::async_trait]
impl Remote for Paired {
    fn list(&self) -> Vec<String> {
        self.0.lock().iter().map(|(view, _)| view.server_id.clone()).collect()
    }

    fn profile_descriptor(&self, id: &str) -> Result<HostView> {
        Ok(self.find(id)?.0)
    }

    async fn bind_profile(&self, id: &str, ticket: &str) -> Result<Value> {
        let (_, link) = self.find(id)?;
        link.bind_profile_for(&json!({"kind": "owner"}), &Value::from(ticket), None).await
    }

    fn drop_profile_bound(&self) -> usize {
        0
    }

    fn transport(&self) -> Arc<dyn Fetch> {
        unreachable!("no test connects through the directory")
    }

    fn adopt_pairing(&self, _pairing: Pairing, _name: &str, _member: bool) -> Result<Value> {
        unreachable!("no test connects through the directory")
    }
}

pub struct Host {
    pub link: Arc<LinkHost>,
    pub paired: Arc<Paired>,
    pub profile: Arc<ProfileManager>,
    pub peers: Arc<PeerLink>,
    pub answers: Recorder,
    pub addr: SocketAddr,
    pub id: String,
    pub key: String,
    pub keys: KeyPair,
    pub dir: tempfile::TempDir,
    pub ws: Arc<Workspace>,
}

impl Host {
    /// A computer of the profile `profile_id`, signed in with `token`, that is a host of it and answers on a port of its own.
    pub async fn new(service: &Arc<Service>, service_addr: SocketAddr, profile_id: &str, token: &str) -> Self {
        Self::of_kind(service, service_addr, profile_id, token, Arc::new(Headless::default())).await
    }

    async fn of_kind(service: &Arc<Service>, service_addr: SocketAddr, profile_id: &str, token: &str, kind: Arc<dyn bk_core::Host>) -> Self {
        service.tokens.lock().insert(token.to_owned(), profile_id.to_owned());
        let dir = tempfile::tempdir().expect("a folder");
        std::fs::create_dir_all(dir.path().join("app")).expect("a folder");
        std::fs::create_dir_all(dir.path().join("link")).expect("a folder");
        let ws = Workspace::open(Opening { dir: dir.path().join("app"), version: "test".into(), host: kind, scrub: None, closing: CancellationToken::new() })
            .expect("a workspace");
        let (listener, addr) = bind().await;
        let link = LinkHost::new(&ws, LinkStore::open(&dir.path().join("link"), Some(Arc::new(Keys))));
        link.set_edge(Arc::new(Up(addr.to_string())));
        link.set_net(Arc::new(ServiceNet(service.clone())));
        let state = json!({"version": 1, "session": {"token": token, "profileId": profile_id, "name": "Test Person"}});
        let wrapped = Keys.wrap(&js::stringify(&state)).expect("wrapped");
        std::fs::write(dir.path().join("profile.json"), js::stringify(&json!({"protected": wrapped}))).expect("a file");
        let paired = Arc::new(Paired::default());
        let api = Arc::new(bk_linkclient::profile::ProfileApi::new(&format!("http://{service_addr}")).expect("a client"));
        let profile = ProfileManager::open(Options {
            file: Some(dir.path().join("profile.json")),
            protect: Some(Arc::new(Keys)),
            api: api.clone(),
            local: Some(Arc::new(link.clone())),
            remote: Some(paired.clone()),
            workspace: Box::new(|| true),
            device: serde_json::from_value(json!({"name": "Test", "platform": "macos", "kind": "desktop"})).expect("a device"),
            changed: Box::new(|| {}),
            log: Box::new(|_| {}),
        })
        .expect("a profile");
        let answers = Recorder::default();
        let handlers: Arc<dyn Answers> = Arc::new(answers.clone());
        let peers = PeerLink::new(link.clone(), profile.clone(), api, Arc::new(PeerHttp::new().expect("a transport")), handlers).expect("peers");
        let (id, key) = link.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let (hello_link, hello_peers) = (link.clone(), peers.clone());
        serve(listener, move |request| {
            let (link, peers) = (hello_link.clone(), hello_peers.clone());
            async move {
                match (request.method.as_str(), request.path.as_str()) {
                    ("GET", "/botkins/v1/hello") => {
                        let (id, key) = link.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
                        Reply2::json(
                            200,
                            &json!({"botkins": 1, "serverId": id, "publicKey": key, "name": link.store.name(), "pairing": false, "teamworkBoot": peers.boot()}),
                        )
                    }
                    ("POST", "/botkins/v1/profile") => {
                        let message: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
                        match Teamwork::receive(&*peers, message).await {
                            Ok(answer) => Reply2::json(200, &answer),
                            Err(TeamworkRefusal::Offline) => Reply2::json(503, &json!({"error": "teamwork_unavailable"})),
                            Err(TeamworkRefusal::Denied) => Reply2::json(403, &json!({"error": "teamwork_unavailable"})),
                        }
                    }
                    _ => Reply2::json(404, &json!({})),
                }
            }
        });
        let keys = link.store.identity();
        let host = Self { link, paired, profile, peers, answers, addr, id, key, keys, dir, ws };
        // Phone access on and bound, and listed in the directory: what the window does for a computer in use.
        host.profile.ensure_local_host(Some(true)).await.expect("a host");
        assert!(service.rows.lock().iter().any(|(owner, row)| owner == profile_id && row.text("serverId") == Some(host.id.as_str())));
        host
    }

    /// Puts the profile calls in, as the host does, and says that this computer started.
    pub fn start(&self) {
        let (link, paired) = (self.link.clone(), self.paired.clone());
        let wiring = Wiring { profile: self.profile.clone(), link, node_enabled: Arc::new(|| false), paired: Arc::new(move || paired.list().len()) };
        bk_profile::install(&self.ws, &mut Registry::default(), wiring).started(!self.ws.host.headless());
    }

    pub fn pin_for(&self, other: &Host, profile: &str) -> String {
        bk_teamwork::peers::pin_for(profile, (&self.id, &self.key), (&other.id, &other.key))
    }
}

pub struct Pair {
    pub service: Arc<Service>,
    pub service_addr: SocketAddr,
    pub a: Host,
    pub b: Host,
}

impl Pair {
    pub async fn new() -> Self {
        Self::of(Kind::Terminal, Kind::Terminal).await
    }

    pub async fn of(a: Kind, b: Kind) -> Self {
        let service = Arc::new(Service::default());
        let (listener, service_addr) = bind().await;
        let serving = service.clone();
        serve(listener, move |request| {
            let service = serving.clone();
            async move {
                let path = request.path.strip_prefix("/v1/").unwrap_or_default().to_owned();
                let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
                let (status, value) = service.handle(&path, request.token.as_deref(), &body);
                Reply2::json(status, &value)
            }
        });
        let a = Host::of_kind(&service, service_addr, "profile-1", "token-a", a.host()).await;
        let b = Host::of_kind(&service, service_addr, "profile-1", "token-b", b.host()).await;
        Self { service, service_addr, a, b }
    }

    /// How many tickets were asked for once nobody asks any more. Fails when the hosts go on asking.
    pub async fn settled(&self) -> usize {
        let mut last = self.service.asked.load(Ordering::SeqCst);
        let mut quiet = 0;
        for _ in 0..400 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let now = self.service.asked.load(Ordering::SeqCst);
            quiet = if now == last { quiet + 1 } else { 0 };
            last = now;
            if quiet == 20 {
                return now;
            }
            assert!(now < 100, "the two hosts go on asking for tickets: {now}");
        }
        panic!("the two hosts never came to rest: {last} tickets");
    }
}

/// Which kind of host a computer runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Desktop,
    Terminal,
}

impl Kind {
    fn host(self) -> Arc<dyn bk_core::Host> {
        match self {
            Self::Desktop => Arc::new(Desktop),
            Self::Terminal => Arc::new(Headless::default()),
        }
    }
}

// ── a request made by hand, to refuse it ────────────────────────────────────────────────────────

pub struct Sender<'a> {
    pub keys: &'a KeyPair,
    pub id: &'a str,
    pub profile: &'a str,
}

pub struct Sent {
    pub status: u16,
    pub reply: Value,
    pub key: [u8; 32],
    pub id: String,
}

impl Sent {
    /// What the other computer answered, opened.
    pub fn opened(&self) -> Value {
        unbox(&self.key, self.reply.text("box").expect("a box"), &format!("teamwork/reply/{}", self.id)).expect("an answer")
    }
}

/// A computer a request can be made to: where it listens and who it is.
pub struct Target {
    pub addr: SocketAddr,
    pub id: String,
    pub key: String,
}

pub trait Reaches {
    fn target(&self) -> Target;
}

impl Reaches for Host {
    fn target(&self) -> Target {
        Target { addr: self.addr, id: self.id.clone(), key: self.key.clone() }
    }
}

impl Reaches for Target {
    fn target(&self) -> Target {
        Target { addr: self.addr, id: self.id.clone(), key: self.key.clone() }
    }
}

pub async fn post_raw(to: &impl Reaches, body: &str) -> (u16, Value) {
    let response =
        reqwest::Client::new().post(format!("http://{}/botkins/v1/profile", to.target().addr)).body(body.to_owned()).send().await.expect("an answer");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

pub fn boot_of(host: &Host) -> String {
    Teamwork::boot(&*host.peers).as_str().unwrap_or_default().to_owned()
}

impl Sender<'_> {
    pub async fn send(&self, to: &impl Reaches, id: &str, at: i64, boot: &str, operation: &str, payload: Value) -> Sent {
        let to = to.target();
        let shared = self.keys.agree(&unb64u(&to.key).expect("a key")).expect("a shared key");
        let key = hkdf32(&shared, js::stringify(&json!([self.profile, self.id, to.id])).as_bytes(), "botkins/teamwork-host/v1");
        let request = json!({"id": id, "boot": boot, "at": at, "operation": operation, "payload": payload});
        let sealed = boxed(&key, &request, "teamwork/request").expect("sealed");
        let body = js::stringify(&json!({"teamwork": 1, "from": self.id, "publicKey": b64u(&self.keys.public), "box": sealed}));
        let (status, reply) = post_raw(&to, &body).await;
        Sent { status, reply, key, id: id.to_owned() }
    }
}

pub fn nonce(n: usize) -> String {
    format!("{n:022}")
}
