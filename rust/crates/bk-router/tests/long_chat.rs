//! A routed turn at the end of a very long chat. The chat's history is kept on disk in pages and read only when
//! somebody looks at it, so the router must look from the end, and never hold the state while a page is read.

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, json};
use bk_router::{fetch::HttpDecisionFetch, host::RouterHost, pick::Seams, record::record_of};
use bk_state::{Chat, Doc, Message};
use common::{
    flow::begin,
    host::{Described, open_in},
};

const LONG: usize = 100_000;

/// What a routed turn left: the last messages of the chat, the router's record of the run and how many messages
/// the chat held in memory.
struct Left {
    tail: Vec<Value>,
    record: Value,
    held: usize,
    length: usize,
}

/// Keys that say when, and so differ from one run to the next.
fn unstamp(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(unstamp),
        Value::Object(fields) => {
            for key in ["at", "time", "started", "finished", "latencyMs", "id"] {
                fields.shift_remove(key);
            }
            fields.values_mut().for_each(unstamp);
        }
        _ => {}
    }
}

/// A chat of `history` messages, saved and read again, so that all but its end is on disk; then one routed turn at
/// its end, whose routing moves the root from model "b", which has gone unhealthy, to model "a".
async fn routed_turn_after(history: usize) -> Left {
    let folder = tempfile::tempdir().expect("a temporary folder");
    {
        let (ws, _) = open_in(folder.path());
        let messages = (0..history)
            .map(|at| Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("message {at} {}", "and more ".repeat(30)), at as i64))
            .collect::<Vec<_>>();
        let model = json!({"provider": "botkins-router", "model": "router", "reasoningEffort": "balanced"});
        let mut chat = Chat { id: "long".into(), bot_id: "pip".into(), title: Some("Long".into()), time: 1, messages: messages.into(), ..Chat::default() };
        chat.model = model.as_object().cloned();
        chat.extra.insert("router".into(), json!({"level": "balanced", "choice": {"provider": "p", "model": "b"}, "boundary": 0}));
        chat.extra.insert("routerShown".into(), json!({"level": "balanced", "choice": {"provider": "p", "model": "b"}}));
        ws.write().add_chat(chat);
        ws.store().stop().await.expect("the chat is saved");
    }
    let (ws, script) = open_in(folder.path());
    *script.catalog.lock() =
        vec![json!({"id": "a", "provider": "p", "name": "A", "available": true}), json!({"id": "b", "provider": "p", "name": "B", "available": true})];
    ws.services.put::<dyn Seams>(Arc::new(Described(json!({"providers": {"p": {}}, "unhealthy": ["p/b"]}))));
    let router = RouterHost::new(&ws, Arc::new(HttpDecisionFetch::new().expect("a client")));
    ws.put_router(router.clone());
    let settings = json!({"enabled": true, "pool": [{"provider": "p", "model": "a", "tier": "balanced"}, {"provider": "p", "model": "b", "tier": "balanced"}]});
    ws.write().settings_mut().put("router", settings);
    let turn = begin(&ws, "long", "run-1", "pip", "Please do the next thing.");
    router.prepare_turn(&ws, &turn, "Please do the next thing.").await.expect("routing never fails");
    // The turn ends: what it left behind is taken away, and the person's catch-up is read from the end too.
    router.end_turn(&ws, &turn).await;
    let state = ws.read();
    let chat = state.chat("long").expect("the chat");
    let length = chat.messages.len();
    let tail = chat.messages.since(length - 4).map(|message| Value::Object(message.to_map())).collect::<Vec<_>>();
    let record = state.run("run-1").and_then(|run| record_of(run, None)).expect("the router's record");
    let held = chat.messages.in_memory();
    let mut left = Left { tail, record, held, length };
    left.tail.iter_mut().for_each(unstamp);
    unstamp(&mut left.record);
    left
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_routed_turn_at_the_end_of_a_long_chat_leaves_its_beginning_on_disk() {
    let short = routed_turn_after(10).await;
    let long = routed_turn_after(LONG).await;
    assert_eq!(long.length, LONG + 2, "the chat is whole, with the divider and the person's message");
    assert_eq!(short.length, 12);
    // The switch is a divider just ahead of the person's message, in both.
    let roles = |left: &Left| left.tail.iter().map(|message| message.text("role").unwrap_or_default().to_owned()).collect::<Vec<_>>();
    assert_eq!(roles(&long), roles(&short));
    assert_eq!(long.tail[2].text("role"), Some("command"), "{:?}", long.tail);
    assert_eq!(long.tail[2].at("modelSwitch").at("from").text("model"), Some("b"));
    assert_eq!(long.tail[2].at("modelSwitch").at("to").text("model"), Some("a"));
    assert_eq!(long.tail[3].text("text"), Some("Please do the next thing."));
    let divider = |left: &Left| left.tail[2].clone();
    assert_eq!(divider(&long), divider(&short));
    // The trace says the same of a long chat as of a short one.
    assert_eq!(long.record, short.record);
    assert_eq!(long.record.at("parent").text("model"), Some("a"), "{}", long.record);
    assert!(long.held < 2_000, "{} of {LONG} messages were read into memory", long.held);
}
