//! Requests from another computer, held to what `host-dispatch.mjs` answers (tests/golden/dispatch.json).

mod common;

use std::sync::Arc;

use bk_base::{Json, Map, Value, json, now_ms};
use bk_core::{BoxFuture, Workspace};
use bk_state::{Bot, Doc};
use bk_teamwork::{
    Hub,
    peers::{Peer, Verify},
    port::Ports,
};

use common::{golden, workspace};

/// A verify that never ends: the request is taken in and waits there, as one whose provider is slow.
fn waiting() -> Verify {
    Arc::new(|| -> BoxFuture<bk_base::Result<()>> { Box::pin(std::future::pending()) })
}

pub fn peer(server: &str) -> Peer {
    Peer {
        profile_id: "p".into(),
        server_id: server.into(),
        server_key: "k1".into(),
        name: "Laptop".into(),
        target_id: "t1".into(),
        target_key: "k2".into(),
        target_name: "Desk".into(),
    }
}

/// The payload with its dates made from now.
fn dated(payload: &Value, now: i64) -> Value {
    let mut out = payload.as_object().cloned().unwrap_or_default();
    for value in out.values_mut() {
        if let Some(offset) = value.get("$now").and_then(Value::as_i64) {
            *value = (now + offset).into();
        }
    }
    Value::Object(out)
}

async fn call(hub: &Arc<Hub>, ws: &Arc<Workspace>, server: &str, step: &Value, now: i64) -> Value {
    let said = hub.receive_dispatch(ws, peer(server), waiting(), step.text("operation").unwrap_or_default(), &dated(step.at("payload"), now)).await;
    match said {
        Ok(ok) => json!({"ok": ok}),
        Err(error) => json!({"err": error.message()}),
    }
}

/// A receipt as the JavaScript host's JSON has it: a flag that is false and a field that isn't there are the same.
fn slim(row: &Value) -> Value {
    let kept: Map = row
        .as_object()
        .map(|map| {
            map.iter().filter(|(_, value)| !(value.is_null() || **value == Value::Bool(false))).map(|(key, value)| (key.clone(), value.clone())).collect()
        })
        .unwrap_or_default();
    Value::Object(kept)
}

fn receipts(ws: &Workspace) -> Vec<Value> {
    let state = ws.read();
    state
        .key("hostDispatch")
        .list("records")
        .iter()
        .map(|row| {
            slim(&json!({"id": row.at("id"), "host": row.at("host"), "status": row.at("status"), "error": row.at("error"), "targetBotId": row.at("targetBotId"), "hasFingerprint": row.truthy("fingerprint")}))
        })
        .collect()
}

#[tokio::test]
async fn each_call_answers_or_refuses_as_the_javascript_host_does() {
    let golden = golden("dispatch.json");
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    {
        let mut state = ws.write();
        for bot in golden.list("bots") {
            state.bots_mut().push(Bot::from_map(bot.as_object().cloned().unwrap_or_default()));
        }
    }
    let hub = Hub::new(Ports::default());
    let now = now_ms();
    for step in golden.list("results") {
        assert_eq!(call(&hub, &ws, "s1", step, now).await, *step.at("said"), "{} {}", step.text("operation").unwrap_or_default(), step.at("payload"));
    }
    for step in golden.list("own") {
        assert_eq!(call(&hub, &ws, "s2", step, now).await, *step.at("said"), "another computer: {}", step.at("payload"));
    }
    // The receipts: a computer's own, by the digest of its keys.
    let mut got = receipts(&ws);
    let mut want: Vec<Value> = golden.list("receipts").iter().map(slim).collect();
    got.sort_by_key(|row| (row.text("id").unwrap_or_default().to_owned(), row.text("host").unwrap_or_default().to_owned()));
    want.sort_by_key(|row| (row.text("id").unwrap_or_default().to_owned(), row.text("host").unwrap_or_default().to_owned()));
    assert_eq!(got, want);
    ws.closing().cancel();
    let closing = hub.receive_dispatch(&ws, peer("s1"), waiting(), "list", &json!({})).await;
    assert_eq!(closing.err().map(|error| error.message().to_owned()).as_deref(), golden.text("closing"));
}

#[test]
fn a_restart_leaves_no_request_to_redeliver() {
    let golden = golden("dispatch.json");
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    let mut state = ws.write();
    *state.key_mut("hostDispatch") = json!({"records": [
        {"id": "a", "status": "pending", "scope": {}, "message": "m"},
        {"id": "b", "status": "working", "message": "m"},
        {"id": "c", "status": "answered", "reply": "r", "scope": 1},
        {"nope": 1}, null, {"id": 5}
    ]});
    Hub::migrate_dispatches(&mut state);
    assert_eq!(state.key("hostDispatch").at("records"), golden.at("kept"));
    *state.key_mut("hostDispatch") = json!({"records": "none"});
    Hub::migrate_dispatches(&mut state);
    assert!(!state.keys().contains_key("hostDispatch"), "nothing is kept of what isn't a list of receipts");
}

mod answering {
    use std::sync::Arc;

    use bk_base::{Json, JsonMut, Value, json, now_ms};
    use bk_core::BoxFuture;
    use bk_state::{Bot, Doc};
    use bk_teamwork::{Hub, port::Ports};
    use tokio::sync::Notify;

    use crate::{
        common::{Scripted, golden, until, workspace},
        peer,
    };

    fn ok() -> bk_teamwork::peers::Verify {
        Arc::new(|| -> BoxFuture<bk_base::Result<()>> { Box::pin(async { Ok(()) }) })
    }

    fn request(id: &str) -> Value {
        json!({"id": id, "sourceBotId": "pip", "targetBotId": "scout", "sourceBotName": "Pip", "message": "Find sources", "createdAt": now_ms()})
    }

    const ID: &str = "0a1b2c3d-0000-4000-8000-0000000000aa";

    fn scene(engine: Arc<Scripted>) -> (tempfile::TempDir, Arc<bk_core::Workspace>, Arc<Hub>) {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        for bot in golden("dispatch.json").list("bots") {
            ws.write().bots_mut().push(Bot::from_map(bot.as_object().cloned().unwrap_or_default()));
        }
        let hub = Hub::new(Ports { engine, ..Ports::default() });
        (dir, ws, hub)
    }

    #[tokio::test]
    async fn a_request_is_answered_in_a_private_chat_and_leaves_nothing_behind() {
        let engine = Scripted::new(|seen| {
            Box::pin(async move {
                let view = seen.turn.view().expect("a view of the chat");
                assert!(view.extra.truthy("hostDispatch") && view.extra.truthy("temporary") && !view.extra.truthy("helper"));
                let folder = view.extra.text("folder").unwrap_or_default().to_owned();
                assert!(std::path::Path::new(&folder).is_dir(), "the request works in a folder of its own");
                assert!(seen.discard && seen.session.is_none(), "nothing of the session is kept");
                Ok(format!("Answer to: {}", seen.prompt))
            }) as BoxFuture<_>
        });
        let (dir, ws, hub) = scene(engine.clone());
        let asked = request(ID);
        let started = hub.receive_dispatch(&ws, peer("s1"), ok(), "submit", &asked).await.expect("taken in");
        assert!(matches!(started.text("status"), Some("working" | "answered")));
        let mut done = started;
        for _ in 0..200 {
            done = hub.receive_dispatch(&ws, peer("s1"), ok(), "status", &json!({"id": ID, "waitMs": 50})).await.expect("a receipt");
            if done.text("status") != Some("working") {
                break;
            }
        }
        assert_eq!(done, json!({"status": "answered", "reply": "Answer to: Find sources"}));
        let state = ws.read();
        let chat = state.chats().iter().find(|chat| chat.extra.truthy("hostDispatch")).expect("the private chat");
        assert_eq!((chat.bot_id.as_str(), chat.title.as_deref()), ("scout", Some("Request from Pip on Laptop")));
        let lines: Vec<(&str, &str)> = chat.messages.iter().map(|line| (line.role.as_str(), line.text.as_deref().unwrap_or_default())).collect();
        assert_eq!(lines, [("user", "Find sources"), ("assistant", "Answer to: Find sources")]);
        assert_eq!(chat.messages.get(0).and_then(|line| line.extra.get("from")).map(|from| from.text("hostName")), Some(Some("Laptop")));
        assert!(!ws.active.has(&chat.id), "the chat is free again");
        drop(state);
        until(|| !dir.path().join("scratch/dispatch").read_dir().map(|mut entries| entries.next().is_some()).unwrap_or(false)).await;
        // The same request again only reads the receipt: nothing runs twice.
        let again = hub.receive_dispatch(&ws, peer("s1"), ok(), "submit", &asked).await.expect("the receipt");
        assert_eq!(again, json!({"status": "answered", "reply": "Answer to: Find sources"}));
        // One with another date is another message, and the id is taken.
        let mut later = asked.clone();
        later.put("createdAt", asked.whole("createdAt").expect("a date") + 1);
        assert!(hub.receive_dispatch(&ws, peer("s1"), ok(), "submit", &later).await.is_err());
        assert_eq!(engine.seen.lock().len(), 1);
        assert_eq!(ws.read().chats().iter().filter(|chat| chat.extra.truthy("hostDispatch")).count(), 1);
    }

    #[tokio::test]
    async fn a_request_that_is_cancelled_stops_its_work_and_says_so() {
        let working = Arc::new(Notify::new());
        let engine = {
            let working = working.clone();
            Scripted::new(move |_| {
                let working = working.clone();
                Box::pin(async move {
                    working.notify_one();
                    std::future::pending::<()>().await;
                    Ok(String::new())
                }) as BoxFuture<_>
            })
        };
        let (_dir, ws, hub) = scene(engine);
        hub.receive_dispatch(&ws, peer("s1"), ok(), "submit", &request(ID)).await.expect("taken in");
        working.notified().await;
        let said = hub.receive_dispatch(&ws, peer("s1"), ok(), "cancel", &json!({"id": ID})).await.expect("a receipt");
        assert_eq!(said, json!({"status": "cancelled"}));
        let chat = ws.read().chats().iter().find(|chat| chat.extra.truthy("hostDispatch")).map(|chat| chat.id.clone()).expect("the chat");
        until(|| !ws.active.has(&chat)).await;
        let after = hub.receive_dispatch(&ws, peer("s1"), ok(), "status", &json!({"id": ID})).await.expect("a receipt");
        assert_eq!(after, json!({"status": "cancelled"}), "the stop is not turned into a failure");
    }

    #[tokio::test]
    async fn a_request_that_fails_says_why_in_the_hosts_own_words() {
        let engine = Scripted::new(|_| Box::pin(async { Err(bk_base::Error::new("secret token sk-123 rejected")) }) as BoxFuture<_>);
        let (_dir, ws, hub) = scene(engine);
        hub.receive_dispatch(&ws, peer("s1"), ok(), "submit", &request(ID)).await.expect("taken in");
        let mut done = json!({});
        for _ in 0..200 {
            done = hub.receive_dispatch(&ws, peer("s1"), ok(), "status", &json!({"id": ID, "waitMs": 50})).await.expect("a receipt");
            if done.text("status") != Some("working") {
                break;
            }
        }
        assert_eq!(done.text("status"), Some("failed"));
        let error = done.text("error").unwrap_or_default();
        assert!(!error.contains("sk-123") && error.starts_with("The destination provider"), "{error}");
    }
}
