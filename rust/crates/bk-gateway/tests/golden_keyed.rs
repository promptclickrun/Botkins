//! Replays the golden vectors of the key providers (`providers/keyed/config.mjs`, `providers/keyed/index.mjs`).
mod common;

use bk_gateway::keyed::*;
use common::{Answer, FakeHttp, golden, golden_one, recorded, same};
use serde_json::{Value, json};

#[test]
fn a_running_harness_sees_a_workspace_configure_replace_and_remove_an_endpoint() {
    let dir = tempfile::tempdir().unwrap();
    let harness = KeyedSettings::new(Some(dir.path()));
    let workspace = KeyedSettings::new(Some(dir.path()));
    let id = "openai-api";
    let before = harness.config(id);
    for port in [10101, 20202] {
        let endpoint = json!({"baseUrl":format!("http://127.0.0.1:{port}/v1"), "api":"completions"});
        let configured = workspace.configure(id, &endpoint).unwrap();
        assert_eq!(harness.config(id), configured);
    }
    std::fs::remove_file(dir.path().join("openai-api.json")).unwrap();
    assert_eq!(harness.config(id), before);
}

fn refusal(error: &bk_base::Error) -> Value {
    let mut out = json!({"error": error.message()});
    if let Some(code) = error.code() {
        out["code"] = code.into();
    }
    out
}

#[test]
fn constants() {
    let want = golden_one("keyed-constants");
    assert_eq!(want["KEYED_IDS"], json!(KEYED_IDS));
    assert_eq!(want["KEY_PATHS"], json!(KEY_PATHS));
    assert_eq!(want["KEYED_EFFORTS"], json!(KEYED_EFFORTS));
    assert_eq!(want["OPENROUTER_BASE"], OPENROUTER_BASE);
    for id in KEYED_IDS {
        let each = spec(id).expect("a provider");
        let kept = &want["KEYED"][id];
        assert_eq!(kept["name"], each.name);
        assert_eq!(kept["description"], each.description);
        assert_eq!(kept["fields"], json!(each.fields));
        assert_eq!(kept["keyOptional"], each.key_optional);
        assert_eq!(kept["keyUrl"].as_str(), each.key_url);
    }
}

#[test]
fn local_hosts_and_addresses() {
    for case in golden("keyed-hosts") {
        same(&case, &json!(is_local_host(recorded(&case["i"]).as_str().unwrap_or(""))), &case["o"]);
    }
    for case in golden("keyed-addresses") {
        same(&case, &json!(is_local_address(case["i"].as_str().unwrap_or(""))), &case["o"]);
    }
}

#[test]
fn foundry_endpoints() {
    for case in golden("keyed-foundry") {
        let got = match foundry_endpoint(&recorded(&case["i"])) {
            Ok(url) => json!({"ok": url}),
            Err(error) => refusal(&error),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn configs() {
    for case in golden("keyed-config") {
        let got = match normalise_config(case["i"]["id"].as_str().unwrap_or(""), &recorded(&case["i"]["raw"])) {
            Ok(config) => json!({"ok": config}),
            Err(error) => refusal(&error),
        };
        same(&case["i"], &got, &case["o"]);
    }
}

#[test]
fn small_functions() {
    for case in golden("keyed-realtime") {
        same(&case, &json!(is_realtime_vision(case["i"].as_str().unwrap_or(""))), &case["o"]);
    }
    for case in golden("keyed-needs") {
        let got = needs(case["i"]["id"].as_str().unwrap_or(""), &case["i"]["config"], case["i"]["hasKey"] == true);
        same(&case, &json!({"ok": got}), &case["o"]);
    }
    for case in golden("keyed-model-api") {
        let model = Some(&case["i"]["model"]).filter(|model| !model.is_null());
        same(&case, &json!(model_api(&case["i"]["config"], model)), &case["o"]);
    }
    for case in golden("keyed-efforts") {
        same(&case, &json!({"ok": declared_efforts(&recorded(&case["i"]))}), &case["o"]);
    }
}

fn sorted(pairs: impl IntoIterator<Item = (String, Value)>) -> Value {
    Value::Object(pairs.into_iter().collect::<std::collections::BTreeMap<_, _>>().into_iter().collect())
}

fn model_json(model: &KeyedModel, provider: &str) -> Value {
    let mut out = json!({"id": model.id, "name": model.name, "provider": provider, "api": model.api, "efforts": model.efforts});
    if let Some(window) = model.context_window {
        out["contextWindow"] = window.into();
    }
    if let Some(max) = model.max_output {
        out["maxOutput"] = max.into();
    }
    if let Some(vision) = model.vision {
        out["vision"] = vision.into();
    }
    out["tools"] = true.into();
    out["available"] = true.into();
    out
}

#[tokio::test]
async fn providers() {
    for scenario in golden("keyed-provider") {
        let id = scenario["id"].as_str().unwrap_or("");
        let key = scenario["key"].as_str();
        let name = scenario["name"].as_str().unwrap_or("");
        let dir = tempfile::tempdir().expect("a folder");
        let settings = KeyedSettings::new(Some(dir.path()));
        // The stand-in answers each request the way the recorded one was answered.
        let want_log = scenario["log"].as_array().cloned().unwrap_or_default();
        let answers: Vec<Value> = want_log.iter().map(|each| each["answer"].clone()).collect();
        let http = FakeHttp::new(move |at, _| answer_for(&answers, at));
        let models = KeyedModels::new(settings);
        let steps = scenario["steps"].as_array().cloned().unwrap_or_default();
        let mut round = 0;
        for step in &steps {
            let label = json!({"scenario": name, "step": step["step"]});
            match step["step"].as_str().unwrap_or("") {
                "configure" => {
                    let got = match models.settings.configure(id, &scenario["raw"]) {
                        Ok(config) => json!({"ok": config}),
                        Err(error) => refusal(&error),
                    };
                    same(&label, &got, &step["o"]);
                }
                "config" => same(&label, &models.settings.config(id), &step["o"]),
                "connection" => {
                    let config = models.settings.config(id);
                    let got = connection(id, &config, key).map_or_else(
                        || json!({"ok": null}),
                        |each| {
                            let mut out = json!({"baseUrl": each.base_url});
                            if !each.query.is_empty() {
                                out["query"] = Value::Object(each.query.iter().map(|(name, value)| (name.clone(), json!(value))).collect());
                            }
                            out["headers"] = Value::Object(each.headers.iter().map(|(name, value)| (name.clone(), json!(value))).collect());
                            out["secrets"] = json!(each.secrets);
                            json!({"ok": out})
                        },
                    );
                    same(&label, &got, &step["o"]);
                }
                _ => {
                    round += 1;
                    let got = match models.models(id, &http, key).await {
                        Ok(list) => json!({"ok": list.iter().map(|model| model_json(model, id)).collect::<Vec<_>>()}),
                        Err(error) => refusal(&error),
                    };
                    let mut want = step["o"].clone();
                    let (mut got, bad_json) = (got, want_log.iter().any(|each| each["answer"]["badJson"] == true));
                    if bad_json {
                        // The parser's own words differ between runtimes; the sentence around them must not.
                        for each in [&mut got, &mut want] {
                            if let Some(words) = each["error"].as_str().and_then(|words| words.split_once(": ")) {
                                each["error"] = json!(format!("{}: ", words.0));
                            }
                        }
                    }
                    same(&json!({"scenario": name, "round": round}), &got, &want);
                }
            }
        }
        let seen = http.requests();
        assert_eq!(seen.len(), want_log.len(), "{name}: requests");
        for (got, want) in seen.iter().zip(&want_log) {
            let label = json!({"scenario": name, "url": got.url});
            assert_eq!(got.url, want["url"].as_str().unwrap_or(""), "{name}");
            assert_eq!(got.redirects == bk_gateway::Redirects::Refuse, want["redirect"] == "error", "{name}");
            let headers = sorted(got.headers.iter().map(|(key, value)| (key.clone(), json!(value))));
            same(&label, &headers, &sorted(want["headers"].as_object().into_iter().flatten().map(|(key, value)| (key.clone(), value.clone()))));
        }
        let mut files: Vec<Value> = std::fs::read_dir(dir.path())
            .expect("the folder")
            .map(|entry| {
                let path = entry.expect("an entry").path();
                #[cfg(unix)]
                let mode = format!("{:o}", std::os::unix::fs::PermissionsExt::mode(&path.metadata().expect("metadata").permissions()) & 0o777);
                // Windows has no modes: the file is in a folder of the person's own.
                #[cfg(not(unix))]
                let mode = "600";
                json!({"f": path.file_name().and_then(|name| name.to_str()), "mode": mode, "text": std::fs::read_to_string(&path).unwrap_or_default()})
            })
            .collect();
        files.sort_by_key(|file| file["f"].as_str().map(str::to_owned));
        same(&json!({"scenario": name, "files": true}), &Value::Array(files), &scenario["files"]);
    }
}

fn answer_for(answers: &[Value], at: usize) -> Answer {
    let each = answers.get(at - 1).cloned().unwrap_or(Value::Null);
    // JS reads `error.cause.code` before the message; a Rust client reports its root cause as the message.
    if let Some(words) = each["cause"].as_str().or(each["reject"].as_str()) {
        return Answer { reject: Some(words.to_owned()), ..Answer::default() };
    }
    let status = each["status"].as_u64().unwrap_or(200) as u16;
    if each["badJson"] == true {
        return Answer { status, chunks: vec![b"{not json".to_vec()], ..Answer::default() };
    }
    Answer::json(status, &each["body"])
}
