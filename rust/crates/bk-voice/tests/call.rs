//! A voice call beside the bot's work (`bk_voice::call`), on a paused clock. The golden cases are shared with the
//! JavaScript (contracts/voice-call-v1.json), and the other tests are those of desktop/test/voice-call.test.mjs.

use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Json, Result, Value, json::json};
use bk_core::BoxFuture;
use bk_state::Message;
use bk_voice::{
    call::{
        CallHost, CallOptions, Floor, Sending, Snapshot, Told, UPDATE, VOICE_CALL, View, VoiceCall, ask_wait, call_tools, describe_call, is_status_question,
        is_stop_request,
    },
    desk::ask_bot,
};
use parking_lot::Mutex;
use tokio::sync::oneshot;

#[test]
fn worker_requests_are_announced_without_reading_their_contents_or_guessing_an_answer() {
    use bk_voice::call::asks_for_person;
    let worker = json!({"jobId":"job", "parentBotId":"parent"});
    let requests = [
        json!({"chatId":"c","id":"q","kind":"question","worker":worker,"askedBy":{"memberId":"caller"},"title":"private question"}),
        json!({"chatId":"c","id":"p","kind":"permission","worker":worker,"title":"private command"}),
    ];
    assert!(asks_for_person(&requests, "c", Some("other")).is_empty());
    let mine = asks_for_person(&requests, "c", Some("caller"));
    assert_eq!(mine.len(), 1);
    assert_eq!(mine[0].id, "q");
    assert!(mine[0].title.is_empty());
    let owner = Snapshot { asks: asks_for_person(&requests, "c", None), ..Snapshot::default() };
    assert_eq!(owner.asks.len(), 2);
    let spoken = describe_call(&owner.view(), "Pip");
    assert!(!spoken.contains("private"));
    assert!(spoken.contains("approval"));
    assert!(spoken.contains("question"));
    assert!(asks_for_person(&[], "c", None).is_empty());
}

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/voice-call-v1.json");
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
}

fn texts<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a str> {
    value.list(key).iter().map(|text| text.as_str().unwrap())
}

/// `pattern`, where `*` stands for anything.
fn like(text: &str, pattern: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    let Some((first, rest)) = parts.split_first() else { return false };
    let Some(mut left) = text.strip_prefix(first) else { return false };
    let Some((last, middle)) = rest.split_last() else { return left.is_empty() };
    for part in middle {
        let Some(at) = left.find(part) else { return false };
        left = &left[at + part.len()..];
    }
    left.ends_with(last)
}

/// Lets every task that is ready run.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(1)).await;
}

async fn pass(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms.max(1))).await;
}

/// What a send does to the chat before it answers.
type OnSend = Box<dyn Fn(&World, &str, &str) -> Result<Option<String>> + Send + Sync>;

/// What the voice makes of an update.
#[derive(Clone, Copy, PartialEq)]
enum Voice {
    Takes,
    CanNot,
    /// It takes its time: the test answers.
    Holds,
}

/// One chat and one call with it.
struct World {
    chat: Mutex<Value>,
    offline: Mutex<bool>,
    sent: Mutex<Vec<String>>,
    told: Mutex<Vec<(String, Option<String>)>>,
    stops: Mutex<usize>,
    voice: Mutex<Voice>,
    held: Mutex<VecDeque<(Told, oneshot::Sender<bool>)>>,
    on_send: Mutex<Option<OnSend>>,
    stop_ends: Mutex<Option<String>>,
    /// The send starts a command, which fails with this.
    fails_later: Mutex<Option<String>>,
    /// The Stop button fails with this.
    stop_fails: Mutex<Option<String>>,
    member: Option<String>,
    call: OnceLock<Weak<VoiceCall>>,
}

struct Held(Arc<World>);

impl CallHost for Held {
    fn read(&self, then: &mut dyn FnMut(&View<'_>)) {
        if *self.0.offline.lock() {
            return;
        }
        let snapshot = Snapshot::from_value(&self.0.chat.lock().clone());
        then(&snapshot.view());
    }

    fn send(&self, text: String, voice_id: String) -> BoxFuture<Result<Sending>> {
        self.0.sent.lock().push(text.clone());
        let hook = self.0.on_send.lock().take();
        let out = hook.as_ref().map_or(Ok(None), |hook| hook(&self.0, &text, &voice_id));
        *self.0.on_send.lock() = hook;
        let done = self.0.fails_later.lock().take().map(|why| Box::pin(async move { Err(bk_base::Error::new(why)) }) as BoxFuture<Result<()>>);
        Box::pin(async move { out.map(|delivery| Sending { delivery, done }) })
    }

    fn stop(&self) -> BoxFuture<Result<()>> {
        *self.0.stops.lock() += 1;
        if let Some(why) = self.0.stop_fails.lock().take() {
            return Box::pin(async move { Err(bk_base::Error::new(why)) });
        }
        if let Some(run) = self.0.stop_ends.lock().take() {
            self.0.apply(&json!({"chat": {"busy": false}, "run": {"id": run, "status": "Stopped"}}), "");
        }
        Box::pin(async { Ok(()) })
    }

    fn tell(&self, text: String, about: Told) -> BoxFuture<bool> {
        let voice = *self.0.voice.lock();
        match voice {
            Voice::Takes => {
                self.0.told.lock().push((text, about.run_id.clone()));
                Box::pin(async { true })
            }
            Voice::CanNot => Box::pin(async { false }),
            Voice::Holds => {
                let (answer, answered) = oneshot::channel();
                self.0.held.lock().push_back((about, answer));
                Box::pin(async move { answered.await.unwrap_or(false) })
            }
        }
    }

    fn mine(&self, message: &Message) -> bool {
        message.extra.at("author").text("memberId") == self.0.member.as_deref()
    }
}

fn merge(into: &mut Value, patch: &Value) {
    let into = into.as_object_mut().unwrap();
    for (key, value) in patch.as_object().into_iter().flatten() {
        into.insert(key.clone(), value.clone());
    }
}

impl World {
    /// `{ chat?, run?, messages? }`: the chat's own fields, a turn to patch or add, and messages to append. A message
    /// marked `mine` carries the voice id of the request.
    fn apply(&self, step: &Value, voice_id: &str) {
        {
            let mut chat = self.chat.lock();
            merge(&mut chat, step.at("chat"));
            let run = step.at("run");
            if run.is_object() {
                let runs = chat["runs"].as_array_mut().unwrap();
                match runs.iter_mut().find(|known| known.text("id") == run.text("id")) {
                    Some(known) => merge(known, run),
                    None => runs.insert(0, run.clone()),
                }
            }
            let working = chat.truthy("busy").then(|| chat.list("runs").iter().find(|run| run.text("status") == Some("Working")).cloned()).flatten();
            chat["run"] = working.unwrap_or(Value::Null);
            for message in step.list("messages") {
                let mut message = message.as_object().unwrap().clone();
                if message.remove("mine").is_some() {
                    message.insert("voiceId".to_owned(), json!(voice_id));
                }
                chat["messages"].as_array_mut().unwrap().push(Value::Object(message));
            }
        }
        if let Some(call) = self.call.get().and_then(Weak::upgrade) {
            call.changed();
        }
    }

    fn told(&self) -> Vec<String> {
        self.told.lock().iter().map(|(text, _)| text.clone()).collect()
    }

    fn sends(&self, hook: impl Fn(&World, &str, &str) -> Result<Option<String>> + Send + Sync + 'static) {
        *self.on_send.lock() = Some(Box::new(hook));
    }
}

fn world_of(start: &Value, member: Option<&str>) -> (Arc<World>, Arc<VoiceCall>) {
    made(start, member, false)
}

/// `drives`: the call is from a car.
fn made(start: &Value, member: Option<&str>, drives: bool) -> (Arc<World>, Arc<VoiceCall>) {
    let mut chat = json!({"busy": false, "runs": [], "messages": [], "asks": [], "queued": [], "from": 0});
    merge(&mut chat, start);
    if let Some(run) = chat.get("run").filter(|run| run.is_object()).cloned()
        && !chat.list("runs").iter().any(|known| known.text("id") == run.text("id"))
    {
        chat["runs"].as_array_mut().unwrap().push(run);
    }
    let world = Arc::new(World {
        chat: Mutex::new(chat),
        offline: Mutex::new(false),
        sent: Mutex::default(),
        told: Mutex::default(),
        stops: Mutex::new(0),
        voice: Mutex::new(Voice::Takes),
        held: Mutex::default(),
        on_send: Mutex::default(),
        stop_ends: Mutex::default(),
        fails_later: Mutex::default(),
        stop_fails: Mutex::default(),
        member: member.map(str::to_owned),
        call: OnceLock::new(),
    });
    let call = VoiceCall::new(Arc::new(Held(world.clone())), CallOptions { drives, ..CallOptions::new("Pip", Duration::from_secs(12)) });
    let _ = world.call.set(Arc::downgrade(&call));
    call.begin();
    (world, call)
}

fn world(start: Value) -> (Arc<World>, Arc<VoiceCall>) {
    world_of(&start, None)
}

/// Asks, and waits for the answer no longer than five seconds.
async fn ask(call: &Arc<VoiceCall>, text: &str, voice_id: &str) -> Option<String> {
    let (call, text, voice_id) = (call.clone(), text.to_owned(), voice_id.to_owned());
    let task = tokio::spawn(async move { call.ask(&text, move || voice_id).await });
    tokio::time::timeout(Duration::from_secs(5), task).await.ok().map(|answer| answer.unwrap())
}

fn working() -> Value {
    json!({"busy": true, "run": {"id": "r1", "status": "Working", "time": 1, "title": "Order seeds"}, "messages": [{"role": "user", "text": "Order seeds", "runId": "r1"}]})
}

fn finished(text: &str) -> Value {
    json!({"chat": {"busy": false}, "run": {"id": "r1", "status": "Completed"}, "messages": [{"role": "assistant", "text": text, "runId": "r1"}]})
}

#[test]
fn golden_tools_waits_and_the_plain_phrases_that_are_answered_without_the_bot() {
    let golden = golden();
    let mut tools = vec![ask_bot()];
    tools.extend(call_tools());
    assert_eq!(tools.iter().map(|tool| tool.text("name").unwrap()).collect::<Vec<_>>(), texts(&golden, "tools").collect::<Vec<_>>());
    assert_eq!(UPDATE, golden.text("updatePrefix").unwrap());
    assert_eq!(VOICE_CALL, "voice-call-v1");
    for (provider, ms) in golden.at("askWaitMs").as_object().unwrap() {
        assert_eq!(ask_wait(provider), Duration::from_millis(ms.as_u64().unwrap()), "{provider}");
    }
    for (group, check, expected) in [
        ("statusQuestions", is_status_question as fn(&str) -> bool, true),
        ("notStatusQuestions", is_status_question, false),
        ("stopRequests", is_stop_request, true),
        ("notStopRequests", is_stop_request, false),
    ] {
        assert!(texts(&golden, group).count() > 0, "{group}");
        for text in texts(&golden, group) {
            assert_eq!(check(text), expected, "{group}: {text:?}");
        }
    }
}

#[test]
fn golden_descriptions() {
    let golden = golden();
    let name = golden.text("name").unwrap();
    assert!(!golden.list("descriptions").is_empty());
    for case in golden.list("descriptions") {
        let snapshot = Snapshot::from_value(case.at("snapshot"));
        assert_eq!(describe_call(&snapshot.view(), name), case.text("text").unwrap(), "{}", case.text("name").unwrap());
    }
}

async fn flow(flow: &Value) {
    let name = flow.text("name").unwrap();
    let (world, call) = world(flow.at("start").clone());
    let mut voice = 0;
    for (at, step) in flow.list("steps").iter().enumerate() {
        let at = format!("{name}, step {}", at + 1);
        if let Some(offline) = step.at("offline").as_bool() {
            *world.offline.lock() = offline;
        }
        let mut answer = None;
        if step.truthy("hangUp") {
            call.end();
        }
        if step.text("tool") == Some("bot_status") {
            answer = Some(call.status());
        }
        if let Some(said) = step.text("ask") {
            voice += 1;
            let (then, delivery, words) = (step.at("then").clone(), step.text("delivery").map(str::to_owned), said.to_owned());
            world.sends(move |world, _, voice_id| {
                if then.truthy("queue") {
                    world.chat.lock()["queued"] = json!([{"id": "q1", "text": words, "voiceId": voice_id}]);
                }
                world.apply(&then, voice_id);
                Ok(delivery.clone())
            });
            let next = step.at("then").at("next").clone();
            if next.is_object() {
                let (world, voice_id) = (world.clone(), format!("v{voice}"));
                tokio::spawn(async move {
                    pass(1000).await;
                    world.apply(&next, &voice_id);
                });
            }
            *world.stop_ends.lock() = step.text("stopEnds").map(str::to_owned);
            answer = ask(&call, said, &format!("v{voice}")).await;
            assert!(answer.is_some(), "{at}: the voice isn't left waiting");
        } else {
            world.apply(step, &format!("v{voice}"));
        }
        pass(step.at("wait").as_u64().unwrap_or(0)).await;
        if let Some(pattern) = step.text("answer") {
            let answer = answer.as_deref().unwrap_or_default();
            assert!(like(answer, pattern), "{at}: {answer}");
        }
        if let Some(sent) = step.at("sent").as_u64() {
            assert_eq!(world.sent.lock().len() as u64, sent, "{at}");
        }
        if let Some(stops) = step.at("stops").as_u64() {
            assert_eq!(*world.stops.lock() as u64, stops, "{at}");
        }
        if let Some(patterns) = step.at("told").as_array() {
            let told = world.told();
            assert_eq!(told.len(), patterns.len(), "{at}: {told:?}");
            for (told, pattern) in told.iter().zip(patterns) {
                assert!(like(told, pattern.as_str().unwrap()), "{at}: {told}");
            }
        }
    }
    call.end();
    settle().await;
}

#[tokio::test(start_paused = true)]
async fn golden_flows() {
    let golden = golden();
    assert!(!golden.list("flows").is_empty());
    for case in golden.list("flows") {
        flow(case).await;
        // Nothing of the call is left running.
        pass(60_000).await;
        assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), 0, "{}", case.text("name").unwrap());
    }
}

#[tokio::test(start_paused = true)]
async fn a_result_that_waits_for_a_free_moment_is_given_to_the_person_who_asks_for_it_not_said_twice() {
    let (world, call) = world(working());
    *world.voice.lock() = Voice::Holds;
    world.apply(&finished("Ordered."), "");
    settle().await;
    let answer = ask(&call, "Is it done?", "v1").await.unwrap();
    assert!(like(&answer, "*finished the work that was under way*Ordered."), "{answer}");
    let (about, held) = world.held.lock().pop_front().unwrap();
    assert!(!about.wanted(), "it had been said already");
    let _ = held.send(false);
    pass(60_000).await;
    assert!(world.held.lock().is_empty(), "and isn't offered again");
    assert_eq!(world.sent.lock().len(), 0);
    let again = ask(&call, "How did that go?", "v2").await.unwrap();
    assert!(like(&again, "*isn't working on anything right now. It finished, and said: Ordered."), "{again}");
    assert_eq!(world.sent.lock().len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_voice_that_cant_be_told_yet_is_told_once_it_can() {
    let (world, _call) = world(working());
    *world.voice.lock() = Voice::CanNot;
    world.apply(&finished("Ordered."), "");
    pass(5000).await;
    assert!(world.told().is_empty());
    *world.voice.lock() = Voice::Takes;
    pass(5000).await;
    assert_eq!(world.told().len(), 1);
    assert_eq!(world.told.lock()[0].1.as_deref(), Some("r1"), "which written reply it reads");
}

#[tokio::test(start_paused = true)]
async fn a_message_typed_on_another_screen_is_answered_for_its_own_person_only() {
    let (world, _call) = world_of(&json!({"busy": false}), Some("ana"));
    world.apply(&json!({"chat": {"busy": true}, "run": {"id": "r1", "status": "Working", "time": 5}, "messages": [{"role": "user", "text": "Hello", "runId": "r1", "author": {"memberId": "ben"}}]}), "");
    world.apply(&finished("For Ben."), "");
    world.apply(&json!({"chat": {"busy": true}, "run": {"id": "r2", "status": "Working", "time": 6}, "messages": [{"role": "user", "text": "Hello", "runId": "r2", "author": {"memberId": "ana"}}]}), "");
    world.apply(
        &json!({"chat": {"busy": false}, "run": {"id": "r2", "status": "Completed"}, "messages": [{"role": "assistant", "text": "For Ana.", "runId": "r2"}]}),
        "",
    );
    settle().await;
    let told = world.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(like(&told[0], "*has answered a message in the chat.*For Ana."), "{}", told[0]);
}

#[tokio::test(start_paused = true)]
async fn the_end_of_a_turn_can_come_before_its_reply() {
    let (world, _call) = world(working());
    world.apply(&json!({"chat": {"busy": false}, "run": {"id": "r1", "status": "Completed"}}), "");
    pass(500).await;
    assert!(world.told().is_empty(), "the reply is waited for, not reported missing");
    world.apply(&json!({"messages": [{"role": "assistant", "text": "Ordered.", "runId": "r1"}]}), "");
    pass(5000).await;
    let told = world.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].ends_with("Ordered."));
}

#[tokio::test(start_paused = true)]
async fn a_reply_that_comes_before_its_send_returned_answers_the_request_and_isnt_said_again() {
    let (world, call) = world(json!({}));
    world.sends(|world, text, voice_id| {
        world.apply(&json!({"chat": {"busy": true}, "run": {"id": "r1", "status": "Working", "time": 5}, "messages": [{"role": "user", "text": text, "runId": "r1", "voiceId": voice_id}]}), voice_id);
        world.apply(&finished("Quick."), voice_id);
        Ok(None)
    });
    assert_eq!(ask(&call, "Hello", "v1").await.unwrap(), "Quick.");
    pass(60_000).await;
    assert!(world.told().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_send_that_fails_says_so_and_leaves_nothing_waiting() {
    let (world, call) = world(json!({}));
    world.sends(|_, _, _| Err(bk_base::Error::new("That computer is not connected.")));
    assert_eq!(ask(&call, "Hello", "v1").await.unwrap(), "The message didn't reach the bot: That computer is not connected.");
    call.end();
    settle().await;
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), 0);
}

#[test]
fn anything_shaped_like_a_key_stays_out_of_what_a_voice_provider_is_told() {
    let secret = format!("sk-{}", "a1B2".repeat(8));
    let mut chat = working();
    chat["messages"] = json!([{"role": "user", "text": format!("Use {secret} for it"), "runId": "r1"}]);
    chat["intent"] = json!(format!("Calling with {}", "Zz9".repeat(20)));
    let text = describe_call(&Snapshot::from_value(&chat).view(), "Pip");
    assert!(!text.contains(&secret) && !text.contains("Zz9Zz9"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn an_update_waits_for_the_person_and_the_voice_then_goes_one_at_a_time() {
    let floor = Floor::new();
    let said = Arc::new(Mutex::new(Vec::new()));
    let say = |word: &'static str| {
        let said = said.clone();
        floor.say(move || {
            said.lock().push(word);
            Box::pin(async { true })
        })
    };
    let heard = || said.lock().clone();
    floor.person(true);
    let first = tokio::spawn(say("one"));
    let second = tokio::spawn(say("two"));
    pass(5000).await;
    assert!(heard().is_empty(), "the person speaks");
    floor.person(false);
    pass(1000).await;
    for _ in 0..3 {
        floor.voice(true, Duration::ZERO);
        pass(2000).await;
    }
    assert!(heard().is_empty(), "the voice answers them first");
    floor.voice(false, Duration::from_secs(2));
    pass(2000).await;
    assert!(heard().is_empty(), "its sound still plays");
    pass(1500).await;
    assert_eq!(heard(), ["one"]);
    pass(1000).await;
    assert_eq!(heard(), ["one"], "the voice says the first");
    pass(5000).await;
    assert_eq!(heard(), ["one", "two"]);
    assert!(first.await.unwrap() && second.await.unwrap());
    floor.person(true);
    let late = say("three");
    floor.end();
    assert!(!late.await);
    pass(1000).await;
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), 0);
}

/// What a floor let through, each with the time it was told, counted from the start.
struct Hall {
    floor: Arc<Floor>,
    told: Arc<Mutex<Vec<(&'static str, Duration)>>>,
    began: tokio::time::Instant,
}

impl Hall {
    fn new() -> Self {
        Self { floor: Floor::new(), told: Arc::default(), began: tokio::time::Instant::now() }
    }

    /// Offers words, as the call does with an answer that is there.
    fn offer(&self, word: &'static str) {
        let (told, began) = (self.told.clone(), self.began);
        tokio::spawn(self.floor.say(move || {
            told.lock().push((word, began.elapsed()));
            Box::pin(async { true })
        }));
    }

    fn told(&self) -> Vec<&'static str> {
        self.told.lock().iter().map(|(word, _)| *word).collect()
    }
}

#[tokio::test(start_paused = true)]
async fn a_line_of_the_person_that_is_never_finished_holds_an_answer_for_seconds_only() {
    let hall = Hall::new();
    hall.floor.person(true); // "Check the news"
    hall.floor.person(false);
    hall.floor.person(true); // "." on its own, and nothing that ends it
    pass(1000).await;
    hall.offer("the news");
    pass(1500).await;
    assert!(hall.told().is_empty(), "they may go on");
    pass(6500).await;
    assert_eq!(hall.told(), ["the news"], "within 8 seconds");
    pass(60_000).await;
    assert_eq!(hall.told(), ["the news"], "and once");
}

#[tokio::test(start_paused = true)]
async fn a_line_of_the_voice_that_is_never_finished_holds_an_answer_until_its_sound_is_over() {
    for (sound, by) in [(0, 8000), (12, 18_000)] {
        let hall = Hall::new();
        hall.floor.voice(true, Duration::from_secs(sound));
        hall.offer("the answer");
        pass((sound * 1000).max(3000)).await;
        assert!(hall.told().is_empty(), "its sound still plays, or its words may go on: {sound}");
        pass(by - (sound * 1000).max(3000)).await;
        assert_eq!(hall.told(), ["the answer"], "{sound}");
    }
}

#[tokio::test(start_paused = true)]
async fn words_that_keep_coming_keep_the_floor() {
    let hall = Hall::new();
    hall.floor.person(true);
    hall.offer("the answer");
    for _ in 0..10 {
        pass(2000).await;
        assert!(hall.told().is_empty(), "the person still speaks");
        hall.floor.person(true);
    }
    hall.floor.person(false);
    pass(3500).await;
    assert!(hall.told().is_empty(), "the voice answers them first");
    pass(1000).await;
    assert_eq!(hall.told(), ["the answer"]);
    pass(60_000).await;
    assert_eq!(hall.told(), ["the answer"]);
}

#[tokio::test(start_paused = true)]
async fn a_tool_of_the_voice_counts_as_the_voice_speaking_however_long_it_runs() {
    let hall = Hall::new();
    let tool = hall.floor.tool();
    let other = hall.floor.tool();
    hall.offer("the answer");
    pass(40_000).await;
    drop(other);
    pass(10_000).await;
    assert!(hall.told().is_empty(), "one still runs");
    drop(tool);
    pass(3500).await;
    assert!(hall.told().is_empty(), "the voice first says what the tool answered");
    pass(1000).await;
    assert_eq!(hall.told(), ["the answer"]);
}

/// What an error says can name a screen, so from a car it isn't passed on.
const POINTS_AT_A_SCREEN: &str = "ChatGPT isn't signed in. Sign in to ChatGPT under Settings › Model providers.";

#[tokio::test(start_paused = true)]
async fn from_a_car_words_that_didnt_reach_the_bot_are_said_without_the_error() {
    let (world, call) = made(&working(), None, true);
    world.sends(|_, _, _| Err(bk_base::Error::new(POINTS_AT_A_SCREEN)));
    let answer = ask(&call, "Add tomatoes", "v1").await.unwrap();
    assert_eq!(answer, "The message didn't reach the bot. Try again in a moment, or leave it until the drive is over.");
    call.end();
}

#[tokio::test(start_paused = true)]
async fn from_a_car_work_that_failed_is_said_without_the_error() {
    let (world, call) = made(&working(), None, true);
    world.apply(&json!({"chat": {"busy": false}, "run": {"id": "r1", "status": "Failed", "detail": POINTS_AT_A_SCREEN}}), "");
    pass(5000).await;
    assert_eq!(
        world.told(),
        [
            "[Botkins update] Pip has finished the work that was under way. Tell the person this, as Pip: Pip couldn't finish that. The reason is in the chat, for after the drive."
        ]
    );
    assert!(!call.status().contains("Settings"), "{}", call.status());
    call.end();
}

#[tokio::test(start_paused = true)]
async fn from_a_car_a_command_that_failed_is_said_without_the_error() {
    let (world, call) = made(&json!({}), None, true);
    *world.fails_later.lock() = Some(POINTS_AT_A_SCREEN.to_owned());
    let answer = ask(&call, "/compact", "v1").await.unwrap();
    // A command's error is only logged, so nothing says it is in the chat.
    assert_eq!(answer, "Pip couldn't do that. Try again in a moment, or leave it until the drive is over.");
    call.end();
}

#[tokio::test(start_paused = true)]
async fn from_a_car_a_stop_that_failed_is_said_without_the_error() {
    let (world, call) = made(&working(), None, true);
    *world.stop_fails.lock() = Some(POINTS_AT_A_SCREEN.to_owned());
    assert_eq!(call.stop_work().await, "Pip wasn't stopped. Try again in a moment, or leave it until the drive is over.");
    call.end();
}

#[tokio::test(start_paused = true)]
async fn without_a_car_an_error_is_said_as_it_is() {
    let (world, call) = world(working());
    world.sends(|_, _, _| Err(bk_base::Error::new(POINTS_AT_A_SCREEN)));
    let answer = ask(&call, "Add tomatoes", "v1").await.unwrap();
    assert_eq!(answer, format!("The message didn't reach the bot: {POINTS_AT_A_SCREEN}"));
    *world.stop_fails.lock() = Some(POINTS_AT_A_SCREEN.to_owned());
    assert_eq!(call.stop_work().await, format!("Pip wasn't stopped: {POINTS_AT_A_SCREEN}"));
    call.end();
}

/// An approval that comes while `ask_bot` waits is its answer.
#[tokio::test(start_paused = true)]
async fn from_a_car_the_answer_to_ask_bot_lets_an_approval_wait() {
    let (world, call) = made(&json!({}), None, true);
    world.sends(|world, _, voice_id| {
        world.apply(&json!({"chat": {"busy": true}, "run": {"id": "r1", "status": "Working", "time": 2}, "messages": [{"mine": true, "role": "user", "text": "Order seeds", "runId": "r1"}]}), voice_id);
        Ok(None)
    });
    let asked = tokio::spawn({
        let call = call.clone();
        async move { ask(&call, "Order seeds", "v1").await }
    });
    pass(500).await;
    world.apply(&json!({"chat": {"asks": [{"id": "a1", "kind": "permission", "title": "Pay 12 dollars"}]}}), "v1");
    assert_eq!(
        asked.await.unwrap().unwrap(),
        "Pip needs your approval before it can go on: Pay 12 dollars. It can wait in the chat until the drive is over. Nothing is approved by voice. I will tell you what Pip says once it is answered."
    );
    call.end();
}
