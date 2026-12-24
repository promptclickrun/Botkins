//! The process: connected to the workspace, and doing what it is told.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, anyhow};
use bk_fleet::nearby::Nearby;
use bk_ipc::{BoxFuture, Handler, Incoming, RpcError, reply};
use bk_proto::{
    edge::{Announce, Listen, Listening, Of, call, said, tell},
    role::{HOST_STOPPING, Role},
};
use parking_lot::Mutex;
use serde_json::{json, value::RawValue};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::{
    announce::{announcer, of},
    http::{Shared, listen},
    peers::{self, Peers},
    sockets::Sockets,
};

const PATIENCE: Duration = Duration::from_secs(30);
/// How often this computer's addresses are looked at while it is announced. A new network and a wake
/// from sleep change them, and the announcement with them.
const LOOK: Duration = Duration::from_secs(30);

/// The listener as it runs.
struct Runs {
    port: u16,
    bind: Option<String>,
    said: Option<Announce>,
    stop: CancellationToken,
}

impl Drop for Runs {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct Edge {
    shared: Arc<Shared>,
    sockets: Arc<Sockets>,
    runs: tokio::sync::Mutex<Option<Runs>>,
    nearby: Arc<Nearby>,
    /// Nothing when a setting of the direct connections is wrong.
    peers: Option<Peers>,
    stopping: AtomicBool,
}

impl Edge {
    async fn listen(self: &Arc<Self>, wanted: Listen) -> Result<u16, RpcError> {
        let mut runs = self.runs.lock().await;
        // The name alone changed: whoever is connected stays.
        if let Some(runs) = runs.as_mut().filter(|runs| runs.bind == wanted.bind && (runs.port == wanted.port || wanted.port == 0)) {
            self.nearby.update(of(wanted.announce.as_ref(), runs.port));
            runs.said = wanted.announce;
            return Ok(runs.port);
        }
        *runs = None;
        let address: IpAddr = match &wanted.bind {
            Some(bind) => bind.parse().map_err(|_| RpcError::new(format!("{bind} is no address to listen on.")))?,
            None => Ipv4Addr::UNSPECIFIED.into(),
        };
        let taken = |error: &std::io::Error| error.kind() == std::io::ErrorKind::AddrInUse;
        let mut bound = TcpListener::bind(SocketAddr::new(address, wanted.port)).await;
        if wanted.fallback && bound.as_ref().is_err_and(taken) {
            // Something else holds the usual port: a free one is taken, and kept from now on.
            bound = TcpListener::bind(SocketAddr::new(address, 0)).await;
        }
        let listener = bound.map_err(|error| {
            let code = if taken(&error) { "EADDRINUSE" } else { "LISTEN" };
            RpcError::coded(code, format!("Port {} can't be listened on: {error}", wanted.port))
        })?;
        let port = listener.local_addr().map_err(|error| RpcError::new(error.to_string()))?.port();
        let stop = CancellationToken::new();
        let (me, own) = (self.clone(), stop.clone());
        tokio::spawn(async move {
            let ended = listen(listener, me.shared.clone(), own.clone()).await;
            if let Err(error) = ended
                && !own.is_cancelled()
                && let Some(peer) = me.shared.peer.get()
            {
                let _ = peer.event(said::LOST, &json!({"error": error.to_string()})).await;
            }
        });
        self.nearby.update(of(wanted.announce.as_ref(), port));
        *runs = Some(Runs { port, bind: wanted.bind, said: wanted.announce, stop });
        tracing::info!(port, "listening for phones");
        Ok(port)
    }

    async fn quiet(&self) {
        *self.runs.lock().await = None;
        self.nearby.update(of(None, 0));
    }

    /// Announces the computer again when its addresses changed, for as long as it is announced.
    async fn look_around(&self) {
        loop {
            tokio::time::sleep(LOOK).await;
            if self.runs.lock().await.as_ref().is_some_and(|runs| runs.said.is_some()) {
                self.nearby.refresh();
            }
        }
    }
}

#[derive(Clone)]
struct FromWorkspace(Arc<Edge>);

impl Handler for FromWorkspace {
    fn request(&self, asked: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let edge = self.0.clone();
        Box::pin(async move {
            match asked.method.as_str() {
                call::LISTEN => reply(&Listening { port: edge.listen(asked.parse()?).await? }),
                call::QUIET => {
                    edge.quiet().await;
                    reply(&true)
                }
                call::HELLO => {
                    *edge.shared.hello.lock() = asked.parse()?;
                    reply(&true)
                }
                call::PEER => match &edge.peers {
                    Some(peers) => reply(&peers.step(asked.parse()?).await?),
                    None => Err(RpcError::coded("failure", "Peer connections are disabled on this computer.")),
                },
                HOST_STOPPING => {
                    edge.stopping.store(true, Ordering::Relaxed);
                    reply(&true)
                }
                other => Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {other}"))),
            }
        })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let edge = self.0.clone();
        match event.method.as_str() {
            tell::PART => {
                if let Ok(Of { call }) = event.parse()
                    && let Some(stream) = edge.shared.streams.lock().get(&call)
                {
                    // There is room: the workspace waits for a credit between two.
                    let _ = stream.try_send(event.bytes);
                }
            }
            tell::ANNOUNCE => edge.nearby.retry(),
            tell::PEER_OVER => {
                if let (Some(peers), Ok(said)) = (&edge.peers, event.parse()) {
                    peers.over(peers::session_of(&said));
                }
            }
            _ => edge.sockets.happened(&event),
        }
        Box::pin(async {})
    }
}

/// Runs the process until the workspace is gone or `stop` is asked for.
pub async fn run(ctx: bk_rt::RoleContext, stop: CancellationToken) -> Result<()> {
    let (sockets, heard) = Sockets::new();
    let shared = Arc::new(Shared { peer: OnceLock::new(), hello: Mutex::default(), streams: Mutex::default(), calls: AtomicU64::new(0) });
    let of_nearby = shared.clone();
    let nearby = announcer(move |state| {
        if let Some(peer) = of_nearby.peer.get().cloned() {
            tokio::spawn(async move { peer.event(said::NEARBY, &json!({"state": state})).await });
        }
    });
    let peers = Peers::new(shared.clone()).inspect_err(|error| tracing::error!("direct connections are off: {error}")).ok();
    let edge = Arc::new(Edge {
        shared: shared.clone(),
        sockets: sockets.clone(),
        runs: tokio::sync::Mutex::new(None),
        nearby,
        peers,
        stopping: AtomicBool::new(false),
    });
    let hub = bk_rt::hub::address(&ctx.paths, &ctx.boot);
    let connecting = bk_rt::hub::connect_with_patience(&hub, Role::Link, &ctx.boot, FromWorkspace(edge.clone()), PATIENCE);
    let (peer, _) = tokio::select! {
        connected = connecting => connected.map_err(|error| anyhow!(error.message)).context("the workspace can't be reached")?,
        () = stop.cancelled() => return Ok(()),
    };
    bk_rt::look::while_waiting(&peer);
    let _ = shared.peer.set(peer.clone());
    match &edge.peers {
        Some(peers) => peers.say(),
        None => drop(peer.event(said::PEERS, &peers::none()).await),
    }
    let telling = tokio::spawn(sockets.tell(heard, peer.clone()));
    let ended = tokio::select! {
        () = stop.cancelled() => Ok(()),
        () = peer.closed() => if edge.stopping.load(Ordering::Relaxed) { Ok(()) } else { Err(anyhow!("the workspace is gone")) },
        () = edge.look_around() => Ok(()),
    };
    *edge.runs.lock().await = None;
    edge.nearby.stop();
    if let Some(peers) = &edge.peers {
        peers.close().await;
    }
    telling.abort();
    ended
}
