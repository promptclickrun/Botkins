//! The same workspace pruned by the real JavaScript (tests/golden/prune-parity.json, written by
//! tests/generate.mjs) and by this crate: the same counts, the same runs left, the same archive.

mod common;

use std::{fs, io::Read, path::Path, sync::Arc};

use bk_base::{Json, Value};
use bk_care::prune::{Extra, NoKeeps, Pruner, compute_workspace_stats, whole_run};
use bk_state::{Chat, Doc, Docs};
use common::World;
use flate2::read::GzDecoder;
use serde_json::json;
use sha2::{Digest, Sha256};

const NOW: i64 = 1_795_780_800_000;

/// The text the JavaScript hashes: keys in order, numbers without a trailing ".0".
fn canon(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canon).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.into_iter().map(|key| format!("{}:{}", Value::from(key.as_str()), canon(&map[key]))).collect::<Vec<_>>().join(","))
        }
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 1e21 => format!("{}", float as i64),
            _ => number.to_string(),
        },
        other => other.to_string(),
    }
}

fn hash(run: &Value) -> Value {
    let digest = Sha256::digest(canon(run).as_bytes());
    json!([run.at("id"), digest.iter().take(6).map(|byte| format!("{byte:02x}")).collect::<String>()])
}

/// As a thread that may wait does it.
fn stats(ws: &bk_core::Workspace) -> Value {
    std::thread::scope(|threads| threads.spawn(|| compute_workspace_stats(ws)).join()).expect("no panic")
}

fn read_archive(path: &str) -> Value {
    let mut text = String::new();
    GzDecoder::new(fs::File::open(path).expect("an archive")).read_to_string(&mut text).expect("gzip");
    serde_json::from_str(&text).expect("json")
}

fn quick(stats: &Value) -> Value {
    json!({"runCount": stats.at("runCount"), "chatCount": stats.at("chatCount"), "trimmedRuns": stats.at("trimmedRuns"), "oldestRunAt": stats.at("oldestRunAt"), "newestRunAt": stats.at("newestRunAt")})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_is_pruned_as_the_javascript_prunes_it() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/prune-parity.json");
    let golden: Value = serde_json::from_str(&fs::read_to_string(file).expect("the golden file")).expect("json");
    let (mut archives, mut dry) = (0, 0);
    for case in golden.list("cases") {
        let fixture = &golden.list("fixtures")[case.at("fixture").as_u64().unwrap() as usize];
        let world = World::new();
        {
            let mut state = world.ws.write();
            for chat in fixture.list("chats") {
                state.add_chat(Chat::from_map(chat.as_object().unwrap().clone()));
            }
            state.docs_mut(Docs::Tasks).extend(fixture.list("tasks").iter().cloned());
            state.docs_mut(Docs::WorkflowRuns).extend(fixture.list("workflowRuns").iter().cloned());
            state.docs_mut(Docs::Panels).extend(fixture.list("panels").iter().cloned());
            if !fixture.at("queues").as_object().is_some_and(|queues| queues.is_empty()) {
                *state.key_mut("pendingMessages") = fixture.at("queues").clone();
            }
        }
        world.put(fixture.list("runs").to_vec()).await;
        let before = quick(&stats(&world.ws));
        assert_eq!(before, *case.at("stats").at("before"), "{case}");

        let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
        let out = pruner.prune(Some(case.at("options")), Extra { now: NOW, ..Extra::asked() }).await.unwrap().unwrap();
        let expected = case.at("result");
        let mut said = json!({
            "mode": out.at("mode"), "keepDays": out.at("keepDays"), "keepRuns": out.at("keepRuns"), "dryRun": out.at("dryRun"), "trimmedCount": out.at("trimmedCount"), "deletedCount": out.at("deletedCount"),
            "affectedCount": out.at("affectedCount"), "archived": !out.at("archivePath").is_null(),
        });
        if expected.get("savedBytes").is_some() {
            said["savedBytes"] = out.at("savedBytes").clone();
            dry += 1;
        }
        assert_eq!(said, *expected, "{case}");

        match case.at("archive") {
            Value::Null => assert!(out.at("dryRun") == &json!(true) || out.at("archivePath").is_null(), "{case}"),
            expected => {
                let body = read_archive(out.text("archivePath").unwrap());
                let keys: Vec<&String> = body.as_object().unwrap().keys().collect();
                assert_eq!(json!(keys), *expected.at("keys"), "{case}");
                assert_eq!(body.at("version"), expected.at("version"));
                assert_eq!(body.at("mode"), expected.at("mode"));
                assert_eq!(body.at("count"), expected.at("count"));
                assert_eq!(Value::Array(body.list("runs").iter().map(hash).collect()), *expected.at("runs"), "archive of {case}");
                archives += 1;
            }
        }
        let after: Vec<Value> = world.ws.read().runs().iter().map(|run| hash(&whole_run(run))).collect();
        let want = case.list("after");
        for (found, want) in after.iter().zip(want) {
            assert_eq!(found, want, "a run after {case}: {}", whole_run(world.ws.read().run(want.as_array().unwrap()[0].as_str().unwrap()).unwrap()));
        }
        assert_eq!(after.len(), want.len(), "{case}");
        assert_eq!(quick(&stats(&world.ws)), *case.at("stats").at("after"), "{case}");
    }
    assert!(archives >= 6 && dry >= 3, "{archives} archives, {dry} dry runs");
}
