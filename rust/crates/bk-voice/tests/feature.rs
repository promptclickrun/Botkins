//! What the host registers for voice (`feature::install`): calls by name through a real workspace,
//! the field the apps show, and what a bot going away or the host stopping does. The provider is a
//! fake; the workspace lives in a temporary folder.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use base64::Engine as _;
use bk_base::{Json, Result, Value, json::json};
use bk_core::{Args, Begin, BoxFuture, Call, Caller, Device, Feature, Headless, Opening, Registry, Turn, Workspace};
use bk_state::{Bot, Chat, Message, Run};
use bk_voice::{
    feature::{Config, Voices, install},
    net::{Body, Http, Request, Response, Unreachable},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// A provider that always gives a client secret, and keeps what it was asked.
#[derive(Default)]
struct Mint {
    asked: Mutex<Vec<Request>>,
}

impl Http for Mint {
    fn send(&self, request: Request) -> BoxFuture<std::result::Result<Response, Unreachable>> {
        self.asked.lock().push(request);
        Box::pin(async {
            Ok(Response { status: 200, headers: BTreeMap::new(), body: br#"{"value":"ek_1","expires_at":1700000600}"#.to_vec(), complete: true })
        })
    }
}

struct Rig {
    _tmp: tempfile::TempDir,
    ws: Arc<Workspace>,
    voices: Arc<Voices>,
    http: Arc<Mint>,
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
        state.add_chat(Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() });
    }
    let http = Arc::new(Mint::default());
    let mut registry = Registry::default();
    let config = Config { http: Some(http.clone()), handoff: Some(Duration::from_secs(1)), platform: "darwin", ..Config::default() };
    let voices = install(&ws, &mut registry, config).unwrap();
    ws.set_registry(registry);
    Rig { _tmp: tmp, ws, voices, http }
}

fn phone(id: &str) -> Caller {
    Caller { person: bk_core::OWNER.into(), device: Some(Device { id: id.into(), kind: "phone".into() }) }
}

async fn ask(rig: &Rig, method: &str, args: Vec<Value>, caller: Caller) -> Result<Value> {
    rig.ws.call(Call { ws: rig.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() }).await
}

async fn local(rig: &Rig, method: &str, args: Vec<Value>) -> Result<Value> {
    ask(rig, method, args, Caller::local()).await
}

fn base64_of(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[tokio::test]
async fn every_call_the_window_and_a_phone_make_is_answered() {
    let rig = rig();
    let registry = rig.ws.registry();
    for method in [
        "voiceSettings",
        "setVoice",
        "setVoiceKey",
        "voiceOptions",
        "transcribe",
        "speak",
        "localVoiceModels",
        "installLocalVoiceModel",
        "cancelLocalVoiceModel",
        "removeLocalVoiceModel",
        "previewLocalVoiceModel",
        "previewLiveVoice",
        "startDictation",
        "beginLiveVoice",
        "beginDictation",
        "endDictation",
        "startLiveVoice",
        "liveVoiceTranscript",
        "liveVoiceTool",
        "endLiveVoice",
        "botVoiceContext",
        "rebuildBotVoiceContext",
        "link.voice.set",
        "link.voice.key",
        "link.voice.options",
        "link.voice.transcribe",
        "link.voice.sttDestination",
        "link.voice.speak",
        "link.voice.models.list",
        "link.voice.models.plan",
        "link.voice.models.install",
        "link.voice.models.status",
        "link.voice.models.cancel",
        "link.voice.models.remove",
        "link.voice.models.preview",
        "link.voice.live",
        "link.voice.endLive",
        "link.voice.previewLive",
    ] {
        assert!(registry.has(method), "{method} is not registered");
    }
}

#[tokio::test]
async fn the_voice_field_is_shown_and_follows_a_change() {
    let rig = rig();
    let shown = rig.ws.registry().shown().iter().find(|shown| shown.name == "voice").expect("a voice field");
    assert_eq!(shown.from, &["voice"]);
    let made = (shown.make)(&rig.ws, &rig.ws.read());
    assert_eq!(&made, &rig.voices.voice.settings());
    // A key is saved but never shown.
    local(&rig, "setVoiceKey", vec![json!("openai"), json!("sk-made-up-feature-key")]).await.unwrap();
    let made = (shown.make)(&rig.ws, &rig.ws.read());
    assert!(!made.to_string().contains("sk-made-up-feature-key"));
    assert_eq!(made.at("providers").at("openai").at("hasKey").as_bool(), Some(true));
}

#[tokio::test]
async fn a_phone_sets_voice_and_gets_nothing_back() {
    let rig = rig();
    let answer = ask(&rig, "link.voice.set", vec![json!({"live": {"provider": "openai"}})], phone("d1")).await.unwrap();
    assert_eq!(answer, Value::Null);
    assert_eq!(rig.voices.voice.settings().at("live").text("provider"), Some("openai"));
}

#[tokio::test]
async fn a_key_from_a_phone_must_be_a_key() {
    let rig = rig();
    for args in [vec![json!("openai")], vec![json!("openai"), json!("")], vec![json!("openai"), json!(7)], vec![json!("openai"), json!("k".repeat(4001))]] {
        let error = ask(&rig, "link.voice.key", args, phone("d1")).await.unwrap_err();
        assert_eq!(error.message(), "That isn't a key.");
    }
    assert!(!rig.voices.voice.has_key("openai"));
    assert_eq!(ask(&rig, "link.voice.key", vec![json!("openai"), json!("sk-made-up-phone-key")], phone("d1")).await.unwrap(), Value::Null);
    assert!(rig.voices.voice.has_key("openai"));
    // Null takes the key away, as it does in the window.
    assert_eq!(ask(&rig, "link.voice.key", vec![json!("openai"), Value::Null], phone("d1")).await.unwrap(), Value::Null);
    assert!(!rig.voices.voice.has_key("openai"));
}

#[tokio::test]
async fn a_recording_from_a_phone_has_limits() {
    let rig = rig();
    let nothing = ask(&rig, "link.voice.transcribe", vec![json!({"audio": "", "format": "wav"})], phone("d1")).await.unwrap_err();
    assert_eq!(nothing.message(), "There was nothing to hear.");
    let missing = ask(&rig, "link.voice.transcribe", vec![json!({"format": "wav"})], phone("d1")).await.unwrap_err();
    assert_eq!(missing.message(), "There was nothing to hear.");
    let big = base64_of(&vec![1u8; 5 * 1024 * 1024 + 1]);
    let long = ask(&rig, "link.voice.transcribe", vec![json!({"audio": big, "format": "wav"})], phone("d1")).await.unwrap_err();
    assert_eq!(long.message(), "That recording is too long. Send it in shorter parts.");
    // Nothing went to a provider for either.
    assert!(rig.http.asked.lock().is_empty());
}

#[tokio::test]
async fn a_phone_ends_only_its_own_call() {
    let rig = rig();
    rig.voices.voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    rig.voices.voice.set_key(&json!("openai"), &json!("sk-made-up-live-key")).unwrap();
    let started = ask(&rig, "link.voice.live", vec![json!({"chatId": "c1", "botId": "b1", "provider": "openai"})], phone("d1")).await.unwrap();
    let id = started.text("id").unwrap().to_owned();
    // The phone is given the one tool, with `message` for the request.
    assert_eq!(started.at("tools")[0].text("name"), Some("ask_bot"));
    assert!(started.at("tools")[0].at("parameters").at("properties").get("message").is_some());
    assert!(started.at("tools")[0].at("parameters").at("properties").get("request").is_none());
    assert_eq!(rig.voices.voice.session(&id).and_then(|session| session.device_id), Some("d1".to_owned()));

    // A member's device says it is ending the call: it goes on, and says nothing.
    let member = Caller { person: "m1".into(), device: Some(Device { id: "d2".into(), kind: "phone".into() }) };
    assert_eq!(ask(&rig, "link.voice.endLive", vec![json!(id)], member).await.unwrap(), Value::Null);
    assert!(rig.voices.voice.session(&id).is_some());
    // An id that is not a session is nothing.
    assert_eq!(ask(&rig, "link.voice.endLive", vec![json!("live-nothing")], phone("d1")).await.unwrap(), Value::Null);
    // Its own device ends it.
    ask(&rig, "link.voice.endLive", vec![json!(id)], phone("d1")).await.unwrap();
    assert!(rig.voices.voice.session(&id).is_none());

    // The owner's other device may end it too, as in the JS link host.
    let again = ask(&rig, "link.voice.live", vec![json!({"chatId": "c1", "botId": "b1"})], phone("d1")).await.unwrap();
    let again = again.text("id").unwrap().to_owned();
    ask(&rig, "link.voice.endLive", vec![json!(again)], phone("d2")).await.unwrap();
    assert!(rig.voices.voice.session(&again).is_none());
}

#[tokio::test]
async fn a_call_for_a_chat_or_bot_that_is_not_there_is_refused_before_a_provider_is_asked() {
    let rig = rig();
    rig.voices.voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    rig.voices.voice.set_key(&json!("openai"), &json!("sk-made-up-live-key")).unwrap();
    let gone = ask(&rig, "link.voice.live", vec![json!({"chatId": "nope", "botId": "b1"})], phone("d1")).await.unwrap_err();
    assert_eq!(gone.message(), "That chat is gone.");
    {
        let mut state = rig.ws.write();
        state.bots_mut().push(Bot { id: "b2".into(), name: "Other".into(), ..Bot::default() });
    }
    let stranger = ask(&rig, "link.voice.live", vec![json!({"chatId": "c1", "botId": "b2"})], phone("d1")).await.unwrap_err();
    assert_eq!(stranger.message(), "That bot isn't in this chat.");
    assert!(rig.http.asked.lock().is_empty());
}

#[tokio::test]
async fn a_device_that_goes_away_ends_its_calls() {
    let rig = rig();
    rig.voices.voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    rig.voices.voice.set_key(&json!("openai"), &json!("sk-made-up-live-key")).unwrap();
    let one = ask(&rig, "link.voice.live", vec![json!({"chatId": "c1", "botId": "b1"})], phone("d1")).await.unwrap();
    let two = ask(&rig, "link.voice.live", vec![json!({"chatId": "c1", "botId": "b1"})], phone("d2")).await.unwrap();
    rig.voices.device_gone("d1");
    assert!(rig.voices.voice.session(one.text("id").unwrap()).is_none());
    assert!(rig.voices.voice.session(two.text("id").unwrap()).is_some());
}

#[tokio::test]
async fn a_window_asks_the_bot_through_ask_bot_and_a_wrong_tool_is_refused() {
    let rig = rig();
    rig.voices.voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    rig.voices.voice.set_key(&json!("openai"), &json!("sk-made-up-live-key")).unwrap();
    let started = local(&rig, "startLiveVoice", vec![json!("c1"), json!({})]).await.unwrap();
    let id = started.text("id").unwrap().to_owned();
    assert_eq!(started.at("tools")[0].at("parameters").at("required"), &json!(["request"]));
    let refused = local(&rig, "liveVoiceTool", vec![json!(id), json!("shell"), json!({})]).await.unwrap_err();
    assert_eq!(refused.message(), "The voice asked for a tool it doesn't have.");
    // A transcript of a session that is not the window's is ignored.
    assert_eq!(local(&rig, "liveVoiceTranscript", vec![json!("live-other"), json!("hi"), json!(true)]).await.unwrap(), Value::Null);
    assert_eq!(local(&rig, "endLiveVoice", vec![json!(id)]).await.unwrap(), Value::Null);
    assert!(!rig.voices.desk.is_own(&id));
}

#[tokio::test]
async fn a_bot_that_goes_takes_its_digest_and_stopping_closes_every_call() {
    let rig = rig();
    let folder = rig.ws.dir().join("memory").join("b1").join("derived");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("voice-context.md"), "digest").unwrap();
    {
        let mut state = rig.ws.write();
        rig.voices.bot_goes(&rig.ws, &mut state, "b1");
    }
    assert!(!folder.join("voice-context.md").exists());

    rig.voices.voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    rig.voices.voice.set_key(&json!("openai"), &json!("sk-made-up-live-key")).unwrap();
    let started = local(&rig, "startLiveVoice", vec![json!("c1"), json!({})]).await.unwrap();
    let id = started.text("id").unwrap().to_owned();
    assert!(rig.voices.voice.session(&id).is_some());
    rig.voices.stop(&rig.ws).await;
    assert!(rig.voices.voice.session(&id).is_none());
    assert!(!rig.voices.desk.has_own_live());
}

#[tokio::test]
async fn a_call_from_a_phone_beside_the_bots_work_gets_the_tools_it_asks_for_and_a_known_delivery() {
    let rig = rig();
    local(&rig, "setVoiceKey", vec![json!("openai"), json!("sk-made-up-call-key")]).await.unwrap();
    {
        let mut state = rig.ws.write();
        state.add_run(Run { id: "r1".into(), chat_id: "c1".into(), status: "Working".into(), ..Run::default() });
        let asked = Message { role: "user".into(), text: Some("Count the seedlings".into()), run_id: Some("r1".into()), ..Message::default() };
        state.chat_mut("c1").unwrap().messages.push(asked);
    }
    let turn = Turn::new(&rig.ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "b1".into(), ..Begin::default() });
    assert!(rig.ws.active.begin(&mut rig.ws.write(), &turn));
    let live = async |more: Value| {
        let mut input = json!({"chatId": "c1", "botId": "b1", "provider": "openai"});
        input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        ask(&rig, "link.voice.live", vec![input], phone("d1")).await
    };
    let instructions = || {
        let sent = rig.http.asked.lock().last().cloned().unwrap();
        let Body::Text(body) = sent.body else { panic!("a text body") };
        let body: Value = serde_json::from_str(&body).unwrap();
        body.at("session").text("instructions").unwrap().to_owned()
    };
    let names = |session: &Value| session.at("tools").as_array().unwrap().iter().filter_map(|tool| tool.text("name").map(str::to_owned)).collect::<Vec<_>>();
    let under_way = "When this call began: Pip is working on this request: \"Count the seedlings\"";
    let rules = "Hanging up doesn't stop it.";

    // A client that runs the tools itself.
    let session = live(json!({"call": true})).await.unwrap();
    assert_eq!(names(&session), ["ask_bot", "bot_status", "stop_bot"]);
    assert_eq!(session.at("tools")[0].at("parameters").at("required"), &json!(["message"]));
    assert!(instructions().contains(under_way) && instructions().contains(rules), "{}", instructions());

    // An older client, or one that says anything but `true`, gets `ask_bot` alone, and still knows the work.
    for more in [json!({}), json!({"call": "yes"})] {
        let session = live(more).await.unwrap();
        assert_eq!(names(&session), ["ask_bot"]);
        assert!(instructions().contains(under_way) && !instructions().contains(rules) && !instructions().contains("bot_status"), "{}", instructions());
    }

    for way in ["steer", "queue", "interrupt"] {
        assert!(live(json!({"call": true, "delivery": way})).await.is_ok(), "{way}");
    }
    let asked = rig.http.asked.lock().len();
    for way in [json!("later"), json!(""), json!(null), json!(1)] {
        assert_eq!(live(json!({"delivery": way})).await.unwrap_err().message(), "That way of sending isn't known.");
    }
    assert_eq!(rig.http.asked.lock().len(), asked, "refused before a provider is asked");
}
