//! A phone's whole way, on this computer alone: the client that the apps have, over HTTP to the real
//! process at the edge, which speaks to the hub over its socket, and the gate and the workspace behind
//! it. The edge listens on 127.0.0.1 only and announces nothing; there is no relay.

#[path = "../../bk-gate/tests/support/mod.rs"]
mod support;

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json};
use bk_gate::{Gate, edge::FromEdge, gate::Webhooks};
use bk_host::hub::{Hub, Serves};
use bk_ipc::{BoxFuture, Handler, Peer};
use bk_linkclient::{
    client::{LinkClient, LinkOptions, LinkState},
    enroll::pair,
    http::HttpFetch,
    keys::PairDevice,
    pairing::PairTarget,
};
use bk_proto::role::Role;
use bk_rt::{Paths, RoleContext};
use bytes::Bytes;
use parking_lot::Mutex;
use support::{World, host::says, until, world_saying};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const BOOT: &str = "a-made-up-secret-of-this-start";

/// The process at the edge, as the workspace takes it.
struct EdgeRole(Arc<Gate>);

impl Serves for EdgeRole {
    fn handler(&self, number: u64) -> Arc<dyn Handler> {
        Arc::new(FromEdge::new(&self.0, number))
    }

    fn arrived(&self, peer: Peer, number: u64) -> BoxFuture<()> {
        let edge = self.0.edge.clone();
        Box::pin(async move { edge.serve(peer, number).await })
    }
}

/// Another service's call is told back what it was, so that what arrived can be compared.
struct Echo;

impl Webhooks for Echo {
    fn call(&self, route: String, method: String, headers: bk_base::Map, body: Bytes) -> bk_core::BoxFuture<(u16, Value)> {
        let sum: u64 = body.iter().enumerate().map(|(at, byte)| at as u64 * u64::from(*byte)).sum();
        let header = headers.get("x-test").cloned().unwrap_or_default();
        Box::pin(async move { (201, json!({"route": route, "method": method, "length": body.len(), "sum": sum, "header": header})) })
    }
}

/// The process at the edge, with a runtime of its own: when it ends, nothing of it is left, as when a
/// process exits.
struct Running {
    stop: CancellationToken,
    thread: std::thread::JoinHandle<anyhow::Result<()>>,
}

/// A folder whose paths stay short: a socket's path may be no longer than about a hundred bytes. A pipe on Windows is not a path.
fn short_folder() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    builder.prefix("bk");
    #[cfg(unix)]
    return builder.tempdir_in("/tmp").unwrap();
    #[cfg(windows)]
    return builder.tempdir().unwrap();
}

fn start_edge(paths: &Paths) -> Running {
    let stop = CancellationToken::new();
    let context = RoleContext { paths: paths.clone(), boot: BOOT.into() };
    let own = stop.clone();
    let thread = std::thread::spawn(move || tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(bk_edge::run(context, own)));
    Running { stop, thread }
}

impl Running {
    async fn end(self) {
        self.stop.cancel();
        tokio::task::spawn_blocking(move || self.thread.join().unwrap()).await.unwrap().unwrap();
    }
}

/// What the phone was told.
#[derive(Default)]
struct Seen {
    batches: Mutex<Vec<bk_base::Map>>,
    states: Mutex<Vec<LinkState>>,
}

impl Seen {
    fn options(self: &Arc<Self>) -> LinkOptions {
        let (parts, states) = (self.clone(), self.clone());
        let fetch = Arc::new(HttpFetch::new().expect("a transport"));
        let mut options = LinkOptions::new(
            fetch,
            Arc::new(move |changed, _| {
                parts.batches.lock().push(changed);
                Ok(())
            }),
            Arc::new(move |state| states.states.lock().push(state)),
        );
        options.stream_appends = true;
        options.chat_page_deltas = true;
        options.chat_summary_deltas = true;
        options
    }

    fn state(&self) -> Option<LinkState> {
        self.states.lock().last().copied()
    }

    fn any(&self, fits: impl Fn(&bk_base::Map) -> bool) -> bool {
        self.batches.lock().iter().any(fits)
    }

    /// The reply as it stood, each time the phone was told of it.
    fn reply(&self) -> Vec<String> {
        self.batches.lock().iter().filter_map(|batch| batch.get("text:a")?.text("stream").map(str::to_owned)).collect()
    }
}

/// The port the edge listens on, once it does, and on this computer alone.
async fn port(world: &World) -> u16 {
    until("the edge listens", || world.gate.edge.listens().is_some()).await;
    let listens = world.gate.edge.listens().unwrap();
    assert_eq!(listens.bind.as_deref(), Some("127.0.0.1"));
    assert!(listens.announce.is_none());
    listens.port
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_reaches_the_workspace_through_the_edge_and_the_edge_may_come_and_go() {
    let held = Arc::new(Semaphore::new(0));
    let answer = held.clone();
    let world = world_saying(&["a"], move |_, _| says("Done.").when(&answer));
    {
        let mut state = world.host.ws.write();
        let chat = state.chat_mut("a").unwrap();
        for at in 0..150 {
            chat.messages.push(bk_state::Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("{at} {}", "word ".repeat(100)), at));
        }
    }
    world.gate.set_webhooks(Arc::new(Echo));
    // A socket's path may be no longer than about a hundred bytes.
    let folder = short_folder();
    let paths = Paths::new(folder.path());
    paths.ensure().unwrap();
    let hub = Hub::new(BOOT, "0.0.0", folder.path());
    hub.serve(Role::Link, Arc::new(EdgeRole(world.gate.clone())));
    hub.open();
    let closing = CancellationToken::new();
    tokio::spawn(hub.clone().listen(bk_rt::hub::listen(&bk_rt::hub::address(&paths, BOOT)).unwrap(), closing.clone()));
    tokio::spawn(world.gate.clone().keep(closing.clone()));
    let first = start_edge(&paths);
    until("the edge is here", || world.gate.edge.is_here()).await;
    // Not the port that a Botkins of the person's would be on: the phone also tries this computer's
    // other addresses at it.
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    world.link.store.change(|data| data.port = free).unwrap();
    world.link.set_enabled(true).await.unwrap();
    let port = port(&world).await;
    let address = format!("127.0.0.1:{port}");

    // Whoever has just been given a code can be asked for it at once: the process at the edge, which
    // answers that by itself, says that one is open. What was true before never comes after it.
    for _ in 0..30 {
        world.link.edge().start_pairing(None).await.unwrap();
        let hello = reqwest::get(format!("http://{address}/botkins/v1/hello")).await.unwrap().bytes().await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&hello).unwrap()["pairing"], json!(true));
        world.link.edge().cancel_pairing();
    }

    // Pairing, a session and the first parts, as the app does it.
    let code = world.link.edge().start_pairing(None).await.unwrap().text("code").unwrap().to_owned();
    let target = PairTarget { hosts: vec![address.clone()], code, server_id: Some(world.server_id.clone()), ..Default::default() };
    let device = PairDevice { name: "Test phone".into(), platform: "test".into(), ..Default::default() };
    let pairing = pair(&HttpFetch::new().unwrap(), &target, &device).await.expect("pairing works");
    let seen = Arc::new(Seen::default());
    let phone = LinkClient::new(pairing, seen.options()).unwrap();
    phone.start(false);
    phone.watch(&["a".to_owned()], None, None);
    until("the page of the chat", || seen.any(|batch| batch.get("chat:a").is_some_and(|page| page.to_string().contains("149 word")))).await;
    until("it follows", || world.gate.edge.follows() == 1 && world.sync.waiting() == 1).await;

    // A call whose answer is large comes whole.
    let page = phone.call("link.messages", vec![json!("a"), json!(150), json!(150)]).await.expect("the page");
    let messages = page.list("messages");
    assert_eq!(messages.len(), 150);
    assert_eq!(messages[149].text("text"), Some(format!("149 {}", "word ".repeat(100)).as_str()));

    // A reply that is being written arrives in order, as it grows, on the follow.
    let snapshots = seen.batches.lock().iter().filter(|batch| batch.contains_key("bots")).count();
    world.host.send("a", "Write");
    world.host.until("the bot is at work", |host| !host.harness.prompts().is_empty()).await;
    let turn = world.host.ws.active.get("a").unwrap();
    let words: Vec<String> = (0..300).map(|at| format!("word{at} ")).collect();
    for word in &words {
        let event = json!({"sessionId": "a", "turn": turn.run_id, "type": "assistant.message_delta", "data": {"messageId": "1", "deltaContent": word}});
        world.host.engine.heard(&world.host.ws, bk_proto::session::tell::EVENT, event).await;
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let whole = words.concat();
    until("the whole reply so far", || seen.reply().last() == Some(&whole)).await;
    let reply = seen.reply();
    assert!(reply.len() > 1, "it came in pieces");
    assert!(reply.windows(2).all(|two| two[1].starts_with(&two[0])), "each piece adds to the one before it");
    // A piece out of its order would have had the phone ask for everything again.
    assert_eq!(seen.batches.lock().iter().filter(|batch| batch.contains_key("bots")).count(), snapshots);
    assert_eq!(seen.state(), Some(LinkState::Online));
    held.add_permits(1);

    // Another service calls, with bytes that are no text.
    let body: Vec<u8> = (0..40_000u32).map(|at| (at % 251) as u8).collect();
    let sum: u64 = body.iter().enumerate().map(|(at, byte)| at as u64 * u64::from(*byte)).sum();
    let call = reqwest::Client::new().post(format!("http://{address}/botkins/v1/webhooks/hook1")).header("x-test", "here").body(body);
    let answered = call.send().await.unwrap();
    assert_eq!(answered.status().as_u16(), 201);
    let echoed: Value = serde_json::from_slice(&answered.bytes().await.unwrap()).unwrap();
    assert_eq!(echoed, json!({"route": "hook1", "method": "POST", "length": 40_000, "sum": sum, "header": "here"}));

    // The process at the edge ends while the phone is connected: nothing of its connection is left.
    until("it follows again", || world.gate.edge.follows() == 1).await;
    first.end().await;
    until("nothing is left of the old one", || {
        !world.gate.edge.is_here() && hub.peer(Role::Link).is_none() && world.gate.edge.follows() == 0 && world.sync.waiting() == 0
    })
    .await;
    assert!(world.gate.edge.listens().is_none());
    assert!(hub.processes().is_empty());

    // Another one comes. It listens where the one before did, and the phone finds it by itself.
    let second = start_edge(&paths);
    until("the next one is here", || world.gate.edge.is_here()).await;
    assert_eq!(self::port(&world).await, port);
    world.rename("a", "Back again");
    until("the phone is told", || seen.any(|batch| batch.get("chats").is_some_and(|rows| rows.to_string().contains("Back again")))).await;
    assert_eq!(seen.state(), Some(LinkState::Online));

    // The phone goes: its follow goes with its connection.
    phone.stop();
    until("nothing is left of the phone's calls", || world.gate.edge.follows() == 0 && world.sync.waiting() == 0).await;
    second.end().await;
    closing.cancel();
}
