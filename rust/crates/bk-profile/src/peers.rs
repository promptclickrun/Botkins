//! The sealed channel between two hosts of one owner (`desktop/desktop/teamwork-peers.mjs`).
//!
//! The keys, the pins, the nonces and windows, the limits and the checks again before an answer are
//! `bk_teamwork::peers::LinkPeers`. What this module gives it is what only a host knows: who the owner is
//! and what the profile service lists ([`LinkProfile`]), how a computer is found and written to
//! ([`PeerTransport`]), and who answers an operation that arrived ([`RealAnswers`]).
//!
//! [`PeerLink`] is the one object the host holds. It is what other crates ask of the other computers
//! (`bk_teamwork::peers::Peers`, which the node host takes too, and `bk_channels::remote_bridge::Peers`),
//! and what the gate hands a request from another computer to (`bk_gate::gate::Teamwork`).

use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json};
use bk_channels::{ChannelManager, RemotePeer, remote_bridge};
use bk_core::{BoxFuture, Workspace};
use bk_gate::gate::{Teamwork, TeamworkRefusal};
use bk_link::crypto::KeyPair;
use bk_linkclient::{
    error::Failure,
    pairing::normalize_host_default,
    wire::{Expect, Fetch, Request, Response, find_host, split_url, timed, url_of},
};
use bk_linkhost::LinkHost;
use bk_node::host::NodeHost;
use bk_teamwork::{
    Hub,
    peers::{self, Handlers, Home, LinkPeers, Peer, PeerHost, Peers, Profile, Row, Transport, Verify},
};
use parking_lot::Mutex;

use crate::{
    manager::{ProfileManager, api_error},
    service::ProfileService,
};

/// Who answers an operation that another computer sent. [`RealAnswers`] is the one over the real crates.
pub use bk_teamwork::peers::Handlers as Answers;

const DENIED: &str = "These computers must both belong to the same Botkins profile.";

fn denied() -> Error {
    Error::new(DENIED)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && js::len(id) <= 160
}

/// This computer's tie to the owner's profile, as `bk_teamwork` asks for it.
pub struct LinkProfile {
    link: Arc<LinkHost>,
    profile: Arc<ProfileManager>,
    api: Arc<dyn ProfileService>,
}

impl LinkProfile {
    pub fn new(link: Arc<LinkHost>, profile: Arc<ProfileManager>, api: Arc<dyn ProfileService>) -> Self {
        Self { link, profile, api }
    }
}

impl Profile for LinkProfile {
    /// The owner's profile id, when phone access is on and listening, this computer is not disconnected from the
    /// profile, its binding is not revoked, and the signed-in profile is the one bound.
    fn owner(&self) -> Result<String> {
        let binding = self.link.store.read(|data| data.profiles.at("owner").clone());
        let id = binding.text("profileId").unwrap_or_default();
        if !self.link.enabled()
            || !self.link.edge().status().listening
            || self.profile.local_disconnected()
            || binding.truthy("revoked")
            || !valid_id(id)
            || self.profile.profile_id().as_deref() != Some(id)
            || self.profile.token().is_none()
        {
            return Err(denied());
        }
        Ok(id.to_owned())
    }

    fn token(&self) -> Option<String> {
        self.profile.token()
    }

    fn home(&self, token: &str) -> BoxFuture<Result<Home>> {
        let (api, token) = (self.api.clone(), token.to_owned());
        Box::pin(async move {
            let answer = api.home(&token).await.map_err(api_error)?;
            let rows = answer.at("hosts").as_array();
            // A directory that isn't a list, or names no profile, matches no owner: the checks that follow refuse it.
            let profile_id = answer.at("profile").text("id").filter(|_| rows.is_some()).unwrap_or_default().to_owned();
            let hosts = rows.into_iter().flatten().filter_map(row_of).collect();
            Ok(Home { profile_id, hosts })
        })
    }

    fn server_id(&self) -> String {
        self.link.store.read(|data| data.server_id.clone())
    }

    fn keys(&self) -> KeyPair {
        self.link.store.identity()
    }
}

/// A row of the directory. A row without a text id can never be asked for, so it is left out.
fn row_of(row: &Value) -> Option<Row> {
    Some(Row {
        server_id: row.text("serverId")?.to_owned(),
        server_key: row.text("serverKey").unwrap_or_default().to_owned(),
        name: row.text("name").unwrap_or_default().to_owned(),
        hosts: row.list("hosts").to_vec(),
        // Anything but `false` or nothing marks a team member's computer, which never counts.
        member: row.has("member") && !row.no("member"),
    })
}

/// Finds a computer of the owner and posts to it.
pub struct PeerTransport {
    fetch: Arc<dyn Fetch>,
}

impl PeerTransport {
    pub fn new(fetch: Arc<dyn Fetch>) -> Self {
        Self { fetch }
    }
}

/// Keeps what each hello said, because the boot nonce of a computer is in its hello and the finder gives only the host.
struct Spy {
    inner: Arc<dyn Fetch>,
    hellos: Mutex<Vec<(String, Value)>>,
}

#[async_trait]
impl Fetch for Spy {
    async fn send(&self, request: Request) -> std::result::Result<Response, Failure> {
        let url = request.url.clone();
        let response = self.inner.send(request).await?;
        if let Some((host, "hello")) = split_url(&url)
            && let Some(body) = response.json()
        {
            self.hellos.lock().push((host.to_owned(), body));
        }
        Ok(response)
    }

    fn supports_push(&self) -> bool {
        self.inner.supports_push()
    }

    fn supports_stream(&self) -> bool {
        self.inner.supports_stream()
    }
}

impl Transport for PeerTransport {
    fn find(&self, routes: Vec<String>, remote: &Row) -> BoxFuture<Result<(String, String)>> {
        let (fetch, expect) = (self.fetch.clone(), Expect { server_id: Some(remote.server_id.clone()), server_key: Some(remote.server_key.clone()) });
        // An address is tried as the link client normalizes it: with the default port, or not at all.
        let routes: Vec<String> =
            routes.into_iter().filter_map(|route| if route.starts_with('[') { Some(route) } else { normalize_host_default(&route) }).collect();
        Box::pin(async move {
            let spy = Spy { inner: fetch, hellos: Mutex::new(Vec::new()) };
            let found = find_host(&spy, &routes, &expect, None, 8000, None).await.map_err(|error| Error::new(error.message))?;
            let boot =
                spy.hellos.lock().iter().rev().find(|(host, _)| *host == found.host).and_then(|(_, hello)| hello.text("teamworkBoot").map(str::to_owned));
            Ok((found.host, boot.unwrap_or_default()))
        })
    }

    fn post(&self, host: &str, body: String, timeout: Duration) -> BoxFuture<Result<(u16, Value)>> {
        let (fetch, url) = (self.fetch.clone(), url_of(host, "profile"));
        Box::pin(async move {
            let ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
            let response = timed(ms, None, |cancel, _| async move { fetch.send(Request::post(url, body.into_bytes(), cancel)).await })
                .await
                .map_err(|error| Error::new(error.to_string()))?;
            if response.body.len() > crate::peer_http::MAX_REPLY_BYTES {
                return Err(Error::new("Teamwork response is too large."));
            }
            Ok((response.status, response.json().unwrap_or(Value::Null)))
        })
    }
}

/// What answers an operation another computer sent: the node host, the channels or the host dispatch.
/// They are put in when the host has made them, which is after the peers they are given.
pub struct RealAnswers {
    ws: Weak<Workspace>,
    node: OnceLock<Arc<NodeHost>>,
    channels: OnceLock<Arc<ChannelManager>>,
    hub: OnceLock<Arc<Hub>>,
}

impl RealAnswers {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), node: OnceLock::new(), channels: OnceLock::new(), hub: OnceLock::new() })
    }

    pub fn set_node(&self, node: Arc<NodeHost>) {
        let _ = self.node.set(node);
    }

    pub fn set_channels(&self, channels: Arc<ChannelManager>) {
        let _ = self.channels.set(channels);
    }

    pub fn set_hub(&self, hub: Arc<Hub>) {
        let _ = self.hub.set(hub);
    }

    fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("This computer is closing."))
    }
}

fn not_here(what: &str) -> Error {
    Error::new(format!("This computer has no {what} to answer that."))
}

impl Handlers for RealAnswers {
    fn node(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        match self.node.get() {
            Some(node) => node.answer(peer, operation, payload),
            None => Box::pin(async { Err(not_here("node host")) }),
        }
    }

    fn channel(&self, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let (channels, ws) = (self.channels.get().cloned(), self.workspace());
        Box::pin(async move {
            let (channels, ws) = (channels.ok_or_else(|| not_here("channel manager"))?, ws?);
            let peer = RemotePeer {
                profile_id: peer.profile_id,
                server_id: peer.server_id,
                server_key: peer.server_key,
                target_id: peer.target_id,
                target_key: peer.target_key,
                name: peer.name,
                target_name: peer.target_name,
            };
            channels.receive_remote_turn(&ws, &peer, &operation, &payload).await
        })
    }

    fn dispatch(&self, peer: Peer, verify: Verify, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let (hub, ws) = (self.hub.get().cloned(), self.workspace());
        Box::pin(async move {
            let (hub, ws) = (hub.ok_or_else(|| not_here("host dispatch"))?, ws?);
            hub.receive_dispatch(&ws, peer, verify, &operation, &payload).await
        })
    }
}

/// The sealed channel of this computer: what it asks of the owner's other computers, and what it answers them.
pub struct PeerLink {
    peers: Arc<LinkPeers>,
}

impl PeerLink {
    /// `fetch` is how a computer is reached: [`crate::peer_http::peer_transport`], or the host's own.
    pub fn new(
        link: Arc<LinkHost>,
        profile: Arc<ProfileManager>,
        api: Arc<dyn ProfileService>,
        fetch: Arc<dyn Fetch>,
        answers: Arc<dyn Answers>,
    ) -> Result<Arc<Self>> {
        let peers = LinkPeers::new(Arc::new(LinkProfile::new(link, profile, api)), Arc::new(PeerTransport::new(fetch)), answers)?;
        Ok(Arc::new(Self { peers }))
    }

    /// What this computer says in its hello, so a request can name this run.
    pub fn boot(&self) -> &str {
        self.peers.boot()
    }

    /// A request from another computer, as the body of a profile POST had it. The answer is `{ box }`.
    pub async fn receive(&self, message: &Value) -> Result<Value> {
        self.peers.receive(message).await
    }
}

impl Peers for PeerLink {
    fn available(&self) -> bool {
        self.peers.available()
    }

    fn self_id(&self) -> String {
        self.peers.self_id()
    }

    fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        self.peers.hosts(with_pin)
    }

    fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
        self.peers.call(server, operation, payload, pin)
    }
}

#[async_trait]
impl remote_bridge::Peers for PeerLink {
    fn available(&self) -> bool {
        Peers::available(self)
    }

    fn self_id(&self) -> String {
        Peers::self_id(self)
    }

    async fn hosts(&self, with_pin: bool) -> Result<Vec<remote_bridge::PeerHost>> {
        let hosts = Peers::hosts(self, with_pin).await?;
        Ok(hosts.into_iter().map(|host| remote_bridge::PeerHost { server_id: host.server_id, name: host.name, pin: host.pin }).collect())
    }

    async fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Result<Value> {
        Peers::call(self, server, operation, payload, pin).await
    }
}

impl Teamwork for PeerLink {
    fn boot(&self) -> Value {
        json!(self.peers.boot())
    }

    fn receive(&self, message: Value) -> BoxFuture<std::result::Result<Value, TeamworkRefusal>> {
        let peers = self.peers.clone();
        Box::pin(async move {
            peers.receive(&message).await.map_err(|error| if peers::is_offline(&error) { TeamworkRefusal::Offline } else { TeamworkRefusal::Denied })
        })
    }
}
