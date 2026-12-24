//! Routines at work in a workspace: what the clock starts, what a script's run leaves, what a person's message at the same moment
//! does to it, and what a restart finds at each point. Ported from desktop/test/routines.test.mjs and the notes of `runScriptRoutine`.

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc, Barrier,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
use bk_core::{Begin, Engine, Event, Registry, Sender, Sent, Turn, Workspace, rules};
use bk_routines::{
    install::{Parts, install},
    outside::{GoOn, Outside},
    routines::Opts,
};
use bk_state::{Bot, Message, Run, State};
use parking_lot::Mutex;
use tempfile::TempDir;

/// 2026-03-02T00:00:00Z, a Monday: far from a change of clocks in UTC, which these tests use.
const T0: i64 = 1_772_409_600_000;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
struct Sending {
    chat: String,
    text: String,
    options: Map,
}

/// An engine that takes a chat the way the real one does (the chat, the run and its message in one hold of the state, and a
/// refusal when the chat works) and lets a test end the turns it started.
#[derive(Default)]
struct Fake {
    sent: Mutex<Vec<Sending>>,
    live: Mutex<HashMap<String, Arc<Turn>>>,
    /// Refuses every send while set, as an engine that is not up yet.
    refuse: AtomicBool,
}

impl Fake {
    fn start(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: &Map) -> Result<Sent> {
        if self.refuse.load(Ordering::SeqCst) {
            return Err(Error::new("The engine is not up."));
        }
        let run_id = bk_base::uuid();
        {
            let mut state = ws.write();
            let bot = rules::chat(&state, chat)?.bot_id.clone();
            let turn = Turn::new(ws, Begin { chat_id: chat.into(), run_id: run_id.clone(), bot_id: bot, sender: Sender::default(), ..Begin::default() });
            if !ws.active.begin(&mut state, &turn) {
                return Err(Error::new("Chat unavailable or already working"));
            }
            let mut run = Run { id: run_id.clone(), chat_id: chat.into(), time: now_ms(), status: "Working".into(), ..Run::default() };
            for key in ["trigger", "scheduleId", "occurrence"] {
                if let Some(value) = options.get(key) {
                    run.extra.insert(key.into(), value.clone());
                }
            }
            state.add_run(run);
            if let Some(chat) = state.chat_mut(chat) {
                chat.messages.push(Message {
                    role: "user".into(),
                    text: Some(text.into()),
                    run_id: Some(run_id.clone()),
                    time: Some(now_ms()),
                    ..Message::default()
                });
            }
            self.live.lock().insert(run_id.clone(), turn);
        }
        self.sent.lock().push(Sending { chat: chat.into(), text: text.into(), options: options.clone() });
        Ok(Sent { run: Some(run_id), ..Sent::default() })
    }

    /// A person's message.
    fn person(&self, ws: &Arc<Workspace>, chat: &str) -> Result<Sent> {
        let mut options = Map::new();
        options.insert("trigger".into(), "message".into());
        self.start(ws, chat, "Hello", &options)
    }

    /// Ends a turn: its run is done and its chat is free.
    fn finish(&self, ws: &Arc<Workspace>, run: &str) {
        let Some(turn) = self.live.lock().remove(run) else { return };
        let chat = turn.chat_id.clone();
        {
            let mut state = ws.write();
            if let Some(run) = state.run_mut(&turn.run_id) {
                run.status = "Completed".into();
                run.finished = Some(now_ms());
            }
            ws.active.end(&mut state, &turn);
        }
        ws.tell(Event::Turn { chat, run: turn.run_id.clone() });
    }

    fn finish_all(&self, ws: &Arc<Workspace>) {
        let runs: Vec<String> = self.live.lock().keys().cloned().collect();
        for run in runs {
            self.finish(ws, &run);
        }
    }
}

impl Engine for Fake {
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.start(ws, chat, text, &options)
    }
}

/// A host whose engine goes on with a script routine's run as the bot's turn, in the chat the script's turn holds.
struct Host {
    fake: Arc<Fake>,
    /// What the follow-up saw when it was asked: whether the chat was the script's turn's.
    held: Mutex<Vec<bool>>,
    /// Refuses the follow-up while set.
    refuse: AtomicBool,
}

#[async_trait::async_trait]
impl Outside for Host {
    fn follow_up(&self, ws: &Arc<Workspace>, state: &mut State, held: &Arc<Turn>) -> Result<GoOn> {
        if self.refuse.load(Ordering::SeqCst) {
            return Err(Error::new("The engine is not up."));
        }
        self.held.lock().push(ws.active.is(held));
        let next = Turn::new(ws, Begin { chat_id: held.chat_id.clone(), run_id: held.run_id.clone(), bot_id: held.bot_id.clone(), ..Begin::default() });
        assert!(ws.active.hand_on(state, held, &next), "the chat is the script's turn's");
        let (fake, run) = (self.fake.clone(), held.run_id.clone());
        Ok(Box::new(move || {
            fake.live.lock().insert(run, next);
        }))
    }
}

struct World {
    ws: Arc<Workspace>,
    parts: Arc<Parts>,
    fake: Arc<Fake>,
    host: Arc<Host>,
    dir: TempDir,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let world = Self::open(dir);
        world.ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        world
    }

    /// Opens the folder. A folder that was used before has what it had.
    fn open(dir: TempDir) -> Self {
        let ws = common::workspace(&dir.path().join("data"));
        let fake = Arc::new(Fake::default());
        ws.put_engine(fake.clone());
        let host = Arc::new(Host { fake: fake.clone(), held: Mutex::new(Vec::new()), refuse: AtomicBool::new(false) });
        let mut registry = Registry::default();
        let parts = install(&ws, &mut registry, host.clone());
        Self { ws, parts, fake, host, dir }
    }

    /// Closes the workspace after everything that was changed is saved, and opens the folder again: a restart.
    async fn restart(self) -> Self {
        self.ws.store().stop().await.expect("the state is saved");
        self.parts.scheduler.stop();
        let Self { ws, parts, fake, host, dir } = self;
        drop((ws, parts, fake, host));
        Self::open(dir)
    }

    /// Makes a routine as the owner does, at `T0`.
    fn routine(&self, fields: Value) -> String {
        let mut data =
            json!({"botId": "pip", "name": "Morning", "prompt": "Say good morning.", "cadence": {"kind": "daily", "time": "09:00"}, "timezone": "UTC"});
        for (key, value) in fields.as_object().expect("fields") {
            data.as_object_mut().expect("data").insert(key.clone(), value.clone());
        }
        self.parts.routines.create(&self.ws, &data, T0, None, &mut Opts::default()).expect("the routine is made")
    }

    fn entry(&self, chat: &str) -> Value {
        let state = self.ws.read();
        state.chat(chat).and_then(|chat| chat.schedules.as_ref()).and_then(|list| list.first().cloned()).expect("a schedule")
    }

    fn sent(&self) -> Vec<Sending> {
        self.fake.sent.lock().clone()
    }

    /// The runs of a chat, as `(trigger, status)`.
    fn runs(&self, chat: &str) -> Vec<(String, String)> {
        self.ws
            .read()
            .runs()
            .iter()
            .filter(|run| run.chat_id == chat)
            .map(|run| (run.extra.text("trigger").unwrap_or_default().to_owned(), run.status.clone()))
            .collect()
    }

    /// Moves the routine's next time to a day from the real clock, which a restarted host reads (these tests keep their own time).
    fn postpone(&self, chat: &str) {
        let mut state = self.ws.write();
        if let Some(entry) = state.chat_mut(chat).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()) {
            entry.put("nextAt", now_ms() + DAY);
        }
    }

    fn tick(&self, now: i64) {
        self.parts.scheduler.tick_chat_schedules(&self.ws, now);
    }

    /// Waits until no turn of the chat works.
    async fn settled(&self, chat: &str) {
        for _ in 0..400 {
            if !self.ws.active.has(chat) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the chat is still working");
    }
}

fn script(world: &World, text: &str, extra: Value) -> String {
    let mut fields = json!({"script": text});
    for (key, value) in extra.as_object().expect("extra") {
        fields.as_object_mut().expect("fields").insert(key.clone(), value.clone());
    }
    world.routine(fields)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_script_routine_started_from_many_tasks_runs_once_and_leaves_nothing_working() {
    let world = World::new();
    let chat = script(&world, "sleep 1; echo hi", json!({}));
    let tasks = 12;
    let barrier = Arc::new(Barrier::new(tasks));
    let mut handles = Vec::new();
    for _ in 0..tasks {
        let (routines, ws, chat, barrier) = (world.parts.routines.clone(), world.ws.clone(), chat.clone(), barrier.clone());
        handles.push(tokio::task::spawn_blocking(move || {
            barrier.wait();
            routines.run_now(&ws, &chat).is_ok()
        }));
    }
    let mut started = 0;
    for handle in handles {
        started += usize::from(handle.await.expect("the task ends"));
    }
    assert_eq!(started, 1, "exactly one start gets the chat");
    world.settled(&chat).await;
    assert_eq!(world.runs(&chat), vec![("manual".to_owned(), "Completed".to_owned())]);
    let state = world.ws.read();
    let messages: Vec<_> =
        state.chat(&chat).expect("the chat").messages.iter().map(|message| (message.role.clone(), message.text.clone().unwrap_or_default())).collect();
    assert_eq!(messages, vec![("user".to_owned(), "Run the routine's script.".to_owned()), ("assistant".to_owned(), "hi".to_owned())]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_script_routine_that_is_due_when_a_person_writes_runs_once_and_the_message_is_answered_once() {
    let world = World::new();
    for round in 0..12 {
        let chat = script(&world, "echo hi", json!({"name": format!("Round {round}")}));
        let tasks = 6;
        let barrier = Arc::new(Barrier::new(tasks));
        let mut handles = Vec::new();
        for task in 0..tasks {
            let (scheduler, fake, ws, chat, barrier) = (world.parts.scheduler.clone(), world.fake.clone(), world.ws.clone(), chat.clone(), barrier.clone());
            handles.push(tokio::task::spawn_blocking(move || {
                barrier.wait();
                if task % 2 == 0 {
                    scheduler.tick_chat_schedules(&ws, T0 + 10 * HOUR);
                    true
                } else {
                    fake.person(&ws, &chat).is_ok()
                }
            }));
        }
        let mut person_runs = 0;
        for (task, handle) in handles.into_iter().enumerate() {
            let answered = handle.await.expect("the task ends");
            person_runs += usize::from(task % 2 == 1 && answered);
        }
        // What is left is done: the person's turn ends, the script runs out, and the clock looks again.
        for _ in 0..80 {
            world.fake.finish_all(&world.ws);
            world.tick(T0 + 10 * HOUR);
            if !world.ws.active.has(&chat)
                && world.fake.live.lock().is_empty()
                && world.runs(&chat).iter().filter(|(trigger, _)| trigger == "scheduled").count() == 1
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        world.settled(&chat).await;
        let runs = world.runs(&chat);
        assert_eq!(runs.iter().filter(|(trigger, _)| trigger == "scheduled").count(), 1, "round {round}: {runs:?}");
        assert_eq!(runs.iter().filter(|(trigger, _)| trigger == "message").count(), person_runs, "round {round}: {runs:?}");
        assert!(runs.iter().all(|(_, status)| status == "Completed"), "round {round}: {runs:?}");
        assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + DAY + 9 * HOUR), "round {round}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_prompt_that_is_due_when_a_person_writes_is_sent_once_and_the_message_is_answered_once() {
    let world = World::new();
    for round in 0..40 {
        let chat = world.routine(json!({"name": format!("Round {round}")}));
        let tasks = 6;
        let barrier = Arc::new(Barrier::new(tasks));
        let mut handles = Vec::new();
        for task in 0..tasks {
            let (scheduler, fake, ws, chat, barrier) = (world.parts.scheduler.clone(), world.fake.clone(), world.ws.clone(), chat.clone(), barrier.clone());
            handles.push(tokio::task::spawn_blocking(move || {
                barrier.wait();
                if task % 2 == 0 {
                    scheduler.tick_chat_schedules(&ws, T0 + 10 * HOUR);
                    true
                } else {
                    fake.person(&ws, &chat).is_ok()
                }
            }));
        }
        let mut person_runs = 0;
        for (task, handle) in handles.into_iter().enumerate() {
            let answered = handle.await.expect("the task ends");
            person_runs += usize::from(task % 2 == 1 && answered);
        }
        // The turn that holds the chat ends; the clock looks again, and again until nothing is left to start.
        for _ in 0..4 {
            world.fake.finish_all(&world.ws);
            world.tick(T0 + 10 * HOUR);
        }
        world.fake.finish_all(&world.ws);
        let runs = world.runs(&chat);
        assert_eq!(runs.iter().filter(|(trigger, _)| trigger == "scheduled").count(), 1, "round {round}: {runs:?}");
        assert_eq!(runs.iter().filter(|(trigger, _)| trigger == "message").count(), person_runs, "round {round}: {runs:?}");
        assert!(runs.iter().all(|(_, status)| status == "Completed"), "round {round}: {runs:?}");
        let entry = world.entry(&chat);
        assert!(entry.at("taking").is_null(), "round {round}: the mark is cleared: {entry}");
        assert_eq!(entry.at("nextAt"), &json!(T0 + DAY + 9 * HOUR), "round {round}");
    }
}

#[tokio::test]
async fn a_refused_occurrence_is_kept_and_started_when_the_chat_is_free() {
    let world = World::new();
    let chat = world.routine(json!({}));
    // A person's message holds the chat when the clock comes.
    let held = world.fake.person(&world.ws, &chat).expect("a person writes").run.expect("a run");
    world.tick(T0 + 10 * HOUR);
    assert!(world.runs(&chat).iter().all(|(trigger, _)| trigger == "message"), "the chat works, so nothing is started in it");
    assert!(world.entry(&chat).at("taking").is_null(), "nothing was taken: the schedule is still due");
    assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + 9 * HOUR));
    // The turn ends: the schedule starts at once.
    world.fake.finish(&world.ws, &held);
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0 + 10 * HOUR), Some(T0 + 9 * HOUR));
    world.tick(T0 + 10 * HOUR);
    assert_eq!(world.runs(&chat).iter().filter(|(trigger, _)| trigger == "scheduled").count(), 1);
    assert!(world.entry(&chat).at("taking").is_null());
}

#[tokio::test]
async fn an_engine_that_refuses_is_asked_a_few_times_and_the_mark_goes() {
    let world = World::new();
    let chat = world.routine(json!({}));
    world.fake.refuse.store(true, Ordering::SeqCst);
    world.tick(T0 + 10 * HOUR);
    assert_eq!(world.entry(&chat).at("taking").at("tries"), &json!(1));
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0 + 10 * HOUR), Some(T0 + 10 * HOUR), "a marked occurrence is looked at again at once");
    world.tick(T0 + 10 * HOUR);
    world.tick(T0 + 10 * HOUR);
    assert!(world.entry(&chat).at("taking").is_null(), "after the third refusal it is let go");
    world.fake.refuse.store(false, Ordering::SeqCst);
    world.tick(T0 + 10 * HOUR);
    assert!(world.runs(&chat).is_empty(), "the schedule had moved on: the lost occurrence is not run later");
}

#[tokio::test]
async fn a_one_time_prompt_of_a_chat_is_removed_when_it_has_started() {
    let world = World::new();
    let chat = world.routine(json!({}));
    {
        let mut state = world.ws.write();
        let chat = state.chat_mut(&chat).expect("the chat");
        chat.schedules = Some(vec![json!({"id": 2, "prompt": "Check the build.", "enabled": true, "recurring": false, "nextAt": T0 + HOUR})]);
    }
    world.tick(T0 + 2 * HOUR);
    let sent = world.sent();
    assert_eq!((sent.len(), sent[0].text.as_str()), (1, "Check the build."));
    assert_eq!(sent[0].options.get("title"), Some(&json!("Scheduled · Check the build.")));
    let left = world.ws.read().chat(&chat).and_then(|chat| chat.schedules.clone()).unwrap_or_default();
    assert!(left.is_empty(), "{left:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_after_an_occurrence_was_taken_and_before_it_started_starts_it_once() {
    let world = World::new();
    let chat = world.routine(json!({}));
    // The engine is not up: the occurrence is taken and marked, and the schedule moves on.
    world.fake.refuse.store(true, Ordering::SeqCst);
    world.tick(T0 + 10 * HOUR);
    assert!(!world.entry(&chat).at("taking").is_null());
    let world = world.restart().await;
    assert!(world.runs(&chat).is_empty());
    assert!(!world.entry(&chat).at("taking").is_null(), "the mark is on disk");
    world.parts.scheduler.recover(&world.ws);
    assert_eq!(world.sent().len(), 1, "started once, on start");
    assert!(world.entry(&chat).at("taking").is_null());
    world.fake.finish_all(&world.ws);
    world.tick(T0 + 10 * HOUR);
    assert_eq!(world.sent().len(), 1, "and not again");
    assert_eq!(world.runs(&chat), vec![("scheduled".to_owned(), "Completed".to_owned())]);
    assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + DAY + 9 * HOUR));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_after_the_run_exists_and_before_the_mark_was_cleared_starts_nothing() {
    let world = World::new();
    let chat = world.routine(json!({}));
    world.tick(T0 + 10 * HOUR);
    let run = world.ws.read().runs().first().cloned().expect("the run");
    let occurrence = run.extra.text("occurrence").expect("the run keeps its occurrence").to_owned();
    // The state of a crash between the engine's start and the clearing of the mark.
    {
        let mut state = world.ws.write();
        let slot = state.chat_mut(&chat).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()).expect("the entry");
        slot.put("taking", json!({"id": occurrence, "at": T0 + 10 * HOUR, "trigger": "scheduled", "tries": 0}));
        state.run_mut(&run.id).expect("the run").status = "Completed".into();
    }
    let world = world.restart().await;
    world.parts.scheduler.recover(&world.ws);
    assert!(world.sent().is_empty(), "the run is there: nothing is started");
    assert!(world.entry(&chat).at("taking").is_null(), "the mark goes");
    assert_eq!(world.runs(&chat), vec![("scheduled".to_owned(), "Completed".to_owned())]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_while_a_script_runs_ends_its_run_and_does_not_run_the_occurrence_again() {
    let world = World::new();
    let chat = script(&world, "sleep 5; echo late", json!({}));
    world.tick(T0 + 10 * HOUR);
    assert!(world.ws.active.has(&chat));
    assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + DAY + 9 * HOUR), "taken whole: the schedule moved on in the hold that wrote the run");
    let world = world.restart().await;
    // What the engine's own recovery finds is a run that waits for nothing: the script is not run again.
    let before = world.runs(&chat);
    assert_eq!(before, vec![("scheduled".to_owned(), "Working".to_owned())]);
    world.postpone(&chat);
    world.parts.scheduler.recover(&world.ws);
    {
        let state = world.ws.read();
        let run = state.runs().first().expect("the run");
        assert_eq!(
            (run.status.as_str(), run.ending.as_deref(), run.detail.as_deref()),
            ("Interrupted", Some("interrupted"), Some("Botkins closed while the script ran."))
        );
        assert!(run.extra.at("scriptRunning").is_null());
        assert_eq!(run.steps.first().and_then(|step| step.status.as_deref()), Some("Interrupted"));
    }
    world.tick(T0 + 10 * HOUR);
    assert_eq!(world.runs(&chat).len(), 1, "the occurrence ran exactly once");
    assert!(!world.ws.active.has(&chat));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_with_a_follow_up_keeps_the_chat_until_the_bots_turn_of_the_same_run_ends() {
    let world = World::new();
    let chat = script(&world, "echo 42", json!({"followUp": true}));
    let run = world.parts.routines.run_now(&world.ws, &chat).expect("it starts").run.expect("a run");
    // People write in the chat all the while, from the moment the script holds it: none gets it until the follow-up turn is over.
    let stop = Arc::new(AtomicBool::new(false));
    let hammer = {
        let (fake, ws, chat, stop) = (world.fake.clone(), world.ws.clone(), chat.clone(), stop.clone());
        tokio::task::spawn_blocking(move || {
            let mut taken = Vec::new();
            while !stop.load(Ordering::SeqCst) {
                if let Ok(sent) = fake.person(&ws, &chat) {
                    let run = sent.run.unwrap_or_default();
                    taken.push(run.clone());
                    fake.finish(&ws, &run);
                }
                std::thread::yield_now();
            }
            taken
        })
    };
    // As long as a busy computer needs. The hammer is stopped before anything is asserted: it would go on forever after a failure.
    for _ in 0..3000 {
        if world.host.held.lock().len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    stop.store(true, Ordering::SeqCst);
    let taken = hammer.await.expect("the hammer ends");
    assert_eq!(world.host.held.lock().clone(), vec![true], "the follow-up was asked while the chat was the script's turn's");
    assert!(taken.is_empty(), "no message got the chat while the script and its follow-up held it: {taken:?}");
    assert!(world.ws.active.has(&chat), "the bot's turn of the same run has the chat");
    assert_eq!(world.ws.read().runs().len(), 1);
    let extra = world.ws.read().run(&run).and_then(|run| run.extra.at("recovery").text("extra").map(str::to_owned)).unwrap_or_default();
    assert!(extra.contains("```\n42\n```"), "{extra}");
    world.fake.finish(&world.ws, &run);
    assert!(!world.ws.active.has(&chat));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_after_the_follow_up_took_over_leaves_the_run_for_the_engine_to_resume() {
    let world = World::new();
    let chat = script(&world, "echo 42", json!({"followUp": true}));
    let run = world.parts.routines.run_now(&world.ws, &chat).expect("it starts").run.expect("a run");
    for _ in 0..400 {
        if world.fake.live.lock().contains_key(&run) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let world = world.restart().await;
    world.postpone(&chat);
    world.parts.scheduler.recover(&world.ws);
    let state = world.ws.read();
    let kept = state.run(&run).expect("the run");
    // What the engine's recovery needs to resume it: no script marker, its message, and what the bot is to be told.
    assert_eq!(kept.status, "Working");
    assert!(kept.extra.at("scriptRunning").is_null());
    assert!(kept.extra.at("recovery").text("extra").is_some_and(|text| text.contains("42")));
    assert!(
        state.chat(&chat).is_some_and(|chat| chat.messages.iter().any(|message| message.run_id.as_deref() == Some(run.as_str()) && message.role == "user"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follow_up_that_the_engine_refuses_ends_the_run_as_failed_and_frees_the_chat() {
    let world = World::new();
    world.host.refuse.store(true, Ordering::SeqCst);
    let chat = script(&world, "echo 42", json!({"followUp": true}));
    world.parts.routines.run_now(&world.ws, &chat).expect("it starts");
    world.settled(&chat).await;
    let state = world.ws.read();
    let run = state.runs().first().expect("the run");
    assert_eq!((run.status.as_str(), run.ending.as_deref(), run.detail.as_deref()), ("Needs you", Some("failed"), Some("The engine is not up.")));
    assert!(run.extra.at("recovery").is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_login_that_a_script_prints_is_hidden_in_the_run_the_reply_and_the_follow_ups_prompt() {
    for follow_up in [false, true] {
        let world = World::new();
        // Quoted, so that it is one line in PowerShell too, which scripts run in on Windows.
        let chat = script(&world, "echo \"got made-up-Login-$((7000 + 431))\"", json!({"followUp": follow_up}));
        let run = world.parts.routines.run_now(&world.ws, &chat).expect("it starts").run.expect("a run");
        if follow_up {
            for _ in 0..400 {
                if world.fake.live.lock().contains_key(&run) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        } else {
            world.settled(&chat).await;
        }
        let state = world.ws.read();
        let kept = state.run(&run).expect("the run");
        let last = state.chat(&chat).expect("the chat").messages.iter().last().expect("a message").clone();
        let said = format!("{kept:?} {last:?}");
        assert!(!said.contains(common::HIDDEN), "{said}");
        assert_eq!(kept.steps.iter().filter(|step| step.output.as_deref().is_some_and(|output| output.contains("got •••"))).count(), 1, "{said}");
        // The reply, or what the bot is told of the script.
        let told = if follow_up { kept.extra.at("recovery").text("extra").map(str::to_owned) } else { last.text };
        assert!(told.as_deref().is_some_and(|text| text.contains("got •••")), "{told:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_script_needs_the_person_and_says_how_it_ended() {
    let world = World::new();
    let chat = script(&world, "echo oops; exit 3", json!({}));
    world.parts.routines.run_now(&world.ws, &chat).expect("it starts");
    world.settled(&chat).await;
    let state = world.ws.read();
    let run = state.runs().first().expect("a run");
    assert_eq!((run.status.as_str(), run.ending.as_deref()), ("Needs you", Some("failed")));
    assert!(run.detail.as_deref().unwrap_or_default().contains('3'), "{:?}", run.detail);
    assert_eq!(run.extra.at("script").at("exitCode"), &json!(3));
    assert!(run.extra.at("scriptRunning").is_null());
}

#[tokio::test]
async fn a_routine_that_is_running_is_not_started_again() {
    let world = World::new();
    let chat = script(&world, "sleep 1", json!({}));
    world.parts.routines.run_now(&world.ws, &chat).expect("it starts");
    let refused = world.parts.routines.run_now(&world.ws, &chat).expect_err("it is running").to_string();
    assert_eq!(refused, "This routine is already running");
    world.settled(&chat).await;
}

#[tokio::test]
async fn a_due_routine_is_sent_once_and_missed_days_collapse_to_one_run() {
    let world = World::new();
    let chat = world.routine(json!({}));
    assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + 9 * HOUR));
    // Not yet due.
    world.tick(T0 + 9 * HOUR - 1);
    assert!(world.sent().is_empty());
    // Three mornings pass while the computer is off: one run, and the next morning is the one to come.
    let late = T0 + 3 * DAY + 10 * HOUR;
    world.tick(late);
    let sent = world.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].chat.as_str(), sent[0].text.as_str()), (chat.as_str(), "Say good morning."));
    assert_eq!(sent[0].options.get("trigger"), Some(&json!("scheduled")));
    assert_eq!(sent[0].options.get("scheduleId"), Some(&json!(1)));
    assert_eq!(sent[0].options.get("title"), Some(&json!("Morning")));
    assert_eq!(sent[0].options.get("allowScript"), Some(&json!(true)));
    assert_eq!(world.entry(&chat).at("nextAt"), &json!(T0 + 4 * DAY + 9 * HOUR));
    // Nothing is due again until then.
    world.fake.finish_all(&world.ws);
    world.tick(late + HOUR);
    assert_eq!(world.sent().len(), 1);
}

#[tokio::test]
async fn a_paused_routine_never_runs_and_a_one_time_routine_finishes() {
    let world = World::new();
    let paused = world.routine(json!({"name": "Paused"}));
    world.parts.routines.set_enabled(&world.ws, &paused, None, &json!(false), T0).expect("pauses");
    let once = world.routine(json!({"name": "Once", "cadence": {"kind": "once", "date": "2026-03-02", "time": "12:00"}}));
    assert_eq!(world.entry(&once).at("nextAt"), &json!(T0 + 12 * HOUR));
    let at = T0 + 13 * HOUR;
    world.tick(at);
    let sent = world.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].chat, once);
    let entry = world.entry(&once);
    assert_eq!((entry.at("nextAt"), entry.at("finishedAt")), (&Value::Null, &json!(at)));
    world.fake.finish_all(&world.ws);
    world.tick(at + DAY);
    assert_eq!(world.sent().len(), 1, "a finished routine does not run again");
}

#[tokio::test]
async fn a_chat_that_works_has_nothing_started_in_it() {
    let world = World::new();
    let chat = script(&world, "sleep 1", json!({}));
    world.parts.routines.run_now(&world.ws, &chat).expect("it starts");
    world.tick(T0 + 10 * HOUR);
    assert!(world.sent().is_empty());
    world.settled(&chat).await;
}

#[tokio::test]
async fn the_scheduler_waits_for_the_soonest_time_and_for_nothing_when_nothing_waits() {
    let world = World::new();
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0), None, "no routine, no timer");
    let late = world.routine(json!({"name": "Late", "cadence": {"kind": "daily", "time": "18:00"}}));
    let soon = world.routine(json!({"name": "Soon", "cadence": {"kind": "daily", "time": "07:30"}}));
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0), Some(T0 + 7 * HOUR + HOUR / 2));
    world.parts.routines.set_enabled(&world.ws, &soon, None, &json!(false), T0).expect("pauses");
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0), Some(T0 + 18 * HOUR));
    world.parts.routines.set_enabled(&world.ws, &late, None, &json!(false), T0).expect("pauses");
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0), None, "all paused, no timer");
}

#[tokio::test]
async fn a_routine_that_deletes_itself_after_its_run_is_swept_when_its_time_is_up() {
    let world = World::new();
    let chat = world.routine(json!({"cadence": {"kind": "once", "date": "2026-03-02", "time": "12:00"}, "deleteAfterRun": true}));
    world.tick(T0 + 13 * HOUR);
    assert_eq!(world.sent().len(), 1);
    world.fake.finish_all(&world.ws);
    {
        let mut state = world.ws.write();
        let entry = state.chat_mut(&chat).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()).expect("the entry");
        entry.put("deleteAfterRunAt", T0 + 14 * HOUR);
    }
    assert_eq!(world.parts.scheduler.next_wake(&world.ws, T0 + 13 * HOUR), Some(T0 + 14 * HOUR));
    world.tick(T0 + 15 * HOUR);
    for _ in 0..200 {
        if world.ws.read().chat(&chat).is_none() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the routine was not removed");
}
