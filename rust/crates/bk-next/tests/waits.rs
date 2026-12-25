//! A turn whose command outlives the reply (`background-turn.test.mjs`, #1418): it stays open while the reply says it waits
//! for the command, and ends with the answer to its result. A server that is left on ends no turn late.

mod support;

use std::time::Duration;

use serde_json::{Value, json};
use support::*;

const WAITING: &str = "Waiting on the full suite; it will wake me when it finishes. Nothing is pushed yet.";

/// A turn that leaves `command` running and says `text`. Behind the gate "result" the command's result comes and is answered.
fn script(command: &str, text_now: &str) -> Vec<Step> {
    let mut steps = vec![
        Step::Sleep(30),
        Step::Delivered,
        Step::Event("session.execution.started", json!({})),
        Step::Event("session.tool.called", json!({"id": "call-1", "name": "shell", "input": {"command": command, "background": true}})),
        Step::Event("session.tool.success", json!({"id": "call-1", "metadata": {"status": "running", "shellID": "one"}, "content": []})),
    ];
    steps.extend(text(text_now));
    steps.extend([step_ended(10, 5), Step::Event("session.execution.succeeded", json!({})), Step::Gate("result")]);
    let item = json!({"payload": {"metadata": {"source": "shell", "shellID": "one"}}});
    steps.extend([
        Step::Event("session.inbox.enqueued", json!({"inboxID": "in-1", "item": item})),
        Step::Event("session.inbox.delivered", json!({"inboxID": "in-1"})),
        Step::Event("session.execution.started", json!({})),
    ]);
    steps.extend(text("All 5150 tests passed."));
    steps.extend([step_ended(10, 5), Step::Event("session.execution.succeeded", json!({}))]);
    steps
}

async fn start(id: &'static str, command: &str, text_now: &str) -> (Rig, tokio::task::JoinHandle<bk_next::failure::Outcome<Value>>) {
    let rig = Rig::new().await;
    rig.open(id).await;
    rig.fake.script(script(command, text_now));
    let host = rig.host.clone();
    let sending = tokio::spawn(async move {
        let message = json!({"sessionId": id, "turn": "t", "message": {"prompt": "Run the suite."}});
        bk_next::dispatch(&host, bk_proto::session::call::SEND, message, tokio_util::sync::CancellationToken::new()).await
    });
    (rig, sending)
}

#[tokio::test]
async fn a_reply_that_waits_for_its_command_keeps_the_turn_open_until_its_result_is_answered() {
    let (rig, sending) = start("chat-w", "npm test", WAITING).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(!sending.is_finished(), "the turn ended before the command did");
    rig.fake.open_gate("result");
    let ended = tokio::time::timeout(Duration::from_secs(10), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert_eq!(ended["text"], "All 5150 tests passed.", "{ended}");
}

#[tokio::test]
async fn a_server_that_is_left_running_ends_the_turn() {
    let (_rig, sending) = start("chat-s", "npm run dev", "The dev server is still running at localhost:3000.").await;
    let ended = tokio::time::timeout(Duration::from_secs(10), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert_eq!(ended["text"], "The dev server is still running at localhost:3000.", "{ended}");
}

/// The turn is over and the command goes on. Whoever asks after it gets the engine's word, and its end with how it ended.
#[tokio::test]
async fn a_command_that_outlives_its_turn_is_asked_after_and_can_be_stopped() {
    use bk_proto::session::call;
    let (rig, sending) = start("chat-j", "npm run dev", "The dev server is still running at localhost:3000.").await;
    tokio::time::timeout(Duration::from_secs(10), sending).await.expect("ended in time").expect("joined").expect("a reply");
    let ask = || rig.call(call::JOBS, json!({"jobs": [{"sessionId": "chat-j", "id": "call-1"}, {"sessionId": "chat-j", "id": "call-9"}]}));
    let shell = |more: Value| {
        let mut data = json!({"id": "one", "status": "running", "time": {"started": 1}});
        data.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        rig.fake.answer("/api/shell/one", json!({"data": data}));
    };
    shell(json!({}));
    assert_eq!(ask().await.expect("an answer"), json!([{"running": true}, null]));
    assert_eq!(rig.call(call::STOP_JOB, json!({"sessionId": "chat-j", "id": "call-9"})).await.expect("an answer"), json!(false));
    assert_eq!(rig.call(call::STOP_JOB, json!({"sessionId": "chat-j", "id": "call-1"})).await.expect("an answer"), json!(true));
    assert_eq!(rig.fake.requests_to("DELETE", "/api/shell/one").len(), 1);
    // It ended, and is told once: whoever asks writes it down.
    shell(json!({"status": "exited", "exit": 3, "time": {"started": 1, "completed": 5}}));
    assert_eq!(ask().await.expect("an answer"), json!([{"exit": 3, "at": 5}, null]));
    assert_eq!(ask().await.expect("an answer"), json!([null, null]));
}
