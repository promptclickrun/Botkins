//! The voice store and what it does with a recording or a call, ported from
//! `desktop/test/stt-destination.test.mjs` and the `Voice` parts of `voicedesk.test.mjs` and
//! `local-speech.test.mjs`: a recording goes only where it was bound, a local model writes it
//! locally, a call is ended with its device, and a locked file is never overwritten.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Result, Value, json::json};
use bk_core::BoxFuture;
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_voice::{
    live::{About, LiveRequest, PreviewRequest},
    net::{Body, Http, Request, Response, Unreachable},
    providers::Recording,
    voice::{Adapter, CodexAnswer, CodexHelper, CodexLive, LocalHelper, Options, Voice},
    wav::encode_wav,
};
use parking_lot::Mutex;

/// A 16 kHz mono WAV of a loud tone, so the check for speech passes.
fn tone(rate: u32, seconds: f32) -> Vec<u8> {
    let count = (rate as f32 * seconds) as usize;
    let samples: Vec<f32> = (0..count).map(|i| 0.6 * (i as f32 / rate as f32 * 2.0 * std::f32::consts::PI * 440.0).sin()).collect();
    encode_wav(&samples, rate)
}

#[derive(Default)]
struct Net {
    uploads: Mutex<Vec<String>>,
    /// What to answer, or nothing to never answer.
    answer: Mutex<Option<String>>,
}

impl Http for Net {
    fn send(&self, request: Request) -> BoxFuture<std::result::Result<Response, Unreachable>> {
        self.uploads.lock().push(request.url.clone());
        let answer = self.answer.lock().clone();
        Box::pin(async move {
            match answer {
                Some(text) => Ok(Response { status: 200, headers: BTreeMap::new(), body: text.into_bytes(), complete: true }),
                None => std::future::pending().await,
            }
        })
    }
}

#[derive(Default)]
struct Local {
    heard: Mutex<Vec<Vec<u8>>>,
    fail: bool,
}

impl LocalHelper for Local {
    fn models(&self) -> Vec<Value> {
        vec![
            json!({"id": "parakeet", "name": "Parakeet", "kind": "stt", "installed": true}),
            json!({"id": "phonon", "name": "Phonon", "kind": "tts", "installed": true, "voices": [{"id": "default", "name": "Default"}]}),
        ]
    }

    fn transcribe(&self, wav: Vec<u8>, _model: String, _language: Option<String>) -> BoxFuture<Result<String>> {
        self.heard.lock().push(wav);
        let fail = self.fail;
        Box::pin(async move { if fail { Err(bk_base::Error::system("segfault")) } else { Ok("heard here".to_owned()) } })
    }

    fn synthesize(&self, _text: String, _model: String, _voice: Option<String>, _speed: f64) -> BoxFuture<Result<Vec<u8>>> {
        let fail = self.fail;
        Box::pin(async move { if fail { Err(bk_base::Error::system("segfault")) } else { Ok(tone(24000, 0.1)) } })
    }
}

#[derive(Default)]
struct Codex {
    signed_in: Mutex<bool>,
    started: Mutex<Vec<CodexLive>>,
    ended: Mutex<Vec<String>>,
    spoken: Mutex<Vec<(String, String)>>,
    count: AtomicUsize,
}

impl CodexHelper for Codex {
    fn signed_in(&self) -> bool {
        *self.signed_in.lock()
    }

    fn refresh(&self) -> BoxFuture<bool> {
        let signed = *self.signed_in.lock();
        Box::pin(async move { signed })
    }

    fn voices(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(vec![json!({"id": "cove", "name": "Cove"}), json!({"id": "bad id!", "name": "No"}), json!({"id": "juniper"})]) })
    }

    fn live(&self, request: CodexLive) -> BoxFuture<Result<CodexAnswer>> {
        self.started.lock().push(request);
        let number = self.count.fetch_add(1, Ordering::SeqCst) + 1;
        Box::pin(async move { Ok(CodexAnswer { id: format!("codex-{number}"), sdp: "v=0\r\nanswer".to_owned() }) })
    }

    fn preview(&self, _sdp: String, _voice: Option<String>) -> BoxFuture<Result<CodexAnswer>> {
        let number = self.count.fetch_add(1, Ordering::SeqCst) + 1;
        Box::pin(async move { Ok(CodexAnswer { id: format!("preview-{number}"), sdp: "v=0\r\npreview".to_owned() }) })
    }

    fn say(&self, id: &str, text: &str) -> BoxFuture<bool> {
        self.spoken.lock().push((id.to_owned(), text.to_owned()));
        Box::pin(async { true })
    }

    fn end(&self, id: &str) {
        self.ended.lock().push(id.to_owned());
    }
}

#[derive(Default)]
struct Helpers {
    local: Option<Arc<Local>>,
    codex: Option<Arc<Codex>>,
    /// The person said that no provider gets anything.
    off: Arc<std::sync::atomic::AtomicBool>,
}

impl Adapter for Helpers {
    fn permit(&self) -> bk_base::Result<()> {
        if self.off.load(std::sync::atomic::Ordering::SeqCst) { Err(bk_base::Error::new("off here")) } else { Ok(()) }
    }
    fn local(&self) -> Option<Arc<dyn LocalHelper>> {
        self.local.clone().map(|local| local as Arc<dyn LocalHelper>)
    }

    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        self.codex.clone().map(|codex| codex as Arc<dyn CodexHelper>)
    }
}

fn voice(dir: &std::path::Path, net: &Arc<Net>, helpers: Helpers) -> Arc<Voice> {
    let mut options = Options::new(dir, net.clone());
    options.adapter = Arc::new(helpers);
    Voice::new(options)
}

fn recording(audio: Vec<u8>, expect: Option<Value>, fallback_local: bool) -> Recording {
    Recording { audio, format: "wav".into(), language: None, fallback_local, expect }
}

fn moved(error: &bk_base::Error) -> bool {
    error.message().starts_with("Speech to text changed in Settings")
}

#[tokio::test]
async fn nothing_said_or_read_aloud_leaves_while_ai_sharing_is_off_and_a_preview_can_still_be_stopped() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let helpers = Helpers { codex: Some(Arc::new(Codex::default())), ..Helpers::default() };
    let off = helpers.off.clone();
    let voice = voice(tmp.path(), &net, helpers);
    voice.set(&json!({"stt": {"provider": "custom"}, "tts": {"provider": "custom"}, "live": {"provider": "codex"}, "providers": {"custom": {"baseUrl": "https://gateway.example.net/v1"}}})).unwrap();
    off.store(true, Ordering::SeqCst);
    let refused = |error: bk_base::Error| assert_eq!(error.message(), "off here");
    refused(voice.transcribe(recording(tone(16000, 0.5), None, true)).await.unwrap_err());
    refused(voice.speak(bk_voice::providers::Reading { text: json!("Hello."), ..Default::default() }).await.err().unwrap());
    refused(voice.live(bk_voice::live::LiveRequest::default()).await.unwrap_err());
    refused(voice.preview_live(bk_voice::live::PreviewRequest { sdp: Some(json!("v=0")), ..Default::default() }).await.err().unwrap());
    assert!(voice.preview_live(bk_voice::live::PreviewRequest { stop: true, ..Default::default() }).await.is_ok());
    assert!(net.uploads.lock().is_empty());
}

#[tokio::test]
async fn a_recording_bound_to_a_service_goes_only_there_and_the_same_route_goes() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    *net.answer.lock() = Some(r#"{"text":"sent away"}"#.to_owned());
    let voice = voice(tmp.path(), &net, Helpers::default());
    voice.set(&json!({"stt": {"provider": "custom"}, "providers": {"custom": {"baseUrl": "https://gateway.example.net/tenant-a/v1"}}})).unwrap();
    let bound = voice.stt_destination(false);
    assert_eq!(bound.provider.as_deref(), Some("custom"));
    assert!(bound.target.starts_with("sha256:"));
    let expect = bound.to_value();

    // The same route goes.
    assert_eq!(voice.transcribe(recording(tone(16000, 0.5), Some(expect.clone()), false)).await.unwrap(), "sent away");
    assert_eq!(net.uploads.lock().len(), 1);

    // Another tenant behind the same gateway is another destination: nothing is sent.
    voice.set(&json!({"providers": {"custom": {"baseUrl": "https://gateway.example.net/tenant-b/v1"}}})).unwrap();
    let error = voice.transcribe(recording(tone(16000, 0.5), Some(expect.clone()), false)).await.unwrap_err();
    assert!(moved(&error), "{}", error.message());
    assert_eq!(net.uploads.lock().len(), 1);

    // Another provider is another destination.
    voice.set(&json!({"stt": {"provider": "elevenlabs"}})).unwrap();
    assert!(moved(&voice.transcribe(recording(tone(16000, 0.5), Some(expect.clone()), false)).await.unwrap_err()));

    // A malformed or missing expectation is refused, never taken as "any".
    for bad in [Value::Null, json!({}), json!({"provider": "custom"}), json!("custom")] {
        assert!(moved(&voice.transcribe(recording(tone(16000, 0.5), Some(bad), false)).await.unwrap_err()));
    }
    assert_eq!(net.uploads.lock().len(), 1);
    // The fingerprint holds nothing of the address.
    assert!(!bound.target.contains("gateway") && !bound.target.contains("tenant"));
}

#[tokio::test]
async fn the_fingerprint_is_the_same_for_the_same_route_and_differs_for_another() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let voice = voice(tmp.path(), &net, Helpers::default());
    voice.set(&json!({"stt": {"provider": "custom"}, "providers": {"custom": {"baseUrl": "https://a.example.net/v1"}}})).unwrap();
    let first = voice.stt_destination(false);
    assert_eq!(first, voice.stt_destination(false));
    voice.set(&json!({"providers": {"custom": {"baseUrl": "https://b.example.net/v1"}}})).unwrap();
    assert_ne!(first.target, voice.stt_destination(false).target);
    // Another store has another secret: its fingerprint of the same route is not this one.
    let other = tempfile::tempdir().unwrap();
    let elsewhere = self::voice(other.path(), &net, Helpers::default());
    elsewhere.set(&json!({"stt": {"provider": "custom"}, "providers": {"custom": {"baseUrl": "https://b.example.net/v1"}}})).unwrap();
    assert_ne!(elsewhere.stt_destination(false).target, voice.stt_destination(false).target);
}

#[tokio::test]
async fn this_computer_with_a_local_model_writes_locally_and_a_change_to_a_service_is_refused_before_upload() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    *net.answer.lock() = Some(r#"{"text":"sent away"}"#.to_owned());
    let local = Arc::new(Local::default());
    let voice = voice(tmp.path(), &net, Helpers { local: Some(local.clone()), ..Helpers::default() });
    // "This computer" has no recording of its own, so it is device; opted in, a local model is used.
    assert_eq!(voice.stt_destination(false).provider.as_deref(), Some("device"));
    let bound = voice.stt_destination(true);
    assert_eq!(bound.to_value(), json!({"provider": "local", "target": "local"}));
    assert_eq!(voice.transcribe(recording(tone(16000, 0.5), Some(bound.to_value()), true)).await.unwrap(), "heard here");
    assert_eq!(net.uploads.lock().len(), 0);

    // Without the opt-in it is refused (the system's own dictation can't take a recording).
    assert_eq!(voice.transcribe(recording(tone(16000, 0.5), None, false)).await.unwrap_err().message(), "This device does its own speech.");

    // The person chose a service in the meantime: the recording is not sent.
    voice.set(&json!({"stt": {"provider": "elevenlabs"}})).unwrap();
    voice.set_key(&json!("elevenlabs"), &json!("el-test-key-1")).unwrap();
    assert!(moved(&voice.transcribe(recording(tone(16000, 0.5), Some(bound.to_value()), true)).await.unwrap_err()));
    assert_eq!(net.uploads.lock().len(), 0);
}

#[tokio::test]
async fn a_local_recognizer_is_handed_a_16_khz_mono_wav_whatever_wav_it_was_given() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let local = Arc::new(Local::default());
    let voice = voice(tmp.path(), &net, Helpers { local: Some(local.clone()), ..Helpers::default() });
    voice.set(&json!({"stt": {"provider": "local", "model": "parakeet"}})).unwrap();
    let original = tone(16000, 0.5);
    voice.transcribe(recording(original.clone(), None, false)).await.unwrap();
    // A 16 kHz mono 16 bit file is passed as it is.
    assert_eq!(local.heard.lock()[0], original);
    // Another rate is converted first.
    voice.transcribe(recording(tone(44100, 0.5), None, false)).await.unwrap();
    let converted = local.heard.lock()[1].clone();
    assert!(bk_voice::wav::is_stt_wav(&converted));
    // A file that can't be read is passed on as it is: the model says whether it can use it.
    let mut broken = b"RIFF".to_vec();
    broken.extend_from_slice(&[0; 60]);
    voice.transcribe(Recording { audio: broken.clone(), ..recording(Vec::new(), None, false) }).await.unwrap();
    assert_eq!(local.heard.lock()[2], broken);
    // Only a wav: local speech needs one.
    let error = voice.transcribe(Recording { format: "mp3".into(), ..recording(vec![1, 2, 3], None, false) }).await.unwrap_err();
    assert_eq!(error.message(), "Local speech needs a wav recording.");
}

#[tokio::test]
async fn a_local_model_that_fails_is_one_plain_sentence() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let logged = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut options = Options::new(tmp.path(), net.clone());
    options.adapter = Arc::new(Helpers { local: Some(Arc::new(Local { fail: true, ..Local::default() })), ..Helpers::default() });
    let sink = logged.clone();
    options.log = Arc::new(move |line| sink.lock().push(line.to_owned()));
    let voice = Voice::new(options);
    voice.set(&json!({"stt": {"provider": "local"}, "tts": {"provider": "local"}})).unwrap();
    assert_eq!(voice.transcribe(recording(tone(16000, 0.5), None, false)).await.unwrap_err().message(), "The local speech model couldn't read that.");
    let said = voice.speak(bk_voice::providers::Reading { text: json!("Hello"), ..Default::default() }).await.unwrap_err();
    assert_eq!(said.message(), "The local speech model couldn't read that.");
    assert_eq!(*logged.lock(), ["voice: the local speech model failed", "voice: the local speech model failed"]);
}

#[tokio::test]
async fn a_request_that_is_never_answered_ends_by_its_time_or_when_voice_is_closed() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let mut options = Options::new(tmp.path(), net.clone());
    options.timeouts = Some((Duration::from_millis(50), Duration::from_millis(50)));
    let voice = Voice::new(options);
    voice.set(&json!({"stt": {"provider": "elevenlabs"}})).unwrap();
    voice.set_key(&json!("elevenlabs"), &json!("el-test-key-1")).unwrap();
    assert_eq!(voice.transcribe(recording(tone(16000, 0.5), None, false)).await.unwrap_err().message(), "ElevenLabs took too long to answer.");

    let slow = tempfile::tempdir().unwrap();
    let voice = self::voice(slow.path(), &net, Helpers::default());
    voice.set(&json!({"stt": {"provider": "elevenlabs"}})).unwrap();
    voice.set_key(&json!("elevenlabs"), &json!("el-test-key-1")).unwrap();
    let waiting = tokio::spawn({
        let voice = voice.clone();
        async move { voice.transcribe(recording(tone(16000, 0.5), None, false)).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    voice.close();
    assert_eq!(waiting.await.unwrap().unwrap_err().message(), "Voice was stopped.");
}

#[tokio::test]
async fn a_file_that_cannot_be_read_is_reported_and_never_overwritten() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("voice.json"), "{ not json").unwrap();
    let net = Arc::new(Net::default());
    let voice = voice(tmp.path(), &net, Helpers::default());
    assert_eq!(voice.locked().as_deref(), Some("The saved voice settings can't be read."));
    assert_eq!(voice.set(&json!({"working": {"level": "off"}})).unwrap_err().message(), "The saved voice settings can't be read.");
    assert_eq!(std::fs::read_to_string(tmp.path().join("voice.json")).unwrap(), "{ not json");

    // A file with wrapped keys that this computer can't open: the keys are not lost by a change.
    let wrapped = tempfile::tempdir().unwrap();
    std::fs::write(wrapped.path().join("voice.json"), r#"{"version":1,"wrapped":true,"settings":{},"tools":{},"keys":{"openai":"sealed"}}"#).unwrap();
    let locked = self::voice(wrapped.path(), &net, Helpers::default());
    assert_eq!(locked.locked().as_deref(), Some("The saved voice keys can't be opened on this computer."));
    assert!(locked.set_key(&json!("openai"), &json!("sk-new-key-1")).is_err());
    assert!(std::fs::read_to_string(wrapped.path().join("voice.json")).unwrap().contains("sealed"));
}

#[tokio::test]
async fn a_key_is_wrapped_at_rest_and_a_keychain_that_does_not_answer_saves_nothing() {
    struct Sealed(Mutex<bool>);
    impl KeyStore for Sealed {
        fn wrap(&self, text: &str) -> Result<String> {
            if *self.0.lock() { Err(bk_base::Error::system("no answer")) } else { Ok(format!("sealed:{}", text.chars().rev().collect::<String>())) }
        }

        fn unwrap(&self, wrapped: &str) -> Option<Secret> {
            wrapped.strip_prefix("sealed:").map(|text| Secret::new(text.chars().rev().collect::<String>()))
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let store = Arc::new(Sealed(Mutex::new(false)));
    let mut options = Options::new(tmp.path(), net.clone());
    options.keys = Some(store.clone());
    let voice = Voice::new(options);
    voice.set_key(&json!("openai"), &json!("  sk-secret-abc  ")).unwrap();
    let file = std::fs::read_to_string(tmp.path().join("voice.json")).unwrap();
    assert!(!file.contains("sk-secret-abc"), "the key is at rest in the clear");
    assert!(file.contains("\"wrapped\": true"));
    #[cfg(unix)]
    assert_eq!(std::fs::metadata(tmp.path().join("voice.json")).unwrap().permissions().mode() & 0o777, 0o600);

    // It reads back on the next start.
    let mut again = Options::new(tmp.path(), net.clone());
    again.keys = Some(store.clone());
    let reopened = Voice::new(again);
    assert!(reopened.has_key("openai"));

    *store.0.lock() = true;
    let error = reopened.set_key(&json!("azure"), &json!("az-secret-xyz")).unwrap_err();
    assert_eq!(error.message(), "The computer's keychain didn't answer, so nothing was saved.");
    assert!(!reopened.has_key("azure"));
}

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;

#[tokio::test]
async fn a_key_is_dropped_when_the_address_it_was_given_for_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let voice = voice(tmp.path(), &net, Helpers::default());
    voice.set_key(&json!("openai"), &json!("sk-test-key-1")).unwrap();
    assert!(voice.has_key("openai"));
    voice.set(&json!({"providers": {"openai": {"baseUrl": "https://api.openai.com/v1"}}})).unwrap();
    assert!(voice.has_key("openai"), "the same address keeps it");
    voice.set(&json!({"providers": {"openai": {"baseUrl": "https://proxy.example.net/v1"}}})).unwrap();
    assert!(!voice.has_key("openai"), "another address does not get the key");
    voice.set_key(&json!("custom"), &json!("cu-test-key-1")).unwrap();
    voice.set(&json!({"providers": {"custom": {"baseUrl": "http://localhost:9000/v1"}}})).unwrap();
    assert!(!voice.has_key("custom"));
}

#[tokio::test]
async fn codex_live_is_started_and_ended_with_the_helper_and_a_newer_session_for_a_chat_replaces_the_older() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let codex = Arc::new(Codex::default());
    *codex.signed_in.lock() = true;
    let voice = voice(tmp.path(), &net, Helpers { codex: Some(codex.clone()), ..Helpers::default() });
    voice.set(&json!({"live": {"provider": "codex", "voice": "cove"}})).unwrap();
    let about = |chat: &str| About {
        chat_id: Some(chat.to_owned()),
        bot_id: Some("b1".into()),
        bot_name: Some("Pip".into()),
        device_id: Some("phone-1".into()),
        author: Some(json!({"memberId": "m1"})),
        ..About::default()
    };
    let request = |chat: &str, sdp: Option<&str>| LiveRequest {
        sdp: sdp.map(|sdp| json!(sdp)),
        instructions: Some(json!("Be brief.")),
        tools: Some(json!([{"name": "ask_bot"}])),
        about: Some(about(chat)),
        ..LiveRequest::default()
    };

    // It needs an offer.
    assert_eq!(voice.live(request("c1", None)).await.unwrap_err().message(), "Live voice with Codex needs a connection offer.");
    let first = voice.live(request("c1", Some("v=0\r\noffer"))).await.unwrap();
    assert_eq!(first, json!({"id": "codex-1", "kind": "webrtc", "sdp": "v=0\r\nanswer", "provider": "codex"}));
    let sent = codex.started.lock()[0].clone();
    assert_eq!(
        (sent.voice.as_deref(), sent.instructions.as_str(), sent.chat_id.as_deref(), sent.bot_name.as_deref()),
        (Some("cove"), "Be brief.", Some("c1"), Some("Pip"))
    );
    let session = voice.session("codex-1").unwrap();
    assert_eq!(
        (session.provider.as_str(), session.chat_id.as_deref(), session.device_id.as_deref(), session.member_id.as_deref(), session.preview),
        ("codex", Some("c1"), Some("phone-1"), Some("m1"), false)
    );

    // A second one in the same chat ends the first, so transcripts and ask_bot cannot be doubled.
    voice.live(request("c1", Some("v=0\r\noffer"))).await.unwrap();
    assert_eq!(*codex.ended.lock(), ["codex-1"]);
    assert!(voice.session("codex-1").is_none());
    // Another chat's session stays.
    voice.live(request("c2", Some("v=0\r\noffer"))).await.unwrap();
    assert_eq!(*codex.ended.lock(), ["codex-1"]);

    // A call ends when its device goes away.
    voice.end_live_for_device("phone-1");
    assert_eq!(*codex.ended.lock(), ["codex-1", "codex-2", "codex-3"]);
    assert!(voice.session("codex-3").is_none());
}

#[tokio::test]
async fn codex_must_be_signed_in_and_its_voices_are_asked_of_it() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let codex = Arc::new(Codex::default());
    let voice = voice(tmp.path(), &net, Helpers { codex: Some(codex.clone()), ..Helpers::default() });
    voice.set(&json!({"live": {"provider": "codex"}})).unwrap();
    let offer = LiveRequest { sdp: Some(json!("v=0\r\n")), ..LiveRequest::default() };
    assert_eq!(voice.live(offer).await.unwrap_err().message(), "Sign in to Codex on your computer first.");
    *codex.signed_in.lock() = true;
    let options = voice.options("live", &json!("codex"), None).await.unwrap();
    assert_eq!(options, json!({"models": [], "voices": [{"id": "cove", "name": "Cove"}, {"id": "juniper", "name": "juniper"}]}));
    let none = Voice::new(Options::new(tmp.path().join("other"), net.clone()));
    none.set(&json!({"live": {"provider": "codex"}})).unwrap();
    assert_eq!(none.live(LiveRequest::default()).await.unwrap_err().message(), "Codex isn't available in this app.");
}

#[tokio::test]
async fn a_codex_preview_is_scoped_to_its_own_session_and_say_and_stop_check_it() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    let codex = Arc::new(Codex::default());
    *codex.signed_in.lock() = true;
    let voice = voice(tmp.path(), &net, Helpers { codex: Some(codex.clone()), ..Helpers::default() });
    voice.set(&json!({"live": {"provider": "codex", "voice": "cove"}})).unwrap();
    let preview = |more: PreviewRequest| async { voice.preview_live(more).await };
    let offer = PreviewRequest { sdp: Some(json!("v=0\r\n")), ..PreviewRequest::default() };
    let made = preview(offer).await.unwrap();
    let bk_voice::live::Preview::Webrtc { id, sdp } = made else { panic!("a webrtc preview") };
    assert_eq!((id.as_str(), sdp.as_str()), ("preview-1", "v=0\r\npreview"));
    assert!(voice.session(&id).unwrap().preview);

    // It speaks a sample once, and nothing that isn't a preview's.
    let said = preview(PreviewRequest { id: Some(json!(id)), say: Some(json!("  Hello  ")), ..PreviewRequest::default() }).await.unwrap();
    assert_eq!(said, bk_voice::live::Preview::Done(true));
    assert_eq!(codex.spoken.lock()[0], (id.clone(), "Say only the following sample aloud, word for word, with no extra words: Hello".to_owned()));
    assert_eq!(
        preview(PreviewRequest { id: Some(json!("codex-9")), say: Some(json!("Hi")), ..PreviewRequest::default() }).await.unwrap_err().message(),
        "That voice preview has already ended."
    );
    assert_eq!(
        preview(PreviewRequest { id: Some(json!(id)), say: Some(json!("   ")), ..PreviewRequest::default() }).await.unwrap_err().message(),
        "There is nothing to preview."
    );
    assert_eq!(
        preview(PreviewRequest { id: Some(json!(id)), say: Some(json!("x".repeat(301))), ..PreviewRequest::default() }).await.unwrap_err().message(),
        "The sample text is up to 300 characters."
    );
    assert_eq!(
        preview(PreviewRequest { sdp: Some(json!("hello")), ..PreviewRequest::default() }).await.unwrap_err().message(),
        "That connection offer isn't valid."
    );

    // Stop ends it; stopping what isn't a preview does nothing.
    preview(PreviewRequest { stop: true, id: Some(json!("codex-1")), ..PreviewRequest::default() }).await.unwrap();
    assert!(codex.ended.lock().is_empty());
    assert_eq!(preview(PreviewRequest { stop: true, id: Some(json!(id)), ..PreviewRequest::default() }).await.unwrap(), bk_voice::live::Preview::Done(true));
    assert_eq!(*codex.ended.lock(), std::slice::from_ref(&id));
    assert!(voice.session(&id).is_none());
}

#[tokio::test]
async fn sessions_that_never_said_they_ended_are_not_kept_for_ever() {
    let tmp = tempfile::tempdir().unwrap();
    let net = Arc::new(Net::default());
    *net.answer.lock() = Some(r#"{"value":"ek","expires_at":1700000600}"#.to_owned());
    let voice = voice(tmp.path(), &net, Helpers::default());
    voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    voice.set_key(&json!("openai"), &json!("sk-test-key-1")).unwrap();
    let mut ids = Vec::new();
    for _ in 0..40 {
        ids.push(voice.live(LiveRequest::default()).await.unwrap().text("id").unwrap().to_owned());
    }
    // Only the oldest are forgotten.
    assert!(voice.session(&ids[0]).is_none() && voice.session(&ids[7]).is_none());
    assert!(voice.session(&ids[8]).is_some() && voice.session(&ids[39]).is_some());
    voice.end_all_live();
    assert!(voice.session(&ids[39]).is_none());
    assert!(net.uploads.lock().iter().all(|url| !url.contains("sk-test-key-1")));
    let _ = Body::Empty;
}
