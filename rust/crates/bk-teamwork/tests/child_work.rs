//! The list of children and what opening one shows, held to what `child-work.mjs` says of the same
//! state (tests/golden/child_work.json, made by tests/generate.mjs).

mod common;

use std::collections::HashSet;

use bk_base::{Json, JsonMut, Value, json};
use bk_state::Docs;
use bk_teamwork::{Hub, port::Ports};

use common::{golden, load, norm, workspace};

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
        assert_eq!(list, norm(case.at("list")), "the rows of: {name}");
        for opened in case.list("details") {
            let detail = hub.child_work_detail(&ws, &state, opened.text("chatId").unwrap_or_default(), opened.text("id").unwrap_or_default());
            assert_eq!(norm(&detail), norm(opened.at("detail")), "opening {} of: {name}", opened.text("id").unwrap_or_default());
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
