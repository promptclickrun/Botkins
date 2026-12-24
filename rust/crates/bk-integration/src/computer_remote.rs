//! Computer use on a paired computer: whether a turn may, who the other computer is and the jobs
//! sent to it are Teamwork's (`requireRemoteTurn`, `peerCapabilities`, `remoteJob`); what this
//! computer does for others is ended by the node host (`cancelComputerJobs`). Follows
//! computer-node-display.mjs.

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use bk_computer::{
    Signal,
    neighbours::{Peer, Remote},
};
use bk_core::{BoxFuture, Turn, Workspace};
use bk_node::host::NodeHost;
use bk_state::{Chat, Run};
use bk_teamwork::{
    Hub,
    remote::{Scene, peer_capabilities},
};
use tokio_util::sync::CancellationToken;

pub struct PairedComputers {
    ws: Weak<Workspace>,
    teamwork: Weak<Hub>,
    node: OnceLock<Weak<NodeHost>>,
}

fn closing() -> Error {
    Error::new("Botkins is closing")
}

/// The bot, the chat as this turn has it, and whether its run is a panel's; with the run's id.
fn scene(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Result<(Scene, String)> {
    let state = ws.read();
    let bot = state.bot(&turn.speaking()).cloned();
    let chat = turn.see(&state, Chat::clone);
    let run = turn.run(&state, Run::clone);
    drop(state);
    let (Some(bot), Some(run)) = (bot, run) else { return Err(Error::new("This turn is no longer active.")) };
    Ok((Scene { bot, chat, panel: run.panel_id.is_some() }, run.id))
}

impl PairedComputers {
    pub fn new(ws: &Arc<Workspace>, teamwork: &Arc<Hub>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), teamwork: Arc::downgrade(teamwork), node: OnceLock::new() })
    }

    /// The node host, which is installed after computer use.
    pub fn connect(&self, node: &Arc<NodeHost>) {
        let _ = self.node.set(Arc::downgrade(node));
    }
}

impl Remote for PairedComputers {
    fn require_turn(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Result<()> {
        let hub = self.teamwork.upgrade().ok_or_else(closing)?;
        let (scene, _) = scene(ws, turn)?;
        hub.require_remote_turn(ws, &scene, turn, false, None)
    }

    fn peer(&self, host: &str) -> BoxFuture<Result<Peer>> {
        let (hub, host) = (self.teamwork.upgrade(), host.to_owned());
        Box::pin(async move {
            let hub = hub.ok_or_else(closing)?;
            let found = peer_capabilities(&*hub.ports.peers, Some(&host), None).await?;
            let named = |key: &str| found.at("host").text(key).unwrap_or_default().to_owned();
            Ok(Peer {
                server_id: named("serverId"),
                name: named("name"),
                online: found.truthy("online"),
                pin: found.filled("pin").map(str::to_owned),
                live: found
                    .at("capabilities")
                    .list("operations")
                    .iter()
                    .any(|op| op.text("id") == Some("screen.live") && op.at("version").as_f64() == Some(1.0)),
                step: found
                    .at("capabilities")
                    .list("operations")
                    .iter()
                    .find(|op| op.text("id") == Some("computer.step"))
                    .map_or(0, |op| op.at("version").as_i64().unwrap_or(1)),
            })
        })
    }

    /// JavaScript keeps the object of the linked computers and refuses a view that outlives it.
    fn epoch(&self) -> u64 {
        let mut hash = DefaultHasher::new();
        self.teamwork.upgrade().map(|hub| hub.ports.peers.self_id()).hash(&mut hash);
        hash.finish()
    }

    fn job(&self, turn: &Arc<Turn>, peer: &Peer, id: &str, operation: &str, params: Value, signal: Signal) -> BoxFuture<Result<Value>> {
        let (ws, hub, turn, peer) = (self.ws.upgrade(), self.teamwork.upgrade(), turn.clone(), peer.clone());
        let (id, operation) = (id.to_owned(), operation.to_owned());
        Box::pin(async move {
            let (Some(ws), Some(hub)) = (ws, hub) else { return Err(closing()) };
            signal.check()?;
            let (scene, run) = scene(&ws, &turn)?;
            let entry = json!({
                "id": id, "remote": {"hostId": peer.server_id, "hostName": peer.name}, "botId": scene.bot.id,
                "chatId": scene.chat.id, "runId": run, "started": now_ms(), "status": "working",
            });
            let cancel = CancellationToken::new();
            let watcher = tokio::spawn({
                let (cancel, signal) = (cancel.clone(), signal.clone());
                async move {
                    signal.stopped().await;
                    cancel.cancel();
                }
            });
            let payload = json!({"operation": operation, "params": params});
            let reply = hub.remote_job(&ws, &scene, &turn, &turn, &entry, payload, peer.pin.as_deref(), &cancel, false).await;
            watcher.abort();
            // The stop's own words, as the signal's reason is what JavaScript rejects with.
            reply.map_err(|error| signal.reason().unwrap_or(error))
        })
    }

    fn call(&self, host: &str, method: &str, params: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
        match self.teamwork.upgrade() {
            Some(hub) => hub.ports.peers.call(host, method, params, pin),
            None => Box::pin(async { Err(closing()) }),
        }
    }

    fn cancel_jobs(&self) -> BoxFuture<()> {
        let node = self.node.get().and_then(Weak::upgrade);
        // Not on the caller's stack: ending a job writes the state, which a caller may hold.
        Box::pin(async move {
            if let Some(node) = node {
                node.cancel_computer_jobs();
            }
        })
    }
}
