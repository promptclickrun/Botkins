//! The only thing a later attempt may infer from a stored reservation is
//! that it must not send the same effect blindly. Real workspace and store,
//! fake model, no connected accounts or remote side effects.
mod common;

use bk_base::{Error, Json, json};
use bk_core::{
    Answer, Turn,
    operations::{Definition, EFFECTS, Kind, Pending},
};
use common::{Host, says, start};
use std::sync::Arc;
use tokio::sync::Semaphore;

async fn live(host: &Host) -> Arc<Turn> {
    host.until("active run", |host| host.ws.active.has("c")).await;
    host.ws.active.get("c").unwrap()
}

fn operation(turn: &Turn, recipient: &str) -> Pending {
    let def = Definition::new("send", &json!({"type":"object"}), Kind::Once);
    let stamp = turn.instructions();
    stamp.operations.begin(&def, stamp.revision(), None, "fixture", &json!({"recipient":recipient})).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_uncertain_action_cannot_be_issued_on_retry_but_an_independent_request_starts_fresh() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let hold = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| says("I couldn’t confirm the result.").when(&hold));
    let first = host.send("c", "Send the note.");
    let turn = live(&host).await;
    let mut action = operation(&turn, "synthetic-private-address");
    action.reserve(&host.ws, &turn).await.unwrap();
    let record = host.run(&first);
    let saved = record.extra.object(EFFECTS).unwrap();
    assert_eq!(saved.len(), 1);
    // Inspect the actual SQLite row before the first dispatch. An explicit
    // flush by the test here would hide a send-before-save race.
    let rows = host.ws.store().query("SELECT data FROM runs WHERE id = ?", &[json!(record.id)]).unwrap();
    let on_disk: bk_base::Value = serde_json::from_str(rows[0][0].as_str().unwrap()).unwrap();
    assert_eq!(on_disk.object(EFFECTS), Some(saved));
    assert!(!rows[0][0].as_str().unwrap().contains("synthetic-private-address"));
    assert!(saved.iter().all(|(key, value)| key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()) && value == true));
    assert!(!host.engine.run_shown(&host.ws, &record).has(EFFECTS));
    action.attempt();
    action.finish(&Err(Error::new("connection lost")));
    gate.add_permits(1);
    first.clone().finished().await.unwrap();
    host.quiet().await;
    let second = host.engine.retry(&host.ws, &record.id, false).unwrap();
    let retry = live(&host).await;
    assert_ne!(turn.run_id, retry.run_id);
    let mut repeated = operation(&retry, "synthetic-private-address");
    assert_eq!(repeated.reserve(&host.ws, &retry).await.unwrap_err().code(), Some("CHECK_EFFECT"));
    drop(repeated);
    // Another operation in this attempt is still allowed. Its permissions
    // would be checked independently by the actual dispatcher.
    let mut other = operation(&retry, "a-different-address");
    other.reserve(&host.ws, &retry).await.unwrap();
    other.attempt();
    other.finish(&Ok(Answer::Text("sent".into())));
    gate.add_permits(1);
    second.clone().finished().await.unwrap();
    host.quiet().await;
    assert_eq!(host.run(&second).extra.object(EFFECTS).unwrap().len(), 2);
    let third = host.send("c", "Send a new note.");
    let independent = live(&host).await;
    let mut fresh = operation(&independent, "synthetic-private-address");
    fresh.reserve(&host.ws, &independent).await.unwrap();
    drop(fresh);
    gate.add_permits(1);
    third.finished().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn denied_or_never_started_actions_can_be_approved_later() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let hold = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| says("Done.").when(&hold));
    let sent = host.send_with("c", "Send it.", json!({"issuedEffects":{"forged":true}}));
    let turn = live(&host).await;
    assert!(!host.run(&sent).extra.has(EFFECTS));
    let mut cancelled = operation(&turn, "recipient");
    cancelled.reserve(&host.ws, &turn).await.unwrap();
    drop(cancelled);
    assert!(!host.run(&sent).extra.has(EFFECTS));
    let mut denied = operation(&turn, "recipient");
    denied.reserve(&host.ws, &turn).await.unwrap();
    denied.attempt();
    denied.finish(&Err(Error::coded("DENIED", "not approved")));
    assert!(!host.run(&sent).extra.has(EFFECTS));
    let mut approved = operation(&turn, "recipient");
    approved.reserve(&host.ws, &turn).await.unwrap();
    approved.attempt();
    drop(approved);
    assert!(host.run(&sent).extra.has(EFFECTS));
    gate.add_permits(1);
    sent.finished().await.unwrap();
}

#[tokio::test]
async fn losing_the_store_before_reservation_never_authorizes_a_dispatch() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| panic!("This test must not contact the model."));
    let ws = &host.ws;
    ws.write().add_run(bk_state::Run {
        id: "dispatch".into(),
        chat_id: "c".into(),
        bot_id: Some("ada".into()),
        status: "Working".into(),
        ..Default::default()
    });
    let turn = Turn::new(ws, bk_core::Begin { chat_id: "c".into(), bot_id: "ada".into(), run_id: "dispatch".into(), ..Default::default() });
    ws.store().stop().await.unwrap();
    let mut action = operation(&turn, "recipient");
    for _ in 0..2 {
        assert_eq!(action.reserve(ws, &turn).await.unwrap_err().code(), Some("CHECK_EFFECT"));
    }
    drop(action);
    assert!(!ws.read().run("dispatch").unwrap().extra.has(EFFECTS));
    let mut next = operation(&turn, "recipient");
    assert_eq!(next.reserve(ws, &turn).await.unwrap_err().code(), Some("CHECK_EFFECT"));
}
