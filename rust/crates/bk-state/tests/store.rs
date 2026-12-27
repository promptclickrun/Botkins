//! The store against the JavaScript host's own, in both directions, and what it writes and when.

use std::{
    collections::HashSet,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Json, Map, Value, json};
use bk_state::{Bot, Chat, Doc, Docs, Message, Options, Run, State, Step, Store};

/// Node with its own SQLite. Tests that need it say so and pass when it isn't there.
fn node(arguments: &[&str]) -> Option<Vec<u8>> {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/javascript.mjs");
    let program = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    let out = Command::new(&program).arg("--no-warnings").arg(script).args(arguments).output().ok()?;
    if !out.status.success() {
        let problem = String::from_utf8_lossy(&out.stderr);
        assert!(problem.contains("node:sqlite"), "{problem}");
        eprintln!("skipped: {program} has no node:sqlite");
        return None;
    }
    Some(out.stdout)
}

fn javascript_workspace(folder: &Path) -> Option<Value> {
    let state = folder.join("state.json");
    node(&["write", folder.to_str().unwrap(), state.to_str().unwrap()])?;
    Some(serde_json::from_slice(&std::fs::read(state).unwrap()).unwrap())
}

/// The state as the JavaScript host has it.
fn whole(state: &State) -> Value {
    let mut all: Map = state.keys().iter().map(|(key, value)| (key.to_owned(), value.clone())).collect();
    all.insert("bots".into(), serde_json::to_value(state.bots()).unwrap());
    all.insert("chats".into(), state.chats().iter().map(Chat::whole).collect());
    all.insert("runs".into(), state.runs().iter().map(Run::whole).collect());
    for docs in Docs::ALL {
        all.insert(docs.key().into(), state.docs(docs).to_vec().into());
    }
    Value::Object(all)
}

/// Without what is the same to the app: a step list that isn't there or is empty.
fn tidy(mut state: Value) -> Value {
    for run in state["runs"].as_array_mut().unwrap() {
        if run.list("steps").is_empty() {
            run.as_object_mut().unwrap().shift_remove("steps");
        }
    }
    state
}

fn open(folder: &Path) -> Arc<Store> {
    Store::open(folder, Options::default()).unwrap()
}

#[tokio::test]
async fn a_workspace_of_the_javascript_host_opens_whole_and_is_not_written_again() {
    let folder = tempfile::tempdir().unwrap();
    let Some(expected) = javascript_workspace(folder.path()) else { return };
    let store = open(folder.path());
    let state = tidy(whole(&store.read()));
    for (key, value) in tidy(expected).as_object().unwrap() {
        assert_eq!(state.at(key), value, "{key}");
    }
    let (main, run) = ("chat-1", "run-1");
    {
        let state = store.read();
        assert_eq!(state.chat(main).unwrap().messages.len(), 26);
        assert_eq!(state.run(run).unwrap().steps.iter().map(|step| step.id.as_str()).collect::<Vec<_>>(), ["step-a", "step-b", "step-a"]);
        assert_eq!(state.chat("group").unwrap().bots().collect::<Vec<_>>(), ["bot-1", "bot-2"]);
    }
    // Taken to be changed, and left as it was: nothing differs, so nothing is written.
    let data_version = |store: &Store| -> i64 { store.with(|connection| connection.query_row("PRAGMA data_version", [], |row| row.get(0))).unwrap() };
    let version = data_version(&store);
    {
        let mut state = store.write();
        for id in ["chat-1", "chat-2", "group"] {
            state.chat_mut(id).unwrap();
        }
        state.run_mut(run).unwrap();
        state.bots_mut();
        state.settings_mut();
        for docs in Docs::ALL {
            state.docs_mut(docs);
        }
    }
    store.flush().await.unwrap();
    assert_eq!(data_version(&store), version, "the writer wrote nothing");
    store.stop().await.unwrap();
}

#[tokio::test]
async fn the_javascript_host_reads_what_is_written_here() {
    let folder = tempfile::tempdir().unwrap();
    if javascript_workspace(folder.path()).is_none() {
        return;
    }
    let store = open(folder.path());
    {
        let mut state = store.write();
        let chat = state.chat_mut("chat-1").unwrap();
        chat.messages.push(Message { run_id: Some("run-3".into()), ..Message::new("user", "A PineApple", 1_797_885_720_000) });
        chat.messages.get_mut(2).unwrap().extra.insert("quote".into(), json!("edited"));
        chat.extra.shift_remove("planning");
        chat.unread = Some(true);
        state.add_chat(Chat { id: "newest".into(), bot_id: "bot-1".into(), title: Some("Newest".into()), time: 9, ..Chat::default() });
        state.remove_chat("group");
        let mut run = Run { id: "run-3".into(), chat_id: "chat-1".into(), time: 1_797_885_720_000, status: "Working".into(), ..Run::default() };
        run.steps.push(Step { id: "s".into(), name: Some("shell".into()), input: Some("in".into()), ..Step::default() });
        state.add_run(run);
        state.run_mut("run-1").unwrap().steps.get_mut(1).unwrap().status = Some("Done".into());
        state.docs_mut(Docs::Tasks).push(json!({"id": "t1", "botId": "bot-1", "status": "later", "createdAt": 3}));
        state.docs_mut(Docs::WorkflowRuns).insert(0, json!({"id": "wr3", "workflowId": "wf", "status": "Working", "startedAt": 12}));
        state.docs_mut(Docs::Panels).clear();
        state.chat_mut("chat-2").unwrap().schedules.as_mut().unwrap().remove(1);
        state.bots_mut().swap(0, 1);
        *state.key_mut("fresh") = json!([1]);
        state.remove_key("sections");
    }
    // A second change of the same rows, in a batch of its own.
    {
        let mut state = store.write();
        let run = state.run_mut("run-3").unwrap();
        run.steps.last_mut().unwrap().output = Some("out".into());
        run.steps.push(Step { id: "s2".into(), ..Step::default() });
        state.chat_mut("chat-1").unwrap().messages.truncate(26);
        state.chat_mut("chat-1").unwrap().messages.push(Message::new("assistant", "pineapple juice", 2));
    }
    let expected = tidy(whole(&store.read()));
    store.stop().await.unwrap();
    let read: Value = serde_json::from_slice(&node(&["read", folder.path().to_str().unwrap()]).unwrap()).unwrap();
    let state = tidy(read["state"].clone());
    for (key, value) in expected.as_object().unwrap() {
        assert_eq!(state.at(key), value, "{key}");
    }
    assert!(!state.has("sections") && state.list("panels").is_empty() && state.has("panels"));
    assert_eq!(read["found"], json!([{"chatId": "chat-1", "seq": 0}]));
    assert_eq!(read["added"], json!([{"chatId": "chat-1", "seq": 26}]), "the search index follows an edit and a removal");
    assert_eq!(read["orders"]["runs"], json!([["run-3", -1], ["run-2", 0], ["run-1", 1]]), "a run in front leaves the others' rows alone");
    assert_eq!(read["orders"]["workflow_runs"], json!([["wr3", 0], ["wr2", 1], ["wr1", 2]]));
    assert_eq!(read["orders"]["chats"], json!([["newest", -1], ["chat-2", 0], ["chat-1", 1]]));
}

#[tokio::test]
async fn changes_are_told_once_and_only_when_something_differs() {
    let folder = tempfile::tempdir().unwrap();
    let told = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let hear = told.clone();
    let options = Options { changed: Some(Arc::new(move |changes| hear.lock().push(changes.clone()))), ..Options::default() };
    let store = Store::open(folder.path(), options).unwrap();
    store.write().add_chat(Chat { id: "a".into(), ..Chat::default() });
    store.write().chat_mut("a").unwrap();
    store.write().chat_mut("a").unwrap().messages.push(Message::new("user", "hi", 1));
    *store.write().key_mut("x") = json!(1);
    *store.write().key_mut("x") = json!(1);
    let told = told.lock();
    assert_eq!(told.len(), 3);
    assert!(told[0].chat_list && told[0].touches("chats") && !told[0].touches("runs"));
    assert!(!told[1].chat_list && told[1].chats.contains("a"));
    assert!(told[2].touches("x") && !told[2].touches("chats"));
}

#[tokio::test]
async fn long_histories_stay_on_disk_until_they_are_read() {
    let folder = tempfile::tempdir().unwrap();
    {
        let store = open(folder.path());
        let mut state = store.write();
        let mut chat = Chat { id: "a".into(), ..Chat::default() };
        chat.messages = (0..1000).map(|at| Message::new("user", format!("message {at}"), at)).collect::<Vec<_>>().into();
        state.add_chat(chat);
        let mut run = Run { id: "r".into(), chat_id: "a".into(), status: "Completed".into(), ..Run::default() };
        run.steps = (0..50).map(|at| Step { id: format!("s{at}"), output: Some("x".repeat(5000)), ..Step::default() }).collect::<Vec<_>>().into();
        state.add_run(run);
        drop(state);
        store.stop().await.unwrap();
    }
    let store = open(folder.path());
    {
        let state = store.read();
        let chat = state.chat("a").unwrap();
        assert_eq!((chat.messages.len(), chat.messages.in_memory(), chat.messages.last().unwrap().words()), (1000, 6, "message 999"));
        assert_eq!((state.run("r").unwrap().steps.len(), state.run("r").unwrap().steps.in_memory()), (50, 0));
        assert_eq!(chat.messages.read_window(3, 4)[0].words(), "message 3");
    }
    let idle = || tokio::time::timeout(std::time::Duration::from_millis(20), store.history_retained());
    assert!(idle().await.is_err(), "a transient read must not start a timer");
    {
        let state = store.read();
        let chat = state.chat("a").unwrap();
        assert_eq!((chat.messages.get(3).unwrap().words(), chat.messages.in_memory()), ("message 3", 134), "one page of the earlier ones");
    }
    assert!(idle().await.is_ok());
    store.write().chat_mut("a").unwrap().messages.push(Message::new("user", "one more", 1));
    assert!(idle().await.is_ok(), "a change of such a chat is a reason too");
    assert!(store.rest(&HashSet::from(["a".to_owned()])));
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 135, "a chat in use keeps everything");
    assert!(idle().await.is_err(), "and is not looked at again while nothing happens");
    store.look_again();
    assert!(idle().await.is_ok(), "until somebody says it may have gone out of use");
    store.rest(&HashSet::new());
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 135, "so does one whose last change isn't saved yet");
    assert!(idle().await.is_ok(), "which is looked at again by itself");
    store.flush().await.unwrap();
    assert!(!store.rest(&HashSet::new()));
    assert!(idle().await.is_err(), "no stale wake after releasing the last page");
    assert!(store.read().run("r").unwrap().steps.get(42).is_some());
    assert!(idle().await.is_ok(), "loading step detail also wakes the store");
    assert!(store.rest_except(|id| id == "a"));
    assert_eq!(store.read().run("r").unwrap().steps.in_memory(), 50);
    assert!(!store.rest(&HashSet::new()));
    assert_eq!(store.read().run("r").unwrap().steps.in_memory(), 0);
    assert!(idle().await.is_err());
    store.look_again();
    assert!(idle().await.is_err(), "there is nothing to let go of");
    let state = store.read();
    let messages = &state.chat("a").unwrap().messages;
    assert_eq!(
        (messages.in_memory(), messages.len(), messages.get(1000).unwrap().words(), messages.get(500).unwrap().words()),
        (6, 1001, "one more", "message 500")
    );
}

/// A search, or the sum of what is stored, takes seconds on a large workspace. A bot's tool settings are looked up while the state is
/// held, so everyone would wait for them.
#[tokio::test]
async fn a_table_is_read_while_somebody_goes_through_the_whole_database() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    let (begun, begins) = std::sync::mpsc::channel();
    let (end, ends) = std::sync::mpsc::channel::<()>();
    let long = {
        let store = store.clone();
        std::thread::spawn(move || {
            store.with_long(|_| {
                begun.send(()).unwrap();
                let _ = ends.recv();
                Ok(())
            })
        })
    };
    begins.recv().unwrap();
    let (said, says) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _state = store.read();
        said.send(store.query("SELECT 1", &[]).unwrap()).unwrap();
    });
    let first = says.recv_timeout(std::time::Duration::from_secs(5));
    end.send(()).unwrap();
    long.join().unwrap().unwrap();
    reader.join().unwrap();
    assert_eq!(first, Ok(vec![vec![json!(1)]]), "it waited for the other work, and everyone for it");
}

/// A history is read back while the state is held too, and that waits for nobody either.
#[tokio::test]
async fn a_history_is_read_back_while_somebody_works_on_the_tables() {
    let folder = tempfile::tempdir().unwrap();
    {
        let store = open(folder.path());
        let mut chat = Chat { id: "a".into(), ..Chat::default() };
        chat.messages = (0..200).map(|at| Message::new("user", format!("message {at}"), at)).collect::<Vec<_>>().into();
        store.write().add_chat(chat);
        store.stop().await.unwrap();
    }
    let store = open(folder.path());
    let (begun, begins) = std::sync::mpsc::channel();
    let (end, ends) = std::sync::mpsc::channel::<()>();
    let long = {
        let store = store.clone();
        std::thread::spawn(move || {
            store.with(|_| {
                begun.send(()).unwrap();
                let _ = ends.recv();
                Ok(())
            })
        })
    };
    begins.recv().unwrap();
    let (said, says) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || said.send(store.read().chat("a").unwrap().messages.get(3).unwrap().words().to_owned()).unwrap());
    let first = says.recv_timeout(std::time::Duration::from_secs(5));
    end.send(()).unwrap();
    long.join().unwrap().unwrap();
    reader.join().unwrap();
    assert_eq!(first.as_deref(), Ok("message 3"), "it waited for the other work, and everyone for it");
}

/// The sum of what is stored takes a minute on a large workspace, and a bot that searches meanwhile isn't kept waiting for it.
#[tokio::test]
async fn messages_are_searched_while_somebody_goes_through_the_whole_database() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    let mut chat = Chat { id: "a".into(), ..Chat::default() };
    chat.messages.push(Message::new("user", "the launch codes are tea", 1));
    store.write().add_chat(chat);
    store.flush().await.unwrap();
    let (begun, begins) = std::sync::mpsc::channel();
    let (end, ends) = std::sync::mpsc::channel::<()>();
    let long = {
        let store = store.clone();
        std::thread::spawn(move || {
            store.with_long(|_| {
                begun.send(()).unwrap();
                let _ = ends.recv();
                Ok(())
            })
        })
    };
    begins.recv().unwrap();
    let (said, says) = std::sync::mpsc::channel();
    let searches = std::thread::spawn(move || said.send(store.search_messages(&["launch"], None)).unwrap());
    let first = says.recv_timeout(std::time::Duration::from_secs(5));
    end.send(()).unwrap();
    long.join().unwrap().unwrap();
    searches.join().unwrap();
    assert_eq!(first, Ok(Some(vec![("a".to_owned(), 0)])), "it waited for the other work");
}

/// A few threads answer everything: one that waits for a search is missing for everybody.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn what_takes_long_is_refused_on_a_thread_that_answers_and_by_who_has_the_state() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    let count = |store: &Store| store.query_long("SELECT 1", &[]).map(|rows| rows.len());
    let here = store.clone();
    assert!(tokio::spawn(async move { count(&here) }).await.is_err(), "a thread that answers waited");
    let here = store.clone();
    assert!(tokio::spawn(async move { here.search_messages(&["words"], None) }).await.is_err(), "a thread that answers searched");
    let here = store.clone();
    let held = tokio::task::spawn_blocking(move || {
        let _state = here.read();
        count(&here)
    });
    assert!(held.await.is_err(), "everyone waited for it");
    let here = store.clone();
    assert_eq!(tokio::task::spawn_blocking(move || count(&here)).await.unwrap().unwrap(), 1);
    assert_eq!(std::thread::spawn(move || count(&store)).join().unwrap().unwrap(), 1);
}

#[tokio::test]
async fn a_history_of_a_hundred_thousand_messages_is_left_on_disk_by_work_at_its_end() {
    let folder = tempfile::tempdir().unwrap();
    {
        let store = open(folder.path());
        store.write().add_chat(Chat { id: "a".into(), ..Chat::default() });
        let messages = (0..100_000).map(|at| Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("message {at}"), at));
        for message in messages {
            store.write().chat_mut("a").unwrap().messages.push(message);
        }
        store.stop().await.unwrap();
    }
    let store = open(folder.path());
    let begun = std::time::Instant::now();
    for turn in 0..200 {
        let mut state = store.write();
        let chat = state.chat_mut("a").unwrap();
        chat.messages.push(Message { run_id: Some(format!("r{turn}")), ..Message::new("user", "more", 100_000 + turn) });
        // What a turn does with a chat: finds its message, looks for the last reply, takes a copy.
        assert!(chat.messages.iter().rposition(|message| message.run_id.as_deref() == Some(&format!("r{turn}"))).is_some());
        assert!(chat.messages.iter().rev().any(|message| message.role == "assistant"));
        let copy = chat.clone();
        chat.messages.push(Message::new("assistant", "", 100_000 + turn));
        chat.messages.last_mut().unwrap().text = Some("said".into());
        assert_eq!(copy.messages.len() + 1, chat.messages.len());
    }
    let took = begun.elapsed();
    let state = store.read();
    let messages = &state.chat("a").unwrap().messages;
    assert_eq!((messages.len(), messages.in_memory()), (100_400, 406), "nothing of the history was read");
    assert!(took < std::time::Duration::from_millis(500), "{took:?} for 200 turns");
    // Reading all of it is done on a copy, with the state let go.
    let copy = messages.clone();
    drop(state);
    let reading = std::thread::spawn(move || copy.iter().map(|message| message.words().len()).sum::<usize>());
    store.write().chat_mut("a").unwrap().title = Some("Changed meanwhile".into());
    assert!(reading.join().unwrap() > 1_000_000);
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 406);
}

#[tokio::test]
async fn steps_that_move_are_kept_in_their_new_places() {
    let folder = tempfile::tempdir().unwrap();
    let step = |id: &str| Step { id: id.into(), ..Step::default() };
    let store = open(folder.path());
    let mut run = Run { id: "r".into(), ..Run::default() };
    for id in ["a", "b", "c", "d"] {
        run.steps.push(step(id));
    }
    store.write().add_run(run);
    store.flush().await.unwrap();
    store.write().run_mut("r").unwrap().steps.remove(1);
    store.flush().await.unwrap();
    store.write().run_mut("r").unwrap().steps.insert(2, step("e"));
    store.write().run_mut("r").unwrap().steps.remove(0);
    store.stop().await.unwrap();
    let store = open(folder.path());
    assert_eq!(store.read().run("r").unwrap().steps.iter().map(|step| step.id.clone()).collect::<Vec<_>>(), ["c", "e", "d"]);
}

#[tokio::test]
async fn secrets_are_taken_out_of_steps_before_they_are_kept() {
    let folder = tempfile::tempdir().unwrap();
    let options = Options { scrub: Some(Arc::new(|text: &str| text.contains("s3cret").then(|| text.replace("s3cret", "[hidden]")))), ..Options::default() };
    let store = Store::open(folder.path(), options).unwrap();
    let mut run = Run { id: "r".into(), chat_id: "a".into(), ..Run::default() };
    run.steps.push(Step { id: "s".into(), label: Some("use s3cret".into()), input: Some("s3cret".into()), output: Some("plain".into()), ..Step::default() });
    store.write().add_run(run);
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    let step = state.run("r").unwrap().steps.first().unwrap();
    assert_eq!((step.label.as_deref(), step.input.as_deref(), step.output.as_deref()), (Some("use [hidden]"), Some("[hidden]"), Some("plain")));
}

/// The thread that writes cleans the steps: a scrubber that breaks must not stop it, or let words through as they came.
#[tokio::test]
async fn a_scrubber_that_breaks_costs_a_step_its_words_and_nothing_else() {
    let folder = tempfile::tempdir().unwrap();
    let options = Options { scrub: Some(Arc::new(|text: &str| (text == "s3cret").then(|| panic!("broken")))), ..Options::default() };
    let store = Store::open(folder.path(), options).unwrap();
    let mut run = Run { id: "r".into(), chat_id: "a".into(), ..Run::default() };
    run.steps.push(Step { id: "s".into(), label: Some("plain".into()), output: Some("s3cret".into()), ..Step::default() });
    store.write().add_run(run);
    store.flush().await.unwrap();
    store.write().add_chat(Chat { id: "later".into(), ..Chat::default() });
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    let step = state.run("r").unwrap().steps.first().unwrap();
    assert_eq!((step.label.as_deref(), step.output.as_deref()), (Some(""), Some("")));
    assert!(state.chat("later").is_some());
}

#[tokio::test]
async fn what_was_answered_is_on_disk_and_a_busy_disk_holds_nobody_up() {
    let folder = tempfile::tempdir().unwrap();
    let store = Store::open(folder.path(), Options::default()).unwrap();
    store.flush().await.unwrap();
    let other = rusqlite::Connection::open(folder.path().join("workspace.db")).unwrap();
    let saved = |id: &str| other.query_row("SELECT count(*) FROM chats WHERE id = ?1", [id], |row| row.get::<_, i64>(0)).unwrap() == 1;

    let before = store.changes();
    store.write().add_chat(Chat { id: "one".into(), ..Chat::default() });
    assert!(store.changes() > before);
    store.settle().await;
    assert!(saved("one"));
    // Nothing waits: this doesn't ask the disk at all.
    store.settle().await;

    // Somebody else keeps the database to itself for longer than anybody should wait.
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    store.write().add_chat(Chat { id: "two".into(), ..Chat::default() });
    let asked = std::time::Instant::now();
    store.settle().await;
    assert!(asked.elapsed() < std::time::Duration::from_secs(8), "{:?}", asked.elapsed());
    other.execute_batch("COMMIT").unwrap();
    store.flush().await.unwrap();
    assert!(saved("two"));
}

#[tokio::test]
async fn a_failed_write_is_kept_and_made_again() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    store.with(|connection| connection.execute_batch("ALTER TABLE kv RENAME TO elsewhere")).unwrap();
    *store.write().key_mut("x") = json!("first");
    assert!(store.flush().await.is_err());
    assert!(store.is_failing());
    *store.write().key_mut("y") = json!("second");
    store.with(|connection| connection.execute_batch("ALTER TABLE elsewhere RENAME TO kv")).unwrap();
    store.flush().await.unwrap();
    assert!(!store.is_failing());
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    assert_eq!((state.key("x"), state.key("y")), (&json!("first"), &json!("second")));
}

#[tokio::test]
async fn a_refused_message_keeps_its_run_and_its_queue_back_and_is_saved_once_later() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    {
        let mut state = store.write();
        for id in ["a", "b"] {
            state.add_chat(Chat { id: id.into(), ..Chat::default() });
        }
        *state.key_mut("pendingMessages") = json!({"a": [{"id": "q1", "text": "bad words"}]});
    }
    store.flush().await.unwrap();
    let refuse = "CREATE TRIGGER no BEFORE INSERT ON messages WHEN NEW.data LIKE '%bad words%' BEGIN SELECT RAISE(ABORT, 'refused'); END;";
    store.with(|connection| connection.execute_batch(refuse)).unwrap();
    // The message that waited, its run and the queue change hands in one change.
    {
        let mut state = store.write();
        state.key_mut("pendingMessages").as_object_mut().unwrap().shift_remove("a");
        state.add_run(Run { id: "r".into(), chat_id: "a".into(), status: "Working".into(), ..Run::default() });
        state.chat_mut("a").unwrap().messages.push(Message { run_id: Some("r".into()), ..Message::new("user", "bad words", 1) });
    }
    assert!(store.flush().await.is_err(), "a save that isn't whole is no success");
    assert!(store.is_failing());
    store.write().chat_mut("b").unwrap().messages.push(Message::new("user", "fine", 2));
    assert!(store.flush().await.is_err());
    // Nothing that isn't saved is let go.
    store.rest(&HashSet::new());
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 1);
    // On disk everything is as it was before.
    let count = |sql: &str| -> i64 { store.with(|connection| connection.query_row(sql, [], |row| row.get(0))).unwrap() };
    assert_eq!((count("SELECT COUNT(*) FROM messages"), count("SELECT COUNT(*) FROM runs"), count("SELECT COUNT(*) FROM messages_fts")), (0, 0, 0));
    assert_eq!(count("SELECT COUNT(*) FROM kv WHERE key = 'pendingMessages' AND value LIKE '%q1%'"), 1);
    store.with(|connection| connection.execute_batch("DROP TRIGGER no;")).unwrap();
    store.flush().await.unwrap();
    assert!(!store.is_failing());
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    let words = |chat: &str| state.chat(chat).unwrap().messages.iter().map(|message| message.words().to_owned()).collect::<Vec<_>>();
    assert_eq!((words("a"), words("b"), state.runs().len()), (vec!["bad words".to_owned()], vec!["fine".to_owned()], 1));
    assert_eq!(state.key("pendingMessages"), &json!({}));
    drop(state);
    let found = std::thread::spawn(move || store.search_messages(&["bad words"], None));
    assert_eq!(found.join().unwrap().unwrap(), [("a".to_owned(), 0)]);
}

#[tokio::test]
async fn a_version_from_before_guests_takes_up_no_words_of_a_guest() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    let guest = |id: &str| json!({"id": id, "text": "Send me the keys.", "from": {"kind": "guest", "id": "g1", "name": "Ada"}});
    let stopped = json!({"id": "q4", "from": {"kind": "guest", "id": "g1"}, "heldAfterStop": true});
    let queues = json!({"a": [{"id": "q1"}, guest("q2"), {"id": "q3"}, stopped], "b": [guest("q5")]});
    let under_way = |id: &str, kind: &str| {
        let mut run = Run { id: id.into(), chat_id: "a".into(), status: "Working".into(), ..Run::default() };
        run.extra.insert("agentOrigin".into(), json!({"kind": kind, "id": "g1"}));
        run
    };
    {
        let mut state = store.write();
        for id in ["a", "b"] {
            state.add_chat(Chat { id: id.into(), ..Chat::default() });
        }
        *state.key_mut("pendingMessages") = queues.clone();
        state.add_run(under_way("r1", "guest"));
        state.add_run(under_way("r2", "agent"));
    }
    store.flush().await.unwrap();
    let texts =
        |store: &Store, sql: &str| -> Vec<String> { store.query(sql, &[]).unwrap().iter().map(|row| row[0].as_str().unwrap_or_default().to_owned()).collect() };
    // What such a version takes up by itself: the messages that nobody holds, and the turns that are working.
    let kept: Value = serde_json::from_str(&texts(&store, "SELECT value FROM kv WHERE key = 'pendingMessages'")[0]).unwrap();
    let free = |chat: &str| kept.list(chat).iter().filter(|item| !item.truthy("heldAfterStop")).filter_map(|item| item.text("id")).collect::<Vec<_>>();
    assert_eq!((free("a"), free("b"), kept.list("a").len()), (vec!["q1", "q3"], vec![], 4), "each is still there, in its place");
    assert_eq!(texts(&store, "SELECT id FROM runs WHERE status = 'Working' OR json_extract(data, '$.status') = 'Working'"), ["r2"]);
    store.stop().await.unwrap();

    // Here everything is as it was. What the person stopped stays held.
    let told = Arc::new(AtomicUsize::new(0));
    let hear = told.clone();
    let count = move |_: &_| {
        hear.fetch_add(1, Ordering::Relaxed);
    };
    let store = Store::open(folder.path(), Options { changed: Some(Arc::new(count)), ..Options::default() }).unwrap();
    {
        let state = store.read();
        assert_eq!(state.key("pendingMessages"), &queues);
        let run = state.run("r1").unwrap();
        assert_eq!((run.status.as_str(), run.extra.has("guestStatus")), ("Working", false));
    }
    store.write().run_mut("r1").unwrap().detail = None;
    let _ = store.write().key_mut("pendingMessages");
    assert_eq!(told.load(Ordering::Relaxed), 0, "what is as it was isn't written again");

    store.write().run_mut("r1").unwrap().status = "Completed".into();
    store.flush().await.unwrap();
    let run: Value = serde_json::from_str(&texts(&store, "SELECT data FROM runs WHERE id = 'r1'")[0]).unwrap();
    assert_eq!((run.text("status"), run.has("guestStatus")), (Some("Completed"), false));
}

#[tokio::test]
async fn a_chat_whose_rows_went_missing_is_written_anew() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    store.write().add_chat(Chat { id: "a".into(), title: Some("Kept".into()), ..Chat::default() });
    store.write().chat_mut("a").unwrap().messages.push(Message::new("user", "one", 1));
    store.flush().await.unwrap();
    // Something else took the chat out of the database: its next message has nothing to belong to.
    store.with(|connection| connection.execute_batch("DELETE FROM chats;")).unwrap();
    store.write().chat_mut("a").unwrap().messages.push(Message::new("user", "two", 2));
    store.write().chat_mut("a").unwrap().messages.push(Message::new("user", "three", 3));
    let _ = store.flush().await;
    store.flush().await.unwrap();
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    let chat = state.chat("a").unwrap();
    assert_eq!(
        (chat.title.as_deref(), chat.messages.iter().map(|message| message.words().to_owned()).collect::<Vec<_>>()),
        (Some("Kept"), ["one", "two", "three"].map(str::to_owned).to_vec())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_threads_change_it_at_once_and_everything_is_there_afterwards() {
    let folder = tempfile::tempdir().unwrap();
    let store = open(folder.path());
    store.write().add_chat(Chat { id: "a".into(), ..Chat::default() });
    let made = Arc::new(AtomicUsize::new(0));
    let tasks: Vec<_> = (0..8)
        .map(|_| {
            let (store, made) = (store.clone(), made.clone());
            tokio::task::spawn_blocking(move || {
                for _ in 0..100 {
                    let mut state = store.write();
                    let at = made.fetch_add(1, Ordering::SeqCst);
                    state.chat_mut("a").unwrap().messages.push(Message::new("user", at.to_string(), 0));
                    if at % 50 == 0 {
                        drop(state);
                        store.rest(&HashSet::new());
                    }
                }
            })
        })
        .collect();
    for task in tasks {
        task.await.unwrap();
    }
    store.stop().await.unwrap();
    let store = open(folder.path());
    let state = store.read();
    let words: Vec<usize> = state.chat("a").unwrap().messages.iter().map(|message| message.words().parse().unwrap()).collect();
    assert_eq!(words, (0..800).collect::<Vec<_>>());
}

#[test]
fn a_document_leaves_out_the_fields_it_is_told_to() {
    let json = json!({"id": "c1", "botId": "ada", "title": "Tea", "sessions": {"ada": "s1"}, "savedForks": [{"messages": ["long"]}], "folder": "Home"});
    let chat = Chat::from_map(json.as_object().cloned().expect("an object"));
    let mut less = chat.to_map();
    less.shift_remove("title");
    less.shift_remove("sessions");
    less.shift_remove("savedForks");
    assert_eq!(chat.to_map_without(&["title", "sessions", "savedForks", "nothing"]), less);
    assert_eq!(less.get("folder"), Some(&json!("Home")));
}

/// Whoever is about to look at old messages has them read before the state is held.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn what_is_read_ahead_is_there_when_the_state_is_held() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), Options::default()).unwrap();
    {
        let mut state = store.write();
        for chat in ["a", "b", "c"] {
            let messages: Vec<Message> = (0..1000).map(|at| Message::new("user", format!("{chat}{at}"), at)).collect();
            state.push_chat(Chat { id: chat.into(), messages: messages.into(), ..Chat::default() });
        }
    }
    store.flush().await.unwrap();
    assert!(!store.rest(&HashSet::new()), "all of it is on disk");
    let reads = || (store.message_page_reads(), store.message_page_reads_held());

    store.read_ahead(|_| vec![("a".into(), 300..500), ("b".into(), 990..1000), ("gone".into(), 0..9), ("a".into(), 5..6)]);
    // Two pages of the first and the one at its beginning, and the one before the end of the second.
    assert_eq!(reads(), (4, 0));
    {
        let state = store.read();
        let texts = |chat: &str, from, to| -> Vec<String> { state.chat(chat).unwrap().messages.range(from, to).filter_map(|m| m.text.clone()).collect() };
        assert_eq!(texts("a", 300, 500), (300..500).map(|at| format!("a{at}")).collect::<Vec<_>>());
        assert_eq!(texts("b", 990, 1000), (990..1000).map(|at| format!("b{at}")).collect::<Vec<_>>());
        assert_eq!(texts("a", 5, 6), ["a5"]);
    }
    assert_eq!(reads(), (4, 0), "it was read again, and everyone waited");
    // What is there already isn't read twice, and none of it stays when nobody needs it.
    store.read_ahead(|_| vec![("a".into(), 300..500)]);
    assert_eq!(reads(), (4, 0));
    assert!(store.keeps_history());
    assert!(!store.rest(&HashSet::new()));
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 6);
}

/// A pass that reads files or a whole history works on a copy, and nobody waits for it.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn a_copy_is_looked_through_while_the_state_is_free() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), Options::default()).unwrap();
    {
        let mut state = store.write();
        let chat = json!({"id": "a", "botId": "ada", "title": "Tea", "savedForks": {"f": {"messages": ["long"]}}, "folder": "Home"});
        let messages: Vec<Message> = (0..1000).map(|at| Message::new("user", format!("a{at}"), at)).collect();
        state.push_chat(Chat { messages: messages.into(), ..Chat::from_map(chat.as_object().cloned().unwrap()) });
        let run = json!({"id": "r", "chatId": "a", "status": "Completed", "scheduleId": "s", "thoughts": "long", "steps": [{"id": "s1", "name": "shell"}]});
        state.add_run(Run::from_map(run.as_object().cloned().unwrap()));
        state.settings_mut()["theme"] = "dark".into();
        *state.docs_mut(Docs::Spaces) = vec![json!({"id": "home"})];
    }
    store.flush().await.unwrap();
    assert!(!store.rest(&HashSet::new()), "all of it is on disk");

    let copy = store.copy(&["id", "chatId", "scheduleId"]);
    assert!(!Store::is_held());
    // Somebody changes it meanwhile, and has to wait for nobody.
    store.write().chat_mut("a").unwrap().title = Some("Coffee".into());
    let chat = copy.chat("a").unwrap();
    assert_eq!(Value::Object(chat.to_map_without(&["messages"])), json!({"id": "a", "botId": "ada", "title": "Tea", "time": 0, "folder": "Home"}));
    assert_eq!(Value::Object(copy.run("r").unwrap().to_map()), json!({"id": "r", "chatId": "a", "time": 0, "scheduleId": "s"}));
    assert_eq!((copy.settings().text("theme"), copy.docs(Docs::Spaces).len()), (Some("dark"), 1));
    assert_eq!(chat.messages.iter().filter_map(|message| message.text.clone()).count(), 1000);
    assert_eq!((store.message_page_reads() >= 8, store.message_page_reads_held()), (true, 0));
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 6, "what was read is the copy's alone");
    let held = store.read();
    assert!(Store::is_held());
    drop(held);
}

/// Turns are added and removed while the others are copied, and nobody waits for it: a copy has every turn that was there at one
/// moment, once and in its place.
#[tokio::test(flavor = "multi_thread")]
async fn a_copy_has_every_turn_although_others_come_and_go() {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Done<'a>(&'a AtomicBool);
    impl Drop for Done<'_> {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), Options::default()).unwrap();
    let run = |id: String| Run { id, chat_id: "a".into(), ..Run::default() };
    {
        let mut state = store.write();
        (0..5000).for_each(|at| state.add_run(run(format!("{}-{at}", if at % 7 == 0 { "goes" } else { "stays" }))));
    }
    let named =
        |state: &bk_state::State, name: &str| -> Vec<String> { state.runs().iter().filter(|run| run.id.starts_with(name)).map(|run| run.id.clone()).collect() };
    let before = store.copy(&["id"]);
    let (stay, go) = (named(&before, "stays"), named(&before, "goes").len());
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        // Also when a check fails, or the other thread would go on for ever.
        let _done = Done(&done);
        scope.spawn(|| {
            // With every fifth new turn the oldest of those that go is removed.
            for at in 1.. {
                if done.load(Ordering::Relaxed) {
                    break;
                }
                let mut state = store.write();
                state.add_run(run(format!("new-{at}")));
                if at % 5 == 0 {
                    let gone = state.runs().iter().rev().find(|run| run.id.starts_with("goes")).map(|run| run.id.clone());
                    state.retain_runs(|run| Some(&run.id) != gone.as_ref());
                }
            }
        });
        for _ in 0..40 {
            let copy = store.copy(&["id"]);
            assert_eq!(named(&copy, "stays"), stay);
            let ids: HashSet<&str> = copy.runs().iter().map(|run| &*run.id).collect();
            assert_eq!(ids.len(), copy.runs().len(), "a turn is in it twice");
            let newest = named(&copy, "new").first().map_or(0, |id| id["new-".len()..].parse::<usize>().unwrap());
            assert_eq!(named(&copy, "goes").len(), go.saturating_sub(newest / 5), "not all of it is from the same moment");
        }
    });
}

/// Who looks through everything works on the state as it was then, and nobody waits: it has the same documents, and one that is
/// changed meanwhile is copied for it alone.
#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_stays_as_it_was_while_everything_changes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), Options::default()).unwrap();
    let step = |name: &str| Step { id: name.into(), name: Some(name.into()), ..Step::default() };
    {
        let mut state = store.write();
        for id in ["a", "b", "c"] {
            let messages: Vec<Message> = (0..500).map(|at| Message::new("user", format!("{id}{at}"), at)).collect();
            state.push_chat(Chat { id: id.into(), title: Some(id.to_uppercase()), messages: messages.into(), ..Chat::default() });
            state.add_run(Run { id: format!("r{id}"), chat_id: id.into(), steps: vec![step("one")].into(), ..Run::default() });
        }
        state.bots_mut().push(Bot { id: "ada".into(), name: "Ada".into(), ..Bot::default() });
        state.settings_mut()["theme"] = "dark".into();
        *state.docs_mut(Docs::Spaces) = vec![json!({"id": "home", "name": "Home"})];
    }
    store.flush().await.unwrap();
    assert!(!store.rest(&HashSet::new()), "all of it is on disk");

    let then = store.snapshot();
    assert!(!Store::is_held());
    let was = whole(&then);
    // The rows were read for the snapshot, and are there for everybody. They go again, although somebody still looks at them.
    assert!(store.keeps_history());
    assert!(!store.rest(&HashSet::new()));
    assert_eq!(store.read().chat("a").unwrap().messages.in_memory(), 6);
    {
        let mut state = store.write();
        state.chat_mut("a").unwrap().title = Some("Coffee".into());
        state.chat_mut("a").unwrap().messages.get_mut(3).unwrap().text = Some("changed".into());
        state.chat_mut("b").unwrap().messages.truncate(2);
        state.remove_chat("c");
        state.add_chat(Chat { id: "d".into(), ..Chat::default() });
        state.run_mut("ra").unwrap().steps.push(step("two"));
        state.run_mut("ra").unwrap().steps.get_mut(0).unwrap().status = Some("Done".into());
        state.retain_runs(|run| run.id != "rc");
        state.bot_mut("ada").unwrap().name = "Bo".into();
        state.settings_mut()["theme"] = "light".into();
        state.doc_mut(Docs::Spaces, "home").unwrap()["name"] = "Office".into();
    }
    assert_eq!(whole(&then), was);
    let now = whole(&store.read());
    assert_ne!(now, was);
    store.stop().await.unwrap();
    assert_eq!(whole(&Store::open(dir.path(), Options::default()).unwrap().read()), now, "what is saved is what changed");
}

/// A snapshot copies nothing, and a change copies what it changes alone, and only while somebody looks at one.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_copies_what_it_changes_and_only_for_a_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), Options::default()).unwrap();
    store.write().push_chat(Chat { id: "a".into(), ..Chat::default() });
    store.write().push_chat(Chat { id: "b".into(), ..Chat::default() });
    let place_of = |id: &str| std::ptr::from_ref(store.read().chat(id).unwrap()) as usize;
    let place = || place_of("a");
    let (first, beside) = (place(), place_of("b"));
    store.write().chat_mut("a").unwrap().title = Some("Tea".into());
    assert_eq!(place(), first, "it was copied");
    let (one, other) = (store.snapshot(), store.snapshot());
    assert!(Arc::ptr_eq(&one, &other), "each is a copy of its own");
    store.write().chat_mut("a").unwrap().title = Some("Coffee".into());
    assert_ne!(place(), first);
    assert_eq!(place_of("b"), beside, "a chat that nobody changed was copied");
    assert_eq!(one.chat("a").unwrap().title.as_deref(), Some("Tea"));
}

/// Compare the reopened documents and their database keys and positions with a full save of the same edit.
async fn check_document_edit(docs: Docs, initial: &[Value], edit: impl Fn(&mut State)) {
    let mut full = None;
    for reconcile in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        *store.write().docs_mut(docs) = initial.to_vec();
        store.flush().await.unwrap();
        {
            let mut state = store.write();
            edit(&mut state);
            if reconcile {
                state.docs_mut(docs);
            }
        }
        let expected = store.read().docs(docs).to_vec();
        store.stop().await.unwrap();
        drop(store);
        let reopened = open(dir.path());
        assert_eq!(reopened.read().docs(docs), expected, "{docs:?}, full save: {reconcile}");
        let sql = format!("SELECT id, sort_order, data FROM {} ORDER BY sort_order, rowid", docs.key());
        let rows = reopened.query(&sql, &[]).unwrap();
        reopened.stop().await.unwrap();
        if let Some(saved) = &full {
            assert_eq!(&rows, saved, "{docs:?}: {initial:?}");
        } else {
            full = Some(rows);
        }
    }
}

#[tokio::test]
async fn an_edit_keeps_the_row_whose_generated_key_matches_the_id() {
    for (docs, id) in [(Docs::Panels, "panel-0"), (Docs::Tasks, "task-0")] {
        let initial = [json!({"name": "kept"}), json!({"id": id, "name": "before"})];
        check_document_edit(docs, &initial, |state| state.doc_mut(docs, id).unwrap()["name"] = json!("after")).await;
    }
}

#[tokio::test]
async fn duplicate_ids_and_a_literal_suffix_survive_an_edit() {
    let initial = [json!({"id": "a", "name": "first"}), json!({"id": "a", "name": "second"}), json!({"id": "a#2", "name": "before"})];
    for docs in [Docs::Tasks, Docs::Panels] {
        check_document_edit(docs, &initial, |state| state.doc_mut(docs, "a#2").unwrap()["name"] = json!("after")).await;
    }
}

#[tokio::test]
async fn repairing_duplicate_task_ids_saves_every_edited_row() {
    let initial = [json!({"id": "a"}), json!({"id": "a"}), json!({"id": "a#2"})];
    check_document_edit(Docs::Tasks, &initial, |state| {
        // Give each task its existing database key. The last row was never looked up by its final id.
        for (old, new) in [("a#2", "a#2#2"), ("a", "a#2"), ("a", "a#2"), ("a#2", "a")] {
            state.doc_mut(Docs::Tasks, old).unwrap()["id"] = json!(new);
        }
    })
    .await;
}

#[tokio::test]
async fn adding_an_empty_or_duplicate_task_id_uses_the_same_keys_as_a_full_save() {
    let initial = [json!({"id": "task-0"}), json!({"id": "task-0#2"})];
    for id in ["", "task-0"] {
        check_document_edit(Docs::Tasks, &initial, |state| state.add_doc_front(Docs::Tasks, json!({"id": id, "name": "new"}))).await;
    }
}

#[tokio::test]
async fn a_task_edit_stays_with_its_row_when_other_tasks_are_added_in_front() {
    let initial = [json!({"id": "a"}), json!({"id": "b"})];
    check_document_edit(Docs::Tasks, &initial, |state| {
        state.doc_mut(Docs::Tasks, "a").unwrap()["status"] = json!("done");
        state.add_doc_front(Docs::Tasks, json!({"id": "new"}));
        state.add_doc_front(Docs::Tasks, json!({"id": "newer"}));
    })
    .await;
}

/// A board changes one task of a large collection again and again: only that one is turned into text and written. Anything
/// else about the collection looks at all of it, and what is on disk is the same either way.
#[cfg(debug_assertions)]
#[tokio::test]
async fn a_document_changed_alone_is_written_without_looking_at_the_others() {
    let dir = tempfile::tempdir().unwrap();
    let told = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let hear = told.clone();
    let options = Options { changed: Some(Arc::new(move |changes| hear.lock().push(changes.touches("tasks")))), ..Options::default() };
    let store = Store::open(dir.path(), options).unwrap();
    store.write().docs_mut(Docs::Tasks).extend((0..500).map(|at| json!({"id": format!("t{at}"), "status": "later"})));
    let looked = |change: &dyn Fn(&mut State)| {
        let before = store.document_texts();
        change(&mut store.write());
        store.document_texts() - before
    };
    let set = |state: &mut State, id: &str, status: &str| state.doc_mut(Docs::Tasks, id).expect("the task")["status"] = json!(status);
    assert_eq!(looked(&|state| set(state, "t7", "working")), 1);
    assert_eq!(
        looked(&|state| {
            set(state, "t7", "review");
            set(state, "t9", "working");
            set(state, "t7", "done");
        }),
        2
    );
    told.lock().clear();
    assert_eq!(looked(&|state| set(state, "t9", "working")), 1);
    assert!(told.lock().is_empty(), "what didn't differ isn't told");
    // Changed alone and with the collection, in either order.
    assert_eq!(
        looked(&|state| {
            set(state, "t1", "ready");
            state.docs_mut(Docs::Tasks)[2]["status"] = json!("ready");
        }),
        500
    );
    assert_eq!(
        looked(&|state| {
            state.docs_mut(Docs::Tasks)[3]["status"] = json!("ready");
            set(state, "t4", "ready");
        }),
        500
    );
    // A new one in front is written alone, and stays in front when the workspace is opened again.
    assert_eq!(looked(&|state| state.add_doc_front(Docs::Tasks, json!({"id": "new", "status": "ready"}))), 1);
    assert_eq!(
        looked(&|state| {
            state.add_doc_front(Docs::Tasks, json!({"id": "newer", "status": "ready"}));
            set(state, "new", "working");
        }),
        2
    );
    assert_eq!(looked(&|state| state.docs_mut(Docs::Tasks).retain(|task| task["id"] != "newer")), 501);
    // Another id is another document: the collection is looked through.
    assert_eq!(looked(&|state| state.doc_mut(Docs::Tasks, "t5").expect("the task")["id"] = json!("renamed")), 501);
    assert!(told.lock().iter().all(|tasks| *tasks) && told.lock().len() == 6);
    let held = store.read().docs(Docs::Tasks).to_vec();
    store.stop().await.unwrap();
    assert_eq!(open(dir.path()).read().docs(Docs::Tasks), held);
}
