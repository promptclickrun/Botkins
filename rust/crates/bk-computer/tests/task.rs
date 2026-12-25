//! `computer_task` end to end with a scripted model behind the gateway, the stand-in driver program and real approval cards: a whole
//! loop in standard mode, and a stop or a take-over at each step. Ported from desktop/test/computer-standard.test.mjs (its workspace tests)
//! and computer-tasks.test.mjs.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{Context, Poll, Wake, Waker},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_computer::{
    Neighbours, Screen, Signal,
    computer::ComputerUse,
    neighbours::{Decisions, Gateway, Injection, Injector, Providers, Shot, Streamed, Target, WorkingTab},
    tools::ComputerTools,
};
use bk_core::{Answer, Begin, BoxFuture, Engine, Headless, Opening, Responder, Sent, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Run};
use parking_lot::Mutex;
use tempfile::TempDir;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

mod common;
use common::Fake;

fn say(tool: &str, args: Option<Value>, reason: &str) -> String {
    let mut out = json!({"tool": tool});
    if let Some(args) = args {
        out["args"] = args;
    }
    out["reason"] = reason.into();
    out.to_string()
}

/// The model: the nth request is answered with the nth reply of the script.
#[derive(Default)]
struct Model {
    script: Mutex<Vec<String>>,
    asked: AtomicUsize,
    prompts: Mutex<Vec<Value>>,
    /// The model that is looked up at this look, counted from 1, is never found out about; zero is none.
    stuck_look: AtomicUsize,
    looks: AtomicUsize,
    /// Nobody ever says which API the model is asked through.
    stuck_api: AtomicBool,
    /// It can be spoken to live.
    duplex: AtomicBool,
    /// Something is waited for that never comes.
    waiting: AtomicBool,
}

impl Model {
    fn rows(&self) -> Vec<Value> {
        let duplex = self.duplex.load(Ordering::SeqCst);
        vec![json!({"id": "vision", "provider": "fake", "name": "Vision", "available": true, "vision": true, "tools": true, "computerDuplex": duplex})]
    }

    async fn forever(&self) {
        self.waiting.store(true, Ordering::SeqCst);
        std::future::pending::<()>().await;
    }
}

/// A reply of the script that makes the task panic.
const PANIC: &str = "panic";

struct Catalog(Arc<Model>);

impl Engine for Catalog {
    fn submit(&self, _: &Arc<Workspace>, _: &str, _: &str, _: Map) -> Result<Sent> {
        Err(Error::new("no turns"))
    }
    fn tell(&self, _: &Arc<Workspace>, _: &str, _: &str, _: Map) -> Result<Sent> {
        Err(Error::new("no turns"))
    }
    fn send(&self, _: &Arc<Workspace>, _: &str, _: &str, _: Map) -> Result<Sent> {
        Err(Error::new("no turns"))
    }
    fn models(&self, _: &Arc<Workspace>, _: Map) -> BoxFuture<Result<Vec<Value>>> {
        let model = self.0.clone();
        Box::pin(async move {
            if model.looks.fetch_add(1, Ordering::SeqCst) + 1 == model.stuck_look.load(Ordering::SeqCst) {
                model.forever().await;
            }
            Ok(model.rows())
        })
    }
}

struct Fakes(Arc<Model>);

impl Providers for Fakes {
    fn is_enabled(&self, id: &str) -> bool {
        id == "fake"
    }
    fn computer_models(&self, _id: &str) -> Vec<Value> {
        self.0.rows()
    }
    fn status(&self, _id: &str) -> BoxFuture<Option<Value>> {
        Box::pin(async { Some(json!({"connected": true})) })
    }
    fn catalog(&self) -> BoxFuture<Result<Vec<Value>>> {
        let rows = self.0.rows();
        Box::pin(async { Ok(rows) })
    }
}

impl Gateway for Fakes {
    fn api(&self, _: &Value, _: &Value, _: &Value) -> BoxFuture<Result<String>> {
        let model = self.0.clone();
        Box::pin(async move {
            if model.stuck_api.load(Ordering::SeqCst) {
                model.forever().await;
            }
            Ok("completions".to_owned())
        })
    }
    fn send(&self, _target: &Target, body: Value, _signal: Signal) -> BoxFuture<Result<Streamed>> {
        let model = self.0.clone();
        Box::pin(async move {
            let last = body.at("messages").as_array().and_then(|messages| messages.last().cloned()).unwrap_or(Value::Null);
            let content = last.at("content");
            let prompt = content
                .as_str()
                .map(str::to_owned)
                .or_else(|| content.as_array().and_then(|parts| parts.first()).and_then(|part| part.text("text")).map(str::to_owned))
                .unwrap_or_default();
            let prompt: Value = serde_json::from_str(&prompt).unwrap_or(Value::Null);
            let frame = prompt.at("frame").to_string();
            model.prompts.lock().push(prompt);
            let index = model.asked.fetch_add(1, Ordering::SeqCst);
            let reply = model.script.lock().get(index).cloned().unwrap_or_else(|| say("pause", None, "The script ran out"));
            assert_ne!(reply, PANIC, "a task that panics");
            let reply = reply.replace("\"FRAME\"", &frame);
            let (send, body) = mpsc::channel(4);
            let chunk = format!("data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": reply}}]}));
            send.send(Ok(chunk.into_bytes())).await.map_err(|_| Error::new("gone"))?;
            Ok(Streamed { status: 200, content_type: Some("text/event-stream".into()), body })
        })
    }
}

struct World {
    ws: Arc<Workspace>,
    computer: Arc<ComputerUse>,
    driver: Arc<Fake>,
    model: Arc<Model>,
    turn: Arc<Turn>,
    _dir: TempDir,
}

fn world(script: Vec<String>) -> World {
    world_with(script, |_| {})
}

fn world_with(script: Vec<String>, change: impl FnOnce(&mut Neighbours)) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let model = Arc::new(Model { script: Mutex::new(script), ..Model::default() });
    ws.put_engine(Arc::new(Catalog(model.clone())));
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "pip".into(), ..Chat::default() });
        state.settings_mut().put("computerUse", true);
        state.settings_mut().put("approval", "ask");
        state.settings_mut().put("computerUseModel", json!({"provider": "fake", "model": "vision"}));
        state.add_run(Run { id: "run-1".into(), chat_id: "chat-1".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
    }
    let turn = Turn::new(&ws, Begin { chat_id: "chat-1".into(), run_id: "run-1".into(), bot_id: "pip".into(), ..Begin::default() });
    {
        let mut state = ws.write();
        assert!(ws.active.begin(&mut state, &turn));
    }
    let fakes = Arc::new(Fakes(model.clone()));
    let mut neighbours = Neighbours { providers: fakes.clone(), gateway: fakes, ..Neighbours::default() };
    change(&mut neighbours);
    let driver = Arc::new(Fake::default());
    // On Linux input needs the X display of this very process, so a world with a screen is a Mac.
    let platform = if neighbours.screen.is_some() { "darwin" } else { "linux" };
    let computer = ComputerUse::new(&ws, neighbours, driver.clone(), || None, Some(platform), Some(HashMap::new()));
    World { ws, computer, driver, model, turn, _dir: dir }
}

impl World {
    fn tool(&self) -> Tool {
        let tools = ComputerTools::new(self.computer.clone()).tools(&self.ws, &self.turn);
        tools.into_iter().find(|tool| tool.name == "computer_task").expect("the task tool")
    }

    fn run(&self, args: Value) -> tokio::task::JoinHandle<Result<Answer>> {
        let used = Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "outer".into(), args, cancel: self.turn.cancel.clone() };
        tokio::spawn(self.tool().run(used))
    }

    fn owner() -> Responder {
        Responder { person: "owner".into(), device: None, local: true, human: true }
    }

    /// Approves every card until the task returns; gives the titles in order.
    async fn approve_all(&self, task: tokio::task::JoinHandle<Result<Answer>>) -> (Vec<String>, Result<Value>) {
        let mut titles = Vec::new();
        let mut task = task;
        loop {
            tokio::select! {
                done = &mut task => {
                    let done = done.expect("the task").map(|answer| match answer {
                        Answer::Text(text) => serde_json::from_str(&text).expect("JSON"),
                        Answer::Json(value) | Answer::Whole(value) => value,
                    });
                    return (titles, done);
                }
                () = tokio::time::sleep(Duration::from_millis(3)) => {
                    if let Some(card) = self.ws.asks.views().into_iter().next() {
                        titles.push(card.text("title").unwrap_or_default().to_owned());
                        self.ws.asks.respond(&self.ws, card.text("id").expect("an id"), json!({"action": "approve"}), &Self::owner()).expect("answered");
                    }
                }
            }
        }
    }

    fn approve(&self, card: &Value) {
        self.ws.asks.respond(&self.ws, card.text("id").expect("an id"), json!({"action": "approve"}), &Self::owner()).expect("answered");
    }

    /// Approves every card until `ready`, while the task runs.
    async fn approve_until(&self, task: &mut tokio::task::JoinHandle<Result<Answer>>, ready: impl Fn() -> bool) {
        for _ in 0..3000 {
            if ready() {
                return;
            }
            if task.is_finished() {
                panic!("the task ended before: {:?}", task.await.expect("the task").map(|_| ()));
            }
            if let Some(card) = self.ws.asks.views().into_iter().next() {
                self.approve(&card);
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("the task never got there");
    }

    /// The person takes the screen: that never waits long, and the task is over then.
    async fn taken_over(&self, task: tokio::task::JoinHandle<Result<Answer>>, what: &str) {
        let over = tokio::time::timeout(Duration::from_secs(5), self.computer.sessions.take_over()).await;
        assert!(over.is_ok(), "the take-over waits: {what}");
        assert!(!self.computer.sessions.is_running(), "{what}");
        let ended = tokio::time::timeout(Duration::from_secs(5), task).await.expect("the task ends").expect("task");
        let said = ended.err().unwrap_or_else(|| panic!("the task went on: {what}"));
        assert!(said.message().contains("took control"), "{what}: {}", said.message());
    }

    async fn card(&self) -> Value {
        for _ in 0..3000 {
            if let Some(card) = self.ws.asks.views().into_iter().next() {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("no card was shown");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn computer_task_drives_the_local_tools_with_approval_background_delivery_and_a_read_back() {
    let w = world(vec![
        say("apps", Some(json!({})), "List the apps"),
        say("observe", Some(json!({"pid": 4242, "include_screenshot": true})), "Look at Safari"),
        say("act", Some(json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})), "Press Sign In"),
        say("done", None, "Signed in"),
    ]);
    let (titles, result) = w.approve_all(w.run(json!({"goal": "Press Sign In"}))).await;
    let result = result.expect("the task ends");
    assert_eq!(titles.len(), 2, "{titles:?}");
    assert!(titles[0].contains("Share app observations"), "{titles:?}");
    assert_eq!(result.text("status"), Some("completed"));
    assert_eq!(result.text("mode"), Some("standard"));
    assert_eq!(result.at("actions").as_i64(), Some(1));
    assert_eq!(w.model.asked.load(Ordering::SeqCst), 4);
    let clicks = w.driver.calls("click");
    assert_eq!(clicks.len(), 1);
    assert_eq!(clicks[0].text("delivery_mode"), Some("background"));
    // The window was read back once after the click.
    let order: Vec<String> = w.driver.log.lock().iter().map(|(name, _)| name.clone()).collect();
    let at = order.iter().position(|name| name == "click").expect("a click");
    assert_eq!(order[at + 1..].iter().filter(|name| *name == "get_window_state").count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn computer_task_refuses_typing_into_a_secure_field_before_any_prompt_and_pauses_without_input() {
    let w = world(vec![
        say("observe", Some(json!({"pid": 4242})), "Look"),
        say("act", Some(json!({"action": "type_text", "pid": 4242, "element_token": "tok-password", "text": "hunter2"})), "Type the password"),
    ]);
    let (titles, result) = w.approve_all(w.run(json!({"goal": "Sign in"}))).await;
    let result = result.expect("the task ends");
    assert_eq!(result.text("status"), Some("paused"));
    assert_eq!(titles.len(), 1, "only the consent card: the secure field is refused before an action prompt");
    assert!(w.driver.calls("type_text").is_empty());
    assert!(!result.to_string().contains("hunter2"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_take_over_at_the_approval_step_ends_the_task_and_no_click_follows() {
    let w = world(vec![
        say("observe", Some(json!({"pid": 4242})), "Look"),
        say("act", Some(json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})), "Press Sign In"),
        say("done", None, "Pressed"),
    ]);
    let task = w.run(json!({"goal": "Press Sign In"}));
    // The consent card first, then the action card: the person takes the screen while the action waits.
    let consent = w.card().await;
    w.ws.asks.respond(&w.ws, consent.text("id").expect("an id"), json!({"action": "approve"}), &World::owner()).expect("answered");
    let mut action = None;
    for _ in 0..3000 {
        if let Some(card) = w.ws.asks.views().into_iter().find(|card| card.text("id") != consent.text("id")) {
            action = Some(card);
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let action = action.expect("the action card");
    w.computer.sessions.take_over().await;
    w.computer.pause_and_drain().await;
    // Even a late answer of the person does no input.
    let _ = w.ws.asks.respond(&w.ws, action.text("id").expect("an id"), json!({"action": "approve"}), &World::owner());
    let ended = tokio::time::timeout(Duration::from_secs(5), task).await.expect("the task ends").expect("task");
    assert!(ended.is_err() || matches!(&ended, Ok(Answer::Text(text)) if text.contains("paused") || text.contains("took control")));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(w.driver.calls("click").is_empty(), "no click after the take-over");
    assert!(!w.computer.sessions.is_running());
}

/// Works on a task right where it is woken, so what a stop ends is over before the stop gives back.
struct AtOnce {
    task: Mutex<Option<BoxFuture<Result<Answer>>>>,
    woken: AtomicBool,
    ended: Mutex<Option<Result<Answer>>>,
}

impl Wake for AtOnce {
    fn wake(self: Arc<Self>) {
        self.woken.store(true, Ordering::SeqCst);
        // Woken while it is worked on: who works on it looks again.
        while self.woken.load(Ordering::SeqCst) {
            let Some(mut task) = self.task.try_lock() else { return };
            self.woken.store(false, Ordering::SeqCst);
            let Some(work) = task.as_mut() else { return };
            if let Poll::Ready(ended) = work.as_mut().poll(&mut Context::from_waker(&Waker::from(self.clone()))) {
                *task = None;
                *self.ended.lock() = Some(ended);
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_take_over_gives_back_when_the_task_is_over_before_it_waits_for_it() {
    let w = world(vec![
        say("observe", Some(json!({"pid": 4242})), "Look"),
        say("act", Some(json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})), "Press Sign In"),
    ]);
    let used = Use { ws: w.ws.clone(), turn: w.turn.clone(), call_id: "outer".into(), args: json!({"goal": "Press Sign In"}), cancel: w.turn.cancel.clone() };
    let mut task = w.tool().run(used);
    // Only this test works on the task, up to the action card.
    let action = async {
        let consent = w.card().await;
        w.ws.asks.respond(&w.ws, consent.text("id").expect("an id"), json!({"action": "approve"}), &World::owner()).expect("answered");
        w.card().await
    };
    let action = tokio::select! {
        _ = &mut task => panic!("the task ended before the take-over"),
        action = action => action,
    };
    assert_eq!(action.text("toolName"), Some("computer_act"), "{action}");
    let at_once = Arc::new(AtOnce { task: Mutex::new(Some(task)), woken: AtomicBool::new(false), ended: Mutex::default() });
    at_once.clone().wake();
    assert!(at_once.ended.lock().is_none(), "the action waits for the person");
    // The stop wakes the task, which ends there and then: the take-over starts to wait when nothing is left to wait for.
    let over = tokio::time::timeout(Duration::from_secs(5), w.computer.sessions.take_over()).await;
    assert!(at_once.ended.lock().as_ref().is_some_and(Result::is_err), "the take-over ends the task");
    assert!(!w.computer.sessions.is_running());
    assert!(w.driver.calls("click").is_empty(), "no click after the take-over");
    assert!(over.is_ok(), "the take-over waits for a task that is over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_the_turn_while_the_model_is_asked_ends_the_task_with_no_input() {
    let w = world(vec![
        say("observe", Some(json!({"pid": 4242})), "Look"),
        say("act", Some(json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})), "Press"),
    ]);
    let task = w.run(json!({"goal": "Press Sign In"}));
    let consent = w.card().await;
    w.ws.asks.respond(&w.ws, consent.text("id").expect("an id"), json!({"action": "approve"}), &World::owner()).expect("answered");
    for _ in 0..3000 {
        if w.model.asked.load(Ordering::SeqCst) >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    w.turn.cancel.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await.expect("the task ends");
    assert!(w.driver.calls("click").is_empty());
    assert!(!w.computer.sessions.is_running());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_task_that_panics_gives_its_place_back() {
    let w = world(vec![PANIC.into(), say("done", None, "Nothing to do")]);
    let task = w.run(json!({"goal": "Press Sign In"}));
    w.approve(&w.card().await);
    let ended = tokio::time::timeout(Duration::from_secs(5), task).await.expect("the task ends");
    assert!(ended.err().is_some_and(|error| error.is_panic()));
    let over = tokio::time::timeout(Duration::from_secs(5), w.computer.sessions.take_over()).await;
    assert!(over.is_ok(), "the take-over waits for a task that is gone");
    // The next one is not told that another is still running.
    let (_, next) = w.approve_all(w.run(json!({"goal": "Press Sign In"}))).await;
    next.expect("the next task runs");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_take_over_does_not_wait_for_what_is_asked_about_the_model() {
    // Which model it is, whether a live one is there, and how it is asked.
    for (what, look, duplex) in [("the model", 1, false), ("the live model", 2, true), ("its API", 0, false)] {
        let w = world(vec![say("done", None, "Nothing to do")]);
        w.model.stuck_look.store(look, Ordering::SeqCst);
        w.model.duplex.store(duplex, Ordering::SeqCst);
        w.model.stuck_api.store(look == 0, Ordering::SeqCst);
        let mut task = w.run(json!({"goal": "Press Sign In"}));
        w.approve_until(&mut task, || w.model.waiting.load(Ordering::SeqCst)).await;
        w.taken_over(task, what).await;
        assert_eq!(w.model.asked.load(Ordering::SeqCst), 0, "nothing was asked of the model");
    }
}

/// A screen with one display. Input is posted when it is allowed to be, and counted when it is there.
#[derive(Default)]
struct Glass {
    posting: AtomicBool,
    posted: AtomicUsize,
    holds: AtomicBool,
    release: tokio::sync::Notify,
}

struct Shown(Arc<Glass>);

impl Screen for Shown {
    fn platform(&self) -> String {
        "darwin".into()
    }
    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        Some(Box::pin(async { Ok(json!({"screenRecording": true, "accessibility": true})) }))
    }
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(vec![json!({"id": "1", "width": 1440, "height": 900, "primary": true})]) })
    }
    fn capture(&self, _: &str, _: u32, _: u8) -> BoxFuture<Result<Shot>> {
        Box::pin(async { Ok(Shot { jpeg: vec![0xff, 0xd8, 0xff, 0xd9], width: Some(1440.0), height: Some(900.0) }) })
    }
    fn injector(&self) -> std::result::Result<Arc<dyn Injector>, String> {
        Ok(Arc::new(Hand(self.0.clone())))
    }
}

struct Hand(Arc<Glass>);

impl Injector for Hand {
    fn inject(&self, _: Injection) -> BoxFuture<Result<()>> {
        let glass = self.0.clone();
        Box::pin(async move {
            glass.posting.store(true, Ordering::SeqCst);
            if glass.holds.load(Ordering::SeqCst) {
                glass.release.notified().await;
            }
            glass.posted.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }
}

/// The Decision model agrees with everything.
struct Agrees;

impl Decisions for Agrees {
    fn endpoint(&self, _: &Value) -> bool {
        true
    }
    fn check(&self, choice: &Value) -> Result<Value> {
        Ok(choice.clone())
    }
    fn probability(&self, _: &Value, _: &str, _: Value, _: Value, _: Signal) -> BoxFuture<Result<f64>> {
        Box::pin(async { Ok(0.9) })
    }
}

/// The browser has the screen from the nth time on that a place is asked for this.
struct Busy {
    name: &'static str,
    from: usize,
    asked: AtomicUsize,
    waiting: AtomicBool,
}

impl WorkingTab for Busy {
    fn enter(&self, name: &str, _: Option<u64>) -> BoxFuture<Result<Box<dyn Send>>> {
        let busy = name == self.name && self.asked.fetch_add(1, Ordering::SeqCst) + 1 >= self.from;
        if busy {
            self.waiting.store(true, Ordering::SeqCst);
        }
        Box::pin(async move {
            if busy {
                std::future::pending::<()>().await;
            }
            Ok(Box::new(()) as Box<dyn Send>)
        })
    }
}

/// A world whose task sees the display live, with a model that wants one click.
fn live(glass: &Arc<Glass>, tab: Option<Arc<Busy>>) -> World {
    let click = json!({"frame": "FRAME", "action": "click", "x": 0.5, "y": 0.5, "reason": "Press Sign In"}).to_string();
    let w = world_with(vec![click], |neighbours| {
        neighbours.screen = Some(Arc::new(Shown(glass.clone())));
        neighbours.decisions = Arc::new(Agrees);
        if let Some(tab) = tab {
            neighbours.tab = tab;
        }
    });
    let mut state = w.ws.write();
    state.settings_mut().put("realtimeComputerUse", true);
    state.settings_mut().put("decisionModel", json!({"provider": "fake", "model": "judge"}));
    drop(state);
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_take_over_does_not_wait_for_the_browser_to_let_go_of_the_screen() {
    for (what, name, from) in
        [("the first picture", "screen.capture", 1), ("a later picture", "screen.capture", 2), ("the input that was approved", "screen.input", 1)]
    {
        let glass = Arc::new(Glass::default());
        let tab = Arc::new(Busy { name, from, asked: AtomicUsize::new(0), waiting: AtomicBool::new(false) });
        let w = live(&glass, Some(tab.clone()));
        let mut task = w.run(json!({"goal": "Press Sign In"}));
        w.approve_until(&mut task, || tab.waiting.load(Ordering::SeqCst)).await;
        w.taken_over(task, what).await;
        assert!(!glass.posting.load(Ordering::SeqCst), "no click after the take-over: {what}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_live_task_that_is_cut_off_holds_its_place_until_its_last_input_is_there() {
    let glass = Arc::new(Glass::default());
    glass.holds.store(true, Ordering::SeqCst);
    let w = live(&glass, None);
    let mut task = w.run(json!({"goal": "Press Sign In"}));
    w.approve_until(&mut task, || glass.posting.load(Ordering::SeqCst)).await;
    // Whoever waited for the task goes away while its click is on the way.
    task.abort();
    assert!(task.await.err().is_some_and(|error| error.is_cancelled()));
    let mut over = Box::pin(w.computer.sessions.take_over());
    assert!(tokio::time::timeout(Duration::from_millis(100), &mut over).await.is_err(), "a click of the task could follow the take-over");
    glass.release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), over).await.expect("the take-over gives back when the click is there");
    assert_eq!(glass.posted.load(Ordering::SeqCst), 1);
    assert!(!w.computer.sessions.is_running());
}
