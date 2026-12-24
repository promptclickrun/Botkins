//! The list of children and what opening one shows, held to what `child-work.mjs` says of the same
//! state (tests/golden/child_work.json, made by tests/generate.mjs).

mod common;

use std::collections::HashSet;

use bk_base::{Json, Value, json};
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
