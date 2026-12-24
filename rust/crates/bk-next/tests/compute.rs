//! The commands of a session as the ledger sees them: the token its shells are given, the call that is
//! told to the ledger, the stop that ends what a session started, and (as on Windows) the admission of
//! the engine's own shell by its permission and its receipt. Both ways are tried on every system.

mod support;

use std::sync::Arc;

use bk_compute::{Compute, Options as ComputeOptions, Request};
use bk_proto::session::{Spec, call};
use serde_json::{Value, json};
use support::*;

fn ledger(dir: &std::path::Path) -> Arc<Compute> {
    let options = ComputeOptions { helper: bk_compute::Helper::new("/usr/bin/true", Vec::new()), ..ComputeOptions::default() };
    Compute::open(dir.join("ledger"), options).expect("a ledger")
}

/// A host whose shells carry the session's token, as everywhere but on Windows. There the engine keeps its own shell, and
/// the tests further down ask for that.
async fn token_rig(compute: &Arc<Compute>) -> Rig {
    let held = compute.clone();
    Rig::with(move |options| {
        options.compute = Some(held);
        options.native_admission = false;
    })
    .await
}

fn working(rig: &Rig, compute: &Compute, id: &str) -> Spec {
    let mut spec = rig.spec(id);
    spec.execution = Some(json!({"dir": compute.dir().to_string_lossy(), "bot": "bot-1", "run": "run-1", "project": null, "chat": id, "interactive": true}));
    spec
}

/// The variables the engine was last given for its shells.
fn variables(rig: &Rig) -> Value {
    rig.fake.requests_to("PUT", "/environment").last().map(|put| put.body["variables"].clone()).unwrap_or(Value::Null)
}

/// Whether the rules the engine was last given ask for every shell command.
fn asks_for_shell(rig: &Rig) -> bool {
    let rules = rig.fake.requests().into_iter().rev().find_map(|request| request.body.get("permissions").cloned()).unwrap_or(Value::Null);
    rules.as_array().is_some_and(|rules| rules.iter().any(|rule| rule["action"] == "shell" && rule["effect"] == "ask"))
}

/// A turn that waits at `gate` once the engine was told its session's variables.
fn gated(rig: &Rig, id: &'static str, mut steps: Vec<Step>) -> tokio::task::JoinHandle<bk_next::failure::Outcome<Value>> {
    let mut all = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({})), Step::Gate("go")];
    all.append(&mut steps);
    rig.fake.script(all);
    let host = rig.host.clone();
    tokio::spawn(async move {
        bk_next::dispatch(&host, call::SEND, json!({"sessionId": id, "turn": "t", "message": {"prompt": "go"}}), tokio_util::sync::CancellationToken::new())
            .await
    })
}

#[tokio::test]
async fn a_session_has_its_own_token_and_the_hashed_ids_of_what_it_works_for() {
    let dir = tempfile::tempdir().expect("a folder");
    let compute = ledger(dir.path());
    let rig = token_rig(&compute).await;
    rig.open_spec(working(&rig, &compute, "chat-a")).await;
    rig.fake.script(reply("One."));
    rig.send("chat-a", "t1", "hi").await.expect("a reply");
    let first = variables(&rig);
    let token = first["BOTKINS_EXEC_TOKEN"].as_str().expect("a token").to_owned();
    assert_eq!(token.len(), 36);
    let owner: Value = serde_json::from_str(first["BOTKINS_EXEC_OWNER"].as_str().expect("an owner")).expect("json");
    assert_eq!(owner["bot"], bk_compute::key("bot-1").expect("a key"));
    assert_eq!(owner["chat"], bk_compute::key("chat-a").expect("a key"));
    assert_eq!(owner["project"], Value::Null);
    assert_eq!(owner["interactive"], true);
    // It asks, so that its start is saved before it acts. That alone reserves nothing.
    assert!(asks_for_shell(&rig) && compute.live().is_empty());
    // Another session is another token; a host without a ledger gives none.
    rig.open_spec(working(&rig, &compute, "chat-b")).await;
    rig.fake.script(reply("Two."));
    rig.send("chat-b", "t2", "hi").await.expect("a reply");
    assert_ne!(variables(&rig)["BOTKINS_EXEC_TOKEN"], json!(token));
    let plain = Rig::new().await;
    plain.open("chat-c").await;
    plain.fake.script(reply("Three."));
    plain.send("chat-c", "t3", "hi").await.expect("a reply");
    assert!(variables(&plain).get("BOTKINS_EXEC_TOKEN").is_none());
}

#[tokio::test]
async fn a_shell_call_is_told_to_the_ledger_and_a_failed_turn_ends_what_the_session_started() {
    let dir = tempfile::tempdir().expect("a folder");
    let compute = ledger(dir.path());
    let rig = token_rig(&compute).await;
    rig.open_spec(working(&rig, &compute, "chat-d")).await;
    let steps = vec![
        Step::Event("session.tool.called", json!({"id": "call-1", "name": "shell", "input": {"command": "make test", "background": false}})),
        Step::Sleep(100),
        Step::Event("session.execution.failed", json!({"error": {"message": "the engine broke"}})),
    ];
    let sending = gated(&rig, "chat-d", steps);
    eventually("the session's variables reached the engine", || variables(&rig).get("BOTKINS_EXEC_TOKEN").is_some()).await;
    let token = variables(&rig)["BOTKINS_EXEC_TOKEN"].as_str().expect("a token").to_owned();
    let lease = compute
        .acquire(&Request { token: Some(token.clone()), kind: "test".into(), bot: Some("bot-1".into()), ..Request::default() }, None)
        .await
        .expect("a lease");
    assert!(!lease.cancelled());
    rig.fake.open_gate("go");
    assert!(sending.await.expect("joined").is_err());
    // The call was told to the ledger before the shell asked for it, and it was taken once.
    let claimed = compute.claim(&token, "make test").expect("the call was told");
    assert_eq!((claimed.tool.as_str(), claimed.background), (bk_compute::key("call-1").expect("a key").as_str(), false));
    assert!(compute.claim(&token, "make test").is_none());
    // The failure ended what the session had started.
    assert!(lease.cancelled());
}

#[tokio::test]
async fn a_stop_ends_what_the_session_started() {
    let dir = tempfile::tempdir().expect("a folder");
    let compute = ledger(dir.path());
    let rig = token_rig(&compute).await;
    rig.open_spec(working(&rig, &compute, "chat-e")).await;
    let sending = gated(&rig, "chat-e", vec![Step::Gate("never")]);
    eventually("the session's variables reached the engine", || variables(&rig).get("BOTKINS_EXEC_TOKEN").is_some()).await;
    let token = variables(&rig)["BOTKINS_EXEC_TOKEN"].as_str().expect("a token").to_owned();
    let lease = compute.acquire(&Request { token: Some(token), kind: "test".into(), ..Request::default() }, None).await.expect("a lease");
    rig.fake.open_gate("go");
    eventually("the message went out", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(!lease.cancelled());
    rig.call(call::ABORT, json!({"sessionId": "chat-e"})).await.expect("aborted");
    tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a stopped turn is not a failure");
    assert!(lease.cancelled());
}

fn shell_permission(call_id: &str, command: &str) -> Vec<Step> {
    vec![
        Step::Event("session.tool.called", json!({"id": call_id, "name": "shell", "input": {"command": command}})),
        Step::Event("permission.asked", json!({"id": format!("perm-{call_id}"), "action": "shell", "resources": [command], "source": {"id": call_id}})),
    ]
}

async fn native_rig(dir: &std::path::Path) -> (Rig, Arc<Compute>) {
    let compute = ledger(dir);
    let held = compute.clone();
    let rig = Rig::with(move |options| {
        options.compute = Some(held);
        options.native_admission = true;
    })
    .await;
    (rig, compute)
}

#[tokio::test]
async fn the_engines_own_shell_is_asked_for_and_holds_capacity_from_its_permission_to_its_receipt() {
    let dir = tempfile::tempdir().expect("a folder");
    let (rig, compute) = native_rig(dir.path()).await;
    rig.open_spec(working(&rig, &compute, "chat-f")).await;
    let mut steps = shell_permission("call-1", "cargo test");
    steps.push(Step::Sleep(300));
    steps.push(Step::Gate("receipt"));
    steps.push(Step::Event("session.tool.success", json!({"id": "call-1"})));
    steps.extend(text("Done."));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    let sending = gated(&rig, "chat-f", steps);
    rig.fake.open_gate("go");
    eventually("the permission was answered", || !rig.fake.requests_to("POST", "/permission/perm-call-1/reply").is_empty()).await;
    // Every shell command comes to Botkins, even when the person approved everything; and there is no token.
    assert!(asks_for_shell(&rig));
    assert!(variables(&rig).get("BOTKINS_EXEC_TOKEN").is_none());
    assert_eq!(rig.fake.requests_to("POST", "/permission/perm-call-1/reply")[0].body["decision"], "once");
    let held = compute.live();
    assert_eq!(held.len(), 1, "{held:?}");
    assert_eq!(held[0]["tool"], json!(bk_compute::key("call-1").expect("a key")));
    assert_eq!(held[0]["reason"], "Managed by the provider", "{held:?}");
    rig.fake.open_gate("receipt");
    tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a reply");
    // The receipt ended the job, as one whose processes cannot be vouched for.
    assert!(compute.live().is_empty());
    let all = compute.view();
    let states: Vec<&str> = all["jobs"].as_array().into_iter().flatten().filter_map(|job| job["state"].as_str()).collect();
    assert_eq!(states, ["cleanup uncertain"]);
}

/// The engine ends the processes of its own shell (`real_engine.rs`). The harness gives back what they held, and tells
/// the engine to stop.
#[tokio::test]
async fn a_stop_releases_what_the_engines_own_shell_holds() {
    let dir = tempfile::tempdir().expect("a folder");
    let (rig, compute) = native_rig(dir.path()).await;
    rig.open_spec(working(&rig, &compute, "chat-h")).await;
    let mut steps = shell_permission("call-2", "cargo test");
    steps.push(Step::Gate("never"));
    let sending = gated(&rig, "chat-h", steps);
    rig.fake.open_gate("go");
    eventually("the permission was answered", || !rig.fake.requests_to("POST", "/permission/perm-call-2/reply").is_empty()).await;
    assert_eq!(compute.live().len(), 1);
    rig.call(call::ABORT, json!({"sessionId": "chat-h"})).await.expect("aborted");
    tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a stopped turn is not a failure");
    assert!(compute.live().is_empty(), "{:?}", compute.live());
    assert!(!rig.fake.requests_to("POST", "/interrupt").is_empty());
}

#[tokio::test]
async fn a_command_that_cannot_be_admitted_is_refused_in_the_words_of_the_javascript() {
    let dir = tempfile::tempdir().expect("a folder");
    let (rig, compute) = native_rig(dir.path()).await;
    rig.open_spec(working(&rig, &compute, "chat-g")).await;
    // A closed ledger cannot give a lease.
    compute.close();
    let mut steps = shell_permission("call-9", "cargo build");
    steps.push(Step::Sleep(300));
    steps.extend(text("Done."));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script({
        let mut all = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({}))];
        all.extend(steps);
        all
    });
    rig.send("chat-g", "t", "build it").await.expect("a reply");
    // The first look at this process takes Windows a moment, so the answer can come after the engine's last words.
    eventually("the permission was answered", || !rig.fake.requests_to("POST", "/permission/perm-call-9/reply").is_empty()).await;
    let reply = &rig.fake.requests_to("POST", "/permission/perm-call-9/reply")[0].body;
    assert_eq!(reply["decision"], "reject");
    assert_eq!(reply["message"], "Could not reserve computer resources.");
}
