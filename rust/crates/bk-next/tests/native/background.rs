//! Run the actual compute guard from this test executable, so a separately
//! installed helper binary or a real provider is never required.
use super::*;

const GUARD: &str = "background::native_command_guard";

#[test]
fn native_command_guard() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--exact", GUARD, "--test-threads=1", "guard"] {
        std::process::exit(bk_compute::guard::main(&[]));
    }
}

fn compute(dir: &std::path::Path) -> Arc<bk_compute::Compute> {
    let helper = bk_compute::Helper::new(std::env::current_exe().unwrap(), vec!["--exact".into(), GUARD.into(), "--test-threads=1".into()]);
    bk_compute::Compute::open(dir, bk_compute::Options { helper, ..Default::default() }).unwrap()
}

async fn background(dir: &std::path::Path, command: &'static str) -> Replay {
    let replay = Replay::start_using(
        Wire::Responses,
        "/botkins/c/chatgpt/responses",
        move |index, _| if index == 1 { tool("shell", json!({"command":command,"background":true})) } else { answer("Started", ".") },
        Some(compute(dir)),
    )
    .await;
    let mut spec = replay.spec();
    spec.execution = Some(json!({"dir":dir,"run":"run","chat":"chat","bot":"owner-bot","interactive":true}));
    replay.rig.open_spec(spec).await;
    replay
}

#[tokio::test]
async fn an_approved_command_survives_its_turn_and_only_its_chat_can_stop_it() {
    let dir = tempfile::tempdir().unwrap();
    let replay = background(dir.path(), "printf ready > started && exec sleep 120").await;
    let rig = &replay.rig;
    let sent = timeout(Duration::from_secs(10), rig.send("chat", "t1", "Start it.")).await.unwrap().unwrap();
    assert_eq!(sent.text, "Started.");
    let started = std::path::Path::new(&rig.folder()).join("started");
    eventually("guard launched the command", || started.exists()).await;
    let events = rig.workspace.events("job.left_running");
    assert_eq!(events.len(), 1);
    let id = events[0].data["toolCallId"].as_str().unwrap();
    assert_ne!(id, "c1");
    assert_eq!(rig.workspace.events("tool.backgrounded")[0].data["toolCallId"], id);
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], true);
    let body = replay.requests();
    let result = body[1]["input"].as_array().unwrap().last().unwrap();
    assert_eq!(result["call_id"], "c1");
    assert!(result["output"].as_str().unwrap().contains("background"));
    rig.call(call::CLOSE, json!({"sessionId":"chat", "discard":false})).await.unwrap();
    let own = json!({"sessionId":"chat","id":id});
    let foreign = json!({"sessionId":"other","id":id});
    let query = json!({"jobs":[foreign,own]});
    assert_eq!(rig.call(call::JOBS, query.clone()).await.unwrap(), json!([null,{"running":true}]));
    assert_eq!(rig.call(call::STOP_JOB, foreign).await.unwrap(), false);
    assert!(rig.host.compute().unwrap().owns("run", id));
    let stopped = timeout(Duration::from_secs(10), rig.call(call::STOP_JOB, own)).await.unwrap().unwrap();
    assert_eq!(stopped, true);
    assert!(!rig.host.compute().unwrap().owns("run", id));
    let ended = rig.call(call::JOBS, query.clone()).await.unwrap();
    assert!(ended[1]["at"].is_number() && ended[1]["signal"].is_string());
    assert_eq!(rig.call(call::JOBS, query).await.unwrap(), json!([null, null]));
    rig.host.shutdown().await;
}

#[tokio::test]
async fn a_denied_background_command_never_takes_a_lease() {
    let dir = tempfile::tempdir().unwrap();
    let replay = background(dir.path(), "printf blocked > forbidden").await;
    let rig = &replay.rig;
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow": false})));
    rig.send("chat", "t1", "Do not run.").await.unwrap();
    assert!(rig.workspace.events("job.left_running").is_empty());
    assert!(rig.workspace.events("tool.backgrounded").is_empty());
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], false);
    assert_eq!(rig.host.compute().unwrap().rows("jobs"), 0);
    assert!(!std::path::Path::new(&rig.folder()).join("forbidden").exists());
    rig.host.shutdown().await;
}
