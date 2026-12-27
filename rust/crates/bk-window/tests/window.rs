//! What the shell relies on beside the state: the order of the facts and an answer, the calls that stay the features' own,
//! and the computer a file was asked for.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json};
use bk_core::{Call, Caller, Registry};
use bk_proto::shell::Seen;
use bk_state::Docs;
use bk_window::{Bare, Sink};
use common::{World, world};
use tokio_util::sync::CancellationToken;

/// The calls other features answer, under names the window also has something to do with.
fn features(registry: &mut Registry) {
    registry.answer("setPreferences", |call| {
        let patch = call.args.at(0).clone();
        call.ws.write().settings_mut()["quickChat"] = patch.at("quickChat").clone();
        Ok(Value::Null)
    });
    registry.answer("childWorkDetail", |_| Ok(json!("the teamwork's answer")));
    registry.answer("stepDetail", |_| Ok(json!("the engine's answer")));
    registry.answer("link.team.setAdminMode", |_| Ok(json!("the link's answer, for the device that asked")));
}

async fn call(world: &World, name: &str, args: Vec<Value>) -> bk_base::Result<Value> {
    Ok(world.windows.call("main", name, args, &CancellationToken::new()).await?.into_json())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_facts_a_setting_changed_go_before_the_answer_of_its_call() {
    let world = world(1, 1, Arc::new(Bare), features);
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    world.sink.next(0).await;
    for enabled in [true, false, true] {
        call(&world, "setPreferences", vec![json!({ "quickChat": { "enabled": enabled } })]).await.expect("the setting");
        // At once, with nothing awaited between: the answer's place on the wire is behind these.
        let last = world.sink.facts.lock().last().cloned().expect("facts");
        assert_eq!(last.quick_chat, json!({ "enabled": enabled }));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_window_does_not_answer_in_the_place_of_the_features() {
    let world = world(1, 1, Arc::new(Bare), features);
    // On this computer the window's call reaches the feature that has it (and no handler of the window's that would ask itself).
    assert_eq!(call(&world, "childWorkDetail", vec![json!("chat-0"), json!("w1")]).await.expect("detail"), json!("the teamwork's answer"));
    assert_eq!(call(&world, "stepDetail", vec![json!("chat-0"), json!("r1"), json!("s1")]).await.expect("step"), json!("the engine's answer"));
    // A paired device's Admin mode stays the link's.
    let device = Call {
        ws: world.ws.clone(),
        method: "link.team.setAdminMode".into(),
        args: vec![json!(true)].into(),
        caller: Caller::local(),
        cancel: CancellationToken::new(),
    };
    assert_eq!(world.ws.call(device).await.expect("the link's"), json!("the link's answer, for the device that asked"));
    // The window's own is the window's: without a Link that has it, it says so.
    let error = call(&world, "link.team.setAdminMode", vec![json!(true)]).await.expect_err("no Admin mode here");
    assert_eq!(error.to_string(), "Admin mode needs a newer phone link than this copy of Botkins has.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_asked_for_while_another_computer_was_shown_is_refused() {
    let world = world(1, 1, Arc::new(Bare), features);
    let now = json!(world.windows.facts().selection);
    let stale = json!(world.windows.facts().selection.as_u64().unwrap_or_default() + 1);
    assert_eq!(world.windows.file("a", None, &stale).await.expect_err("stale").to_string(), "The paired computer changed.");
    let part = world.windows.file_part("a", None, &json!("v"), 0, 10, &stale).await;
    assert_eq!(part.expect_err("stale").to_string(), "The paired computer changed.");
    // Asked of the computer shown, it is that computer's pages that answer.
    assert_eq!(world.windows.file("a", None, &now).await.expect_err("no such file").to_string(), "This file is unavailable.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_snapshot_of_the_registry_is_this_computer_as_its_owner_sees_it() {
    let world = world(2, 2, Arc::new(Bare), features);
    let snapshot = Call { ws: world.ws.clone(), method: "snapshot".into(), args: Vec::new().into(), caller: Caller::local(), cancel: CancellationToken::new() };
    let state = tokio::time::timeout(Duration::from_secs(5), world.ws.call(snapshot)).await.expect("in time").expect("a state");
    assert_eq!(state.list("chats").len(), 2);
    assert!(state.get("remote").is_none() && state.get("adminMode").is_none() && state.get("profile").is_none(), "what only a window has");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_shell_is_told_of_work_that_needs_the_app_to_stay_on() {
    let world = world(1, 1, Arc::new(Bare), features);
    assert!(!world.windows.facts().busy, "nothing to do");
    let set = |schedules: Option<Vec<Value>>| world.ws.write().chat_mut("chat-0").expect("the chat").schedules = schedules;
    set(Some(vec![json!({ "id": "s1", "enabled": false, "nextAt": 1 }), json!({ "id": "s2", "nextAt": null })]));
    assert!(!world.windows.facts().busy, "a schedule that is off, and one that is over");
    set(Some(vec![json!({ "id": "s1", "nextAt": 1 })]));
    assert!(world.windows.facts().busy, "a schedule that will run");
    set(None);
    world.ws.write().docs_mut(Docs::Panels).push(json!({ "id": "p1", "routine": { "enabled": true } }));
    assert!(world.windows.facts().busy, "a panel's routine");
}

/// What one of the other computers sent is taken in while they are held, and that can take long. The facts are asked for
/// again and again meanwhile: they wait for the computers with the state free, so that nothing else waits with them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_waits_for_the_state_while_the_facts_wait_for_the_other_computers() {
    let world = world(1, 1, Arc::new(Bare), features);
    let (holding, held) = std::sync::mpsc::channel();
    let (free, freed) = std::sync::mpsc::channel::<()>();
    let fleet = world.fleet.clone();
    let computers = std::thread::spawn(move || {
        fleet.look_at_pooled(|_| {
            holding.send(()).expect("the test waits");
            freed.recv().ok();
        });
    });
    held.recv().expect("the computers are held");
    let windows = world.windows.clone();
    let facts = std::thread::spawn(move || windows.facts());
    // Long enough for the facts to have reached the computers and wait there.
    std::thread::sleep(Duration::from_millis(200));
    let (written, wrote) = std::sync::mpsc::channel();
    let ws = world.ws.clone();
    let writer = std::thread::spawn(move || {
        ws.write().settings_mut()["dock"] = json!(true);
        written.send(()).ok();
    });
    let went_on = wrote.recv_timeout(Duration::from_secs(5));
    free.send(()).expect("the computers are let go");
    computers.join().expect("the computers");
    writer.join().expect("the change");
    let facts = facts.join().expect("the facts");
    went_on.expect("a change of the state waited for the other computers");
    // The facts are of the state after the wait, not from before it.
    assert_eq!(facts.dock, json!(true));
}
