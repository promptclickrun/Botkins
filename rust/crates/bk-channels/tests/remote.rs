//! The other end of a remote iMessage turn: another of the owner's computers asks this one to run the agent.

mod common;

use bk_base::{Json, Value, json};
use bk_channels::RemotePeer;
use bk_state::Bot;
use common::world::World;

const ID: &str = "0123abcd-0123-4567-89ab-0123456789ab";

fn peer() -> RemotePeer {
    RemotePeer {
        profile_id: "profile".into(),
        server_id: "server".into(),
        server_key: "key".into(),
        target_id: "target".into(),
        target_key: "target-key".into(),
        name: "Studio".into(),
        target_name: "Laptop".into(),
    }
}

fn submit(id: &str, text: &str) -> Value {
    json!({
        "id": id, "kind": "iMessage", "connectionId": "conn1", "botId": "alpha", "conversationId": "42",
        "sender": {"id": "+15550001", "display": "Una"}, "text": text, "isDirect": true,
    })
}

async fn ask(world: &World, operation: &str, payload: &Value) -> Result<Value, String> {
    world.manager.receive_remote_turn(&world.ws, &peer(), operation, payload).await.map_err(|error| error.message().to_owned())
}

#[tokio::test]
async fn it_lists_the_agents_a_person_may_pick_and_refuses_what_it_cannot_do() {
    let world = World::new();
    {
        let mut state = world.ws.write();
        state.bots_mut().push(Bot { id: "bot_h".into(), name: "Hidden".into(), hidden: Some(true), ..Bot::default() });
        state.bots_mut().push(Bot { id: "bot_c".into(), name: "Made".into(), created_by: Some("bot_a".into()), ..Bot::default() });
        state.bots_mut().push(Bot { id: "bot_r".into(), name: "Roled".into(), role: Some("  Writer ".into()), ..Bot::default() });
    }
    let bots = ask(&world, "channel.bots", &json!({})).await.expect("a list");
    assert_eq!(
        bots,
        json!({"hostName": "Laptop", "bots": [{"id": "bot_a", "name": "Alpha"}, {"id": "bot_b", "name": "Beta"}, {"id": "bot_r", "name": "Roled", "role": "Writer"}]})
    );

    let mut nameless = peer();
    nameless.target_key.clear();
    let error = world.manager.receive_remote_turn(&world.ws, &nameless, "channel.bots", &json!({})).await.expect_err("an unknown computer");
    assert_eq!(error.message(), "Missing host identity.");
    assert_eq!(ask(&world, "channel.nope", &json!({"id": ID})).await, Err("Unsupported channel peer operation \"channel.nope\".".into()));
    assert_eq!(ask(&world, "channel.status", &json!({"id": "x"})).await, Err("Invalid remote channel turn ID.".into()));
    assert_eq!(ask(&world, "channel.status", &json!({})).await, Err("Invalid remote channel turn ID.".into()));
    assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Err("Unknown remote channel turn.".into()));
}

#[tokio::test]
async fn a_cancel_that_comes_first_wins_over_the_submit_that_follows() {
    let world = World::new();
    assert_eq!(ask(&world, "channel.cancel", &json!({"id": ID})).await, Ok(json!({"status": "cancelled"})));
    assert_eq!(ask(&world, "channel.submit", &submit(ID, "hello")).await, Ok(json!({"status": "cancelled"})));
    assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "cancelled"})));
    assert!(world.engine.submits.lock().is_empty(), "a cancelled turn never reached the agent");
}

#[tokio::test]
async fn a_submit_runs_the_agent_once_in_one_chat_and_answers_a_repeat_the_same() {
    let world = World::new();
    let first = ask(&world, "channel.submit", &submit(ID, "hello there")).await.expect("accepted");
    assert_eq!(first.text("status"), Some("working"));
    let again = ask(&world, "channel.submit", &submit(ID, "hello there")).await.expect("a repeat");
    assert!(again.text("status").is_some());
    {
        let submits = world.engine.submits.lock();
        assert_eq!(submits.len(), 1, "the repeat is the same turn");
        assert!(submits[0].text.contains("hello there"));
        assert_eq!(submits[0].options.get("clientMessageId"), Some(&json!(ID)));
        assert_eq!(submits[0].options.get("title"), Some(&json!("iMessage: Una")));
    }
    let state = world.ws.read();
    let chats: Vec<_> = state.chats().iter().filter(|chat| chat.extra.at("channel").text("remoteHostId") == Some("server")).collect();
    assert_eq!(chats.len(), 1);
    assert_eq!(chats[0].bot_id, "bot_a");
    assert_eq!(chats[0].extra.at("channel").text("remoteHostName"), Some("Studio"));
    assert_eq!(chats[0].extra.at("channel").text("conversationId"), Some("42"));
    drop(state);

    let other = ask(&world, "channel.submit", &submit(ID, "something else")).await;
    assert_eq!(other, Err("This remote channel turn ID already identifies a different message.".into()));

    let second = "11111111-2222-4333-8444-555555555555";
    ask(&world, "channel.submit", &submit(second, "next")).await.expect("another turn");
    let chats = world.ws.read().chats().iter().filter(|chat| chat.extra.at("channel").text("remoteHostId") == Some("server")).count();
    assert_eq!(chats, 1, "the same conversation keeps its chat");
}

#[tokio::test]
async fn a_submit_that_is_not_ready_is_refused_in_the_javascripts_words() {
    let world = World::new();
    let mut slack = submit(ID, "hi");
    slack["kind"] = json!("slack");
    assert_eq!(ask(&world, "channel.submit", &slack).await, Err("Remote channel turns are only supported for iMessage.".into()));
    let mut nobody = submit(ID, "hi");
    nobody["sender"] = json!({});
    assert_eq!(ask(&world, "channel.submit", &nobody).await, Err("Invalid remote channel message payload.".into()));
    let mut long = submit(ID, "hi");
    long["text"] = json!("x".repeat(32_001));
    assert_eq!(ask(&world, "channel.submit", &long).await, Err("Invalid remote channel message payload.".into()));
    let mut missing = submit(ID, "hi");
    missing["botId"] = json!("nobody");
    assert_eq!(ask(&world, "channel.submit", &missing).await, Err("Agent \"nobody\" is unavailable on this computer.".into()));
    assert!(world.engine.submits.lock().is_empty());
}

#[tokio::test]
async fn an_agent_that_cannot_start_fails_the_turn_with_a_scrubbed_reason() {
    let world = World::new();
    *world.engine.refuse.lock() = Some("No model is signed in.".into());
    let first = ask(&world, "channel.submit", &submit(ID, "hello")).await.expect("accepted before it ran");
    assert_eq!(first.text("status"), Some("working"));
    let seen = ask(&world, "channel.status", &json!({"id": ID})).await.expect("a status");
    assert_eq!(seen, json!({"status": "failed", "error": "No model is signed in."}));
    // A failed turn stays failed when someone cancels it.
    assert_eq!(ask(&world, "channel.cancel", &json!({"id": ID})).await, Ok(json!({"status": "failed"})));
}

#[tokio::test]
async fn a_cancel_stops_a_working_turn() {
    let world = World::new();
    ask(&world, "channel.submit", &submit(ID, "hello")).await.expect("accepted");
    assert_eq!(ask(&world, "channel.cancel", &json!({"id": ID})).await, Ok(json!({"status": "cancelled"})));
    assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "cancelled"})));
}
