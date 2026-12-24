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
    assert_eq!(host.harness.called(call::WARM)[0], json!({"get": true}), "the engine comes first, also when it isn't here yet");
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
