//! The other end of a remote iMessage turn: another of the owner's computers asks this one to run the agent.

mod common;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Value, json};
use bk_channels::{
    RemotePeer,
    adapter::Event,
    remote_bridge::{PeerHost, PeerRemoteTurns, Peers, Timing},
};
use bk_core::{Begin, Channels, Event as Host, Turn};
use bk_state::{Bot, Message};
use common::world::World;
use parking_lot::Mutex;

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

/// Adds what the agent wrote to the chat of its only remote conversation, and gives that chat's id.
fn write(world: &World, run: &str, text: &str, interim: bool) -> String {
    let chat = world.engine.submits.lock().last().expect("a turn was started").chat.clone();
    world.ws.write().chat_mut(&chat).expect("the chat").messages.push(Message {
        role: "assistant".into(),
        text: Some(text.into()),
        run_id: Some(run.into()),
        interim: interim.then_some(true),
        ..Message::default()
    });
    chat
}

/// The agent writes a line before a tool call.
fn interim(world: &World, run: &str, text: &str) {
    let chat = write(world, run, text, true);
    let turn = Turn::new(&world.ws, Begin { chat_id: chat, run_id: run.into(), bot_id: "bot_a".into(), ..Begin::default() });
    world.manager.interim(&world.ws, &turn);
}

/// The turn is over, with a final reply or with only what it wrote before.
async fn finish(world: &World, run: &str, reply: Option<&str>) {
    if let Some(reply) = reply {
        write(world, run, reply, false);
    }
    let chat = world.engine.submits.lock().last().expect("a turn was started").chat.clone();
    world.ws.write().run_mut(run).expect("the run").status = "Completed".into();
    world.ws.tell(Host::Turn { chat, run: run.into() });
    world.settle().await;
}

fn submit_with(setting: Option<Value>) -> Value {
    let mut payload = submit(ID, "hello");
    if let Some(setting) = setting {
        payload.put("interimMessages", setting);
    }
    payload
}

#[tokio::test]
async fn a_computer_that_asks_for_no_interim_lines_gets_only_the_final_reply() {
    // Missing is what an older computer sends.
    for setting in [None, Some(json!(false)), Some(json!("true"))] {
        let world = World::new();
        ask(&world, "channel.submit", &submit_with(setting.clone())).await.expect("accepted");
        interim(&world, "run-1", "One.");
        assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "working"})), "{setting:?}");
        finish(&world, "run-1", Some("Final.")).await;
        assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "done", "reply": "Final.", "turnId": "run-1"})), "{setting:?}");

        let world = World::new();
        ask(&world, "channel.submit", &submit_with(setting.clone())).await.expect("accepted");
        interim(&world, "run-1", "One.");
        interim(&world, "run-1", "Two.");
        finish(&world, "run-1", None).await;
        let seen = ask(&world, "channel.status", &json!({"id": ID})).await;
        assert_eq!(seen, Ok(json!({"status": "done", "reply": "Two.", "turnId": "run-1"})), "{setting:?}: only interim text answers with its last line");
    }
}

#[tokio::test]
async fn a_computer_that_asks_for_interim_lines_gets_them_beside_the_reply() {
    let world = World::new();
    ask(&world, "channel.submit", &submit_with(Some(json!(true)))).await.expect("accepted");
    interim(&world, "run-1", " One. ");
    assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "working", "lines": ["One."]})));
    interim(&world, "run-1", "Two.");
    assert_eq!(ask(&world, "channel.status", &json!({"id": ID})).await, Ok(json!({"status": "working", "lines": ["One.", "Two."]})));
    finish(&world, "run-1", Some("Final.")).await;
    assert_eq!(
        ask(&world, "channel.status", &json!({"id": ID})).await,
        Ok(json!({"status": "done", "reply": "Final.", "lines": ["One.", "Two."], "turnId": "run-1"}))
    );
}

#[tokio::test]
async fn a_message_that_joins_a_working_turn_gets_only_the_lines_after_it() {
    let world = World::new();
    ask(&world, "channel.submit", &submit_with(Some(json!(true)))).await.expect("accepted");
    interim(&world, "run-1", "One.");
    let second = "11111111-2222-4333-8444-555555555555";
    let mut payload = submit(second, "and this");
    payload.put("interimMessages", true);
    ask(&world, "channel.submit", &payload).await.expect("accepted");
    {
        // The engine steers the second message into the run of the first.
        let chat = world.engine.submits.lock()[0].chat.clone();
        let mut state = world.ws.write();
        let messages = &mut state.chat_mut(&chat).expect("the chat").messages;
        messages.get_mut(0).expect("the first message").client_message_id = Some(ID.into());
        let steered = messages.get_mut(2).expect("the second message");
        steered.client_message_id = Some(second.into());
        steered.run_id = None;
        steered.extra.put("steeredRunId", "run-1");
    }
    interim(&world, "run-1", "Two.");
    finish(&world, "run-1", Some("Final.")).await;
    let first = ask(&world, "channel.status", &json!({"id": ID})).await;
    assert_eq!(first, Ok(json!({"status": "done", "silent": true, "lines": ["One."], "turnId": "run-1"})));
    let joined = ask(&world, "channel.status", &json!({"id": second})).await;
    assert_eq!(joined, Ok(json!({"status": "done", "reply": "Final.", "lines": ["Two."], "turnId": "run-1"})));
}

#[tokio::test]
async fn the_agent_is_told_what_the_asking_computer_does_with_its_lines() {
    const OFF: &str = "\n- Only your final reply is sent to the person; lines before tool calls stay in Botkins. Put everything they need in it.";
    const ON: &str = "\n- Each line you write before a tool call is sent to the person as its own iMessage right away.";
    // The first turn makes the chat, and the second finds it with the setting changed.
    for settings in [[None, Some(true)], [Some(true), None], [Some(false), Some(true)], [Some(true), Some(false)]] {
        let world = World::new();
        for (at, setting) in settings.into_iter().enumerate() {
            let mut payload = submit(["11111111-2222-4333-8444-555555555555", ID][at], "hello");
            if let Some(setting) = setting {
                payload.put("interimMessages", setting);
            }
            ask(&world, "channel.submit", &payload).await.expect("accepted");
            let chat = world.engine.submits.lock()[at].chat.clone();
            let state = world.ws.read();
            let told = world.manager.system_instructions(&state, state.chat(&chat).expect("the chat"));
            assert_eq!(told.contains(ON), setting == Some(true), "{settings:?}, turn {at}: {told}");
            assert_eq!(told.contains(OFF), setting != Some(true), "{settings:?}, turn {at}: {told}");
            assert!(!told.contains("This Mac's iMessage"), "the agent isn't on the Mac: {told}");
        }
        let submits = world.engine.submits.lock();
        assert_eq!(submits[0].chat, submits[1].chat, "one chat");
    }
}

/// The link to the computer the agent runs on. `old` makes that one a version that knows no interim lines.
struct Linked {
    agents: Arc<World>,
    old: bool,
    polls: Mutex<usize>,
}

#[async_trait]
impl Peers for Linked {
    fn available(&self) -> bool {
        true
    }
    fn self_id(&self) -> String {
        "server".into()
    }
    async fn hosts(&self, _with_pin: bool) -> bk_base::Result<Vec<PeerHost>> {
        Ok(vec![PeerHost { server_id: "target".into(), name: "Laptop".into(), pin: None }])
    }
    async fn call(&self, _server: &str, operation: &str, mut payload: Value, _pin: Option<&str>) -> bk_base::Result<Value> {
        if operation == "channel.status" {
            *self.polls.lock() += 1;
        }
        if self.old
            && let Some(payload) = payload.as_object_mut()
        {
            payload.remove("interimMessages");
        }
        self.agents.manager.receive_remote_turn(&self.agents.ws, &peer(), operation, &payload).await
    }
}

fn texts(world: &World) -> Vec<String> {
    world.sent.lock().iter().map(|each| each.text("text").unwrap_or_default().to_owned()).collect()
}

/// Waits until another status was asked for from start to end.
async fn polled(link: &Linked) {
    let before = *link.polls.lock();
    for _ in 0..500 {
        tokio::time::sleep(Duration::from_millis(5)).await;
        if *link.polls.lock() >= before + 3 {
            return;
        }
    }
    panic!("the computer stopped asking");
}

/// One iMessage turn from the computer with the channel to the one with the agent and back: what was
/// sent while the agent worked, and all that was sent.
async fn round_trip(setting: Option<bool>, old: bool, reply: Option<&str>) -> (Vec<String>, Vec<String>) {
    let link = Arc::new(Linked { agents: Arc::new(World::new()), old, polls: Mutex::default() });
    let bridge = Arc::new(PeerRemoteTurns::new(link.clone(), Timing::polling(10)));
    let world = World::with(|ports| ports.remote = Some(bridge));
    world.settle().await;
    let mut policy = json!({"dm": "open", "allowlist": [{"senderId": "u"}]});
    if let Some(on) = setting {
        policy.put("interimMessages", on);
    }
    let added = world.manager.add(&world.ws, &json!({"kind": "imessage", "botHostId": "target", "botId": "bot_a", "policy": policy})).await.expect("added");
    let event = json!({"conversationId": "u", "sender": {"id": "u"}, "text": "go", "isDirect": true});
    let outcome = world.manager.handle_inbound(added.text("id").expect("an id"), Event::new(event)).await.expect("handled");
    assert_eq!(outcome.decision, "allowed");
    for _ in 0..500 {
        if !link.agents.engine.submits.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    interim(&link.agents, "run-1", "One.");
    polled(&link).await;
    interim(&link.agents, "run-1", "Two.");
    polled(&link).await;
    let working = texts(&world);
    // A line the computer had no time to ask for before the end.
    interim(&link.agents, "run-1", "Three.");
    finish(&link.agents, "run-1", reply).await;
    outcome.pending.expect("a remote turn").await.expect("it ended");
    (working, texts(&world))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_remote_turn_sends_its_lines_live_only_with_the_switch_on() {
    for off in [None, Some(false)] {
        assert_eq!(round_trip(off, false, Some("Final.")).await, (vec![], vec!["Final.".to_owned()]), "the switch at {off:?}");
        assert_eq!(round_trip(off, false, None).await, (vec![], vec!["Three.".to_owned()]), "the switch at {off:?}, only interim text");
    }
    let (working, all) = round_trip(Some(true), false, Some("Final.")).await;
    assert_eq!(working, ["One.", "Two."], "sent while the agent worked");
    assert_eq!(all, ["One.", "Two.", "Three.", "Final."], "each once and in order");
    let (_, all) = round_trip(Some(true), false, None).await;
    assert_eq!(all, ["One.", "Two.", "Three."], "the last line isn't sent again as the reply");
    // A computer that gives no lines: only its reply goes out.
    assert_eq!(round_trip(Some(true), true, Some("Final.")).await, (vec![], vec!["Final.".to_owned()]));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_computer_with_the_channel_says_whether_you_wrote() {
    let link = Arc::new(Linked { agents: Arc::new(World::new()), old: false, polls: Mutex::default() });
    let bridge = Arc::new(PeerRemoteTurns::new(link.clone(), Timing::polling(10)));
    let world = World::with(|ports| ports.remote = Some(bridge));
    world.settle().await;
    let input = json!({"kind": "imessage", "botHostId": "target", "botId": "bot_a", "policy": {"dm": "open", "ownerAccounts": ["me@example.com"]}});
    let added = world.manager.add(&world.ws, &input).await.expect("added");
    let mut ran = Vec::new();
    for sender in ["me@example.com", "sam@example.com"] {
        let event = json!({"conversationId": sender, "sender": {"id": sender}, "text": "go", "isDirect": true, "service": "iMessage"});
        let outcome = world.manager.handle_inbound(added.text("id").expect("an id"), Event::new(event)).await.expect("handled");
        assert_eq!(outcome.decision, "allowed");
        let turn = ran.len();
        for _ in 0..500 {
            if link.agents.engine.submits.lock().len() > turn {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        ran.push(link.agents.engine.submits.lock()[turn].clone());
        finish(&link.agents, &format!("run-{}", turn + 1), Some("Done.")).await;
        outcome.pending.expect("a remote turn").await.expect("it ended");
    }
    assert!(ran[0].owner && ran[0].text.starts_with("[OWNER_CHANNEL_MESSAGE "), "{}", ran[0].text);
    assert!(!ran[1].owner && ran[1].text.starts_with("[UNTRUSTED_CHANNEL_MESSAGE "), "{}", ran[1].text);
}

#[tokio::test]
async fn a_turn_without_the_flag_is_not_yours_even_right_after_one_that_was() {
    let world = World::new();
    // A computer with 0.18.8 or older sends no flag; only `true` itself is one.
    for (at, flag) in [None, Some(json!(true)), None, Some(json!("true"))].into_iter().enumerate() {
        let mut payload = submit(&format!("0123abcd-0123-4567-89ab-0123456789a{at}"), "hello");
        if let Some(flag) = &flag {
            payload.put("owner", flag.clone());
        }
        ask(&world, "channel.submit", &payload).await.expect("accepted");
        let sent = world.engine.submits.lock()[at].clone();
        let mine = flag == Some(json!(true));
        assert_eq!(sent.owner, mine, "turn {at}: {}", sent.text);
        assert_eq!(sent.text.starts_with("[OWNER_CHANNEL_MESSAGE "), mine, "turn {at}: {}", sent.text);
        assert_eq!(sent.chat, world.engine.submits.lock()[0].chat, "one chat");
        finish(&world, &format!("run-{}", at + 1), Some("Done.")).await;
    }
}
