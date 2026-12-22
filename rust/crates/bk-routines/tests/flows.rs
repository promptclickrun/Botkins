//! Routines through their whole life in a workspace. Ported from desktop/test/routines.test.mjs: the same steps, the same words.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{Registry, Workspace};
use bk_routines::{
    install::{Parts, install},
    outside::{Outside, Widgets},
    routines::Opts,
};
use bk_state::{Bot, Chat, State};
use tempfile::TempDir;

const NY: &str = "America/New_York";
/// Tue 2026-11-17 07:00 in New York.
const T0: i64 = 1_794_916_800_000;
const DAY: i64 = 86_400_000;

struct Host;

#[async_trait::async_trait]
impl Outside for Host {}

/// A part that keeps widgets: pausing keeps 60 minutes on the entry, and resuming without them is refused.
struct Kept;

impl Widgets for Kept {
    fn switched(&self, _state: &mut State, entry: &mut Value, enabled: bool) -> Result<()> {
        if !enabled {
            entry.put("widgetMinutes", 60);
        } else if !entry.truthy("widgetMinutes") {
            return Err(Error::new("Enable scheduled updates in the widget editor first."));
        }
        Ok(())
    }
}

struct WidgetHost(Kept);

#[async_trait::async_trait]
impl Outside for WidgetHost {
    fn widgets(&self) -> &dyn Widgets {
        &self.0
    }
}

struct World {
    ws: Arc<Workspace>,
    parts: Arc<Parts>,
    _dir: TempDir,
}

impl World {
    fn new() -> Self {
        Self::with(Arc::new(Host))
    }

    fn with(outside: Arc<dyn Outside>) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = common::workspace(&dir.path().join("data"));
        {
            let mut state = ws.write();
            for (id, name) in [("pip", "Pip"), ("scout", "Scout")] {
                state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
            }
        }
        let mut registry = Registry::default();
        let parts = install(&ws, &mut registry, outside);
        Self { ws, parts, _dir: dir }
    }

    fn create(&self, data: Value) -> Result<String, String> {
        self.parts.routines.create(&self.ws, &data, T0, None, &mut Opts::default()).map_err(|error| error.message().to_owned())
    }

    fn update(&self, id: &str, data: Value) -> Result<Value, String> {
        self.parts.routines.update(&self.ws, id, &data, T0, "owner", &mut Opts::default()).map_err(|error| error.message().to_owned())
    }

    fn entry(&self, chat: &str) -> Value {
        self.ws.read().chat(chat).and_then(|chat| chat.schedules.as_ref()).and_then(|list| list.first().cloned()).expect("a schedule")
    }

    fn title(&self, chat: &str) -> String {
        self.ws.read().chat(chat).and_then(|chat| chat.title.clone()).unwrap_or_default()
    }
}

fn iso(at: &Value) -> String {
    bk_base::time::iso(at.as_i64().unwrap_or(0))
}

#[tokio::test]
async fn create_edit_pause_resume_duplicate_and_delete_a_routine() {
    let world = World::new();
    let r = &world.parts.routines;
    let daily = json!({"kind": "daily", "time": "09:00"});
    assert!(world.create(json!({"botId": "pip", "name": "x".repeat(81), "prompt": "Hi", "cadence": daily})).expect_err("too long").contains("80"));
    assert!(world.create(json!({"botId": "pip", "name": "Inbox", "prompt": "x".repeat(4001), "cadence": daily})).expect_err("too long").contains("4,000"));
    assert!(world.create(json!({"botId": "nobody", "name": "Inbox", "prompt": "Hi", "cadence": daily})).expect_err("no bot").contains("Unknown bot"));
    let id = world.create(json!({"botId": "pip", "name": "Inbox", "prompt": "Remind me to review my inbox.", "cadence": {"kind": "weekdays", "time": "09:00"}, "timezone": NY})).expect("made");
    assert_eq!(world.title(&id), "Routine · Inbox");
    let entry = world.entry(&id);
    assert_eq!(
        (entry.at("routine"), entry.at("enabled"), entry.at("createdAt"), entry.at("recurring"), entry.at("cron"), entry.at("timezone")),
        (&json!(true), &json!(true), &json!(T0), &json!(true), &json!("0 9 * * 1-5"), &json!(NY))
    );
    assert_eq!(iso(entry.at("nextAt")), "2026-11-17T14:00:00.000Z");

    world.update(&id, json!({"name": "Inbox sweep", "cadence": {"kind": "weekly", "time": "10:00", "days": ["mon"]}})).expect("edited");
    assert_eq!(world.title(&id), "Routine · Inbox sweep");
    let entry = world.entry(&id);
    assert_eq!((entry.at("cron"), entry.at("prompt")), (&json!("0 10 * * 1"), &json!("Remind me to review my inbox.")));

    r.set_enabled(&world.ws, &id, None, &json!(false), T0).expect("pauses");
    assert_eq!(world.entry(&id).at("enabled"), &json!(false));
    let later = world.entry(&id).at("nextAt").as_i64().expect("a time") + 7 * DAY;
    r.set_enabled(&world.ws, &id, None, &json!(true), later).expect("resumes");
    assert!(world.entry(&id).at("nextAt").as_i64().expect("a time") > later, "resuming moves the next run past now");

    let copy = r.duplicate(&world.ws, &id, "scout", T0, None).expect("duplicated");
    assert_eq!(world.ws.read().chat(&copy).map(|chat| chat.bot_id.clone()), Some("scout".to_owned()));
    assert_eq!(world.entry(&copy).at("name"), &json!("Inbox sweep"));
    {
        let state = world.ws.read();
        assert_eq!(bk_routines::routines::Routines::list(&state, Some("scout")).len(), 1);
        assert_eq!(bk_routines::routines::Routines::list(&state, None).len(), 2);
    }

    r.remove(&world.ws, &id).await.expect("removed");
    assert!(world.ws.read().chat(&id).is_none());
    // A routine that is not there is refused with the words the JavaScript uses.
    let gone = r.remove(&world.ws, &id).await.expect_err("it is gone").message().to_owned();
    assert!(gone.starts_with("Unknown"), "{gone}");
    r.remove(&world.ws, &copy).await.expect("removed");
    assert_eq!(bk_routines::routines::Routines::list(&world.ws.read(), None).len(), 0);
}

#[tokio::test]
async fn a_one_time_routine_that_finished_cannot_be_resumed_and_a_plain_schedule_can() {
    let world = World::new();
    let r = &world.parts.routines;
    let id = world.create(json!({"botId": "pip", "name": "Stretch", "prompt": "Remind me to stretch.", "cadence": {"kind": "once", "date": "2026-11-18", "time": "09:00"}, "timezone": NY})).expect("made");
    let due = world.entry(&id).at("nextAt").as_i64().expect("a time");
    {
        let mut state = world.ws.write();
        let entry = state.chat_mut(&id).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()).expect("the entry");
        entry.put("nextAt", Value::Null);
        entry.put("finishedAt", due);
    }
    let refused = r.set_enabled(&world.ws, &id, None, &json!(true), due + 1).expect_err("it has passed").message().to_owned();
    assert!(refused.contains("one-time"), "{refused}");

    // Resuming a plain /every schedule restores it.
    let plain = {
        let mut chat = Chat { id: "plain".into(), bot_id: "scout".into(), title: Some("Plain".into()), ..Chat::default() };
        chat.schedules = Some(vec![json!({"id": 4, "prompt": "Ping", "nextAt": 1000, "intervalMs": 60000, "recurring": true, "enabled": false})]);
        world.ws.write().push_chat(chat);
        "plain"
    };
    r.set_enabled(&world.ws, plain, Some(&json!(4)), &json!(true), 67_000).expect("resumes");
    assert_eq!(world.ws.read().chat(plain).and_then(|chat| chat.schedules.as_ref()).map(|list| list[0].at("nextAt").clone()), Some(json!(121_000)));
    r.remove_schedule(&world.ws, plain, &json!(4)).expect("removed");
    assert_eq!(world.ws.read().chat(plain).and_then(|chat| chat.schedules.as_ref()).map(Vec::len), Some(0));
}

#[test]
fn a_widget_routine_keeps_its_rhythm_through_a_pause_and_a_refused_resume_changes_nothing() {
    let world = World::with(Arc::new(WidgetHost(Kept)));
    let r = &world.parts.routines;
    let id = world
        .create(json!({"botId": "pip", "name": "Widget: Steps", "prompt": "Refresh.", "cadence": {"kind": "daily", "time": "09:00"}, "timezone": NY}))
        .expect("made");
    let edit = |change: &dyn Fn(&mut Value)| {
        let mut state = world.ws.write();
        change(state.chat_mut(&id).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()).expect("the entry"));
    };
    edit(&|entry| entry.put("widgetId", "w1"));

    r.set_enabled(&world.ws, &id, None, &json!(false), T0).expect("pauses");
    let paused = world.entry(&id);
    assert_eq!((paused.at("enabled"), paused.at("widgetMinutes")), (&json!(false), &json!(60)));

    edit(&|entry| entry.drop_field("widgetMinutes"));
    let before = world.entry(&id);
    let refused = r.set_enabled(&world.ws, &id, None, &json!(true), T0).expect_err("no rhythm");
    assert_eq!(refused.message(), "Enable scheduled updates in the widget editor first.");
    assert_eq!(world.entry(&id), before, "a refused resume changes nothing");

    edit(&|entry| entry.put("widgetMinutes", 60));
    r.set_enabled(&world.ws, &id, None, &json!(true), T0).expect("resumes");
    assert_eq!(world.entry(&id).at("enabled"), &json!(true));
}

#[test]
fn self_destructing_routines_validate_and_follow_their_cadence() {
    let world = World::new();
    let r = &world.parts.routines;
    let once = json!({"kind": "once", "date": "2026-11-18", "time": "09:00"});
    let refused = world
        .create(json!({"botId": "pip", "name": "Daily", "prompt": "Hi", "cadence": {"kind": "daily", "time": "09:00"}, "timezone": NY, "deleteAfterRun": true}))
        .expect_err("recurring");
    assert!(refused.contains("one-time"), "{refused}");
    let refused = world
        .create(json!({"botId": "pip", "name": "Bad", "prompt": "Hi", "cadence": once, "timezone": NY, "deleteAfterRun": "yes"}))
        .expect_err("not a boolean");
    assert!(refused.contains("true or false"), "{refused}");
    let id = world.create(json!({"botId": "pip", "name": "One-off", "prompt": "Remind me", "cadence": once, "timezone": NY, "deliver": {"to": "chat"}, "deleteAfterRun": true})).expect("made");
    assert_eq!(world.entry(&id).at("deleteAfterRun"), &json!(true));
    let copy = r.duplicate(&world.ws, &id, "pip", T0, None).expect("duplicated");
    assert_eq!(world.entry(&copy).at("deleteAfterRun"), &json!(true));
    world.update(&id, json!({"cadence": {"kind": "daily", "time": "09:00"}, "timezone": NY})).expect("edited");
    assert!(world.entry(&id).at("deleteAfterRun").is_null(), "switching away from a one-time cadence clears it");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_self_destructing_routine_is_swept_by_the_clock() {
    let world = World::new();
    let id = world
        .create(json!({"botId": "pip", "name": "Remind: Restart cleanup", "prompt": "Remind me", "cadence": {"kind": "once", "date": "2026-11-18", "time": "09:00"}, "timezone": NY, "deliver": {"to": "chat"}, "deleteAfterRun": true}))
        .expect("made");
    {
        let mut state = world.ws.write();
        let entry = state.chat_mut(&id).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()).expect("the entry");
        entry.put("nextAt", Value::Null);
        entry.put("finishedAt", T0 + 1000);
        entry.put("deleteAfterRunAt", T0 + 6000);
    }
    world.parts.scheduler.tick_chat_schedules(&world.ws, T0 + 5000);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(world.ws.read().chat(&id).is_some(), "before deleteAfterRunAt it is still there");
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0 + 5000), Some(T0 + 6000));
    world.parts.scheduler.tick_chat_schedules(&world.ws, T0 + 6000);
    for _ in 0..100 {
        if world.ws.read().chat(&id).is_none() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the routine was not swept");
}

#[test]
fn a_bot_has_at_most_five_hundred_routines_and_each_bot_has_its_own_quota() {
    let world = World::new();
    assert_eq!(bk_routines::cadence::MAX_ROUTINES_PER_BOT, 500);
    assert_eq!(bk_routines::cadence::MIN_ROUTINE_INTERVAL_MS, 60_000);
    {
        let mut state = world.ws.write();
        for number in 1..bk_routines::cadence::MAX_ROUTINES_PER_BOT {
            let mut chat = Chat { id: format!("r-{number}"), bot_id: "pip".into(), title: Some(format!("Routine · R{number}")), ..Chat::default() };
            chat.schedules = Some(vec![
                json!({"id": 1, "routine": true, "enabled": true, "name": format!("R{number}"), "prompt": "Hi", "cadence": {"kind": "daily", "time": "09:00"}, "cron": "0 9 * * *", "timezone": "UTC", "recurring": true, "nextAt": T0 + 60_000}),
            ]);
            state.push_chat(chat);
        }
    }
    assert_eq!(
        world.create(json!({"botId": "pip", "name": "499 more", "prompt": "Hi", "cadence": {"kind": "daily", "time": "09:00"}, "timezone": "UTC"})).map(|_| ()),
        Ok(())
    );
    let refused = world
        .create(json!({"botId": "pip", "name": "One too many", "prompt": "Nope.", "cadence": {"kind": "daily", "time": "09:00"}, "timezone": "UTC"}))
        .expect_err("a 501st");
    assert!(refused.contains("already has 500 routines"), "{refused}");
    let other =
        world.create(json!({"botId": "scout", "name": "Scout routine", "prompt": "Hi", "cadence": {"kind": "custom", "cron": "* * * * *"}, "timezone": "UTC"}));
    assert!(other.is_ok(), "{other:?}");
}
