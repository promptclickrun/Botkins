//! Secrets are taken out of a tool's words while nothing is held (#1617): other chats go on meanwhile, and the turn's
//! end waits for the step that is being written.

mod common;

use std::{
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        mpsc,
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Value, json};
use bk_core::Workspace;
use bk_proto::session::call;
use common::{Host, Scripted, furnish, open, open_scrubbing, says};
use tokio::sync::Semaphore;

const SECRET: &str = "fixture-only-content";

fn cleaning(clean: impl Fn(&str) + Send + Sync + 'static) -> bk_state::Scrub {
    Arc::new(move |text| {
        clean(text);
        text.contains(SECRET).then(|| text.replace(SECRET, "[clean]"))
    })
}

/// Whether another thread can change another chat and look at the turn now. It can't while this one holds the state or
/// the turn.
fn others_go_on(ws: Arc<Workspace>) -> bool {
    let (done, wait) = mpsc::channel();
    std::thread::spawn(move || {
        let turn = ws.active.get("c");
        ws.write().chat_mut("separate").unwrap().time += 1;
        if let Some(turn) = turn {
            drop(turn.state());
        }
        let _ = done.send(());
    });
    wait.recv_timeout(Duration::from_secs(5)).is_ok()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn others_go_on_while_partial_and_completed_output_is_cleaned() {
    let folder = tempfile::tempdir().unwrap();
    let event = |kind, id: &str, mut data: Value| {
        data["toolCallId"] = id.into();
        (kind, data)
    };
    let events = vec![
        event("tool.execution_start", "t1", json!({"toolName": "shell", "arguments": {"command": format!("cat {SECRET}")}})),
        event("tool.shell_output", "t1", json!({"text": format!("{SECRET}\n")})),
        event("tool.shell_output", "t1", json!({"text": "read"})),
        event("tool.execution_complete", "t1", json!({"success": true, "result": {"content": SECRET}})),
        event("tool.execution_start", "t2", json!({"toolName": "fetch", "arguments": {}})),
        event("tool.execution_progress", "t2", json!({"progressMessage": format!("reading {SECRET}")})),
        event("tool.execution_partial_result", "t2", json!({"partialOutput": SECRET})),
        event("tool.execution_complete", "t2", json!({"success": true})),
        event("tool.execution_start", "t3", json!({"toolName": "fetch", "arguments": {}})),
        event("tool.execution_complete", "t3", json!({"success": true, "result": {"content": SECRET}})),
    ];
    let harness = Scripted::new(move |_, _| says("Done.").after(events.clone()));
    let workspace: Arc<OnceLock<Weak<Workspace>>> = Arc::default();
    // While a step is asked for, the words to look out for are the ones that were kept.
    let asked_for: Arc<AtomicBool> = Arc::default();
    let (cleaned, held): (Arc<AtomicUsize>, Arc<AtomicUsize>) = Default::default();
    let scrub = {
        let (workspace, asked_for, cleaned, held) = (workspace.clone(), asked_for.clone(), cleaned.clone(), held.clone());
        cleaning(move |text| {
            if text.contains(if asked_for.load(SeqCst) { "[clean]" } else { SECRET }) {
                cleaned.fetch_add(1, SeqCst);
                let ws = workspace.get().and_then(Weak::upgrade).unwrap();
                if !others_go_on(ws) {
                    held.fetch_add(1, SeqCst);
                }
            }
        })
    };
    let host = furnish(open_scrubbing(folder.path(), &harness, Some(scrub), |_, _| {}), &["c", "separate"]);
    workspace.set(Arc::downgrade(&host.ws)).unwrap();
    let sent = host.send("c", "Read it");
    host.quiet().await;

    assert!(cleaned.load(SeqCst) >= 6, "every kind of word was cleaned");
    assert_eq!(held.load(SeqCst), 0);
    let run = host.run(&sent);
    let kept = |host: &Host| -> Vec<(Option<String>, String)> {
        let state = host.ws.read();
        let steps = state.run(&run.id).unwrap().steps.iter();
        steps.map(|step| (step.output.clone(), format!("{:?}", step))).collect()
    };
    let outputs = ["[clean]\nread", "[clean]", "[clean]"];
    assert_eq!(kept(&host).iter().map(|(output, _)| output.as_deref()).collect::<Vec<_>>(), outputs.map(Some));
    assert!(kept(&host).iter().all(|(_, step)| !step.contains(SECRET)), "{:?}", kept(&host));

    // What is on disk has none of it either.
    host.ws.store().settle().await;
    let copy = tempfile::tempdir().unwrap();
    common::cut_off(&host, copy.path());
    let stored = kept(&open(copy.path(), &harness));
    assert_eq!(stored.len(), 3);
    assert!(stored.iter().all(|(_, step)| !step.contains(SECRET)), "{stored:?}");

    let before = cleaned.load(SeqCst);
    asked_for.store(true, SeqCst);
    for (step, output) in ["t1", "t2", "t3"].into_iter().zip(outputs) {
        let detail = host.call("owner", "stepDetail", json!(["c", run.id, step])).await.unwrap();
        assert_eq!(detail.text("output"), Some(output));
        assert!(!detail.to_string().contains(SECRET), "{detail}");
    }
    assert!(cleaned.load(SeqCst) > before);
    assert_eq!(held.load(SeqCst), 0, "stepDetail cleans with the state let go");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn others_go_on_while_a_saved_step_is_cleaned() {
    // A result with nothing to hide is cleaned as it is recorded, and again as it is saved. A secret that is written into a
    // step past the record is cleaned as it is saved alone.
    for (words, kept, recorded) in [("nothing-to-hide", "nothing-to-hide", true), (SECRET, "[clean]", false)] {
        let folder = tempfile::tempdir().unwrap();
        let (enter, entered) = mpsc::channel();
        let (release, wait) = mpsc::channel::<()>();
        let (wait, seen, held) = (Mutex::new(wait), AtomicUsize::new(0), Arc::new(AtomicBool::new(false)));
        let scrub = {
            let held = held.clone();
            cleaning(move |text| {
                if text == words && seen.fetch_add(1, SeqCst) == usize::from(recorded) {
                    held.store(bk_state::Store::is_held(), SeqCst);
                    enter.send(()).unwrap();
                    wait.lock().unwrap().recv_timeout(Duration::from_secs(10)).expect("let go");
                }
            })
        };
        let result = if recorded { json!({"content": words}) } else { Value::Null };
        let events = vec![
            ("tool.execution_start", json!({"toolCallId": "t1", "toolName": "shell", "arguments": {"command": "ls"}})),
            ("tool.execution_complete", json!({"toolCallId": "t1", "success": true, "result": result})),
        ];
        let harness = Scripted::new(move |_, _| says("Done.").after(events.clone()));
        let host = furnish(open_scrubbing(folder.path(), &harness, Some(scrub), |_, _| {}), &["c", "separate"]);
        // The run's name comes with the answer: nothing here looks at the state while the scrubber may have it.
        let run = host.send("c", "Read it").run.unwrap();
        if !recorded {
            host.quiet().await;
            host.ws.store().flush().await.unwrap();
            let (ws, run) = (host.ws.clone(), run.clone());
            std::thread::spawn(move || ws.write().run_mut(&run).unwrap().steps.get_mut(0).unwrap().output = Some(words.into()));
        }

        entered.recv_timeout(Duration::from_secs(10)).expect("the step is saved");
        let (ws, (done, edited)) = (host.ws.clone(), mpsc::channel());
        std::thread::spawn(move || {
            ws.write().chat_mut("separate").unwrap().title = Some("Updated".into());
            let _ = done.send(());
        });
        assert!(edited.recv_timeout(Duration::from_millis(250)).is_ok(), "an unrelated edit waits for the scrubber: {words}");
        assert!(!held.load(SeqCst));
        // A later change of the same step is saved after the one that is being cleaned.
        host.quiet().await;
        host.ws.write().run_mut(&run).unwrap().steps.get_mut(0).unwrap().status = Some("Failed".into());
        release.send(()).unwrap();

        host.ws.store().flush().await.unwrap();
        let copy = tempfile::tempdir().unwrap();
        common::cut_off(&host, copy.path());
        let stored = open(copy.path(), &harness).ws.read().run(&run).unwrap().steps.get(0).unwrap().clone();
        assert_eq!((stored.output.as_deref(), stored.status.as_deref()), (Some(kept), Some("Failed")));
        assert!(!format!("{stored:?}").contains(SECRET), "{stored:?}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_stopped_while_a_step_is_cleaned_ends_with_that_step() {
    // A plain stop keeps the step. When the people of the chat changed, nothing more of the turn is kept.
    for discard in [false, true] {
        stopped_while_cleaned(discard).await;
    }
}

async fn stopped_while_cleaned(discard: bool) {
    let folder = tempfile::tempdir().unwrap();
    let (enter, entered) = mpsc::channel();
    let (release, wait) = mpsc::channel::<()>();
    let (wait, once) = (Mutex::new(wait), AtomicBool::new(true));
    let scrub = cleaning(move |text| {
        if text.contains(SECRET) && once.swap(false, SeqCst) {
            enter.send(()).unwrap();
            wait.lock().unwrap().recv_timeout(Duration::from_secs(10)).expect("let go");
        }
    });
    let never = Arc::new(Semaphore::new(0));
    let harness = Scripted::new(move |_, _| says("Done.").when(&never));
    let host = furnish(open_scrubbing(folder.path(), &harness, Some(scrub), |_, _| {}), &["c"]);
    let sent = host.send("c", "Read it");
    host.until("the model has the message", |host| !host.harness.called(call::SEND).is_empty()).await;
    let turn = host.ws.active.get("c").unwrap();

    // As the harness's events come in production: beside the turn, not in it.
    let (engine, ws, of) = (host.engine.clone(), host.ws.clone(), turn.clone());
    let event = json!({"type": "tool.execution_start", "data": {"toolCallId": "t1", "toolName": "shell", "arguments": {"command": SECRET}}});
    let writing = tokio::task::spawn_blocking(move || engine.inner_event(&ws, &of, &event));
    entered.recv_timeout(Duration::from_secs(10)).unwrap();
    host.call("owner", "stop", json!(["c"])).await.unwrap();
    if discard {
        turn.state().more.put("discardPrivateOutput", true);
    }
    host.until("the turn winds down", |_| turn.state().ended).await;
    let over = host.until("the turn is over", |host| !host.run(&sent).is_working());
    assert!(tokio::time::timeout(Duration::from_millis(250), over).await.is_err(), "the end waits for the step");
    release.send(()).unwrap();
    writing.await.unwrap();
    host.quiet().await;

    let run = host.run(&sent);
    assert_eq!(run.status, "Stopped");
    let step = run.steps.iter().find(|step| step.id == "t1");
    assert_eq!(step.map(|step| step.status.as_deref()), (!discard).then_some(Some("Interrupted")));
    assert!(step.is_none_or(|step| !step.input.as_deref().unwrap().contains(SECRET)));
}
