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

#[tokio::test]
async fn delegated_thread_stays_open_across_jobs_but_never_across_a_change_of_access() {
    use bk_base::JsonMut;
    use common::{Fixture, Scripted, until};

    let f = Fixture::new(Scripted::saying("It passed."));
    let mut registry = Registry::default();
    f.hub.install(&f.ws, &mut registry);
    f.ws.set_registry(registry);
    let started = f.call("delegate_teammate", json!({"teammate":"Scout","message":"Review the patch"})).await.unwrap();
    let first: Value = serde_json::from_str(&started).unwrap();
    let id = first.at("job_id").clone();
    until(|| f.asks().iter().any(|job| job.at("id") == &id && job.text("status") == Some("answered"))).await;

    let message = || call(&f.ws, "messageWorker", vec![json!(f.chat), id.clone(), json!("Retest it")]);
    let next = f.ws.call(message()).await.unwrap();
    assert_ne!(next.at("job_id"), &id);
    assert_eq!(next.at("thread_id"), first.at("thread_id"));
    until(|| f.asks().iter().any(|job| job.at("id") == next.at("job_id") && job.text("status") == Some("answered"))).await;
    {
        let mut state = f.ws.write();
        // Same name, even the same thread id, but never an authorized part of this conversation.
        let jobs = state.run_mut("r").unwrap().extra.list_mut("teamwork");
        let mut foreign = jobs[0].clone();
        foreign.put("id", "foreign");
        foreign.put("message", "private");
        foreign.put("toolCallId", "ambiguous");
        foreign.put("delegationScope", "other audience");
        jobs.insert(0, foreign);
        let run = state.run_mut("r").unwrap();
        run.extra.list_mut("agents").extend([
            json!({"id":"draft","parentAgentId":id,"prompt":"internal draft","status":"Done"}),
            json!({"id":"review","parentAgentId":"draft","prompt":"internal review","status":"Done"}),
            json!({"id":"ambiguous","parentAgentId":id,"status":"Done"}),
        ]);
        run.extra.list_mut(bk_core::BACKGROUND_JOBS).extend([
            json!({"id":"build","agentId":id,"command":"private build","status":"Running"}),
            json!({"id":"lint","agentId":"review","command":"private lint","status":"Running"}),
            json!({"id":"ambiguous-job","agentId":"ambiguous","command":"private","status":"Running"}),
            json!({"id":"ordinary","command":"ordinary","status":"Running"}),
        ]);
    }
    let tomorrow = bk_base::now_ms() + 48 * 60 * 60 * 1000;
    let rows = || f.hub.child_work_list(&f.ws, &f.ws.read(), tomorrow);
    let list = rows();
    let shown = list.iter().filter(|row| row.yes("delegated")).collect::<Vec<_>>();
    assert_eq!(shown.len(), 1);
    let thread = shown[0];
    assert_eq!(thread.at("id"), next.at("job_id"));
    assert_eq!(thread.at("threadId"), first.at("thread_id"));
    assert_eq!(thread.text("title"), Some("Review the patch"));
    assert!(thread.yes("messageable"));
    let open = |chat: &str| call(&f.ws, "childWorkDetail", vec![json!(chat), thread.at("id").clone()]);
    let detail = f.ws.call(open(&f.chat)).await.unwrap();
    let messages = detail.list("messages");
    assert_eq!(messages.iter().filter_map(|m| m.text("text")).collect::<Vec<_>>(), ["Review the patch", "It passed.", "Retest it", "It passed."]);
    assert_eq!(messages[0].at("jobId"), &id);
    assert!(!messages[0].yes("fromPerson"));
    assert_eq!(messages[2].at("jobId"), next.at("job_id"));
    assert!(messages[2].yes("fromPerson"));
    assert!(f.ws.call(open("another chat")).await.unwrap().is_null());

    let child = |id: &str| call(&f.ws, "childWorkDetail", vec![json!(f.chat), json!(id)]);
    for nested in ["draft", "review", "ambiguous-job"] {
        assert!(!list.iter().any(|row| row.text("id") == Some(nested)));
        assert!(f.ws.call(child(nested)).await.unwrap().is_null());
    }
    for command in ["build", "lint", "ordinary"] {
        assert!(list.iter().any(|row| row.text("id") == Some(command)));
        assert_eq!(f.ws.call(child(command)).await.unwrap().text("id"), Some(command));
    }
    let original = f.ws.team();
    f.ws.set_team(json!({"chats":{(f.chat.clone()):["new-reader"]}}));
    assert!(!rows().iter().any(|row| row.yes("delegated")));
    assert!(f.ws.call(open(&f.chat)).await.unwrap().is_null());
    let changed = rows();
    for command in ["build", "lint"] {
        assert!(!changed.iter().any(|row| row.text("id") == Some(command)));
        assert!(f.ws.call(child(command)).await.unwrap().is_null());
    }
    assert!(changed.iter().any(|row| row.text("id") == Some("ordinary")));
    f.ws.set_team((*original).clone());
    assert_eq!(f.ws.call(open(&f.chat)).await.unwrap().at("id"), thread.at("id"));

    f.ws.write().settings_mut().put("teamwork", false);
    assert!(!rows().iter().any(|row| row.yes("delegated")));
    assert!(f.ws.call(open(&f.chat)).await.unwrap().is_null());
    assert!(f.ws.call(message()).await.is_err());
}
