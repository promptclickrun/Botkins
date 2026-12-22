//! The `link.screen.*` calls, video through the screen, the browser source's say over the screen, and the bot that answers a phone's
//! question about its own picture. Stand-ins for the host, the source of pictures and the model throughout.

mod common;

use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Result, Value, json};
use bk_core::BoxFuture;
use bk_linkextras::{GrantSession, NOT_A_PHONE, NOT_DIRECT, NOT_HEADLESS, Route, ScreenGrants, ScreenGrantsOptions, VP8};
use bk_screen::{
    AssistHost, AssistTarget, Capture, Choice, Inference, METHODS, Permissions, Screen, ScreenAssist, ScreenCalls, ScreenConfig, ScreenHost, TabSource,
};
use common::*;
use futures_util::stream::{self, BoxStream, StreamExt};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

// ---- Video through the screen ----

const FIRST: &str = "01234567-89ab-cdef-0123-456789abcdef";

fn session_id(n: u32) -> String {
    format!("{n:08x}-89ab-cdef-0123-456789abcdef")
}

fn video_screen(source: ScriptedCapture) -> (Arc<ScriptedCapture>, Arc<TestHost>, Screen) {
    let mut source = source;
    source.can_record = true;
    let source = Arc::new(source);
    let host = TestHost::new("view", Some(source.clone()));
    let screen = Screen::new(host.clone(), ScreenConfig::for_platform("linux", Vec::new()));
    (source, host, screen)
}

fn formats() -> Value {
    json!({ "mimeTypes": [VP8], "display": "1" })
}

#[tokio::test(start_paused = true)]
async fn video_is_opened_read_in_order_and_closed() {
    let (source, _host, screen) = video_screen(ScriptedCapture::two());
    let opened =
        screen.open_video("phone", &json!(FIRST), &json!({ "mimeTypes": ["video/x", VP8], "display": "2", "maxWidth": 100, "fps": 100 })).await.unwrap();
    assert_eq!(opened, json!({ "mimeType": VP8 }));
    {
        let recordings = source.recordings.lock();
        let (request, _) = &recordings[0];
        assert_eq!(
            (request.display.as_str(), request.max_width, request.fps, request.formats.clone()),
            ("2", 480, 60, vec![VP8.to_owned()]),
            "held to what a viewer may ask"
        );
    }
    let video = source.recordings.lock()[0].1.clone();
    video.feed(&[1, 2, 3]);
    assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(0)).await.unwrap(), STANDARD.encode([1, 2, 3]));
    assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(0)).await.unwrap(), STANDARD.encode([1, 2, 3]), "the same number gives the same bytes");
    assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(5)).await.err().unwrap().message(), "Invalid desktop video sequence.");
    video.feed(&[4]);
    assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(1)).await.unwrap(), STANDARD.encode([4]));
    assert_eq!(screen.viewers().len(), 1, "a phone that watches video is a viewer");

    screen.close_video("phone", &json!("00000000-0000-0000-0000-000000000000"));
    assert_eq!(video.closed.load(Ordering::SeqCst), 0, "an old id leaves the new video alone");
    screen.close_video("phone", &json!(FIRST));
    assert!(video.closed.load(Ordering::SeqCst) >= 1);
    assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(2)).await.err().unwrap().message(), "The desktop video session ended.");
}

#[tokio::test(start_paused = true)]
async fn video_is_refused_without_a_format_or_a_recorder() {
    let (_source, _host, screen) = video_screen(ScriptedCapture::two());
    for options in [json!({}), json!({ "mimeTypes": [] }), json!({ "mimeTypes": ["video/x"] }), json!({ "mimeTypes": "video/webm" })] {
        assert_eq!(
            screen.open_video("phone", &json!(FIRST), &options).await.err().unwrap().message(),
            "No compatible desktop video format is available.",
            "{options}"
        );
    }
    assert_eq!(screen.open_video("phone", &json!("nope"), &formats()).await.err().unwrap().message(), "Invalid desktop video session.");
    let plain = Arc::new(ScriptedCapture::two());
    let screen = Screen::new(TestHost::new("view", Some(plain)), ScreenConfig::for_platform("linux", Vec::new()));
    assert_eq!(screen.open_video("phone", &json!(FIRST), &formats()).await.err().unwrap().message(), "No compatible desktop video format is available.");
}

#[tokio::test(start_paused = true)]
async fn video_needs_the_screen_permission() {
    let mut source = ScriptedCapture::two();
    source.knows_permissions = true;
    *source.permissions.lock() = Some(Permissions { screen_recording: Some(false), accessibility: Some(true) });
    let (source, _host, screen) = video_screen(source);
    assert_eq!(screen.open_video("phone", &json!(FIRST), &formats()).await.err().unwrap().message(), bk_screen::NEED_RECORDING);
    assert!(source.recordings.lock().is_empty());
}

#[tokio::test(start_paused = true)]
async fn four_phones_may_watch_video_and_the_fifth_is_told_so() {
    let (_source, _host, screen) = video_screen(ScriptedCapture::two());
    for n in 0..4 {
        screen.open_video(&format!("phone{n}"), &json!(session_id(n)), &formats()).await.unwrap();
    }
    assert_eq!(
        screen.open_video("phone4", &json!(session_id(4)), &formats()).await.err().unwrap().message(),
        "The computer is already streaming to four viewers."
    );
}

#[tokio::test(start_paused = true)]
async fn video_stops_with_its_viewer() {
    for how in ["stop", "forget", "off", "lease"] {
        let (source, host, screen) = video_screen(ScriptedCapture::two());
        screen.open_video("phone", &json!(FIRST), &formats()).await.unwrap();
        let stop = source.recordings.lock()[0].0.stop.clone();
        match how {
            "stop" => screen.stop("phone"),
            "forget" => screen.forget("phone"),
            "off" => {
                host.set_mode("off");
                screen.mode_changed();
            }
            _ => tokio::time::sleep(Duration::from_secs(40)).await,
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(stop.is_cancelled(), "{how}: the recorder is told to stop");
        let said = if how == "off" { "Screen sharing is off. Turn it on in the app on your computer." } else { "The desktop video session ended." };
        assert_eq!(screen.read_video("phone", &json!(FIRST), &json!(0)).await.err().unwrap().message(), said, "{how}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_revoked_phone_gets_no_video_bytes_even_when_they_were_already_taken() {
    let (source, host, screen) = video_screen(ScriptedCapture::two());
    screen.open_video("phone", &json!(FIRST), &formats()).await.unwrap();
    let video = source.recordings.lock()[0].1.clone();
    let reading = {
        let screen = screen.clone();
        tokio::spawn(async move { screen.read_video("phone", &json!(FIRST), &json!(0)).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    host.unpair("phone");
    video.feed(&[1, 2, 3]);
    assert_eq!(reading.await.unwrap().err().unwrap().message(), "This phone isn't paired.");
}

#[tokio::test(start_paused = true)]
async fn leaving_while_the_recorder_starts_closes_it_when_it_arrives() {
    let (source, _host, screen) = video_screen(ScriptedCapture::two());
    *source.record_delay.lock() = Duration::from_secs(5);
    let opening = {
        let screen = screen.clone();
        tokio::spawn(async move { screen.open_video("phone", &json!(FIRST), &formats()).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    screen.stop("phone");
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(opening.await.unwrap().is_err());
    assert!(source.recordings.lock()[0].1.closed.load(Ordering::SeqCst) >= 1, "the late recorder was stopped");
    assert!(screen.viewers().is_empty());
}

#[tokio::test(start_paused = true)]
async fn video_of_a_display_that_is_not_there_never_starts() {
    let (source, _host, screen) = video_screen(ScriptedCapture::two());
    let options = json!({ "mimeTypes": [VP8], "display": "9" });
    assert_eq!(screen.open_video("phone", &json!(FIRST), &options).await.err().unwrap().message(), "That display isn't available.");
    assert!(source.recordings.lock().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_permission_is_asked_for_by_name() {
    let source = Arc::new(ScriptedCapture::two());
    *source.granted.lock() = bk_screen::Granted { system: true, screen_recording: false, accessibility: true };
    let screen = Screen::new(TestHost::new("view", Some(source.clone())), ScreenConfig::for_platform("linux", Vec::new()));
    assert_eq!(screen.granted().await.to_json(), json!({ "system": true, "screenRecording": false, "accessibility": true }));
    assert!(!screen.request_permission("screenRecording").await.unwrap().screen_recording);
    assert_eq!(screen.request_permission("camera").await.err().unwrap().message(), "Unknown permission");
    assert_eq!(*source.requested.lock(), ["screenRecording"]);
    let none = Screen::new(TestHost::new("view", None), ScreenConfig::for_platform("linux", Vec::new()));
    assert_eq!(none.granted().await, bk_screen::Granted::OPEN, "a computer with nothing to ask has everything allowed");
}

// ---- The calls ----

/// What the grants set the level to, and who set it.
type Applied = Arc<Mutex<Vec<(String, Value)>>>;

fn calls(mode: &str) -> (Arc<ScriptedCapture>, Arc<TestHost>, Arc<RecordingInjector>, ScreenCalls, Applied) {
    let source = Arc::new(ScriptedCapture::two());
    let host = TestHost::new(mode, Some(source.clone()));
    let injector = RecordingInjector::new();
    let screen = screen_with(&host, &injector);
    let applied: Applied = Arc::default();
    let log = applied.clone();
    let options = ScreenGrantsOptions {
        now: Arc::new(|| 1000),
        ..ScreenGrantsOptions::new(
            "server",
            |id| if id == "desk" { json!({ "id": "desk", "name": "Mac", "kind": "desktop" }) } else { json!({ "id": id, "name": "Phone", "kind": "phone" }) },
            || true,
            move |level, by| log.lock().push((level.to_owned(), by)),
        )
    };
    (source, host, injector, ScreenCalls::new(screen, Arc::new(ScreenGrants::new(options))), applied)
}

fn session(device: &str) -> GrantSession {
    GrantSession { id: "s1".into(), device_id: device.into() }
}

async fn call(calls: &ScreenCalls, method: &str, args: &[Value]) -> Result<Value> {
    calls.call(method, &session("phone"), args, None, Route::Http).await
}

#[test]
fn the_calls_it_answers_are_named() {
    assert_eq!(METHODS.len(), 11);
    assert!(METHODS.iter().all(|method| ScreenCalls::handles(method)));
    assert!(!ScreenCalls::handles("link.screen") && !ScreenCalls::handles("link.screen.info.more") && !ScreenCalls::handles("link.peer.signal"));
}

#[tokio::test(start_paused = true)]
async fn each_call_goes_to_the_screen() {
    let (source, host, injector, calls, _applied) = calls("control");
    let info = call(&calls, "link.screen.info", &[]).await.unwrap();
    assert_eq!((info["mode"].as_str(), info["canView"].as_bool()), (Some("control"), Some(true)));
    let frame = calls.call("link.screen.frame", &session("phone"), &[json!({ "wait": false })], None, Route::Peer).await.unwrap();
    assert!(frame["jpeg"].is_string());
    assert_eq!(*host.vias.lock(), ["peer"], "the route is told to the pressure reading");
    assert_eq!(call(&calls, "link.screen.input", &[json!("1"), json!([{ "type": "click", "x": 0.5, "y": 0.5 }])]).await.unwrap(), Value::Null);
    assert_eq!(injector.kinds(), ["click"]);
    assert_eq!(call(&calls, "link.screen.input", &[json!("1"), json!("not a list")]).await.err().unwrap().message(), "That screen action isn't valid.");
    assert_eq!(call(&calls, "link.screen.stop", &[]).await.unwrap(), Value::Null);
    assert!(calls.screen().viewers().is_empty());
    assert_eq!(call(&calls, "link.screen.other", &[]).await.err().unwrap().message(), "Unknown Link method: link.screen.other");
    assert_eq!(source.asked.lock().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn the_browser_call_is_answered_by_the_browser_or_not_at_all() {
    struct Tab {
        seen: Mutex<Vec<(String, String, String, Value)>>,
        paused: Mutex<bool>,
        dropped: Mutex<Vec<Option<String>>>,
    }
    impl TabSource for Tab {
        fn check_display(&self) -> Result<()> {
            if *self.paused.lock() { Err(Error::coded("failure", "Screen sharing is paused while the browser needs private entry.")) } else { Ok(()) }
        }

        fn drop_viewer(&self, device_id: Option<&str>) {
            self.dropped.lock().push(device_id.map(str::to_owned));
        }

        fn call(&self, session_id: &str, device_id: &str, action: &str, options: &Value, _gone: Option<&CancellationToken>) -> BoxFuture<Result<Value>> {
            self.seen.lock().push((session_id.into(), device_id.into(), action.into(), options.clone()));
            Box::pin(async { Ok(json!({ "shown": true })) })
        }
    }
    struct WithTab(Arc<TestHost>, Arc<Tab>);
    impl ScreenHost for WithTab {
        fn mode(&self) -> String {
            self.0.mode()
        }
        fn capture(&self) -> Option<Arc<dyn Capture>> {
            self.0.capture()
        }
        fn tab(&self) -> Option<Arc<dyn TabSource>> {
            Some(self.1.clone())
        }
    }
    let (source, host, _injector, plain, _applied) = calls("control");
    assert_eq!(call(&plain, "link.screen.tab", &[json!("show")]).await.err().unwrap().message(), "Update Botkins on this computer to show the browser.");

    let tab = Arc::new(Tab { seen: Mutex::default(), paused: Mutex::new(false), dropped: Mutex::default() });
    let injector = RecordingInjector::new();
    let mut config = ScreenConfig::for_platform("linux", Vec::new());
    config.injector = Some(injector.clone());
    let screen = Screen::new(Arc::new(WithTab(host, tab.clone())), config);
    let grants = Arc::new(ScreenGrants::new(ScreenGrantsOptions::new("server", |_| Value::Null, || true, |_, _| {})));
    let calls = ScreenCalls::new(screen, grants);
    assert_eq!(call(&calls, "link.screen.tab", &[json!("frame"), json!({ "after": 3 })]).await.unwrap(), json!({ "shown": true }));
    assert_eq!(tab.seen.lock()[0], ("s1".to_owned(), "phone".to_owned(), "frame".to_owned(), json!({ "after": 3 })));

    // While the browser is paused for private entry, nothing of the screen is shown or posted.
    *tab.paused.lock() = true;
    let paused = "Screen sharing is paused while the browser needs private entry.";
    assert_eq!(call(&calls, "link.screen.frame", &[json!({ "wait": false })]).await.err().unwrap().message(), paused);
    assert_eq!(call(&calls, "link.screen.input", &[json!("1"), json!([{ "type": "click", "x": 0.5, "y": 0.5 }])]).await.err().unwrap().message(), paused);
    assert!(source.asked.lock().is_empty() && injector.begun() == 0);
}

#[tokio::test(start_paused = true)]
async fn only_a_phone_on_the_computers_own_network_may_set_the_level() {
    let (_source, _host, _injector, calls, applied) = calls("view");
    let desk = session("desk");
    assert_eq!(calls.call("link.screen.revoke", &desk, &[], None, Route::Http).await.err().unwrap().message(), NOT_A_PHONE);
    assert_eq!(calls.call("link.screen.grant.begin", &desk, &[json!("view")], None, Route::Http).await.err().unwrap().message(), NOT_A_PHONE);
    assert_eq!(calls.call("link.screen.revoke", &session("phone"), &[], None, Route::Peer).await.err().unwrap().message(), NOT_DIRECT);
    assert_eq!(calls.call("link.screen.revoke", &session("phone"), &[], None, Route::Relay).await.err().unwrap().message(), NOT_DIRECT);
    assert!(applied.lock().is_empty(), "nothing was changed by a refusal");
    assert_eq!(call(&calls, "link.screen.revoke", &[]).await.unwrap(), json!({ "screen": "off" }));
    {
        let applied = applied.lock();
        assert_eq!((applied[0].0.as_str(), applied[0].1["deviceId"].as_str(), applied[0].1["at"].as_i64()), ("off", Some("phone"), Some(1000)));
    }

    // A computer with a window of its own is changed there, not from a phone.
    let windowed = ScreenCalls::new(
        calls.screen().clone(),
        Arc::new(ScreenGrants::new(ScreenGrantsOptions::new("server", |id| json!({ "id": id, "kind": "phone" }), || false, |_, _| {}))),
    );
    assert_eq!(windowed.call("link.screen.revoke", &session("phone"), &[], None, Route::Http).await.err().unwrap().message(), NOT_HEADLESS);
}

#[tokio::test(start_paused = true)]
async fn a_device_that_is_removed_or_a_mode_that_changes_stops_what_is_running() {
    let (source, host, _injector, calls, _applied) = calls("control");
    *source.delay.lock() = Duration::from_secs(60);
    let waiting = {
        let screen = calls.screen().clone();
        tokio::spawn(async move { screen.frame("phone", &json!({ "wait": false }), None, "http").await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(source.counts.running(), 1);
    calls.device_removed("phone");
    assert_eq!(waiting.await.unwrap().err().unwrap().message(), "Screen viewing stopped.");
    assert_eq!(source.counts.running(), 0);

    *source.delay.lock() = Duration::ZERO;
    calls.screen().frame("phone", &json!({ "wait": false }), None, "http").await.unwrap();
    assert_eq!(calls.screen().viewers().len(), 1);
    host.set_mode("off");
    calls.mode_changed();
    assert!(calls.screen().viewers().is_empty(), "turning the screen off ends every viewer");
    calls.session_ended("s1");
}

// ---- The bot's help with one picture ----

struct Helper {
    device: Value,
    available: bool,
    policy: Option<Value>,
    target: Mutex<Option<AssistTarget>>,
    selected: Mutex<Value>,
    pieces: Mutex<Vec<String>>,
    hang: bool,
    asked: Mutex<Vec<(String, String, String)>>,
    flip_selection: bool,
}

impl Helper {
    fn new() -> Self {
        Self {
            device: json!({ "kind": "phone" }),
            available: true,
            policy: Some(json!({ "overrides": [] })),
            target: Mutex::new(Some(AssistTarget { bot_name: "Scout".into(), bot_role: Some("a careful guide".into()) })),
            selected: Mutex::new(json!({ "model": "m" })),
            pieces: Mutex::new(vec!["Tap ".into(), "Settings.".into()]),
            hang: false,
            asked: Mutex::default(),
            flip_selection: false,
        }
    }
}

/// The helper, shared with the test that reads what it was asked.
struct Handle(Arc<Helper>);

impl Handle {
    fn of(helper: Helper) -> Self {
        Self(Arc::new(helper))
    }
}

impl std::ops::Deref for Handle {
    type Target = Helper;

    fn deref(&self) -> &Helper {
        &self.0
    }
}

impl AssistHost for Handle {
    fn device(&self, _device_id: &str) -> Value {
        self.device.clone()
    }

    fn available(&self) -> bool {
        self.available
    }

    fn policy(&self, _device_id: &str) -> Option<Value> {
        self.policy.clone()
    }

    fn target(&self, _chat_id: &str, _bot_id: &str) -> Option<AssistTarget> {
        self.target.lock().clone()
    }

    fn selected(&self, _chat_id: &str) -> Value {
        self.selected.lock().clone()
    }

    fn check(&self, _selected: &Value, _cancel: &CancellationToken) -> BoxFuture<Result<Choice>> {
        if self.flip_selection {
            *self.selected.lock() = json!({ "model": "other" });
        }
        Box::pin(async { Ok(Choice { provider: "anthropic".into(), model: "m".into(), source: "chat".into(), raw: Value::Null }) })
    }

    fn infer(&self, request: Inference) -> BoxFuture<Result<BoxStream<'static, Result<String>>>> {
        self.asked.lock().push((request.system.clone(), request.prompt.clone(), request.jpeg.clone()));
        let pieces = self.pieces.lock().clone();
        let hang = self.hang;
        Box::pin(async move {
            let stream: BoxStream<'static, Result<String>> = if hang {
                // Ends when it is cancelled, as a model's stream does.
                stream::once(async move { request.cancel.cancelled().await }).filter_map(|()| async { None }).boxed()
            } else {
                stream::iter(pieces.into_iter().map(Ok)).boxed()
            };
            Ok(stream)
        })
    }
}

fn ask(id: &str) -> Value {
    json!({ "id": id, "chatId": "c1", "botId": "b1", "action": "ask", "jpeg": "/9j/AAAA", "question": "Where do I tap?", "context": "opened the app", "route": "anthropic / m / chat" })
}

#[tokio::test(start_paused = true)]
async fn only_an_owners_phone_may_ask_and_only_for_a_bot_it_may_show_the_screen_to() {
    let says = |result: Result<Value>| result.err().map(|error| error.message().to_owned()).unwrap_or_default();
    for device in [json!({ "kind": "desktop" }), json!({ "kind": "phone", "memberId": "m1" }), Value::Null] {
        let assist = ScreenAssist::new(Handle::of(Helper { device, ..Helper::new() }));
        assert_eq!(says(assist.call("d", &ask("a1")).await), "Use an owner's iPhone with a current computer.");
    }
    let assist = ScreenAssist::new(Handle::of(Helper { available: false, ..Helper::new() }));
    assert_eq!(says(assist.call("d", &ask("a1")).await), "Use an owner's iPhone with a current computer.");
    let refused = "Screen access isn't available for this bot.";
    let assist = ScreenAssist::new(Handle::of(Helper { policy: None, ..Helper::new() }));
    assert_eq!(says(assist.call("d", &ask("a1")).await), refused);
    for agent in ["b1", "*"] {
        let policy = json!({ "overrides": [{ "source": "screen", "choice": "off", "agent": agent }] });
        let assist = ScreenAssist::new(Handle::of(Helper { policy: Some(policy), ..Helper::new() }));
        assert_eq!(says(assist.call("d", &ask("a1")).await), refused, "{agent}");
    }
    let other = json!({ "overrides": [{ "source": "screen", "choice": "off", "agent": "b2" }, { "source": "files", "choice": "off", "agent": "*" }] });
    let assist = ScreenAssist::new(Handle::of(Helper { policy: Some(other), ..Helper::new() }));
    assert!(assist.call("d", &ask("a1")).await.is_ok());
}

#[tokio::test(start_paused = true)]
async fn the_route_is_told_and_the_answer_comes_from_the_model() {
    let helper = Arc::new(Helper::new());
    let assist = ScreenAssist::new(Handle(helper.clone()));
    let route = assist.call("d", &json!({ "id": "r1", "chatId": "c1", "botId": "b1", "action": "route" })).await.unwrap();
    assert_eq!(route, json!({ "route": "anthropic / m / chat" }));
    let answer = assist.call("d", &ask("a1")).await.unwrap();
    assert_eq!(answer, json!({ "route": "anthropic / m / chat", "answer": "Tap Settings." }));
    let (system, prompt, jpeg) = helper.asked.lock()[0].clone();
    assert!(system.starts_with("You are Scout, a careful guide. Provide view-only help"), "{system}");
    assert_eq!((prompt.as_str(), jpeg.as_str()), ("Prior steps (may be outdated): opened the app\nCurrent question: Where do I tap?", "/9j/AAAA"));
    let mut held = ask("a2");
    held["held"] = json!(true);
    assist.call("d", &held).await.unwrap();
    assert!(helper.asked.lock()[1].0.ends_with("This is a selected still. Refer to it as such."));
}

#[tokio::test(start_paused = true)]
async fn a_long_answer_is_cut_and_a_bad_question_is_refused_before_the_model_is_asked() {
    let helper = Arc::new(Helper::new());
    *helper.pieces.lock() = vec!["a".repeat(1000), "b".repeat(1000)];
    let assist = ScreenAssist::new(Handle(helper.clone()));
    let answer = assist.call("d", &ask("a1")).await.unwrap();
    assert_eq!(answer["answer"].as_str().unwrap().len(), 1600);
    assert!(answer["answer"].as_str().unwrap().ends_with(&"b".repeat(600)));

    let says = |result: Result<Value>| result.err().map(|error| error.message().to_owned()).unwrap_or_default();
    helper.asked.lock().clear();
    let mut cases: Vec<(&str, Value, &str)> = Vec::new();
    let edit = |key: &str, value: Value| {
        let mut input = ask("a1");
        input[key] = value;
        input
    };
    cases.push(("id", edit("id", json!("has space")), "Invalid screen request."));
    cases.push(("id", edit("id", json!("x".repeat(97))), "Invalid screen request."));
    cases.push(("action", edit("action", json!("fly")), "Unknown screen request."));
    cases.push(("jpeg", edit("jpeg", json!("not a picture")), "Invalid or changed screen session."));
    cases.push(("question", edit("question", json!("   ")), "Invalid or changed screen session."));
    cases.push(("question", edit("question", json!("q".repeat(3001))), "Invalid or changed screen session."));
    cases.push(("context", edit("context", json!("c".repeat(3601))), "Invalid or changed screen session."));
    cases.push(("route", edit("route", json!("another / route")), "Invalid or changed screen session."));
    for (what, input, sentence) in cases {
        assert_eq!(says(assist.call("d", &input).await), sentence, "{what}: {input}");
    }
    assert!(helper.asked.lock().is_empty(), "the model is not asked about any of them");
    *helper.target.lock() = None;
    assert_eq!(says(assist.call("d", &ask("a1")).await), "Screen assistance needs a private chat.");
    *helper.target.lock() = Some(AssistTarget { bot_name: "Scout".into(), bot_role: None });
    *helper.pieces.lock() = vec!["  ".into()];
    assert_eq!(says(assist.call("d", &ask("a1")).await), "No current screen answer.");
}

#[tokio::test(start_paused = true)]
async fn the_chat_changing_while_the_model_is_chosen_ends_the_help() {
    let helper = Arc::new(Helper { flip_selection: true, ..Helper::new() });
    let assist = ScreenAssist::new(Handle(helper));
    assert_eq!(assist.call("d", &ask("a1")).await.err().unwrap().message(), "Screen session changed.");
}

#[tokio::test(start_paused = true)]
async fn a_question_is_cancelled_by_its_phone_by_a_newer_one_or_after_thirty_seconds() {
    let helper = Arc::new(Helper { hang: true, ..Helper::new() });
    let assist = Arc::new(ScreenAssist::new(Handle(helper)));
    let start = |id: &'static str| {
        let assist = assist.clone();
        tokio::spawn(async move { assist.call("d", &ask(id)).await })
    };
    let cancel = |id: &str| json!({ "id": id, "chatId": "c1", "botId": "b1", "action": "cancel" });

    let first = start("a1");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(assist.call("d", &cancel("other")).await.unwrap(), json!({ "route": "" }));
    assert!(!first.is_finished(), "another question's id cancels nothing");
    assert_eq!(assist.call("d", &cancel("a1")).await.unwrap(), json!({ "route": "" }));
    assert_eq!(first.await.unwrap().err().unwrap().message(), "No current screen answer.");

    let older = start("a2");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let newer = start("a3");
    assert_eq!(older.await.unwrap().err().unwrap().message(), "No current screen answer.", "the newer question ends the older one");
    assert!(!newer.is_finished());
    let began = tokio::time::Instant::now();
    assert_eq!(newer.await.unwrap().err().unwrap().message(), "No current screen answer.");
    assert!(began.elapsed() >= Duration::from_secs(29) && began.elapsed() <= Duration::from_secs(31), "{:?}", began.elapsed());
}
