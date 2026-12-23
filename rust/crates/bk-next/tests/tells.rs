//! The tells to the workspace: bounded when it reads slowly, and in order before the answer to a send.

mod support;

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_ipc::{BoxFuture, Handler, Incoming, Options, Peer, RpcError};
use bk_next::workspace::{Limits, PeerWorkspace, Workspace};
use bk_proto::session::{Told, call};
use serde_json::{Value, json, value::RawValue};
use support::*;
use tokio_util::sync::CancellationToken;

/// The workspace's side: it keeps what it is told, and can stop reading for a while.
struct Reader {
    gate: CancellationToken,
    pause: Duration,
    told: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Handler for Reader {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        Box::pin(async move { Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {}", call.method))) })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let (gate, pause, told) = (self.gate.clone(), self.pause, self.told.clone());
        Box::pin(async move {
            gate.cancelled().await;
            if !pause.is_zero() {
                tokio::time::sleep(pause).await;
            }
            let params: Value = serde_json::from_str(event.params.get()).unwrap_or(Value::Null);
            told.lock().expect("lock").push((event.method, params));
        })
    }
}

fn small() -> Options {
    Options { outbox: 2, event_queue: 2, ..Options::default() }
}

fn connect(near: impl Handler, far: impl Handler) -> (Peer, Peer) {
    let (x, y) = tokio::io::duplex(1024);
    let ((xr, xw), (yr, yw)) = (tokio::io::split(x), tokio::io::split(y));
    (Peer::connect(xr, xw, near, small()), Peer::connect(yr, yw, far, small()))
}

fn delta(text: &str) -> Told {
    Told { session_id: "s".into(), turn: "t".into(), kind: "assistant.message_delta".into(), data: json!({"deltaContent": text}), id: None, agent_id: None }
}

#[tokio::test]
async fn what_waits_for_a_slow_reader_stays_under_the_bound_and_no_text_is_lost() {
    let gate = CancellationToken::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let (near, _far) = connect(bk_ipc::Mute, Reader { gate: gate.clone(), pause: Duration::ZERO, told: told.clone() });
    let limits = Limits { bytes: 64 * 1024, count: 64 };
    let workspace = PeerWorkspace::with_limits(near, limits);
    let sent: Vec<String> = (0..3000).map(|index| format!("<{index}>{}", "x".repeat(1000))).collect();
    let expected: String = sent.concat();
    let producer = {
        let (workspace, sent) = (workspace.clone(), sent.clone());
        tokio::spawn(async move {
            let mut most = 0;
            for text in &sent {
                workspace.ready().await;
                workspace.event(delta(text));
                most = most.max(workspace.waiting_bytes());
            }
            most
        })
    };
    // Far more than the bound is streamed, and the producer is held back by it.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!producer.is_finished(), "the producer was not slowed down");
    assert!(workspace.waiting_bytes() <= limits.bytes + 4 * 1024, "{} bytes wait", workspace.waiting_bytes());
    gate.cancel();
    let most = producer.await.expect("joined");
    assert!(most <= limits.bytes + 4 * 1024, "{most} bytes waited at most");
    workspace.fence().await;
    let events = told.lock().expect("lock").clone();
    let text: String = events.iter().filter_map(|(_, params)| params["data"]["deltaContent"].as_str()).collect();
    assert_eq!(text.len(), expected.len());
    assert!(text == expected, "the joined text differs from what was told");
}

#[tokio::test]
async fn neighbouring_pieces_of_one_stream_that_wait_are_joined_when_the_queue_is_full() {
    let gate = CancellationToken::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let (near, _far) = connect(bk_ipc::Mute, Reader { gate: gate.clone(), pause: Duration::ZERO, told: told.clone() });
    let workspace = PeerWorkspace::with_limits(near, Limits { bytes: 4096, count: 4 });
    let pieces: Vec<String> = (0..60).map(|index| format!("[{index}]")).collect();
    for piece in &pieces {
        workspace.event(delta(piece));
    }
    // Another stream's piece, and a tool event between two pieces, are not neighbours of them.
    workspace.event(Told {
        session_id: "s".into(),
        turn: "t".into(),
        kind: "tool.execution_start".into(),
        data: json!({"toolCallId": "c"}),
        id: None,
        agent_id: None,
    });
    workspace.event(delta("after"));
    gate.cancel();
    workspace.fence().await;
    let events = told.lock().expect("lock").clone();
    let text: String = events.iter().filter_map(|(_, params)| params["data"]["deltaContent"].as_str()).collect();
    assert_eq!(text, format!("{}after", pieces.concat()));
    assert!(events.len() < 20, "{} events for 62 tells", events.len());
    let kinds: Vec<&str> = events.iter().filter_map(|(_, params)| params["type"].as_str()).collect();
    let tool = kinds.iter().position(|kind| *kind == "tool.execution_start").expect("the tool event arrived");
    assert!(kinds[..tool].iter().all(|kind| *kind == "assistant.message_delta") && kinds[tool + 1..] == ["assistant.message_delta"]);
}

#[tokio::test]
async fn an_event_that_is_not_text_is_never_merged_or_dropped() {
    let gate = CancellationToken::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let (near, _far) = connect(bk_ipc::Mute, Reader { gate: gate.clone(), pause: Duration::ZERO, told: told.clone() });
    let workspace = PeerWorkspace::with_limits(near, Limits { bytes: 1024, count: 4 });
    let producer = {
        let workspace = workspace.clone();
        tokio::spawn(async move {
            for index in 0..200 {
                workspace.ready().await;
                workspace.event(Told {
                    session_id: "s".into(),
                    turn: "t".into(),
                    kind: "tool.execution_complete".into(),
                    data: json!({"toolCallId": format!("c{index}")}),
                    id: None,
                    agent_id: None,
                });
            }
        })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!producer.is_finished());
    gate.cancel();
    producer.await.expect("joined");
    workspace.fence().await;
    let ids: Vec<String> = told.lock().expect("lock").iter().filter_map(|(_, params)| params["data"]["toolCallId"].as_str().map(str::to_owned)).collect();
    let wanted: Vec<String> = (0..200).map(|index| format!("c{index}")).collect();
    assert_eq!(ids, wanted);
}

#[tokio::test]
async fn every_event_of_a_turn_arrives_before_the_answer_to_its_send() {
    let coming = Arc::new(bk_next::serve::Coming::default());
    let told = Arc::new(Mutex::new(Vec::new()));
    let (harness, workspace_side) = connect(
        bk_next::served(coming.clone(), bk_next::keys::Keys::default()),
        Reader {
            gate: {
                let gate = CancellationToken::new();
                gate.cancel();
                gate
            },
            pause: Duration::from_micros(300),
            told: told.clone(),
        },
    );
    let workspace = PeerWorkspace::new(harness);
    let rig = Rig::with(|options| options.workspace = workspace.clone()).await;
    coming.arrive(rig.host.clone()).await;
    for (method, params) in [(call::SECRETS, json!({"texts": []})), (call::SETTINGS, json!({}))] {
        assert!(workspace_side.request::<_, bool>(method, &params).await.expect("taken in"));
    }
    let opened: Value = workspace_side.request(call::OPEN, &json!({"spec": rig.spec("chat-t")})).await.expect("opened");
    assert!(opened.is_object());
    for round in 0..40 {
        let mut steps = vec![
            Step::Sleep(5),
            Step::Delivered,
            Step::Event("session.execution.started", json!({})),
            Step::Event("session.tool.input.started", json!({"id": format!("c{round}"), "name": "shell"})),
            Step::Event("session.tool.called", json!({"id": format!("c{round}"), "name": "shell", "input": {"command": "ls"}})),
            Step::Event("session.tool.success", json!({"id": format!("c{round}"), "content": [{"type": "text", "text": "a"}]})),
        ];
        steps.extend(text("Done."));
        steps.push(step_ended(10, 5));
        steps.push(Step::Event("session.execution.succeeded", json!({})));
        rig.fake.script(steps);
        told.lock().expect("lock").clear();
        let sent: Value =
            workspace_side.request(call::SEND, &json!({"sessionId": "chat-t", "turn": format!("t{round}"), "message": {"prompt": "go"}})).await.expect("sent");
        assert_eq!(sent["text"], "Done.");
        let kinds: Vec<String> = told
            .lock()
            .expect("lock")
            .iter()
            .filter(|(method, _)| method == "session.event")
            .filter_map(|(_, params)| params["type"].as_str().map(str::to_owned))
            .collect();
        let at = |kind: &str| kinds.iter().position(|seen| seen == kind);
        let (start, complete, usage) = (at("tool.execution_start"), at("tool.execution_complete"), at("assistant.usage"));
        assert!(start.is_some() && complete.is_some() && usage.is_some(), "round {round}: {kinds:?}");
        assert!(start < complete && complete < usage, "round {round}: {kinds:?}");
    }
}
