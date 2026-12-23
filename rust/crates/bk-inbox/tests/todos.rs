//! The person's to-dos in the Inbox, as `desktop/test/inbox-todos.test.mjs` tests them: a private list that
//! survives a restart, one task per assignment however often the call is retried, and shared titles that only
//! the right bot reads.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use bk_core::{Headless, Opening, Workspace};
use bk_inbox::todos::{TaskMaker, Todos};
use bk_state::{Bot, State};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Maker {
    made: AtomicUsize,
    fail: std::sync::atomic::AtomicBool,
}

impl TaskMaker for Maker {
    fn make(&self, _state: &mut State, _title: &str, _bot: &str) -> Result<String> {
        if self.fail.load(Ordering::SeqCst) {
            return Err(Error::new("Couldn’t save."));
        }
        Ok(format!("task-{}", self.made.fetch_add(1, Ordering::SeqCst) + 1))
    }
}

fn open(dir: &std::path::Path) -> Arc<Workspace> {
    let ws = Workspace::open(Opening {
        dir: dir.to_path_buf(),
        version: "1".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    if ws.read().bot("pip").is_none() {
        let mut state = ws.write();
        for (id, name) in [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
        }
    }
    ws
}

/// Ends the workspace as the host does: what was changed is in the database before it is opened again.
fn close(ws: Arc<Workspace>) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    runtime.block_on(ws.store().stop()).expect("saved");
}

fn draft(id: &str, patch: Value) -> Value {
    let mut base = json!({"op": "save", "id": id, "revision": 0, "title": "Private draft", "sharedWith": [], "remindAt": null});
    for (key, value) in patch.as_object().into_iter().flatten() {
        base[key.as_str()] = value.clone();
    }
    base
}

const A: &str = "11111111-1111-4111-8111-111111111111";
const B: &str = "22222222-2222-4222-8222-222222222222";

fn items(answer: &Value) -> Vec<Value> {
    answer.list("items").to_vec()
}

#[test]
fn a_private_list_survives_a_restart_and_is_not_another_persons() {
    let dir = tempfile::tempdir().expect("a folder");
    let maker = Arc::new(Maker::default());
    let todos = Todos::new(maker);
    let ws = open(dir.path());
    let saved = items(&todos.call(&ws, &draft(A, json!({})), "owner").expect("saved"));
    assert_eq!(saved, vec![json!({"id": A, "title": "Private draft", "sharedWith": [], "remindAt": null, "revision": 1, "done": false})]);
    close(ws);
    let ws = open(dir.path());
    assert_eq!(items(&todos.call(&ws, &json!({"op": "list"}), "owner").expect("listed")), saved);
    // A person with no role has no list at all.
    assert!(todos.call(&ws, &json!({"op": "list"}), "m_one").is_err());
    assert!(todos.call(&ws, &json!({"op": "complete", "id": A, "revision": 1, "done": true}), "m_one").is_err());
    let done = items(&todos.call(&ws, &json!({"op": "complete", "id": A, "revision": 1, "done": true}), "owner").expect("completed"));
    assert_eq!(done[0].at("done"), &Value::Bool(true));
    let stale = todos.call(&ws, &draft(A, json!({"revision": 1, "title": "Stale"})), "owner").expect_err("a stale edit");
    assert!(stale.to_string().contains("changed"), "{stale}");
    let again = items(&todos.call(&ws, &json!({"op": "complete", "id": A, "revision": 2, "done": false}), "owner").expect("reopened"));
    assert_eq!(again[0].at("done"), &Value::Bool(false));
}

#[test]
fn only_an_assignment_makes_a_task_once_across_retries() {
    let dir = tempfile::tempdir().expect("a folder");
    let maker = Arc::new(Maker::default());
    let todos = Todos::new(maker.clone());
    let ws = open(dir.path());
    let shared = draft(A, json!({"sharedWith": ["pip", "scout"]}));
    let row = items(&todos.call(&ws, &shared, "owner").expect("saved")).remove(0);
    assert_eq!(maker.made.load(Ordering::SeqCst), 0);
    let assign = draft(A, json!({"revision": row.at("revision"), "sharedWith": [], "assignTo": "patch"}));
    let assigned = items(&todos.call(&ws, &assign, "owner").expect("assigned")).remove(0);
    assert_eq!(assigned.text("taskId"), Some("task-1"));
    close(ws);
    let ws = open(dir.path());
    // A reply that was lost: the same call again answers the same, and makes no second task.
    let replay = items(&todos.call(&ws, &assign, "owner").expect("replayed")).remove(0);
    assert_eq!(replay, assigned);
    assert_eq!(maker.made.load(Ordering::SeqCst), 1);
    // The same fields without the assignment are a different edit.
    let mut plain = assign.clone();
    plain.as_object_mut().expect("an object").remove("assignTo");
    assert!(todos.call(&ws, &plain, "owner").expect_err("changed").to_string().contains("changed"));
    let other = draft(A, json!({"revision": assigned.at("revision"), "sharedWith": [], "assignTo": "scout"}));
    assert!(todos.call(&ws, &other, "owner").is_err());
    assert_eq!(maker.made.load(Ordering::SeqCst), 1);
}

#[test]
fn a_failed_task_leaves_no_row_and_a_bot_that_does_not_exist_is_refused() {
    let dir = tempfile::tempdir().expect("a folder");
    let maker = Arc::new(Maker::default());
    let todos = Todos::new(maker.clone());
    let ws = open(dir.path());
    maker.fail.store(true, Ordering::SeqCst);
    assert!(todos.call(&ws, &draft(B, json!({"assignTo": "pip"})), "owner").is_err());
    assert!(items(&todos.call(&ws, &json!({"op": "list"}), "owner").expect("listed")).is_empty());
    maker.fail.store(false, Ordering::SeqCst);
    let refused = todos.call(&ws, &draft(B, json!({"sharedWith": ["nobody"]})), "owner").expect_err("an unknown bot");
    assert_eq!(refused.to_string(), "Choose available bots on this computer.");
    let invalid = todos.call(&ws, &json!({"op": "save", "id": "x"}), "owner").expect_err("an invalid request");
    assert_eq!(invalid.to_string(), "Invalid to-do. Check the title and access choices.");
}

#[test]
fn reminders_come_due_once_and_are_set_back_when_the_save_fails() {
    let dir = tempfile::tempdir().expect("a folder");
    let todos = Todos::new(Arc::new(Maker::default()));
    let ws = open(dir.path());
    let due = now_ms() + 60_000;
    todos.call(&ws, &draft(A, json!({"remindAt": due})), "owner").expect("a first reminder");
    todos.call(&ws, &draft(B, json!({"remindAt": due + 5})), "owner").expect("a second reminder");
    assert_eq!(todos.next_due(&ws.read()), Some(due));
    assert!(todos.stage_due(&ws, due - 1).is_none());
    let undo = todos.stage_due(&ws, due).expect("one comes due");
    assert_eq!(todos.next_due(&ws.read()), Some(due + 5));
    assert!(todos.stage_due(&ws, due).is_none());
    undo();
    assert_eq!(todos.next_due(&ws.read()), Some(due));
    // A reminder in the past cannot be set, and a done to-do has none.
    let past = todos.call(&ws, &draft("33333333-3333-4333-8333-333333333333", json!({"remindAt": 5})), "owner").expect_err("a past time");
    assert_eq!(past.to_string(), "Choose a future reminder or turn reminders off for this to-do.");
    let rows = items(&todos.call(&ws, &json!({"op": "list"}), "owner").expect("listed"));
    let first = rows.iter().find(|row| row.text("id") == Some(A)).expect("the row").clone();
    todos.call(&ws, &json!({"op": "complete", "id": A, "revision": first.at("revision"), "done": true}), "owner").expect("done");
    assert_eq!(todos.next_due(&ws.read()), Some(due + 5));
}
