//! Each start of a connection has a generation. What an older start reports late (an error, a status, a success) must do
//! nothing to a newer start, and must not leave an adapter running that was paused or replaced.

mod common;

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, json};
use bk_channels::{
    adapter::{Adapter, Capabilities, Delivery, NodeBridge, Outgoing, Secrets, StartContext, Status, Tested},
    adapters::imessage::{IMessage, Options},
};
use bk_core::Workspace;
use common::world::World;
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// An adapter whose start waits for the test to let it go, and then fails or succeeds.
struct Slow {
    gate: Option<Arc<Notify>>,
    fails: bool,
    started: AtomicBool,
    stopped: AtomicBool,
}

impl Slow {
    fn held(fails: bool) -> Arc<Self> {
        Arc::new(Self { gate: Some(Arc::new(Notify::new())), fails, started: AtomicBool::new(false), stopped: AtomicBool::new(false) })
    }

    fn quick() -> Arc<Self> {
        Arc::new(Self { gate: None, fails: false, started: AtomicBool::new(false), stopped: AtomicBool::new(false) })
    }

    fn release(&self) {
        if let Some(gate) = &self.gate {
            gate.notify_one();
        }
    }

    async fn started(&self) {
        for _ in 0..500 {
            if self.started.load(Ordering::SeqCst) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the adapter never started");
    }
}

struct Handle(Arc<Slow>);

#[async_trait]
impl Adapter for Handle {
    fn capabilities(&self) -> Capabilities {
        Capabilities { max_length: 200, markdown_flavor: "plain", threads: true, files: true, typing: false, read_receipts: false, tier: None }
    }
    async fn start(&self, ctx: StartContext) -> Result<()> {
        self.0.started.store(true, Ordering::SeqCst);
        if let Some(gate) = &self.0.gate {
            gate.notified().await;
        }
        if self.0.fails {
            // A late word of its own, before it fails.
            (ctx.on_status)(Status::new("auth_error", "late trouble"));
            return Err(Error::new("late failure: bad token"));
        }
        (ctx.on_status)(Status::new("connected", "Up"));
        Ok(())
    }
    async fn stop(&self) {
        self.0.stopped.store(true, Ordering::SeqCst);
    }
    async fn send(&self, _to: &Outgoing) -> Result<Delivery> {
        Ok(Delivery::default())
    }
    async fn test(&self, _connection: &Value, _secrets: &Secrets, _node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        Ok(Tested { ok: true, ..Tested::default() })
    }
}

/// A world whose telegram adapters come from a queue, oldest first.
fn world(queue: Vec<Arc<Slow>>) -> World {
    let queue = Arc::new(Mutex::new(VecDeque::from(queue)));
    World::with(move |ports| {
        let queue = queue.clone();
        ports.adapters.push((
            "telegram".into(),
            Arc::new(move |_connection, _node| {
                let next = queue.lock().pop_front().expect("an adapter was made that the test did not expect");
                Arc::new(Handle(next)) as Arc<dyn Adapter>
            }),
        ));
    })
}

async fn connection(world: &World) -> String {
    // The host's own start of every connection runs once, as a task: let it pass before one is added.
    world.settle().await;
    let added = world
        .manager
        .add(&world.ws, &json!({"kind": "telegram", "label": "Gen", "botId": "bot_a", "secrets": {"botToken": "tok-1234"}, "autoStart": false}))
        .await
        .expect("added");
    added.text("id").expect("an id").to_owned()
}

fn state_of(world: &World, id: &str) -> String {
    let list = world.manager.list_in(&world.ws.read());
    list.as_array()
        .into_iter()
        .flatten()
        .find(|conn| conn.text("id") == Some(id))
        .and_then(|conn| conn.at("status").text("state").map(str::to_owned))
        .unwrap_or_default()
}

fn start_in_background(world: &World, id: &str) -> tokio::task::JoinHandle<Result<()>> {
    let (manager, ws, id): (_, Arc<Workspace>, _) = (world.manager.clone(), world.ws.clone(), id.to_owned());
    tokio::spawn(async move { manager.start_connection(&ws, &id).await })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_failure_of_an_older_start_leaves_the_newer_adapter_running() {
    let (old, new) = (Slow::held(true), Slow::quick());
    let world = world(vec![old.clone(), new.clone()]);
    let id = connection(&world).await;

    let first = start_in_background(&world, &id);
    old.started().await;
    world.manager.start_connection(&world.ws, &id).await.expect("the restart works");
    assert!(old.stopped.load(Ordering::SeqCst), "a restart stops the one that was starting");
    assert_eq!(state_of(&world, &id), "connected");

    old.release();
    assert!(first.await.expect("joined").is_err(), "the old start still reports its failure to who waited for it");
    assert!(!new.stopped.load(Ordering::SeqCst), "the late failure did not stop the newer adapter");
    assert_eq!(state_of(&world, &id), "connected", "nor did it change what the newer one said");

    world.manager.stop_connection(&id).await;
    assert!(new.stopped.load(Ordering::SeqCst), "the newer adapter was still the one that was registered");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_failure_after_a_pause_leaves_nothing_running_and_the_status_paused() {
    let old = Slow::held(true);
    let world = world(vec![old.clone()]);
    let id = connection(&world).await;

    let first = start_in_background(&world, &id);
    old.started().await;
    world.manager.pause(&world.ws, &json!(id)).await.expect("paused");
    assert!(old.stopped.load(Ordering::SeqCst));
    assert_eq!(state_of(&world, &id), "paused");

    old.release();
    assert!(first.await.expect("joined").is_err());
    assert_eq!(state_of(&world, &id), "paused", "the late failure doesn't say auth_error over a pause");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_success_of_an_older_start_is_stopped_and_the_newer_one_stays() {
    let (old, new) = (Slow::held(false), Slow::quick());
    let world = world(vec![old.clone(), new.clone()]);
    let id = connection(&world).await;

    let first = start_in_background(&world, &id);
    old.started().await;
    world.manager.start_connection(&world.ws, &id).await.expect("the restart works");
    old.release();
    first.await.expect("joined").expect("the old start ended well");
    assert!(old.stopped.load(Ordering::SeqCst));
    assert!(!new.stopped.load(Ordering::SeqCst));
    world.manager.stop_connection(&id).await;
    assert!(new.stopped.load(Ordering::SeqCst));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_success_after_a_pause_does_not_stay_running() {
    let old = Slow::held(false);
    let world = world(vec![old.clone()]);
    let id = connection(&world).await;

    let first = start_in_background(&world, &id);
    old.started().await;
    world.manager.pause(&world.ws, &json!(id)).await.expect("paused");
    old.stopped.store(false, Ordering::SeqCst);
    old.release();
    first.await.expect("joined").expect("the old start ended well");
    assert!(old.stopped.load(Ordering::SeqCst), "a start that finishes after a pause is stopped again");
    assert_eq!(state_of(&world, &id), "paused");
}

/// A node that records the watches it is asked for.
#[derive(Default)]
struct Watched(Mutex<Vec<String>>);

#[async_trait]
impl NodeBridge for Watched {
    async fn watch(&self, _node: &str, _connection: &str, _bot: &str, action: &str, _cursor: f64) -> Result<Value> {
        self.0.lock().push(action.to_owned());
        Ok(json!({"cursor": 0, "events": []}))
    }
    async fn send(&self, _node: &str, _connection: &str, _bot: &str, _chat: &str, _text: &str) -> Result<Value> {
        unimplemented!()
    }
    async fn presence(&self, _node: &str, _connection: &str, _bot: &str, _chat: &str, _action: &str) -> Result<Value> {
        unimplemented!()
    }
    async fn check_node(&self, _node: &str) -> Result<Value> {
        unimplemented!()
    }
}

#[tokio::test]
async fn a_start_that_was_cancelled_asks_the_node_for_no_watch() {
    let node = Arc::new(Watched::default());
    // Without a fixed order, the pick between the cancel and the watch is random: one start wouldn't show it.
    for _ in 0..64 {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let context = StartContext {
            connection: json!({"id": "ch_1", "botId": "bot_a", "transport": "imsg_node", "nodeHostId": "host-b"}),
            secrets: Secrets::default(),
            cancel,
            on_status: Arc::new(|_| {}),
            on_message: Arc::new(|_| Box::pin(async {})),
            node: Some(node.clone()),
        };
        IMessage::new(Options::system(), None).start(context).await.unwrap();
    }
    assert_eq!(*node.0.lock(), [] as [&str; 0]);
}
