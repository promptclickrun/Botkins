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

#[tokio::test]
async fn waiting_for_a_started_command_resumes_with_one_scrubbed_result_after_steering_or_explicit_launch() {
    for (moved, phase) in [(false, None), (false, Some("commentary")), (true, None), (true, Some("final_answer"))] {
        let dir = tempfile::tempdir().unwrap();
        let replay = Replay::start_using(
            Wire::Responses,
            "/botkins/c/chatgpt/responses",
            move |index, _| match index {
                1 => tool(
                    "shell",
                    json!({"command":"echo sent >> effects; while [ ! -f release ]; do sleep 0.05; done; echo result=8123; cat hidden","background":!moved}),
                ),
                2 => {
                    let mut events = answer(if moved { "Noted, the tests are still running" } else { "Noted. I am waiting for the command to finish" }, ".");
                    if let Some(phase) = phase {
                        events.last_mut().unwrap()["response"]["output"][0]["phase"] = json!(phase);
                    }
                    events
                }
                _ => answer("Received the result", "."),
            },
            Some(compute(dir.path())),
        )
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.approval = "all".into();
        spec.execution = Some(json!({"dir":dir.path(),"run":"run","chat":"chat","bot":"owner-bot","interactive":true}));
        let folder = std::path::PathBuf::from(rig.folder());
        std::fs::write(folder.join("hidden"), "test-credential").unwrap();
        rig.call(call::SECRETS, json!({"texts":["test-credential"]})).await.unwrap();
        rig.open_spec(spec).await;
        let release = async {
            eventually("first side effect", || folder.join("effects").exists()).await;
            if moved {
                assert_eq!(rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Use the short report."}})).await.unwrap(), true);
            }
            eventually("the turn waits for the command", || !rig.workspace.events("session.background_wait").is_empty()).await;
            std::fs::write(folder.join("release"), "").unwrap();
        };
        let (sent, ()) = timeout(Duration::from_secs(15), async { tokio::join!(rig.send("chat", "t1", "Run it."), release) }).await.unwrap();
        assert_eq!(sent.unwrap().text, "Received the result.");
        assert_eq!(std::fs::read_to_string(folder.join("effects")).unwrap(), "sent\n");
        assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
        assert_eq!(rig.workspace.events("job.left_running").len(), 1);
        assert_eq!(rig.workspace.events("job.ended").len(), 1);
        let waits = rig.workspace.events("session.background_wait");
        assert_eq!(waits.len(), 1);
        assert_eq!(waits[0].data.get("phase").and_then(Value::as_str), phase);
        assert_eq!(waits[0].data.get("progress").and_then(Value::as_bool), phase.is_none().then_some(true));
        assert_eq!(rig.workspace.events("session.background_resumed").len(), 1);
        assert_eq!(rig.workspace.events("native.receipt").len(), 1);
        let requests = replay.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[1]["input"].to_string().contains("Use the short report."), moved);
        assert_eq!(requests[2]["input"].to_string().matches("result=8123\\n").count(), 1);
        assert!(!requests[2]["input"].to_string().contains("test-credential"));
        rig.host.shutdown().await;
    }
}

fn command_batch(commands: Vec<(&str, bool)>) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut stream = Vec::new();
    for (i, (command, needed)) in commands.into_iter().enumerate() {
        let args = json!({"command":command,"background":true,"requiredForAnswer":needed});
        let item =
            json!({"type":"function_call","id":format!("fc{i}"),"call_id":format!("c{i}"),"name":"shell","arguments":args.to_string(),"status":"completed"});
        stream.push(json!({"type":"response.output_item.done","output_index":i,"item":item}));
        rows.push(item);
    }
    let mut end = completed(&rows[0]);
    end["response"]["output"] = rows.into();
    stream.push(end);
    stream
}

#[tokio::test]
async fn required_commands_finish_before_synthesis_without_narration_or_waiting_for_a_detached_watcher() {
    if !bk_base::experiments::enabled("required-jobs") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let replay = Replay::start_using(
        Wire::Responses,
        "/botkins/c/chatgpt/responses",
        move |index, _| match index {
            1 => command_batch(vec![("printf 'fast=16'", true), ("sleep 0.2; printf 'slow=32'; exit 7", true), ("exec sleep 120", false)]),
            _ => answer("Checks finished", "."),
        },
        Some(compute(dir.path())),
    )
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "all".into();
    spec.execution = Some(json!({"dir":dir.path(),"run":"run","chat":"chat","bot":"owner-bot","interactive":true}));
    rig.open_spec(spec).await;
    let sent = timeout(Duration::from_secs(10), rig.send("chat", "t1", "Run the two checks and start the watcher.")).await.unwrap().unwrap();
    assert_eq!(sent.text, "Checks finished.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2, "no generation solely to announce a wait");
    let outputs: Vec<_> =
        requests[1]["input"].as_array().unwrap().iter().filter(|m| m["type"] == "function_call_output").filter_map(|m| m["output"].as_str()).collect();
    assert_eq!(outputs.iter().filter(|text| text.contains("fast=16")).count(), 1, "{outputs:?}");
    assert_eq!(outputs.iter().filter(|text| text.contains("slow=32") && text.contains("Exit code: 7")).count(), 1);
    assert_eq!(rig.workspace.events("job.ended").len(), 2);
    let launched = rig.workspace.events("job.left_running");
    assert_eq!(launched.len(), 3);
    let watcher = launched[2].data["toolCallId"].as_str().unwrap();
    assert_eq!(rig.call(call::STOP_JOB, json!({"sessionId":"chat","id":watcher})).await.unwrap(), true);
}

#[tokio::test]
async fn a_required_wait_is_interruptible_and_uses_no_second_generation_on_stop() {
    if !bk_base::experiments::enabled("required-jobs") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let replay = Replay::start_using(
        Wire::Responses,
        "/botkins/c/chatgpt/responses",
        move |index, _| match index {
            1 => command_batch(vec![("exec sleep 120", true)]),
            _ => answer("unexpected", "!"),
        },
        Some(compute(dir.path())),
    )
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "all".into();
    spec.execution = Some(json!({"dir":dir.path(),"run":"run","chat":"chat","bot":"owner-bot","interactive":true}));
    rig.open_spec(spec).await;
    let stop = async {
        eventually("subscribed", || !rig.workspace.events("session.background_wait").is_empty()).await;
        assert_eq!(replay.requests().len(), 1);
        timeout(Duration::from_secs(3), rig.call(call::ABORT, json!({"sessionId":"chat"}))).await.unwrap().unwrap();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check it."), stop) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "");
    assert_eq!(replay.requests().len(), 1);
    assert_eq!(rig.workspace.events("session.background_wait").len(), 1);
    let id = rig.workspace.events("job.left_running")[0].data["toolCallId"].as_str().unwrap().to_owned();
    eventually("the command ended", || !rig.host.compute().unwrap().owns("run", &id)).await;
}

#[tokio::test]
async fn a_correction_wakes_the_required_wait_without_relaunching_the_job() {
    if !bk_base::experiments::enabled("required-jobs") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let replay = Replay::start_using(
        Wire::Responses,
        "/botkins/c/chatgpt/responses",
        move |index, _| if index == 1 { command_batch(vec![("exec sleep 120", true)]) } else { answer("Started", ".") },
        Some(compute(dir.path())),
    )
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "all".into();
    spec.execution = Some(json!({"dir":dir.path(),"run":"run","chat":"chat","bot":"owner-bot","interactive":true}));
    rig.open_spec(spec).await;
    let steer = async {
        eventually("subscribed", || !rig.workspace.events("session.background_wait").is_empty()).await;
        assert_eq!(rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Leave the watcher running and reply now."}})).await.unwrap(), true);
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Run and wait."), steer) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "Started.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1]["input"].to_string().matches("Leave the watcher running").count(), 1);
    let launched = rig.workspace.events("job.left_running");
    assert_eq!(launched.len(), 1);
    let job = launched[0].data["toolCallId"].as_str().unwrap();
    assert_eq!(rig.call(call::STOP_JOB, json!({"sessionId":"chat","id":job})).await.unwrap(), true);
    rig.host.shutdown().await;
}
