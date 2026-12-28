//! Follow a new prompt over the real control socket while a previous worker waits for approval.
#![cfg(unix)]

mod common;

use std::time::Duration;

use bk_base::{JsonMut, Value, json};
use bk_core::{Asking, Begin, Responder, Turn};
use bk_state::{Chat, Message, Run};
use common::Harness;

async fn permission(host: &Harness, id: &'static str, child: &str) -> tokio::task::JoinHandle<Value> {
    let ws = host.ws.clone();
    let turn = Turn::new(&ws, Begin { chat_id: "c".into(), run_id: "first".into(), bot_id: "helper".into(), child_id: Some(child.into()), ..Begin::default() });
    let asking = Asking {
        chat: "c".into(),
        bot: "helper".into(),
        turn: Some(turn),
        view: json!({"kind":"permission","title":"Allow this action?"}).as_object().unwrap().clone(),
        ..Asking::default()
    };
    let task = tokio::spawn(async move { ws.asks.request_as(&ws, id.into(), asking).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        while host.ws.asks.view(id).is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the card should open");
    task
}

#[tokio::test]
async fn a_new_prompt_cannot_answer_an_older_delegation_but_explicit_approval_still_works() {
    let host = Harness::with(
        |registry| {
            registry.answer("respond", |call| {
                let person = Responder { local: true, human: true, ..Responder::host() };
                call.ws.asks.respond(&call.ws, call.args.at(0).as_str().unwrap(), call.args.at(1).clone(), &person)
            });
        },
        |terminal| terminal,
    )
    .await;
    {
        let mut state = host.ws.write();
        let mut chat = Chat { id: "c".into(), bot_id: "leader".into(), ..Chat::default() };
        for id in ["first", "second"] {
            chat.messages.push(Message { run_id: Some(id.into()), ..Message::new("user", id, 1) });
            let mut run = Run { id: id.into(), chat_id: "c".into(), status: "Done".into(), ..Run::default() };
            if id == "first" {
                run.extra.put("teamwork", json!([{"id":"worker","delegated":true},{"id":"inline"}]));
            }
            state.add_run(run);
        }
        state.add_chat(chat);
    }

    let specialist = permission(&host, "specialist", "worker").await;
    let next = || host.call("chat.read", vec![json!("c"), json!({"after":2})]);
    assert!(next().await.unwrap()["request"].is_null());
    let original = host.call("chat.read", vec![json!("c"), json!({"after":1})]).await.unwrap();
    assert_eq!(original["request"]["id"], "specialist");
    let full = host.call("chat.read", vec![json!("c")]).await.unwrap();
    assert_eq!(full["request"]["id"], "specialist");
    let inline = permission(&host, "ordinary", "inline").await;
    assert_eq!(next().await.unwrap()["request"]["id"], "ordinary");
    let requests = host.call("interactions.list", vec![]).await.unwrap();
    assert_eq!(requests[0]["id"], "specialist");
    assert_eq!(requests[1]["id"], "ordinary");
    host.call("chat.respond", vec![json!("specialist"), json!({"action":"approve"}), json!({"agreed":true})]).await.unwrap();
    assert_eq!(specialist.await.unwrap()["action"], "approve");
    host.call("chat.respond", vec![json!("ordinary"), json!({"action":"deny"})]).await.unwrap();
    assert_eq!(inline.await.unwrap()["action"], "deny");
    host.close().await;
}
