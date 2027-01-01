//! The desk (`desktop/voicedesk.mjs`): a live voice that talks while the bot works, reading aloud,
//! and what the page may do. The provider is a fake, the engine is a fake, the workspace is a real
//! one in a temporary folder.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, json::json};
use bk_core::{Begin, BoxFuture, Engine, Headless, Host, Opening, Sent, Turn, Workspace, ai_sharing::AI_OFF_HERE};
use bk_state::{Bot, Chat, Message, Run};
use bk_voice::{
    call::call_tools,
    desk::{Desk, DeskOptions, Said, Shell, Speech, ask_bot},
    live::{About, LiveRequest, Preview, PreviewRequest},
    net::{Http, Request, Response, Unreachable},
    voice::{Adapter, CodexAnswer, CodexHelper, CodexLive, Options, Voice},
};
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// A provider that always says the same, and keeps what it was asked.
#[derive(Default)]
struct Quiet {
    answer: Mutex<(u16, String)>,
    asked: Mutex<Vec<Request>>,
}

impl Http for Quiet {
    fn send(&self, request: Request) -> BoxFuture<std::result::Result<Response, Unreachable>> {
        self.asked.lock().push(request);
        let (status, text) = self.answer.lock().clone();
        Box::pin(async move { Ok(Response { status, headers: BTreeMap::new(), body: text.into_bytes(), complete: true }) })
    }
}

/// An engine that adds the person's message to the chat and waits for the test to end the turn.
#[derive(Default)]
struct Engine1 {
    sent: Mutex<Vec<(String, Map)>>,
    ends: Mutex<Vec<watch::Sender<Option<Result<()>>>>>,
    runs: AtomicUsize,
}

impl Engine for Engine1 {
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        let number = self.runs.fetch_add(1, Ordering::SeqCst) + 1;
        let run = format!("run-{number}");
        {
            let mut state = ws.write();
            let mut message = Message { role: "user".into(), text: Some(text.to_owned()), run_id: Some(run.clone()), ..Message::default() };
            if let Some(id) = options.get("voiceId") {
                message.extra.insert("voiceId".to_owned(), id.clone());
            }
            state.chat_mut(chat).expect("a chat").messages.push(message);
            state.add_run(Run { id: run.clone(), chat_id: chat.to_owned(), status: "Working".into(), ..Run::default() });
        }
        let turn = Turn::new(ws, Begin { chat_id: chat.to_owned(), run_id: run.clone(), bot_id: "b1".into(), ..Begin::default() });
        ws.active.begin(&mut ws.write(), &turn);
        self.sent.lock().push((text.to_owned(), options));
        let (tell, over) = watch::channel(None);
        self.ends.lock().push(tell);
        Ok(Sent { run: Some(run), queued: false, over: Some(over) })
    }
}

struct Dictation(AtomicUsize);

impl Shell for Dictation {
    fn dictate(&self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

struct Rig {
    _tmp: tempfile::TempDir,
    ws: Arc<Workspace>,
    http: Arc<Quiet>,
    engine: Arc<Engine1>,
    voice: Arc<Voice>,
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
    let engine = Arc::new(Engine1::default());
    ws.put_engine(engine.clone());
    {
        let mut state = ws.write();
        let mut bot = Bot {
            id: "b1".into(),
            name: "Pip".into(),
            role: Some("Engineering partner".into()),
            instructions: Some("Be brief and direct.".into()),
            ..Bot::default()
        };
        bot.extra.insert("name".to_owned(), json!("Pip"));
        state.bots_mut().push(bot);
        state.add_chat(Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() });
    }
    let http = Arc::new(Quiet::default());
    *http.answer.lock() = (200, r#"{"value":"ek_1","expires_at":1700000600}"#.to_owned());
    let voice = Voice::new(Options::new(tmp.path().join("voice"), http.clone()));
    voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    voice.set_key(&json!("openai"), &json!("sk-test-desk-key")).unwrap();
    Rig { _tmp: tmp, ws, http, engine, voice }
}

fn desk(rig: &Rig, handoff: Duration) -> Arc<Desk> {
    Desk::new(DeskOptions { voice: rig.voice.clone(), ws: Arc::downgrade(&rig.ws), platform: "darwin", shell: None, notes: None, handoff: Some(handoff) })
}

fn assistant(rig: &Rig, run: &str, text: &str, interim: bool) {
    let mut state = rig.ws.write();
    let message = Message {
        role: "assistant".into(),
        text: Some(text.to_owned()),
        run_id: Some(run.to_owned()),
        bot_id: Some("b1".into()),
        interim: interim.then_some(true),
        ..Message::default()
    };
    state.chat_mut("c1").unwrap().messages.push(message);
}

fn finish(rig: &Rig, number: usize, status: &str, detail: Option<&str>, ended: Result<()>) {
    {
        let mut state = rig.ws.write();
        let run = state.run_mut(&format!("run-{number}")).unwrap();
        run.status = status.to_owned();
        run.detail = detail.map(str::to_owned);
    }
    if let Some(turn) = rig.ws.active.get("c1") {
        rig.ws.active.end(&mut rig.ws.write(), &turn);
    }
    let _ = rig.engine.ends.lock()[number - 1].send(Some(ended));
}

#[tokio::test]
async fn a_live_session_gets_the_bots_name_role_and_its_three_tools() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let session = desk.start_live("c1", None).await.unwrap();
    assert_eq!(session.text("kind"), Some("openai-ws"));
    assert_eq!(session.text("provider"), Some("openai"));
    let mut tools = vec![ask_bot()];
    tools.extend(call_tools());
    assert_eq!(session.at("tools"), &Value::Array(tools));
    let id = session.text("id").unwrap();
    assert!(desk.is_own(id));
    assert_eq!(desk.chat_of(id).as_deref(), Some("c1"));
    assert!(desk.has_own_live());

    // What the provider was sent: the instructions with the bot and the call's rules, and the tools.
    let sent = rig.http.asked.lock().last().cloned().unwrap();
    let bk_voice::net::Body::Text(body) = sent.body else { panic!("a text body") };
    let body: Value = serde_json::from_str(&body).unwrap();
    let instructions = body.at("session").text("instructions").unwrap().to_owned();
    assert!(instructions.contains("Pip") && instructions.contains("Engineering partner") && instructions.contains("Be brief and direct."), "{instructions}");
    assert!(instructions.contains("Hanging up doesn't stop it"), "{instructions}");
    let names: Vec<_> = body.at("session").at("tools").as_array().unwrap().iter().filter_map(|tool| tool.text("name")).collect();
    assert_eq!(names, ["ask_bot", "bot_status", "stop_bot"]);
    assert!(!format!("{:?}", sent.url).contains("sk-test-desk-key"));

    desk.end_live(id).await;
    assert!(!desk.is_own(id));
    assert!(!desk.has_own_live());
    desk.close().await;
}

#[tokio::test]
async fn ask_bot_sends_a_normal_message_and_answers_with_the_reply_ready_to_speak() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let id = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    let tool = tokio::spawn({
        let desk = desk.clone();
        let id = id.clone();
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "  What is on my calendar?  "})).await }
    });
    for _ in 0..100 {
        if !rig.engine.sent.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(rig.engine.sent.lock()[0].0, "What is on my calendar?");
    assert!(rig.engine.sent.lock()[0].1.get("voiceId").is_some());
    assistant(&rig, "run-1", "Your **calendar** has [a call](https://example.com/x) at noon.", false);
    finish(&rig, 1, "Completed", None, Ok(()));
    let said = tool.await.unwrap().unwrap();
    assert_eq!(said, "Your calendar has a call at noon.");
    desk.close().await;
}

#[tokio::test]
async fn the_voice_is_told_when_a_tool_is_not_its_own_or_the_request_is_empty_or_the_call_ended() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let id = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    assert_eq!(desk.live_tool(&id, "shell", &json!({})).await.unwrap_err().message(), "The voice asked for a tool it doesn't have.");
    assert_eq!(desk.live_tool(&id, "ask_bot", &json!({"request": "   "})).await.unwrap(), "The request was empty.");
    assert_eq!(rig.engine.sent.lock().len(), 0);
    desk.end_live(&id).await;
    assert_eq!(desk.live_tool(&id, "ask_bot", &json!({"request": "hi"})).await.unwrap_err().message(), "That live voice session has ended.");
    assert!(desk.live_tool("live-nothing", "ask_bot", &json!({"request": "hi"})).await.is_err());
    desk.close().await;
}

#[tokio::test]
async fn a_turn_that_takes_long_is_not_waited_out_in_silence_and_a_question_about_it_starts_no_turn() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_millis(60));
    let id = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    let first = desk.live_tool(&id, "ask_bot", &json!({"request": "Do the long thing"})).await.unwrap();
    assert_eq!(first, "Pip is still working on it. I will tell you when it is done.");
    // Asking how it goes is answered here, from the chat.
    let asked = desk.live_tool(&id, "ask_bot", &json!({"request": "Is it done?"})).await.unwrap();
    assert!(asked.contains("Pip is working on this request: \"Do the long thing\""), "{asked}");
    let status = desk.live_tool(&id, "bot_status", &json!({})).await.unwrap();
    assert_eq!(status, asked);
    assert_eq!(rig.engine.sent.lock().len(), 1);

    // It ends; nothing could tell the voice, so the reply comes with its next question about it.
    assistant(&rig, "run-1", "All done.", false);
    finish(&rig, 1, "Completed", None, Ok(()));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let later = desk.live_tool(&id, "bot_status", &json!({})).await.unwrap();
    assert!(later.contains("All done."), "{later}");
    assert_eq!(rig.engine.sent.lock().len(), 1);
    desk.close().await;
}

#[tokio::test]
async fn a_turn_that_fails_says_why_and_one_that_says_nothing_says_so() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let id = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();

    let failing = tokio::spawn({
        let (desk, id) = (desk.clone(), id.clone());
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "one"})).await }
    });
    while rig.engine.ends.lock().is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    finish(&rig, 1, "Failed", Some("The provider is out of credit."), Err(bk_base::Error::new("The provider is out of credit.")));
    assert_eq!(failing.await.unwrap().unwrap(), "Pip couldn't finish that: The provider is out of credit.");

    let quiet = tokio::spawn({
        let (desk, id) = (desk.clone(), id.clone());
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "two"})).await }
    });
    while rig.engine.ends.lock().len() < 2 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    finish(&rig, 2, "Completed", None, Ok(()));
    assert_eq!(quiet.await.unwrap().unwrap(), "The bot didn't answer that. Its reply, if any, is in the chat.");

    let stopped = tokio::spawn({
        let (desk, id) = (desk.clone(), id.clone());
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "three"})).await }
    });
    while rig.engine.ends.lock().len() < 3 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assistant(&rig, "run-3", "Partial update", true);
    finish(&rig, 3, "Stopped", Some("You stopped it."), Ok(()));
    assert_eq!(stopped.await.unwrap().unwrap(), "Pip was stopped before it finished.");
    desk.close().await;
}

#[tokio::test]
async fn the_answer_is_the_request_s_own_reply_and_an_update_alone_still_counts() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let id = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    assistant(&rig, "run-0", "An older answer", false);
    let asked = tokio::spawn({
        let (desk, id) = (desk.clone(), id.clone());
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "one"})).await }
    });
    while rig.engine.ends.lock().is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // Only an update, and no final message follows: it is the reply.
    assistant(&rig, "run-1", "Working on it", true);
    finish(&rig, 1, "Completed", None, Ok(()));
    assert_eq!(asked.await.unwrap().unwrap(), "Working on it");
    desk.close().await;
}

#[tokio::test]
async fn reading_aloud_uses_this_computers_voice_or_the_providers_in_parts() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    // "This computer" is the default: the page speaks it.
    assert_eq!(desk.speak("Hello **there**", None, None, None).await.unwrap(), Speech::Device);
    assert_eq!(desk.speak("   ", None, None, None).await.unwrap_err().message(), "There is nothing to read aloud.");

    rig.voice.set(&json!({"tts": {"provider": "openai"}})).unwrap();
    *rig.http.answer.lock() = (200, "ID3 audio bytes".to_owned());
    let sentence = "This is a sentence of some length that goes on. ";
    let long = sentence.repeat(180);
    let Speech::Parts(parts) = desk.speak(&long, None, None, None).await.unwrap() else { panic!("parts") };
    assert!(parts.len() >= 3, "{} parts", parts.len());
    assert!(parts.iter().all(|part| part.format == "mp3" && !part.audio.is_empty()));
    // Every request is one part: none of them over 4,000 characters, and none cut mid-sentence.
    for request in rig.http.asked.lock().iter() {
        let bk_voice::net::Body::Text(body) = &request.body else { panic!("a text body") };
        let body: Value = serde_json::from_str(body).unwrap();
        let input = body.text("input").unwrap();
        assert!(input.encode_utf16().count() <= 4000);
        assert!(input.ends_with('.'));
    }
    desk.close().await;
}

#[tokio::test]
async fn manual_reading_uses_the_author_model_and_voice_or_inherits_both() {
    let rig = rig();
    rig.voice.set(&json!({"tts": {"provider": "openai", "model": "tts-1", "voice": "alloy"}})).unwrap();
    *rig.http.answer.lock() = (200, "ID3 audio bytes".to_owned());
    let own = json!({"tts": {"provider": "openai", "model": "tts-1-hd", "voice": "nova"}});
    rig.ws.write().bots_mut()[0].extra.insert("voice".to_owned(), own);
    let desk = desk(&rig, Duration::from_secs(5));
    for (author, model, voice) in [(Some("b1"), "tts-1-hd", "nova"), (None, "tts-1", "alloy")] {
        desk.speak("Read this.", None, None, author).await.unwrap();
        let request = rig.http.asked.lock().last().cloned().unwrap();
        let bk_voice::net::Body::Text(body) = request.body else { panic!("a text body") };
        let sent: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(sent.text("model"), Some(model));
        assert_eq!(sent.text("voice"), Some(voice));
    }
    desk.close().await;
}

#[tokio::test]
async fn a_bots_own_voice_goes_over_the_shared_one_for_that_bot_only() {
    let rig = rig();
    rig.voice.set(&json!({"tts": {"provider": "openai", "voice": "alloy"}})).unwrap();
    *rig.http.answer.lock() = (200, "ID3 audio bytes".to_owned());
    {
        let mut state = rig.ws.write();
        state.bots_mut()[0].extra.insert("voice".to_owned(), json!({"tts": {"provider": "device"}, "live": {"provider": "openai", "voice": "marin"}}));
        let mut other = Bot { id: "b2".into(), name: "Rex".into(), ..Bot::default() };
        other.extra.insert("name".to_owned(), json!("Rex"));
        state.bots_mut().push(other);
    }
    let desk = desk(&rig, Duration::from_secs(5));
    assert_eq!(desk.speak("Hello", None, None, Some("b1")).await.unwrap(), Speech::Device);
    assert!(matches!(desk.speak("Hello", None, None, Some("b2")).await.unwrap(), Speech::Parts(_)));
    assert!(matches!(desk.speak("Hello", None, None, None).await.unwrap(), Speech::Parts(_)));
    assert!(desk.bot_voice(Some("b1")).is_some());
    assert!(desk.bot_voice(Some("b2")).is_none());

    // And its live voice: marin, for the one bot.
    *rig.http.answer.lock() = (200, r#"{"value":"ek_1","expires_at":1700000600}"#.to_owned());
    desk.start_live("c1", None).await.unwrap();
    let sent = rig.http.asked.lock().last().cloned().unwrap();
    let bk_voice::net::Body::Text(body) = sent.body else { panic!("a text body") };
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body.at("session").at("audio").at("output").text("voice"), Some("marin"));
    desk.close().await;
}

#[tokio::test]
async fn the_settings_never_hold_a_key_and_a_recording_is_checked_before_it_goes() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    let settings = desk.settings().await;
    assert_eq!(settings.at("ready").as_bool(), Some(true));
    assert_eq!(settings.at("providers").at("openai").at("hasKey").as_bool(), Some(true));
    assert_eq!(settings.at("device"), &json!({"stt": false, "tts": true}));
    assert!(!settings.to_string().contains("sk-test-desk-key"));

    assert_eq!(desk.transcribe(Vec::new(), "wav", None, None).await.unwrap_err().message(), "There was nothing to hear. Try again.");
    assert_eq!(desk.transcribe(vec![1, 2, 3], "ogg", None, None).await.unwrap_err().message(), "That recording's format isn't supported.");
    assert_eq!(desk.transcribe(vec![0; 25 * 1024 * 1024 + 1], "mp3", None, None).await.unwrap_err().message(), "That recording is over 25 MB.");
    assert_eq!(rig.http.asked.lock().iter().filter(|request| request.url.contains("transcriptions")).count(), 0);

    rig.voice.set(&json!({"stt": {"provider": "openai"}})).unwrap();
    *rig.http.answer.lock() = (200, r#"{"text":"  hello there  "}"#.to_owned());
    assert_eq!(desk.transcribe(vec![1, 2, 3], "mp3", None, None).await.unwrap(), "hello there");
    // A recording bound to another destination goes nowhere.
    let moved = desk.transcribe(vec![1, 2, 3], "mp3", None, Some(json!({"provider": "elevenlabs", "target": "sha256:other"}))).await.unwrap_err();
    assert!(moved.message().starts_with("Speech to text changed in Settings"), "{}", moved.message());
    assert_eq!(rig.http.asked.lock().iter().filter(|request| request.url.contains("transcriptions")).count(), 1);
    desk.close().await;
}

#[tokio::test]
async fn dictation_starts_only_where_this_computer_has_its_own() {
    let rig = rig();
    let shell = Arc::new(Dictation(AtomicUsize::new(0)));
    let with = |platform: &'static str, shell: Option<Arc<dyn Shell>>| {
        Desk::new(DeskOptions { voice: rig.voice.clone(), ws: Arc::downgrade(&rig.ws), platform, shell, notes: None, handoff: Some(Duration::from_secs(5)) })
    };
    assert_eq!(with("darwin", Some(shell.clone())).start_dictation(), json!({"started": true, "platform": "darwin"}));
    assert_eq!(shell.0.load(Ordering::SeqCst), 1);
    assert_eq!(with("linux", Some(shell.clone())).start_dictation(), json!({"started": false, "platform": "linux"}));
    assert_eq!(with("darwin", None).start_dictation(), json!({"started": false, "platform": "darwin"}));
    assert_eq!(shell.0.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_chat_that_is_gone_or_has_no_bot_cannot_start_a_call() {
    let rig = rig();
    let desk = desk(&rig, Duration::from_secs(5));
    assert!(desk.start_live("nope", None).await.is_err());
    rig.ws.write().add_chat(Chat { id: "c2".into(), bot_id: "gone".into(), ..Chat::default() });
    assert_eq!(desk.start_live("c2", None).await.unwrap_err().message(), "That chat's bot is gone.");
    desk.close().await;
}

/// The window: it keeps what it was told, and its microphone is open until it hears that its call ended.
#[derive(Default)]
struct Page {
    told: Mutex<Vec<Value>>,
}

struct Shown(Arc<Page>);

impl Host for Shown {
    fn window_send(&self, channel: &str, value: Value) -> bool {
        assert_eq!(channel, "live-voice");
        self.0.told.lock().push(value);
        true
    }
}

/// A stand-in for ChatGPT's live voice, which runs in this process and hears until it is ended.
#[derive(Default)]
struct Codex {
    count: AtomicUsize,
    open: Mutex<Vec<String>>,
    /// While set, an answer waits for it: the call is still being made.
    hold: Mutex<Option<Arc<tokio::sync::Notify>>>,
    /// What the app gave a voice to say, and when.
    said: Mutex<Vec<(String, tokio::time::Instant)>>,
}

impl Codex {
    fn answer(self: Arc<Self>, name: &'static str) -> BoxFuture<Result<CodexAnswer>> {
        let hold = self.hold.lock().clone();
        Box::pin(async move {
            if let Some(hold) = hold {
                hold.notified().await;
            }
            let id = format!("{name}-{}", self.count.fetch_add(1, Ordering::SeqCst) + 1);
            self.open.lock().push(id.clone());
            Ok(CodexAnswer { id, sdp: "v=0\r\nanswer".to_owned() })
        })
    }
}

struct Helped(Arc<Codex>);

impl CodexHelper for Helped {
    fn signed_in(&self) -> bool {
        true
    }
    fn refresh(&self) -> BoxFuture<bool> {
        Box::pin(async { true })
    }
    fn voices(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn live(&self, _request: CodexLive) -> BoxFuture<Result<CodexAnswer>> {
        self.0.clone().answer("codex")
    }
    fn preview(&self, _sdp: String, _voice: Option<String>) -> BoxFuture<Result<CodexAnswer>> {
        self.0.clone().answer("preview")
    }
    fn say(&self, _id: &str, text: &str) -> BoxFuture<bool> {
        self.0.said.lock().push((text.to_owned(), tokio::time::Instant::now()));
        Box::pin(async { true })
    }
    fn end(&self, id: &str) {
        self.0.open.lock().retain(|open| open != id);
    }
}

/// The app's adapter: what the person chose is asked of the workspace each time.
struct Asking(std::sync::Weak<Workspace>, Arc<dyn CodexHelper>);

impl Adapter for Asking {
    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        Some(self.1.clone())
    }
    fn permit(&self) -> Result<()> {
        self.0.upgrade().map_or(Ok(()), |ws| ws.require_ai_sharing())
    }
}

fn sharing(ws: &Arc<Workspace>, choice: &str) {
    ws.write().settings_mut().put("aiSharing", json!(choice));
}

#[tokio::test]
async fn every_open_call_and_preview_ends_when_ai_sharing_is_turned_off_and_none_starts_until_it_is_allowed() {
    let mut rig = rig();
    let page = Arc::new(Page::default());
    rig.ws = Workspace::open(Opening {
        dir: rig._tmp.path().join("shown"),
        version: "1.2.3".into(),
        host: Arc::new(Shown(page.clone())),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    {
        let mut state = rig.ws.write();
        state.bots_mut().push(Bot { id: "b1".into(), name: "Pip".into(), ..Bot::default() });
        for id in ["c1", "c2", "c3"] {
            state.add_chat(Chat { id: id.into(), bot_id: "b1".into(), ..Chat::default() });
        }
    }
    let codex = Arc::new(Codex::default());
    let mut options = Options::new(rig._tmp.path().join("voice"), rig.http.clone());
    options.adapter = Arc::new(Asking(Arc::downgrade(&rig.ws), Arc::new(Helped(codex.clone()))));
    rig.voice = Voice::new(options);
    let desk = desk(&rig, Duration::from_secs(5));
    let through = |provider: &str, chat: &str| LiveRequest {
        provider: Some(json!(provider)),
        sdp: (provider == "codex").then(|| json!("v=0 offer")),
        about: Some(About { chat_id: Some(chat.to_owned()), bot_id: Some("b1".into()), device_id: Some("phone".into()), ..About::default() }),
        ..LiveRequest::default()
    };

    // The window's call goes straight to OpenAI, a phone's goes through ChatGPT here, and a voice is being tried out.
    let own = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    let phone = rig.voice.live(through("codex", "c2")).await.unwrap().text("id").unwrap().to_owned();
    let Preview::Webrtc { id: tried, .. } =
        rig.voice.preview_live(PreviewRequest { provider: Some(json!("codex")), sdp: Some(json!("v=0 offer")), ..Default::default() }).await.unwrap()
    else {
        panic!("a preview")
    };
    assert_eq!(*codex.open.lock(), [phone.clone(), tried.clone()]);

    let began = std::time::Instant::now();
    sharing(&rig.ws, "deny");
    desk.turn_off().await;
    assert!(began.elapsed() < Duration::from_secs(2));
    let ended = |id: &str| json!({"sessionId": id, "type": "ended", "reason": AI_OFF_HERE});
    assert_eq!(*page.told.lock(), [ended(&own), ended(&tried)], "the window closes its own microphone; a phone's call is not the window's");
    assert!(codex.open.lock().is_empty(), "nobody listens any more");
    for id in [&own, &phone, &tried] {
        assert!(rig.voice.session(id).is_none());
    }
    assert!(!desk.has_own_live());

    // Nothing starts, and a call that was being made when the person said no is ended before anybody has it.
    assert_eq!(desk.start_live("c1", None).await.unwrap_err().message(), AI_OFF_HERE);
    sharing(&rig.ws, "allow");
    let hold = Arc::new(tokio::sync::Notify::new());
    *codex.hold.lock() = Some(hold.clone());
    let making = tokio::spawn({
        let (voice, request) = (rig.voice.clone(), through("codex", "c3"));
        async move { voice.live(request).await }
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    sharing(&rig.ws, "deny");
    desk.turn_off().await;
    hold.notify_one();
    assert_eq!(making.await.unwrap().unwrap_err().message(), AI_OFF_HERE);
    assert!(codex.open.lock().is_empty());

    sharing(&rig.ws, "allow");
    let again = desk.start_live("c1", None).await.unwrap().text("id").unwrap().to_owned();
    assert!(desk.is_own(&again));
    desk.close().await;
}

#[tokio::test(start_paused = true)]
async fn a_late_answer_reaches_a_chatgpt_voice_though_the_persons_last_words_never_end() {
    let mut rig = rig();
    let codex = Arc::new(Codex::default());
    let mut options = Options::new(rig._tmp.path().join("chatgpt"), rig.http.clone());
    options.adapter = Arc::new(Asking(Arc::downgrade(&rig.ws), Arc::new(Helped(codex.clone()))));
    rig.voice = Voice::new(options);
    sharing(&rig.ws, "allow");
    let desk = desk(&rig, Duration::from_secs(1));
    let request = LiveRequest {
        provider: Some(json!("codex")),
        sdp: Some(json!("v=0 offer")),
        about: Some(About { chat_id: Some("c1".into()), bot_id: Some("b1".into()), device_id: Some("phone".into()), ..About::default() }),
        ..LiveRequest::default()
    };
    let id = rig.voice.live(request).await.unwrap().text("id").unwrap().to_owned();
    desk.note_session(&id, &json!("c1"), None, None, false).await;
    let person =
        |text: &'static str, is_final: bool| desk.heard(&id, text, is_final, Said { role: "user", item: None, replace: false, started: false, run_id: None });

    person("Check the news", false).await;
    person("Check the news", true).await;
    desk.live_tool(&id, "ask_bot", &json!({"request": "Check the news"})).await.unwrap();
    assert!(codex.said.lock().is_empty(), "the tool answered that the bot still works");
    person(".", false).await;
    assistant(&rig, "run-1", "It rains in Paris.", false);
    finish(&rig, 1, "Completed", None, Ok(()));
    let there = tokio::time::Instant::now();
    tokio::time::sleep(Duration::from_secs(60)).await;
    let said = codex.said.lock().clone();
    assert_eq!(said.len(), 1, "once: {said:?}");
    assert!(said[0].0.contains("It rains in Paris."), "{said:?}");
    assert!(said[0].1.duration_since(there) < Duration::from_secs(8), "after {:?}", said[0].1.duration_since(there));
    desk.close().await;
}
