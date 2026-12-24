//! Direct connections: a device that is away has one of its own to this process, past the relay.
//!
//! How one is made is `bk-peer`'s. What comes through it is a call like any other: sealed, and
//! handed to the workspace. A device's steps towards a connection come from the workspace, which
//! knows that the session they are for is open.

use std::{
    collections::HashMap,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use bk_ipc::RpcError;
use bk_peer::{BoxFuture, PeerAnswer, PeerCall, PeerHost, PeerLink, PeerOptions, Push, SessionInfo, rtc::WebRtc};
use bk_proto::edge::{Answer, Credit, Peering, Request, Via, ask, said};
use bytes::Bytes;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::http::Shared;

/// How often it is looked whether a device that didn't keep up does again: the connection says
/// nothing of that.
const LOOK: Duration = Duration::from_millis(25);

/// The rest of this process, as a direct connection sees it.
struct Around {
    shared: Arc<Shared>,
    /// The sessions that took a step, and the device of each.
    sessions: Mutex<HashMap<String, String>>,
    relay: Mutex<Option<String>>,
    host: std::sync::OnceLock<PeerHost>,
}

pub struct Peers {
    around: Arc<Around>,
    host: PeerHost,
}

impl Peers {
    pub fn new(shared: Arc<Shared>) -> bk_base::Result<Self> {
        let around = Arc::new(Around { shared, sessions: Mutex::default(), relay: Mutex::default(), host: std::sync::OnceLock::new() });
        let host = PeerHost::new(PeerOptions::default(), around.clone(), Arc::new(WebRtc::default()))?;
        let _ = around.host.set(host.clone());
        Ok(Self { around, host })
    }

    /// Takes a device's step.
    pub async fn step(&self, peering: Peering) -> Result<Value, RpcError> {
        let Peering { session, device, relay, method, args } = peering;
        *self.around.relay.lock() = relay;
        self.around.sessions.lock().insert(session.clone(), device);
        self.host.signal(&session, &method, &args).await.map_err(|error| {
            let code = error.code().unwrap_or("PEER").to_owned();
            RpcError::coded(&code, error.message())
        })
    }

    /// A session ended: its connections go with it.
    pub fn over(&self, session: &str) {
        self.around.sessions.lock().remove(session);
        self.host.close_session(session);
    }

    /// Says how many there are, once somebody listens.
    pub fn say(&self) {
        self.around.changed();
    }

    pub async fn close(&self) {
        self.host.close_all().await;
    }
}

impl PeerLink for Around {
    fn serve(&self, call: PeerCall) -> BoxFuture<PeerAnswer> {
        let shared = self.shared.clone();
        Box::pin(async move {
            let PeerCall { session, device: _, from, body, gone, push } = call;
            let asked = Request {
                call: shared.calls.fetch_add(1, Ordering::Relaxed) + 1,
                route: "rpc".into(),
                session,
                from,
                via: Via::Peer,
                follow: push.is_some(),
                pressure: 0.0,
            };
            tokio::select! {
                () = gone.cancelled() => PeerAnswer::error(499, "gone"),
                answer = serve(&shared, asked, body.into(), push) => answer.unwrap_or_else(|_| PeerAnswer::error(500, "failed")),
            }
        })
    }

    fn session(&self, id: &str) -> Option<SessionInfo> {
        self.sessions.lock().get(id).map(|device| SessionInfo { device: device.clone(), may_peer: true })
    }

    fn relay(&self) -> Option<String> {
        self.relay.lock().clone()
    }

    fn changed(&self) {
        let (Some(host), Some(peer)) = (self.host.get(), self.shared.peer.get().cloned()) else { return };
        let status = host.status();
        tokio::spawn(async move { peer.event(said::PEERS, &status).await });
    }
}

/// Hands a call to the workspace, and the pieces of a follow to the device while it runs.
async fn serve(shared: &Arc<Shared>, asked: Request, body: Bytes, push: Option<Push>) -> Result<PeerAnswer, RpcError> {
    let peer = shared.peer.get().ok_or_else(RpcError::disconnected)?;
    let call = asked.call;
    let (piece, mut pieces) = mpsc::channel(2);
    let _held = push.is_some().then(|| Held::new(shared, call, piece));
    let answering = peer.request_bytes::<_, Answer>(ask::SERVE, &asked, body);
    tokio::pin!(answering);
    loop {
        tokio::select! {
            biased;
            Some(piece) = pieces.recv(), if push.is_some() => {
                let Some(push) = &push else { continue };
                push.send(&piece);
                while !push.ready() && !push.closed().is_cancelled() {
                    tokio::time::sleep(LOOK).await;
                }
                peer.event(said::CREDIT, &Credit { call, ready: true, pressure: 0.0 }).await?;
            }
            answered = &mut answering => {
                let (answer, bytes) = answered?;
                return Ok(PeerAnswer { status: answer.status, body: bytes.to_vec() });
            }
        }
    }
}

/// The place where the pieces of a follow come in, for as long as it runs.
struct Held {
    shared: Arc<Shared>,
    call: u64,
}

impl Held {
    fn new(shared: &Arc<Shared>, call: u64, piece: mpsc::Sender<Bytes>) -> Self {
        shared.streams.lock().insert(call, piece);
        Self { shared: shared.clone(), call }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.shared.streams.lock().remove(&self.call);
    }
}

/// What the workspace says of a session that ended.
pub fn session_of(said: &Value) -> &str {
    said["session"].as_str().unwrap_or_default()
}

/// How it stands without any: a wrong setting is told in the log, and devices use the relay.
pub fn none() -> Value {
    json!({"enabled": false, "active": 0})
}
