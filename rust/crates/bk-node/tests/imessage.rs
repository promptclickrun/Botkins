//! iMessage through a Mac node host: the channel manager on one computer, the node host on the Mac, the
//! bridge between them as the host makes it, and a made-up `imsg` on the Mac.
#![cfg(unix)]

mod common;
#[path = "../../bk-channels/tests/common/world.rs"]
mod world;

use std::{
    io::Write as _,
    os::unix::fs::PermissionsExt as _,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, json};
use bk_channels::{
    adapter::{Adapter, NodeBridge as _},
    adapters::imessage::{IMessage, Options},
    imsg::{Imsg, Run, launch_program},
    remote_bridge::{OFFLINE_CODE, PeerHost, PeerNodeBridge, Peers},
};
use bk_core::{BoxFuture, Event as Told, Responder, Workspace};
use bk_node::{messages::ImsgMessages, ports::Adapters};
use bk_state::Message;
use common::{Rig, peer};
use parking_lot::Mutex;
use world::World;

/// A watch tells what is added to `feed` from then on, and a send is written to `sent`.
const IMSG: &str = r#"#!/bin/sh
dir=$(dirname "$0")
case "$1" in
  watch)
    seen=$(($(wc -l < "$dir/feed")))
    echo $$ >> "$dir/watches"
    exec tail -n +$((seen + 1)) -f "$dir/feed" ;;
  send)
    echo "$*" >> "$dir/sent"
    if test -f "$dir/denied"; then echo "Not authorized to send Apple events (-1743)" >&2; exit 1; fi
    echo '{"status":"sent","guid":"FAKE"}' ;;
  rpc)
    read -r request
    echo '{"jsonrpc":"2.0","id":1,"result":{"ok":true,"guid":"FAKE","send_state":"sent"}}' ;;
  *) echo '{}' ;;
esac
"#;

struct Fake(PathBuf);

impl Imsg for Fake {
    fn find(&self) -> Option<String> {
        Some(self.0.join("imsg").to_string_lossy().into_owned())
    }

    fn launch(&self, file: &str, args: Vec<String>, timeout: Duration) -> BoxFuture<Run> {
        let file = file.to_owned();
        Box::pin(async move { launch_program(&file, &args, timeout).await })
    }
}

/// The Mac: a node host that has this computer's iMessage, over that `imsg` and a Messages database.
struct Mac {
    rig: Rig,
    dir: tempfile::TempDir,
    /// What the owner of the Mac was asked, and what they answer.
    asked: Arc<Mutex<Vec<String>>>,
    answer: Arc<Mutex<&'static str>>,
}

impl Mac {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("imsg");
        std::fs::write(&program, IMSG).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(dir.path().join("feed"), "").unwrap();
        let db = dir.path().join("chat.db");
        rusqlite::Connection::open(&db).unwrap().execute("CREATE TABLE message (guid TEXT, service TEXT)", []).unwrap();
        let options = Options { messages_db: Some(db), ..Options::with(Arc::new(Fake(dir.path().into()))) };
        let rig = Rig::with(Adapters { messages: Some(ImsgMessages::new(options)), ..Adapters::default() });
        rig.host.setup(&json!("Studio")).unwrap();
        let (asked, answer): (Arc<Mutex<Vec<String>>>, Arc<Mutex<&'static str>>) = (Arc::default(), Arc::new(Mutex::new("remember")));
        let (ws, asks, says) = (rig.ws.clone(), asked.clone(), answer.clone());
        tokio::spawn(async move {
            let owner = Responder { local: true, human: true, ..Responder::host() };
            loop {
                for view in ws.asks.views() {
                    let answer = json!({"action": *says.lock()});
                    if ws.asks.respond(&ws, view.text("id").unwrap(), answer, &owner).is_ok() {
                        asks.lock().push(view.text("operation").unwrap_or_default().to_owned());
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        Self { rig, dir, asked, answer }
    }

    /// A message arrives in Messages: in its database, and from `imsg`, which names no service.
    fn receives(&self, guid: &str, service: &str, text: &str) {
        let db = rusqlite::Connection::open(self.dir.path().join("chat.db")).unwrap();
        db.execute("INSERT INTO message VALUES (?1, ?2)", [guid, service]).unwrap();
        let line = json!({"guid": guid, "chat_id": 5, "sender": "+18165550100", "text": text, "is_from_me": false});
        let mut feed = std::fs::File::options().append(true).open(self.dir.path().join("feed")).unwrap();
        writeln!(feed, "{line}").unwrap();
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
    }

    /// The processes of the watches that were started, and whether each still runs.
    fn watches(&self) -> Vec<bool> {
        self.read("watches").lines().map(|pid| unsafe { libc::kill(pid.parse().unwrap(), 0) } == 0).collect()
    }
}

/// The link between the two computers: what the channel's computer asks reaches the node host, unless it is away.
struct Wire {
    mac: Arc<bk_node::host::NodeHost>,
    away: AtomicBool,
}

#[async_trait]
impl Peers for Wire {
    fn available(&self) -> bool {
        true
    }

    fn self_id(&self) -> String {
        "host-a".into()
    }

    async fn hosts(&self, _with_pin: bool) -> Result<Vec<PeerHost>> {
        Ok(vec![PeerHost { server_id: "host-b".into(), name: "Studio".into(), pin: None }])
    }

    async fn call(&self, _server: &str, operation: &str, payload: Value, _pin: Option<&str>) -> Result<Value> {
        if self.away.load(Ordering::SeqCst) {
            return Err(Error::coded(OFFLINE_CODE, "The computer is unreachable."));
        }
        self.mac.receive(peer(), operation, payload).await
    }
}

/// The computer with the channel, which polls the Mac often.
async fn channels(mac: &Mac) -> (World, Arc<Wire>, Arc<PeerNodeBridge>) {
    let wire = Arc::new(Wire { mac: mac.rig.host.clone(), away: AtomicBool::new(false) });
    let bridge = Arc::new(PeerNodeBridge::new(wire.clone(), Arc::new(|id: &str| Some((id.to_owned(), "Alpha".to_owned())))));
    let node = bridge.clone();
    let world = World::with(|ports| {
        ports.node = Some(node);
        ports.adapters.retain(|(kind, _)| kind != "imessage");
        ports.adapters.push((
            "imessage".into(),
            Arc::new(|_, node| {
                let options = Options { poll_interval_ms: 50, reconnect_base_ms: 20, reconnect_max_ms: 100, ..Options::system() };
                Arc::new(IMessage::new(options, node)) as Arc<dyn Adapter>
            }),
        ));
    });
    // The start of what was connected before, which would start a new connection a second time.
    world.settle().await;
    (world, wire, bridge)
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{what} didn't happen");
}

async fn add(world: &World) -> Value {
    let policy = json!({"dm": "open", "ownerAccounts": ["+18165550100"]});
    let input = json!({"kind": "imessage", "botId": "bot_a", "nodeHostId": "host-b", "policy": policy});
    world.manager.add(&world.ws, &input).await.unwrap()
}

fn status(world: &World) -> Value {
    world.manager.list_in(&world.ws.read()).as_array().unwrap()[0].at("status").clone()
}

fn texts(world: &World) -> Vec<String> {
    world.engine.submits.lock().iter().map(|sent| sent.text.clone()).collect()
}

/// The bot's turn ends with this reply.
fn replies(world: &World, ws: &Arc<Workspace>, reply: &str) {
    let chat = world.engine.submits.lock().last().unwrap().chat.clone();
    let run = world.engine.runs.lock().get(&chat).cloned().unwrap();
    {
        let mut state = ws.write();
        let message = Message { role: "assistant".into(), text: Some(reply.into()), run_id: Some(run.clone()), ..Message::default() };
        state.chat_mut(&chat).unwrap().messages.push(message);
        state.run_mut(&run).unwrap().status = "Completed".into();
    }
    ws.tell(Told::Turn { chat, run });
}

#[tokio::test(flavor = "multi_thread")]
async fn a_channel_watches_sends_and_tests_through_the_mac_and_reconnects() {
    let mac = Mac::new();
    let (world, wire, bridge) = channels(&mac).await;
    let added = add(&world).await;
    let id = added.at("id").clone();
    until("the watch", || mac.watches() == [true]).await;
    until("connected", || status(&world).text("state") == Some("connected")).await;
    assert_eq!(status(&world).text("detail"), Some("Watching iMessage via node Studio."));
    assert_eq!(mac.asked.lock().as_slice(), ["channel.imessage.watch"]);

    let tested = world.manager.test(&world.ws, &id).await.unwrap();
    assert!(tested.yes("ok"), "{tested}");
    assert_eq!(tested.text("detail"), Some("Node Studio ready for iMessage (Basic)."));

    // A message in: the node says it was an iMessage, so it counts as the owner's.
    mac.receives("G1", "iMessage", "what is on today?");
    until("the message", || texts(&world).len() == 1).await;
    assert!(world.engine.submits.lock()[0].owner, "{:?}", texts(&world));
    mac.receives("G2", "SMS", "and this?");
    until("the text message", || texts(&world).len() == 2).await;
    assert!(!world.engine.submits.lock()[1].owner, "{:?}", texts(&world));

    // A reply out, with the send grant of its own.
    replies(&world, &world.ws, "Nothing today.");
    until("the reply", || mac.read("sent").contains("send --chat-id 5 --text Nothing today.")).await;
    assert_eq!(mac.asked.lock().as_slice(), ["channel.imessage.watch", "channel.imessage.send"]);

    // The Mac is away, and its node host has started over when it is back: the watch starts again.
    wire.away.store(true, Ordering::SeqCst);
    mac.rig.host.close();
    until("the watch ended", || mac.watches() == [false]).await;
    wire.away.store(false, Ordering::SeqCst);
    until("a new watch", || mac.watches() == [false, true]).await;
    mac.receives("G3", "iMessage", "still there?");
    until("the message after", || texts(&world).len() == 3).await;

    // A computer that starts over asks from 0, and isn't given again what it already has.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let again = bridge.watch("host-b", id.as_str().unwrap(), "bot_a", "start", 0.0).await.unwrap();
    assert_eq!(again.list("events"), [] as [Value; 0], "{again}");

    // Removing the connection ends the watch, and asks nothing even with the grants gone.
    mac.rig.host.revoke_grant(None).unwrap();
    let asked = mac.asked.lock().len();
    world.manager.remove(&world.ws, &id).await.unwrap();
    until("no watch is left", || mac.watches() == [false, false]).await;
    let now = mac.asked.lock().clone();
    assert_eq!(now.len(), asked, "{now:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watch_the_mac_refuses_is_not_asked_for_again() {
    let mac = Mac::new();
    *mac.answer.lock() = "deny";
    let (world, _wire, _bridge) = channels(&mac).await;
    add(&world).await;
    until("refused", || status(&world).text("state") == Some("auth_error")).await;
    let detail = status(&world).text("detail").unwrap().to_owned();
    assert!(detail.starts_with("iMessage access was denied on Studio."), "{detail}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mac.asked.lock().len(), 1);
    assert!(mac.watches().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn denied_node_send_is_never_recorded_as_a_reply() {
    let mac = Mac::new();
    std::fs::write(mac.dir.path().join("denied"), "").unwrap();
    let (world, _, _) = channels(&mac).await;
    let id = add(&world).await.at("id").clone();
    until("watch", || mac.watches() == [true]).await;
    mac.receives("G1", "iMessage", "question");
    until("turn", || !texts(&world).is_empty()).await;
    replies(&world, &world.ws, "Synthetic answer");
    let logs = || world.manager.logs(&world.ws, &id, &Value::Null).unwrap();
    until("outcome", || logs().as_array().unwrap().iter().any(|r| matches!(r.text("decision"), Some("error" | "reply_sent")))).await;
    let audit = logs();
    eprintln!("node denial: {}", audit[0]);
    assert_eq!(audit[0].text("decision"), Some("error"));
    assert!(audit[0].text("reason").unwrap().contains("permission"));
    assert_eq!(mac.read("sent").lines().count(), 1);
    world.manager.stop_all(&world.ws).await;
}
