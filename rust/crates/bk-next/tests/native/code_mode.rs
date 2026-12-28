use super::*;

pub(super) fn execute(body: &Value, code: &str) -> Vec<Value> {
    let defs = body["tools"].as_array().unwrap();
    assert_eq!(defs.len(), 1);
    let name = defs[0]["name"].as_str().unwrap();
    assert!(name.ends_with("_execute"));
    tool(name, json!({"code":code}))
}

fn output(body: &Value) -> &str {
    body["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap()
}

#[tokio::test]
async fn only_execute_is_advertised_and_only_the_reduction_reaches_the_provider() {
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
            let hidden = body["tools"][0]["name"].as_str().unwrap().replace("_execute", "_probe");
            if native { tool("shell", json!({"command":"echo denied"})) } else { tool(&hidden, json!({})) }
        })
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.code_mode = true;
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
