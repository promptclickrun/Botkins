//! The run of Claude Code, replayed on the stand-in program with what the JavaScript made of the same scripts (`golden/runner.json`),
//! and what the run does when it is stopped.

mod common;

use bk_base::{Json, Map, Value};
use bk_claude_artifacts::{Process, RunOutput, Runner};
use common::stand_in::{install, rig};

fn answer(out: RunOutput) -> Value {
    let mut map = Map::new();
    map.insert("code".into(), out.code.map_or(Value::Null, Value::from));
    map.insert("events".into(), Value::Array(out.events));
    map.insert("toolResults".into(), Value::Array(out.tool_results.into_iter().map(Value::from).collect()));
    map.insert("finalResult".into(), out.final_result.unwrap_or(Value::Null));
    map.insert("stderr".into(), out.stderr.into());
    map.insert("updateVisibility".into(), out.update_visibility.map_or(Value::Null, Value::from));
    map.insert("visibilityRefusal".into(), out.visibility_refusal.map_or(Value::Null, Value::from));
    map.insert("preflightAuthorized".into(), out.preflight_authorized.into());
    Value::Object(map)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_reads_and_answers_the_program_as_the_javascript_did() {
    let path = format!("{}/tests/golden/runner.json", env!("CARGO_MANIFEST_DIR"));
    let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).expect("golden")).expect("JSON");
    let dir = tempfile::tempdir().expect("a folder");
    let binary = install(dir.path());
    let mut bad = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let spec = case.at("run");
        let lines: Vec<String> = spec.list("lines").iter().filter_map(|line| line.as_str().map(str::to_owned)).collect();
        let mut rig = rig(dir.path(), &binary, &index.to_string(), &lines);
        rig.request.operation = spec.text("operation").map(str::to_owned);
        rig.request.require_private_update = spec.truthy("requirePrivateUpdate");
        rig.request.expected_url = spec.text("expectedUrl").map(str::to_owned);
        if let Some(limit) = spec.at("timeoutMs").as_u64() {
            rig.request.timeout_ms = limit;
        }
        rig.request.prompt = format!("PROMPT {index}");
        // What was said and answered is JSON, where a backslash is written twice.
        let cwd = rig.cwd.to_string_lossy().replace('\\', "\\\\");
        let got = Process.run(rig.request.clone()).await;
        let told: Vec<String> = std::fs::read_to_string(&rig.log).unwrap_or_default().trim_end().split('\n').map(|text| text.replace(&cwd, "$CWD")).collect();
        let name = case.text("name").unwrap_or_default();
        let wanted_log: Vec<&str> = case.list("log").iter().filter_map(Value::as_str).collect();
        // The first line it was given is the prompt; the rest are the answers of the host.
        if told.iter().map(String::as_str).collect::<Vec<_>>() != wanted_log {
            bad.push(format!("{name}: told {told:?}, want {wanted_log:?}"));
        }
        match (got, case.get("err")) {
            (Err(error), Some(want)) => {
                if want.as_str() != Some(error.message()) {
                    bad.push(format!("{name}: error {:?}, want {want}", error.message()));
                }
            }
            (Ok(out), None) => {
                let text = serde_json::to_string(&answer(out)).unwrap_or_default().replace(&cwd, "$CWD");
                let want = serde_json::to_string(case.at("r")).unwrap_or_default();
                if text != want {
                    bad.push(format!("{name}:\n   want {want}\n   got  {text}"));
                }
            }
            (Ok(_), Some(want)) => bad.push(format!("{name}: answered, want error {want}")),
            (Err(error), None) => bad.push(format!("{name}: error {:?}", error.message())),
        }
    }
    assert!(bad.is_empty(), "{} of {} runs differ:\n{}", bad.len(), cases.len(), bad.join("\n"));
}
