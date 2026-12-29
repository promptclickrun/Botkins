use super::*;

async fn agenda() -> Replay {
    Replay::start(|index, body| {
        if index == 1 {
            let name = body["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).find(|s| s.ends_with("_tool_call")).unwrap();
            tool(name, json!({"name":"phone_calendar_events","args":{"day":"tomorrow","view":"agenda"}}))
        } else {
            answer("Reviewed", ".")
        }
    })
    .await
}

fn setup(replay: &Replay) -> Spec {
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.tools[0].name = "tool_call".into();
    *rig.workspace.native_access.lock().unwrap() = Some("scope".to_owned());
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|_| ToolAnswer { content: vec![json!({"type":"text","text":"{\"events\":[]}"})], is_error: false }));
    spec
}

fn message() -> Value {
    json!({"sessionId":"chat","turn":"t1","message":{"prompt":"What’s on my calendar tomorrow?","checkCompletion":true}})
}

#[tokio::test]
async fn only_a_confirmed_host_answer_can_replace_synthesis_and_a_hook_can_require_more_work() {
    if !bk_base::experiments::enabled("templates") {
        return;
    }
    for (scenario, expected, checks) in [("clean", 1, 2), ("legacy", 2, 1), ("missing", 2, 2), ("hook", 2, 1), ("modified", 2, 0)] {
        let replay = agenda().await;
        let rig = &replay.rig;
        let mut spec = setup(&replay);
        let probes = Arc::new(Mutex::new(Vec::new()));
        let captured = probes.clone();
        *rig.workspace.on_completion.lock().unwrap() = Some(Box::new(move |check| {
            captured.lock().unwrap().push(check.clone());
            if scenario == "legacy" || scenario == "missing" && check["confirm"] == true {
                return None;
            }
            Some("Your calendar is clear tomorrow.".to_owned())
        }));
        if scenario == "hook" {
            spec.plugin_hooks = vec!["onAgentStop".into()];
            *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|hook| {
                if hook["hook"] == "onAgentStop" && hook["input"]["stopHookActive"] == false {
                    json!({"decision":"block","reason":"Check with the owner."})
                } else {
                    Value::Null
                }
            }));
        }
        if scenario == "modified" {
            spec.plugin_hooks = vec!["onUserPromptSubmitted".into()];
            *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|_| json!({"modifiedPrompt":"Make a visual as well."})));
        }
        rig.open_spec(spec).await;
        let sent = rig.call(call::SEND, message()).await.unwrap();
        let requests = replay.requests();
        let captured = probes.lock().unwrap().clone();
        assert_eq!(requests.len(), expected, "{scenario}: {captured:?}");
        assert_eq!(captured.len(), checks, "{scenario}");
        if let Some(check) = captured.first() {
            assert_eq!(check["results"][0].as_array().unwrap().len(), 32);
            assert!(!check.to_string().contains("events"));
            assert_eq!(check["generations"], 1);
            assert_eq!(check["confirm"], false);
        }
        if scenario == "hook" {
            assert!(requests[1]["input"].to_string().contains("Check with the owner."));
        }
        if expected == 1 {
            assert_eq!(sent["text"], "Your calendar is clear tomorrow.");
            assert_eq!(rig.workspace.events("assistant.message_phase").len(), 1);
            assert_eq!(rig.workspace.events("assistant.message_delta").len(), 1);
            assert_eq!(captured[1]["confirm"], true);
        } else {
            assert_eq!(sent["text"], "Reviewed.");
        }
        assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
    }
}

#[tokio::test]
async fn revoking_access_in_the_stop_hook_cannot_publish_or_repeat_an_effect() {
    if !bk_base::experiments::enabled("templates") {
        return;
    }
    let replay = agenda().await;
    let rig = &replay.rig;
    let mut spec = setup(&replay);
    *rig.workspace.on_completion.lock().unwrap() = Some(Box::new(|_| Some("Your calendar is clear tomorrow.".into())));
    let workspace = Arc::downgrade(&rig.workspace);
    spec.plugin_hooks = vec!["onAgentStop".into()];
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(move |_| {
        *workspace.upgrade().unwrap().native_access.lock().unwrap() = None;
        Value::Null
    }));
    rig.open_spec(spec).await;
    let error = rig.call(call::SEND, message()).await.expect_err("withdrawn grant");
    assert!(error.message.contains("Access"), "{error:?}");
    assert_eq!(replay.requests().len(), 1);
    assert!(rig.workspace.events("assistant.message_delta").is_empty());
    assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
}
