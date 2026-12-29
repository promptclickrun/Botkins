//! Each boundary is explicit. No test depends on racing a sleep against a
//! model response, or ever sends anything off this computer.
use super::*;

async fn correct(rig: &Rig) {
    let taken = rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Draft only. Do not send."}})).await.unwrap();
    assert_eq!(taken, true);
}

fn actions(rig: &Rig) -> usize {
    rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { .. })).count()
}

fn paired(body: &Value, expected: usize) {
    let items = body["input"].as_array().unwrap();
    let mut calls = Vec::new();
    let mut results = Vec::new();
    for item in items {
        if item["type"] == "function_call" {
            calls.push(&item["call_id"]);
        }
        if item["type"] == "function_call_output" {
            results.push(&item["call_id"]);
        }
    }
    assert_eq!(calls, results);
    assert_eq!(calls.len(), expected);
    assert_eq!(body["input"].to_string().matches("Draft only. Do not send.").count(), 1);
}

fn pair(body: &Value) -> Vec<Value> {
    let first = probe(body)[0]["item"].clone();
    let mut second = first.clone();
    second["id"] = "fc2".into();
    second["call_id"] = "c2".into();
    let mut done = completed(&first);
    done["response"]["output"] = json!([first, second]);
    vec![done]
}

#[tokio::test]
async fn a_correction_after_the_start_record_stops_an_unstarted_write_and_pairs_its_output() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Draft", " saved.") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let gate = CancellationToken::new();
    *rig.workspace.hold_started.lock().unwrap() = Some(gate.clone());
    let inject = async {
        eventually("saving a write", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. }))).await;
        correct(rig).await;
        gate.cancel();
    };
    let (sent, ()) = tokio::join!(rig.send("chat", "t1", "Send the report."), inject);
    assert_eq!(sent.unwrap().text, "Draft saved.");
    assert_eq!(actions(rig), 0);
    assert_eq!(replay.requests().len(), 2);
    paired(&replay.requests()[1], 1);
}

#[tokio::test]
async fn a_correction_withdraws_the_open_permission_and_does_not_wait_for_its_answer() {
    let replay = Replay::start(|step, _| if step == 1 { tool("write", json!({"path":"wrong","content":"never"})) } else { answer("Draft", " only.") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    *rig.workspace.hold.lock().unwrap() = Some(CancellationToken::new());
    let inject = async {
        eventually("open approval", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(_)))).await;
        correct(rig).await;
    };
    let (sent, ()) = timeout(Duration::from_secs(8), async { tokio::join!(rig.send("chat", "t1", "Send the report."), inject) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "Draft only.");
    assert!(!std::path::Path::new(&rig.folder()).join("wrong").exists());
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. })));
    paired(&replay.requests()[1], 1);
}

#[tokio::test]
async fn an_already_started_call_settles_once_and_no_later_node_or_program_action_runs() {
    for code in [false, true] {
        let replay = Replay::start(move |step, body| match step {
            1 if code => code_mode::execute(body, "await tools.botkins_probe({}); return await tools.botkins_probe({});"),
            1 => pair(body),
            _ => answer("One operation ", "had started."),
        })
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.code_mode = code;
        rig.open_spec(spec).await;
        let gate = CancellationToken::new();
        *rig.workspace.hold.lock().unwrap() = Some(gate.clone());
        let inject = async {
            eventually("first call dispatched", || actions(rig) == 1).await;
            correct(rig).await;
            gate.cancel();
        };
        let (sent, ()) = tokio::join!(rig.send("chat", "t1", "Send the report."), inject);
        assert_eq!(sent.unwrap().text, "One operation had started.");
        assert_eq!(actions(rig), 1);
        assert_eq!(replay.requests().len(), 2);
        paired(&replay.requests()[1], if code { 1 } else { 2 });
    }
}

#[tokio::test]
async fn tool_only_stream_is_interrupted_even_if_the_server_never_sends_text() {
    let replay = Replay::start(|step, body| match step {
        1 => vec![probe(body).remove(0), json!({"holdStream":true})],
        _ => answer("Just ", "the draft."),
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let inject = async {
        eventually("waiting for final SSE event", || replay.requests().len() == 1).await;
        correct(rig).await;
    };
    let send = rig.call(call::SEND, json!({"sessionId":"chat","turn":"one","message":{"prompt":"Send it.","measureOutcomes":true}}));
    let (sent, ()) = timeout(Duration::from_secs(8), async { tokio::join!(send, inject) }).await.unwrap();
    assert_eq!(sent.unwrap()["text"], "Just the draft.");
    assert_eq!(actions(rig), 0);
    paired(&replay.requests()[1], 0);
    let trace = measured(rig);
    assert_eq!((trace["attempts"].as_u64(), trace["accepted"].as_u64()), (Some(2), Some(1)));
    assert_eq!(trace["rows"][0]["revision"], 0);
    assert_eq!(trace["rows"][1]["revision"], 1);
}

#[tokio::test]
async fn the_goal_reviewer_discards_an_outdated_decision_and_sees_the_updated_request() {
    let replay = Replay::start(|n, _| match n {
        1 => answer("Initial ", "plan."),
        2 => vec![answer(r#"{"status":"continue","#, r#""reason":"Send a copy"}"#).remove(0), json!({"holdStream":true})],
        3 => answer("Draft ", "only."),
        4 => answer(r#"{"status":"complete","#, r#""reason":"Draft verified"}"#),
        _ => panic!("unexpected extra sample"),
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let inject = async {
        eventually("first review", || replay.requests().len() == 2).await;
        correct(rig).await;
    };
    let send = rig.call(
        call::SEND,
        json!({"sessionId":"chat","turn":"one","message":{"prompt":"Prepare a report.","measureOutcomes":true,"goal":{"objective":"Report"}}}),
    );
    let (sent, ()) = timeout(Duration::from_secs(8), async { tokio::join!(send, inject) }).await.unwrap();
    sent.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 4);
    assert!(!requests[2]["input"].to_string().contains("Send a copy"));
    assert!(requests[3]["input"].to_string().contains("Draft only. Do not send."));
    assert_eq!(rig.workspace.events("session.goal").len(), 1);
    let trace = measured(rig);
    assert_eq!(trace["rows"][1]["accepted"], false);
    assert_eq!(trace["rows"][3]["purpose"], "verification");
    assert_eq!(trace["rows"][3]["revision"], 1);
}

#[tokio::test]
async fn a_hundred_seeded_corrections_never_duplicate_or_start_a_superseded_call() {
    let replay = Replay::start(|n, body| if n % 2 == 1 { pair(body) } else { answer("Updated", ".") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let mut started = 0;
    for seed in 0..100 {
        let gate = CancellationToken::new();
        let first_dispatched = (seed * 1031 + 7) % 11 < 5;
        *rig.workspace.hold_started.lock().unwrap() = (!first_dispatched).then(|| gate.clone());
        *rig.workspace.hold.lock().unwrap() = first_dispatched.then(|| gate.clone());
        let before = rig.workspace.log().len();
        let inject = async {
            eventually("at admission", || {
                rig.workspace.log()[before..].iter().any(|entry| match entry {
                    Seen::Tool { .. } => first_dispatched,
                    Seen::Started { .. } => !first_dispatched,
                    _ => false,
                })
            })
            .await;
            for _ in 0..((seed * 761 + 1) % 13) {
                tokio::task::yield_now().await;
            }
            correct(rig).await;
            gate.cancel();
        };
        let id = format!("t{seed}");
        let (sent, ()) = tokio::join!(rig.send("chat", &id, "Send both."), inject);
        assert_eq!(sent.unwrap().text, "Updated.");
        started += usize::from(first_dispatched);
        assert_eq!(actions(rig), started, "seed {seed}");
        paired(replay.requests().last().unwrap(), 2);
    }
    assert_eq!(replay.requests().len(), 200);
}

#[tokio::test]
async fn a_compatible_result_reaches_the_updated_turn_once() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Both ", "checked.") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let gate = CancellationToken::new();
    *rig.workspace.hold.lock().unwrap() = Some(gate.clone());
    let add = async {
        eventually("read dispatched", || actions(rig) == 1).await;
        let accepted = rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Also include the source."}})).await.unwrap();
        assert_eq!(accepted, true);
        gate.cancel();
    };
    let (sent, ()) = tokio::join!(rig.send("chat", "t1", "Check the report."), add);
    assert_eq!(sent.unwrap().text, "Both checked.");
    assert_eq!(actions(rig), 1);
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    let input = requests[1]["input"].as_array().unwrap();
    assert_eq!(input.iter().filter(|item| item["type"] == "function_call_output").count(), 1);
    assert_eq!(requests[1]["input"].to_string().matches("Also include the source.").count(), 1);
}
