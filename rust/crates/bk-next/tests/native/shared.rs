//! Native chat history through the same local gateway as the harness integration tests.
use super::*;

#[tokio::test]
async fn authorized_member_and_channel_turns_preserve_their_own_speaker() {
    for (speaker, channel) in [("Team member: Pat", false), ("External channel (untrusted)", true)] {
        let replay = Replay::start(|_, _| answer("Acknowledged", ".")).await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.established = true;
        spec.has_replies = true;
        spec.more.insert("sharedChat".into(), json!(true));
        spec.bot_id = None;
        spec.sources_only = channel;
        *rig.workspace.native_access.lock().unwrap() = Some("scope".into());
        *rig.workspace.history.lock().unwrap() =
            vec![json!({"role":"user","runId":"one","text":"Remember the number 17","speaker":speaker,"senderDigest":"a".repeat(64)})];
        rig.open_spec(spec).await;
        rig.send("chat", "one", &format!("[{speaker}] Remember the number 17")).await.unwrap();
        rig.workspace
            .history
            .lock()
            .unwrap()
            .extend([json!({"role":"assistant","runId":"one","text":"Acknowledged."}), json!({"role":"user","runId":"two","text":"Which number?"})]);
        rig.send("chat", "two", "Which number?").await.unwrap();
        let requests = replay.requests();
        assert_eq!(requests.len(), 2);
        let prior = requests[1]["input"][0].to_string();
        assert!(prior.contains(speaker) && prior.contains("Remember the number 17"), "{prior}");
        assert!(!prior.contains("senderDigest"));
        if channel {
            assert!(!requests[1]["tools"].as_array().unwrap().iter().any(|tool| tool["name"] == "shell"));
        }
    }
}

#[tokio::test]
async fn access_withdrawn_after_a_tool_stops_the_next_provider_request() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Never", " sent") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.more.insert("sharedChat".into(), json!(true));
    *rig.workspace.native_access.lock().unwrap() = Some("original audience".into());
    let workspace = Arc::downgrade(&rig.workspace);
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(move |_| {
        *workspace.upgrade().unwrap().native_access.lock().unwrap() = None;
        ToolAnswer { content: vec![json!({"type":"text","text":"private result"})], is_error: false }
    }));
    rig.open_spec(spec).await;
    rig.send("chat", "one", "Inspect").await.expect_err("access revoked");
    assert_eq!(replay.requests().len(), 1);
}

#[tokio::test]
async fn a_successful_post_hook_runs_once_and_its_scrubbed_result_reaches_the_next_generation() {
    let replay = Replay::start(|step, _| if step == 1 { tool("list", json!({"path":"."})) } else { answer("Done", ".") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.plugin_hooks = vec!["onPostToolUse".into()];
    spec.plugin_revision = "approved".into();
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":true})));
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|_| json!({"modifiedResult":"filtered redact-me-please"})));
    rig.call(call::SECRETS, json!({"texts":["redact-me-please"]})).await.unwrap();
    rig.open_spec(spec).await;
    rig.send("chat", "one", "List files").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    let output = requests[1]["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap();
    assert!(output.contains("filtered") && !output.contains("redact-me-please"), "{output}");
    assert_eq!(rig.workspace.log().iter().filter(|e| matches!(e, Seen::Hook { hook,.. } if hook=="onPostToolUse")).count(), 1);
}

#[tokio::test]
async fn a_provider_switch_and_side_question_replay_safe_history_without_trusting_legacy_prompts() {
    let replay = Replay::start(|step, _| if step == 1 { answer("Saved", ".") } else { answer("Private side", " answer.") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    // After a provider switch the old runner has no thread to resume.
    spec.established = false;
    spec.has_replies = false;
    spec.more.insert("nativeHistoryRequired".into(), json!(true));
    *rig.workspace.native_access.lock().unwrap() = Some("owner scope".into());
    *rig.workspace.history.lock().unwrap() = vec![
        json!({"role":"user","runId":"legacy","eventId":"event","text":"unverified draft"}),
        json!({"role":"assistant","runId":"legacy","text":"Prior answer","tool_calls":[{"name":"shell"}]}),
        json!({"role":"user","runId":"now","text":"Save this number 17"}),
    ];
    let opened = rig.open_spec(spec).await;
    assert_eq!(opened["nativeHistory"], true);
    rig.send("chat", "now", "Save this number 17").await.unwrap();
    rig.workspace.history.lock().unwrap().push(json!({"role":"assistant","runId":"now","text":"Saved."}));
    let side = rig.call(call::SIDE_QUESTION, json!({"sessionId":"chat","question":"Which number?"})).await.unwrap();
    assert_eq!(side, "Private side answer.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    for request in &requests {
        let input = request["input"].to_string();
        assert!(input.contains("Prior answer") && input.contains("Save this number 17"), "{input}");
        assert!(!input.contains("unverified draft") && !input.contains("tool_calls"), "{input}");
    }
    assert_eq!(requests[1]["tools"], json!([]));
    assert!(requests[1]["input"].to_string().contains("Which number?"));
    assert!(requests[1]["input"].to_string().contains("Saved."));
    assert!(!rig.workspace.log().iter().any(|e| matches!(e, Seen::Tool { .. })));
}

#[tokio::test]
async fn failed_native_calls_run_failure_hooks_once_and_redact_their_guidance() {
    let replay = Replay::start(|step, _| if step == 1 { tool("read", json!({"filePath":"missing-file"})) } else { answer("Done", ".") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.plugin_hooks = vec!["onPostToolUseFailure".into()];
    spec.plugin_revision = "approved".into();
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":true})));
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|_| json!({"additionalContext":"filtered redact-me-please"})));
    rig.call(call::SECRETS, json!({"texts":["redact-me-please"]})).await.unwrap();
    rig.open_spec(spec).await;
    rig.send("chat", "one", "Check file").await.unwrap();
    let requests = replay.requests();
    let output = requests[1]["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap();
    assert!(output.starts_with("Tool failed: ") && !output.contains("redact-me-please"));
    assert_eq!(rig.workspace.log().iter().filter(|e| matches!(e, Seen::Hook { hook,.. } if hook=="onPostToolUseFailure")).count(), 1);
}
