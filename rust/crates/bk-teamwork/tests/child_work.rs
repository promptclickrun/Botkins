//! The list of children and what opening one shows, held to what `child-work.mjs` says of the same
//! state (tests/golden/child_work.json, made by tests/generate.mjs). One thing is not as it was there: a task that waits
//! for the person has a time that stands still.

mod common;

use std::{
    collections::HashSet,
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Begin, Turn, Workspace};
use bk_state::{Docs, State};
use bk_teamwork::{
    Hub,
    port::{Board, Ports},
};
use parking_lot::Mutex;

use common::{golden, load, norm, workspace};

/// A row of the JavaScript host, with the time of a task that waits for the person standing still.
fn still(row: &Value) -> Value {
    let mut row = norm(row);
    if row.has("gateReason") && row.text("status") == Some("waiting") {
        row["finished"] = row["started"].clone();
    }
    row
}

#[test]
fn rows_and_details_are_the_ones_of_the_javascript_host() {
    let cases = golden("child_work.json");
    assert!(cases.as_array().is_some_and(|cases| cases.len() >= 6));
    for case in cases.as_array().unwrap_or(&Vec::new()) {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        load(&ws, case.at("input"));
        let hub = Hub::new(Ports::default());
        let now = case.whole("now").expect("a time");
        let name = case.text("name").unwrap_or_default();
        let state = ws.read();
        let list = norm(&Value::Array(hub.child_work_list(&ws, &state, now)));
        assert_eq!(list, case.list("list").iter().map(still).collect::<Value>(), "the rows of: {name}");
        for opened in case.list("details") {
            let detail = hub.child_work_detail(&ws, &state, opened.text("chatId").unwrap_or_default(), opened.text("id").unwrap_or_default());
            assert_eq!(norm(&detail), still(opened.at("detail")), "opening {} of: {name}", opened.text("id").unwrap_or_default());
        }
    }
}

/// Every change of a run makes the list again while everyone waits for the state. The steps of turns that are over are on
/// disk, and reading a day's worth of them takes longer than anybody should wait.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn a_list_that_is_made_again_reads_no_steps_from_disk_again() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    let now = 1_700_000_000_000_i64;
    let day = 24 * 60 * 60 * 1000;
    let steps = |agent: &str, begun: i64| -> Vec<Value> {
        let step = |at: i64| {
            json!({"id": format!("step-{at}"), "name": "shell", "label": format!("Step {at}"), "status": "Done", "agentId": agent, "started": begun + at,
                "finished": begun + at + 1, "input": "in", "output": "out"})
        };
        (0..300).map(step).collect()
    };
    let turn = |id: &str, begun: i64, more: Value| {
        let mut run = json!({"id": id, "chatId": "c1", "botId": "ada", "status": "Completed", "time": begun, "finished": begun + 1000,
            "steps": steps(&format!("{id}-helper"), begun)});
        run.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        run
    };
    let helper = |id: &str, begun: i64| json!({"agents": [{"id": format!("{id}-helper"), "name": "Helper", "status": "Done", "started": begun}]});
    load(
        &ws,
        &json!({
            "settings": {},
            "bots": [{"id": "ada", "name": "Ada"}],
            "chats": [{"id": "c1", "botId": "ada", "messages": []}, {"id": "c2", "botId": "ada", "messages": []}],
            "runs": [
                turn("old", now - 3 * day, helper("old", now - 3 * day)),
                turn("asked", now - 3 * day, json!({"taskHandoffs": [{"id": "h1", "taskId": "t1", "botId": "ada", "started": now - 3 * day}]})),
                turn("lately", now - 5000, helper("lately", now - 5000)),
            ],
            "tasks": [{"id": "t1", "title": "Water the garden", "status": "done", "runId": "old", "result": "Watered."}],
        }),
    );
    let hub = Hub::new(Ports::default());
    let list = || hub.child_work_list(&ws, &ws.read(), now);
    let rest = || async {
        ws.store().flush().await.expect("saved");
        assert!(!ws.store().rest(&HashSet::new()), "every step is on disk alone");
    };

    rest().await;
    let first = list();
    let row = &first[0];
    assert_eq!((first.len(), row.text("runId"), row.whole("steps"), row.at("latest").text("label")), (1, Some("lately"), Some(300), Some("Step 299")));
    assert_eq!(row.at("latest").at("more"), &json!(true));
    assert!(!ws.store().keeps_history(), "the list left the steps it was made of in memory");

    // Three pages of the one turn that is listed, and none of the turn from before whose task is done.
    assert_eq!(ws.store().step_page_reads(), 3, "only the steps of the rows that are listed are read");

    // The turn changes, but not its steps.
    ws.write().run_mut("lately").expect("the turn").summary = Some("Watered the garden.".into());
    rest().await;
    assert_eq!(list(), first);
    assert_eq!(ws.store().step_page_reads(), 3, "steps were read from disk again");

    // A step that changes is seen all the same.
    ws.write().run_mut("lately").expect("the turn").steps.get_mut(299).expect("the last step").label = Some("Another name".into());
    assert_eq!(list()[0].at("latest").text("label"), Some("Another name"));
}

/// After a start nothing of the list is known yet. Its steps are read before the state is held to make it.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn the_steps_of_the_first_list_are_read_while_the_state_is_free() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    load(&ws, &busy_day(|at| 100 + at * 5));
    ws.store().flush().await.expect("saved");
    assert!(!ws.store().rest(&HashSet::new()), "every step is on disk alone");
    let store = ws.store();
    let list = |hub: &Hub| Value::Array(hub.child_work_list(&ws, &ws.read(), NOW));
    // What it reads when nobody did before.
    let without = list(&Hub::new(Ports::default()));
    let (needed, held) = (store.step_page_reads(), store.step_page_reads_held());
    assert!(needed > 20 && held == needed, "{needed} pages, {held} of them while everyone waited");

    let hub = Hub::new(Ports::default());
    hub.child_work_ready(&ws, NOW);
    assert_eq!(store.step_page_reads(), needed * 2, "it reads what the list needs and nothing else");
    assert_eq!(list(&hub), without);
    assert_eq!((store.step_page_reads(), store.step_page_reads_held()), (needed * 2, held), "everyone waited while steps were read");
}

struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % limit
    }
}

const NOW: i64 = 1_700_000_000_000;
const HOUR: i64 = 60 * 60 * 1000;

/// Sixty turns, half of them from before the day the list looks back on. Each third one had two helpers, each third one called
/// another bot in and each third one gave a task to another bot, whose turn is the one before it.
fn busy_day(steps: impl Fn(usize) -> usize) -> Value {
    let begun = |at: usize| NOW - at as i64 * 50 * 60 * 1000;
    let run = |at: usize| {
        let (id, begun) = (format!("r{at}"), begun(at));
        let step = |step: usize| {
            let mut one = json!({"id": format!("s{step}"), "name": "shell", "label": format!("Step {step}"), "status": "Done", "started": begun + step as i64});
            match at % 3 {
                0 => one["agentId"] = format!("{id}-{}", step % 2).into(),
                1 => one["botId"] = "bob".into(),
                _ => {}
            }
            one
        };
        let mut run = json!({"id": id, "chatId": format!("c{}", at % 7), "botId": "ada", "status": "Completed", "time": begun, "finished": begun + 60_000,
            "steps": (0..steps(at)).map(step).collect::<Vec<_>>()});
        match at % 3 {
            0 => {
                let helper =
                    |n: usize| json!({"id": format!("{id}-{n}"), "name": format!("Helper {n}"), "status": "Done", "started": begun, "result": "Looked."});
                run["agents"] = json!([helper(0), helper(1)]);
            }
            1 => run["calls"] = json!([{"id": format!("{id}-call"), "botId": "bob", "status": "done", "started": begun, "finished": begun + 50_000}]),
            _ => run["taskHandoffs"] = json!([{"id": format!("{id}-task"), "taskId": format!("t{at}"), "botId": "bob", "started": begun}]),
        }
        run
    };
    let task =
        |at: usize| json!({"id": format!("t{at}"), "title": format!("Bed {at}"), "status": "done", "runId": format!("r{}", at - 1), "result": "Watered."});
    json!({
        "settings": {},
        "bots": [{"id": "ada", "name": "Ada"}, {"id": "bob", "name": "Bob"}],
        "chats": (0..7).map(|at| json!({"id": format!("c{at}"), "botId": "ada", "messages": []})).collect::<Vec<_>>(),
        "runs": (0..60).rev().map(run).collect::<Vec<_>>(),
        "tasks": (0..60).filter(|at| at % 3 == 2).map(task).collect::<Vec<_>>(),
    })
}

/// What is kept of the steps is never what the list says of them: whatever happens, the rows are the ones of a host that has
/// kept nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_list_from_kept_steps_is_the_list_of_a_host_that_kept_none() {
    for seed in 1..=4 {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        load(&ws, &busy_day(|at| at % 5 * 40));
        let hub = Hub::new(Ports::default());
        let mut random = Random(seed);
        let mut now = NOW;
        for change in 0..80 {
            let at = random.below(60);
            let id = format!("r{at}");
            let what = random.below(9);
            match what {
                // A step comes, changes or goes.
                0 => {
                    let mut state = ws.write();
                    let run = state.run_mut(&id).expect("a turn");
                    let step = json!({"id": format!("new-{change}"), "label": format!("New {change}"), "status": "Running", "agentId": format!("{id}-0"),
                        "botId": if at % 3 == 1 { json!("bob") } else { Value::Null }, "started": run.time + 100});
                    run.steps.push(serde_json::from_value(step).expect("a step"));
                }
                1 => {
                    if let Some(step) = ws.write().run_mut(&id).expect("a turn").steps.last_mut() {
                        step.label = Some(format!("Changed {change}"));
                        step.output = Some("out".into());
                    }
                }
                2 => ws.write().run_mut(&id).expect("a turn").steps.truncate(3),
                // A turn begins again, or ends.
                3 => ws.write().run_mut(&id).expect("a turn").status = "Working".into(),
                4 => {
                    let mut state = ws.write();
                    let run = state.run_mut(&id).expect("a turn");
                    (run.status, run.finished) = ("Completed".into(), Some(now));
                }
                // A task from long ago or from just now is given, is worked on, waits, or ends.
                5 | 6 => {
                    let status = ["working", "done", "blocked", "ready", "review", "archived", "later"][random.below(7)];
                    if let Some(task) = ws.write().doc_mut(Docs::Tasks, &format!("t{at}")) {
                        task["status"] = status.into();
                        task["result"] = format!("Result {change}").into();
                    }
                }
                7 => {
                    let mut state = ws.write();
                    let task =
                        json!({"id": format!("given-{change}"), "title": "Given just now", "status": "working", "runId": format!("r{}", random.below(60))});
                    state.docs_mut(Docs::Tasks).push(task);
                    let handed = json!({"id": format!("handed-{change}"), "taskId": format!("given-{change}"), "botId": "bob", "started": now});
                    state.run_mut(&id).expect("a turn").extra.list_mut("taskHandoffs").push(handed);
                }
                // The steps go to disk, and time goes by.
                _ => {
                    ws.store().flush().await.expect("saved");
                    ws.store().rest(&HashSet::new());
                    now += HOUR * 3 / 4;
                }
            }
            let state = ws.read();
            let (kept, anew) = (hub.child_work_list(&ws, &state, now), Hub::new(Ports::default()).child_work_list(&ws, &state, now));
            assert_eq!(kept, anew, "after change {change} of seed {seed}, which was a {what}");
        }
    }
}

/// A turn that goes on, and a task that ends, while one list after the other is made: each list shows them as they were at one
/// moment, and the last one as they ended.
#[tokio::test(flavor = "multi_thread")]
async fn what_ends_while_the_list_is_made_is_in_it_or_in_the_next() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    load(&ws, &busy_day(|_| 0));
    ws.write().doc_mut(Docs::Tasks, "t2").expect("a task")["status"] = "working".into();
    ws.write().run_mut("r1").expect("its turn").status = "Working".into();
    let hub = Hub::new(Ports::default());
    let task = |list: &[Value]| list.iter().find(|row| row.text("id") == Some("r2-task")).cloned().expect("the task's row");
    let worker = {
        let ws = ws.clone();
        std::thread::spawn(move || {
            for at in 0..400 {
                let step = json!({"id": format!("s{at}"), "label": format!("Step {at}"), "status": "Done", "started": NOW + at});
                ws.write().run_mut("r1").expect("its turn").steps.push(serde_json::from_value(step).expect("a step"));
            }
            let mut state = ws.write();
            let run = state.run_mut("r1").expect("its turn");
            (run.status, run.finished) = ("Completed".into(), Some(NOW + 500));
            state.doc_mut(Docs::Tasks, "t2").expect("a task")["status"] = "done".into();
        })
    };
    let mut lists = 0;
    while !worker.is_finished() || lists == 0 {
        let row = task(&hub.child_work_list(&ws, &ws.read(), NOW));
        let steps = row.whole("steps").expect("how many");
        assert_eq!(row.at("latest").text("label").map(str::to_owned), (steps > 0).then(|| format!("Step {}", steps - 1)));
        assert_eq!(row.text("status") == Some("done"), row.whole("finished").is_some(), "{row}");
        lists += 1;
    }
    worker.join().expect("the turn");
    let row = task(&hub.child_work_list(&ws, &ws.read(), NOW));
    assert_eq!((row.text("status"), row.whole("steps"), row.at("latest").text("label")), (Some("done"), Some(400), Some("Step 399")), "after {lists} lists");
}

/// Ends a turn while the list is being made: the list asks for the tasks of MCP servers first.
struct EndsTheTurn(Mutex<Option<Arc<Turn>>>);

impl Board for EndsTheTurn {
    fn mcp_rows(&self, ws: &Workspace, _: &State) -> Vec<Value> {
        if let Some(turn) = self.0.lock().take() {
            let mut state = ws.write();
            let run = state.run_mut("r").expect("its turn");
            run.status = "Completed".into();
            run.extra.list_mut("calls")[0]["status"] = "done".into();
            assert!(ws.active.end(&mut state, &turn));
            let mut held = turn.state();
            held.live.speaker = None;
            held.intent.clear();
        }
        Vec::new()
    }
}

fn group_call(ws: &Arc<Workspace>) -> Arc<Turn> {
    load(
        ws,
        &json!({
            "settings": {},
            "bots": [{"id": "ada", "name": "Ada"}, {"id": "bob", "name": "Bob"}, {"id": "cy", "name": "Cy"}],
            "chats": [{"id": "c", "botId": "ada", "messages": []}, {"id": "other", "botId": "ada", "messages": []}],
            "runs": [{"id": "r", "chatId": "c", "botId": "ada", "status": "Working", "time": NOW - 1000,
                "calls": [{"id": "call", "botId": "bob", "status": "running", "started": NOW - 1000}]}],
        }),
    );
    let turn = Turn::new(ws, Begin { chat_id: "c".into(), run_id: "r".into(), bot_id: "ada".into(), ..Begin::default() });
    assert!(ws.active.begin(&mut ws.write(), &turn));
    {
        let mut held = turn.state();
        held.live.speaker = Some("bob".into());
        held.intent = "Bob work".into();
    }
    turn
}

/// The board ends the group turn before the list reaches the call. Only the next list should see the change.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_that_ends_while_the_list_is_made_reads_as_it_was() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    let turn = group_call(&ws);
    let hub = Hub::new(Ports { board: Arc::new(EndsTheTurn(Mutex::new(Some(turn)))), ..Ports::default() });
    let rows = hub.child_work_now(&ws, NOW);
    assert_eq!(rows[0].text("status"), Some("running"));
    assert_eq!(rows[0].text("intent"), Some("Bob work"));
    assert!(!ws.active.has("c"));
    let next = hub.child_work_now(&ws, NOW);
    assert_eq!(next[0].text("status"), Some("done"));
    assert!(!next[0].has("intent"));
}

/// The newer helper fills first. Pause while redacting either its intent or the group speaker's.
fn pause_at(ws: Arc<Workspace>, intent: &'static str) -> (mpsc::Sender<()>, thread::JoinHandle<Vec<Value>>) {
    ws.write().run_mut("r").unwrap().extra.list_mut("agents").push(json!({
        "id": "h", "status": "Working", "name": "Helper", "intent": "gate", "started": NOW - 800
    }));
    let (seen, reached) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let wait = Mutex::new(wait);
    let hub = Hub::new(Ports {
        scrub: Arc::new(move |text| {
            if text != intent {
                return text.to_owned();
            }
            seen.send(()).unwrap();
            wait.lock().recv_timeout(Duration::from_secs(8)).expect("resume the list");
            "[hidden]".into()
        }),
        ..Ports::default()
    });
    let listing = thread::spawn(move || hub.child_work_now(&ws, NOW));
    reached.recv_timeout(Duration::from_secs(8)).expect("redacting the intent");
    (resume, listing)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn speaker_changes_during_fill() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let turn = group_call(&ws);
    let (resume, listing) = pause_at(ws.clone(), "gate");
    ws.write().run_mut("r").unwrap().extra.list_mut("calls")[0]["status"] = "done".into();
    {
        let mut held = turn.state();
        held.live.speaker = Some("cy".into());
        held.intent.clear();
    }
    ws.write().run_mut("r").unwrap().extra.list_mut("calls").push(json!({"id": "cy1", "botId": "cy", "status": "running", "started": NOW - 600}));
    turn.state().intent = "Cy work".into();
    resume.send(()).unwrap();
    let rows = listing.join().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0].text("id"), rows[0].text("intent")), (Some("h"), Some("[hidden]")));
    assert_eq!((rows[1].text("workerBotId"), rows[1].text("intent")), (Some("bob"), Some("Bob work")));
}

/// A writer that holds the workspace needs the turn to commit an update. If the scrubber holds that turn, every chat waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn intent_scrub_does_not_hold_turn_behind_workspace_writer() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let turn = group_call(&ws);
    let (resume, listing) = pause_at(ws.clone(), "Bob work");
    let (held, taken) = mpsc::channel();
    let writer = ws.clone();
    let progress = thread::spawn(move || {
        let mut state = writer.write();
        held.send(()).unwrap();
        turn.commit_interim_in(&mut state);
    });
    taken.recv_timeout(Duration::from_secs(4)).expect("the interim writer holds the workspace");
    let (wrote, done) = mpsc::channel();
    let other = thread::spawn(move || {
        let start = Instant::now();
        ws.write().chat_mut("other").unwrap().title = Some("other changed".into());
        wrote.send(start.elapsed()).unwrap();
    });
    let before = done.recv_timeout(Duration::from_millis(700));
    resume.send(()).unwrap();
    let rows = listing.join().unwrap();
    progress.join().unwrap();
    other.join().unwrap();
    let took = before.expect("the other chat waited for the scrubber");
    eprintln!("the other chat wrote in {took:?} before the scrubber resumed");
    assert!(took < Duration::from_millis(250), "the write took {took:?}");
    assert_eq!((rows[1].text("workerBotId"), rows[1].text("intent")), (Some("bob"), Some("[hidden]")));
}

/// Ada's chat, where she gave Bob a task, with what is given laid over the task. `runs` are the turns he had on it.
fn handed(task: Value, runs: Vec<Value>) -> Value {
    let mut held = json!({"id": "t", "title": "Release 2", "botId": "bob", "chatId": "work"});
    held.as_object_mut().unwrap().extend(task.as_object().unwrap().clone());
    let mut all = vec![json!({"id": "asked", "chatId": "c", "botId": "ada", "status": "Completed", "time": NOW - 5 * HOUR, "finished": NOW - 5 * HOUR + 1000,
        "taskHandoffs": [{"id": "h", "taskId": "t", "botId": "bob", "started": NOW - 5 * HOUR}]})];
    all.extend(runs);
    json!({
        "settings": {},
        "bots": [{"id": "ada", "name": "Ada"}, {"id": "bob", "name": "Bob"}, {"id": "cy", "name": "Cy"}],
        "chats": [{"id": "c", "botId": "ada", "messages": []}, {"id": "work", "botId": "bob", "messages": []}, {"id": "look", "botId": "cy", "messages": []}],
        "runs": all,
        "tasks": [held, {"id": "first", "title": "Release 1", "status": "working"}, {"id": "second", "title": "Notes", "status": "ready"},
            {"id": "over", "title": "Old", "status": "done"}],
    })
}

/// A turn of Bob's on that task, by how many minutes ago it began and ended.
fn turn_on_task(id: &str, chat: &str, began: i64, ended: Option<i64>) -> Value {
    let minute = 60_000;
    let mut run = json!({"id": id, "chatId": chat, "taskId": "t", "botId": "bob", "status": if ended.is_some() { "Completed" } else { "Working" }, "time": NOW - began * minute,
        "steps": [{"id": format!("{id}-s"), "name": "shell", "label": "Run the checks", "status": "Done", "started": NOW - began * minute}]});
    if let Some(ended) = ended {
        run["finished"] = (NOW - ended * minute).into();
    }
    run
}

/// The task's row, and how many minutes its time says.
fn task_row(input: &Value) -> (Value, i64) {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    load(&ws, input);
    let row = Hub::new(Ports::default()).child_work_list(&ws, &ws.read(), NOW).into_iter().find(|row| row.text("id") == Some("h")).expect("its row");
    let minutes = (row.whole("finished").unwrap_or(NOW) - row.whole("started").expect("a start")) / 60_000;
    (row, minutes)
}

/// What a row says of a task: `(status, state, detail)`. The status is a word every app knows, and only work reads as work.
fn said_of(row: &Value) -> (Option<&str>, Option<&str>, Option<&str>) {
    (row.text("status"), row.text("state"), row.text("detail"))
}

#[test]
fn a_task_says_what_is_true_and_counts_only_the_time_its_bot_worked() {
    let once = || vec![turn_on_task("r1", "work", 290, Some(280))];

    // It works: an earlier turn of ten minutes, and five minutes of this one.
    let working = [once(), vec![turn_on_task("r2", "work", 5, None)]].concat();
    let (row, minutes) = task_row(&handed(json!({"status": "working", "runId": "r2"}), working.clone()));
    assert_eq!((said_of(&row), minutes, row.whole("finished")), ((Some("running"), None, None), 15, None), "{row}");

    // Its bot is done and another bot looks at it, which is no work on the task.
    let review = [once(), vec![turn_on_task("r2", "look", 200, None)]].concat();
    let (row, minutes) = task_row(&handed(json!({"status": "review", "runId": "r1", "reviewChatId": "look", "reviewerBotId": "cy"}), review));
    assert_eq!((said_of(&row), minutes), ((Some("done"), Some("review"), Some("Waiting for review")), 10), "{row}");

    // It waits for others and never began. What is done, or gone, isn't waited for.
    let (row, minutes) = task_row(&handed(json!({"status": "ready", "dependsOn": ["over", "first", "gone"]}), vec![]));
    assert_eq!((said_of(&row), minutes), ((Some("stopped"), Some("held"), Some("Waiting for \u{201c}Release 1\u{201d}")), 0), "{row}");
    assert_eq!(row.whole("steps"), Some(0));
    let (row, _) = task_row(&handed(json!({"status": "ready", "dependsOn": ["first", "second"]}), vec![]));
    assert_eq!(row.text("detail"), Some("Waiting for \u{201c}Release 1\u{201d} and 1 more"));

    // It waits for its bot: for the first time, or because it was sent back.
    let (row, minutes) = task_row(&handed(json!({"status": "ready", "dependsOn": ["over"]}), vec![]));
    assert_eq!((said_of(&row), minutes), ((Some("stopped"), Some("queued"), Some("Waiting for its bot")), 0), "{row}");
    let (row, minutes) = task_row(&handed(json!({"status": "ready", "runId": "r1"}), once()));
    assert_eq!((said_of(&row), minutes), ((Some("stopped"), Some("queued"), Some("Sent back, waiting for its bot")), 10), "{row}");

    // It ended.
    let (row, minutes) = task_row(&handed(json!({"status": "done", "runId": "r1", "result": "Out."}), once()));
    assert_eq!((said_of(&row), minutes), ((Some("done"), None, None), 10), "{row}");
    let (row, minutes) = task_row(&handed(json!({"status": "blocked", "runId": "r1", "problem": "No key."}), once()));
    assert_eq!((said_of(&row), minutes), ((Some("failed"), None, Some("No key.")), 10), "{row}");
}

#[test]
fn a_task_says_the_step_it_is_at() {
    let mut run = turn_on_task("r1", "work", 5, None);
    run["todos"] = json!([{"id": "1", "title": "Fix the list", "status": "done"}, {"id": "2", "title": "Rehearsing the release", "status": "in_progress"},
        {"id": "3", "title": "Ship", "status": "pending"}]);
    let (row, _) = task_row(&handed(json!({"status": "working", "runId": "r1"}), vec![run.clone()]));
    assert_eq!((row.text("label"), row.text("now")), (Some("Release 2"), Some("Rehearsing the release")), "{row}");
    // Without a plan it is the tool that runs. A task that nobody works on is at no step.
    run["todos"] = json!([]);
    run["steps"][0]["status"] = "Running".into();
    let (row, _) = task_row(&handed(json!({"status": "working", "runId": "r1"}), vec![run]));
    assert_eq!(row.text("now"), Some("Run the checks"), "{row}");
    let (row, _) = task_row(&handed(json!({"status": "review", "runId": "r1", "reviewerBotId": "cy"}), vec![turn_on_task("r1", "work", 9, Some(8))]));
    assert!(!row.has("now"), "{row}");
}

/// The chat's commands in the background, beside its other work: in the same list, in the same states.
#[test]
fn a_command_in_the_background_has_a_row_for_as_long_as_it_runs() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    let day = 24 * HOUR;
    let job = |id: &str, status: &str, more: Value| {
        let mut job =
            json!({"id": id, "session": "c", "label": format!("Start {id}"), "command": format!("npm run {id}"), "status": status, "started": NOW - 3 * day});
        job.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        job
    };
    load(
        &ws,
        &json!({
            "settings": {}, "bots": [{"id": "ada", "name": "Ada"}], "chats": [{"id": "c", "botId": "ada", "messages": []}], "tasks": [],
            "runs": [{"id": "r", "chatId": "c", "botId": "ada", "status": "Completed", "time": NOW - 3 * day, "finished": NOW - 3 * day + 1000,
                "steps": [{"id": "serve", "name": "shell", "label": "Start serve", "status": "Done", "started": NOW - 3 * day, "output": "Listening on 3000"}],
                "backgroundJobs": [job("serve", "Running", json!({})), job("old", "Done", json!({"finished": NOW - 2 * day}))]},
                {"id": "r2", "chatId": "c", "botId": "ada", "status": "Completed", "time": NOW - HOUR, "finished": NOW - HOUR + 1000,
                "backgroundJobs": [job("test", "Failed", json!({"finished": NOW - 1000, "detail": "Ended with exit code 1."})),
                    job("build", "Done", json!({"finished": NOW - 2000})), job("watch", "Stopped", json!({"finished": NOW - 3000, "detail": "Stopped by you"}))]}],
        }),
    );
    let hub = Hub::new(Ports::default());
    let list = hub.child_work_list(&ws, &ws.read(), NOW);
    let said: Vec<_> = list.iter().map(|row| (row.text("id").unwrap(), row.text("status").unwrap(), row.text("detail"), row.truthy("stoppable"))).collect();
    // One that runs stays however old it is, also with its turn long over. The others go after a day.
    assert_eq!(
        said,
        [
            ("serve", "running", None, true),
            ("test", "failed", Some("Ended with exit code 1."), false),
            ("build", "done", None, false),
            ("watch", "stopped", Some("Stopped by you"), false)
        ]
    );
    let row = &list[0];
    assert_eq!(
        (row.text("kind"), row.text("label"), row.text("intent"), row.has("finished")),
        (Some("command"), Some("Start serve"), Some("npm run serve"), false)
    );
    let detail = hub.child_work_detail(&ws, &ws.read(), "c", "serve");
    assert_eq!((detail.text("prompt"), detail.text("result")), (Some("npm run serve"), Some("Listening on 3000")));
}

/// A restart takes every subagent along. None of them may read as work under way after it.
#[tokio::test(flavor = "multi_thread")]
async fn a_subagent_that_a_restart_cut_off_is_told_as_failed() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    let now = bk_base::now_ms();
    let agent = json!({"id": "a", "childWork": true, "name": "Reader", "status": "Running", "stoppable": true, "started": now - HOUR});
    load(
        &ws,
        &json!({"settings": {}, "bots": [{"id": "ada", "name": "Ada"}], "chats": [{"id": "c", "botId": "ada", "messages": []}], "tasks": [],
            "runs": [{"id": "r", "chatId": "c", "botId": "ada", "status": "Completed", "time": now - HOUR, "finished": now - HOUR + 1000, "agents": [agent]}]}),
    );
    let hub = Hub::new(Ports::default());
    hub.recover_children(&ws);
    let list = hub.child_work_list(&ws, &ws.read(), bk_base::now_ms());
    assert_eq!(said_of(&list[0]), (Some("failed"), None, Some("Interrupted when Botkins restarted.")), "{}", list[0]);
    assert!(!list[0].truthy("stoppable"));
}
