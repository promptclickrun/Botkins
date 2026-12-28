//! The other end of a remote iMessage turn: another of the owner's computers asks this one to run the agent.

mod common;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Value, json};
use bk_channels::{
    Ports, RemotePeer,
    adapter::{Adapter, Capabilities, Delivery, Event, NodeBridge, Outgoing, Place, Secrets, StartContext, Tested},
    inbound::Outcome,
    remote_bridge::{OFFLINE_CODE, PeerHost, PeerRemoteTurns, Peers, Timing},
};
use bk_core::{Begin, Channels, Event as Host, Feature, QUEUES, Turn};
use bk_state::{Bot, Message, Run};
use common::world::{Recording, World, on_disk};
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
    if setting == Some(true) && !old {
        // Each is saved as sent before it goes out, which takes a moment on a busy computer.
        until("the lines went", || world.sent.lock().len() >= 2).await;
    }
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

// ── replies that come after the first ──────────────────────────────────────────────────────────

/// The computer with the channel (`mac`) and the one the agent runs on (`bot`), each with its way to the other.
struct Pair {
    timing: Timing,
    mac: Arc<World>,
    bot: Arc<World>,
    /// From the computer with the channel to the agent's, and back.
    to_bot: Arc<Wire>,
    to_mac: Arc<Wire>,
    connection: String,
    /// How often the typing sign was taken down.
    down: Arc<AtomicUsize>,
}

/// The recording adapter with a typing sign.
struct Typist(Recording, Arc<AtomicUsize>);

#[async_trait]
impl Adapter for Typist {
    fn capabilities(&self) -> Capabilities {
        self.0.capabilities()
    }
    async fn start(&self, ctx: StartContext) -> bk_base::Result<()> {
        self.0.start(ctx).await
    }
    async fn stop(&self) {}
    async fn send(&self, to: &Outgoing) -> bk_base::Result<Delivery> {
        self.0.send(to).await
    }
    fn can_type(&self) -> bool {
        true
    }
    async fn stop_typing(&self, _at: &Place) {
        self.1.fetch_add(1, Ordering::SeqCst);
    }
    async fn test(&self, connection: &Value, secrets: &Secrets, node: Option<&Arc<dyn NodeBridge>>) -> bk_base::Result<Tested> {
        self.0.test(connection, secrets, node).await
    }
}

#[derive(Default)]
struct Wire {
    /// The computer at the other end, and who it sees asking.
    to: Mutex<Option<(Arc<World>, RemotePeer)>>,
    down: AtomicBool,
    /// A status poll has observed the simulated disconnection.
    offline_poll: tokio::sync::Notify,
    /// One end is a version that knows nothing of later replies.
    old: AtomicBool,
    /// How many answers get lost on their way back.
    lose: AtomicUsize,
    /// The word that an answer arrived gets lost on the way.
    deaf: AtomicBool,
    /// The message whose finished answer to a question is slow on its way back.
    slow: Mutex<Option<String>>,
    /// The message that nothing asked about reaches the other computer.
    lost: Mutex<Option<String>>,
    /// The reply whose answer to a question is held on its way back: `holding` is told, and `release` lets it go.
    hold: Mutex<Option<String>>,
    /// The reply that is held on its way out when it is handed over, told and let go the same way.
    stall: Mutex<Option<String>>,
    holding: tokio::sync::Notify,
    release: tokio::sync::Notify,
    /// Every operation that was asked for over this wire.
    asked: Mutex<Vec<String>>,
    /// The text of each reply that was handed over and taken.
    taken: Mutex<Vec<String>>,
}

impl Wire {
    fn handed(&self) -> usize {
        self.count("channel.later")
    }

    fn cancels(&self) -> usize {
        self.count("channel.cancel")
    }

    fn count(&self, wanted: &str) -> usize {
        self.asked.lock().iter().filter(|operation| *operation == wanted).count()
    }
}

/// Who a computer sees when `from` asks it.
fn seen(from: &str, to: &str) -> RemotePeer {
    RemotePeer {
        profile_id: "profile".into(),
        server_id: from.into(),
        server_key: format!("{from}-key"),
        target_id: to.into(),
        target_key: format!("{to}-key"),
        name: from.into(),
        target_name: to.into(),
    }
}

struct End(Arc<Wire>);

fn unreachable_computer() -> bk_base::Error {
    bk_base::Error::coded(OFFLINE_CODE, "The computer is unreachable.")
}

#[async_trait]
impl Peers for End {
    fn available(&self) -> bool {
        true
    }
    fn self_id(&self) -> String {
        String::new()
    }
    async fn hosts(&self, _with_pin: bool) -> bk_base::Result<Vec<PeerHost>> {
        let to = self.0.to.lock().as_ref().map(|(_, peer)| peer.target_id.clone());
        Ok(to.map(|server_id| PeerHost { server_id, name: "Other".into(), pin: None }).into_iter().collect())
    }
    async fn call(&self, _server: &str, operation: &str, mut payload: Value, _pin: Option<&str>) -> bk_base::Result<Value> {
        self.0.asked.lock().push(operation.to_owned());
        let stalled = self.0.stall.lock().take_if(|text| operation == "channel.later" && payload.text("text") == Some(text.as_str()));
        if stalled.is_some() {
            self.0.holding.notify_one();
            self.0.release.notified().await;
        }
        let lost = self.0.lost.lock().as_deref().is_some_and(|id| payload.text("id") == Some(id));
        let down = self.0.down.load(Ordering::SeqCst);
        if down && operation == "channel.status" && !payload.truthy("got") {
            self.0.offline_poll.notify_one();
        }
        if lost || down || (self.0.deaf.load(Ordering::SeqCst) && payload.truthy("got")) {
            return Err(unreachable_computer());
        }
        if self.0.old.load(Ordering::SeqCst)
            && let Some(payload) = payload.as_object_mut()
        {
            payload.remove("later");
        }
        let (world, peer) = self.0.to.lock().clone().expect("a computer at the other end");
        let answer = world.manager.receive_remote_turn(&world.ws, &peer, operation, &payload).await;
        let hold = self.0.hold.lock().as_deref().is_some_and(|reply| answer.as_ref().is_ok_and(|answer| answer.text("reply") == Some(reply)));
        if hold && operation == "channel.status" && !payload.truthy("got") {
            self.0.holding.notify_one();
            self.0.release.notified().await;
        }
        let slow = self.0.slow.lock().as_deref().is_some_and(|id| payload.text("id") == Some(id));
        if slow && operation == "channel.status" && !payload.truthy("got") && answer.as_ref().is_ok_and(|answer| answer.text("status") == Some("done")) {
            tokio::time::sleep(Duration::from_millis(180)).await;
        }
        if operation == "channel.later" && answer.as_ref().is_ok_and(|answer| answer.text("status") == Some("done")) {
            self.0.taken.lock().push(payload.text("text").unwrap_or_default().to_owned());
        }
        if self.0.lose.try_update(Ordering::SeqCst, Ordering::SeqCst, |left| left.checked_sub(1)).is_ok() {
            return Err(unreachable_computer());
        }
        answer
    }
}

/// Pauses short enough for a test.
fn quick() -> Timing {
    Timing { retry_base_ms: 10, max_retry_ms: 40, later_max_ms: 40, ..Timing::polling(10) }
}

/// The ports of a computer that reaches the other one over `wire`.
fn over(wire: &Arc<Wire>, timing: Timing) -> impl FnOnce(&mut Ports) {
    let bridge = Arc::new(PeerRemoteTurns::new(Arc::new(End(wire.clone())), timing));
    move |ports: &mut Ports| ports.remote = Some(bridge)
}

/// Waits until `done` says so, and fails after two seconds.
async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("never: {what}");
}

/// Long enough for anything that would still happen.
async fn a_while() {
    tokio::time::sleep(Duration::from_millis(250)).await;
}

/// Each computer reaches the other through its wire, and the wire holds the computer: unhooked here, so that both are
/// dropped and their temporary folders removed.
impl Drop for Pair {
    fn drop(&mut self) {
        *self.to_bot.to.lock() = None;
        *self.to_mac.to.lock() = None;
    }
}

impl Pair {
    async fn new(policy: Value) -> Self {
        Self::timed(quick(), policy).await
    }

    async fn timed(timing: Timing, policy: Value) -> Self {
        let (to_bot, to_mac) = (Arc::new(Wire::default()), Arc::new(Wire::default()));
        let mac = Arc::new(World::with(over(&to_bot, timing)));
        let bot = Arc::new(World::with(over(&to_mac, timing)));
        *to_bot.to.lock() = Some((bot.clone(), seen("mac", "bot")));
        *to_mac.to.lock() = Some((mac.clone(), seen("bot", "mac")));
        mac.settle().await;
        let down = Arc::new(AtomicUsize::new(0));
        let (sent, count) = (mac.sent.clone(), down.clone());
        mac.manager.register_adapter("imessage", Arc::new(move |_, _| Arc::new(Typist(Recording { sent: sent.clone() }, count.clone()))));
        let mut full = json!({"dm": "open", "allowlist": [{"senderId": "u"}]});
        for (key, value) in policy.as_object().into_iter().flatten() {
            full.put(key, value.clone());
        }
        let input = json!({"kind": "imessage", "botHostId": "bot", "botId": "bot_a", "policy": full});
        let added = mac.manager.add(&mac.ws, &input).await.expect("added");
        let connection = added.text("id").expect("an id").to_owned();
        Self { timing, mac, bot, to_bot, to_mac, connection, down }
    }

    /// A message of `who` on the channel, up to where the agent has it.
    async fn say(&self, who: &str, thread: Option<&str>, text: &str) -> Outcome {
        let before = self.bot.engine.submits.lock().len();
        let mut event = json!({"conversationId": who, "sender": {"id": who}, "text": text, "isDirect": true});
        if let Some(thread) = thread {
            event.put("threadId", thread);
        }
        let outcome = self.mac.manager.handle_inbound(&self.connection, Event::new(event)).await.expect("handled");
        assert_eq!(outcome.decision, "allowed");
        until("the agent has the message", || self.bot.engine.submits.lock().len() > before).await;
        outcome
    }

    /// A message and the agent's first reply to it, sent. Gives the chat of the conversation on the agent's computer.
    async fn exchange(&self, who: &str, thread: Option<&str>, run: &str, reply: &str) -> String {
        let outcome = self.say(who, thread, "go").await;
        let chat = chat_of(&self.bot);
        finish(&self.bot, run, Some(reply)).await;
        outcome.pending.expect("a remote turn").await.expect("it ended");
        chat
    }

    fn sent(&self) -> Vec<String> {
        texts(&self.mac)
    }

    /// Neither computer can reach the other, or both can again.
    fn cut(&self, off: bool) {
        self.to_bot.down.store(off, Ordering::SeqCst);
        self.to_mac.down.store(off, Ordering::SeqCst);
    }

    fn signs_down(&self) -> usize {
        self.down.load(Ordering::SeqCst)
    }

    /// Waits until this many messages went out, and then for any that should not.
    async fn sends(&self, count: usize) -> Vec<String> {
        until("the sends", || self.mac.sent.lock().len() >= count).await;
        a_while().await;
        self.sent()
    }

    /// The computer with the channel stops and starts again.
    async fn restart_mac(&mut self) {
        let dir = self.mac.stopped().await;
        // What a host does after it says that it is closing.
        self.mac.manager.stop_all(&self.mac.ws).await;
        self.mac = Arc::new(World::on(dir, over(&self.to_bot, self.timing)));
        *self.to_mac.to.lock() = Some((self.mac.clone(), seen("bot", "mac")));
    }

    /// The agent's computer stops and starts again.
    async fn restart_bot(&mut self) {
        let dir = self.bot.stopped().await;
        self.bot = Arc::new(World::on(dir, over(&self.to_mac, self.timing)));
        *self.to_bot.to.lock() = Some((self.bot.clone(), seen("mac", "bot")));
    }
}

/// How many replies wait on a computer for another one to take them.
fn waiting(world: &World) -> usize {
    world.ws.read().key("channelLater").as_array().map_or(0, Vec::len)
}

/// The chat of the newest turn a computer was asked for.
fn chat_of(world: &World) -> String {
    world.engine.submits.lock().last().expect("a turn was started").chat.clone()
}

/// The turn the engine starts to tell the agent what a helper of `asked` found. Its message is in no chat.
fn result_turn(world: &World, chat: &str, run: &str, asked: &str) {
    let mut row = Run { id: run.into(), chat_id: chat.into(), time: bk_base::now_ms(), status: "Working".into(), ..Run::default() };
    row.extra.put("reaction", true);
    row.extra.put("childOf", asked);
    world.ws.write().add_run(row);
}

/// A turn of a message no channel sent: typed in Botkins, or a routine's.
fn own_turn(world: &World, chat: &str, run: &str, routine: bool) {
    let mut row = Run { id: run.into(), chat_id: chat.into(), time: bk_base::now_ms(), status: "Working".into(), ..Run::default() };
    if routine {
        row.extra.put("scheduleId", "daily");
    }
    let mut state = world.ws.write();
    state.add_run(row);
    state.chat_mut(chat).expect("the chat").messages.push(Message {
        role: "user".into(),
        text: Some("What did they want?".into()),
        run_id: Some(run.into()),
        client_message_id: Some(bk_base::uuid()),
        ..Message::default()
    });
}

/// What the agent writes in a turn of a chat.
fn says(world: &World, chat: &str, run: &str, text: &str, interim: bool) {
    world.ws.write().chat_mut(chat).expect("the chat").messages.push(Message {
        role: "assistant".into(),
        text: Some(text.into()),
        run_id: Some(run.into()),
        interim: interim.then_some(true),
        ..Message::default()
    });
}

/// A line before a tool call, as the engine tells the channels of it.
fn line(world: &World, chat: &str, run: &str, text: &str) {
    says(world, chat, run, text, true);
    let turn = Turn::new(&world.ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: "bot_a".into(), ..Begin::default() });
    world.manager.interim(&world.ws, &turn);
}

/// The turn is over.
fn ends(world: &World, chat: &str, run: &str, status: &str) {
    world.ws.write().run_mut(run).expect("the run").status = status.into();
    world.ws.tell(Host::Turn { chat: chat.into(), run: run.into() });
}

/// A whole result turn, with its reply.
fn late(world: &World, chat: &str, run: &str, asked: &str, reply: &str) {
    result_turn(world, chat, run, asked);
    says(world, chat, run, reply, false);
    ends(world, chat, run, "Completed");
}

const FIRST: &str = "I'll let you know.";

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_reaches_the_conversation_when_the_agent_is_on_another_computer() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    assert_eq!(pair.sent(), [FIRST]);
    a_while().await;
    assert_eq!(pair.to_mac.asked.lock().len(), 0, "with nothing waiting, nobody is asked anything");

    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    assert_eq!(pair.sends(2).await, [FIRST, "Here it is."]);
    // A helper that the result's turn started, and its result.
    late(&pair.bot, &chat, "late-2", "late-1", "And the rest.");
    assert_eq!(pair.sends(3).await, [FIRST, "Here it is.", "And the rest."]);
    assert_eq!((waiting(&pair.bot), pair.to_mac.handed()), (0, 2), "each was handed over once");
    let log = pair.mac.manager.logs(&pair.mac.ws, &json!(pair.connection), &json!({})).expect("the activity");
    let replies = log.as_array().into_iter().flatten().filter(|entry| entry.text("decision") == Some("reply_sent")).count();
    assert_eq!(replies, 3, "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_goes_to_the_conversation_and_thread_that_asked() {
    let pair = Pair::new(json!({})).await;
    let first = pair.exchange("u", Some("t1"), "run-1", "One.").await;
    let second = pair.exchange("v", None, "run-2", "Two.").await;
    let third = pair.exchange("u", Some("t2"), "run-3", "Three.").await;
    for (at, (chat, asked)) in [(&second, "run-2"), (&third, "run-3"), (&first, "run-1")].into_iter().enumerate() {
        late(&pair.bot, chat, &format!("late-{at}"), asked, &format!("Result of {asked}."));
        pair.sends(4 + at).await;
    }
    let went: Vec<Value> = pair.mac.sent.lock()[3..].to_vec();
    assert_eq!(
        went,
        [
            json!({"conversationId": "v", "text": "Result of run-2."}),
            json!({"conversationId": "u", "threadId": "t2", "text": "Result of run-3."}),
            json!({"conversationId": "u", "threadId": "t1", "text": "Result of run-1."}),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_never_goes_out_before_the_first_reply() {
    let pair = Pair::new(json!({})).await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    // The computer with the channel can't ask for the first reply yet, and the result is there already.
    pair.to_bot.down.store(true, Ordering::SeqCst);
    finish(&pair.bot, "run-1", Some(FIRST)).await;
    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    until("it was offered", || pair.to_mac.handed() > 1).await;
    assert!(pair.sent().is_empty());
    pair.to_bot.down.store(false, Ordering::SeqCst);
    outcome.pending.expect("a remote turn").await.expect("it ended");
    assert_eq!(pair.sends(2).await, [FIRST, "Here it is."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_that_is_not_taken_yet_holds_back_its_own_conversation_alone() {
    let pair = Pair::new(json!({})).await;
    let other = pair.exchange("v", None, "run-1", "One.").await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    // The first reply to "u" can't be asked for yet, so its late result has to wait.
    pair.to_bot.down.store(true, Ordering::SeqCst);
    finish(&pair.bot, "run-2", Some("Two.")).await;
    late(&pair.bot, &chat, "late-1", "run-2", "More for u.");
    // The first reply isn't known to have arrived, so it is kept ahead of the result.
    until("they are kept", || waiting(&pair.bot) == 2).await;
    late(&pair.bot, &other, "late-2", "run-1", "More for v.");
    assert_eq!(pair.sends(2).await, ["One.", "More for v."]);
    pair.to_bot.down.store(false, Ordering::SeqCst);
    outcome.pending.expect("a remote turn").await.expect("it ended");
    assert_eq!(pair.sends(4).await, ["One.", "More for v.", "Two.", "More for u."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_waits_for_a_computer_that_is_away_and_arrives_once() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    pair.to_mac.down.store(true, Ordering::SeqCst);
    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    // A chat's turns end one after another.
    until("it is kept", || waiting(&pair.bot) == 1).await;
    late(&pair.bot, &chat, "late-2", "run-1", "And this.");
    until("it was tried again", || pair.to_mac.handed() > 2).await;
    assert_eq!((pair.sent().len(), waiting(&pair.bot)), (1, 2));
    pair.to_mac.down.store(false, Ordering::SeqCst);
    assert_eq!(pair.sends(3).await, [FIRST, "Here it is.", "And this."], "in order");

    // The other computer takes one and its answer is lost, then the turn is told as over again.
    pair.to_mac.lose.store(2, Ordering::SeqCst);
    late(&pair.bot, &chat, "late-3", "run-1", "Last.");
    until("it was taken", || waiting(&pair.bot) == 0).await;
    pair.bot.ws.tell(Host::Turn { chat, run: "late-3".into() });
    assert_eq!(pair.sends(4).await, [FIRST, "Here it is.", "And this.", "Last."]);
    let asked = pair.to_mac.handed();
    a_while().await;
    assert_eq!(pair.to_mac.handed(), asked, "nothing waits, so nothing more is asked");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_that_waits_survives_a_restart_of_either_computer() {
    for who in ["the agent's", "the channel's", "both"] {
        let mut pair = Pair::new(json!({})).await;
        let chat = pair.exchange("u", None, "run-1", FIRST).await;
        pair.to_mac.down.store(true, Ordering::SeqCst);
        late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
        until("it is kept", || waiting(&pair.bot) == 1).await;
        if who != "the channel's" {
            pair.restart_bot().await;
        }
        if who != "the agent's" {
            pair.restart_mac().await;
        }
        pair.to_mac.down.store(false, Ordering::SeqCst);
        until("it went", || pair.sent().iter().any(|text| text == "Here it is.")).await;
        until("it is off the list", || waiting(&pair.bot) == 0).await;
        assert_eq!(pair.sent().iter().filter(|text| *text == "Here it is.").count(), 1, "{who}");
        // A turn after the restart is told of the same way.
        late(&pair.bot, &chat, "late-2", "run-1", "More.");
        until("it went", || pair.sent().iter().any(|text| text == "More.")).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_taken_before_a_restart_is_not_sent_again_after_it() {
    let mut pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    // The answers get lost until the computer with the channel has started again.
    pair.to_mac.lose.store(usize::MAX, Ordering::SeqCst);
    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    assert_eq!(pair.sends(2).await, [FIRST, "Here it is."]);
    pair.restart_mac().await;
    pair.to_mac.lose.store(0, Ordering::SeqCst);
    until("it is off the list", || waiting(&pair.bot) == 0).await;
    a_while().await;
    assert!(pair.sent().is_empty(), "{:?}", pair.sent());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_reply_that_a_restart_of_the_agent_cut_off_arrives_when_the_turn_goes_on() {
    let mut pair = Pair::new(json!({"interimMessages": true})).await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    line(&pair.bot, &chat, "run-1", "One.");
    until("the line went", || pair.sent() == ["One."]).await;
    pair.restart_bot().await;
    // The computer that asked goes on asking, or heard the other one close and is handed the rest.
    line(&pair.bot, &chat, "run-1", "Two.");
    says(&pair.bot, &chat, "run-1", "Final.", false);
    ends(&pair.bot, &chat, "run-1", "Completed");
    assert_eq!(pair.sends(3).await, ["One.", "Two.", "Final."], "what went before the restart isn't sent again");
    outcome.pending.expect("a remote turn").await.expect("it ended");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_follows_the_interim_setting_and_is_split_and_scrubbed() {
    let pair = Pair::new(json!({"interimMessages": true})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    result_turn(&pair.bot, &chat, "late-1", "run-1");
    line(&pair.bot, &chat, "late-1", "Looking.");
    assert_eq!(pair.sends(2).await, [FIRST, "Looking."], "while the agent still works");
    says(&pair.bot, &chat, "late-1", "Found.", false);
    ends(&pair.bot, &chat, "late-1", "Completed");
    assert_eq!(pair.sends(3).await, [FIRST, "Looking.", "Found."]);

    // Switched off on the computer with the channel, which the agent's computer hasn't heard of yet.
    pair.mac.manager.set_policy(&pair.mac.ws, &json!(pair.connection), &json!({"interimMessages": false})).expect("changed");
    result_turn(&pair.bot, &chat, "late-2", "run-1");
    line(&pair.bot, &chat, "late-2", "Looking again.");
    says(&pair.bot, &chat, "late-2", &"word ".repeat(60), false);
    ends(&pair.bot, &chat, "late-2", "Completed");
    let all = pair.sends(5).await;
    assert_eq!(all.len(), 5, "the reply in two parts and no line: {all:?}");
    assert!(all[3..].iter().all(|part| part.len() <= 200 && part.contains("word")), "{all:?}");

    // A credential of one of its channels, which only the computer with the channel knows.
    let input = json!({"kind": "telegram", "botId": "bot_a", "secrets": {"botToken": "tg-secret-token-123"}, "policy": {"dm": "open"}});
    pair.mac.manager.add(&pair.mac.ws, &input).await.expect("added");
    late(&pair.bot, &chat, "late-3", "run-1", "The key is tg-secret-token-123.");
    assert_eq!(pair.sends(6).await[5], "The key is [REDACTED].");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_without_interim_messages_is_its_final_reply_alone() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    for (run, reply, expected) in [("late-1", Some("Found."), "Found."), ("late-2", None, "Still looking.")] {
        result_turn(&pair.bot, &chat, run, "run-1");
        line(&pair.bot, &chat, run, "Looking.");
        line(&pair.bot, &chat, run, "Still looking.");
        if let Some(reply) = reply {
            says(&pair.bot, &chat, run, reply, false);
        }
        let count = pair.sent().len() + 1;
        ends(&pair.bot, &chat, run, "Completed");
        assert_eq!(pair.sends(count).await.last().map(String::as_str), Some(expected));
        assert_eq!(pair.sent().len(), count);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_what_goes_on_with_a_channel_message_is_handed_over() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    // Typed in Botkins, a routine, and the results of helpers those started.
    for (run, routine) in [("typed", false), ("routine", true)] {
        own_turn(&pair.bot, &chat, run, routine);
        says(&pair.bot, &chat, run, "Only for you.", false);
        ends(&pair.bot, &chat, run, "Completed");
        late(&pair.bot, &chat, &format!("{run}-result"), run, "Also only for you.");
    }
    // What the person wrote to a helper themself.
    result_turn(&pair.bot, &chat, "follow", "run-1");
    pair.bot.ws.write().run_mut("follow").expect("the run").extra.put("childFollowUp", true);
    says(&pair.bot, &chat, "follow", "Answer to your question.", false);
    ends(&pair.bot, &chat, "follow", "Completed");
    // A result that was stopped, and one with nothing to say.
    result_turn(&pair.bot, &chat, "stopped", "run-1");
    says(&pair.bot, &chat, "stopped", "Half of it", false);
    ends(&pair.bot, &chat, "stopped", "Stopped");
    result_turn(&pair.bot, &chat, "silent", "run-1");
    pair.bot.ws.write().run_mut("silent").expect("the run").extra.put("silent", true);
    ends(&pair.bot, &chat, "silent", "Completed");
    a_while().await;
    assert_eq!((pair.sent(), pair.to_mac.handed(), waiting(&pair.bot)), (vec![FIRST.to_owned()], 0, 0));

    // A channel message sent again by hand goes by the conversation, though it has no ID of its own any more.
    let again = pair.bot.ws.read().chat(&chat).and_then(|held| held.messages.get(0)).expect("the message").words().to_owned();
    own_turn(&pair.bot, &chat, "again", false);
    {
        let mut state = pair.bot.ws.write();
        let messages = &mut state.chat_mut(&chat).expect("the chat").messages;
        let last = messages.len() - 1;
        let message = messages.get_mut(last).expect("the message");
        message.text = Some(again);
        message.client_message_id = None;
    }
    says(&pair.bot, &chat, "again", "Once more.", false);
    ends(&pair.bot, &chat, "again", "Completed");
    assert_eq!(pair.sends(2).await, [FIRST, "Once more."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_result_turn_never_answers_a_message_that_waits_behind_it() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    result_turn(&pair.bot, &chat, "late-1", "run-1");
    let outcome = pair.say("u", None, "and another thing").await;
    says(&pair.bot, &chat, "late-1", "Here it is.", false);
    ends(&pair.bot, &chat, "late-1", "Completed");
    assert_eq!(pair.sends(2).await, [FIRST, "Here it is."]);
    finish(&pair.bot, "run-2", Some("Second.")).await;
    outcome.pending.expect("a remote turn").await.expect("it ended");
    assert_eq!(pair.sends(3).await, [FIRST, "Here it is.", "Second."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_the_computer_with_the_channel_gave_up_is_not_answered_later() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    let outcome = pair.say("u", None, "and another thing").await;
    // Pausing gives up what the computer with the channel waits for.
    pair.mac.manager.pause(&pair.mac.ws, &json!(pair.connection)).await.expect("paused");
    outcome.pending.expect("a remote turn").await.expect("it ended");
    pair.mac.manager.resume(&pair.mac.ws, &json!(pair.connection)).await.expect("resumed");
    says(&pair.bot, &chat, "run-2", "Too late.", false);
    ends(&pair.bot, &chat, "run-2", "Completed");
    a_while().await;
    assert_eq!((pair.sent(), pair.to_mac.handed()), (vec![FIRST.to_owned()], 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paused_removed_or_rebound_channel_gets_no_late_result() {
    for what in ["paused", "removed", "rebound to another bot"] {
        let pair = Pair::new(json!({})).await;
        let chat = pair.exchange("u", None, "run-1", FIRST).await;
        let (ws, id) = (&pair.mac.ws, json!(pair.connection));
        match what {
            "paused" => drop(pair.mac.manager.pause(ws, &id).await.expect("paused")),
            "removed" => drop(pair.mac.manager.remove(ws, &id).await.expect("removed")),
            _ => drop(pair.mac.manager.bind(ws, &id, &json!("bot_b"), &json!("bot")).await.expect("bound")),
        }
        late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
        until("it was refused", || pair.to_mac.handed() == 1 && waiting(&pair.bot) == 0).await;
        if what == "paused" {
            pair.mac.manager.resume(ws, &id).await.expect("resumed");
        }
        a_while().await;
        assert_eq!((pair.sent(), pair.to_mac.handed()), (vec![FIRST.to_owned()], 1), "{what}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_agents_computer_cannot_write_to_who_never_wrote() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    let turn = pair.bot.ws.read().chat(&chat).and_then(|held| held.extra.at("channel").text("later").map(str::to_owned)).expect("the turn");
    let offer = |from: &str, id: &str, turn: &str| {
        let (mac, peer) = (pair.mac.clone(), seen(from, "mac"));
        // A destination of its own choosing is not looked at.
        let payload = json!({"id": id, "turn": turn, "text": "Hi.", "conversationId": "stranger"});
        async move { mac.manager.receive_remote_turn(&mac.ws, &peer, "channel.later", &payload).await.expect("an answer") }
    };
    let other = "11111111-2222-4333-8444-555555555555";
    assert_eq!(offer("bot", ID, other).await, json!({"status": "refused"}), "a turn that was never given out");
    assert_eq!(offer("someone-else", ID, &turn).await, json!({"status": "refused"}), "another computer's turn");
    assert_eq!(pair.sent(), [FIRST]);
    assert_eq!(offer("bot", ID, &turn).await, json!({"status": "done"}));
    assert_eq!(offer("bot", ID, &turn).await, json!({"status": "done"}));
    assert_eq!(pair.sends(2).await, [FIRST, "Hi."]);
    assert_eq!(pair.mac.sent.lock()[1].text("conversationId"), Some("u"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_on_an_older_version_at_either_end_works_as_before() {
    // One that never says it takes later replies, and one that drops the word it doesn't know: the agent's computer
    // hears nothing of it either way.
    let pair = Pair::new(json!({})).await;
    pair.to_bot.old.store(true, Ordering::SeqCst);
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    a_while().await;
    assert_eq!((pair.sent(), pair.to_mac.handed(), waiting(&pair.bot)), (vec![FIRST.to_owned()], 0, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn replies_do_not_wait_for_ever_nor_without_end() {
    let pair = Pair::new(json!({})).await;
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    pair.to_mac.down.store(true, Ordering::SeqCst);
    for at in 0..103 {
        late(&pair.bot, &chat, &format!("late-{at}"), "run-1", &format!("Result {at}."));
        until("it is kept", || pair.bot.ws.read().run(&format!("late-{at}")).is_some_and(|run| run.extra.truthy("channelSent"))).await;
    }
    assert_eq!(waiting(&pair.bot), 100, "the oldest go first");
    {
        let mut state = pair.bot.ws.write();
        for held in state.key_mut("channelLater").as_array_mut().expect("the list").iter_mut().take(99) {
            held.put("at", bk_base::now_ms() - 4 * 24 * 60 * 60_000_i64);
        }
    }
    // A try that was under way when they were aged ends while the computer is still away.
    a_while().await;
    pair.to_mac.down.store(false, Ordering::SeqCst);
    assert_eq!(pair.sends(2).await, [FIRST, "Result 102."], "the ones that waited too long are dropped");
    assert_eq!(waiting(&pair.bot), 0);
}

// ── an answer that was ready when the agent's computer restarted ───────────────────────────────

/// Waits until a turn's answer is taken in.
async fn answered(world: &World, run: &str) {
    until("the answer is taken in", || world.ws.read().run(run).is_some_and(|held| held.extra.truthy("channelSent"))).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_was_ready_when_the_agent_restarted_arrives_once_and_in_order() {
    // The computer with the channel is still asking when the other one is back, or has stopped by then.
    for still_asking in [true, false] {
        let timing = Timing { offline_ms: if still_asking { 60_000 } else { 100 }, ..quick() };
        let mut pair = Pair::timed(timing, json!({"interimMessages": true})).await;
        let outcome = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        pair.cut(true);
        line(&pair.bot, &chat, "run-1", "One.");
        says(&pair.bot, &chat, "run-1", FIRST, false);
        ends(&pair.bot, &chat, "run-1", "Completed");
        answered(&pair.bot, "run-1").await;
        let mut pending = outcome.pending;
        if !still_asking {
            pending.take().expect("a remote turn").await.expect("it gave up");
        }
        pair.restart_bot().await;
        pair.cut(false);
        // A result that comes after the restart goes after what was ready before it.
        late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
        assert_eq!(pair.sends(3).await, ["One.", FIRST, "Here it is."], "still asking: {still_asking}");
        if let Some(pending) = pending {
            pending.await.expect("it ended");
        }
        until("nothing waits", || waiting(&pair.bot) == 0).await;
        // Once more, to find nothing left of it.
        pair.restart_bot().await;
        a_while().await;
        assert_eq!((pair.sent().len(), waiting(&pair.bot)), (3, 0), "still asking: {still_asking}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_arrived_is_not_sent_again_after_the_agent_restarted() {
    // The agent's computer hears that it arrived, or that word is lost.
    for heard in [true, false] {
        let mut pair = Pair::new(json!({})).await;
        pair.to_bot.deaf.store(!heard, Ordering::SeqCst);
        pair.exchange("u", None, "run-1", FIRST).await;
        pair.restart_bot().await;
        if !heard {
            until("it was offered", || pair.to_mac.handed() == 1).await;
        }
        until("nothing waits", || waiting(&pair.bot) == 0).await;
        a_while().await;
        assert_eq!((pair.sent(), pair.to_mac.handed()), (vec![FIRST.to_owned()], usize::from(!heard)), "heard: {heard}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_was_stopped_or_given_up_is_not_answered_after_the_agent_restarted() {
    for what in ["stopped", "given up", "cancelled when it was ready", "chat deleted"] {
        let mut pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({})).await;
        let outcome = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        pair.cut(true);
        // A poll already past the wire's connectivity check could still
        // deliver the answer. Establish the partition before completing it.
        tokio::time::timeout(Duration::from_secs(3), pair.to_bot.offline_poll.notified()).await.expect("the caller lost contact");
        if what == "given up" {
            // The cancel doesn't get there.
            pair.mac.manager.pause(&pair.mac.ws, &json!(pair.connection)).await.expect("paused");
            pair.mac.manager.resume(&pair.mac.ws, &json!(pair.connection)).await.expect("resumed");
        }
        says(&pair.bot, &chat, "run-1", FIRST, false);
        ends(&pair.bot, &chat, "run-1", if what == "stopped" { "Stopped" } else { "Completed" });
        if what != "stopped" {
            answered(&pair.bot, "run-1").await;
        }
        if what == "cancelled when it was ready" {
            let turn = pair.bot.ws.read().chat(&chat).and_then(|held| held.extra.at("channel").text("later").map(str::to_owned)).expect("the turn");
            let cancel = json!({"id": turn});
            pair.bot.manager.receive_remote_turn(&pair.bot.ws, &seen("mac", "bot"), "channel.cancel", &cancel).await.expect("cancelled");
        }
        if what == "chat deleted" {
            let mut state = pair.bot.ws.write();
            Feature::chats_go(&*pair.bot.manager, &pair.bot.ws, &mut state, std::slice::from_ref(&chat));
            state.remove_chat(&chat);
        }
        pair.restart_bot().await;
        pair.cut(false);
        outcome.pending.expect("a remote turn").await.expect("it ended");
        until("nothing waits", || waiting(&pair.bot) == 0).await;
        a_while().await;
        // Only the computer with the channel knows of the one that it gave up, so that one is offered and refused.
        assert_eq!((pair.sent(), pair.to_mac.handed() > 0), (vec![], what == "given up"), "{what}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_that_were_ready_keep_their_order_over_a_restart_of_the_agent() {
    let mut pair = Pair::timed(soon(), json!({})).await;
    let first = pair.say("u", None, "go").await;
    let second = pair.say("u", None, "and then").await;
    pair.cut(true);
    for outcome in [first, second] {
        outcome.pending.expect("a remote turn").await.expect("it gave up");
    }
    for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
        finish(&pair.bot, run, Some(reply)).await;
        answered(&pair.bot, run).await;
    }
    pair.restart_bot().await;
    pair.cut(false);
    assert_eq!(pair.sends(2).await, ["One.", "Two."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_whose_turn_was_saved_as_over_but_never_heard_of_arrives_after_a_restart() {
    let mut pair = Pair::timed(soon(), json!({})).await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    pair.cut(true);
    outcome.pending.expect("a remote turn").await.expect("it gave up");
    // The reply and the end of the run are saved, and the computer stops before anything hears that the turn is over.
    says(&pair.bot, &chat, "run-1", FIRST, false);
    pair.bot.ws.write().run_mut("run-1").expect("the run").status = "Completed".into();
    pair.restart_bot().await;
    pair.cut(false);
    assert_eq!(pair.sends(1).await, [FIRST]);
    until("nothing waits", || waiting(&pair.bot) == 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_result_goes_after_every_earlier_answer_of_its_conversation_across_a_restart() {
    let mut pair = Pair::timed(Timing { offline_ms: 100, quiet_ms: 60_000, ..quick() }, json!({})).await;
    let first = pair.say("u", None, "go").await;
    let second = pair.say("u", None, "and then").await;
    let chat = chat_of(&pair.bot);
    pair.cut(true);
    for outcome in [first, second] {
        outcome.pending.expect("a remote turn").await.expect("it gave up");
    }
    for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
        finish(&pair.bot, run, Some(reply)).await;
        answered(&pair.bot, run).await;
    }
    late(&pair.bot, &chat, "late-2", "run-2", "More for two.");
    answered(&pair.bot, "late-2").await;
    pair.restart_bot().await;
    pair.cut(false);
    assert_eq!(pair.sends(3).await, ["One.", "Two.", "More for two."]);
}

#[tokio::test]
async fn an_answer_nobody_has_taken_stays_the_answer_of_its_message_over_every_restart() {
    // Heard of as over before the first restart, only saved as over, or still at work.
    for how in ["heard", "only saved", "working"] {
        let mut world = World::new();
        let mut payload = submit(ID, "hello");
        payload.put("later", true);
        payload.put("handOver", true);
        ask(&world, "channel.submit", &payload).await.expect("accepted");
        match how {
            "heard" => finish(&world, "run-1", Some(FIRST)).await,
            "only saved" => {
                write(&world, "run-1", FIRST, false);
                world.ws.write().run_mut("run-1").expect("the run").status = "Completed".into();
            }
            _ => {}
        }
        let over = how != "working";
        for _ in 0..2 {
            world = World::on(world.stopped().await, |_| {});
            for operation in ["channel.status", "channel.submit"] {
                let seen = ask(&world, operation, &payload).await.expect("known");
                assert_eq!(seen.text("status"), Some(if over { "done" } else { "working" }), "{how}: {operation}");
                assert_eq!(seen.text("reply"), over.then_some(FIRST), "{how}: {operation}");
            }
            assert!(world.engine.submits.lock().is_empty(), "{how}: no second turn");
            assert_eq!(waiting(&world), usize::from(over), "{how}");
        }
    }
}

#[tokio::test]
async fn a_cancelled_unclaimed_answer_stays_silent_before_and_after_restart() {
    let world = World::new();
    let mut payload = submit_with(Some(json!(true)));
    payload.put("later", true);
    payload.put("handOver", true);
    ask(&world, "channel.submit", &payload).await.expect("accepted");
    interim(&world, "run-1", "Checking.");
    finish(&world, "run-1", Some(FIRST)).await;
    answered(&world, "run-1").await;
    let id = json!({"id":ID});
    let ready = ask(&world, "channel.status", &id).await.unwrap();
    assert_eq!(ready["reply"], FIRST);
    assert_eq!(ready["lines"], json!(["Checking."]));
    assert_eq!(ready["handOver"], true);
    assert_eq!(ask(&world, "channel.cancel", &id).await.unwrap(), json!({"status":"cancelled"}));

    async fn silent(world: &World, payload: &Value) {
        for operation in ["channel.status", "channel.submit"] {
            let result = ask(world, operation, payload).await.unwrap();
            assert_eq!(result["status"], "cancelled", "{operation}: {result}");
            for key in ["reply", "lines", "handOver"] {
                assert!(result.get(key).is_none(), "{operation}: {result}");
            }
        }
        assert_eq!(waiting(world), 0);
    }
    silent(&world, &payload).await;
    assert_eq!(world.engine.submits.lock().len(), 1);
    let again = World::on(world.stopped().await, |_| {});
    silent(&again, &payload).await;
    assert!(again.engine.submits.lock().is_empty());
}

#[tokio::test]
async fn a_message_sent_again_after_a_restart_gets_the_saved_answer_and_no_second_turn() {
    let world = World::new();
    let mut payload = submit(ID, "hello");
    payload.put("later", true);
    payload.put("handOver", true);
    ask(&world, "channel.submit", &payload).await.expect("accepted");
    finish(&world, "run-1", Some(FIRST)).await;
    let dir = world.stopped().await;
    let again = World::on(dir, |_| {});
    let answer = json!({"status": "done", "reply": FIRST, "turnId": "run-1", "handOver": true});
    assert_eq!(ask(&again, "channel.submit", &payload).await, Ok(answer.clone()));
    assert_eq!(ask(&again, "channel.status", &json!({"id": ID})).await, Ok(answer));
    assert!(again.engine.submits.lock().is_empty());
}

/// The ID that the computer with the channel gave the `n`th message the agent has.
fn message_of(world: &World, n: usize) -> String {
    world.engine.submits.lock()[n].options.get("clientMessageId").and_then(Value::as_str).expect("an ID").to_owned()
}

/// Saves a run as ended without anything hearing of it.
fn saved_as(world: &World, run: &str, status: &str) {
    world.ws.write().run_mut(run).expect("the run").status = status.into();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_result_saved_as_over_but_never_heard_of_arrives_once_after_a_restart() {
    // The first reply had arrived, or still waits to.
    for arrived in [true, false] {
        let mut pair = Pair::timed(soon(), json!({})).await;
        let outcome = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        if !arrived {
            pair.cut(true);
        }
        finish(&pair.bot, "run-1", Some(FIRST)).await;
        if arrived {
            outcome.pending.expect("a remote turn").await.expect("it ended");
            pair.cut(true);
        } else {
            answered(&pair.bot, "run-1").await;
        }
        result_turn(&pair.bot, &chat, "late-1", "run-1");
        says(&pair.bot, &chat, "late-1", "More.", false);
        saved_as(&pair.bot, "late-1", "Completed");
        pair.restart_bot().await;
        pair.cut(false);
        assert_eq!(pair.sends(2).await, [FIRST, "More."], "arrived: {arrived}");
        pair.restart_bot().await;
        a_while().await;
        assert_eq!((pair.sent().len(), waiting(&pair.bot)), (2, 0), "arrived: {arrived}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_result_that_did_not_end_well_or_was_given_up_is_not_taken_up_after_a_restart() {
    for how in ["stopped", "failed", "cut off", "silent", "cancelled", "chat deleted"] {
        let mut pair = Pair::new(json!({})).await;
        let chat = pair.exchange("u", None, "run-1", FIRST).await;
        let turn = message_of(&pair.bot, 0);
        pair.cut(true);
        result_turn(&pair.bot, &chat, "late-1", "run-1");
        says(&pair.bot, &chat, "late-1", "More.", false);
        match how {
            "stopped" => saved_as(&pair.bot, "late-1", "Stopped"),
            "failed" => saved_as(&pair.bot, "late-1", "Needs you"),
            "cut off" => saved_as(&pair.bot, "late-1", "Interrupted"),
            _ => saved_as(&pair.bot, "late-1", "Completed"),
        }
        if how == "silent" {
            pair.bot.ws.write().run_mut("late-1").expect("the run").extra.put("silent", true);
        }
        if how == "cancelled" {
            let cancel = json!({"id": turn});
            pair.bot.manager.receive_remote_turn(&pair.bot.ws, &seen("mac", "bot"), "channel.cancel", &cancel).await.expect("cancelled");
        }
        if how == "chat deleted" {
            let mut state = pair.bot.ws.write();
            Feature::chats_go(&*pair.bot.manager, &pair.bot.ws, &mut state, std::slice::from_ref(&chat));
            state.remove_chat(&chat);
        }
        pair.restart_bot().await;
        pair.cut(false);
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot), pair.to_mac.handed()), (vec![FIRST.to_owned()], 0, 0), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_asked_for_after_a_restart_arrive_in_the_order_of_their_messages() {
    let mut pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({})).await;
    let first = pair.say("u", None, "go").await;
    let second = pair.say("u", None, "and then").await;
    let chat = chat_of(&pair.bot);
    let one = message_of(&pair.bot, 0);
    pair.cut(true);
    for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
        finish(&pair.bot, run, Some(reply)).await;
        answered(&pair.bot, run).await;
    }
    late(&pair.bot, &chat, "late-1", "run-1", "More for one.");
    answered(&pair.bot, "late-1").await;
    pair.restart_bot().await;
    assert_eq!(waiting(&pair.bot), 3);
    // Both are still asked after, and the first one's answer is slow to come.
    *pair.to_bot.slow.lock() = Some(one);
    pair.cut(false);
    for outcome in [first, second] {
        outcome.pending.expect("a remote turn").await.expect("it ended");
    }
    // Saying that the first arrived keeps the result that waits behind the second.
    assert_eq!(pair.sends(3).await, ["One.", "Two.", "More for one."]);
    until("nothing waits", || waiting(&pair.bot) == 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_waits_for_an_earlier_one_that_is_handed_over_and_holds_no_other_conversation() {
    let pair = Pair::timed(Timing { offline_ms: 100, quiet_ms: 600, ..quick() }, json!({})).await;
    let first = pair.say("u", None, "go").await;
    let second = pair.say("u", None, "and then").await;
    let chat = chat_of(&pair.bot);
    // The computer with the channel stops asking after the first, and goes on asking after the second.
    *pair.to_bot.lost.lock() = Some(message_of(&pair.bot, 0));
    first.pending.expect("a remote turn").await.expect("it gave up");
    for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
        says(&pair.bot, &chat, run, reply, false);
        ends(&pair.bot, &chat, run, "Completed");
        answered(&pair.bot, run).await;
    }
    let other = pair.say("v", None, "hello").await;
    finish(&pair.bot, "run-3", Some("Other.")).await;
    other.pending.expect("a remote turn").await.expect("it ended");
    second.pending.expect("a remote turn").await.expect("it ended");
    let sent = pair.sends(3).await;
    let ours: Vec<&str> = sent.iter().map(String::as_str).filter(|text| *text != "Other.").collect();
    assert_eq!((ours, sent.len()), (vec!["One.", "Two."], 3), "{sent:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn no_line_of_a_stopped_turn_goes_out_after_the_stop() {
    // The line is still with the turn, or on the list already, or the computer stops before hearing of the stop.
    for how in ["asked for", "listed", "listed, never heard"] {
        let timing = if how == "asked for" { Timing { offline_ms: 60_000, quiet_ms: 60_000, ..quick() } } else { soon() };
        let mut pair = Pair::timed(timing, json!({"interimMessages": true})).await;
        let outcome = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        pair.cut(true);
        line(&pair.bot, &chat, "run-1", "Partial.");
        if how != "asked for" {
            until("the line is listed", || waiting(&pair.bot) == 1).await;
        }
        if how == "listed, never heard" {
            saved_as(&pair.bot, "run-1", "Stopped");
        } else {
            ends(&pair.bot, &chat, "run-1", "Stopped");
            answered(&pair.bot, "run-1").await;
            assert_eq!(waiting(&pair.bot), 0, "{how}");
        }
        pair.restart_bot().await;
        pair.cut(false);
        if how == "asked for" {
            outcome.pending.expect("a remote turn").await.expect("it ended");
        }
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot)), (vec![], 0), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn no_line_of_a_stopped_result_turn_goes_out_after_the_stop() {
    for heard in [true, false] {
        let mut pair = Pair::new(json!({"interimMessages": true})).await;
        let chat = pair.exchange("u", None, "run-1", FIRST).await;
        pair.cut(true);
        result_turn(&pair.bot, &chat, "late-1", "run-1");
        line(&pair.bot, &chat, "late-1", "Looking.");
        assert_eq!(waiting(&pair.bot), 1);
        if heard {
            ends(&pair.bot, &chat, "late-1", "Stopped");
            until("it is off the list", || waiting(&pair.bot) == 0).await;
        } else {
            saved_as(&pair.bot, "late-1", "Stopped");
        }
        pair.restart_bot().await;
        pair.cut(false);
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot)), (vec![FIRST.to_owned()], 0), "heard: {heard}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_given_up_after_a_restart_sends_nothing_and_holds_nothing_back() {
    let mut pair = Pair::timed(soon(), json!({})).await;
    let first = pair.say("u", None, "go").await;
    let second = pair.say("u", None, "and then").await;
    let chat = chat_of(&pair.bot);
    let one = message_of(&pair.bot, 0);
    pair.cut(true);
    for outcome in [first, second] {
        outcome.pending.expect("a remote turn").await.expect("it gave up");
    }
    for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
        finish(&pair.bot, run, Some(reply)).await;
        answered(&pair.bot, run).await;
    }
    late(&pair.bot, &chat, "late-1", "run-1", "More for one.");
    answered(&pair.bot, "late-1").await;
    pair.restart_bot().await;
    assert_eq!(waiting(&pair.bot), 3);
    let cancel = json!({"id": one});
    pair.bot.manager.receive_remote_turn(&pair.bot.ws, &seen("mac", "bot"), "channel.cancel", &cancel).await.expect("cancelled");
    assert_eq!(waiting(&pair.bot), 1);
    pair.restart_bot().await;
    pair.cut(false);
    assert_eq!(pair.sends(1).await, ["Two."]);
    until("nothing waits", || waiting(&pair.bot) == 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_while_a_message_is_taken_in_leaves_it_known_or_free_to_be_sent_again() {
    for (how, owner) in ["not yet taken in", "just taken in", "refused"].into_iter().flat_map(|how| [(how, false), (how, true)]) {
        let world = World::new();
        let left = Arc::new(Mutex::new(None));
        let keep = left.clone();
        let hook = Box::new(move |ws: &Arc<bk_core::Workspace>| *keep.lock() = Some(on_disk(ws)));
        match how {
            "not yet taken in" => *world.engine.before.lock() = Some(hook),
            "just taken in" => *world.engine.after.lock() = Some(hook),
            _ => *world.engine.refuse.lock() = Some("Not now.".into()),
        }
        let mut payload = submit(ID, "hello");
        payload.put("later", true);
        payload.put("handOver", true);
        payload.put("owner", owner);
        ask(&world, "channel.submit", &payload).await.expect("answered");
        let cut_off = left.lock().take();
        let dir = match cut_off {
            Some(dir) => {
                world.ws.closing().cancel();
                dir
            }
            None => world.stopped().await,
        };
        let again = World::on(dir, |_| {});
        let seen = ask(&again, "channel.submit", &payload).await.expect("accepted");
        assert_eq!(seen.text("status"), Some("working"), "{how}");
        assert_eq!(again.engine.submits.lock().len(), usize::from(how != "just taken in"), "{how}");
        let chat = again.ws.read().chats()[0].id.clone();
        says(&again, &chat, "run-1", FIRST, false);
        ends(&again, &chat, "run-1", "Completed");
        answered(&again, "run-1").await;
        assert_eq!(ask(&again, "channel.status", &payload).await.expect("known").text("reply"), Some(FIRST), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_on_its_way_when_the_message_is_given_up_is_not_sent() {
    // The connection is on again, or gone, when the answer gets there.
    for how in ["paused and resumed", "removed"] {
        let mut pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({})).await;
        let first = pair.say("u", None, "go").await;
        pair.cut(true);
        finish(&pair.bot, "run-1", Some(FIRST)).await;
        answered(&pair.bot, "run-1").await;
        pair.restart_bot().await;
        *pair.to_bot.hold.lock() = Some(FIRST.into());
        pair.cut(false);
        tokio::time::timeout(Duration::from_secs(3), pair.to_bot.holding.notified()).await.expect("asked");
        let connection = json!(pair.connection);
        if how == "removed" {
            pair.mac.manager.remove(&pair.mac.ws, &connection).await.expect("removed");
        } else {
            pair.mac.manager.pause(&pair.mac.ws, &connection).await.expect("paused");
            pair.mac.manager.resume(&pair.mac.ws, &connection).await.expect("resumed");
        }
        pair.to_bot.release.notify_one();
        first.pending.expect("a remote turn").await.expect("it ended");
        until("nothing waits", || waiting(&pair.bot) == 0).await;
        a_while().await;
        assert_eq!((pair.sent(), pair.to_bot.cancels() > 0), (vec![], true), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn each_message_of_a_joined_turn_keeps_its_own_lines_over_a_restart() {
    // The turn ends before the computer restarts, or goes on after it.
    for over in [true, false] {
        let mut pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({"interimMessages": true})).await;
        let first = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        line(&pair.bot, &chat, "run-1", "Before.");
        until("the line went", || pair.sent() == ["Before."]).await;
        let second = pair.say("u", None, "and this").await;
        pair.cut(true);
        {
            // The engine steers the second message into the run of the first.
            let mut state = pair.bot.ws.write();
            let steered = state.chat_mut(&chat).expect("the chat").messages.get_mut(2).expect("the second message");
            steered.run_id = None;
            steered.extra.put("steeredRunId", "run-1");
        }
        line(&pair.bot, &chat, "run-1", "After.");
        if over {
            says(&pair.bot, &chat, "run-1", "Final.", false);
            ends(&pair.bot, &chat, "run-1", "Completed");
            answered(&pair.bot, "run-1").await;
        }
        pair.restart_bot().await;
        pair.cut(false);
        if !over {
            line(&pair.bot, &chat, "run-1", "Later.");
            says(&pair.bot, &chat, "run-1", "Final.", false);
            ends(&pair.bot, &chat, "run-1", "Completed");
        }
        for outcome in [first, second] {
            outcome.pending.expect("a remote turn").await.expect("it ended");
        }
        a_while().await;
        let expected = if over { vec!["Before.", "After.", "Final."] } else { vec!["Before.", "After.", "Later.", "Final."] };
        assert_eq!(pair.sent(), expected, "over: {over}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn no_result_of_what_was_stopped_is_sent() {
    // The message's own turn was stopped, or the result's turn that started the helper. The helper's result is heard of
    // while the computer runs, or saved just before it stops.
    for (stopped, heard) in [("run-1", true), ("run-1", false), ("late-1", true), ("late-1", false)] {
        let mut pair = Pair::timed(soon(), json!({})).await;
        let first = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        let before: Vec<String> = if stopped == "run-1" {
            ends(&pair.bot, &chat, "run-1", "Stopped");
            first.pending.expect("a remote turn").await.expect("it ended");
            vec![]
        } else {
            finish(&pair.bot, "run-1", Some(FIRST)).await;
            first.pending.expect("a remote turn").await.expect("it ended");
            vec![FIRST.to_owned()]
        };
        pair.cut(true);
        if stopped == "late-1" {
            result_turn(&pair.bot, &chat, "late-1", "run-1");
            ends(&pair.bot, &chat, "late-1", "Stopped");
        }
        result_turn(&pair.bot, &chat, "late-2", stopped);
        says(&pair.bot, &chat, "late-2", "Found.", false);
        if heard {
            ends(&pair.bot, &chat, "late-2", "Completed");
            a_while().await;
        } else {
            saved_as(&pair.bot, "late-2", "Completed");
        }
        pair.restart_bot().await;
        pair.cut(false);
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot)), (before, 0), "{stopped}, heard: {heard}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn no_result_of_a_message_given_up_is_sent_whenever_it_comes() {
    // Its result's turn ends while the computer runs, is saved just before it stops, or writes a line first.
    for how in ["heard", "saved", "a line"] {
        let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
        let chat = pair.exchange("u", None, "run-1", FIRST).await;
        let cancel = json!({"id": message_of(&pair.bot, 0)});
        pair.cut(true);
        result_turn(&pair.bot, &chat, "late-1", "run-1");
        pair.bot.manager.receive_remote_turn(&pair.bot.ws, &seen("mac", "bot"), "channel.cancel", &cancel).await.expect("cancelled");
        if how == "a line" {
            line(&pair.bot, &chat, "late-1", "Looking.");
        }
        says(&pair.bot, &chat, "late-1", "Found.", false);
        if how == "saved" {
            saved_as(&pair.bot, "late-1", "Completed");
        } else {
            ends(&pair.bot, &chat, "late-1", "Completed");
            a_while().await;
        }
        assert_eq!(waiting(&pair.bot), 0, "{how}");
        pair.restart_bot().await;
        pair.cut(false);
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot)), (vec![FIRST.to_owned()], 0), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_word_of_arrival_holds_nothing_back_for_good() {
    let mut pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({})).await;
    pair.to_bot.deaf.store(true, Ordering::SeqCst);
    let chat = pair.exchange("u", None, "run-1", FIRST).await;
    let second = pair.say("u", None, "again").await;
    pair.cut(true);
    finish(&pair.bot, "run-2", Some("Second.")).await;
    answered(&pair.bot, "run-2").await;
    result_turn(&pair.bot, &chat, "late-1", "run-1");
    says(&pair.bot, &chat, "late-1", "More.", false);
    saved_as(&pair.bot, "late-1", "Completed");
    pair.restart_bot().await;
    pair.restart_bot().await;
    pair.to_bot.deaf.store(false, Ordering::SeqCst);
    pair.cut(false);
    second.pending.expect("a remote turn").await.expect("it ended");
    assert_eq!(pair.sends(3).await, [FIRST, "Second.", "More."]);
    assert_eq!(waiting(&pair.bot), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_shared_by_joined_messages_is_sent_once_over_restarts() {
    // The later of the two has it by asking, or neither asks and it is handed over, before the restart or only after it,
    // when the computer may have stopped before hearing that the turn ended.
    for how in ["asked for", "handed over", "not sent yet", "never heard"] {
        let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        match how {
            "asked for" => *pair.to_bot.lost.lock() = Some(message_of(&pair.bot, 0)),
            "handed over" => pair.to_bot.down.store(true, Ordering::SeqCst),
            _ => pair.cut(true),
        }
        let mut pending = vec![first.pending.expect("a remote turn")];
        let second = second.pending.expect("a remote turn");
        if how != "asked for" {
            pending.push(second);
        } else {
            pending.insert(0, second);
        }
        // Only the first one has this line, and then the second joins its turn.
        line(&pair.bot, &chat, "run-1", "Before.");
        {
            let mut state = pair.bot.ws.write();
            let steered = state.chat_mut(&chat).expect("the chat").messages.get_mut(1).expect("the second message");
            steered.run_id = None;
            steered.extra.put("steeredRunId", "run-1");
        }
        says(&pair.bot, &chat, "run-1", "Shared answer.", false);
        if how == "never heard" {
            saved_as(&pair.bot, "run-1", "Completed");
        } else {
            ends(&pair.bot, &chat, "run-1", "Completed");
            answered(&pair.bot, "run-1").await;
        }
        for outcome in pending {
            outcome.await.expect("it ended");
        }
        if how == "asked for" || how == "handed over" {
            assert_eq!(pair.sends(2).await, ["Before.", "Shared answer."], "{how}");
        }
        pair.cut(true);
        pair.restart_bot().await;
        pair.restart_bot().await;
        *pair.to_bot.lost.lock() = None;
        pair.cut(false);
        assert_eq!(pair.sends(2).await, ["Before.", "Shared answer."], "{how}");
        assert_eq!(waiting(&pair.bot), 0, "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_restart_finds_goes_before_what_waits_for_a_later_message() {
    // Nothing heard the first turn end. Its line and the answer to the second message wait already, and so does that of
    // another conversation. A result of the first that came after those is none, or waits too, or wasn't heard of
    // either: it stays after them.
    for (result, expected) in [
        ("none", vec!["Looking.", "One.", "Two."]),
        ("heard", vec!["Looking.", "One.", "Two.", "More for one."]),
        ("not heard", vec!["Looking.", "One.", "Two.", "More for one."]),
    ] {
        let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let other = pair.say("v", None, "hello").await;
        pair.cut(true);
        for outcome in [first, second, other] {
            outcome.pending.expect("a remote turn").await.expect("it gave up");
        }
        line(&pair.bot, &chat, "run-1", "Looking.");
        says(&pair.bot, &chat, "run-1", "One.", false);
        saved_as(&pair.bot, "run-1", "Completed");
        says(&pair.bot, &chat, "run-2", "Two.", false);
        ends(&pair.bot, &chat, "run-2", "Completed");
        answered(&pair.bot, "run-2").await;
        finish(&pair.bot, "run-3", Some("Other.")).await;
        until("they wait", || waiting(&pair.bot) == 3).await;
        if result != "none" {
            result_turn(&pair.bot, &chat, "late-1", "run-1");
            says(&pair.bot, &chat, "late-1", "More for one.", false);
            if result == "heard" {
                ends(&pair.bot, &chat, "late-1", "Completed");
                answered(&pair.bot, "late-1").await;
            } else {
                saved_as(&pair.bot, "late-1", "Completed");
            }
        }
        pair.restart_bot().await;
        pair.restart_bot().await;
        pair.cut(false);
        let sent = pair.sends(expected.len() + 1).await;
        let ours: Vec<&str> = sent.iter().map(String::as_str).filter(|text| *text != "Other.").collect();
        assert_eq!((ours, sent.len()), (expected.clone(), expected.len() + 1), "result {result}: {sent:?}");
        assert_eq!(waiting(&pair.bot), 0, "result {result}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_go_in_the_order_of_their_messages_however_their_turns_are_heard_of() {
    // Which turns were heard of, in which order, before the computer restarts or without a restart. A result of the first
    // message that is heard of between the two stays where it came.
    for (heard, restart, kept_backwards) in [
        (&["run-1", "run-2"][..], true, false),
        (&["run-2", "run-1"], true, false),
        (&["run-2", "run-1"], false, false),
        (&["run-2", "late-1", "run-1"], true, false),
        (&["late-1", "run-2", "run-1"], false, false),
        (&["run-2"], true, false),
        (&["run-1"], true, false),
        (&[], true, false),
        // As a computer kept them that put each at the end.
        (&["run-1", "run-2"], true, true),
    ] {
        let how = format!("{heard:?}, restart: {restart}, kept backwards: {kept_backwards}");
        let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let other = pair.say("v", None, "hello").await;
        pair.cut(true);
        for outcome in [first, second, other] {
            outcome.pending.expect("a remote turn").await.expect("it gave up");
        }
        finish(&pair.bot, "run-3", Some("Other.")).await;
        line(&pair.bot, &chat, "run-1", "Looking.");
        for (run, reply) in [("run-1", "One."), ("run-2", "Two.")] {
            says(&pair.bot, &chat, run, reply, false);
            saved_as(&pair.bot, run, "Completed");
        }
        for run in heard {
            if *run == "late-1" {
                result_turn(&pair.bot, &chat, run, "run-1");
                says(&pair.bot, &chat, run, "More for one.", false);
            }
            ends(&pair.bot, &chat, run, "Completed");
            answered(&pair.bot, run).await;
        }
        // The line and the other conversation's answer, and what each heard turn has.
        until("they wait", || waiting(&pair.bot) == 2 + heard.len()).await;
        if kept_backwards {
            pair.bot.ws.write().key_mut("channelLater").as_array_mut().expect("the list").reverse();
        }
        if restart {
            pair.restart_bot().await;
        }
        pair.cut(false);
        let mut expected = vec!["Looking.", "One.", "Two."];
        match heard.iter().position(|run| *run == "late-1") {
            Some(0) => expected.insert(2, "More for one."),
            Some(_) => expected.push("More for one."),
            None => {}
        }
        let sent = pair.sends(expected.len() + 1).await;
        let ours: Vec<&str> = sent.iter().map(String::as_str).filter(|text| *text != "Other.").collect();
        assert_eq!((ours, sent.len()), (expected.clone(), expected.len() + 1), "{how}: {sent:?}");
        assert_eq!(waiting(&pair.bot), 0, "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_later_answer_waits_for_an_earlier_turn_that_has_ended_and_is_not_heard_of_yet() {
    // The computer with the channel can be reached the whole time. It asks for them, or has stopped asking and is handed
    // them. A result of the first message that is heard of before its turn waits too.
    for (asks, result) in [(true, false), (false, false), (true, true), (false, true)] {
        let timing = if asks { Timing { offline_ms: 60_000, ..quick() } } else { soon() };
        let pair = Pair::timed(timing, json!({})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let mut pending = vec![first.pending.expect("a remote turn"), second.pending.expect("a remote turn")];
        if !asks {
            pair.to_bot.down.store(true, Ordering::SeqCst);
            for outcome in pending.drain(..) {
                outcome.await.expect("it gave up");
            }
        }
        says(&pair.bot, &chat, "run-1", "One.", false);
        saved_as(&pair.bot, "run-1", "Completed");
        let mut expected = vec!["One.", "Two."];
        if result {
            late(&pair.bot, &chat, "late-1", "run-1", "More for one.");
            answered(&pair.bot, "late-1").await;
            expected.insert(1, "More for one.");
        }
        says(&pair.bot, &chat, "run-2", "Two.", false);
        ends(&pair.bot, &chat, "run-2", "Completed");
        answered(&pair.bot, "run-2").await;
        a_while().await;
        assert_eq!(pair.sent(), Vec::<String>::new(), "asks: {asks}, result: {result}");
        ends(&pair.bot, &chat, "run-1", "Completed");
        for outcome in pending {
            outcome.await.expect("it ended");
        }
        assert_eq!(pair.sends(expected.len()).await, expected, "asks: {asks}, result: {result}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_is_never_heard_of_is_taken_in_before_a_later_answer_goes() {
    // It ended long ago with a reply, with nothing said, or in an error. The computer with the channel asks, or has
    // stopped asking and is handed the answers.
    for (what, asks) in [("a reply", true), ("a reply", false), ("nothing said", true), ("nothing said", false), ("failed", true), ("failed", false)] {
        let how = format!("{what}, asks: {asks}");
        let timing = if asks { Timing { offline_ms: 60_000, ..quick() } } else { soon() };
        let mut pair = Pair::timed(timing, json!({})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let mut pending = vec![first.pending.expect("a remote turn"), second.pending.expect("a remote turn")];
        if !asks {
            pair.to_bot.down.store(true, Ordering::SeqCst);
            for outcome in pending.drain(..) {
                outcome.await.expect("it gave up");
            }
        }
        if what == "a reply" {
            says(&pair.bot, &chat, "run-1", "One.", false);
        }
        let status = if what == "failed" { "Needs you" } else { "Completed" };
        saved_as(&pair.bot, "run-1", status);
        pair.bot.ws.write().run_mut("run-1").expect("the run").finished = Some(bk_base::now_ms() - 3_600_000);
        finish(&pair.bot, "run-2", Some("Two.")).await;
        for outcome in pending {
            tokio::time::timeout(Duration::from_secs(3), outcome).await.expect("in time").expect("it ended");
        }
        let expected = if what == "a reply" { vec!["One.", "Two."] } else { vec!["Two."] };
        assert_eq!(pair.sends(expected.len()).await, expected, "{how}");
        // Its handler comes after all, and the computer starts again: nothing is said a second time.
        ends(&pair.bot, &chat, "run-1", status);
        a_while().await;
        pair.restart_bot().await;
        a_while().await;
        assert_eq!((pair.sent().len(), waiting(&pair.bot)), (expected.len(), 0), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_first_reply_of_a_conversation_is_read_when_its_turn_to_be_sent_comes() {
    // While the reply of another conversation is on its way, an earlier answer of this one gets onto the list, or the
    // message whose reply waits is given up.
    for given_up in [false, true] {
        let pair = Pair::timed(soon(), json!({})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let other = pair.say("v", None, "hello").await;
        pair.cut(true);
        for outcome in [first, second, other] {
            outcome.pending.expect("a remote turn").await.expect("it gave up");
        }
        finish(&pair.bot, "run-3", Some("Other.")).await;
        until("the other conversation is first", || waiting(&pair.bot) == 1).await;
        says(&pair.bot, &chat, "run-1", "One.", false);
        saved_as(&pair.bot, "run-1", "Completed");
        says(&pair.bot, &chat, "run-2", "Two.", false);
        ends(&pair.bot, &chat, "run-2", "Completed");
        answered(&pair.bot, "run-2").await;
        until("both conversations wait", || waiting(&pair.bot) == 2).await;
        *pair.to_mac.stall.lock() = Some("Other.".into());
        pair.cut(false);
        tokio::time::timeout(Duration::from_secs(3), pair.to_mac.holding.notified()).await.expect("on its way");
        if given_up {
            let cancel = json!({"id": message_of(&pair.bot, 1)});
            pair.bot.manager.receive_remote_turn(&pair.bot.ws, &seen("mac", "bot"), "channel.cancel", &cancel).await.expect("cancelled");
        } else {
            ends(&pair.bot, &chat, "run-1", "Completed");
            answered(&pair.bot, "run-1").await;
            late(&pair.bot, &chat, "late-1", "run-1", "More.");
            answered(&pair.bot, "late-1").await;
            until("all of them wait", || waiting(&pair.bot) == 4).await;
        }
        pair.to_mac.release.notify_one();
        let expected = if given_up { vec!["Other."] } else { vec!["Other.", "One.", "Two.", "More."] };
        assert_eq!(pair.sends(expected.len()).await, expected, "given up: {given_up}");
        assert_eq!(waiting(&pair.bot), 0, "given up: {given_up}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_stopped_turn_left_waiting_is_not_sent_though_nobody_has_heard_of_the_stop() {
    // A line of a message's first answer, or of a later result, waits when its turn is stopped, and the computer with the
    // channel is back before the stop's handler runs. What the next message is answered with goes all the same.
    for later_result in [false, true] {
        let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
        let first = pair.say("u", None, "go").await;
        let second = pair.say("u", None, "and this").await;
        let chat = chat_of(&pair.bot);
        let mut expected = Vec::new();
        let mut pending = vec![first.pending.expect("a remote turn"), second.pending.expect("a remote turn")];
        let stopped = if later_result {
            finish(&pair.bot, "run-1", Some("One.")).await;
            pending.remove(0).await.expect("it ended");
            expected.push("One.");
            result_turn(&pair.bot, &chat, "late-1", "run-1");
            "late-1"
        } else {
            "run-1"
        };
        pair.cut(true);
        for outcome in pending {
            outcome.await.expect("it gave up");
        }
        line(&pair.bot, &chat, stopped, "Looking.");
        until("the line waits", || waiting(&pair.bot) == 1).await;
        saved_as(&pair.bot, stopped, "Stopped");
        says(&pair.bot, &chat, "run-2", "Two.", false);
        ends(&pair.bot, &chat, "run-2", "Completed");
        answered(&pair.bot, "run-2").await;
        pair.cut(false);
        expected.push("Two.");
        assert_eq!(pair.sends(expected.len()).await, expected, "later result: {later_result}");
        // The handler runs after all, and the computer starts again.
        ends(&pair.bot, &chat, stopped, "Stopped");
        a_while().await;
        pair.restart_bot().await;
        a_while().await;
        assert_eq!((pair.sent(), waiting(&pair.bot)), (expected.iter().map(|text| text.to_string()).collect(), 0), "later result: {later_result}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_asks_is_told_no_line_of_a_turn_that_was_stopped() {
    // Also before the stop's handler runs, and also a computer that takes nothing by hand-over.
    for hands_over in [false, true] {
        let world = World::new();
        let mut request = submit_with(Some(json!(true)));
        if hands_over {
            request.put("later", true);
            request.put("handOver", true);
        }
        ask(&world, "channel.submit", &request).await.expect("accepted");
        interim(&world, "run-1", "Looking.");
        saved_as(&world, "run-1", "Stopped");
        let told = ask(&world, "channel.status", &json!({"id": ID})).await.expect("told");
        assert_eq!((told.text("status"), told.get("lines")), (Some("cancelled"), None), "hands over: {hands_over}: {told}");
    }
}

// ── a turn that takes long, and a computer that goes away ──────────────────────────────────────

/// A computer that is given up soon after it can't be reached, and replies handed over soon after nobody asks.
fn soon() -> Timing {
    Timing { offline_ms: 100, quiet_ms: 200, ..quick() }
}

#[tokio::test]
async fn a_turn_that_works_for_hours_is_asked_about_less_often_and_never_cancelled() {
    // An older version on the agent's computer hands nothing over: it is asked for as long as it says it works.
    for old in [false, true] {
        let pair = Pair::timed(Timing::default(), json!({})).await;
        pair.to_bot.old.store(old, Ordering::SeqCst);
        let outcome = pair.say("u", None, "go").await;
        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(3 * 60 * 60)).await;
        // Every few seconds at first, every fifteen after ten minutes.
        let asked = pair.to_bot.count("channel.status");
        assert!((700..900).contains(&asked), "{asked}");
        assert_eq!((pair.sent(), pair.to_bot.cancels(), pair.signs_down()), (vec![], 0, 0), "old: {old}");
        finish(&pair.bot, "run-1", Some("Done.")).await;
        outcome.pending.expect("a remote turn").await.expect("it ended");
        a_while().await;
        assert_eq!((pair.sent(), pair.to_bot.cancels(), pair.signs_down()), (vec!["Done.".to_owned()], 0, 1), "old: {old}");
        tokio::time::resume();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_is_back_in_time_is_asked_as_before() {
    let pair = Pair::timed(Timing { offline_ms: 60_000, ..quick() }, json!({})).await;
    let outcome = pair.say("u", None, "go").await;
    pair.cut(true);
    finish(&pair.bot, "run-1", Some("Done.")).await;
    a_while().await;
    pair.cut(false);
    outcome.pending.expect("a remote turn").await.expect("it ended");
    assert_eq!((pair.sends(1).await, pair.to_bot.cancels(), pair.to_mac.handed()), (vec!["Done.".to_owned()], 0, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_is_away_too_long_is_asked_no_more_and_its_reply_is_handed_over_once() {
    for finished_while_away in [true, false] {
        let pair = Pair::timed(soon(), json!({})).await;
        let outcome = pair.say("u", None, "go").await;
        let chat = chat_of(&pair.bot);
        pair.cut(true);
        outcome.pending.expect("a remote turn").await.expect("it gave up");
        a_while().await;
        assert_eq!((pair.sent(), pair.to_bot.cancels(), pair.signs_down()), (vec![], 0, 1));
        if !finished_while_away {
            pair.cut(false);
            a_while().await;
        }
        finish(&pair.bot, "run-1", Some(FIRST)).await;
        pair.cut(false);
        assert_eq!(pair.sends(1).await, [FIRST], "finished while away: {finished_while_away}");
        late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
        assert_eq!(pair.sends(2).await, [FIRST, "Here it is."], "finished while away: {finished_while_away}");
        until("nothing waits", || waiting(&pair.bot) == 0).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_of_the_computer_with_the_channel_cancels_nothing_and_each_line_arrives_once() {
    let mut pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    line(&pair.bot, &chat, "run-1", "One.");
    until("the line went", || pair.sent() == ["One."]).await;
    pair.restart_mac().await;
    outcome.pending.expect("a remote turn").await.expect("it was left");
    line(&pair.bot, &chat, "run-1", "Two.");
    // What this computer sent before it started again isn't sent by it again.
    assert_eq!(pair.sends(1).await, ["Two."]);
    says(&pair.bot, &chat, "run-1", "Final.", false);
    ends(&pair.bot, &chat, "run-1", "Completed");
    assert_eq!(pair.sends(2).await, ["Two.", "Final."]);
    assert_eq!((pair.to_bot.cancels(), waiting(&pair.bot)), (0, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_reply_still_goes_before_a_result_that_follows_a_restart() {
    // Nothing is handed over for being unasked in this test's time: only the result brings the first reply along.
    let mut pair = Pair::new(json!({})).await;
    pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    pair.restart_mac().await;
    finish(&pair.bot, "run-1", Some(FIRST)).await;
    late(&pair.bot, &chat, "late-1", "run-1", "Here it is.");
    assert_eq!(pair.sends(2).await, [FIRST, "Here it is."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_never_goes_both_ways() {
    // The bot's computer never hears that the reply arrived, so it hands it over too.
    let pair = Pair::timed(soon(), json!({"interimMessages": true})).await;
    pair.to_bot.deaf.store(true, Ordering::SeqCst);
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    line(&pair.bot, &chat, "run-1", "One.");
    until("the line went", || pair.sent() == ["One."]).await;
    says(&pair.bot, &chat, "run-1", FIRST, false);
    ends(&pair.bot, &chat, "run-1", "Completed");
    outcome.pending.expect("a remote turn").await.expect("it ended");
    until("both were handed over", || ["One.", FIRST].iter().all(|text| pair.to_mac.taken.lock().iter().any(|held| held == text))).await;
    assert_eq!(pair.sends(2).await, ["One.", FIRST]);

    // Offered while this computer still asks, it waits, and then the asking brings it.
    let pair = Pair::timed(Timing { offline_ms: 60_000, quiet_ms: 100, ..quick() }, json!({})).await;
    let outcome = pair.say("u", None, "go").await;
    pair.to_bot.down.store(true, Ordering::SeqCst);
    finish(&pair.bot, "run-1", Some(FIRST)).await;
    until("it was offered", || pair.to_mac.handed() > 1).await;
    assert!(pair.sent().is_empty());
    pair.to_bot.down.store(false, Ordering::SeqCst);
    outcome.pending.expect("a remote turn").await.expect("it ended");
    until("nothing waits", || waiting(&pair.bot) == 0).await;
    assert_eq!(pair.sends(1).await, [FIRST]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_given_up_while_the_other_computer_is_away_is_not_answered() {
    for what in ["paused", "removed", "started again"] {
        let pair = Pair::timed(Timing { offline_ms: 60_000, quiet_ms: 200, ..quick() }, json!({})).await;
        let outcome = pair.say("u", None, "go").await;
        pair.cut(true);
        let (ws, id) = (&pair.mac.ws, json!(pair.connection));
        match what {
            "paused" => drop(pair.mac.manager.pause(ws, &id).await.expect("paused")),
            "removed" => drop(pair.mac.manager.remove(ws, &id).await.expect("removed")),
            _ => pair.mac.manager.start_connection(ws, &pair.connection).await.expect("started"),
        }
        outcome.pending.expect("a remote turn").await.expect("it ended");
        if what == "paused" {
            pair.mac.manager.resume(ws, &id).await.expect("resumed");
        }
        // It was tried, and didn't get there.
        assert_eq!(pair.to_bot.cancels(), 1, "{what}");
        // The cancel never arrived, so the agent finishes and offers its reply.
        finish(&pair.bot, "run-1", Some("Too late.")).await;
        pair.cut(false);
        until("it was refused", || pair.to_mac.handed() > 0 && waiting(&pair.bot) == 0).await;
        a_while().await;
        assert!(pair.sent().is_empty(), "{what}: {:?}", pair.sent());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_the_person_stops_ends_the_typing_sign() {
    let pair = Pair::timed(soon(), json!({})).await;
    let outcome = pair.say("u", None, "go").await;
    let chat = chat_of(&pair.bot);
    ends(&pair.bot, &chat, "run-1", "Stopped");
    outcome.pending.expect("a remote turn").await.expect("it ended");
    a_while().await;
    assert_eq!((pair.sent(), pair.signs_down(), pair.to_mac.handed()), (vec![], 1, 0));
}

#[tokio::test]
async fn a_turn_whose_message_can_no_longer_reach_the_agent_stops_being_worked_on() {
    let waiting_message = json!([{"id": "item", "clientMessageId": ID, "text": "hello", "heldAfterStop": true}]);
    for what in ["its chat is deleted", "it is taken back while it waits", "it can't be sent"] {
        let world = World::new();
        ask(&world, "channel.submit", &submit(ID, "hello")).await.expect("accepted");
        let chat = chat_of(&world);
        let status = json!({"id": ID});
        assert_eq!(ask(&world, "channel.status", &status).await, Ok(json!({"status": "working"})));
        match what {
            "its chat is deleted" => drop(world.ws.write().remove_chat(&chat)),
            "it is taken back while it waits" => {
                {
                    let mut state = world.ws.write();
                    state.run_mut("run-1").expect("the run").status = "Completed".into();
                    state.chat_mut(&chat).expect("the chat").messages.get_mut(0).expect("the message").client_message_id = None;
                    *state.key_mut(QUEUES) = json!({chat.clone(): waiting_message});
                }
                // Held after a stop, the person can still send it.
                assert_eq!(ask(&world, "channel.status", &status).await, Ok(json!({"status": "working"})));
                *world.ws.write().key_mut(QUEUES) = json!({});
            }
            _ => {
                let mut state = world.ws.write();
                let run = state.run_mut("run-1").expect("the run");
                (run.status, run.ending, run.detail) = ("Needs you".into(), Some("failed".into()), Some("The file is gone.".into()));
            }
        }
        let ended = ask(&world, "channel.status", &status).await;
        let expected = if what == "it can't be sent" { json!({"status": "failed", "error": "The file is gone."}) } else { json!({"status": "cancelled"}) };
        assert_eq!(ended, Ok(expected), "{what}");
    }
}
