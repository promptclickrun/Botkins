//! Replays what the real telemetry did over time against a fake network and a fake clock
//! (tests/golden/telemetry-flows.json, written by tests/generate.mjs).

use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

use bk_base::{Json, Value};
use bk_care::{
    prune::run_from_json,
    telemetry::{MapEnv, Source, Telemetry, TelemetryOptions},
    web::{Web, WebFailure, WebRequest, WebResponse},
};
use bk_core::BoxFuture;
use bk_state::{Chat, Doc};
use parking_lot::Mutex;
use serde_json::json;

/// A network that says what the flow says and keeps what it was sent.
#[derive(Default)]
struct Wire {
    status: Mutex<Value>,
    sent: Mutex<Vec<(String, Value)>>,
}

impl Web for Wire {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let status = self.status.lock().clone();
        if status.as_str() == Some("throw") {
            return Box::pin(async { Err("down".to_owned()) });
        }
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap_or(Value::Null);
        self.sent.lock().push((request.url, body));
        Box::pin(async move { Ok(WebResponse { status: u16::try_from(status.as_u64().unwrap()).unwrap(), headers: BTreeMap::new(), body: Vec::new() }) })
    }
}

async fn settle() {
    for _ in 0..24 {
        tokio::task::yield_now().await;
    }
}

async fn advance(ms: u64) {
    let mut done = 0;
    while done < ms {
        let step = (ms - done).min(5000);
        tokio::time::advance(Duration::from_millis(step)).await;
        settle().await;
        done += step;
    }
}

fn golden() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/telemetry-flows.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the golden file")).expect("json")
}

#[tokio::test(start_paused = true)]
async fn telemetry_sends_waits_and_backs_off_as_javascript_does() {
    let golden = golden();
    let (mut batches, mut opted_out) = (0, 0);
    for flow in golden.as_array().unwrap() {
        let variant = flow.at("variant");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("telemetry.json"), flow.at("saved").to_string()).unwrap();
        let wire = Arc::new(Wire::default());
        *wire.status.lock() = json!(202);
        let context = flow.at("context");
        let config = variant.at("config").as_bool();
        let telemetry = Telemetry::new(TelemetryOptions {
            data_dir: dir.path().to_owned(),
            source: if variant.text("source") == Some("host") { Source::Host } else { Source::Desktop },
            version: variant.text("version").unwrap_or("2.5.1").to_owned(),
            channel: variant.text("channel").unwrap_or("release").to_owned(),
            env: Arc::new(MapEnv(
                variant
                    .at("env")
                    .as_object()
                    .map(|env| env.iter().map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned())).collect())
                    .unwrap_or_default(),
            )),
            config: Arc::new(move || config),
            web: wire.clone(),
            trial: variant.yes("trial"),
            platform: variant.text("platform").unwrap_or("darwin").to_owned(),
            os_release: context.text("osVersion").unwrap_or("").to_owned(),
            arch: context.text("arch").unwrap_or("other").to_owned(),
        });
        for (at, (op, expected)) in flow.list("ops").iter().zip(flow.list("steps")).enumerate() {
            if let Some(status) = op.get("status") {
                *wire.status.lock() = status.clone();
            }
            let before = wire.sent.lock().len();
            let mut returned = Value::Null;
            match op.text("op").unwrap() {
                "record" => telemetry.record(op.at("event")[0].as_str().unwrap(), op.at("event")[1].clone(), None),
                "feature" => telemetry.feature(op.text("feature").unwrap()),
                "error" => {
                    let error = op.at("error");
                    let stage = op.text("stage");
                    telemetry.error(
                        bk_care::telemetry::error_code(error.text("code"), error.text("name")),
                        stage.map(|stage| if bk_care::telemetry::KNOWN_ERROR_STAGES.contains(&stage) { stage } else { "other" }),
                    );
                }
                "turn" => {
                    let turn = op.at("turn");
                    let chat = turn[0].as_object().map(|chat| Chat::from_map(chat.clone()));
                    telemetry.turn(chat.as_ref(), &run_from_json(turn[1].clone()));
                }
                "flush" => telemetry.flush().await,
                "wait" => advance(op.at("ms").as_u64().unwrap()).await,
                "enable" => returned = telemetry.set_enabled(op.at("on").as_bool() == Some(true), op.text("by").unwrap_or("here")),
                "burst" => (0..op.at("n").as_u64().unwrap()).for_each(|_| telemetry.feature("chat_sent")),
                other => panic!("{other}"),
            }
            settle().await;
            let sent: Vec<Value> = wire.sent.lock()[before..]
                .iter()
                .map(|(url, body)| {
                    let mut body = body.clone();
                    assert_eq!(body.get("context"), Some(context), "context in flow {flow}");
                    let map = body.as_object_mut().unwrap();
                    map.shift_remove("context");
                    map.insert("session".into(), json!("S"));
                    if map["object"] != *flow.at("saved").at("objectId") {
                        map.insert("object".into(), json!("NEW"));
                    }
                    for event in map.get_mut("events").unwrap().as_array_mut().unwrap() {
                        event.as_object_mut().unwrap().shift_remove("t");
                    }
                    json!({"url": url, "body": body})
                })
                .collect();
            batches += sent.len();
            let (waiting, backoff) = telemetry.waiting();
            let here = json!({"sent": sent, "waiting": waiting, "backoff": backoff.as_millis() as u64, "timer": telemetry.has_timer()});
            let mut expected = expected.clone();
            let returned_expected = expected.as_object_mut().unwrap().shift_remove("returned");
            assert_eq!(here, expected, "step {at} ({op}) of the flow {variant}");
            if let Some(returned_expected) = returned_expected {
                let mut returned = returned;
                if returned["objectId"] != *flow.at("saved").at("objectId") {
                    returned["objectId"] = json!("NEW");
                }
                assert_eq!(returned, returned_expected, "step {at} ({op}) of the flow {variant}");
            }
        }
        let renewed = |mut value: Value| {
            if value["objectId"] != *flow.at("saved").at("objectId") {
                value["objectId"] = json!("NEW");
            }
            value
        };
        assert_eq!(renewed(telemetry.status()), *flow.at("status"), "{variant}");
        assert_eq!(
            renewed(serde_json::from_str::<Value>(&std::fs::read_to_string(dir.path().join("telemetry.json")).unwrap()).unwrap()),
            *flow.at("file"),
            "{variant}"
        );
        if flow.at("status").yes("locked") || !flow.at("status").yes("enabled") {
            opted_out += 1;
        }
    }
    assert!(batches > 10 && opted_out > 4, "{batches} batches, {opted_out} opted-out flows");
}
