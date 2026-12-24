//! The peers of a host and the four calls that make them: `link.peer.config`, `offer`, `candidate`
//! and `close`. It follows `PeerHost` of `mobile/link-host/peer.mjs`.
//!
//! Signaling is a sealed call like any other, so it only arrives for an open, authenticated session,
//! and [`PeerHost::signal`] asks the link that the session is open before it does anything. A peer
//! is bound to the session and device that offered it: another session can neither close it nor
//! give it candidates. A host holds at most 32 peers, 4 per device and 2 per session; a new one
//! closes the oldest that is in the way.

use std::{
    collections::HashMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, Map, Result, Value, json};
use parking_lot::Mutex;

use crate::{
    chunk::MAX_PEER_CHUNK,
    failure,
    ice::{PEER_PROTOCOL, Resolved, peer_config_from_env, resolve_host_ice_servers},
    link::PeerLink,
    session::{Admission, NewPeer, PeerSession, Timings},
    signal::{clean_candidates, clean_offer, peer_id_of},
    transport::{Connector, IceConfig},
};

const MAX_PEERS: usize = 32;
const MAX_PEERS_PER_DEVICE: usize = 4;
const MAX_PEERS_PER_SESSION: usize = 2;
/// The signaling calls this host answers.
pub const SIGNALING: [&str; 4] = ["link.peer.config", "link.peer.offer", "link.peer.candidate", "link.peer.close"];

/// How a host is set up. A field left out takes the environment's value, and then the default.
#[derive(Clone, Debug)]
pub struct PeerOptions {
    /// Whether peer connections are on. Default: on, unless `BOTKINS_PEER` says no.
    pub enabled: Option<bool>,
    /// Servers given outright (`RTCIceServer[]`): the only ones used.
    pub ice_servers: Option<Value>,
    /// STUN URLs (a list, or comma-separated text).
    pub stun: Option<Value>,
    /// TURN servers.
    pub turn: Option<Value>,
    /// `"all"` or `"relay"`.
    pub ice_transport_policy: Option<Value>,
    /// Whether the default STUN may be used on the default relay.
    pub allow_default_stun: Option<bool>,
    /// How long things take.
    pub timings: Timings,
    /// Peers at most, in all.
    pub max_peers: usize,
    /// Whether the environment (`BOTKINS_PEER*`) is read.
    pub from_env: bool,
}

impl Default for PeerOptions {
    fn default() -> Self {
        Self {
            enabled: None,
            ice_servers: None,
            stun: None,
            turn: None,
            ice_transport_policy: None,
            allow_default_stun: None,
            timings: Timings::default(),
            max_peers: MAX_PEERS,
            from_env: true,
        }
    }
}

struct Inner {
    enabled: bool,
    ice_servers: Option<Value>,
    stun: Option<Value>,
    turn: Option<Value>,
    policy: Option<Value>,
    allow_default_stun: bool,
    timings: Timings,
    max_peers: usize,
    link: Arc<dyn PeerLink>,
    connector: Arc<dyn Connector>,
    admission: Arc<Admission>,
    peers: Mutex<HashMap<String, PeerSession>>,
    serial: AtomicU64,
    /// An offer was taken. Until then there is no peer to speak of, whatever a call names.
    offered: AtomicBool,
}

/// The peer connections of this host.
#[derive(Clone)]
pub struct PeerHost {
    inner: Arc<Inner>,
}

impl PeerHost {
    /// Sets the host up. Servers that were configured are checked now, so that a wrong setting fails at the start.
    pub fn new(options: PeerOptions, link: Arc<dyn PeerLink>, connector: Arc<dyn Connector>) -> Result<Self> {
        let env = if options.from_env { peer_config_from_env(&|name| std::env::var(name).ok())? } else { Default::default() };
        let enabled = options.enabled.unwrap_or(env.enabled != Some(false));
        let ice_servers =
            options.ice_servers.or_else(|| env.ice_servers.as_ref().map(|list| Value::Array(list.iter().map(|server| server.to_json()).collect())));
        let policy = options.ice_transport_policy.or_else(|| env.policy.map(|policy| Value::from(policy.as_str())));
        let allow_default_stun = options.allow_default_stun.unwrap_or(env.allow_default_stun != Some(false));
        let inner = Inner {
            enabled,
            ice_servers,
            stun: options.stun,
            turn: options.turn,
            policy,
            allow_default_stun,
            timings: options.timings,
            max_peers: if options.max_peers > 0 { options.max_peers } else { MAX_PEERS },
            link,
            connector,
            admission: Arc::new(Admission::default()),
            peers: Mutex::new(HashMap::new()),
            serial: AtomicU64::new(0),
            offered: AtomicBool::new(false),
        };
        let host = Self { inner: Arc::new(inner) };
        // Validate explicit config immediately so misconfigured servers fail loudly at startup.
        let configured = host.inner.ice_servers.is_some() || host.inner.stun.is_some() || host.inner.turn.is_some() || host.inner.policy.is_some();
        if enabled && configured {
            host.resolved()?;
        }
        Ok(host)
    }

    /// Whether this host can advertise `peer-v1` and accept peer signaling.
    pub fn available(&self) -> bool {
        self.inner.enabled
    }

    /// Peers that are negotiating or open.
    pub fn active_count(&self) -> usize {
        self.inner.peers.lock().len()
    }

    /// What the link's status shows: `{ enabled, active }`, never a credential.
    pub fn status(&self) -> Value {
        let open = self.inner.peers.lock().values().filter(|peer| peer.is_open()).count();
        json!({ "enabled": self.available(), "active": open })
    }

    /// The servers this host would use now.
    pub fn resolved(&self) -> Result<Resolved> {
        let inner = &self.inner;
        let relay = inner.link.relay();
        let mut options = Map::new();
        options.insert("enabled".into(), self.available().into());
        if let Some(servers) = &inner.ice_servers {
            options.insert("iceServers".into(), servers.clone());
        }
        if let Some(stun) = &inner.stun {
            options.insert("stun".into(), stun.clone());
        }
        if let Some(turn) = &inner.turn {
            options.insert("turn".into(), turn.clone());
        }
        if let Some(policy) = &inner.policy {
            options.insert("iceTransportPolicy".into(), policy.clone());
        }
        options.insert("allowDefaultStun".into(), inner.allow_default_stun.into());
        options.insert("relayEnabled".into(), relay.is_some().into());
        options.insert("relayUrl".into(), relay.map_or(Value::Null, Value::from));
        resolve_host_ice_servers(&options)
    }

    /// `link.peer.config`: what a phone needs to build its side. A server with credentials is the computer's own and is not sent.
    pub fn config(&self) -> Result<Value> {
        let resolved = self.resolved()?;
        let mut out = Map::new();
        out.insert("enabled".into(), resolved.enabled.into());
        if !resolved.enabled {
            out.insert("iceServers".into(), Value::Array(Vec::new()));
        } else {
            let open: Vec<Value> =
                resolved.ice_servers.iter().filter(|server| server.credential.is_none() && server.username.is_none()).map(|server| server.to_json()).collect();
            out.insert("iceServers".into(), Value::Array(open));
            if let Some(policy) = resolved.policy {
                out.insert("iceTransportPolicy".into(), policy.as_str().into());
            }
        }
        out.insert("maxChunkBytes".into(), MAX_PEER_CHUNK.into());
        out.insert("protocol".into(), PEER_PROTOCOL.into());
        Ok(Value::Object(out))
    }

    /// Answers one of [`SIGNALING`] for the session that sent it. The session must be open: signaling that names none, or one that
    /// ended, is refused with status 401 before anything else is looked at.
    pub async fn signal(&self, session_id: &str, method: &str, args: &[Value]) -> Result<Value> {
        let Some(session) = self.inner.link.session(session_id) else { return Err(Error::coded("STATUS:401", "That session isn't open.")) };
        if !session.may_peer {
            return Err(failure("Peer connections aren't available for this device."));
        }
        let input = args.first().unwrap_or(&Value::Null);
        match method {
            "link.peer.config" => self.config(),
            "link.peer.offer" => self.offer(session_id, &session.device, input).await,
            "link.peer.candidate" => self.candidate(session_id, &session.device, input).await,
            "link.peer.close" => self.close_peer(session_id, &session.device, input).await,
            other => Err(Error::new(format!("Unknown Link method: {other}"))),
        }
    }

    fn connector_config(resolved: &Resolved) -> IceConfig {
        IceConfig { servers: resolved.ice_servers.clone(), policy: resolved.policy }
    }

    async fn offer(&self, session_id: &str, device_id: &str, input: &Value) -> Result<Value> {
        let resolved = self.resolved()?;
        if !resolved.enabled {
            return Err(failure("Peer connections are disabled on this computer."));
        }
        self.inner.offered.store(true, Ordering::Relaxed);
        let offer = clean_offer(input)?;
        self.enforce_limits(session_id, device_id);
        let (connection, events) = self.inner.connector.connect(Self::connector_config(&resolved)).await.map_err(|error| {
            self.inner.link.log(&format!("peer: offer failed: {error}"));
            failure("Peer connection setup failed.")
        })?;
        let peer_id = URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<12>());
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        let removed_id = peer_id.clone();
        let peer = PeerSession::start(NewPeer {
            id: peer_id.clone(),
            session_id: session_id.to_owned(),
            device_id: device_id.to_owned(),
            serial: self.inner.serial.fetch_add(1, Ordering::Relaxed),
            link: self.inner.link.clone(),
            admission: self.inner.admission.clone(),
            connection: connection.clone(),
            events,
            timings: self.inner.timings,
            on_closed: Box::new(move |_reason| {
                if let Some(inner) = weak.upgrade() {
                    inner.peers.lock().remove(&removed_id);
                    inner.link.changed();
                }
            }),
        });
        self.inner.peers.lock().insert(peer_id.clone(), peer.clone());
        self.inner.link.changed();

        let negotiated = async {
            connection.accept(offer.sdp.clone()).await?;
            for candidate in offer.candidates {
                // Ignore individual unapplicable candidates (an IPv6 one on an IPv4-only host).
                let _ = connection.add_candidate(candidate).await;
            }
            let answer = connection.answer().await?;
            peer.wait_gather(self.inner.timings.gather).await;
            if peer.is_closed() {
                return Ok(Err(failure("The peer connection closed during setup.")));
            }
            let sdp = connection.local_sdp().await.unwrap_or(answer);
            if sdp.is_empty() {
                return Ok(Err(failure("Could not build a peer answer.")));
            }
            Ok::<_, String>(Ok(sdp))
        }
        .await;
        match negotiated {
            Ok(Ok(sdp)) => {
                let drained = peer.drain_candidates();
                Ok(json!({
                    "peerId": peer_id,
                    "answer": { "type": "answer", "sdp": sdp },
                    "candidates": drained.candidates.iter().map(|candidate| candidate.to_json()).collect::<Vec<_>>(),
                    "done": drained.done,
                }))
            }
            Ok(Err(error)) => {
                peer.close("offer-failed", false).await;
                Err(error)
            }
            Err(error) => {
                peer.close("offer-failed", false).await;
                self.inner.link.log(&format!("peer: offer failed: {error}"));
                Err(failure("Peer connection setup failed."))
            }
        }
    }

    async fn candidate(&self, session_id: &str, device_id: &str, input: &Value) -> Result<Value> {
        if !self.inner.offered.load(Ordering::Relaxed) {
            return Err(failure("That peer connection is no longer active."));
        }
        let peer_id = peer_id_of(input, "Invalid peer candidate request.")?;
        let peer = self.owned_peer(session_id, device_id, peer_id)?;
        let incoming = clean_candidates(input.at("candidates"))?;
        for candidate in incoming {
            if peer.is_closed() {
                break;
            }
            peer.add_candidate(candidate).await;
        }
        let drained = peer.drain_candidates();
        Ok(json!({ "candidates": drained.candidates.iter().map(|candidate| candidate.to_json()).collect::<Vec<_>>(), "done": drained.done }))
    }

    async fn close_peer(&self, session_id: &str, device_id: &str, input: &Value) -> Result<Value> {
        if !self.inner.offered.load(Ordering::Relaxed) {
            return Ok(json!({ "closed": false }));
        }
        let peer_id = peer_id_of(input, "Invalid peer close request.")?;
        let peer = self.inner.peers.lock().get(peer_id).cloned();
        let Some(peer) = peer else { return Ok(json!({ "closed": false })) };
        if peer.session_id() != session_id || peer.device_id() != device_id {
            return Err(failure("That peer connection doesn't belong to this session."));
        }
        peer.close("client-closed", true).await;
        Ok(json!({ "closed": true }))
    }

    fn owned_peer(&self, session_id: &str, device_id: &str, peer_id: &str) -> Result<PeerSession> {
        let peer = self.inner.peers.lock().get(peer_id).cloned();
        match peer {
            Some(peer) if !peer.is_closed() && peer.session_id() == session_id && peer.device_id() == device_id => Ok(peer),
            _ => Err(failure("That peer connection is no longer active.")),
        }
    }

    /// Makes room: a session keeps 2 peers, a device 4 and the host 32, and the oldest in the way is closed.
    fn enforce_limits(&self, session_id: &str, device_id: &str) {
        let (mut for_session, mut for_device, oldest) = {
            let peers = self.inner.peers.lock();
            let mut for_session: Vec<PeerSession> = peers.values().filter(|peer| peer.session_id() == session_id).cloned().collect();
            let mut for_device: Vec<PeerSession> = peers.values().filter(|peer| peer.device_id() == device_id).cloned().collect();
            for_session.sort_by_key(|peer| (peer.created, peer.serial));
            for_device.sort_by_key(|peer| (peer.created, peer.serial));
            let oldest = (peers.len() >= self.inner.max_peers).then(|| peers.values().min_by_key(|peer| (peer.created, peer.serial)).cloned()).flatten();
            (for_session, for_device, oldest)
        };
        while for_session.len() >= MAX_PEERS_PER_SESSION {
            for_session.remove(0).close_later("session-replaced", true);
        }
        while for_device.len() >= MAX_PEERS_PER_DEVICE {
            let oldest = for_device.remove(0);
            if !oldest.is_closed() {
                oldest.close_later("device-limit", true);
            }
        }
        if let Some(oldest) = oldest {
            oldest.close_later("host-limit", true);
        }
    }

    /// The session ended: its peers go with it.
    pub fn close_session(&self, session_id: &str) {
        let peers: Vec<PeerSession> = self.inner.peers.lock().values().filter(|peer| peer.session_id() == session_id).cloned().collect();
        for peer in peers {
            peer.close_later("session-ended", true);
        }
    }

    /// The device was removed: its peers go with it.
    pub fn close_device(&self, device_id: &str) {
        let peers: Vec<PeerSession> = self.inner.peers.lock().values().filter(|peer| peer.device_id() == device_id).cloned().collect();
        for peer in peers {
            peer.close_later("device-removed", true);
        }
    }

    /// Closes every peer, for good.
    pub async fn close_all(&self) {
        let all: Vec<PeerSession> = {
            let mut peers = self.inner.peers.lock();
            peers.drain().map(|(_, peer)| peer).collect()
        };
        futures_close(all).await;
    }

    /// The peers, by their ids (for tests and the link's status).
    pub fn peer(&self, id: &str) -> Option<PeerSession> {
        self.inner.peers.lock().get(id).cloned()
    }

    /// How long a call to the signaling may take at most: the handshake and a margin.
    pub fn signaling_patience(&self) -> Duration {
        self.inner.timings.handshake + Duration::from_secs(5)
    }
}

async fn futures_close(peers: Vec<PeerSession>) {
    let tasks: Vec<_> = peers.into_iter().map(|peer| tokio::spawn(async move { peer.close("host-stopped", true).await })).collect();
    for task in tasks {
        let _ = task.await;
    }
}
