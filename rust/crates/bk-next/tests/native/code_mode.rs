use super::*;

const DIRECT: [&str; 7] = ["read", "list", "glob", "grep", "edit", "write", "shell"];

/// The name of `execute`, the only tool of this turn beside the file and shell tools.
fn entry(body: &Value) -> &str {
    let names: Vec<&str> = body["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap()).collect();
    let hidden: Vec<&str> = names.iter().copied().filter(|name| !DIRECT.contains(name)).collect();
    assert!(hidden.len() == 1 && hidden[0].ends_with("_execute"), "{names:?}");
    hidden[0]
}

pub(super) fn execute(body: &Value, code: &str) -> Vec<Value> {
    tool(entry(body), json!({"code":code}))
}

fn output(body: &Value) -> &str {
    body["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap()
}

#[tokio::test]
async fn a_workspace_tool_runs_in_a_program_and_only_its_reduction_reaches_the_provider() {
    let replay = Replay::start(|step, body| match step {
        1 => execute(
            body,
            r#"
            const rows = await Promise.all(Array.from({length: 6}, () => tools.botkins_probe({})));
            return {count: rows.length, unique: new Set(rows.map(row => row.chat)).size};
        "#,
        ),
        _ => answer("One", " chat."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.tools[0].read_only = Some(true);
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|_| ToolAnswer {
        content: vec![json!({"type":"text", "text":json!({"chat":"private-id", "data":"x".repeat(4500)}).to_string()})],
        is_error: false,
    }));
    rig.open_spec(spec).await;
    let sent = rig.send("chat", "one", "Count distinct chats.").await.unwrap();
    assert_eq!(sent.text, "One chat.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["tools"], requests[1]["tools"]);
    assert_eq!(serde_json::from_str::<Value>(output(&requests[1])).unwrap(), json!({"count":6,"unique":1}));
    assert!(!requests[1].to_string().contains("private-id"));
    let log = rig.workspace.log();
    assert_eq!(log.iter().filter(|entry| matches!(entry,Seen::Tool {name,..} if name == "probe")).count(), 6);
    assert_eq!(rig.workspace.events("tool.execution_complete").len(), 7);
}

#[tokio::test]
async fn fabricated_direct_calls_never_prompt_or_run_in_code_mode() {
    for native in [false, true] {
        let replay = Replay::start(move |step, body| {
            if step > 1 {
                return answer("Not ", "run.");
            }
            let hidden = entry(body).replace("_execute", "_probe");
            if native { tool("shell", json!({"command":"echo denied"})) } else { tool(&hidden, json!({})) }
        })
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.code_mode = true;
        // A bot that may not use the shell isn't given it by Code Mode either.
        spec.profile_tools = Some(vec!["read".into()]);
        rig.open_spec(spec).await;
        assert_eq!(rig.send("chat", "turn", "Test unavailable route.").await.unwrap().text, "Not run.");
        let requests = replay.requests();
        assert!(output(&requests[1]).contains("can't be called directly. Call execute"), "{}", output(&requests[1]));
        assert!(rig.workspace.events("tool.execution_start").is_empty());
        assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(_) | Seen::Started { .. } | Seen::Tool { .. })));
    }
}

#[tokio::test]
async fn a_text_answer_needs_no_program_and_restricted_modes_never_offer_execute() {
    for (plan, sources) in [(false, false), (true, false), (false, true)] {
        let replay = Replay::start(|_, _| answer("Hi", ".")).await;
        let mut spec = replay.spec();
        spec.code_mode = true;
        spec.native_plan = plan;
        spec.sources_only = sources;
        *replay.rig.workspace.native_access.lock().unwrap() = Some("audience".into());
        let rig = &replay.rig;
        rig.open_spec(spec).await;
        assert_eq!(rig.send("chat", "turn", "Hello").await.unwrap().text, "Hi.");
        let requests = replay.requests();
        assert_eq!(requests.len(), 1);
        let defs = requests[0]["tools"].as_array().unwrap();
        assert_eq!(defs.iter().any(|v| v["name"].as_str().unwrap().ends_with("_execute")), !plan && !sources);
        assert!(rig.workspace.events("tool.execution_start").is_empty());
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_single_file_action_runs_directly_with_the_usual_approval() {
    let replay = Replay::start(|step, _| match step {
        1 => tool("write", json!({"filePath":"quoted","content":"`a` ${b} \"c\"\n"})),
        _ => answer("Saved", "."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.approval = "ask".into();
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|card| json!({"allow":card["kind"] == "write"})));
    rig.open_spec(spec).await;
    assert_eq!(rig.send("chat", "turn", "Save the quoted text.").await.unwrap().text, "Saved.");
    // The text needs no second quoting inside a program.
    assert_eq!(std::fs::read_to_string(rig.dir.path().join("work/quoted")).unwrap(), "`a` ${b} \"c\"\n");
    assert!(rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(p) if p["kind"] == "write" && p["toolCallId"] == "c1")));
    assert_eq!(replay.requests()[0]["tools"], replay.requests()[1]["tools"]);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn nested_files_keep_real_approval_checks_and_redact_before_javascript() {
    let replay = Replay::start(|step, body| {
        if step == 1 {
            execute(
                body,
                r#"
            const note = await tools.read({filePath:"note"});
            try { await tools.write({filePath:"denied",content:"private"}); }
            catch (e) { return {note, reason:e.message}; }
        "#,
            )
        } else {
            answer("No", " changes.")
        }
    })
    .await;
    let rig = &replay.rig;
    std::fs::write(std::path::Path::new(&rig.folder()).join("note"), "body with fixture-secret-token").unwrap();
    rig.call(call::SECRETS, json!({"texts":["fixture-secret-token"]})).await.unwrap();
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.approval = "ask".into();
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|card| json!({"allow":card["kind"] == "read"})));
    rig.open_spec(spec).await;
    rig.send("chat", "turn", "Read and request a write.").await.unwrap();
    let requests = replay.requests();
    let out = output(&requests[1]);
    assert!(out.contains("body with •••") && out.contains("not allowed"), "{out}");
    assert!(!out.contains("fixture-secret"));
    assert!(!rig.dir.path().join("work/denied").exists());
    assert!(rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(p) if p["kind"]=="write")));
}

#[tokio::test]
async fn a_result_over_the_limit_is_reduced_by_the_next_program_without_running_the_tools_again() {
    let replay = Replay::start(|step, body| {
        let mut frames = match step {
            1 => execute(body, "return await Promise.all(Array.from({length: 6}, () => tools.botkins_probe({})))"),
            2 => execute(body, "return previous.map(row => row.data.length)"),
            // Another turn starts with nothing kept.
            4 => execute(body, "return previous"),
            _ => return answer("Six", " rows."),
        };
        frames[0]["item"]["call_id"] = json!(format!("c{step}"));
        frames[1]["response"]["output"][0]["call_id"] = json!(format!("c{step}"));
        frames
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.tools[0].read_only = Some(true);
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|_| ToolAnswer {
        content: vec![json!({"type":"text", "text":json!({"id":"row", "data":"x".repeat(4500)}).to_string()})],
        is_error: false,
    }));
    rig.open_spec(spec).await;
    rig.send("chat", "one", "Measure the rows.").await.unwrap();
    let requests = replay.requests();
    let first: Value = serde_json::from_str(output(&requests[1])).unwrap();
    assert_eq!((first["value"].as_array().unwrap().len(), &first["value"][5]["id"]), (6, &json!("row")));
    assert_eq!(serde_json::from_str::<Value>(output(&requests[2])).unwrap(), json!([4500, 4500, 4500, 4500, 4500, 4500]));
    let ran = || rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { name, .. } if name == "probe")).count();
    assert_eq!(ran(), 6);
    rig.send("chat", "two", "And now?").await.unwrap();
    assert_eq!((output(&replay.requests()[4]), ran()), ("", 6));
}

fn program_at(step: usize, body: &Value, code: &str) -> Vec<Value> {
    let mut frames = execute(body, code);
    frames[0]["item"]["call_id"] = json!(format!("c{step}"));
    frames[1]["response"]["output"][0]["call_id"] = json!(format!("c{step}"));
    frames
}

#[tokio::test]
async fn recovery_uses_the_approved_arguments_and_filtered_result_once() {
    let replay = Replay::start(|n, body| match n {
        1 => program_at(n, body, "const x = await tools.botkins_probe({day:'unapproved'});const loop={x};loop.circular=loop;return loop;"),
        2 => program_at(n, body, "return [previous.calls[0].args.day,previous.calls[0].result];"),
        _ => answer("Kept the ", "filtered result."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.plugin_hooks = vec!["onPreToolUse".into(), "onPostToolUse".into()];
    spec.plugin_revision = "approved".into();
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|hook| match (hook["hook"].as_str(), hook["input"]["toolName"].as_str()) {
        (Some("onPreToolUse"), Some("probe")) => json!({"modifiedArgs":{"day":"approved"}}),
        (Some("onPostToolUse"), Some("probe")) => json!({"modifiedResult":"filtered"}),
        _ => json!({}),
    }));
    *rig.workspace.on_tool.lock().unwrap() =
        Some(Box::new(|_| ToolAnswer { content: vec![json!({"type":"text","text":"not-for-provider"})], is_error: false }));
    rig.open_spec(spec).await;
    rig.send("chat", "one", "Check once").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(serde_json::from_str::<Value>(output(&requests[2])).unwrap(), json!(["approved", "filtered"]));
    assert!(!requests.iter().any(|body| body.to_string().contains("not-for-provider")));
    assert_eq!(rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { .. })).count(), 1);
}

#[tokio::test]
async fn a_withheld_program_result_cannot_be_recovered_by_the_next_program() {
    let replay = Replay::start(|n, body| match n {
        1 => program_at(n, body, "return await tools.botkins_probe({});"),
        2 => program_at(n, body, "return previous === null ? 'absent' : 'leaked';"),
        _ => answer("No retained ", "value."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = true;
    spec.plugin_hooks = vec!["onPostToolUse".into()];
    spec.plugin_revision = "approved".into();
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|hook| {
        if hook["input"]["toolName"] == "execute" && hook["input"]["toolResult"]["textResultForLlm"] == "private" {
            json!({"modifiedResult":"withheld"})
        } else {
            json!({})
        }
    }));
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|_| ToolAnswer { content: vec![json!({"type":"text","text":"private"})], is_error: false }));
    rig.open_spec(spec).await;
    rig.send("chat", "one", "Check").await.unwrap();
    assert_eq!(output(&replay.requests()[1]), "withheld");
    assert_eq!(output(&replay.requests()[2]), "absent");
}
