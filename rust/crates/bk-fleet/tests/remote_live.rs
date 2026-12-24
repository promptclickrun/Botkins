//! Live voice in another computer's chat, ported from `desktop/test/remote-live.test.mjs`: two stub computers whose
//! chats have the same id and different secret words in them, and a provider that is a list of what it heard. No
//! microphone, no provider, no network.
//!
//! - A call is bound to one computer and one client from start to end: a switch while it starts, while `ask_bot`
//!   waits, or while the reply settles ends it, and nothing of the other computer's chat reaches the provider.
//! - `ask_bot`'s answer is the reply to that request only, found by its voice id and run.
//! - Ending a call stops its waits, timers and listeners, tells the window, and tells the computer.
//! - A session whose provider, kind or address isn't the provider's is refused before any audio leaves, and the
//!   WebRTC offer goes from this computer to the provider's own address, never to the computer.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use bk_base::Error;
use bk_base::json::{Value, json};
use bk_fleet::live_endpoints::{OfferReply, Offers, WRONG_PLACE, check_session, exchange_offer, provider_address};
use bk_fleet::remote_dialogs::Bound;
use bk_fleet::remote_live::*;
use parking_lot::Mutex;
use tokio::sync::Notify;

const SECRET_A: &str = "SENTINEL-A-heron-forty-two";
const SECRET_B: &str = "SENTINEL-B-private-salary-figure";
const CHAT: &str = "chat-same-id";

fn gemini(id: &str) -> Value {
    json!({"id": id, "provider": "gemini", "kind": "gemini-ws", "url": "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=t", "expiresAt": 9_999_999_999_999u64, "setup": {}, "input": {"sampleRate": 16000}, "output": {"sampleRate": 24000}})
}

fn openai(id: &str, calls: &str) -> Value {
    json!({"id": id, "provider": "openai", "kind": "openai-ws", "url": "wss://api.openai.com/v1/realtime?model=m", "calls": calls, "token": "ek_short", "expiresAt": 9_999_999_999_999u64, "session": {}})
}

const OPENAI_CALLS: &str = "https://api.openai.com/v1/realtime/calls";

#[derive(Default)]
struct Side {
    messages: Vec<Value>,
    running: Vec<String>,
    asking: bool,
    sent: Vec<(String, Vec<Value>)>,
    ended: Vec<String>,
    provider: Option<String>,
    ai_off: bool,
    delivery: Option<&'static str>,
    /// Every run the chat was ever seen to have.
    seen: Vec<String>,
}

/// The chat as `remotehosts.mjs` hands it over: a run that was seen and doesn't run any more is over.
fn work_of(side: &mut Side) -> Value {
    let ids = side.running.iter().cloned().chain(side.messages.iter().filter_map(|message| message["runId"].as_str().map(str::to_owned)));
    for id in ids.collect::<Vec<_>>() {
        if !side.seen.contains(&id) {
            side.seen.push(id);
        }
    }
    let runs: Vec<Value> =
        side.seen.iter().map(|id| json!({"id": id, "chatId": CHAT, "status": if side.running.contains(id) { "Working" } else { "Completed" }})).collect();
    let run = runs.iter().find(|run| run["status"] == "Working").cloned();
    let requests = if side.asking { vec![json!({"id": "ask-1", "chatId": CHAT, "kind": "permission", "title": "Send it"})] } else { Vec::new() };
    let mut work = json!({"busy": !side.running.is_empty(), "runs": runs, "messages": side.messages, "from": 0, "requests": requests});
    if let Some(run) = run {
        work["run"] = run;
    }
    work
}

struct Inner {
    a: Side,
    b: Side,
    current: &'static str,
    epoch: u64,
    listeners: Vec<(u64, Listener)>,
}

/// Two stub computers, A and B, and a window that uses one at a time. Each holds its own chat (same id) and answers
/// `link.voice.live` with `session(host)`. `bind()` behaves as `RemoteHosts::bind`: bound to the host in use when called.
struct World {
    inner: Mutex<Inner>,
    session: Box<dyn Fn(&str) -> Value + Send + Sync>,
    gate: Mutex<Option<Arc<Notify>>>,
    next: AtomicU64,
}

impl World {
    fn with(session: impl Fn(&str) -> Value + Send + Sync + 'static) -> Arc<Self> {
        let a = Side {
            messages: vec![
                json!({"role": "user", "text": "earlier"}),
                json!({"role": "assistant", "text": format!("{SECRET_A} old reply"), "runId": "run-old"}),
            ],
            ..Side::default()
        };
        let b = Side { messages: vec![json!({"role": "assistant", "text": SECRET_B, "runId": "run-b"})], ..Side::default() };
        Arc::new(Self {
            inner: Mutex::new(Inner { a, b, current: "A", epoch: 0, listeners: Vec::new() }),
            session: Box::new(session),
            gate: Mutex::new(None),
            next: AtomicU64::new(0),
        })
    }

    fn new() -> Arc<Self> {
        Self::with(|host| gemini(&format!("voice-{host}")))
    }

    fn bind(self: &Arc<Self>, capabilities: &[&str]) -> Arc<dyn LiveBound> {
        let inner = self.inner.lock();
        Arc::new(Fake {
            world: self.clone(),
            host: inner.current,
            epoch: inner.epoch,
            capabilities: capabilities.iter().map(|name| (*name).to_owned()).collect(),
        })
    }

    fn side<R>(&self, host: &str, use_it: impl FnOnce(&mut Side) -> R) -> R {
        let mut inner = self.inner.lock();
        use_it(if host == "A" { &mut inner.a } else { &mut inner.b })
    }

    fn switch_to(&self, host: &'static str) {
        {
            let mut inner = self.inner.lock();
            inner.current = host;
            inner.epoch += 1;
        }
        self.changed();
    }

    fn changed(&self) {
        let listeners: Vec<Listener> = self.inner.lock().listeners.iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            listener();
        }
    }

    fn listeners(&self) -> usize {
        self.inner.lock().listeners.len()
    }

    fn sent(&self, host: &str) -> Vec<(String, Vec<Value>)> {
        self.side(host, |side| side.sent.clone())
    }

    fn ended_on(&self, host: &str) -> Vec<String> {
        self.side(host, |side| side.ended.clone())
    }

    fn set_provider(&self, host: &str, provider: &str) {
        self.side(host, |side| side.provider = Some(provider.to_owned()));
    }

    /// The live voice's `link.voice.live` waits until the returned notifier is told.
    fn hold_start(&self) -> Arc<Notify> {
        let gate = Arc::new(Notify::new());
        *self.gate.lock() = Some(gate.clone());
        gate
    }
}

struct Fake {
    world: Arc<World>,
    host: &'static str,
    epoch: u64,
    capabilities: Vec<String>,
}

#[async_trait]
impl Bound for Fake {
    fn host_id(&self) -> String {
        self.host.to_owned()
    }
    fn still(&self) -> bool {
        let inner = self.world.inner.lock();
        inner.current == self.host && inner.epoch == self.epoch
    }
    async fn call(&self, name: &str, args: Vec<Value>) -> bk_base::Result<Value> {
        if !self.still() {
            return Err(Error::new("You switched computers, so nothing was sent."));
        }
        self.world.side(self.host, |side| side.sent.push((name.to_owned(), args.clone())));
        let gate = if name == "link.voice.live" { self.world.gate.lock().clone() } else { None };
        if let Some(gate) = gate {
            gate.notified().await;
        }
        match name {
            "link.voice.live" => return Ok((self.world.session)(self.host)),
            "link.voice.endLive" => {
                let id = args.first().and_then(Value::as_str).unwrap_or_default().to_owned();
                self.world.side(self.host, |side| side.ended.push(id));
            }
            "send" => {
                let text = args[1].clone();
                let voice = args[2]["voiceId"].clone();
                self.world.side(self.host, |side| side.messages.push(json!({"role": "user", "text": text, "voiceId": voice})));
            }
            _ => {}
        }
        Ok(Value::Null)
    }
}

impl LiveBound for Fake {
    fn name(&self) -> String {
        format!("Computer {}", self.host)
    }
    fn capabilities(&self) -> Vec<String> {
        self.capabilities.clone()
    }
    fn member_id(&self) -> Option<String> {
        None
    }
    fn chat(&self, chat_id: &str) -> Option<Value> {
        if !self.still() || chat_id != CHAT {
            return None;
        }
        Some(self.world.side(self.host, |side| json!({"botId": "pip", "botName": "Pip", "delivery": side.delivery, "work": work_of(side)})))
    }
    fn follow(&self, _chat_id: &str) {}
    fn on_change(&self, listener: Listener) -> Unsub {
        let id = self.world.next.fetch_add(1, Ordering::SeqCst);
        self.world.inner.lock().listeners.push((id, listener));
        let world = self.world.clone();
        Box::new(move || world.inner.lock().listeners.retain(|(kept, _)| *kept != id))
    }
    fn live_provider(&self, _bot_id: &str) -> Option<String> {
        Some(self.world.side(self.host, |side| side.provider.clone()).unwrap_or_else(|| "gemini".to_owned()))
    }
    fn ai_off(&self) -> bool {
        self.world.side(self.host, |side| side.ai_off)
    }
}

/// What was posted to the provider, and what it answers.
struct Posts {
    seen: Mutex<Vec<(String, String, String)>>,
}

#[async_trait]
impl Offers for Posts {
    async fn post(&self, url: &str, token: &str, sdp: &str) -> bk_base::Result<OfferReply> {
        self.seen.lock().push((url.to_owned(), token.to_owned(), sdp.to_owned()));
        Ok(OfferReply { ok: true, status: 201, text: "v=0\r\nanswer".into(), location: Some("/v1/realtime/calls/rtc_123".into()) })
    }
}

/// What the window was given to say: `(sessionId, text, runId)`.
type Said = Arc<Mutex<Vec<(String, String, Option<String>)>>>;

struct Setup {
    live: RemoteLive,
    said: Said,
    ended: Arc<Mutex<Vec<(String, String)>>>,
    posts: Arc<Posts>,
}

fn live_for(world: &Arc<World>, settle_ms: u64, timeout_ms: u64) -> Setup {
    live_on(world, &["live-endpoint-v1"], settle_ms, timeout_ms)
}

/// [`live_for`], on computers that can do these things.
fn live_on(world: &Arc<World>, capabilities: &'static [&'static str], settle_ms: u64, timeout_ms: u64) -> Setup {
    let (bound, posts, ended) = (world.clone(), Arc::new(Posts { seen: Mutex::new(Vec::new()) }), Arc::new(Mutex::new(Vec::new())));
    let mut options = LiveOptions::new(Arc::new(move || bound.bind(capabilities)), posts.clone());
    options.settle = Duration::from_millis(settle_ms);
    if timeout_ms > 0 {
        options.timeout = Some(Duration::from_millis(timeout_ms));
    }
    let told = ended.clone();
    options.ended = Arc::new(move |id, reason| told.lock().push((id.to_owned(), reason.to_owned())));
    let said = Said::default();
    let heard = said.clone();
    options.say = Arc::new(move |id, text, run| {
        heard.lock().push((id.to_owned(), text.to_owned(), run.map(str::to_owned)));
        true
    });
    Setup { live: RemoteLive::new(options), said, ended, posts }
}

async fn tick() {
    tokio::time::sleep(Duration::from_millis(15)).await;
}

/// As the window does it: bind the call (begin, before the microphone), then start it with its handle.
async fn call(live: &RemoteLive, provider: &str, azure_origin: Option<&str>, sdp: Option<&str>) -> bk_base::Result<Value> {
    let handle = live.begin(CHAT, &BeginOptions { provider: Some(provider.to_owned()), azure_origin: azure_origin.map(str::to_owned) })?;
    Ok(live.start(CHAT, &StartOptions { handle: Some(handle), sdp: sdp.map(str::to_owned), ..StartOptions::default() }).await?.expect("a session"))
}

fn asking(live: &RemoteLive, session: &str, request: &str) -> tokio::task::JoinHandle<bk_base::Result<String>> {
    let (live, session, request) = (live.clone(), session.to_owned(), request.to_owned());
    tokio::spawn(async move { live.tool(&session, ASK_BOT, &json!({ "request": request })).await })
}

async fn answer(asked: tokio::task::JoinHandle<bk_base::Result<String>>) -> String {
    tokio::time::timeout(Duration::from_secs(10), asked).await.expect("it answers in time").expect("the task ends").expect("an answer")
}

fn voice_id_of_request(world: &World) -> String {
    let sent = world.sent("A");
    let (_, args) = sent.iter().find(|(name, _)| name == "send").expect("the request was sent");
    args[2]["voiceId"].as_str().expect("a voice id").to_owned()
}

fn mention(heard: &[String], secrets: &[&str]) -> bool {
    secrets.iter().any(|secret| heard.iter().any(|text| text.contains(secret)))
}

fn id_of(session: &Value) -> String {
    session["id"].as_str().expect("an id").to_owned()
}

#[tokio::test]
async fn ask_bot_answers_with_the_reply_to_that_request_only_by_its_voice_id_and_run() {
    let world = World::new();
    let setup = live_for(&world, 5, 0);
    let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    let asked = asking(&setup.live, &session, "What is the gate code?");
    tick().await;
    let voice_id = voice_id_of_request(&world);
    // An unrelated reply arrives first (another run): it is not the answer.
    world.side("A", |side| side.messages.push(json!({"role": "assistant", "text": format!("{SECRET_A} unrelated"), "runId": "run-other"})));
    world.changed();
    tokio::time::sleep(Duration::from_millis(30)).await;
    // The request is given its run, which works and then replies.
    world.side("A", |side| {
        for message in &mut side.messages {
            if message["voiceId"] == json!(voice_id) {
                message["runId"] = json!("run-1");
            }
        }
        side.running = vec!["run-1".into()];
    });
    world.changed();
    world.side("A", |side| side.messages.push(json!({"role": "assistant", "text": "Heron forty two.", "runId": "run-1"})));
    world.changed();
    tokio::time::sleep(Duration::from_millis(30)).await;
    world.side("A", |side| side.running.clear());
    world.changed();
    let heard = vec![answer(asked).await];
    assert_eq!(heard, ["Heron forty two."]);
    assert!(!mention(&heard, &[&format!("{SECRET_A} old"), &format!("{SECRET_A} unrelated"), SECRET_B]));
    setup.live.end(&session).await;
    assert_eq!(world.listeners(), 0, "no listener is left");
}

#[tokio::test]
async fn a_reply_never_comes_from_position_a_page_that_rolled_past_the_request_leaves_ask_bot_waiting_then_still_working() {
    let world = World::new();
    let setup = live_for(&world, 5, 120);
    let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    let asked = asking(&setup.live, &session, "Anything new?");
    tick().await;
    // The chat's page now holds the last 60 messages only: the request scrolled out, and 60 bot lines followed.
    world.side("A", |side| {
        side.messages = (0..60).map(|i| json!({"role": "assistant", "text": format!("{SECRET_A} line {i}"), "runId": "run-flood"})).collect()
    });
    world.changed();
    let heard = vec![answer(asked).await];
    assert!(heard[0].contains("still working"), "{heard:?}");
    assert!(!mention(&heard, &[SECRET_A]));
    setup.live.end(&session).await;
}

#[tokio::test]
async fn a_switch_while_ask_bot_waits_or_while_the_reply_settles_ends_the_call() {
    for when in ["waiting", "settling"] {
        let world = World::new();
        let setup = live_for(&world, 50, 0);
        let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
        let asked = asking(&setup.live, &session, "Read me the note.");
        tick().await;
        let voice_id = voice_id_of_request(&world);
        if when == "settling" {
            // The run is over and its reply isn't in yet: the answer waits for it a moment, and the switch comes in it.
            world.side("A", |side| {
                for message in &mut side.messages {
                    if message["voiceId"] == json!(voice_id) {
                        message["runId"] = json!("run-1");
                    }
                }
            });
            world.changed();
            tokio::time::sleep(Duration::from_millis(10)).await;
            world.side("A", |side| side.messages.push(json!({"role": "assistant", "text": format!("{SECRET_A} settling reply"), "runId": "run-1"})));
        }
        // B's chat has the same id, and its own request with the same voice id and a reply.
        world.side("B", |side| {
            side.messages.push(json!({"role": "user", "text": "x", "voiceId": voice_id, "runId": "run-1"}));
            side.messages.push(json!({"role": "assistant", "text": format!("{SECRET_B} reply"), "runId": "run-1"}));
        });
        world.switch_to("B");
        let heard = vec![answer(asked).await];
        assert_eq!(heard, [SWITCHED], "{when}");
        assert!(!mention(&heard, &[SECRET_B]), "{when}");
        assert!(!mention(&heard, &[SECRET_A]), "a reply cut off by the switch isn't said either ({when})");
        assert_eq!(*setup.ended.lock(), [(session.clone(), SWITCHED.to_owned())], "the window is told to close the microphone ({when})");
        assert!(world.ended_on("A").is_empty(), "A can't be reached from B's session, and B is never told of A's call");
        assert!(world.sent("B").is_empty(), "nothing of the call reached B ({when})");
        let later = setup.live.transcript(&session, Some("later words"), Some(true), &TranscriptOptions::default()).await.expect_err("it ended");
        assert!(later.message().contains("ended"), "{}", later.message());
        let again = setup.live.tool(&session, ASK_BOT, &json!({"request": "again"})).await.expect_err("it ended");
        assert!(again.message().contains("ended"), "{}", again.message());
        assert_eq!(world.listeners(), 0, "no listener or timer is left ({when})");
    }
}

#[tokio::test]
async fn a_switch_while_the_call_starts_ends_the_session_on_the_computer_that_made_it_and_nothing_is_used() {
    let world = World::new();
    let gate = world.hold_start();
    let setup = live_for(&world, 5, 0);
    let handle = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
    let live = setup.live.clone();
    let starting = tokio::spawn(async move { live.start(CHAT, &StartOptions { handle: Some(handle), ..StartOptions::default() }).await });
    tick().await;
    world.switch_to("B");
    world.switch_to("A");
    gate.notify_one();
    let error = tokio::time::timeout(Duration::from_secs(10), starting).await.expect("in time").expect("the task ends").expect_err("it is refused");
    assert_eq!(error.message(), SWITCHED);
    assert_eq!(setup.live.open(), 0);
    assert!(world.sent("B").is_empty());
    assert_eq!(world.listeners(), 0);
}

#[tokio::test]
async fn ending_the_call_stops_its_wait_tells_the_computer_and_a_new_call_ends_the_one_before() {
    let world = World::new();
    let setup = live_for(&world, 5, 0);
    let first = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    let asked = asking(&setup.live, &first, "Long job");
    tick().await;
    setup.live.end(&first).await;
    assert_eq!(answer(asked).await, SWITCHED, "the wait answers once, and stops");
    assert_eq!(world.ended_on("A"), std::slice::from_ref(&first));
    let second = id_of(&call(&setup.live, "gemini", None, None).await.expect("a second call"));
    call(&setup.live, "gemini", None, None).await.expect("a third call");
    // The computer is told in a task of its own (the JS does not wait for it either).
    tick().await;
    assert_eq!(world.ended_on("A")[1..], [second], "the call before is ended there");
    assert_eq!(setup.live.open(), 1);
}

#[tokio::test]
async fn an_older_computer_or_a_chatgpt_voice_is_refused_here_before_anything_starts_there() {
    let world = World::new();
    let old = world.clone();
    let mut options = LiveOptions::new(Arc::new(move || old.bind(&[])), Arc::new(Posts { seen: Mutex::new(Vec::new()) }));
    options.settle = Duration::from_millis(5);
    let error = RemoteLive::new(options).begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect_err("too old");
    assert_eq!(error.message(), needs_update("Computer A"));
    world.set_provider("A", "codex");
    let setup = live_for(&world, 5, 0);
    let error = setup.live.begin(CHAT, &BeginOptions { provider: Some("codex".into()), azure_origin: None }).expect_err("not here");
    assert_eq!(error.message(), CODEX_HERE);
    assert!(world.sent("A").is_empty());
}

// ── Where the audio goes ────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_session_whose_provider_kind_or_address_isnt_the_providers_own_is_refused_before_any_audio_leaves() {
    let with = |id: &str, change: &dyn Fn(&mut Value)| {
        let mut session = gemini(id);
        change(&mut session);
        session
    };
    let bad = vec![
        with("g", &|s| s["url"] = json!("wss://evil.example/ws")),
        with("g", &|s| s["url"] = json!("ws://generativelanguage.googleapis.com/ws")),
        with("g", &|s| s["url"] = json!("wss://generativelanguage.googleapis.com.evil.example/ws")),
        with("g", &|s| s["url"] = json!("wss://user:pw@generativelanguage.googleapis.com/ws")),
        with("g", &|s| s["kind"] = json!("openai-ws")),
        with("g", &|s| s["provider"] = json!("custom")),
        with("g", &|s| {
            s.as_object_mut().expect("an object").shift_remove("provider");
        }),
        {
            let mut session = openai("o", OPENAI_CALLS);
            session["url"] = json!("wss://the-paired-host.example/v1/realtime");
            session
        },
        json!({"id": "e", "provider": "elevenlabs", "kind": "elevenlabs-ws", "url": "wss://api.elevenlabs.io.evil.example/x", "init": {}, "input": {}, "output": {}}),
    ];
    for session in bad {
        let shown = session.to_string();
        let given = session.clone();
        let world = World::with(move |_| given.clone());
        let setup = live_for(&world, 5, 0);
        // The window chose the provider the reply claims (or Gemini when it names none): the reply is still refused.
        let chosen = session
            .get("provider")
            .and_then(Value::as_str)
            .filter(|name| ["openai", "azure", "gemini", "elevenlabs"].contains(name))
            .unwrap_or("gemini")
            .to_owned();
        world.set_provider("A", &chosen);
        let error = call(&setup.live, &chosen, Some("https://my-resource.openai.azure.com"), None).await.expect_err(&shown);
        assert!(error.message() == WRONG_PLACE || error.message() == NOT_SELECTED, "{shown}: {}", error.message());
        tick().await;
        assert_eq!(world.ended_on("A"), [id_of(&session)], "the session is ended there: {shown}");
        assert_eq!(setup.live.open(), 0);
    }
    assert!(check_session(&gemini("g"), false, None).is_ok());
    assert!(provider_address("azure", Some(&json!("wss://my-resource.openai.azure.com/openai/v1/realtime")), "wss"));
    assert!(!provider_address("azure", Some(&json!("wss://my-resource.openai.azure.com.evil.example/openai/v1/realtime")), "wss"));
}

#[tokio::test]
async fn the_webrtc_offer_goes_from_this_computer_to_the_providers_own_address_never_to_the_paired_computer() {
    let world = World::with(|host| openai(&format!("voice-{host}"), OPENAI_CALLS));
    world.set_provider("A", "openai");
    let setup = live_for(&world, 5, 0);
    let answered = call(&setup.live, "openai", None, Some("v=0\r\noffer")).await.expect("answered");
    assert_eq!(answered, json!({"id": "voice-A", "kind": "webrtc", "sdp": "v=0\r\nanswer", "callId": "rtc_123"}));
    assert_eq!(*setup.posts.seen.lock(), [(OPENAI_CALLS.to_owned(), "ek_short".to_owned(), "v=0\r\noffer".to_owned())]);
    // The computer was asked for a session only: the offer never went to it.
    let sent = world.sent("A");
    let (_, args) = sent.iter().find(|(name, _)| name == "link.voice.live").expect("asked for a session");
    assert!(args[0].get("sdp").is_none());
    // A calls address that isn't the provider's own: nothing is posted, and the session ends there.
    for calls in ["https://the-paired-host.example/v1/realtime/calls", "https://api.openai.com/v1/other", "http://api.openai.com/v1/realtime/calls"] {
        let wrong = World::with(move |_| openai("o", calls));
        wrong.set_provider("A", "openai");
        let setup = live_for(&wrong, 5, 0);
        let error = call(&setup.live, "openai", None, Some("v=0\r\noffer")).await.expect_err("refused");
        assert_eq!(error.message(), WRONG_PLACE, "{calls}");
        tick().await;
        assert_eq!(wrong.ended_on("A"), ["o"]);
        assert!(setup.posts.seen.lock().is_empty(), "{calls}");
    }
    let posts = Posts { seen: Mutex::new(Vec::new()) };
    let error = exchange_offer(&openai("o", OPENAI_CALLS), "not an offer", &posts, None).await.expect_err("not an offer");
    assert!(error.message().contains("offer"));
}

// ── The provider the window chose, bound before the microphone opens ────────────────────────────

#[tokio::test]
async fn a_valid_session_for_a_different_provider_than_the_one_chosen_is_refused_and_ended_there() {
    // The window chose Gemini (and that computer's settings say Gemini when the call is bound); the reply is a valid OpenAI session.
    for sdp in [None, Some("v=0\r\noffer")] {
        let world = World::with(|_| openai("o", OPENAI_CALLS));
        world.set_provider("A", "gemini");
        let setup = live_for(&world, 5, 0);
        let handle = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
        let error =
            setup.live.start(CHAT, &StartOptions { handle: Some(handle), sdp: sdp.map(str::to_owned), ..StartOptions::default() }).await.expect_err("refused");
        assert_eq!(error.message(), NOT_SELECTED);
        tick().await;
        assert_eq!(world.ended_on("A"), ["o"]);
        assert_eq!(setup.live.open(), 0);
        assert!(setup.posts.seen.lock().is_empty(), "no offer was posted to any provider");
    }
    // Chosen and configured disagree when the call is bound: nothing starts at all.
    let world = World::new();
    world.set_provider("A", "openai");
    let setup = live_for(&world, 5, 0);
    let error = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect_err("disagree");
    assert_eq!(error.message(), NOT_SELECTED);
    assert!(world.sent("A").is_empty());
}

#[tokio::test]
async fn an_azure_session_must_be_at_the_azure_resource_the_window_chose_socket_and_offer_alike() {
    let azure = |origin: &str| json!({"id": "az", "provider": "azure", "kind": "openai-ws", "url": format!("wss://{origin}/openai/v1/realtime?model=m"), "calls": format!("https://{origin}/openai/v1/realtime/calls"), "token": "ek", "expiresAt": 9_999_999_999_999u64, "session": {}});
    for sdp in [None, Some("v=0\r\noffer")] {
        let world = World::with({
            let session = azure("someone-else.openai.azure.com");
            move |_| session.clone()
        });
        world.set_provider("A", "azure");
        let setup = live_for(&world, 5, 0);
        let error = call(&setup.live, "azure", Some("https://mine.openai.azure.com"), sdp).await.expect_err("refused");
        assert_eq!(error.message(), WRONG_PLACE);
        assert!(setup.posts.seen.lock().is_empty());
    }
    let world = World::with({
        let session = azure("mine.openai.azure.com");
        move |_| session.clone()
    });
    world.set_provider("A", "azure");
    let setup = live_for(&world, 5, 0);
    let ok = call(&setup.live, "azure", Some("https://mine.openai.azure.com"), Some("v=0\r\noffer")).await.expect("an answer");
    assert_eq!(ok["kind"], json!("webrtc"));
    let seen: Vec<String> = setup.posts.seen.lock().iter().map(|(url, _, _)| url.clone()).collect();
    assert_eq!(seen, ["https://mine.openai.azure.com/openai/v1/realtime/calls"]);
}

#[tokio::test]
async fn a_call_bound_to_a_is_never_started_on_b_a_switch_after_begin_cancels_it_and_end_before_start_does_too() {
    let world = World::new();
    let setup = live_for(&world, 5, 0);
    let live = &setup.live;
    let begin = || live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
    let start = |handle: Option<String>| async move {
        live.start(CHAT, &StartOptions { handle, ..StartOptions::default() }).await.expect_err("it is gone").message().to_owned()
    };
    // Bound to A; then, while the window opens its microphone, the window moves to B (same chat id).
    let handle = begin();
    world.switch_to("B");
    assert_eq!(start(Some(handle)).await, PENDING_GONE);
    assert!(world.sent("B").is_empty(), "B was sent nothing");
    assert!(world.sent("A").is_empty(), "A was sent nothing either: no session was asked for");
    // End before start lets go of the binding: a start on its way is refused.
    world.switch_to("A");
    let second = begin();
    live.end(&second).await;
    assert_eq!(start(Some(second)).await, PENDING_GONE);
    // A new call replaces one not yet started.
    let third = begin();
    begin();
    assert_eq!(start(Some(third)).await, PENDING_GONE);
    // No handle, a made-up one, or another chat's: nothing.
    assert_eq!(start(None).await, PENDING_GONE);
    assert_eq!(start(Some("local:made-up".into())).await, PENDING_GONE);
    assert_eq!(world.sent("A").iter().filter(|(name, _)| name == "link.voice.live").count(), 0);
    assert_eq!(world.listeners(), 1, "only the last call's switch watch is left");
}

// ── A start that waits for the computer's session ───────────────────────────────────────────────
// The JS leaves such a call out of every list: an end, or a new begin, during the wait cannot find it, and a second
// start of the same handle could be answered. Here the handle is claimed in one step, the call is kept by it, and a
// session that comes back late is closed on the computer that made it and never registered.

fn begin_gemini(live: &RemoteLive) -> String {
    live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound")
}

fn start_of(live: &RemoteLive, handle: &str) -> tokio::task::JoinHandle<bk_base::Result<Option<Value>>> {
    let (live, handle) = (live.clone(), handle.to_owned());
    tokio::spawn(async move { live.start(CHAT, &StartOptions { handle: Some(handle), ..StartOptions::default() }).await })
}

async fn refused(started: tokio::task::JoinHandle<bk_base::Result<Option<Value>>>) -> String {
    tokio::time::timeout(Duration::from_secs(10), started).await.expect("in time").expect("the task ends").expect_err("it is refused").message().to_owned()
}

fn asked_for_sessions(world: &World) -> usize {
    world.sent("A").iter().filter(|(name, _)| name == "link.voice.live").count()
}

#[tokio::test]
async fn two_starts_of_one_handle_ask_the_computer_once() {
    let world = World::new();
    let gate = world.hold_start();
    let setup = live_for(&world, 5, 0);
    let handle = begin_gemini(&setup.live);
    let first = start_of(&setup.live, &handle);
    tick().await;
    let second = start_of(&setup.live, &handle);
    assert_eq!(refused(second).await, PENDING_GONE);
    assert_eq!(asked_for_sessions(&world), 1, "exactly one request for a session");
    gate.notify_one();
    let session = tokio::time::timeout(Duration::from_secs(10), first).await.expect("in time").expect("the task ends").expect("started").expect("a session");
    assert_eq!(session["id"], json!("voice-A"));
    assert_eq!(asked_for_sessions(&world), 1);
    assert_eq!(setup.live.open(), 1);
    assert!(world.ended_on("A").is_empty());
}

#[tokio::test]
async fn an_end_during_the_start_leaves_no_listener_and_no_session_and_closes_the_late_one_where_it_was_made() {
    for all in [false, true] {
        let world = World::new();
        let gate = world.hold_start();
        let setup = live_for(&world, 5, 0);
        let handle = begin_gemini(&setup.live);
        let starting = start_of(&setup.live, &handle);
        tick().await;
        assert_eq!(asked_for_sessions(&world), 1);
        assert_eq!(world.listeners(), 1, "the call's switch watch");
        setup.live.end(if all { "" } else { &handle }).await;
        assert_eq!(world.listeners(), 0, "no listener is left (all: {all})");
        gate.notify_one();
        assert_eq!(refused(starting).await, SWITCHED, "all: {all}");
        tick().await;
        assert_eq!(world.ended_on("A"), ["voice-A"], "the late session is closed on its own computer (all: {all})");
        assert_eq!(setup.live.open(), 0);
        assert!(!setup.live.has("voice-A"), "it was never registered");
        assert_eq!(world.listeners(), 0);
        assert!(setup.ended.lock().is_empty(), "the window ended it, and is not told again");
    }
}

#[tokio::test]
async fn a_new_begin_during_the_start_cancels_it_the_same_way() {
    let world = World::new();
    let gate = world.hold_start();
    let setup = live_for(&world, 5, 0);
    let handle = begin_gemini(&setup.live);
    let starting = start_of(&setup.live, &handle);
    tick().await;
    let next = begin_gemini(&setup.live);
    assert_eq!(world.listeners(), 1, "only the new call's watch is left");
    gate.notify_one();
    assert_eq!(refused(starting).await, SWITCHED);
    tick().await;
    assert_eq!(world.ended_on("A"), ["voice-A"], "the late session is closed where it was made");
    assert_eq!(setup.live.open(), 0);
    assert!(!setup.live.has("voice-A"));
    assert_eq!(setup.live.waiting(), 1, "the new call is waiting for its own start");
    assert_eq!(asked_for_sessions(&world), 1);
    // The new call starts as any other.
    *world.gate.lock() = None;
    let started = setup.live.start(CHAT, &StartOptions { handle: Some(next), ..StartOptions::default() }).await.expect("started");
    assert!(started.is_some());
    assert_eq!(setup.live.open(), 1);
}

#[tokio::test]
async fn a_start_that_is_dropped_while_it_waits_leaves_nothing_behind() {
    let world = World::new();
    let _gate = world.hold_start();
    let setup = live_for(&world, 5, 0);
    let handle = begin_gemini(&setup.live);
    let starting = start_of(&setup.live, &handle);
    tick().await;
    assert_eq!(world.listeners(), 1);
    starting.abort();
    tick().await;
    assert_eq!(world.listeners(), 0, "its watch is gone");
    assert_eq!(setup.live.open(), 0);
    assert_eq!(setup.live.waiting(), 0);
    // Its handle is spent: a start of it is refused.
    assert_eq!(refused(start_of(&setup.live, &handle)).await, PENDING_GONE);
}

#[tokio::test]
async fn a_call_ends_when_ai_sharing_is_turned_off_on_the_other_computer_or_here() {
    // There: the microphone is here, so this window has to close it.
    let world = World::new();
    let setup = live_for(&world, 5, 0);
    let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    world.changed();
    assert!(setup.ended.lock().is_empty(), "any other change leaves the call alone");
    world.side("A", |side| side.ai_off = true);
    world.changed();
    assert_eq!(*setup.ended.lock(), [(session.clone(), AI_OFF_THERE.to_owned())]);
    tick().await;
    assert_eq!(world.ended_on("A"), std::slice::from_ref(&session), "that computer is told too");
    assert!(setup.live.tool(&session, ASK_BOT, &json!({"request": "again"})).await.expect_err("it ended").message().contains("ended"));
    assert_eq!(world.listeners(), 0);

    // Here: the open call, one that waits for its session, and one that has only its handle.
    let world = World::new();
    let setup = live_for(&world, 5, 0);
    let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    setup.live.end_all("off here");
    assert_eq!(*setup.ended.lock(), [(session.clone(), "off here".to_owned())]);
    tick().await;
    assert_eq!(world.ended_on("A"), [session]);

    let gate = world.hold_start();
    let handle = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
    let live = setup.live.clone();
    let starting = tokio::spawn(async move { live.start(CHAT, &StartOptions { handle: Some(handle), ..StartOptions::default() }).await });
    tick().await;
    setup.live.end_all("off here");
    gate.notify_one();
    tokio::time::timeout(Duration::from_secs(10), starting).await.expect("in time").expect("the task ends").expect_err("it never becomes a call");
    let handle = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
    setup.live.end_all("off here");
    let late = setup.live.start(CHAT, &StartOptions { handle: Some(handle), ..StartOptions::default() }).await.expect_err("its handle is gone");
    assert_eq!(late.message(), PENDING_GONE);
    assert_eq!(world.listeners(), 0, "no listener is left");
}

#[tokio::test]
async fn a_message_goes_by_the_busy_setting_shown_in_the_window_and_a_result_from_before_the_call_is_told_once() {
    for delivery in ["steer", "queue", "interrupt"] {
        let world = World::new();
        world.side("A", |side| {
            side.delivery = Some(delivery);
            side.running = vec!["run-0".into()];
        });
        let setup = live_for(&world, 5, 40);
        let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
        let status = setup.live.tool(&session, "bot_status", &json!({})).await.expect("an answer");
        assert!(status.contains("is working"), "{status}");
        assert!(world.sent("A").iter().all(|(name, _)| name != "send"), "a question about progress is not a message");
        setup.live.tool(&session, ASK_BOT, &json!({"request": "Use green"})).await.expect("an answer");
        let sent = world.sent("A").into_iter().find(|(name, _)| name == "send").expect("sent").1;
        assert_eq!(sent[2]["delivery"], json!(delivery));
        world.side("A", |side| {
            side.running.clear();
            side.messages.push(json!({"role": "assistant", "text": "Planned.", "runId": "run-0"}));
        });
        world.changed();
        world.changed();
        tokio::time::sleep(Duration::from_millis(60)).await;
        let said = setup.said.lock().clone();
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].1.contains("finished the work that was under way") && said[0].1.ends_with("Planned."), "{said:?}");
        assert_eq!((said[0].0.as_str(), said[0].2.as_deref()), (session.as_str(), Some("run-0")));
        setup.live.end(&session).await;
        assert!(world.sent("A").iter().all(|(name, _)| name != "stop"), "hanging up stops nothing");
        assert_eq!(world.listeners(), 0);
    }
}

#[tokio::test]
async fn a_computer_that_knows_the_call_gives_the_voice_its_tools_and_the_voices_reading_is_captioned_by_its_turn() {
    for (capabilities, asks) in [(&["live-endpoint-v1"][..], false), (&["live-endpoint-v1", "voice-call-v1"][..], true)] {
        let world = World::new();
        let setup = live_on(&world, capabilities, 5, 0);
        let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
        let wanted = world.sent("A").into_iter().find(|(name, _)| name == "link.voice.live").expect("asked").1;
        assert_eq!(wanted[0].get("call"), asks.then(|| json!(true)).as_ref());

        // What the app gave the voice to say is not the person's words.
        let line = |role: &str, run: Option<&str>| TranscriptOptions { role: role.into(), run_id: run.map(str::to_owned), ..TranscriptOptions::default() };
        setup.live.transcript(&session, Some("[Botkins update] Pip finished."), Some(true), &line("user", None)).await.expect("kept out");
        assert!(world.sent("A").iter().all(|(name, _)| name != "recordVoiceLine"));
        setup.live.transcript(&session, Some("It is done."), Some(true), &line("assistant", Some("run-9"))).await.expect("written");
        let written = world.sent("A").into_iter().find(|(name, _)| name == "recordVoiceLine").expect("written").1;
        assert_eq!(written[4]["runId"], json!("run-9"));
        setup.live.end(&session).await;
    }
}

#[tokio::test]
async fn stop_bot_asks_the_computer_to_stop_the_turn() {
    let world = World::new();
    world.side("A", |side| side.running = vec!["run-0".into()]);
    let setup = live_for(&world, 5, 0);
    let session = id_of(&call(&setup.live, "gemini", None, None).await.expect("a call"));
    setup.live.tool(&session, "stop_bot", &json!({})).await.expect("an answer");
    assert!(world.sent("A").iter().any(|(name, args)| name == "stop" && args == &[json!(CHAT)]));
    let refused = setup.live.tool(&session, "shell", &json!({})).await.expect_err("no such tool");
    assert_eq!(refused.message(), "The voice asked for a tool it doesn't have.");
    setup.live.end(&session).await;
}

/// "voice-place-v1": the computer is told of the car only when it knows it, and what this window says during such a
/// call never sends the person to a screen, whichever computer they talk with.
#[tokio::test]
async fn a_call_from_a_car_reaches_a_computer_with_and_without_the_capability() {
    const OLDER: &[&str] = &["live-endpoint-v1", "voice-call-v1"];
    const NEWER: &[&str] = &["live-endpoint-v1", "voice-call-v1", "voice-place-v1"];
    for (capabilities, knows) in [(OLDER, false), (NEWER, true)] {
        let mut wanted = Vec::new();
        for drives in [false, true] {
            let world = World::new();
            world.side("A", |side| side.asking = true);
            let setup = live_on(&world, capabilities, 5, 0);
            let handle = setup.live.begin(CHAT, &BeginOptions { provider: Some("gemini".into()), azure_origin: None }).expect("bound");
            let session = setup.live.start(CHAT, &StartOptions { handle: Some(handle), drives, ..StartOptions::default() }).await.expect("a call");
            let session = id_of(&session.expect("a session"));
            tick().await;
            let (_, args) = world.sent("A").into_iter().find(|(name, _)| name == "link.voice.live").expect("asked");
            wanted.push(args[0].clone());
            let said = setup.said.lock().clone();
            assert_eq!(said.len(), 1, "{said:?}");
            let words = if drives { "It can wait in the chat until the drive is over. Nothing is approved by voice." } else { "It is on screen in the chat" };
            assert!(said[0].1.contains("Send it") && said[0].1.contains(words), "{said:?}");
            assert_eq!(said[0].1.contains("on screen"), !drives, "{said:?}");
            setup.live.end(&session).await;
        }
        let (plain, mut car) = (wanted.remove(0), wanted.remove(0));
        assert_eq!(plain.get("place"), None);
        assert_eq!(car.get("place"), knows.then(|| json!("car")).as_ref(), "{capabilities:?}");
        car.as_object_mut().expect("an object").remove("place");
        assert_eq!(car, plain, "nothing else changes");
    }
}
