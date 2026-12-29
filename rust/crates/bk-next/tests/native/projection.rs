//! Carry filtered, receipted file results across genuine park and reopen
//! boundaries. Count the whole request, including any follow-up expansion.
use super::*;

const FILES: usize = 6;

fn read_output(body: &Value) -> Vec<&str> {
    body["input"].as_array().unwrap().iter().filter_map(|item| item["output"].as_str()).collect()
}

fn readings(file: usize) -> String {
    let mut log = String::new();
    for row in 1..=420 {
        let line = match row {
            3 => format!("start-{file}"),
            205 => format!("detail-{file}"),
            420 => format!("conclusion-{file}"),
            _ => format!("file {file} row {row} normal placeholder record"),
        };
        log.push_str(&line);
        log.push('\n');
    }
    log
}

async fn trial(detail: bool, code: bool, report: bool, revoke: bool) {
    let replay = Replay::start(move |step, body| {
        if step <= 2 * FILES {
            if step % 2 == 1 {
                return tool("read", json!({"filePath":format!("{}.txt",step/2)}));
            }
            return answer("Read", ".");
        }
        let outputs = read_output(body);
        let wanted = if detail { "detail-1" } else { "conclusion-1" };
        if outputs.iter().any(|text| text.contains(wanted)) {
            return answer(wanted, ".");
        }
        if step == 2 * FILES + 1
            && let Some(handle) = outputs.iter().find_map(|text| {
                let first: Value = serde_json::from_str(text.lines().next()?).ok()?;
                (first["path"] == "1.txt").then(|| first["snapshot"].as_str().map(str::to_owned)).flatten()
            })
        {
            return tool("read", json!({"filePath":"1.txt","snapshot":handle}));
        }
        answer("Missing", ".")
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.coding = true;
    spec.code_mode = code;
    *rig.workspace.native_access.lock().unwrap() = Some("private-scope".into());
    let folder = std::path::PathBuf::from(&spec.folder);
    std::fs::create_dir_all(&folder).unwrap();
    for file in 0..FILES {
        let path = format!("{file}.txt");
        std::fs::write(folder.join(&path), readings(file)).unwrap();
        let id = format!("r{file}");
        let prompt = format!("Inspect file {file}. Keep the review read-only.");
        rig.workspace.history.lock().unwrap().push(json!({"role":"user","runId":id,"text":prompt}));
        rig.open_spec(spec.clone()).await;
        let sent = rig.send("chat", &id, &prompt).await.unwrap();
        assert_eq!(sent.text, "Read.");
        let calls = replay.requests();
        let result = read_output(calls.last().unwrap()).last().copied().unwrap();
        assert!(result.contains(&format!("conclusion-{file}")), "{}", result.chars().take(120).collect::<String>());
        rig.workspace.native_steps.lock().unwrap().insert(
            id.clone(),
            json!([{
                "name":"read","id":"c1","input":json!({"filePath":path}).to_string(),"output":result,
            }]),
        );
        rig.workspace.history.lock().unwrap().push(json!({"role":"assistant","runId":id,"text":sent.text}));
        rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
        spec.established = true;
        spec.has_replies = true;
    }
    // The requested evidence is historical, distinct from a new file read.
    std::fs::write(folder.join("1.txt"), "changed since the first review").unwrap();
    let prompt = "Correction: keep the earlier read-only review, but use file 1 instead of file 0.";
    rig.workspace.history.lock().unwrap().push(json!({"runId":"current","role":"user","text":prompt}));
    rig.open_spec(spec).await;
    if revoke {
        // Read-only calls have a permission checkpoint but no persisted
        // effect-start record. Withdraw the scope at that exact boundary.
        let workspace = Arc::downgrade(&rig.workspace);
        *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(move |_| {
            *workspace.upgrade().unwrap().native_access.lock().unwrap() = None;
            json!({"allow":true})
        }));
        let sent = rig.send("chat", "current", prompt).await;
        assert!(rig.workspace.native_access.lock().unwrap().is_none());
        assert!(sent.is_err());
        assert_eq!(replay.requests().len(), 2 * FILES + 1);
        assert_eq!(rig.workspace.events("tool.execution_complete").last().unwrap().data["success"], false);
        return;
    }
    let sent = rig.send("chat", "current", prompt).await.unwrap();
    let calls = replay.requests();
    let follow = &calls[2 * FILES..];
    let evidence = read_output(&follow[0]);
    assert_eq!(evidence.len(), FILES);
    let projected = evidence.iter().filter(|text| text.contains("\"snapshot\"")).count();
    let active = bk_base::experiments::enabled("projection");
    let bytes = |rows: &[Value]| rows.iter().map(|row| serde_json::to_vec(row).unwrap().len()).sum::<usize>();
    if report {
        println!(
            "PROJECTION_PILOT {}",
            json!({"enabled":active,"detail":detail,"code":code,"projected":projected,
            "historyReads":FILES,"warmRequests":follow.len(),"firstBytes":bytes(&follow[..1]),"warmBytes":bytes(follow),
            "allBytes":bytes(&calls),"primeRequests":2*FILES,"historyBytes":evidence.iter().map(|s|s.len()).sum::<usize>()})
        );
    }
    assert_eq!(sent.text, if detail { "detail-1." } else { "conclusion-1." });
    assert!(follow.iter().all(|row| row["input"].to_string().matches(prompt).count() == 1));
    assert!(evidence.iter().enumerate().all(|(i, s)| s.contains(&format!("start-{i}")) && s.contains(&format!("conclusion-{i}"))));
    if active {
        assert!(projected >= 4);
        assert_eq!(follow.len(), if detail { 2 } else { 1 });
    } else {
        assert_eq!(projected, 0);
        assert_eq!(follow.len(), 1);
    }
}

#[tokio::test]
#[ignore = "offline filtered history volume pilot"]
async fn projection_pilot() {
    for detail in [false, true] {
        for code in [false, true] {
            trial(detail, code, true, false).await;
        }
    }
}

#[tokio::test]
async fn long_context_keeps_the_correction_and_last_line_and_can_recover_an_omitted_detail() {
    if !bk_base::experiments::enabled("projection") {
        return;
    }
    trial(false, false, false, false).await;
    trial(true, true, false, false).await;
}

#[tokio::test]
async fn access_revoked_while_admitting_an_expansion_stops_the_action_and_the_next_request() {
    if bk_base::experiments::enabled("projection") {
        trial(true, false, false, true).await;
    }
}
