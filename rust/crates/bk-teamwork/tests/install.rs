//! What teamwork gives the host once it is installed: calls, a field, features, and what a restart
//! does to children that were cut off.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Registry};
use bk_teamwork::{Hub, port::Ports};
use tokio_util::sync::CancellationToken;

use common::{golden, load, norm, workspace};

fn call(ws: &Arc<bk_core::Workspace>, method: &str, args: Vec<Value>) -> Call {
    Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }
}

#[tokio::test]
async fn the_calls_and_the_field_are_there_and_answer_as_the_javascript_host_does() {
    let case = golden("child_work.json").as_array().and_then(|cases| cases.first().cloned()).unwrap_or_default();
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    load(&ws, case.at("input"));
    let hub = Hub::new(Ports::default());
    let mut registry = Registry::default();
    hub.install(&ws, &mut registry);
    assert!(registry.has("childWorkDetail") && registry.has("messageWorker"));
    assert!(registry.shown().iter().any(|shown| shown.name == "childWork"));
    assert_eq!(registry.tool_sources().len(), 3);
    ws.set_registry(registry);
    for opened in case.list("details") {
        let chat = opened.text("chatId").unwrap_or_default();
        let id = opened.text("id").unwrap_or_default();
        let got = ws.call(call(&ws, "childWorkDetail", vec![json!(chat), json!(id)])).await.expect("a detail");
        assert_eq!(norm(&got), norm(opened.at("detail")), "opening {id}");
    }
    let nothing = ws.call(call(&ws, "childWorkDetail", vec![json!("nope"), json!("nope")])).await.expect("an answer");
    assert!(nothing.is_null(), "a child that isn't there is null");
    let refused = ws.call(call(&ws, "messageWorker", vec![json!("nope"), json!("nope"), json!("Hello")])).await.expect_err("a refusal");
    assert!(!refused.message().is_empty());
    // The features hear of children and requests.
    assert!(!ws.children().is_live("sub-1"));
    let state = ws.read();
    assert!(!ws.teammates().is_external_address(&ws, &state, &state.chats()[0], "@nobody hi", &Default::default()));
}

#[tokio::test]
async fn a_child_with_no_turn_behind_it_after_a_restart_is_marked_cut_off() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    load(
        &ws,
        &json!({
            "bots": [{"id": "pip", "name": "Pip"}],
            "chats": [{"id": "c", "botId": "pip", "time": 1, "childWork": [{"id": "w", "kind": "Subagent", "label": "Scan", "runId": "r", "botId": "pip"}]}],
            "runs": [{"id": "r", "chatId": "c", "botId": "pip", "time": 1, "status": "Completed", "agents": [{"id": "w", "name": "Scan", "status": "Running", "started": 1}]}],
        }),
    );
    let hub = Hub::new(Ports::default());
    hub.recover_children(&ws);
    let state = ws.read();
    let agent = state.run("r").map(|run| run.extra.list("agents")[0].clone()).expect("the run");
    assert_eq!((agent.text("status"), agent.text("detail")), (Some("Failed"), Some("Interrupted when Botkins restarted.")));
    let waiting = state.chat("c").map(|chat| chat.extra.list("childWork")[0].clone()).expect("the chat");
    assert_eq!(waiting.text("result"), Some("Interrupted when Botkins restarted."), "the bot is told, once");
}
