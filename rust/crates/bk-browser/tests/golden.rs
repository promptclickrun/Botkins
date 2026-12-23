//! Replays the golden vectors `tests/generate.mjs` made from the JavaScript host: every input
//! is run through the Rust port, and the answer, or the exact words of a refusal, must be the same.
//! Make them again with `node tests/generate.mjs` when the JavaScript changes.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::Mutex,
};

use bk_browser::{ax, chromium, execution, extension, keys, policy, readiness, router, tools};
use serde_json::{Value, json};

fn load(name: &str) -> Vec<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// A Rust answer in the shape the generator wrote: `{ok}` or `{error}`.
fn answer<T: Into<Value>>(result: Result<T, bk_base::Error>) -> Value {
    match result {
        Ok(value) => json!({"ok": value.into()}),
        Err(error) => json!({"error": error.message()}),
    }
}

fn env_of(value: &Value) -> chromium::Env {
    value.as_object().map(|map| map.iter().filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned()))).collect()).unwrap_or_default()
}

/// Checks one case, and says which one failed.
fn same(group: &str, case: &Value, got: Value, want: &Value) {
    assert_eq!(&got, want, "{group}: {}", serde_json::to_string(&case["input"]).unwrap_or_default());
}

#[test]
fn policy_answers_as_the_javascript_host_does() {
    let cases = load("policy");
    assert!(cases.len() > 300);
    for case in &cases {
        let input = &case["input"];
        let got = match case["fn"].as_str().unwrap_or("") {
            "isPrivateOrReservedIp" => json!(policy::is_private_or_reserved_ip(input["ip"].as_str().unwrap_or(""))),
            "parseAllowedUrl" => {
                answer(policy::parse_allowed_url(&input["url"], input["allowPrivate"].as_bool().unwrap_or(false)).map(|url| url.as_str().to_owned()))
            }
            "isApprovedSubmitOrigin" => {
                json!(policy::is_approved_submit_origin(&input["url"], &input["expected"], input["allowLocalHttp"].as_bool().unwrap_or(false)))
            }
            "isCredentialBearingRequest" => answer(Ok::<_, bk_base::Error>(policy::is_credential_bearing_request(
                &input["request"],
                input["resourceType"].as_str().unwrap_or(""),
                input["mainFrameId"].as_str(),
                input["frameId"].as_str(),
            ))),
            "extractSecretNeedles" => answer(Ok::<_, bk_base::Error>(policy::extract_secret_needles(&input["fields"]))),
            other => panic!("unknown policy case {other}"),
        };
        same("policy", case, got, &case["out"]);
    }
}

#[test]
fn chromium_flags_and_finding_a_browser_answer_as_the_javascript_host_does() {
    let cases = load("chromium");
    assert!(cases.len() > 200);
    for case in &cases {
        let input = &case["input"];
        let want = &case["out"];
        let got = match case["fn"].as_str().unwrap_or("") {
            "parseExtraChromiumArgs" => {
                let extra = chromium::parse_extra_chromium_args(&input["value"]);
                json!({
                    "args": extra.args,
                    "rejected": extra.rejected.iter().map(|rejected| json!({"flag": rejected.flag, "reason": rejected.reason})).collect::<Vec<_>>(),
                })
            }
            "validateExtraChromiumArgs" => answer(chromium::validate_extra_chromium_args(&input["value"])),
            "normalizeNativeBrowserDisplay" => json!(chromium::normalize_native_browser_display(&input["value"])),
            "hasValidX11Display" => json!(chromium::has_valid_x11_display(&env_of(&input["env"]))),
            "resolveDisplayMode" => {
                let mode = input.get("displayMode");
                let resolved =
                    chromium::resolve_display_mode(mode, input["headless"].as_bool(), input["platform"].as_str().unwrap_or(""), &env_of(&input["env"]));
                json!({"mode": resolved.mode, "headless": resolved.headless, "visible": resolved.visible})
            }
            "buildChromiumEnv" => {
                let pairs = chromium::build_chromium_env(&env_of(&input["env"]), input["platform"].as_str().unwrap_or(""));
                Value::Object(pairs.into_iter().map(|(key, value)| (key, Value::String(value))).collect())
            }
            "buildChromiumArgs" => {
                let env = env_of(&input["env"]);
                let extra: Vec<String> =
                    input["extraArgs"].as_array().map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                let display = input.get("displayMode");
                let profile = std::path::PathBuf::from(input["profileDir"].as_str().unwrap_or(""));
                let user = input.get("userArgs").cloned().unwrap_or(Value::Null);
                json!(chromium::build_chromium_args(&chromium::LaunchArgs {
                    profile_dir: &profile,
                    headless: input["headless"].as_bool(),
                    display_mode: display,
                    platform: input["platform"].as_str().unwrap_or(""),
                    env: &env,
                    extra_args: &extra,
                    user_args: &user,
                }))
            }
            "candidates" => {
                let list = chromium::candidate_paths_for(input["platform"].as_str().unwrap_or(""), &env_of(&input["env"]), Path::new("/home/golden"));
                json!(list.iter().map(|path| path.to_string_lossy().into_owned()).collect::<Vec<_>>())
            }
            "findChromiumExecutable" => {
                let exists: HashSet<String> =
                    input["exists"].as_array().map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                let list = chromium::candidate_paths_for(input["platform"].as_str().unwrap_or(""), &env_of(&input["env"]), Path::new("/home/golden"));
                let flat = |text: &str| text.replace('\\', "/");
                let exists: HashSet<String> = exists.iter().map(|path| flat(path)).collect();
                let found = list.into_iter().find(|path| exists.contains(&flat(path.to_string_lossy().as_ref())));
                found.map_or(Value::Null, |path| json!(path.to_string_lossy()))
            }
            other => panic!("unknown chromium case {other}"),
        };
        if (cfg!(windows) || input["platform"] == "win32") && matches!(case["fn"].as_str(), Some("candidates" | "findChromiumExecutable")) {
            // `join` uses the separator of the system it runs on, which may not be the one the answers were recorded on.
            let flat = |value: &Value| serde_json::from_str::<Value>(&value.to_string().replace("\\\\", "/")).unwrap_or(Value::Null);
            same("chromium", case, flat(&got), &flat(want));
            continue;
        }
        same("chromium", case, got, want);
    }
}

#[test]
fn execution_checks_answer_as_the_javascript_host_does() {
    let cases = load("execution");
    assert!(cases.len() > 150);
    for case in &cases {
        let input = &case["input"];
        let want = &case["out"];
        let got = match case["fn"].as_str().unwrap_or("") {
            "validateCondition" => answer(execution::validate_condition(&input["condition"], input["required"].as_bool().unwrap_or(false))),
            "validateBatchSteps" => answer(execution::validate_batch_steps(&input["steps"]).map(Value::Array)),
            "prepareBatch" => answer(execution::prepare_batch(&input["args"]).map(|batch| batch.args)),
            "isBlockedCdpMethod" => answer(Ok::<_, bk_base::Error>(keys::is_blocked_cdp_method(input["method"].as_str().unwrap_or("")))),
            "isNativeSelector" => json!(router::is_native_selector(&input["selector"])),
            other => panic!("unknown execution case {other}"),
        };
        same("execution", case, got, want);
    }
}

/// The page reader the readiness check is given; classification needs none.
type Reader = fn() -> std::future::Ready<Result<Value, bk_base::Error>>;

#[tokio::test]
async fn readiness_answers_as_the_javascript_host_does() {
    let cases = load("readiness");
    assert!(cases.len() > 150);
    for case in &cases {
        let input = &case["input"];
        let name = input["name"].as_str().unwrap_or("");
        let result = input["result"].clone();
        let want = &case["out"];
        let got = match case["fn"].as_str().unwrap_or("") {
            "classify" => {
                let reader: Option<Reader> = None;
                answer(readiness::page_readiness(name, result, reader, |_| std::future::ready(Ok(()))).await)
            }
            "pageReadiness" => {
                let reads: Mutex<VecDeque<Value>> = Mutex::new(input["reads"].as_array().cloned().unwrap_or_default().into());
                let waits: Mutex<Vec<u64>> = Mutex::new(Vec::new());
                let out = readiness::page_readiness(
                    name,
                    result,
                    Some(|| {
                        let next = reads.lock().ok().and_then(|mut list| list.pop_front()).unwrap_or(Value::Null);
                        std::future::ready(Ok(next))
                    }),
                    |wait| {
                        if let Ok(mut list) = waits.lock() {
                            list.push(wait.as_millis() as u64);
                        }
                        std::future::ready(Ok(()))
                    },
                )
                .await;
                assert_eq!(
                    json!(waits.lock().map(|list| list.clone()).unwrap_or_default()),
                    case["waits"],
                    "waits: {}",
                    serde_json::to_string(input).unwrap_or_default()
                );
                answer(out)
            }
            other => panic!("unknown readiness case {other}"),
        };
        same("readiness", case, got, want);
    }
}

fn ax_state_json(state: &ax::AxState) -> Value {
    let mut entries: Vec<&ax::RefEntry> = state.ref_map.values().collect();
    entries.sort_by_key(|entry| entry.r#ref.trim_start_matches('e').parse::<u64>().unwrap_or(0));
    json!({
        "elements": state.elements,
        "refMap": entries.iter().map(|entry| json!({"ref": entry.r#ref, "backendNodeId": entry.backend_node_id, "role": entry.role, "name": entry.name, "stableKey": entry.stable_key})).collect::<Vec<_>>(),
        "refKeys": Value::Null,
        "compactLines": state.compact_lines,
    })
}

#[test]
fn the_accessibility_tree_becomes_the_same_elements() {
    let cases = load("ax");
    for case in &cases {
        if case["fn"] == "parseAutocompleteToken" {
            same("ax", case, json!(ax::parse_autocomplete_token(case["input"]["raw"].as_str().unwrap_or(""))), &case["out"]);
            continue;
        }
        let nodes: Vec<Value> = case["nodes"].as_array().cloned().unwrap_or_default();
        for run in case["runs"].as_array().into_iter().flatten() {
            let options = &run["options"];
            let prev: Option<HashSet<String>> =
                options["prevRefKeys"].as_array().map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect());
            let meta: Option<HashMap<i64, ax::DomMeta>> = options["domMeta"]
                .as_object()
                .map(|map| map.iter().filter_map(|(id, meta)| Some((id.parse::<i64>().ok()?, ax::DomMeta::from_json(meta)?))).collect());
            let state = ax::build_compact_ax_state(
                &nodes,
                ax::AxOptions {
                    prev_ref_keys: prev.as_ref(),
                    max_elements: options["maxElements"].as_u64().map(|number| number as usize),
                    dom_meta: meta.as_ref(),
                    secret_locked: options["secretLocked"].as_bool().unwrap_or(false),
                    ref_for_node: None,
                },
            );
            let mut got = ax_state_json(&state);
            let want = &run["out"];
            let mut keys: Vec<&str> = state.ref_keys.iter().map(String::as_str).collect();
            let mut wanted: Vec<&str> = want["refKeys"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            keys.sort_unstable();
            wanted.sort_unstable();
            assert_eq!(keys, wanted, "ax refKeys: {}", serde_json::to_string(options).unwrap_or_default());
            got["refKeys"] = want["refKeys"].clone();
            assert_eq!(
                &got,
                want,
                "ax: {} on {}",
                serde_json::to_string(options).unwrap_or_default(),
                serde_json::to_string(&nodes).unwrap_or_default().chars().take(300).collect::<String>()
            );
        }
    }
}

#[test]
fn tool_lists_and_paired_browser_state_answer_as_the_javascript_host_does() {
    let cases = load("tools");
    for case in &cases {
        let input = &case["input"];
        let got = match case["fn"].as_str().unwrap_or("") {
            "listedBrowserTools" => json!(tools::listed_browser_tools(input["list"].as_array().map_or(&[][..], Vec::as_slice))),
            "cleanBrowserState" => extension::clean_browser_state(&input["value"]),
            other => panic!("unknown tools case {other}"),
        };
        same("tools", case, got, &case["out"]);
    }
    let generated: Value = serde_json::from_str(include_str!("../src/browser_tools.json")).unwrap_or(Value::Null);
    assert_eq!(generated.as_array().map(Vec::len), Some(16));
}
