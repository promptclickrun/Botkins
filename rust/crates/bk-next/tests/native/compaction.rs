use super::*;

async fn opened(replay: &Replay) {
    let mut spec = replay.spec();
    spec.established = true;
    spec.has_replies = true;
    spec.compaction = json!({"triggerPercent":80,"keepPercent":5});
    *replay.rig.workspace.history.lock().unwrap() = vec![
        json!({"runId":"r1","role":"user","text":"unverified draft"}),
        json!({"runId":"r1","role":"assistant","text":"older answer"}),
        json!({"runId":"r2","role":"user","text":"another draft"}),
        json!({"runId":"r2","role":"assistant","text":format!("recent answer {}", "b".repeat(40_000))}),
    ];
    replay.rig.open_spec(spec).await;
}

fn append_user(replay: &Replay) {
    replay.rig.workspace.history.lock().unwrap().push(json!({"runId":"r3","role":"user","text":"continue"}));
}

#[tokio::test]
async fn manual_summary_is_quiet_and_replaces_only_the_earlier_prefix() {
    let replay = Replay::start(|step, _| if step == 1 { answer("saved ", "summary") } else { answer("Done", ".") }).await;
    opened(&replay).await;
    let rig = &replay.rig;
    rig.call(call::COMPACT, json!({"sessionId":"chat"})).await.unwrap();
    assert!(rig.workspace.events("assistant.message_delta").is_empty());
    append_user(&replay);
    rig.send("chat", "t3", "continue").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["tools"], json!([]));
    let summary = requests[0]["input"].to_string();
    assert!(summary.contains("older answer") && summary.contains("recent answer"));
    assert!(!summary.contains("unverified draft"));
    let sent = requests[1]["input"].to_string();
    assert!(sent.contains("saved summary") && sent.contains("recent answer") && sent.contains("continue"));
    assert!(!sent.contains("older answer"));
}

#[tokio::test]
async fn failed_summary_keeps_the_next_request_intact() {
    let replay = Replay::start(|step, _| if step == 1 { vec![] } else { answer("Done", ".") }).await;
    opened(&replay).await;
    let rig = &replay.rig;
    rig.call(call::COMPACT, json!({"sessionId":"chat"})).await.expect_err("terminated before completion");
    append_user(&replay);
    rig.send("chat", "t3", "continue").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    let sent = requests[1]["input"].to_string();
    assert!(sent.contains("older answer") && sent.contains("recent answer"));
    assert!(!sent.contains("Earlier conversation summary"));
}

#[tokio::test]
async fn automatic_summary_waits_for_the_configured_boundary_and_keeps_tool_pairs() {
    for (tokens, due) in [(159_999, false), (160_000, true)] {
        let replay = Replay::start(move |step, body| {
            if step == 1 {
                let mut frames = probe(body);
                frames.last_mut().unwrap()["response"]["usage"]["input_tokens"] = json!(tokens - 4);
                frames
            } else if due && step == 2 {
                answer("auto ", "summary")
            } else {
                answer("Done", ".")
            }
        })
        .await;
        opened(&replay).await;
        append_user(&replay);
        replay.rig.send("chat", "t3", "continue").await.unwrap();
        let requests = replay.requests();
        assert_eq!(requests.len(), if due { 3 } else { 2 });
        assert!(requests[0]["input"].to_string().contains("older answer"));
        let continuation = &requests.last().unwrap()["input"];
        let sent = continuation.to_string();
        assert_eq!(sent.contains("older answer"), !due);
        assert_eq!(sent.contains("auto summary"), due);
        assert!(sent.contains("recent answer"));
        let items = continuation.as_array().unwrap();
        assert_eq!(items[items.len() - 2]["type"], "function_call");
        assert_eq!(items.last().unwrap()["type"], "function_call_output");
    }
}

#[tokio::test]
async fn idle_summary_resolves_the_configured_provider_without_a_source() {
    let replay = Replay::start(|_, _| answer("saved ", "summary")).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.compaction = json!({"model":{"provider":"codex","model":"m1","reasoningEffort":"low"}});
    *rig.workspace.history.lock().unwrap() =
        vec![json!({"runId":"r1","role":"assistant","text":"earlier"}), json!({"runId":"r2","role":"user","text":"current"})];
    rig.open_spec(spec).await;
    rig.call(call::COMPACT, json!({"sessionId":"chat"})).await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["reasoning"]["effort"], "low");
    let prompt = requests[0]["input"].to_string();
    assert!(prompt.contains("earlier"));
    assert!(!prompt.contains("current"));
}
