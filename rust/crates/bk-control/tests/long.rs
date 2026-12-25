//! A history is read from its end: what looks at the latest messages of a long chat leaves the rest on the disk.
//!
//! They talk over the control socket, which Windows has none of.

#![cfg(unix)]

mod common;

use std::sync::Arc;

use bk_base::{Error, Map, Value, json, now_ms};
use bk_core::{Begin, Registry, ToolSource, Turn, Workspace};
use bk_following::{Following, Options, install, tools::Tools};
use bk_proactive::{
    util::Fut,
    verifier::{PassCall, PassReply, PassRequest, Upkeep},
};
use bk_state::{Bot, Chat, Doc, Docs, Message, Run, Step, Store};
use common::Harness;

const LONG: usize = 100_000;

struct NoModel;

impl Upkeep for NoModel {
    fn resolve_model<'a>(&'a self, _bot: &'a str, _pass: &'a Value) -> Fut<'a, Result<Option<Value>, Error>> {
        Box::pin(async { Ok(None) })
    }

    fn run_pass<'a>(&'a self, _call: &'a PassCall<'a>, _request: &'a PassRequest) -> Fut<'a, Result<PassReply, Error>> {
        Box::pin(async { Err(Error::new("no model")) })
    }
}

fn chat(id: &str, made_by: Option<&str>) -> Chat {
    Chat { id: id.into(), bot_id: "pip".into(), title: Some(id.into()), created_by: made_by.map(Into::into), ..Chat::default() }
}

fn run(id: &str, chat: &str, time: i64) -> Run {
    Run { id: id.into(), chat_id: chat.into(), time, status: "Done".into(), ..Run::default() }
}

fn said(role: &str, text: &str, run: &str) -> Message {
    Message { run_id: Some(run.into()), ..Message::new(role, text, 1_000) }
}

/// A long chat (a turn a minute), a small one with every kind of row, and one a member started.
async fn saved(dir: &std::path::Path, began: i64) {
    let store = Store::open(&dir.join("data"), bk_state::Options::default()).unwrap();
    store.write().bots_mut().push(Bot::from_map(Map::from_iter([("id".into(), "pip".into()), ("name".into(), "Pip".into())])));
    store.write().add_chat(chat("long", None));
    for at in 0..LONG {
        let role = if at % 2 == 0 { "user" } else { "assistant" };
        let time = began + at as i64 * 60_000;
        let message = Message { run_id: Some(format!("r{}", at - at % 2)), ..Message::new(role, format!("message {at}"), time) };
        store.write().chat_mut("long").unwrap().messages.push(message);
    }
    store.write().add_run(run(&format!("r{}", LONG - 2), "long", began + (LONG - 2) as i64 * 60_000));
    // The newest turn has no message of anyone.
    store.write().add_run(run("quiet", "long", began + LONG as i64 * 60_000));

    store.write().add_chat(chat("short", None));
    let mut asked = run("a", "short", 1_000);
    asked.steps.push(Step { id: "s".into(), name: Some("bash".into()), ..Step::default() });
    store.write().add_run(asked);
    let mut interim = said("assistant", "working on it", "a");
    interim.interim = Some(true);
    let mut done = said("assistant", "done", "a");
    done.extra.insert("router".into(), "model-router-v1".into());
    for message in [said("user", "hi", "a"), interim, done, said("assistant", "[SILENT]", "a"), said("system", "note", "a")] {
        store.write().chat_mut("short").unwrap().messages.push(message);
    }

    store.write().add_chat(chat("theirs", Some("m1")));
    let mut alerted = said("assistant", "look at this", "b");
    alerted.extra.insert("alert".into(), true.into());
    for message in [said("user", "q", "b"), alerted, said("assistant", "answer", "b")] {
        store.write().chat_mut("theirs").unwrap().messages.push(message);
    }
    store.stop().await.unwrap();
}

/// The places and words of the messages a call gave.
fn rows(shown: &Value) -> Vec<(u64, String)> {
    shown["messages"].as_array().unwrap().iter().map(|row| (row["index"].as_u64().unwrap(), row["text"].as_str().unwrap().to_owned())).collect()
}

fn in_memory(ws: &Workspace) -> usize {
    ws.read().chat("long").unwrap().messages.in_memory()
}

fn tools(ws: &Arc<Workspace>, following: &Arc<Following>, run: &str) -> Vec<String> {
    let turn = Turn::new(ws, Begin { chat_id: "long".into(), run_id: run.into(), bot_id: "pip".into(), ..Begin::default() });
    Tools(following.clone()).tools(ws, &turn).iter().map(|tool| tool.name.clone()).collect()
}

#[tokio::test]
async fn the_end_of_a_long_chat_is_read_without_its_history() {
    let dir = tempfile::tempdir().unwrap();
    saved(dir.path(), now_ms() - (LONG as i64 + 10) * 60_000).await;
    let mut on = None;
    let host = Harness::over(
        dir,
        |ws, calls| {
            let options = Options { enabled: Some(true), upkeep: Arc::new(NoModel), exclusions: None, keep: Default::default() };
            on = Some(install(ws, calls, options));
        },
        |terminal| terminal,
        |options| options,
    )
    .await;
    let following = on.unwrap();
    let at_first = in_memory(&host.ws);
    assert!(at_first < 1000, "{at_first} rows were loaded by opening");

    let long = LONG as u64;
    let tail = host.call("chats.messages", vec![json!("long")]).await.unwrap();
    assert_eq!(tail["count"], json!(LONG));
    assert_eq!(rows(&tail), (long - 10..long).map(|at| (at, format!("message {at}"))).collect::<Vec<_>>());
    let own = host.call("chats.messages", vec![json!("long"), json!({"role": "user", "last": 3})]).await.unwrap();
    assert_eq!(rows(&own).iter().map(|row| row.0).collect::<Vec<_>>(), [long - 6, long - 4, long - 2]);
    let after = host.call("chat.read", vec![json!("long"), json!({"after": LONG - 3})]).await.unwrap();
    assert_eq!(rows(&after).iter().map(|row| row.0).collect::<Vec<_>>(), [long - 3, long - 2, long - 1]);
    assert_eq!(after["count"], json!(LONG));
    let one = host.call("chats.get", vec![json!("long")]).await.unwrap();
    assert_eq!((&one["messages"], &one["latestTurn"]["id"]), (&json!(LONG), &json!(format!("r{}", LONG - 2))));
    // A turn of the chat asks whether it answers an alert, with a message and without one.
    for turn in [format!("r{}", LONG - 2), "quiet".to_owned()] {
        assert_eq!(tools(&host.ws, &following, &turn), ["follow_up_commit"]);
    }
    // The last rows come from the page they are on; nothing before it is read.
    let read = in_memory(&host.ws);
    assert!(read <= at_first + 128, "{read} rows are in memory after reading the end");

    // Wanted rows that are further back than what is looked through with the state held.
    for at in LONG..LONG + 600 {
        host.ws.write().chat_mut("long").unwrap().messages.push(Message::new("assistant", format!("message {at}"), now_ms()));
    }
    let own = host.call("chats.messages", vec![json!("long"), json!({"role": "user", "last": 2})]).await.unwrap();
    assert_eq!(rows(&own), [(long - 4, format!("message {}", long - 4)), (long - 2, format!("message {}", long - 2))]);

    let short = host.call("chats.messages", vec![json!("short")]).await.unwrap();
    assert_eq!(short["count"], json!(5));
    assert_eq!(rows(&short), [(0, "hi".to_owned()), (2, "done".to_owned())]);
    assert_eq!(short["messages"][0]["tools"], Value::Null);
    assert_eq!((&short["messages"][1]["tools"], &short["messages"][1]["router"]), (&json!(["bash"]), &json!("model-router-v1")));
    let last = host.call("chats.messages", vec![json!("short"), json!({"last": 1})]).await.unwrap();
    assert_eq!(rows(&last), [(2, "done".to_owned())]);
    let all = host.call("chat.read", vec![json!("short")]).await.unwrap();
    assert_eq!(rows(&all).iter().map(|row| row.0).collect::<Vec<_>>(), [0, 2, 4]);
    // The alerts of a chat the owner isn't part of are not read, and the places stay.
    let theirs = host.call("chats.messages", vec![json!("theirs")]).await.unwrap();
    assert_eq!(rows(&theirs), [(0, "q".to_owned()), (2, "answer".to_owned())]);
    host.close().await;
}

/// Everyone waits while the state is held, and a workspace has thousands of chats: what they said, and the steps of their turns,
/// stay on the disk for whoever wants to know which chat is meant, or how many messages one has.
#[cfg(debug_assertions)]
#[tokio::test]
async fn a_chat_is_named_and_counted_without_its_history() {
    let dir = tempfile::tempdir().unwrap();
    {
        let store = Store::open(&dir.path().join("data"), bk_state::Options::default()).unwrap();
        let mut state = store.write();
        state.bots_mut().push(Bot::from_map(Map::from_iter([("id".into(), "pip".into()), ("name".into(), "Pip".into())])));
        state.docs_mut(Docs::Projects).push(json!({"id": "p1", "name": "Garden"}));
        for id in ["one", "two", "three"] {
            let mut held = chat(id, None);
            held.messages = (0..300).map(|at| Message::new("user", format!("message {at}"), at)).collect::<Vec<_>>().into();
            state.add_chat(held);
            let mut turn = run(&format!("turn-{id}"), id, 1_000);
            turn.steps = (0..300).map(|at| Step { id: format!("s{at}"), name: Some("bash".into()), ..Step::default() }).collect::<Vec<_>>().into();
            turn.extra.insert("connects".into(), json!([{"id": format!("card-{id}"), "toolkit": "gmail", "status": "waiting"}]));
            state.add_run(turn);
        }
        drop(state);
        store.stop().await.unwrap();
    }
    let registry = |_: &Arc<Workspace>, calls: &mut Registry| {
        calls.answer("team", |_| Ok(json!({"people": [{"id": "owner", "name": "Owner"}]})));
        calls.answer("chatPeople", |_| Ok(json!({"createdBy": "owner"})));
        calls.answer("projectChat", |_| Ok(json!("two")));
        calls.answer("composio.catalog", |_| Ok(json!({"toolkits": [{"slug": "gmail", "name": "Gmail"}]})));
        calls.answer("composio.cardCheck", |call| Ok(json!({"card": call.args.0[1], "status": "waiting"})));
    };
    let host = Harness::over(dir, registry, |terminal| terminal, |options| options).await;
    let store = host.ws.store().clone();
    let read = || (store.message_page_reads(), store.step_page_reads());
    let before = read();
    let people = host.call("team.chatPeople", vec![json!("thr")]).await.unwrap();
    assert_eq!(people["chat"], json!({"id": "three", "title": "three"}));
    assert_eq!(host.call("projects.talk", vec![json!("Garden")]).await.unwrap()["after"], json!(300));
    assert_eq!(host.call("apps.card", vec![json!("gmail"), json!("one")]).await.unwrap()["card"], json!("card-one"));
    assert_eq!(read(), before, "a history was read");
    host.close().await;
}

/// Which chat a person means goes by its id and its title alone, and two with one title are told apart by their ids.
#[tokio::test]
async fn a_chat_is_found_by_its_title_unless_two_have_it() {
    let registry = |calls: &mut Registry| {
        calls.answer("team", |_| Ok(json!({"people": [{"id": "owner", "name": "Owner"}]})));
        calls.answer("chatPeople", |_| Ok(json!({"createdBy": "owner"})));
    };
    let host = Harness::with(registry, |terminal| terminal).await;
    {
        let mut state = host.ws.write();
        for (id, title) in [("chat_aaaa", "Garden"), ("chat_bbbb", "garden"), ("chat_cccc", "Garden shed"), ("chat_dddd", "Garden gate")] {
            state.push_chat(Chat { title: Some(title.into()), ..chat(id, None) });
        }
        state.push_chat(Chat { title: None, ..chat("chat_eeee", None) });
        state.chat_mut("chat_dddd").unwrap().extra.insert("temporary".into(), true.into());
    }
    let ask = async |given: &str| host.call("team.chatPeople", vec![json!(given)]).await;
    for (given, id, title) in [
        ("chat_bbbb", "chat_bbbb", json!("garden")),
        ("garden s", "chat_cccc", json!("Garden shed")),
        ("chat_a", "chat_aaaa", json!("Garden")),
        ("chat_e", "chat_eeee", Value::Null),
    ] {
        assert_eq!(ask(given).await.unwrap()["chat"], json!({"id": id, "title": title}), "{given}");
    }
    for (given, code, said) in [
        ("Garden", "AMBIGUOUS", "More than one chat matches Garden: Garden (chat_aaaa), garden (chat_bbbb). Use its id (see `botkins chats list`)."),
        (
            "gar",
            "AMBIGUOUS",
            "More than one chat matches gar: Garden (chat_aaaa), garden (chat_bbbb), Garden shed (chat_cccc). Use its id (see `botkins chats list`).",
        ),
        ("Garden gate", "NOT_FOUND", "There is no chat called Garden gate. See `botkins chats list`."),
    ] {
        let error = ask(given).await.unwrap_err();
        assert_eq!((error.code(), error.message()), (Some(code), said));
    }
    host.close().await;
}
