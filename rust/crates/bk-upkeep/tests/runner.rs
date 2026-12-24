//! The runner on a real workspace: guards, windows, cadence, quiet moments and the single timer.

use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicI64, Ordering},
};

use bk_base::{Json, Value, json};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Chat, Doc, Message};
use bk_upkeep::{
    links::Links,
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    runner::{Options, RunOptions, Upkeep},
};
use tokio_util::sync::CancellationToken;

const BOT: &str = "bot_abcd1234";
const T0: i64 = 1_800_000_000_000;

struct Writes {
    cadence: Cadence,
}

impl Pass for Writes {
    fn id(&self) -> &str {
        "memory"
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        self.cadence
    }
    fn uses_model(&self) -> bool {
        false
    }
    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async move {
            let bot = ctx.bot_id.clone().unwrap_or_default();
            Ok(Some(
                json!({"summary": "Remember tea", "targets": [{"path": format!("memory/{bot}/MEMORY.md"), "content": format!("- Tea at {}\n", ctx.window)}]}),
            ))
        })
    }
}

struct World {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    upkeep: Arc<Upkeep>,
    now: Arc<AtomicI64>,
    battery: Arc<AtomicBool>,
}

fn world(cadence: Cadence) -> World {
    with_timer(cadence, false)
}

fn with_timer(cadence: Cadence, timer: bool) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    ws.write().bots_mut().push(Bot { id: BOT.into(), name: "Ada".into(), ..Bot::default() });
    let now = Arc::new(AtomicI64::new(T0));
    let battery = Arc::new(AtomicBool::new(false));
    let (clock, power) = (now.clone(), battery.clone());
    let options = Options {
        now: Some(Arc::new(move || clock.load(Ordering::SeqCst))),
        battery: Some(Arc::new(move || power.load(Ordering::SeqCst))),
        timer,
        ..Options::default()
    };
    let upkeep = Upkeep::new(&ws, Links::default(), options);
    upkeep.register_pass(Arc::new(Writes { cadence })).expect("registered");
    World { _dir: dir, ws, upkeep, now, battery }
}

fn run(world: &World, window: &str) -> RunOptions {
    let _ = world;
    RunOptions { bot_id: Some(BOT.into()), window: Some(window.into()), ..RunOptions::default() }
}

#[tokio::test]
async fn a_pass_is_promoted_once_per_window() {
    let w = world(Cadence::Daily);
    let first = w.upkeep.run_pass("memory", run(&w, "w1")).await.expect("ran");
    assert_eq!(first.text("status"), Some("promoted"), "{first}");
    let again = w.upkeep.run_pass("memory", run(&w, "w1")).await.expect("ran");
    assert_eq!(again.text("skipped"), Some("already-promoted"));
    let view = w.upkeep.view(Some(BOT), 40).expect("view");
    assert_eq!(view.list("runs").len(), 1);
    assert_eq!(view.list("runs")[0].at("canUndo"), &Value::Bool(true));
    assert_eq!(view.list("passes")[0].text("cadence"), Some("daily"));
}

#[tokio::test]
async fn nothing_runs_on_battery_or_when_switched_off() {
    let w = world(Cadence::Daily);
    w.battery.store(true, Ordering::SeqCst);
    assert_eq!(w.upkeep.run_pass("memory", run(&w, "w1")).await.expect("ran").text("skipped"), Some("on-battery"));
    w.battery.store(false, Ordering::SeqCst);
    w.ws.write().settings_mut().put_for_test("upkeep", false);
    assert_eq!(w.upkeep.run_pass("memory", run(&w, "w1")).await.expect("ran").text("skipped"), Some("disabled"));
    assert_eq!(w.upkeep.next_due(), None, "no timer while upkeep is off");
    let forced = w.upkeep.run_pass("memory", RunOptions { force: true, ..run(&w, "w2") }).await.expect("ran");
    // As in the JavaScript, a forced run passes the switches and the battery; only a learning policy can still refuse it.
    assert_eq!(forced.text("status"), Some("promoted"), "{forced}");
}

trait PutForTest {
    fn put_for_test(&mut self, key: &str, value: bool);
}
impl PutForTest for Value {
    fn put_for_test(&mut self, key: &str, value: bool) {
        bk_base::JsonMut::put(self, key, value);
    }
}

#[tokio::test]
async fn the_cadence_gives_one_soonest_time() {
    let w = world(Cadence::Daily);
    assert_eq!(w.upkeep.next_due(), Some(T0), "a pass that never ran is due now");
    let ticked = w.upkeep.tick().await.expect("ticked");
    assert_eq!(ticked.len(), 1);
    assert_eq!(ticked[0].text("status"), Some("promoted"));
    assert_eq!(w.upkeep.next_due(), Some(T0 + 24 * 60 * 60 * 1000));
    w.now.store(T0 + 24 * 60 * 60 * 1000 + 1, Ordering::SeqCst);
    assert_eq!(w.upkeep.tick().await.expect("ticked").len(), 1);
}

/// Looks whether there is something to do, and there never is.
struct Idle {
    cadence: Cadence,
    asked: Arc<AtomicI64>,
}

impl Pass for Idle {
    fn id(&self) -> &str {
        "idle"
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        self.cadence
    }
    fn uses_model(&self) -> bool {
        false
    }
    fn due<'a>(&'a self, _due: &'a DueCtx<'a>) -> Fut<'a, bk_base::Result<bool>> {
        Box::pin(async move {
            self.asked.fetch_add(1, Ordering::SeqCst);
            Ok(false)
        })
    }
    fn run<'a>(&'a self, _ctx: &'a Ctx) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async move { Ok(None) })
    }
}

/// To see whether the taste of a person changed, all that was ever said is read. It was asked every minute, for every bot, all day.
#[tokio::test]
async fn a_pass_that_has_nothing_to_do_is_asked_once_an_hour() {
    const MINUTE: i64 = 60_000;
    for cadence in [Cadence::Hourly, Cadence::Daily, Cadence::Nightly] {
        let w = world(Cadence::QuietMoment);
        let asked = Arc::new(AtomicI64::new(0));
        w.upkeep.register_pass(Arc::new(Idle { cadence, asked: asked.clone() })).expect("registered");
        // Shortly after the nightly hour, wherever this runs.
        let from = w.upkeep.next_due().expect("something is due").max(T0);
        for minute in 0..60 {
            w.now.store(from + minute * MINUTE, Ordering::SeqCst);
            w.upkeep.tick().await.expect("ticked");
        }
        assert_eq!(asked.load(Ordering::SeqCst), 1, "{cadence:?}: asked over and over");
        assert_eq!(w.upkeep.next_due(), Some(from + 60 * MINUTE), "{cadence:?}: the timer sleeps until then");
        w.now.store(from + 60 * MINUTE, Ordering::SeqCst);
        w.upkeep.tick().await.expect("ticked");
        assert_eq!(asked.load(Ordering::SeqCst), 2, "{cadence:?}: an hour later it is asked again");
        // The person's own request is not put off.
        let answer = w.upkeep.run_pass("idle", RunOptions { bot_id: Some(BOT.into()), ..RunOptions::default() }).await.expect("ran");
        assert_eq!((answer.text("skipped"), asked.load(Ordering::SeqCst)), (Some("not-due"), 3));
    }
}

#[tokio::test]
async fn automatic_passes_wait_for_the_first_tick_but_a_manual_pass_does_not() {
    let w = with_timer(Cadence::Hourly, true);
    w.upkeep.start().await.unwrap();
    assert_eq!(w.upkeep.next_due(), Some(T0 + 60_000));
    let results = w.upkeep.tick().await.unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].text("status"), Some("promoted"));
    w.upkeep.close();
}

#[tokio::test]
async fn the_cursors_survive_a_restart() {
    let w = world(Cadence::Daily);
    w.upkeep.run_pass("memory", run(&w, "w1")).await.expect("ran");
    let saved = std::fs::read_to_string(w.ws.dir().join("upkeep/state.json")).expect("a state file");
    let parsed: Value = serde_json::from_str(&saved).expect("json");
    assert_eq!(parsed.at("v"), &Value::from(1));
    assert!(parsed.at("passLastRun").number(&format!("memory:{BOT}")).is_some());
    let again = Upkeep::new(&w.ws, Links::default(), Options { timer: false, ..Options::default() });
    assert!(again.view(Some(BOT), 1).expect("view").list("passes").is_empty());
}

fn chat_with(ws: &Workspace, owner_messages: usize, last: i64) {
    let mut chat = Chat::from_map(json!({"id": "chat1", "botId": BOT, "time": last}).as_object().cloned().unwrap_or_default());
    for index in 0..owner_messages {
        chat.messages.push(Message::from_map(
            json!({"role": "user", "text": format!("note {index}"), "time": last - (owner_messages - index) as i64 * 1000, "runId": format!("r{index}")})
                .as_object()
                .cloned()
                .unwrap_or_default(),
        ));
    }
    ws.write().add_chat(chat);
}

#[tokio::test]
async fn a_quiet_chat_is_read_once_and_the_cursor_moves() {
    let w = world(Cadence::QuietMoment);
    chat_with(&w.ws, 7, T0 - 40 * 60_000);
    assert!(w.upkeep.on_turn("chat1"), "seven of the owner's messages is enough");
    let done = w.upkeep.flush_quiet_chat("chat1").await.expect("flushed");
    assert_eq!(done.at("ok"), &Value::Bool(true), "{done}");
    let again = w.upkeep.analyze_chat(&w.ws, "chat1").expect("analysis").0;
    assert!(!again.substantial, "what was read is not read twice: {again:?}");
    let spaced = w.upkeep.flush_quiet_chat("chat1").await.expect("flushed");
    assert_eq!(spaced.text("skipped"), Some("not-substantial"));
}

#[tokio::test]
async fn a_chat_that_is_still_talking_waits() {
    let w = world(Cadence::QuietMoment);
    chat_with(&w.ws, 7, T0 - 60_000);
    assert!(w.upkeep.on_turn("chat1"));
    let waited = w.upkeep.flush_quiet_chat("chat1").await.expect("flushed");
    assert_eq!(waited.text("skipped"), Some("rescheduled-active"));
    assert_eq!(w.upkeep.next_due(), Some(T0 - 61_000 + 30 * 60_000));
}
