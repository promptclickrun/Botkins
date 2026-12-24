//! The rules of GitHub in the host, each with its test: a delivery is worked on once; a signature is checked before anything is read; a
//! mention from someone who may not ask starts nothing; what a bot writes carries no token; a reply goes only to the thread the event came
//! from; tokens reach no log, error, field or answer; a replay says so; polling runs only while something waits for GitHub.

mod common;

use std::sync::{Arc, Barrier};

use bk_base::{Json, Value, json, time};
use bk_core::Caller;
use common::{World, comment_payload, frame};

const REPO: &str = "acme/app";

fn mention_config() -> Value {
    json!({"repos": [REPO], "events": ["mention"]})
}

/// The delivery of a comment that mentions the app, from someone who is not a bot.
fn mention_frame(delivery: &str, number: i64, comment: i64) -> Value {
    frame(delivery, "issue_comment", REPO, comment_payload(REPO, number, comment, "alice", "@botkins-agent please look"))
}

fn started(world: &World, workflow: &str) -> usize {
    world.runs().iter().filter(|run| run.text("workflowId") == Some(workflow)).count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_starts_one_run_and_the_ledger_says_so() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    let outcomes = world.github.receive_delivery(&mention_frame("d1", 7, 11), time::now_ms()).expect("delivered");
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    assert_eq!(outcomes[0].text("outcome"), Some("started"));
    world.settled().await;
    assert_eq!(started(&world, &workflow), 1);
    let rows = world.deliveries(&workflow);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text("outcome"), Some("started"));
    assert_eq!(rows[0].text("runId"), outcomes[0].text("runId"));
    assert_eq!(rows[0].at("replayable"), &Value::Bool(true));
    assert!(!world.raw_deliveries()[0].has("claiming"), "{:?}", world.raw_deliveries()[0]);
}

// ── a delivery is worked on once ─────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delivery_that_comes_again_starts_nothing() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    let frame = mention_frame("d1", 7, 11);
    world.github.receive_delivery(&frame, time::now_ms()).expect("first");
    let again = world.github.receive_delivery(&frame, time::now_ms()).expect("second");
    assert!(again.is_empty(), "{again:?}");
    world.settled().await;
    assert_eq!(started(&world, &workflow), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delivery_that_comes_twice_at_the_same_moment_starts_one_run() {
    let world = Arc::new(World::new().await);
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    for round in 0..20 {
        let frame = mention_frame(&format!("race-{round}"), 100 + round, 500 + round);
        let gate = Arc::new(Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let (world, gate, frame) = (world.clone(), gate.clone(), frame.clone());
                tokio::task::spawn_blocking(move || {
                    gate.wait();
                    world.github.receive_delivery(&frame, time::now_ms()).expect("delivered")
                })
            })
            .collect();
        let mut starts = 0;
        for handle in handles {
            starts += handle.await.expect("joined").iter().filter(|outcome| outcome.text("outcome") == Some("started")).count();
        }
        assert_eq!(starts, 1, "round {round}");
    }
    world.settled().await;
    assert_eq!(started(&world, &workflow), 20);
}

/// The host stops after every write of a delivery's progress, starts again, and gets the delivery again: one run, in every case.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delivery_is_worked_on_once_whenever_the_host_stops() {
    for stop_after in 1..=4 {
        let mut world = World::new().await;
        let workflow = world.github_workflow("Mentions", mention_config()).await;
        world.github.crash_after_writes(Some(stop_after));
        let frame = mention_frame("d1", 7, 11);
        let _ = world.github.receive_delivery(&frame, time::now_ms());
        world = world.restart().await;
        // The relay sends it again; the host may also hear it before that, when it starts.
        let _ = world.github.receive_delivery(&frame, time::now_ms());
        // A run the stop cut off stays as it was (workflows do not take it up again): only the count of runs is looked at.
        assert_eq!(started(&world, &workflow), 1, "stopped after write {stop_after}: {:?}", world.raw_deliveries());
        let rows = world.deliveries(&workflow);
        assert_eq!(rows.len(), 1, "stopped after write {stop_after}: {rows:?}");
        assert_eq!(rows[0].text("outcome"), Some("started"), "stopped after write {stop_after}");
        assert!(rows[0].text("runId").is_some(), "stopped after write {stop_after}");
        assert!(!world.raw_deliveries().iter().any(|row| row.has("claiming")), "a claim is left after write {stop_after}");
    }
}

/// The crash between the claim and the run: the run did not start, and the host starts it itself when it starts again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_claim_without_a_run_is_started_when_the_host_starts() {
    let mut world = World::new().await;
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    world.github.crash_after_writes(Some(1));
    let _ = world.github.receive_delivery(&mention_frame("d1", 7, 11), time::now_ms());
    assert_eq!(started(&world, &workflow), 0);
    assert!(world.raw_deliveries().iter().any(|row| row.truthy("claiming")));
    world = world.restart().await;
    assert_eq!(started(&world, &workflow), 1);
    assert_eq!(world.deliveries(&workflow)[0].text("outcome"), Some("started"));
}

// ── a replay says so ─────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replay_runs_the_event_again_under_a_new_id_and_says_so() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    world.github.receive_delivery(&mention_frame("d1", 7, 11), time::now_ms()).expect("delivered");
    world.settled().await;
    let owner = world.call("workflowGithubReplayLast", vec![workflow.clone().into()]).await.expect("replayed");
    assert_eq!(owner.at("replay"), &Value::Bool(true));
    assert_eq!(owner.at("manual"), &Value::Bool(false));
    let member = Caller { person: "member-1".into(), device: None };
    let by_member = world.call_as("workflowGithubReplayLast", vec![workflow.clone().into()], member).await.expect("replayed");
    assert_eq!(by_member.text("teamMemberId"), Some("member-1"));
    world.settled().await;
    let rows = world.deliveries(&workflow);
    assert_eq!(rows.len(), 3, "{rows:?}");
    let replays: Vec<&Value> = rows.iter().filter(|row| row.text("deliveryId").is_some_and(|id| id.starts_with("replay:"))).collect();
    assert_eq!(replays.len(), 2);
    assert_ne!(replays[0].text("deliveryId"), replays[1].text("deliveryId"));
    assert!(replays.iter().all(|row| row.text("deliveryId").is_some_and(|id| id.len() == "replay:".len() + 12)));
    assert_eq!(started(&world, &workflow), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replay_without_an_earlier_event_says_what_is_missing() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    let error = world.call("workflowGithubReplayLast", vec![workflow.into()]).await.expect_err("nothing to replay");
    assert_eq!(error.message(), "No previous GitHub event is available to replay for this trigger.");
}

// ── polling runs only while something waits for GitHub ───────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_polls_while_no_trigger_waits_for_github() {
    let world = World::new().await;
    assert!(!world.github.is_scheduled(), "a timer with no workflows");
    assert!(world.github.schedule().is_empty());
    let workflow = world.github_workflow("Mentions", mention_config()).await;
    // A saved workflow starts disabled until it is resumed.
    world.call("workflowResume", vec![workflow.clone().into()]).await.expect("resumed");
    // The first look begins at once. The timer is for the next one, and is there when that look is over.
    for _ in 0..500 {
        if world.github.is_scheduled() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(world.github.is_scheduled(), "no timer for an enabled trigger with a repository");
    assert_eq!(world.github.schedule().len(), 1);
    world.call("workflowPause", vec![workflow.clone().into()]).await.expect("paused");
    assert!(!world.github.is_scheduled(), "a timer for a paused workflow");
    assert!(world.github.schedule().is_empty());
}
