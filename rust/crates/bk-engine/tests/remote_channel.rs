//! Messages of another computer's channel, on the real engine: one that waits behind a turn typed here when that turn is
//! stopped, and their answers when this computer stops while they are worked on or right after.

mod common;

use std::{path::Path, sync::Arc, time::Duration};

use bk_base::{Json, Map, Value, json};
use bk_channels::{ChannelManager, Ports, RemotePeer};
use bk_core::{BoxFuture, Feature, Use, queued};
use bk_teamwork::{
    Hub,
    port::{ChildEngine, ChildReply, ChildTurn, Ports as TeamPorts},
};
use common::*;
use parking_lot::Mutex;
use tokio::sync::Semaphore;

const FIRST: &str = "11111111-2222-4333-8444-555555555555";
const SECOND: &str = "0123abcd-0123-4567-89ab-0123456789ab";

/// What the computer with the channel asks of this one.
async fn ask(manager: &Arc<ChannelManager>, host: &Host, operation: &str, payload: Value) -> Value {
    let peer = RemotePeer {
        profile_id: "profile".into(),
        server_id: "mac".into(),
        server_key: "mac-key".into(),
        target_id: "box".into(),
        target_key: "box-key".into(),
        name: "Mac".into(),
        target_name: "Box".into(),
    };
    manager.receive_remote_turn(&host.ws, &peer, operation, &payload).await.unwrap()
}

fn message(id: &str, text: &str) -> Value {
    json!({"id": id, "kind": "imessage", "connectionId": "c1", "botId": "ada", "conversationId": "42", "sender": {"id": "+15550001"}, "text": text, "isDirect": true, "later": true, "handOver": true})
}

/// A workspace in a folder with the engine and the channels. The manager isn't started.
fn computer(dir: &Path, harness: &Arc<Scripted>) -> (Host, Arc<ChannelManager>) {
    let channels: Arc<Mutex<Option<Arc<ChannelManager>>>> = Arc::default();
    let installed = channels.clone();
    let host = open_with(dir, harness, move |ws, registry| {
        *installed.lock() = Some(bk_channels::install(ws, registry, Ports::default()));
    });
    let manager = channels.lock().clone().unwrap();
    (host, manager)
}

/// The replies that wait to be handed over, as (message, text).
fn waiting(host: &Host) -> Vec<(String, String)> {
    let state = host.ws.read();
    let held = state.key("channelLater").as_array().into_iter().flatten();
    held.map(|held| (held.text("turn").unwrap_or_default().to_owned(), held.text("text").unwrap_or_default().to_owned())).collect()
}

/// As the computer with the channel does: asks until there is an answer, and says that it has it.
async fn take(manager: &Arc<ChannelManager>, host: &Host, id: &str) -> (Option<String>, Option<String>) {
    for _ in 0..500 {
        if ask(manager, host, "channel.status", json!({"id": id})).await.text("status") != Some("working") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let answer = ask(manager, host, "channel.status", json!({"id": id})).await;
    ask(manager, host, "channel.status", json!({"id": id, "got": true})).await;
    (answer.text("status").map(str::to_owned), answer.text("reply").map(str::to_owned))
}

fn done(reply: &str) -> (Option<String>, Option<String>) {
    (Some("done".to_owned()), Some(reply.to_owned()))
}

/// The computer with the channel shows its typing sign for as long as the turn is "working". So a stop must not leave a
/// waiting message "working" with nothing at work on it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_typed_turn_sends_the_waiting_channel_message_which_is_then_answered() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let waits = gate.clone();
    let harness =
        Scripted::new(
            move |_, prompt| {
                if prompt.contains("typed here") { says("never").when(&Arc::new(Semaphore::new(0))) } else { says("For the channel.").when(&waits) }
            },
        );
    let (host, manager) = computer(folder.path(), &harness);
    let host = furnish(host, &[]);
    // It hears of finished turns once it is started.
    manager.start(&host.ws);

    // A first message makes the chat.
    gate.add_permits(1);
    ask(&manager, &host, "channel.submit", message(FIRST, "hello")).await;
    host.quiet().await;
    assert_eq!(take(&manager, &host, FIRST).await, done("For the channel."));
    let chat = host.ws.read().chats()[0].id.clone();

    host.send(&chat, "typed here");
    host.until("the typed turn works", |host| harness.prompts().iter().any(|prompt| prompt.contains("typed here")) && host.ws.active.has(&chat)).await;
    ask(&manager, &host, "channel.submit", message(SECOND, "from the channel")).await;
    assert_eq!(queued(&host.ws.read(), &chat).len(), 1, "it waits behind the typed turn");

    host.ws.engine().stop(&host.ws, &chat, Map::new()).await.unwrap();
    host.until("the stop sends it", |_| harness.prompts().iter().any(|prompt| prompt.contains("from the channel"))).await;
    assert!(queued(&host.ws.read(), &chat).is_empty());
    assert_eq!(ask(&manager, &host, "channel.status", json!({"id": SECOND})).await.text("status"), Some("working"));

    gate.add_permits(1);
    host.quiet().await;
    assert_eq!(take(&manager, &host, SECOND).await, done("For the channel."));
    // Hearing that the turns ended adds no second copy of an answer as a result that came later.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(waiting(&host), []);
}

/// The computer can stop right after the change that ends a turn, before anyone has heard that it is over: a manager that
/// isn't started hears of no turn. What is on disk then has to hold the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_is_on_disk_in_the_change_that_ends_its_turn() {
    for stopped in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let gate = Arc::new(Semaphore::new(0));
        let waits = gate.clone();
        let harness = Scripted::new(move |_, prompt| says(if prompt.contains("and then") { "Two." } else { "One." }).when(&waits));
        let (host, manager) = computer(folder.path(), &harness);
        let host = furnish(host, &[]);
        ask(&manager, &host, "channel.submit", message(FIRST, "go")).await;
        let chat = host.ws.read().chats()[0].id.clone();
        if stopped {
            host.ws.engine().stop(&host.ws, &chat, Map::new()).await.unwrap();
        } else {
            ask(&manager, &host, "channel.submit", message(SECOND, "and then")).await;
            gate.add_permits(2);
        }
        host.quiet().await;
        // What reached the disk by then, as a host finds it that was cut off.
        host.ws.store().flush().await.unwrap();
        let after = tempfile::tempdir().unwrap();
        cut_off(&host, after.path());

        let (again, manager) = computer(after.path(), &harness);
        if stopped {
            assert_eq!(waiting(&again), []);
            continue;
        }
        assert_eq!(waiting(&again), [(FIRST.to_owned(), "One.".to_owned()), (SECOND.to_owned(), "Two.".to_owned())]);
        // The second waits for the first, which the computer with the channel doesn't have yet.
        assert_eq!(ask(&manager, &again, "channel.status", json!({"id": SECOND})).await.text("status"), Some("working"));
        assert_eq!(take(&manager, &again, FIRST).await, done("One."));
        assert_eq!(take(&manager, &again, SECOND).await, done("Two."));
        assert_eq!(waiting(&again), []);
    }
}

/// Cut off while one message is worked on and another waits for its turn. Both stay known, so one sent again starts
/// nothing, and each is answered when the engine has taken it up again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn messages_at_work_or_in_line_at_a_cut_off_are_each_answered_once() {
    let folder = tempfile::tempdir().unwrap();
    let never = Arc::new(Semaphore::new(0));
    let waits = never.clone();
    let harness = Scripted::new(move |_, _| says("never").when(&waits));
    let (host, manager) = computer(folder.path(), &harness);
    let host = furnish(host, &[]);
    ask(&manager, &host, "channel.submit", message(FIRST, "go")).await;
    ask(&manager, &host, "channel.submit", message(SECOND, "and then")).await;
    host.until("the first is at work", |_| !harness.prompts().is_empty()).await;
    host.ws.store().flush().await.unwrap();
    let after = tempfile::tempdir().unwrap();
    cut_off(&host, after.path());

    let harness = Scripted::new(|_, prompt| says(if prompt.contains("and then") { "Two." } else { "One." }));
    let (again, manager) = computer(after.path(), &harness);
    // As the host starts: the turns that were cut off are taken up, the features start, and the turns go on.
    again.engine.take_up(&again.ws);
    manager.start(&again.ws);
    for (id, text) in [(FIRST, "go"), (SECOND, "and then")] {
        assert_eq!(ask(&manager, &again, "channel.submit", message(id, text)).await.text("status"), Some("working"), "{text}");
    }
    again.engine.resume(&again.ws);
    again.quiet().await;
    for (id, expected) in [(FIRST, "One."), (SECOND, "Two.")] {
        assert_eq!(take(&manager, &again, id).await, done(expected));
    }
    let state = again.ws.read();
    let asked = state.chats()[0].messages.iter().filter(|message| message.role == "user").count();
    assert_eq!(asked, 2, "neither was taken in twice");
}

/// A helper that answers when it is let.
struct Helper(Arc<Semaphore>);

impl ChildEngine for Helper {
    fn run_child(&self, _ws: &Arc<bk_core::Workspace>, _child: ChildTurn) -> BoxFuture<bk_base::Result<ChildReply>> {
        let gate = self.0.clone();
        Box::pin(async move {
            gate.acquire().await.expect("open").forget();
            Ok(ChildReply { text: "Found it.".into(), ..ChildReply::default() })
        })
    }
}

/// A helper's result is told in a turn of its own. It is found after a restart though nobody heard that turn end, after
/// the first answer of the message it goes back to.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_helpers_result_is_found_though_nobody_heard_its_turn_end() {
    let folder = tempfile::tempdir().unwrap();
    let (helpers, turns) = (Arc::new(Semaphore::new(0)), Arc::new(Semaphore::new(0)));
    let hub = Hub::new(TeamPorts { engine: Arc::new(Helper(helpers.clone())), ..TeamPorts::default() });
    hub.children.set_wait(10);
    let held = turns.clone();
    let harness = Scripted::new(move |_, prompt| if prompt.contains("look into it") { says("Looking.").when(&held) } else { says("Told.") });
    let channels: Arc<Mutex<Option<Arc<ChannelManager>>>> = Arc::default();
    let (installed, team) = (channels.clone(), hub.clone());
    let host = open_with(folder.path(), &harness, move |ws, registry| {
        *installed.lock() = Some(bk_channels::install(ws, registry, Ports::default()));
        team.install(ws, registry);
    });
    let host = furnish(host, &[]);
    let manager = channels.lock().clone().unwrap();
    ask(&manager, &host, "channel.submit", message(FIRST, "look into it")).await;
    let chat = host.ws.read().chats()[0].id.clone();
    host.until("the model has it", |_| !harness.prompts().is_empty()).await;

    let turn = host.ws.active.get(&chat).expect("a turn");
    let tool = hub.subagent_tools(&host.ws, &turn).into_iter().find(|tool| tool.name == "subagent_run").expect("the tool");
    let (ws, cancel) = (host.ws.clone(), turn.cancel.clone());
    let args = json!({"task": "Look it up", "async": true});
    tool.run(Use { ws, turn, call_id: "call-1".into(), args, cancel }).await.expect("it starts");
    turns.add_permits(1);
    host.quiet().await;
    helpers.add_permits(1);
    host.until("the result's turn is over", |host| host.ws.read().runs().iter().any(|run| run.extra.truthy("childOf") && !run.is_working())).await;
    host.ws.store().flush().await.unwrap();
    let after = tempfile::tempdir().unwrap();
    cut_off(&host, after.path());

    let (again, _manager) = computer(after.path(), &harness);
    assert_eq!(waiting(&again), [(FIRST.to_owned(), "Looking.".to_owned()), (FIRST.to_owned(), "Told.".to_owned())]);
}
