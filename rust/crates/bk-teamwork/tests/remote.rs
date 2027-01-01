//! A bot asks a teammate on the owner's other computer (`remote-teamwork.test.mjs`), with a fake
//! link that answers by a script.

mod common;

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, json};
use bk_core::BoxFuture;
use bk_teamwork::{
    peers::{PeerHost, Peers},
    port::Ports,
};
use parking_lot::Mutex;

use common::{Fixture, Scripted};

/// What was asked: the computer, the operation, what was sent and the pin.
type Call = (String, String, Value, Option<String>);

/// The other computer: it lists one bot, takes a request and answers it on the second look.
struct Kitchen {
    calls: Mutex<Vec<Call>>,
    offline_once: Mutex<bool>,
}

impl Peers for Kitchen {
    fn available(&self) -> bool {
        true
    }

    fn self_id(&self) -> String {
        "server-office".into()
    }

    fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        Box::pin(async move { Ok(vec![PeerHost { server_id: "server-kitchen".into(), name: "Kitchen".into(), pin: with_pin.then(|| "pin-1".to_owned()) }]) })
    }

    fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
        self.calls.lock().push((server.into(), operation.into(), payload, pin.map(str::to_owned)));
        let offline = operation == "submit" && std::mem::take(&mut *self.offline_once.lock());
        let operation = operation.to_owned();
        Box::pin(async move {
            if offline {
                return Err(bk_teamwork::peers::offline());
            }
            match operation.as_str() {
                "list" => Ok(json!([{"id": "chef", "name": "Chef", "role": "Cooks"}])),
                "submit" => Ok(json!({"status": "working"})),
                "status" => Ok(json!({"status": "answered", "reply": "Soup is ready"})),
                other => Err(Error::new(format!("No {other} here."))),
            }
        })
    }
}

fn fixture(kitchen: Arc<Kitchen>) -> Fixture {
    Fixture::with(Ports { engine: Scripted::saying("unused"), peers: kitchen, ..Ports::default() }).scheduled()
}

#[tokio::test]
async fn enrollment_never_extends_node_tools_to_a_members_chat_or_a_shared_turn() {
    let kitchen = Arc::new(Kitchen { calls: Mutex::new(Vec::new()), offline_once: Mutex::new(false) });
    let f = fixture(kitchen.clone());
    let tool = f.tool("list_node_hosts");
    let mut team = json!({"members":[{"id":"sam","canEnrollDevices":true}], "chats":{(f.chat.clone()):["sam"]}});
    f.ws.set_team(team.clone());
    let used =
        bk_core::Use { ws: f.ws.clone(), turn: f.turn.clone(), call_id: "list".into(), args: json!({"host":"server-kitchen"}), cancel: f.turn.cancel.clone() };
    assert!(tool.run(used).await.is_err(), "an owner tool from before the invitation must recheck the chat");
    assert!(kitchen.calls.lock().is_empty());
    team["chats"] = json!({});
    f.ws.set_team(team);
    f.ws.write().chat_mut(&f.chat).unwrap().created_by = Some("sam".into());
    let offered = f.hub.teamwork_tools(&f.ws, &f.turn, false);
    assert!(!offered.iter().any(|tool| tool.name == "list_node_hosts" || tool.name.starts_with("node_")));
}

#[tokio::test]
async fn a_teammate_on_another_computer_answers_through_the_link() {
    let kitchen = Arc::new(Kitchen { calls: Mutex::new(Vec::new()), offline_once: Mutex::new(false) });
    let fixture = fixture(kitchen.clone());
    let listed = fixture.call("list_host_teammates", json!({"host": "server-kitchen"})).await.expect("a list");
    assert!(listed.contains("Chef"), "{listed}");
    let said = fixture.call("ask_teammate", json!({"host": "server-kitchen", "teammate": "chef", "message": "What's for dinner?"})).await.expect("an answer");
    let said: Value = serde_json::from_str(&said).expect("json");
    assert_eq!(said.text("reply"), Some("Soup is ready"));
    let calls = kitchen.calls.lock().clone();
    let operations: Vec<&str> = calls.iter().map(|call| call.1.as_str()).collect();
    // One list for the tool and one for the ask, which looks the bot up again.
    assert_eq!(operations, ["list", "list", "submit", "status"]);
    let submit = &calls[2].2;
    assert_eq!(
        (submit.text("sourceBotId"), submit.text("sourceBotName"), submit.text("targetBotId"), submit.text("message")),
        (Some("pip"), Some("Pip"), Some("chef"), Some("What's for dinner?"))
    );
    assert_eq!(submit.whole("hops"), Some(1));
    assert_eq!(calls[3].2.text("id"), submit.text("id"));
    let asks = fixture.asks();
    assert_eq!(asks[0].at("remote").text("hostId"), Some("server-kitchen"));
    assert_eq!(asks[0].text("status"), Some("answered"));
    assert!(fixture.ws.read().key("outgoingDispatches").as_array().is_none_or(|journal| journal.is_empty()), "an answered request leaves nothing to cancel");
}

#[tokio::test]
async fn a_submit_that_could_not_reach_the_computer_is_tried_again_not_lost() {
    let kitchen = Arc::new(Kitchen { calls: Mutex::new(Vec::new()), offline_once: Mutex::new(true) });
    let fixture = fixture(kitchen.clone());
    tokio::time::pause();
    let said = fixture.call("ask_teammate", json!({"host": "server-kitchen", "teammate": "chef", "message": "Again please"}));
    let said = tokio::time::timeout(std::time::Duration::from_secs(60), said).await.expect("it ends").expect("an answer");
    assert!(said.contains("Soup is ready"), "{said}");
    let calls = kitchen.calls.lock().clone();
    let submits: Vec<&Value> = calls.iter().filter(|call| call.1 == "submit").map(|call| &call.2).collect();
    assert_eq!(submits.len(), 2);
    assert_eq!(submits[0], submits[1], "the retry is the same request, so the other computer takes it once");
}

#[tokio::test]
async fn a_remote_dispatch_has_an_async_receipt_but_no_local_session_to_reopen() {
    let kitchen = Arc::new(Kitchen { calls: Mutex::new(Vec::new()), offline_once: Mutex::new(false) });
    let f = Fixture::with(Ports { engine: Scripted::saying("unused"), peers: kitchen.clone(), ..Ports::default() });
    let reply = f.call("delegate_teammate", json!({"host":"server-kitchen","teammate":"chef","message":"What's for dinner?"})).await.unwrap();
    let receipt: Value = serde_json::from_str(&reply).unwrap();
    let id = receipt.filled("job_id").unwrap();
    assert_eq!(receipt.at("status"), "running");
    common::until(|| !f.hub.children.has(id)).await;
    let reply = f.call("delegate_teammate", json!({"action":"inspect","job_id":id})).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&reply).unwrap().at("reply"), "Soup is ready");
    let continued = f.call("delegate_teammate", json!({"action":"continue","thread_id":receipt.at("thread_id"),"message":"More?"})).await;
    assert!(continued.is_err());
    assert_eq!(kitchen.calls.lock().iter().filter(|c| c.1 == "submit").count(), 1);
}
