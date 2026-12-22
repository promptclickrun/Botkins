//! Hold-to-dictate, ported from `desktop/test/hold-dictate.test.mjs` (the parts the host owns: the
//! permissions, the key monitor, typing). The system and the keyboard are fakes; the one real
//! program run is a shell script that stands in for `osascript`.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json::json};
use bk_core::BoxFuture;
use bk_voice::hold::{
    Config, DEFAULT_HOLD_KEY, HOLD_KEY_CHOICES, Hooks, KeyChoice, Monitor, MonitorEvent, Monitors, Options, OsascriptMonitors, Prefs, TypeReply, Typer,
    UNSUPPORTED_PLATFORM_MESSAGE, hold_dictate_field, insert_focused_text, permission_prompts,
};
use parking_lot::Mutex;

#[derive(Default)]
struct Perms {
    accessibility: AtomicBool,
    microphone: Mutex<Value>,
    grant_on_ask: AtomicBool,
    calls: Mutex<Vec<(String, bool)>>,
}

impl Perms {
    fn new(accessibility: bool, microphone: &str, grant_on_ask: bool) -> Arc<Self> {
        let perms = Self { microphone: Mutex::new(json!(microphone)), grant_on_ask: AtomicBool::new(grant_on_ask), ..Self::default() };
        perms.accessibility.store(accessibility, Ordering::SeqCst);
        Arc::new(perms)
    }

    fn asked(&self, what: &str) -> usize {
        self.calls.lock().iter().filter(|(op, _)| op == what).count()
    }
}

impl Prefs for Perms {
    fn accessibility_trusted(&self, prompt: bool) -> Option<bool> {
        self.calls.lock().push(("accessibility".to_owned(), prompt));
        Some(self.accessibility.load(Ordering::SeqCst))
    }

    fn microphone_status(&self) -> Option<Value> {
        self.calls.lock().push(("status".to_owned(), false));
        Some(self.microphone.lock().clone())
    }

    fn ask_microphone(&self) -> Option<BoxFuture<bool>> {
        self.calls.lock().push(("ask".to_owned(), true));
        if self.grant_on_ask.load(Ordering::SeqCst) {
            *self.microphone.lock() = json!("granted");
        }
        let granted = self.microphone.lock().as_str() == Some("granted");
        Some(Box::pin(async move { granted }))
    }
}

type Events = Arc<dyn Fn(MonitorEvent) + Send + Sync>;

struct Spawn {
    key: String,
    events: Events,
    stopped: Arc<AtomicBool>,
}

#[derive(Default)]
struct Spawner {
    spawns: Mutex<Vec<Spawn>>,
}

struct Watching(Arc<AtomicBool>);

impl Monitor for Watching {
    fn stop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

impl Monitors for Spawner {
    fn spawn(&self, choice: &KeyChoice, events: Events) -> bk_base::Result<Box<dyn Monitor>> {
        let stopped = Arc::new(AtomicBool::new(false));
        self.spawns.lock().push(Spawn { key: choice.id.to_owned(), events, stopped: stopped.clone() });
        Ok(Box::new(Watching(stopped)))
    }
}

impl Spawner {
    fn count(&self) -> usize {
        self.spawns.lock().len()
    }

    fn tell(&self, at: usize, event: MonitorEvent) {
        let events = self.spawns.lock()[at].events.clone();
        events(event);
    }

    fn stopped(&self, at: usize) -> bool {
        self.spawns.lock()[at].stopped.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Typed {
    pieces: Mutex<Vec<String>>,
    reply: Mutex<Option<String>>,
}

impl Typer for Typed {
    fn type_text(&self, text: &str) -> BoxFuture<TypeReply> {
        self.pieces.lock().push(text.to_owned());
        let error = self.reply.lock().clone();
        Box::pin(async move { TypeReply { ok: error.is_none(), error } })
    }
}

#[derive(Default)]
struct Heard {
    events: Mutex<Vec<String>>,
    errors: Mutex<Vec<String>>,
    quick: Mutex<Option<Value>>,
}

impl Hooks for Heard {
    fn quick_chat(&self) -> Option<Value> {
        self.quick.lock().clone()
    }

    fn key_down(&self, key: &str) {
        self.events.lock().push(format!("down {key}"));
    }

    fn key_up(&self, key: &str) {
        self.events.lock().push(format!("up {key}"));
    }

    fn error(&self, message: &str) {
        self.errors.lock().push(message.to_owned());
    }
}

struct Rig {
    perms: Arc<Perms>,
    spawner: Arc<Spawner>,
    typed: Arc<Typed>,
    heard: Arc<Heard>,
}

fn rig(platform: &str, perms: Arc<Perms>) -> (Rig, Arc<bk_voice::hold::HoldDictate>) {
    let rig = Rig { perms: perms.clone(), spawner: Arc::default(), typed: Arc::default(), heard: Arc::default() };
    let manager = bk_voice::hold::HoldDictate::new(Options {
        platform: platform.to_owned(),
        prefs: perms,
        monitors: rig.spawner.clone(),
        typer: rig.typed.clone(),
        hooks: rig.heard.clone(),
    });
    (rig, manager)
}

#[test]
fn off_by_default_and_every_hold_key_is_accepted() {
    assert_eq!(Config::default().to_value(), json!({"enabled": false, "key": "right-option"}));
    assert_eq!(DEFAULT_HOLD_KEY, "right-option");
    for choice in HOLD_KEY_CHOICES {
        let given = json!({"enabled": true, "key": choice.id});
        assert_eq!(hold_dictate_field(Some(&given), None).unwrap().to_value(), given);
    }
    // The old `holdKey` name still means `key`.
    let old = json!({"enabled": true, "holdKey": "fn"});
    assert_eq!(hold_dictate_field(Some(&old), None).unwrap().to_value(), json!({"enabled": true, "key": "fn"}));
    assert!(hold_dictate_field(Some(&json!({"enabled": true, "key": "spacebar"})), None).unwrap_err().message().to_lowercase().contains("supported hold keys"));
    assert!(hold_dictate_field(Some(&json!({"unknown": true})), None).unwrap_err().message().to_lowercase().contains("unknown"));
}

#[tokio::test]
async fn other_platforms_call_nothing_of_the_system() {
    let (rig, manager) = rig("linux", Perms::new(true, "granted", false));
    let status = manager.status();
    assert_eq!(status.at("supported").as_bool(), Some(false));
    assert_eq!(status.at("enabled").as_bool(), Some(false));
    assert_eq!(status.text("unsupportedReason"), Some(UNSUPPORTED_PLATFORM_MESSAGE));
    assert_eq!(status.at("permissions"), &json!({"accessibility": "unsupported", "microphone": "unsupported"}));

    let enabled = manager.apply(Some(&json!({"enabled": true, "key": "right-option"})), None);
    assert_eq!(enabled.at("ok").as_bool(), Some(false));
    assert_eq!(enabled.at("unsupported").as_bool(), Some(true));
    assert_eq!(enabled.text("error"), Some(UNSUPPORTED_PLATFORM_MESSAGE));
    assert_eq!(rig.perms.calls.lock().len(), 0);
    assert_eq!(rig.spawner.count(), 0);

    let asked = manager.request_permission("microphone").await;
    assert_eq!(asked.at("ok").as_bool(), Some(false));
    assert_eq!(asked.text("status"), Some("unsupported"));
    assert_eq!(rig.perms.calls.lock().len(), 0);
    manager.dispose();
}

#[tokio::test]
async fn a_check_never_asks_the_system_to_prompt() {
    let (rig, manager) = rig("darwin", Perms::new(false, "denied", false));
    let applied = manager.apply(Some(&json!({"enabled": true, "key": "right-option"})), None);
    assert_eq!(applied.at("ok").as_bool(), Some(false));
    assert_eq!(applied.at("missingPermissions"), &json!(["accessibility", "microphone"]));
    assert_eq!(rig.spawner.count(), 0);
    assert!(rig.perms.calls.lock().iter().filter(|(op, _)| op == "accessibility").all(|(_, prompt)| !prompt), "a check prompted");

    let status = manager.status();
    let prompts = permission_prompts();
    assert_eq!(status.at("prompts").at("accessibility").text("title"), prompts.at("accessibility").text("title"));
    assert!(status.at("prompts").at("accessibility").text("body").unwrap().len() > 20);
    assert!(status.at("prompts").at("accessibility").text("settingsUrl").unwrap().starts_with("x-apple.systempreferences:"));
    assert!(status.at("prompts").at("microphone").text("settingsUrl").unwrap().contains("Microphone"));

    // A microphone that was refused is not asked again: the person is sent to Settings.
    let asked = manager.request_permission("microphone").await;
    assert_eq!(asked.at("ok").as_bool(), Some(false));
    assert_eq!(asked.at("needsSettings").as_bool(), Some(true));
    assert_eq!(rig.perms.asked("ask"), 0);
    manager.dispose();
}

#[tokio::test]
async fn the_monitor_is_armed_once_allowed_and_follows_the_key_the_conflict_and_the_quit() {
    let (rig, manager) = rig("darwin", Perms::new(true, "not-determined", true));
    *rig.heard.quick.lock() = Some(json!({"enabled": true, "shortcut": "Alt+Space"}));

    let conflict = manager.apply(Some(&json!({"enabled": true, "key": "option-space"})), None);
    assert_eq!(conflict.at("ok").as_bool(), Some(false));
    assert_eq!(conflict.at("conflict").as_bool(), Some(true));
    assert!(conflict.text("error").unwrap().contains("Quick Chat"));
    assert_eq!(rig.spawner.count(), 0);

    let pending = manager.apply(Some(&json!({"enabled": true, "key": "right-option"})), None);
    assert_eq!(pending.at("ok").as_bool(), Some(false));
    assert_eq!(pending.at("missingPermissions"), &json!(["microphone"]));
    assert_eq!(rig.spawner.count(), 0);

    // The microphone is allowed: the monitor is armed on its own.
    let granted = manager.request_permission("microphone").await;
    assert_eq!(granted.at("ok").as_bool(), Some(true));
    assert_eq!(rig.spawner.count(), 1);
    assert_eq!(rig.spawner.spawns.lock()[0].key, "right-option");

    rig.spawner.tell(0, MonitorEvent::Ready);
    assert_eq!(manager.status().at("armed").as_bool(), Some(true));
    rig.spawner.tell(0, MonitorEvent::Down);
    assert_eq!(manager.status().at("active").as_bool(), Some(true));
    rig.spawner.tell(0, MonitorEvent::Up);
    assert_eq!(manager.status().at("active").as_bool(), Some(false));
    assert_eq!(*rig.heard.events.lock(), ["down right-option", "up right-option"]);

    let delivered = manager.deliver_transcript("Hello world").await;
    assert_eq!(delivered, json!({"ok": true, "inserted": true, "chars": 11}));
    assert_eq!(*rig.typed.pieces.lock(), ["Hello world"]);

    // Another key stops the old monitor and starts a new one.
    let switched = manager.apply(Some(&json!({"enabled": true, "key": "left-option"})), None);
    assert_eq!(switched.at("ok").as_bool(), Some(true));
    assert!(rig.spawner.stopped(0));
    assert_eq!(rig.spawner.count(), 2);
    assert_eq!(rig.spawner.spawns.lock()[1].key, "left-option");
    rig.spawner.tell(1, MonitorEvent::Ready);

    // Accessibility taken away while it runs: the monitor stops and the error is told, nothing crashes.
    rig.perms.accessibility.store(false, Ordering::SeqCst);
    rig.spawner.tell(1, MonitorEvent::Down);
    assert!(rig.spawner.stopped(1));
    assert_eq!(manager.status().at("armed").as_bool(), Some(false));
    assert_eq!(rig.heard.errors.lock().len(), 1);
    assert!(rig.heard.errors.lock()[0].contains("Accessibility"));

    let blocked = manager.deliver_transcript("Should not insert").await;
    assert_eq!(blocked.at("ok").as_bool(), Some(false));
    assert_eq!(blocked.at("inserted").as_bool(), Some(false));
    assert_eq!(blocked.text("permission"), Some("accessibility"));
    assert_eq!(rig.typed.pieces.lock().len(), 1);

    // Allowed again, armed again; the quit cleans up.
    rig.perms.accessibility.store(true, Ordering::SeqCst);
    assert_eq!(manager.apply(Some(&json!({"enabled": true, "key": "left-option"})), None).at("ok").as_bool(), Some(true));
    assert_eq!(rig.spawner.count(), 3);
    manager.dispose();
    assert!(rig.spawner.stopped(2));
    assert_eq!(manager.status().at("armed").as_bool(), Some(false));
}

#[tokio::test]
async fn typing_goes_in_pieces_of_fifteen_hundred_and_says_why_it_failed() {
    let typed = Typed::default();
    let long = "é".repeat(3200);
    let done = insert_focused_text(&typed, &format!("  {long}  ")).await;
    assert_eq!(done, json!({"ok": true, "inserted": true, "chars": 3200}));
    let lengths: Vec<usize> = typed.pieces.lock().iter().map(|piece| piece.chars().count()).collect();
    assert_eq!(lengths, [1500, 1500, 200]);
    assert_eq!(insert_focused_text(&typed, "   ").await, json!({"ok": true, "inserted": false, "chars": 0}));

    *typed.reply.lock() = Some("accessibility".to_owned());
    let refused = insert_focused_text(&typed, "x").await;
    assert_eq!(refused.text("permission"), Some("accessibility"));
    *typed.reply.lock() = Some("other".to_owned());
    let failed = insert_focused_text(&typed, "x").await;
    assert_eq!(failed.text("error"), Some("Could not insert the dictated text into the focused app."));
}

#[cfg(unix)]
/// A shell script plays the monitor: it says what the real one says, and the manager hears it.
#[tokio::test]
async fn the_osascript_monitor_reads_ready_down_up_and_stops_the_program() {
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("fake-osascript");
    std::fs::write(&script, "#!/bin/sh\necho ready\nsleep 0.1\necho down\nsleep 0.1\necho up\nsleep 30\n").unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    let monitors = OsascriptMonitors::with_program(script.to_str().unwrap());
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = seen.clone();
    let mut running = monitors
        .spawn(
            &HOLD_KEY_CHOICES[0],
            Arc::new(move |event| {
                sink.lock().push(match event {
                    MonitorEvent::Ready => "ready".to_owned(),
                    MonitorEvent::Down => "down".to_owned(),
                    MonitorEvent::Up => "up".to_owned(),
                    other => format!("{other:?}"),
                })
            }),
        )
        .unwrap();
    for _ in 0..100 {
        if seen.lock().len() >= 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(*seen.lock(), ["ready", "down", "up"]);
    running.stop();
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Nothing is reported after a stop.
    assert_eq!(seen.lock().len(), 3);
}

#[tokio::test]
async fn a_program_that_cannot_start_is_reported_from_the_monitor_task() {
    let monitors = OsascriptMonitors::with_program("/nonexistent/osascript");
    let told = Arc::new(AtomicUsize::new(0));
    let kind = Arc::new(Mutex::new(String::new()));
    let (count, saved) = (told.clone(), kind.clone());
    let _running = monitors
        .spawn(
            &HOLD_KEY_CHOICES[0],
            Arc::new(move |event| {
                count.fetch_add(1, Ordering::SeqCst);
                if let MonitorEvent::Error { kind, .. } = event {
                    *saved.lock() = kind.to_owned();
                }
            }),
        )
        .unwrap();
    // The event does not come inside `spawn`.
    assert_eq!(told.load(Ordering::SeqCst), 0);
    for _ in 0..50 {
        if told.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(told.load(Ordering::SeqCst), 1);
    assert_eq!(*kind.lock(), "spawn");
}
