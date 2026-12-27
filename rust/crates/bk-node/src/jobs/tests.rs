//! A poll already submitted on the Mac can outlive the channel that asked for it.

#[path = "../../tests/common/mod.rs"]
mod common;
#[path = "../../../bk-channels/tests/common/world.rs"]
mod world;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Result, Value, json};
use bk_channels::{
    Ports,
    adapters::imessage::{IMessage, Options},
    remote_bridge::{PeerHost, PeerNodeBridge, Peers},
};
use bk_core::{BoxFuture, Responder};
use bk_state::Bot;
use common::{Rig, job, peer};
use futures_util::FutureExt;
use parking_lot::Mutex;
use tokio::sync::{Barrier, oneshot};

use crate::{
    host::NodeHost,
    ports::{Adapters, Messages, WatchSink, Watching},
};

tokio::task_local!(static CLAIM: Arc<Barrier>);

/// Only the receiver of the chosen poll stops here. Cancellation and stop run as usual.
pub(super) async fn before_claim() {
    if let Ok(gate) = CLAIM.try_with(Arc::clone) {
        gate.wait().await;
        gate.wait().await;
    }
}

#[derive(Default)]
struct Watches {
    starts: AtomicUsize,
    active: Arc<AtomicUsize>,
}

struct Running(Arc<AtomicUsize>);

impl Watching for Running {
    fn stop(&self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Messages for Watches {
    fn available(&self) -> bool {
        true
    }
    fn status(&self) -> Value {
        json!({})
    }
    fn ensure_status(&self) -> BoxFuture<Value> {
        Box::pin(async { json!({}) })
    }

    fn start_watch(&self, _: &str, _: &str, _: Arc<dyn WatchSink>) -> BoxFuture<Result<Arc<dyn Watching>>> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        self.active.fetch_add(1, Ordering::SeqCst);
        let handle = Running(self.active.clone());
        Box::pin(async move { Ok(Arc::new(handle) as Arc<dyn Watching>) })
    }

    fn send(&self, _: &str, _: &str, _: &str) -> BoxFuture<Result<Value>> {
        unreachable!()
    }
    fn presence(&self, _: &str, _: &str, _: Value) -> BoxFuture<Result<Value>> {
        unreachable!()
    }
}

fn mac() -> (Rig, Arc<Watches>) {
    let watches = Arc::new(Watches::default());
    let rig = Rig::with(Adapters { messages: Some(watches.clone()), ..Adapters::default() });
    rig.host.setup(&json!("Studio")).unwrap();
    (rig, watches)
}

struct Wire {
    mac: Arc<NodeHost>,
    gate: Arc<Barrier>,
    answer: Mutex<Option<oneshot::Sender<Result<Value>>>>,
}

#[async_trait]
impl Peers for Wire {
    fn available(&self) -> bool {
        true
    }
    fn self_id(&self) -> String {
        "host-a".into()
    }
    async fn hosts(&self, _: bool) -> Result<Vec<PeerHost>> {
        Ok(vec![PeerHost { server_id: "host-b".into(), name: "Studio".into(), pin: None }])
    }

    async fn call(&self, _: &str, operation: &str, payload: Value, _: Option<&str>) -> Result<Value> {
        let action = payload.at("params").text("action");
        if operation == "job.submit" && action == Some("poll") {
            // Dropping the caller does not drop receive on the other computer.
            let mac = self.mac.clone();
            let answer = self.answer.lock().take().unwrap();
            return tokio::spawn(CLAIM.scope(self.gate.clone(), async move {
                let result = mac.receive(peer(), "job.submit", payload).await;
                answer.send(result.clone()).unwrap();
                result
            }))
            .await
            .unwrap();
        }
        let start = action == Some("start");
        let result = self.mac.receive(peer(), operation, payload).await?;
        if start {
            // Remember the first approval only. Any later card stays up.
            let ws = self.mac.workspace()?;
            let owner = Responder { local: true, human: true, ..Responder::host() };
            let cards = ws.asks.views();
            assert_eq!(cards.len(), 1);
            ws.asks.respond(&ws, cards[0].text("id").unwrap(), json!({"action":"remember"}), &owner)?;
        }
        Ok(result)
    }
}

#[tokio::test(start_paused = true)]
async fn removing_a_channel_before_the_poll_claims_its_job_cannot_open_a_card() {
    let (rig, watches) = mac();
    let gate = Arc::new(Barrier::new(2));
    let (answer, received) = oneshot::channel();
    let wire = Arc::new(Wire { mac: rig.host.clone(), gate: gate.clone(), answer: Mutex::new(Some(answer)) });
    let node = Arc::new(PeerNodeBridge::new(wire, Arc::new(|id| Some((id.to_owned(), "Alpha".into())))));
    let dir = tempfile::tempdir().unwrap();
    let ws = world::workspace(dir.path());
    ws.put_vault(Arc::new(world::MemoryVault::default()));
    ws.write().bots_mut().push(Bot { id: "bot_a".into(), name: "Alpha".into(), ..Bot::default() });
    let mut ports = Ports { node: Some(node), ..Ports::default() };
    ports.adapters.push(("imessage".into(), Arc::new(|_, node| Arc::new(IMessage::new(Options::system(), node)))));
    let manager = bk_channels::install(&ws, &mut bk_core::Registry::default(), ports);
    let channel = manager.add(&ws, &json!({"kind":"imessage", "botId":"bot_a", "nodeHostId":"host-b"})).await.unwrap();

    gate.wait().await;
    assert_eq!(watches.active.load(Ordering::SeqCst), 1);
    assert_eq!(rig.host.with(|data| data.grants.len()), 1);
    rig.host.revoke_grant(None).unwrap();
    manager.remove(&ws, channel.at("id")).await.unwrap();
    assert!(rig.ws.asks.views().is_empty());
    assert_eq!(watches.active.load(Ordering::SeqCst), 0);
    gate.wait().await;
    let poll = received.await.unwrap().unwrap();
    assert_eq!(poll.text("status"), Some("cancelled"));
    let cards = rig.ws.asks.views();
    assert!(cards.is_empty(), "{cards:?}");
    assert_eq!(watches.starts.load(Ordering::SeqCst), 1);
    assert_eq!(watches.active.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_cancelled_poll_cannot_restart_a_watch_or_replace_its_terminal_status() {
    let (rig, watches) = mac();
    rig.ws.write().settings_mut().put("approval", "all");
    let watch = |action: &str| json!({"params": {"connectionId": "ch_1", "action": action}});
    let operation = "channel.imessage.watch";
    let start = rig.ask(operation, 1, watch("start")).await.unwrap();
    assert_eq!(start.text("status"), Some("completed"));
    assert_eq!(watches.active.load(Ordering::SeqCst), 1);

    let rig = Arc::new(rig);
    let mac = rig.clone();
    let gate = Arc::new(Barrier::new(2));
    let poll = tokio::spawn(CLAIM.scope(gate.clone(), async move { mac.ask(operation, 2, watch("poll")).await.unwrap() }));
    gate.wait().await;
    let cancelled = rig.host.receive(peer(), "job.cancel", json!({"id": job(2)})).await.unwrap();
    assert_eq!(cancelled.text("status"), Some("cancelled"));
    let stop = rig.ask(operation, 3, watch("stop")).await.unwrap();
    assert_eq!(stop.text("status"), Some("completed"));
    assert_eq!(watches.active.load(Ordering::SeqCst), 0);
    gate.wait().await;
    let answer = poll.await.unwrap();
    assert_eq!((answer.text("status"), watches.starts.load(Ordering::SeqCst), watches.active.load(Ordering::SeqCst)), (Some("cancelled"), 1, 0));
    assert_eq!(rig.status(2).await.unwrap(), cancelled);
    assert!(rig.ws.asks.views().is_empty());
}

#[tokio::test]
async fn cancellation_sees_a_claim_that_won_while_it_was_about_to_edit_the_row() {
    let (rig, watches) = mac();
    let rig = Arc::new(rig);
    let mac = rig.clone();
    let gate = Arc::new(Barrier::new(2));
    let poll = tokio::spawn(CLAIM.scope(gate.clone(), async move {
        mac.ask("channel.imessage.watch", 2, json!({"relayApproval":false, "params":{"action":"poll", "connectionId":"ch_1"}})).await.unwrap()
    }));
    gate.wait().await;

    // A status request takes the pending job just before cancel locks its row.
    let mac = rig.clone();
    let claim = move || {
        let answer = mac.status(2).now_or_never().unwrap().unwrap();
        assert_eq!(answer.text("status"), Some("pending"));
        assert_eq!(mac.ws.asks.views().len(), 1);
    };
    let cancel = rig.host.receive(peer(), "job.cancel", json!({"id": job(2)}));
    let answer = crate::host::BEFORE_CANCEL.scope(Box::new(claim), cancel).await.unwrap();
    assert_eq!(answer.text("status"), Some("cancelled"));
    assert!(rig.ws.asks.views().is_empty());
    gate.wait().await;
    assert_eq!(poll.await.unwrap(), answer);
    assert!(rig.ws.asks.views().is_empty());
    assert_eq!(watches.starts.load(Ordering::SeqCst), 0);
}
