//! A message from another computer's channel that waits behind a turn typed here, when that turn is stopped.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Map, Value, json};
use bk_channels::{ChannelManager, Ports, RemotePeer};
use bk_core::{Feature, queued};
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
    json!({"id": id, "kind": "imessage", "connectionId": "c1", "botId": "ada", "conversationId": "42", "sender": {"id": "+15550001"}, "text": text, "isDirect": true})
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
    let channels: Arc<Mutex<Option<Arc<ChannelManager>>>> = Arc::default();
    let installed = channels.clone();
    let host = furnish(
        open_with(folder.path(), &harness, move |ws, registry| {
            *installed.lock() = Some(bk_channels::install(ws, registry, Ports::default()));
        }),
        &[],
    );
    let manager = channels.lock().clone().unwrap();
    // It hears of finished turns once it is started.
    manager.start(&host.ws);

    // A first message makes the chat.
    gate.add_permits(1);
    ask(&manager, &host, "channel.submit", message(FIRST, "hello")).await;
    host.quiet().await;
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
    for _ in 0..500 {
        if ask(&manager, &host, "channel.status", json!({"id": SECOND})).await.text("status") != Some("working") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let answer = ask(&manager, &host, "channel.status", json!({"id": SECOND})).await;
    assert_eq!((answer.text("status"), answer.text("reply")), (Some("done"), Some("For the channel.")));
}
