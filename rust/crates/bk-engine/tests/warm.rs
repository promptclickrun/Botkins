//! What a start gets ready, so that the first message doesn't wait for it.

mod common;

use std::time::Duration;

use bk_base::{Json, JsonMut, Value, json};
use bk_proto::session::call;
use bk_state::Chat;
use common::{Host, says, start};

fn starts(host: &Host) {
    for feature in host.ws.every_feature() {
        feature.start(&host.ws);
    }
}

#[tokio::test]
async fn a_start_opens_the_last_chat_of_the_bots_used_last_and_asks_no_model() {
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path(), &["older", "last", "never-written-in", "widget"], |_, _| says("Hello."));
    {
        let mut state = host.ws.write();
        for (id, time) in [("older", 10), ("last", 30), ("widget", 40)] {
            let chat = state.chat_mut(id).unwrap();
            (chat.established, chat.time) = (Some(true), time);
        }
        state.chat_mut("widget").unwrap().panel_id = Some("panel".into());
        state.add_chat(Chat { id: "of-bo".into(), bot_id: "bo".into(), title: Some("Bo".into()), time: 20, established: Some(true), ..Chat::default() });
    }
    starts(&host);
    host.until("both chats are ready", |host| host.harness.called(call::CLOSE).len() == 2).await;
    let calls: Vec<(String, String)> = host
        .harness
        .calls
        .lock()
        .iter()
        .filter(|(method, _)| [call::OPEN, call::GET_READY, call::SEND].contains(&method.as_str()))
        .map(|(method, params)| (method.clone(), params.text("sessionId").or_else(|| params.at("spec").text("sessionId")).unwrap_or_default().to_owned()))
        .collect();
    let expected = [(call::OPEN, "last"), (call::GET_READY, "last"), (call::OPEN, "of-bo"), (call::GET_READY, "of-bo")];
    assert_eq!(calls, expected.map(|(method, session)| (method.to_owned(), session.to_owned())));
    assert_eq!(
        host.harness.called(call::WARM)[0],
        json!({"get": true, "model": {"provider":"codex","model":"m"}, "compaction":{"triggerPercent":50.0,"keepPercent":20.0}}),
        "the engine comes first, also when it isn't here yet"
    );
}

#[tokio::test]
async fn a_new_workspace_gets_the_engine_once_a_model_is_chosen() {
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path(), &[], |_, _| says("Hello."));
    host.ws.write().settings_mut().put("model", Value::Null);
    starts(&host);
    tokio::time::sleep(Duration::from_millis(1800)).await;
    assert!(host.harness.called(call::WARM).is_empty(), "nothing is downloaded for a workspace that nobody set up");
    host.ws.write().settings_mut().put("model", json!({"provider": "codex", "model": "m"}));
    host.until("the engine", |host| !host.harness.called(call::WARM).is_empty()).await;
    assert!(host.harness.called(call::OPEN).is_empty());
}

#[tokio::test]
async fn a_new_project_prepares_only_its_folder_and_keeps_the_first_turn_fresh() {
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path(), &["new", "empty", "isolated", "revoked"], |_, _| says("OK"));
    {
        let mut state = host.ws.write();
        for id in ["new", "isolated"] {
            state.chat_mut(id).unwrap().extra.put("worktree", json!({"path":dir.path()}));
        }
        state.chat_mut("isolated").unwrap().extra.put("isolated", true);
        state.settings_mut().put("access", json!({"allBots": false}));
        state.docs_mut(bk_state::Docs::Projects).push(json!({"id": "private","folder":dir.path()}));
        state.chat_mut("revoked").unwrap().project_id = Some("private".into());
    }
    for id in ["empty", "isolated", "revoked", "new"] {
        host.ws.engine().prepare_project(&host.ws, id);
    }
    host.until("the directory", |host| !host.harness.called(call::WARM).is_empty()).await;
    let warm = host.harness.called(call::WARM);
    assert_eq!(warm.len(), 1);
    assert_eq!(warm[0].at("folder"), &json!(dir.path()));
    assert_eq!(warm[0].at("model").text("model"), Some("m"));
    assert!(host.harness.called(call::OPEN).is_empty());
    assert!(host.harness.called(call::SEND).is_empty());
    assert!(!host.chat("new").truthy("established"));
    host.send("new", "hi").finished().await.unwrap();
    assert_eq!(host.harness.called(call::OPEN)[0].at("spec").at("established"), &json!(false));
}
