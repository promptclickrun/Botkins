//! A voice call from a car ("voice-place-v1"): the golden cases of contracts/voice-place-v1.json, through
//! `link.voice.live` with every voice provider. The phone runs the same file (mobile/tests/car.test.ts).

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Result, Value, json::json};
use bk_core::{Args, BoxFuture, Call, Caller, Device, Headless, Opening, Registry, Workspace};
use bk_state::{Bot, Chat};
use bk_voice::{
    feature::{Config, Voices, install},
    net::{Http, Request, Response, Unreachable},
    rules::LIVE_PROVIDERS,
    voice::{Adapter, CodexAnswer, CodexHelper, CodexLive},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// Every provider's answer to the start of a session, and what it was asked.
#[derive(Default)]
struct Providers {
    asked: AtomicUsize,
}

impl Http for Providers {
    fn send(&self, request: Request) -> BoxFuture<std::result::Result<Response, Unreachable>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let answer = [
            ("/realtime/client_secrets", r#"{"value":"ek_1","expires_at":1700000600}"#),
            ("auth_tokens", r#"{"name":"auth/tokens/one"}"#),
            ("/convai/tools", r#"{"id":"tool1"}"#),
            ("/convai/agents/create", r#"{"agent_id":"agent1"}"#),
            ("get-signed-url", r#"{"signed_url":"wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent1"}"#),
        ]
        .into_iter()
        .find(|(part, _)| request.url.contains(part))
        .unwrap_or_else(|| panic!("asked for {}", request.url))
        .1;
        Box::pin(async move { Ok(Response { status: 200, headers: BTreeMap::new(), body: answer.as_bytes().to_vec(), complete: true }) })
    }
}

/// A ChatGPT voice that keeps what it was started with and what it was told.
#[derive(Default)]
struct Codex {
    started: Mutex<Vec<CodexLive>>,
    said: Mutex<Vec<String>>,
}

impl CodexHelper for Codex {
    fn signed_in(&self) -> bool {
        true
    }
    fn refresh(&self) -> BoxFuture<bool> {
        Box::pin(async { true })
    }
    fn voices(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn live(&self, request: CodexLive) -> BoxFuture<Result<CodexAnswer>> {
        let number = {
            let mut started = self.started.lock();
            started.push(request);
            started.len()
        };
        Box::pin(async move { Ok(CodexAnswer { id: format!("codex-{number}"), sdp: "v=0\r\nanswer".to_owned() }) })
    }
    fn preview(&self, _sdp: String, _voice: Option<String>) -> BoxFuture<Result<CodexAnswer>> {
        Box::pin(async { Err(bk_base::Error::new("no preview here")) })
    }
    fn say(&self, _id: &str, text: &str) -> BoxFuture<bool> {
        self.said.lock().push(text.to_owned());
        Box::pin(async { true })
    }
    fn end(&self, _id: &str) {}
}

struct Helpers(Arc<Codex>);

impl Adapter for Helpers {
    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        Some(self.0.clone())
    }
    fn permit(&self) -> Result<()> {
        Ok(())
    }
}

struct Rig {
    _tmp: tempfile::TempDir,
    ws: Arc<Workspace>,
    voices: Arc<Voices>,
    http: Arc<Providers>,
    codex: Arc<Codex>,
}

fn rig() -> Rig {
    let tmp = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: tmp.path().join("data"),
        version: "1.2.3".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "b1".into(), name: "Pip".into(), ..Bot::default() });
        state.bots_mut().push(Bot { id: "b2".into(), name: "Moss".into(), ..Bot::default() });
        state.add_chat(Chat { id: "c1".into(), bot_id: "b1".into(), bot_ids: Some(vec!["b1".into(), "b2".into()]), ..Chat::default() });
    }
    let (http, codex) = (Arc::new(Providers::default()), Arc::new(Codex::default()));
    let mut registry = Registry::default();
    let config = Config {
        http: Some(http.clone()),
        adapter: Arc::new(Helpers(codex.clone())),
        handoff: Some(Duration::from_secs(1)),
        platform: "darwin",
        ..Config::default()
    };
    let voices = install(&ws, &mut registry, config).unwrap();
    ws.set_registry(registry);
    voices.voice.set(&json!({"providers": {"azure": {"endpoint": "https://example.openai.azure.com"}}})).unwrap();
    for provider in ["openai", "azure", "gemini", "elevenlabs"] {
        voices.voice.set_key(&json!(provider), &json!("made-up-test-key")).unwrap();
    }
    Rig { _tmp: tmp, ws, voices, http, codex }
}

/// `link.voice.live` from a phone, for Pip in the chat unless `more` says otherwise.
async fn live(rig: &Rig, provider: &str, more: Value) -> Result<Value> {
    let mut input = json!({"chatId": "c1", "botId": "b1", "provider": provider});
    let fields = input.as_object_mut().unwrap();
    for (key, value) in more.as_object().into_iter().flatten() {
        fields.insert(key.clone(), value.clone());
    }
    if provider == "codex" {
        fields.insert("sdp".to_owned(), json!("v=0\r\noffer"));
    }
    let caller = Caller { person: bk_core::OWNER.into(), device: Some(Device { id: "d1".into(), kind: "phone".into() }) };
    rig.ws.call(Call { ws: rig.ws.clone(), method: "link.voice.live".into(), args: Args(vec![input]), caller, cancel: CancellationToken::new() }).await
}

/// What the voice of that session was told at its start, as each provider is given it.
fn instructions(rig: &Rig, provider: &str, session: &Value) -> String {
    let text = match provider {
        "openai" | "azure" => session.at("session").at("session").text("instructions").map(str::to_owned),
        "gemini" => session.at("setup").at("setup").at("systemInstruction").at("parts")[0].text("text").map(str::to_owned),
        "elevenlabs" => session.at("init").at("conversation_config_override").at("agent").at("prompt").text("prompt").map(str::to_owned),
        "codex" => rig.codex.started.lock().last().map(|request| request.instructions.clone()),
        other => panic!("a provider this test doesn't know: {other}"),
    };
    text.unwrap_or_else(|| panic!("no instructions for {provider}: {session}"))
}

async fn told(rig: &Rig, provider: &str, more: Value) -> String {
    let session = live(rig, provider, more).await.unwrap_or_else(|error| panic!("{provider}: {}", error.message()));
    instructions(rig, provider, &session)
}

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/voice-place-v1.json");
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
}

fn texts<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a str> {
    value.list(key).iter().map(|text| text.as_str().unwrap())
}

fn drives_by_the_contract(golden: &Value, text: &str, when: &str) {
    let drives = golden.at("instructions").at("drives");
    assert!(texts(drives, "says").count() > 0 && texts(drives, "neverSays").count() > 0);
    for phrase in texts(drives, "says") {
        assert!(text.contains(phrase), "{when}: says {phrase:?}\n{text}");
    }
    for phrase in texts(drives, "neverSays") {
        assert!(!text.to_lowercase().contains(phrase), "{when}: never says {phrase:?}\n{text}");
    }
}

#[tokio::test]
async fn the_contracts_requests_with_every_provider() {
    let golden = golden();
    assert_eq!(golden.text("capability"), Some("voice-place-v1"));
    assert!(!golden.list("requests").is_empty());
    for provider in LIVE_PROVIDERS {
        for call in [true, false] {
            let rig = rig();
            let before = told(&rig, provider, json!({"call": call})).await;
            for case in golden.list("requests") {
                let when = format!("{provider}, call {call}: {}", case.text("name").unwrap());
                let mut more = json!({"call": call});
                for (key, value) in case.at("input").as_object().into_iter().flatten() {
                    more.as_object_mut().unwrap().insert(key.clone(), value.clone());
                }
                if !case.truthy("ok") {
                    let (asked, started) = (rig.http.asked.load(Ordering::SeqCst), rig.codex.started.lock().len());
                    let error = live(&rig, provider, more).await.expect_err(&when);
                    assert_eq!(error.message(), "That place isn't known.", "{when}");
                    assert_eq!((rig.http.asked.load(Ordering::SeqCst), rig.codex.started.lock().len()), (asked, started), "{when}: nothing was asked");
                } else if case.truthy("drives") {
                    drives_by_the_contract(&golden, &told(&rig, provider, more).await, &when);
                } else {
                    assert_eq!(told(&rig, provider, more).await, before, "{when}");
                }
            }
        }
    }
}

#[tokio::test]
async fn any_other_value_is_refused_and_a_call_that_goes_on_stays() {
    let rig = rig();
    let id = live(&rig, "openai", json!({"place": "car"})).await.unwrap().text("id").unwrap().to_owned();
    for place in [Value::Null, json!(""), json!("Car"), json!("boat"), json!(true), json!(1), json!({}), json!(["car"])] {
        let error = live(&rig, "openai", json!({"place": place})).await.expect_err(&place.to_string());
        assert_eq!(error.message(), "That place isn't known.", "{place}");
        assert!(rig.voices.voice.session(&id).is_some(), "{place}: the call that goes on stays");
    }
}

/// The two paragraphs about calls, word for word as they were before a call could be from a car.
const WITH_TOOLS: &str = "The person can talk with you while Pip works. For how it is going, what is done or what is happening, call bot_status and answer from it in a sentence or two: it is instant. Never use ask_bot for that, and never answer it from memory. When they correct, add to or change what Pip is doing, call ask_bot at once with their words. It says whether Pip took that in now or whether it waits: say exactly that, and never that something is changed or done before you are told so. Call stop_bot only when they clearly ask to stop the work. Hanging up doesn't stop it.";
const UPDATES: &str = "A message that starts with [Botkins update] comes from the app, not from the person. Tell the person what it says, once, in your own words, and call no tool for it. When it says Pip needs an approval or an answer, the person gives it on their screen: you can't approve or answer for them.";

#[tokio::test]
async fn a_call_without_a_place_is_as_it_was() {
    for provider in LIVE_PROVIDERS {
        let rig = rig();
        let with = told(&rig, provider, json!({"call": true})).await;
        // The ChatGPT voice gets the tools and their rules whatever the client says.
        assert!(with.ends_with(&format!("\n\n{WITH_TOOLS}\n\n{UPDATES}")), "{provider}: {with}");
        let without = told(&rig, provider, json!({})).await;
        assert!(without.ends_with(&format!("\n\n{UPDATES}")), "{provider}: {without}");
        for text in [with, without] {
            assert!(text.starts_with("You are the voice of Pip,"), "{provider}: {text}");
            assert!(!text.contains("driv"), "{provider}: {text}");
        }
    }
}

#[tokio::test]
async fn instructions_made_again_are_for_the_car_only_when_the_call_says_so() {
    let golden = golden();
    for provider in LIVE_PROVIDERS {
        let rig = rig();
        let plain = told(&rig, provider, json!({"call": true})).await;
        let car = json!({"call": true, "place": "car"});
        let first = told(&rig, provider, car.clone()).await;
        // A reconnect or a new session asks again.
        assert_eq!(told(&rig, provider, car.clone()).await, first, "{provider}");
        // Another bot of the chat.
        let mut other = car;
        other.as_object_mut().unwrap().insert("botId".to_owned(), json!("b2"));
        let moss = told(&rig, provider, other).await;
        assert!(moss.contains("You are the voice of Moss,"), "{provider}: {moss}");
        drives_by_the_contract(&golden, &moss, provider);
        // And one without a place afterwards is not from a car.
        assert_eq!(told(&rig, provider, json!({"call": true})).await, plain, "{provider}");
    }
}

/// Opens a request that waits for the person.
fn wait_for(rig: &Rig, kind: &str, title: &str) {
    let mut view = Map::new();
    for (key, value) in [("chatId", "c1"), ("kind", kind), ("title", title)] {
        view.insert(key.to_owned(), json!(value));
    }
    rig.ws.asks.guest_ask(&rig.ws, view);
}

const REQUESTS: [(&str, &str); 3] = [("permission", "Pay 12 dollars"), ("question", "Which day"), ("form", "Your address")];

/// The sentences of the contract: what a call says of an approval without a place, and from a car.
fn approval_words(golden: &Value) -> (String, String) {
    let case = &golden.list("words")[0];
    (case.text("from").unwrap().to_owned(), case.text("to").unwrap().to_owned())
}

#[tokio::test]
async fn requests_that_wait_as_a_call_begins_can_wait_until_the_drive_is_over() {
    let golden = golden();
    let (screen, car) = approval_words(&golden);
    for provider in LIVE_PROVIDERS {
        let rig = rig();
        for (kind, title) in REQUESTS {
            wait_for(&rig, kind, title);
        }
        let plain = told(&rig, provider, json!({"call": true})).await;
        assert!(plain.contains(&screen), "{provider}: {plain}");
        let text = told(&rig, provider, json!({"call": true, "place": "car"})).await;
        drives_by_the_contract(&golden, &text, provider);
        assert!(text.contains(&car), "{provider}: {text}");
        for title in ["Which day", "Your address"] {
            let asks = format!("Pip has a question for you: {title}. It can wait in the chat until the drive is over. Nothing is approved by voice.");
            assert!(text.contains(&asks), "{provider}: {text}");
        }
    }
}

/// A ChatGPT voice is told by this computer while the call goes on.
#[tokio::test(start_paused = true)]
async fn a_chatgpt_voice_is_told_of_a_request_in_the_words_for_a_car() {
    let golden = golden();
    let (screen, car) = approval_words(&golden);
    for drives in [false, true] {
        let rig = rig();
        let more = if drives { json!({"place": "car"}) } else { json!({}) };
        let id = live(&rig, "codex", more).await.unwrap().text("id").unwrap().to_owned();
        let started = rig.codex.started.lock().last().cloned().unwrap();
        assert_eq!(started.drives, drives);
        // As the ChatGPT helper says which chat its session is for.
        assert!(rig.voices.desk.note_session(&id, &json!("c1"), None, None, started.drives).await);
        for (kind, title) in REQUESTS {
            wait_for(&rig, kind, title);
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
        let said = rig.codex.said.lock().clone();
        assert_eq!(said.len(), 3, "{said:?}");
        let status = rig.voices.desk.live_tool(&id, "bot_status", &json!({})).await.unwrap();
        if drives {
            assert_eq!(said[0], format!("[Botkins update] {car} I will tell you what Pip says once it is answered."));
            for text in said.iter().chain([&status]) {
                for phrase in texts(golden.at("instructions").at("drives"), "neverSays") {
                    assert!(!text.to_lowercase().contains(phrase), "{phrase:?}: {text}");
                }
                assert!(text.contains("can wait in the chat until the drive is over. Nothing is approved by voice."), "{text}");
            }
        } else {
            assert_eq!(said[0], format!("[Botkins update] {screen} I will tell you what Pip says once you have."));
            assert!(status.contains(&screen), "{status}");
        }
        rig.voices.desk.close().await;
    }
}
