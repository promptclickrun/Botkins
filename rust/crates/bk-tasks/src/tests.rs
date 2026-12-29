//! The board at work: what the dispatcher starts and in what order, what a finished, stopped or failed turn does to its task,
//! what a restart finds, and the calls and the listener a host puts in. Ported from desktop/test/tasks.test.mjs.

use std::{collections::HashSet, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Result, Value, json, now_ms};
use bk_core::{Args, BoxFuture, Call, Caller, Engine, Event, Feature, Headless, Opening, Registry, Sent, Workspace};
use bk_state::{Bot, Docs, Message, Run};
use parking_lot::Mutex;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use crate::{Tasks, feature::install_with, links::Links};

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
struct Sending {
    chat: String,
    text: String,
    options: bk_base::Map,
}

/// An engine that starts nothing and remembers what it was asked.
#[derive(Default)]
struct Scripted {
    sent: Mutex<Vec<Sending>>,
    refuse: Mutex<Option<String>>,
}

impl Engine for Scripted {
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> Result<Sent> {
        self.send(ws, chat, text, options)
    }

    fn tell(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> Result<Sent> {
        self.send(ws, chat, text, options)
    }

    fn send(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> Result<Sent> {
        if let Some(reason) = self.refuse.lock().clone() {
            return Err(bk_base::Error::new(reason));
        }
        self.sent.lock().push(Sending { chat: chat.into(), text: text.into(), options });
        Ok(Sent::default())
    }
}

struct World {
    ws: Arc<Workspace>,
    registry: Registry,
    tasks: Arc<Tasks>,
    engine: Arc<Scripted>,
    _dir: TempDir,
}

impl World {
    fn new(bots: &[&str], stop_idle_ms: i64) -> Self {
        Self::using(bots, stop_idle_ms, Links::default())
    }

    fn using(bots: &[&str], stop_idle_ms: i64, links: Links) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        {
            let mut state = ws.write();
            for id in bots {
                state.bots_mut().push(Bot { id: (*id).into(), name: id.to_uppercase(), ..Bot::default() });
            }
        }
        let mut registry = Registry::default();
        let tasks = install_with(&ws, &mut registry, links, stop_idle_ms);
        Self { ws, registry, tasks, engine, _dir: dir }
    }

    /// Saves a task as the person does.
    fn save(&self, fields: Value) -> String {
        self.tasks.with(&self.ws, |cx| cx.save(&fields, "person", false, None, None)).expect("the task is saved")
    }

    fn refused(&self, fields: Value) -> String {
        self.tasks.with(&self.ws, |cx| cx.save(&fields, "person", false, None, None)).expect_err("the task is refused").to_string()
    }

    fn task(&self, id: &str) -> Value {
        self.tasks.with(&self.ws, |cx| cx.find(id)).expect("a task")
    }

    fn status(&self, id: &str) -> String {
        self.task(id).text("status").unwrap_or_default().to_owned()
    }

    fn limits(&self, settings: Value) {
        let mut state = self.ws.write();
        for (key, value) in settings.as_object().expect("settings").iter() {
            state.settings_mut().put(key, value.clone());
        }
    }

    fn working(&self) -> Vec<Value> {
        self.tasks.with(&self.ws, |cx| cx.all().iter().filter(|t| t.text("status") == Some("working")).cloned().collect())
    }

    /// A turn of this task ends with this status.
    fn ends(&self, id: &str, status: &str, detail: Option<&str>) {
        self.ends_saying(id, status, detail, None);
    }

    /// A turn of this task ends with this status, after the bot said `reply`.
    fn ends_saying(&self, id: &str, status: &str, detail: Option<&str>, reply: Option<&str>) {
        let chat = self.task(id).text("chatId").expect("a chat").to_owned();
        if let Some(reply) = reply {
            let message = Message { role: "assistant".into(), text: Some(reply.into()), run_id: Some(format!("run-{id}")), ..Message::default() };
            self.ws.write().chat_mut(&chat).expect("its chat").messages.push(message);
        }
        let run = Run {
            id: format!("run-{id}"),
            chat_id: chat,
            status: status.into(),
            detail: detail.map(str::to_owned),
            task_id: Some(id.into()),
            ..Run::default()
        };
        self.tasks.with(&self.ws, |cx| cx.finished(&run));
    }

    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        let Some(answer) = self.registry.dispatch(call) else { panic!("no call named {name}") };
        let answer: BoxFuture<Result<Value>> = answer;
        answer.await
    }

    fn sent(&self) -> Vec<Sending> {
        self.engine.sent.lock().clone()
    }
}

fn ready(world: &World, title: &str, bot: &str, priority: &str) -> String {
    world.save(json!({"title": title, "botId": bot, "priority": priority, "status": "ready"}))
}

#[tokio::test]
async fn tasks_are_saved_validated_and_moved_between_lanes() {
    let world = World::new(&["pip"], 1000);
    let id = world.save(json!({"title": " Draft the newsletter ", "body": "Two paragraphs", "botId": "pip", "priority": "high"}));
    let task = world.task(&id);
    assert_eq!(
        (task.text("title"), task.text("status"), task.text("priority"), task.text("createdBy")),
        (Some("Draft the newsletter"), Some("later"), Some("high"), Some("person"))
    );
    assert!(world.refused(json!({"title": "x", "priority": "asap"})).contains("low, normal, high or urgent"));
    assert!(world.refused(json!({"title": "x", "status": "done"})).contains("Later or Ready"));
    assert!(world.refused(json!({"title": "x", "botId": "nope"})).contains("Unknown bot"));
    let moved = world.call("moveTask", vec![id.as_str().into(), "working".into()]).await.expect_err("working is refused").to_string();
    assert!(moved.contains("start working on their own"), "{moved}");
    world.call("moveTask", vec![id.as_str().into(), "done".into()]).await.expect("moves to done");
    assert_eq!(world.status(&id), "done");
    world.call("deleteTask", vec![id.as_str().into()]).await.expect("deletes");
    assert!(world.tasks.with(&world.ws, |cx| cx.get(&id.as_str().into())).unwrap_err().to_string().contains("no longer exists"));
}

#[tokio::test]
async fn the_dispatcher_starts_the_most_urgent_ready_task_and_a_finished_task_waits_for_review() {
    let world = World::new(&["pip"], 1000);
    let low = ready(&world, "Low one", "pip", "low");
    let urgent = ready(&world, "Urgent one", "pip", "urgent");
    let unassigned = world.save(json!({"title": "Unassigned", "status": "ready"}));
    world.limits(json!({"tasksPerBot": 1}));
    world.tasks.tick();
    assert_eq!(world.status(&urgent), "working");
    assert_eq!(world.status(&low), "ready", "one task per bot at a time when the bot's limit is 1");
    let task = world.task(&urgent);
    let chat = task.text("chatId").expect("its own chat").to_owned();
    assert_eq!(world.ws.read().chat(&chat).and_then(|c| c.title.clone()).as_deref(), Some("Task · Urgent one"));
    let sent = world.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].chat.as_str(), sent[0].options.text("taskId")), (chat.as_str(), Some(urgent.as_str())));
    assert!(sent[0].text.contains("Urgent one"), "the prompt carries the task");
    world.ends(&urgent, "Completed", None);
    assert_eq!(world.status(&urgent), "review");
    world.tasks.tick();
    assert_eq!(world.status(&low), "working");
    world.ends(&low, "Completed", None);
    assert_eq!(world.status(&low), "review");
    assert_eq!(world.status(&unassigned), "ready", "a task without a bot waits");
}

#[tokio::test]
async fn one_tick_starts_every_ready_task_by_default_and_only_as_many_as_a_cap_allows() {
    let world = World::new(&["pip", "scout", "third"], 1000);
    let bots: Vec<&str> = [vec!["pip"; 20], vec!["scout"; 5], vec!["third"]].concat();
    for (i, bot) in bots.iter().enumerate() {
        ready(&world, &format!("Many {i}"), bot, "normal");
    }
    world.tasks.tick();
    let working = world.working();
    assert_eq!(working.len(), 26, "every ready task starts: no limit on the computer");
    assert_eq!(working.iter().filter(|t| t.text("botId") == Some("pip")).count(), 20, "no limit for one bot either");
    let chats: std::collections::HashSet<_> = working.iter().filter_map(|t| t.text("chatId")).collect();
    assert_eq!(chats.len(), 26, "each in its own chat");
    for task in &working {
        world.ends(task.text("id").unwrap(), "Completed", None);
    }
    for task in world.tasks.with(&world.ws, |cx| cx.all().to_vec()) {
        world.call("deleteTask", vec![task.at("id").clone()]).await.expect("deletes");
    }
    world.limits(json!({"tasksMax": 2, "tasksPerBot": 1}));
    for (i, bot) in ["pip", "pip", "scout", "scout", "third"].iter().enumerate() {
        ready(&world, &format!("Job {i}"), bot, "normal");
    }
    world.tasks.tick();
    let working = world.working();
    assert_eq!(working.len(), 2, "the computer's setting caps it");
    let bots: std::collections::HashSet<_> = working.iter().filter_map(|t| t.text("botId")).collect();
    assert_eq!(bots, ["pip", "scout"].into_iter().collect(), "one task per bot with that setting");
}

#[tokio::test]
async fn a_task_that_waits_on_others_starts_only_when_each_is_done() {
    let world = World::new(&["pip", "scout"], 1000);
    let research = ready(&world, "Research", "scout", "normal");
    let draft = world.save(json!({"title": "Draft", "botId": "pip", "status": "ready", "dependsOn": [research]}));
    let history = world.task(&draft).list("history").to_vec();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].text("note"), Some("Waits on “Research”: it starts when it is Done."));
    world.tasks.tick();
    assert_eq!((world.status(&research), world.status(&draft)), ("working".into(), "ready".into()), "Pip is free, and Draft still waits");
    world.ends_saying(&research, "Completed", None, Some("Done: Task: Research"));
    assert_eq!(world.status(&research), "review");
    world.tasks.tick();
    assert_eq!(world.status(&draft), "ready", "a result that waits for review is not Done");
    world.call("moveTask", vec![research.as_str().into(), "done".into()]).await.expect("moves");
    world.tasks.tick();
    assert_eq!(world.status(&draft), "working");
    let message = world.sent().into_iter().find(|s| s.text.contains("Task: Draft")).expect("its prompt").text;
    assert!(message.contains("Results of the tasks this one waited on"), "{message}");
    assert!(message.contains("• Research (SCOUT):\nDone: Task: Research\n\nDo the work with your tools."), "{message}");
}

#[tokio::test]
async fn a_chat_at_work_for_an_outside_agent_is_named_with_its_request() {
    let world = World::new(&["pip"], 1000);
    let id = ready(&world, "Research", "pip", "normal");
    world.tasks.tick();
    let chat = world.task(&id).text("chatId").expect("a chat").to_owned();
    let requests = || bk_core::Tasks::external_requests(&*world.tasks, &world.ws.read());
    assert_eq!(requests(), vec![], "nobody outside asked");
    let dispatch = |value: Value| {
        world.tasks.with(&world.ws, |cx| {
            let mut task = cx.find(&id).expect("the task");
            task.put("externalDispatch", value);
            cx.put(&task);
        });
    };
    dispatch(json!({"requestId": "r1", "chatId": chat}));
    assert_eq!(requests(), vec![(chat.clone(), "r1".to_owned())]);
    dispatch(json!({"requestId": "r1", "chatId": chat, "settled": true}));
    assert_eq!(requests(), vec![], "answered");
}

#[tokio::test]
async fn a_task_that_cannot_start_is_blocked_and_try_again_sends_it_back_to_ready() {
    let world = World::new(&["pip"], 1000);
    *world.engine.refuse.lock() = Some("Rate limited".into());
    let id = ready(&world, "Fragile", "pip", "normal");
    world.tasks.tick();
    let task = world.task(&id);
    assert_eq!((task.text("status"), task.text("problem")), (Some("blocked"), Some("Rate limited")));
    world.call("moveTask", vec![id.as_str().into(), "ready".into()]).await.expect("moves");
    assert!(!world.task(&id).has("problem"));
}

#[tokio::test]
async fn a_failed_turn_blocks_its_task_with_the_reason_and_a_stopped_one_waits_out_the_idle_window() {
    let world = World::new(&["pip"], 1000);
    let failed = ready(&world, "Fails", "pip", "normal");
    let stopped = ready(&world, "Stops", "pip", "normal");
    world.tasks.tick();
    world.ends(&failed, "Failed", Some("Out of credit"));
    let task = world.task(&failed);
    assert_eq!((task.text("status"), task.text("problem")), (Some("blocked"), Some("Out of credit")));
    world.ends(&stopped, "Stopped", None);
    let task = world.task(&stopped);
    assert_eq!(task.text("status"), Some("working"), "a plain stop does not block at once");
    let at = task.number("stoppedAt").expect("when it stopped") as i64;
    world.tasks.with(&world.ws, |cx| cx.expire_stopped(at + 999));
    assert_eq!(world.status(&stopped), "working", "still inside the window");
    world.tasks.with(&world.ws, |cx| cx.expire_stopped(at + 1000));
    let task = world.task(&stopped);
    assert_eq!((task.text("status"), task.text("problem")), (Some("blocked"), Some("Stopped")));
    assert!(!task.has("stoppedAt"));
}

#[tokio::test]
async fn a_stopped_task_frees_the_bots_place_for_the_next_ready_task() {
    let world = World::new(&["pip"], 60_000);
    world.limits(json!({"tasksPerBot": 1}));
    let first = ready(&world, "First task", "pip", "urgent");
    let second = ready(&world, "Second task", "pip", "normal");
    world.tasks.tick();
    assert_eq!((world.status(&first), world.status(&second)), ("working".into(), "ready".into()));
    world.ends(&first, "Stopped", None);
    world.tasks.tick();
    assert_eq!(world.status(&second), "working", "the stopped task does not hold the bot's slot");
    assert_eq!(world.status(&first), "working", "and still waits out its window");
}

#[tokio::test]
async fn a_task_left_working_on_restart_is_blocked_and_a_stopped_one_keeps_its_window() {
    let world = World::new(&["pip"], 1000);
    let cut = ready(&world, "Interrupted", "pip", "normal");
    let parked = ready(&world, "Parked", "pip", "normal");
    world.tasks.tick();
    let now = bk_base::now_ms();
    world.tasks.with(&world.ws, |cx| {
        let mut task = cx.find(&parked).unwrap();
        task.put("stoppedAt", now);
        cx.put(&task);
    });
    {
        let mut state = world.ws.write();
        world.tasks.migrate(&mut state);
    }
    let task = world.task(&cut);
    assert_eq!((task.text("status"), task.text("problem")), (Some("blocked"), Some("Botkins closed before this task finished.")));
    assert_eq!(world.status(&parked), "working", "inside its window it stays");
    world.tasks.with(&world.ws, |cx| {
        let mut task = cx.find(&parked).unwrap();
        task.put("stoppedAt", now - 5000);
        cx.put(&task);
    });
    {
        let mut state = world.ws.write();
        world.tasks.migrate(&mut state);
    }
    let task = world.task(&parked);
    assert_eq!((task.text("status"), task.text("problem")), (Some("blocked"), Some("Stopped")));
}

#[tokio::test]
async fn nothing_is_waited_for_unless_a_stopped_task_has_a_window_to_end() {
    let world = World::new(&["pip"], 5000);
    assert_eq!(world.tasks.next_deadline(&world.ws, &world.ws.read(), 1_000_000), None, "an empty board sets no timer");
    let id = ready(&world, "Waits", "pip", "normal");
    assert_eq!(world.tasks.next_deadline(&world.ws, &world.ws.read(), 1_000_000), None, "a ready task sets no timer either");
    world.tasks.tick();
    assert_eq!(world.tasks.next_deadline(&world.ws, &world.ws.read(), 1_000_000), None, "a working task sets none");
    world.ends(&id, "Stopped", None);
    let stopped = world.task(&id).number("stoppedAt").unwrap() as i64;
    let wait = world.tasks.next_deadline(&world.ws, &world.ws.read(), stopped + 1000).expect("a window to end");
    assert_eq!(wait, Duration::from_millis(4001));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_dispatcher_starts_a_task_when_the_board_changes_and_blocks_a_stopped_one_when_its_window_ends() {
    let world = World::new(&["pip"], 150);
    Feature::start(world.tasks.as_ref(), &world.ws);
    let id = ready(&world, "Soon", "pip", "normal");
    for _ in 0..200 {
        if world.status(&id) == "working" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(world.status(&id), "working", "a Ready task starts without anyone asking");
    world.ws.tell(Event::Turn { chat: "x".into(), run: "y".into() });
    world.ends(&id, "Stopped", None);
    world.ws.tell(Event::Turn { chat: "x".into(), run: "y".into() });
    for _ in 0..300 {
        if world.status(&id) == "blocked" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(world.task(&id).text("problem"), Some("Stopped"), "no poll was needed: the window ended the wait");
    world.tasks.stop(&world.ws).await;
    assert!(world.tasks.is_closed());
}

#[tokio::test]
async fn a_completed_turn_goes_to_done_on_auto_review() {
    let world = World::new(&["pip"], 1000);
    let auto = world.save(json!({"title": "Auto", "botId": "pip", "status": "ready", "review": "auto"}));
    world.tasks.tick();
    world.ends(&auto, "Completed", None);
    assert_eq!(world.status(&auto), "done");
    assert_eq!(world.task(&auto).list("history").last().and_then(|h| h.text("note")), Some("Auto-accepted."));
}

#[tokio::test]
async fn a_ship_gate_finds_the_pull_request_in_the_full_answer_before_clipping_the_preview() {
    let world = World::new(&["pip"], 1000);
    let id = world.save(json!({"title": "Release", "botId": "pip", "status": "ready", "pipelineId": crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
    world.tasks.tick();
    until("the task starts", || world.status(&id) == "working").await;
    let mut task = world.task(&id);
    task.put("stageId", "ship");
    let chat_id = task.text("chatId").expect("the task's chat").to_owned();
    let mut run = Run { id: "release".into(), chat_id, status: "Completed".into(), task_id: Some(id), ..Run::default() };
    run.extra.put("pipelineStageId", "ship");
    let url = "https://github.com/example/project/pull/42";
    let first = format!("Release details {}\n{url}", ".".repeat(crate::pipelines::RESULT_KEPT));
    let note = "One concrete number.";
    {
        let mut state = world.ws.write();
        let chat = state.chat_mut(&run.chat_id).expect("the task's chat");
        for text in [first.as_str(), note] {
            let mut part = Message::new("assistant", text, now_ms());
            part.run_id = Some(run.id.clone());
            part.extra.put("answerGroup", "release-answer");
            chat.messages.push(part);
        }
        let answer = bk_core::rules::run_answer(chat, &run.id).expect("the complete answer");
        assert_eq!(answer.text, format!("{first}\n\n{note}"));
    }
    world.tasks.with(&world.ws, |cx| cx.run_finished(&mut task, &run));
    assert_eq!(task.text("prUrl"), Some(url));
    let preview = task.text("result").expect("a preview");
    assert!(preview.starts_with("Release details") && !preview.contains(url));
    assert_eq!(preview.chars().count(), crate::pipelines::RESULT_KEPT);
    assert_eq!(task.at("stageResults").text("ship"), Some(preview));
}

#[tokio::test]
async fn auto_review_keeps_the_whole_group_but_only_the_last_reply_on_older_turns() {
    let world = World::new(&["pip"], 1000);
    for grouped in [true, false] {
        let id = world.save(json!({"title": "Report", "botId": "pip", "status": "ready", "review": "auto"}));
        world.tasks.tick();
        until("the task starts", || world.status(&id) == "working").await;
        let task = world.task(&id);
        let chat = task.text("chatId").expect("the task's chat");
        for text in ["The report.", "Cost note."] {
            let mut part = Message::new("assistant", text, now_ms());
            part.run_id = Some(format!("run-{id}"));
            if grouped {
                part.extra.put("answerGroup", "report-answer");
            }
            world.ws.write().chat_mut(chat).expect("its chat").messages.push(part);
        }
        world.ends(&id, "Completed", None);
        assert_eq!(world.task(&id).text("result"), Some(if grouped { "The report.\n\nCost note." } else { "Cost note." }));
    }
}

#[tokio::test]
async fn deleting_a_bot_unassigns_its_tasks() {
    let world = World::new(&["pip"], 1000);
    let id = world.save(json!({"title": "Mine", "botId": "pip"}));
    {
        let mut state = world.ws.write();
        world.tasks.bot_goes(&world.ws, &mut state, "pip");
    }
    assert!(world.task(&id).at("botId").is_null());
}

#[tokio::test]
async fn limits_and_tasks_are_shown_and_the_calls_are_registered() {
    let world = World::new(&["pip"], 1000);
    let id = world.save(json!({"title": "Shown", "botId": "pip"}));
    let shown = |name: &str| {
        let item = world.registry.shown().iter().find(|item| item.name == name).unwrap_or_else(|| panic!("{name} is shown"));
        (item.make)(&world.ws, &world.ws.read())
    };
    let tasks = shown("tasks").as_array().cloned().unwrap_or_default();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].text("id"), Some(id.as_str()));
    assert_eq!(shown("taskLimits").at("tasksMax"), &json!(0));
    for name in [
        "saveTask",
        "moveTask",
        "reviewTask",
        "interjectTask",
        "taskNotes",
        "taskPipelines",
        "saveTaskPipeline",
        "deleteTaskPipeline",
        "setProjectPipeline",
        "setProjectShipBypassRules",
        "setTaskPipeline",
        "moveTaskStage",
        "taskStageGate",
        "startTask",
        "deleteTask",
    ] {
        assert!(world.registry.has(name), "{name} is registered");
    }
}

#[tokio::test]
async fn ship_bypass_rules_take_a_true_or_false_and_a_known_project() {
    let world = World::new(&["pip"], 1000);
    let error = world.call("setProjectShipBypassRules", vec!["nope".into(), "yes".into()]).await.expect_err("a word is no boolean").to_string();
    assert_eq!(error, "Use true or false for shipBypassRules.");
    let error = world.call("setProjectShipBypassRules", vec!["nope".into(), true.into()]).await.expect_err("no such project").to_string();
    assert_eq!(error, "Unknown project");
}

#[tokio::test]
async fn a_live_update_is_framed_for_the_bot_and_noted_in_the_tasks_history() {
    use bk_core::Tasks as _;
    let world = World::new(&["pip"], 1000);
    let id = ready(&world, "Live", "pip", "normal");
    let prompt = {
        let mut state = world.ws.write();
        world.tasks.live_update(&mut state, &id, "Use the blue one", None)
    }
    .expect("a prompt");
    assert!(prompt.contains("Use the blue one"), "{prompt}");
    assert!(
        world.task(&id).list("history").iter().all(|h| !h.text("note").is_some_and(|note| note.starts_with("Live update accepted"))),
        "taking it is not yet said"
    );
    world.tasks.live_updated(&mut world.ws.write(), &id, "Use the blue one", None);
    let note = world.task(&id).list("history").last().and_then(|h| h.text("note").map(str::to_owned)).expect("a history line");
    assert_eq!(note, "Live update accepted: Use the blue one");
    let plain = {
        let mut state = world.ws.write();
        world.tasks.live_update(&mut state, "gone", "Hello", None)
    };
    assert_eq!(plain.as_deref(), Some("Hello"), "without a task the words go as they are");
}

#[tokio::test]
async fn an_update_to_a_task_that_is_not_running_is_kept_for_its_next_turn() {
    let world = World::new(&["pip"], 1000);
    let id = ready(&world, "Waiting", "pip", "normal");
    let made = world.call("interjectTask", vec![id.as_str().into(), "Mind the edge cases".into(), json!({})]).await.expect("an update");
    assert_eq!(made.text("id"), Some(id.as_str()));
    assert_eq!(made.at("update").text("text"), Some("Mind the edge cases"));
    let stored = world.task(&id);
    assert_eq!(stored.list("updates").len(), 1);
    world.tasks.tick();
    let prompt = world.sent().pop().expect("started").text;
    assert!(prompt.contains("Mind the edge cases"), "the first turn carries what was said before it began: {prompt}");
}

#[tokio::test]
async fn pipelines_are_listed_and_a_new_one_is_checked_before_it_is_kept() {
    let world = World::new(&["pip"], 1000);
    let listed = world.call("taskPipelines", vec![]).await.expect("a list");
    let ids: Vec<&str> = listed.as_array().expect("a list").iter().filter_map(|p| p.text("id")).collect();
    assert_eq!(ids, ["builtin:software", "builtin:software-autonomous"]);
    let error = world.call("saveTaskPipeline", vec![json!({"name": "Empty", "stages": []})]).await.expect_err("no stages").to_string();
    assert!(!error.is_empty());
    let error = world.call("deleteTaskPipeline", vec!["builtin:software".into()]).await.expect_err("built in").to_string();
    assert!(error.to_lowercase().contains("built"), "{error}");
}

/// A task the bot `pip` made from this chat for `scout`, ready to run, and what the board told about creators.
fn made_by_pip(world: &World, review: &str) -> (String, String, Arc<Mutex<Vec<Value>>>) {
    let chat = world.tasks.with(&world.ws, |cx| cx.create_chat("pip", "Orchestration", None)).expect("a chat");
    let id = world
        .tasks
        .with(&world.ws, |cx| {
            cx.save(
                &json!({"title": "Generate report", "botId": "scout", "status": "ready", "review": review, "createdChatId": chat}),
                "pip",
                false,
                None,
                None,
            )
        })
        .expect("the bot's task is saved");
    let told = Arc::new(Mutex::new(Vec::new()));
    let heard = told.clone();
    world.ws.events.on(move |_, event| {
        if let Event::Told { name: "task.creatorNotified", about } = event {
            heard.lock().push(about.clone());
        }
    });
    (id, chat, told)
}

#[tokio::test]
async fn an_auto_accepted_task_of_a_bot_goes_straight_to_done_and_tells_its_creator() {
    let world = World::new(&["pip", "scout"], 1000);
    let (id, chat, told) = made_by_pip(&world, "auto");
    world.tasks.tick();
    world.ends_saying(&id, "Completed", None, Some("Generated weekly report."));
    // The notice is told once the state is let go.
    for _ in 0..100 {
        if !told.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let task = world.task(&id);
    assert_eq!(task.text("status"), Some("done"));
    assert!(!task.has("reviewerBotId"));
    let told = told.lock().clone();
    assert_eq!(told.len(), 1);
    assert_eq!((told[0].at("autoAccepted"), told[0].text("chatId")), (&json!(true), Some(chat.as_str())));
}

#[tokio::test]
async fn a_creator_reviewed_task_goes_to_review_with_its_creator_bot_who_is_told() {
    let world = World::new(&["pip", "scout"], 1000);
    let (id, chat, told) = made_by_pip(&world, "creator");
    world.tasks.tick();
    world.ends_saying(&id, "Completed", None, Some("Implemented feature and ran unit tests."));
    for _ in 0..100 {
        if !told.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let task = world.task(&id);
    assert_eq!((task.text("status"), task.text("reviewerBotId")), (Some("review"), Some("pip")), "routed to the creator bot");
    let told = told.lock().clone();
    assert_eq!(told.len(), 1);
    assert_eq!((told[0].at("autoAccepted"), told[0].text("chatId")), (&json!(false), Some(chat.as_str())));
    let sent = world.sent();
    assert!(
        sent.iter().any(|s| s.chat == chat && s.text.contains("[Task ready for your review]") && s.text.contains(&id)),
        "the creator's chat got the review prompt: {sent:?}"
    );
}

/// A big board: most tasks are finished, some wait for review, some are unassigned or wait on a task that is Later.
fn crowd(world: &World, count: usize) {
    let mut state = world.ws.write();
    let tasks = state.docs_mut(Docs::Tasks);
    for i in 0..count {
        let task = match i % 20 {
            0..=11 => json!({"id": format!("t{i}"), "title": format!("Done {i}"), "status": "done", "createdAt": 1}),
            12..=14 => json!({"id": format!("t{i}"), "title": format!("Later {i}"), "status": "later", "createdAt": 1}),
            15 | 16 => json!({"id": format!("t{i}"), "title": format!("Review {i}"), "status": "review", "botId": "pip", "createdAt": 1}),
            17 => json!({"id": format!("t{i}"), "title": format!("Unassigned {i}"), "status": "ready", "createdAt": 1}),
            18 => json!({"id": format!("t{i}"), "title": format!("Waits {i}"), "status": "ready", "botId": "pip", "dependsOn": ["t12"], "createdAt": 1}),
            _ => json!({"id": format!("t{i}"), "title": format!("Blocked {i}"), "status": "blocked", "problem": "x", "createdAt": 1}),
        };
        tasks.push(task);
    }
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn marks_that_cannot_matter_cause_no_tick_while_a_change_and_a_deadline_still_dispatch_promptly() {
    use std::sync::atomic::Ordering;
    let world = World::new(&["pip"], 300);
    crowd(&world, 10_000);
    Feature::start(world.tasks.as_ref(), &world.ws);
    until("the first look", || world.tasks.ticks.load(Ordering::Relaxed) >= 1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let before = world.tasks.ticks.load(Ordering::Relaxed);
    for i in 0..1000 {
        world.ws.mark(if i % 2 == 0 { "stream" } else { "live" });
        if i % 10 == 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(world.tasks.ticks.load(Ordering::Relaxed), before, "a reply streaming does not make the board look again");

    // A relevant change starts a task at once, though streaming goes on.
    let id = ready(&world, "Now", "pip", "urgent");
    until("the new task starts", || world.status(&id) == "working").await;

    // A stopped task's window ends on its own deadline, and the marks in between do not move it.
    let now = bk_base::now_ms();
    world.tasks.with(&world.ws, |cx| {
        let mut task = cx.find(&id).unwrap();
        task.put("stoppedAt", now);
        cx.put(&task);
    });
    let started = std::time::Instant::now();
    while world.status(&id) != "blocked" && started.elapsed() < Duration::from_secs(3) {
        world.ws.mark("stream");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let waited = started.elapsed();
    assert_eq!(world.task(&id).text("problem"), Some("Stopped"));
    assert!(waited < Duration::from_millis(700), "the window of 300 ms ended after {waited:?}");
    // Each step that a change takes on disk may bring a look of its own. The marks of the stream above would bring a hundred.
    let extra = world.tasks.ticks.load(Ordering::Relaxed) - before;
    assert!(extra <= 12, "{extra} looks for two changes and one deadline");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_overdue_window_that_a_queue_holds_back_sets_no_timer_and_ends_when_the_queue_clears() {
    use std::sync::atomic::Ordering;
    let world = World::new(&["pip"], 100);
    crowd(&world, 10_000);
    Feature::start(world.tasks.as_ref(), &world.ws);
    let id = ready(&world, "Held", "pip", "urgent");
    until("the task starts", || world.status(&id) == "working").await;
    let chat = world.task(&id).text("chatId").expect("a chat").to_owned();
    // A message waits in the chat, and the task was stopped long ago: its window is over, but the queue is to drain first.
    {
        let mut state = world.ws.write();
        let queue = state.key_mut(bk_core::QUEUES);
        if !queue.is_object() {
            *queue = json!({});
        }
        queue.as_object_mut().expect("queues").insert(chat.clone(), json!([{"text": "Next", "id": "q1"}]));
    }
    world.tasks.with(&world.ws, |cx| {
        let mut task = cx.find(&id).unwrap();
        task.put("stoppedAt", bk_base::now_ms() - 10_000);
        cx.put(&task);
    });
    assert_eq!(world.tasks.next_deadline(&world.ws, &world.ws.read(), bk_base::now_ms()), None, "a held window sets no timer");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = world.tasks.ticks.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(world.tasks.ticks.load(Ordering::Relaxed), before, "the board is not looked at again while the queue holds the task");
    assert_eq!(world.status(&id), "working");
    // The queue clears: that wakes the board, and the overdue window ends at once.
    world.ws.write().key_mut(bk_core::QUEUES).as_object_mut().expect("queues").remove(&chat);
    world.ws.mark("queues");
    until("the window ends", || world.status(&id) == "blocked").await;
    assert_eq!(world.task(&id).text("problem"), Some("Stopped"));
}

#[tokio::test]
async fn one_look_at_ten_thousand_tasks_is_quick_and_writes_nothing() {
    use std::sync::atomic::Ordering;
    let world = World::new(&["pip"], 300);
    crowd(&world, 10_000);
    world.tasks.tick();
    let marks = world.ws.notices.follow();
    world.ws.notices.take(&marks);
    let rounds = 20;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        world.tasks.tick();
    }
    let each = started.elapsed() / rounds;
    eprintln!("one tick over 10,000 tasks: {each:?}");
    assert_eq!(world.tasks.ticks.load(Ordering::Relaxed), rounds as usize + 1);
    assert!(world.ws.notices.take(&marks).is_empty(), "a tick that starts nothing changes nothing");
    assert!(each < Duration::from_millis(250), "a tick took {each:?}");
}

/// What a turn did before it ended, in a chat with 2,000 earlier messages.
struct Ended {
    name: &'static str,
    /// When the earlier messages were said, seen from when the turn began. `None` is a message with no time.
    earlier: Option<i64>,
    /// When the answer was said, seen from the same moment. `None` is a turn that gave no answer.
    answer: Option<i64>,
    /// Messages of other turns after it.
    later: usize,
    status: &'static str,
    /// The answer shows a card of its own.
    card: bool,
}

/// The board holds the state while it looks what a turn answered, and all but the end of a long chat is on disk. The answer
/// is found by its run, whatever the clock said, and the history around it is not read, also when there is no answer.
#[tokio::test]
async fn a_turn_that_ends_in_a_long_chat_finds_its_answer_without_reading_the_history() {
    const DAY: i64 = 86_400_000;
    let ended = |name, earlier, answer, later, status, card| Ended { name, earlier, answer, later, status, card };
    let cases = [
        ended("old history", Some(-DAY), Some(1), 0, "Completed", false),
        ended("recent history", Some(0), Some(1), 0, "Completed", false),
        ended("undated history", None, Some(1), 0, "Completed", false),
        ended("the clock was set back", Some(-DAY), Some(-600_001), 0, "Completed", false),
        ended("the answer is far back", Some(0), Some(1), 400, "Completed", false),
        ended("the answer has a card", Some(0), Some(1), 400, "Completed", true),
        ended("no answer", None, None, 0, "Completed", false),
        ended("stopped", None, None, 0, "Stopped", false),
    ];
    let world = World::new(&["pip"], 1000);
    for case in &cases {
        for pipeline in [None, Some(crate::pipeline_rules::SOFTWARE_PIPELINE_ID)] {
            let what = format!("{}, {pipeline:?}", case.name);
            let id = world.save(json!({"title": "Long one", "botId": "pip", "status": "ready", "pipelineId": pipeline}));
            world.tasks.tick();
            until("the task starts", || world.status(&id) == "working").await;
            let task = world.task(&id);
            let chat = task.text("chatId").expect("its own chat").to_owned();
            let run_id = format!("run-{id}");
            let began = now_ms();
            let answer_at = {
                let mut state = world.ws.write();
                let held = state.chat_mut(&chat).expect("its chat");
                let said = |role: &str, text: String, time: Option<i64>, run: &str| {
                    let mut message = Message::new(role, text, began);
                    message.time = time;
                    message.run_id = Some(run.to_owned());
                    message
                };
                for at in 0..2000 {
                    let role = if at % 2 == 0 { "user" } else { "assistant" };
                    held.messages.push(said(role, format!("Earlier {at}"), case.earlier.map(|offset| began + offset), "an-earlier-run"));
                }
                let answer_at = case.answer.map(|offset| {
                    let mut answer = said("assistant", "Done.".to_owned(), Some(began + offset), &run_id);
                    if case.card {
                        answer.extra.insert("actionCard".into(), json!({"title": "Pick one"}));
                    }
                    held.messages.push(answer);
                    held.messages.len() - 1
                });
                // Neither an interim line of the run nor another turn's answer is its answer.
                let mut interim = said("assistant", "Still at it.".to_owned(), Some(began + 2), &run_id);
                interim.interim = Some(true);
                held.messages.push(interim);
                for at in 0..case.later {
                    held.messages.push(said("assistant", format!("Later {at}"), Some(began + 3), "a-later-run"));
                }
                answer_at
            };
            // All of it is written, and the earlier pages are let go.
            while world.ws.store().rest(&HashSet::new()) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let mut run = Run { id: run_id, chat_id: chat.clone(), status: case.status.into(), task_id: Some(id.clone()), time: began, ..Run::default() };
            assert_eq!(task.filled("stageId").is_some(), pipeline.is_some(), "a pipeline task is at its first stage: {what}");
            if let Some(stage) = task.filled("stageId") {
                run.extra.put("pipelineStageId", Value::from(stage));
            }
            #[cfg(debug_assertions)]
            let before = world.ws.store().message_page_reads();
            world.tasks.with(&world.ws, |cx| cx.finished(&run));
            #[cfg(debug_assertions)]
            let read = world.ws.store().message_page_reads() - before;
            let found = case.answer.is_some() && case.status == "Completed";
            assert_eq!(world.task(&id).text("result").unwrap_or_default(), if found { "Done." } else { "" }, "{what}");
            // Only an answer that is no longer in memory has its own page read, and nothing else has.
            #[cfg(debug_assertions)]
            assert_eq!(read, u64::from(found && case.later > 0), "{what}: pages read back with the state held");
            if let (true, Some(at), true) = (found, answer_at, pipeline.is_some()) {
                let state = world.ws.read();
                let answer = state.chat(&chat).and_then(|chat| chat.messages.get(at)).expect("the answer");
                assert_eq!(answer.extra.contains_key("taskSpec"), !case.card, "{what}: the spec card goes on a plain answer alone");
            }
        }
    }
}

/// The board holds the state when a turn ends and hands the task to a reviewer. Of ten thousand tasks only the one that
/// changed is turned into text: doing that with all of them took tens of milliseconds in each write of the board.
#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_ends_on_a_large_board_writes_only_its_own_task() {
    let world = World::new(&["pip", "rae"], 300);
    crowd(&world, 10_000);
    Feature::start(world.tasks.as_ref(), &world.ws);
    let id = world.save(json!({"title": "Report", "botId": "pip", "orchestratorBotId": "rae", "status": "ready"}));
    until("the task starts", || world.status(&id) == "working").await;
    let chat = world.task(&id).text("chatId").expect("its chat").to_owned();
    {
        let mut state = world.ws.write();
        let mut reply = Message::new("assistant", "Done.", now_ms());
        reply.run_id = Some("run-report".into());
        state.chat_mut(&chat).expect("its chat").messages.push(reply);
        state.add_run(Run { id: "run-report".into(), chat_id: chat.clone(), status: "Completed".into(), task_id: Some(id.clone()), ..Run::default() });
    }
    #[cfg(debug_assertions)]
    let before = world.ws.store().document_texts();
    let sent = world.sent().len();
    // The turn's end, as the engine tells of it.
    world.ws.tell(Event::Turn { chat, run: "run-report".into() });
    assert_eq!(world.status(&id), "review");
    assert_eq!(world.task(&id).text("result"), Some("Done."));
    assert_eq!(world.sent().len(), sent + 1, "the reviewer is told with a turn");
    #[cfg(debug_assertions)]
    {
        let written = world.ws.store().document_texts() - before;
        assert!(written <= 2, "{written} documents of ten thousand were turned into text with the state held");
    }
}

mod releases {
    use super::*;
    use crate::release::{Build, Step};

    fn setup() -> (World, String, Build) {
        let world = World::new(&["pip"], 5);
        let id = world.save(json!({"title":"Publish build 18","botId":"pip","status":"ready","pipelineId":crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
        world.tasks.tweak(&world.ws, &id, |_, task| {
            task.put("stageId", "ship");
            task.put("status", "working");
            task.drop_field("gate");
        });
        let build = Build { number: "18".into(), target: "Example/App-beta".into(), revision: "a".repeat(40), digest: "b".repeat(64) };
        (world, id, build)
    }
    fn pass(world: &World, id: &str) {
        world.tasks.tweak(&world.ws, id, |cx, task| cx.pass(task, &"system".into(), "Shipped."));
    }
    #[tokio::test]
    async fn a_release_needs_distinct_source_evidence_even_when_the_model_reports_success() {
        let (world, id, build) = setup();
        let host = &world.tasks;
        host.bind_release(&id, &build).unwrap();
        let other = Build { number: "19".into(), ..build.clone() };
        assert!(host.observe_release(&id, &other, Step::Build, "other", true).is_err());
        host.observe_release(&id, &build, Step::Build, "builder-12", true).unwrap();
        assert!(host.observe_release(&id, &build, Step::Test, "builder-12", true).is_err());
        host.observe_release(&id, &build, Step::Test, "suite-3", false).unwrap();
        assert!(host.claim_publication(&id, &build).await.is_err());
        pass(&world, &id);
        assert_eq!(world.status(&id), "blocked");
        assert!(world.task(&id).to_string().contains("tests"));
        assert_ne!(world.task(&id).text("result"), Some("Shipped."));
    }

    #[tokio::test]
    async fn changed_test_or_a_correction_reopens_signing_and_prevents_dispatch() {
        let (world, id, build) = setup();
        let host = &world.tasks;
        host.bind_release(&id, &build).unwrap();
        for (step, source) in [(Step::Build, "build2"), (Step::Test, "test2"), (Step::Sign, "sign2"), (Step::Upload, "upload2")] {
            host.observe_release(&id, &build, step, source, true).unwrap();
        }
        host.observe_release(&id, &build, Step::Test, "test3", false).unwrap();
        host.observe_release(&id, &build, Step::Test, "test4", true).unwrap();
        assert!(host.claim_publication(&id, &build).await.is_err());
        assert!(host.observe_release(&id, &build, Step::Upload, "upload2", true).is_err());
        host.observe_release(&id, &build, Step::Sign, "sign4", true).unwrap();
        host.observe_release(&id, &build, Step::Upload, "upload4", true).unwrap();
        host.tweak(&world.ws, &id, |_, t| {
            t.put("updates", json!([{"seq":1}]));
            t.put("resultRef", json!({"runId":"stale"}));
        });
        assert!(host.claim_publication(&id, &build).await.is_err());
        pass(&world, &id);
        assert_eq!(world.status(&id), "blocked");
        assert!(!world.task(&id).has("resultRef"));
    }

    #[tokio::test]
    async fn an_interrupted_publication_is_read_back_once_and_never_dispatched_again() {
        let (world, id, build) = setup();
        let host = &world.tasks;
        host.bind_release(&id, &build).unwrap();
        for (step, source) in [(Step::Build, "builder-1"), (Step::Test, "suite-2"), (Step::Sign, "signed-3"), (Step::Upload, "uploaded-4")] {
            host.observe_release(&id, &build, step, source, true).unwrap();
        }
        let (a, b) = tokio::join!(host.claim_publication(&id, &build), host.claim_publication(&id, &build));
        assert_ne!(a.is_ok(), b.is_ok());
        // Re-open the persisted workspace, with no pending in-memory requests.
        let dir = world.ws.dir().to_owned();
        world.ws.store().stop().await.unwrap();
        let ws = Workspace::open(Opening { dir, version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
            .unwrap();
        let restarted = Tasks::new(&ws, Links::default(), 5);
        assert!(restarted.claim_publication(&id, &build).await.is_err());
        restarted.tweak(&ws, &id, |cx, task| cx.pass(task, &"system".into(), "Shipped."));
        assert_eq!(restarted.task(&ws.read(), &id).unwrap().text("status"), Some("blocked"));
        // Only a verified read from the destination can clear uncertainty.
        let wrong = Build { target: "Example/App-public".into(), ..build.clone() };
        assert!(restarted.observe_release(&id, &wrong, Step::Publish, "live-5", true).is_err());
        restarted.observe_release(&id, &build, Step::Publish, "live-5", true).unwrap();
        restarted.tweak(&ws, &id, |cx, task| cx.pass(task, &"system".into(), "Shipped."));
        let saved = restarted.task(&ws.read(), &id).unwrap();
        assert_eq!(saved.text("status"), Some("done"));
        assert!(saved.to_string().contains("Published build 18 to Example/App-beta"));
        assert!(restarted.claim_publication(&id, &build).await.is_err());
    }
}

// A single-thread runtime ensures that neither spawned future gets polled
// until all board looks have happened. This was intermittent on a busy host.
#[tokio::test]
async fn a_queued_pipeline_turn_is_reserved_before_the_next_board_look() {
    let world = World::new(&["pip"], 10);
    let id = world.save(json!({"title":"Write a test","botId":"pip","status":"ready","pipelineId":crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
    for _ in 0..8 {
        world.tasks.tick();
    }
    let reserved = world.tasks.is_starting(&id);
    let again = world.tasks.start(&id).unwrap();
    until("the single stage starts", || world.status(&id) == "working").await;
    tokio::task::yield_now().await;
    assert_eq!(world.sent().len(), 1);
    assert!(reserved);
    assert_eq!(again, crate::dispatch::Started::Already);
    assert!(!world.tasks.is_starting(&id));
}

#[tokio::test]
async fn a_queued_pipeline_turn_cannot_reopen_a_gate_or_start_a_replaced_stage() {
    for field in ["status", "stageId", "gate", "pipelineId"] {
        let world = World::new(&["pip"], 10);
        let id = world.save(json!({"title":"Prepare release","botId":"pip","status":"ready","pipelineId":crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
        world.tasks.tick();
        world.tasks.tweak(&world.ws, &id, |_, task| match field {
            "status" => task.put(field, "blocked"),
            "stageId" => task.put(field, "build"),
            "pipelineId" => task.put(field, crate::pipeline_rules::SOFTWARE_AUTONOMOUS_PIPELINE_ID),
            "gate" => task.put("gate", json!({"kind":"review"})),
            _ => unreachable!(),
        });
        tokio::task::yield_now().await;
        until("the superseded launch is forgotten", || !world.tasks.is_starting(&id)).await;
        assert_eq!(world.sent().len(), 0, "{field}");
    }
}

#[derive(Default)]
struct SlowProject {
    opened: tokio::sync::Notify,
    ready: Arc<tokio::sync::Notify>,
}
impl crate::links::Jobs for SlowProject {
    fn setup_of(&self, project: &str) -> BoxFuture<Result<Value>> {
        assert_eq!(project, "project");
        self.opened.notify_one();
        let ready = self.ready.clone();
        Box::pin(async move {
            ready.notified().await;
            // A project without a repo should continue in a normal chat
            // only while the original stage is still admitted.
            Ok(json!({"repo":false}))
        })
    }
}

#[tokio::test]
async fn a_worktree_probe_cannot_resume_a_changed_request_and_cancel_releases_the_stage() {
    for change in ["gate", "task", "project", "cancel", "unchanged", "usage", "assignee", "correction"] {
        let jobs = Arc::new(SlowProject::default());
        let world = World::using(&["pip", "sally"], 10, Links { jobs: jobs.clone(), ..Default::default() });
        world.ws.write().docs_mut(Docs::Projects).push(json!({"id":"project","name":"Project","folder":"/fixture"}));
        let id = world.save(json!({"title":"Run checks","botId":"pip","status":"ready","pipelineId":crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
        world.tasks.tweak(&world.ws, &id, |_, task| {
            task.put("projectId", "project");
            task.put("stageId", "build");
            task.put("updates", json!([{"id":"comment","seq":1,"text":"Draft only"}]));
        });
        let (tasks, launch) = (world.tasks.clone(), id.clone());
        let join = tokio::spawn(async move { tasks.start_now(&launch).await });
        tokio::time::timeout(Duration::from_secs(2), jobs.opened.notified()).await.expect("setup");
        assert!(world.tasks.is_starting(&id));
        assert_eq!(world.tasks.start(&id).unwrap(), crate::dispatch::Started::Already);
        match change {
            "cancel" => join.abort(),
            "project" => world.ws.write().docs_mut(Docs::Projects)[0]["folder"] = "/changed".into(),
            "usage" => world.ws.write().docs_mut(Docs::Projects)[0]["lastUsed"] = 123.into(),
            "unchanged" => {}
            field => {
                world.tasks.tweak(&world.ws, &id, |_, task| {
                    match field {
                        "correction" => task.list_mut("updates").push(json!({"id":"fix","seq":2,"kind":"correction","text":"Use red instead"})),
                        "task" => task.put("status", "blocked"),
                        "gate" => task.put("gate", json!({"kind":"setup"})),
                        "assignee" => {
                            task.put("botId", "sally");
                            task.put("assignee", json!({"kind":"bot","id":"sally"}));
                        }
                        _ => unreachable!(),
                    };
                });
            }
        }
        jobs.ready.notify_one();
        if change == "cancel" {
            assert!(join.await.unwrap_err().is_cancelled());
        } else {
            join.await.unwrap().unwrap();
        }
        assert!(!world.tasks.is_starting(&id), "{change}");
        let admitted = matches!(change, "unchanged" | "usage" | "correction");
        if change == "correction" {
            let prompt = &world.sent()[0].text;
            assert_eq!(prompt.matches("Use red instead").count(), 1);
            assert_eq!(prompt.matches("Draft only").count(), 1);
        }
        assert_eq!(world.sent().len(), usize::from(admitted), "{change}");
        let pending = world.tasks.with(&world.ws, |cx| cx.unseen_updates(&cx.find(&id).unwrap()));
        assert_eq!(pending.len(), usize::from(!admitted), "lost or repeated instructions after {change}");
    }
}

#[derive(Default)]
struct ApprovedProject {
    opened: Arc<tokio::sync::Notify>,
    ready: Arc<tokio::sync::Notify>,
    failed: bool,
}
impl crate::links::Jobs for ApprovedProject {
    fn setup_of(&self, _: &str) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(json!({"repo":true,"sha":"working","approved":true})) })
    }
    fn start_thread(&self, _: &str, _: &str, _: &str, _: &str, _: bk_base::Map) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(json!({"chatId":"thread","prepared":true})) })
    }
    fn prepare_prompt(&self, thread: &str, current: Arc<dyn Fn() -> bool + Send + Sync>) -> BoxFuture<bool> {
        assert_eq!(thread, "thread");
        let (opened, ready, fail) = (self.opened.clone(), self.ready.clone(), self.failed);
        Box::pin(async move {
            assert!(current());
            opened.notify_one();
            ready.notified().await;
            current() && !fail
        })
    }
}

#[tokio::test]
async fn an_approved_setup_rechecks_the_board_before_the_first_prompt() {
    for change in ["unchanged", "stopped", "reassigned", "gate", "revoked", "changed", "correction", "unavailable", "refused", "removed"] {
        let jobs = Arc::new(ApprovedProject { failed: change == "unavailable", ..Default::default() });
        let world = World::using(&["pip", "sally"], 10, Links { jobs: jobs.clone(), ..Default::default() });
        world.ws.write().docs_mut(Docs::Projects).push(json!({"id":"project","name":"Project","folder":"/fixture"}));
        world.ws.write().add_chat(bk_state::Chat {
            id: "thread".into(),
            project_id: Some("project".into()),
            bot_id: "pip".into(),
            extra: [("job".to_owned(), json!({"where":"worktree","state":"open"}))].into_iter().collect(),
            ..Default::default()
        });
        let id = world.save(json!({"title":"Check release","botId":"pip","status":"ready","pipelineId":crate::pipeline_rules::SOFTWARE_PIPELINE_ID}));
        world.tasks.tweak(&world.ws, &id, |_, task| {
            task.put("projectId", "project");
            task.put("stageId", "build");
            task.put("updates", json!([{"id":"initial","seq":1,"text":"Draft only"}]));
        });
        world.tasks.start_now(&id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), jobs.opened.notified()).await.expect("setup");
        assert_eq!(world.status(&id), "working");
        assert!(world.task(&id).at("seenUpdateId").is_null());
        assert!(world.sent().is_empty());
        match change {
            "revoked" => world.limits(json!({"access":{"allBots":false}})),
            "refused" => *world.engine.refuse.lock() = Some("Could not start".into()),
            "removed" => {
                world.ws.write().chat_mut("thread").unwrap().extra.object_mut("job").put("state", "removed");
            }
            "unchanged" | "unavailable" => {}
            field => {
                world.tasks.tweak(&world.ws, &id, |_, task| match field {
                    "stopped" => task.put("stoppedAt", now_ms()),
                    "changed" => task.put("stageId", "review"),
                    "reassigned" => {
                        task.put("botId", "sally");
                        task.put("assignee", json!({"kind":"bot","id":"sally"}));
                    }
                    "correction" => task.list_mut("updates").push(json!({"id":"revised","seq":2,"kind":"correction","text":"Try the new revision"})),
                    "gate" => task.put("gate", json!({"kind":"review"})),
                    _ => unreachable!(),
                });
            }
        }
        jobs.ready.notify_one();
        until("the worktree handoff completes", || !world.tasks.is_starting(&id)).await;
        let admitted = matches!(change, "unchanged" | "correction");
        assert_eq!(world.sent().len(), usize::from(admitted), "{change}");
        if admitted {
            let prompt = &world.sent()[0].text;
            assert_eq!(prompt.matches("Try the new revision").count(), usize::from(change == "correction"));
            assert_eq!(prompt.matches("Draft only").count(), 1);
            assert_eq!(world.task(&id).text("seenUpdateId"), Some(if change == "correction" { "revised" } else { "initial" }));
        } else {
            assert!(world.task(&id).at("seenUpdateId").is_null(), "{change}");
        }
        if matches!(change, "refused" | "unavailable" | "revoked" | "removed") {
            assert_eq!(world.status(&id), "blocked");
        }
    }
}
