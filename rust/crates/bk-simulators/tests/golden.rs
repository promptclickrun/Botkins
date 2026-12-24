//! Answers the real JavaScript gave (`tests/generate.mjs` writes them), replayed on this crate: the
//! pure functions on many inputs, and scenarios of calls on a `Simulators` whose programs, paired
//! computers and native helper are stand-ins that answer from the same rules.

mod common;

use std::sync::OnceLock;

use bk_base::{Json, Result, Value, json};
use bk_simulators::{Search, Simulators, image_dimensions, parse_adb_devices, parse_emulator_avds, parse_simctl_devices, validate_simulator_input};
use common::{Spec, World, run};
use regex::Regex;

fn golden() -> &'static Value {
    static GOLDEN: OnceLock<Value> = OnceLock::new();
    GOLDEN.get_or_init(|| serde_json::from_str(include_str!("golden/simulators.json")).expect("the golden file is JSON"))
}

/// What a result looks like once the machine it ran on is taken out, as `generate.mjs` does it, and
/// with whole numbers written as integers.
fn normal(value: &Value, root: &str) -> Value {
    static UUID: OnceLock<Regex> = OnceLock::new();
    static TEMP: OnceLock<Regex> = OnceLock::new();
    static HOME: OnceLock<Regex> = OnceLock::new();
    let uuid = UUID.get_or_init(|| Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").expect("a pattern"));
    let temp = TEMP.get_or_init(|| Regex::new(r"\S*?/botkins-sim-(frame|sips)-[A-Za-z0-9]+").expect("a pattern"));
    let home = HOME.get_or_init(|| Regex::new(r"/Users/[^/]+").expect("a pattern"));
    match value {
        Value::String(text) if uuid.is_match(text) => json!("<uuid>"),
        Value::String(text) => {
            let text = if root.is_empty() { text.clone() } else { text.replace(root, "<tmp>") };
            // Both answers are compared with one separator: Windows joins with `\`, and the recording may not be its own.
            let text = if cfg!(windows) { text.replace('\\', "/") } else { text };
            let text = temp.replace_all(&text, "<os-tmp>/botkins-sim-$1-X");
            json!(home.replace_all(&text, "<home>"))
        }
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9e15 => json!(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(|item| normal(item, root)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), normal(item, root))).collect()),
        other => other.clone(),
    }
}

/// `{o}` or `{e}` of one call.
fn recorded(result: Result<Value>) -> Value {
    match result {
        Ok(value) => json!({"o": value}),
        Err(error) => json!({"e": error.to_string()}),
    }
}

fn input_of(case: &Value) -> Value {
    let input = &case["i"];
    if input.get("$undefined").is_some() { Value::Null } else { input.clone() }
}

fn expected(case: &Value) -> Value {
    let mut want = json!({});
    for key in ["o", "e"] {
        if let Some(value) = case.get(key) {
            want[key] = value.clone();
        }
    }
    normal(&want, "")
}

/// Compares every case of a list with what `answer` gives, and fails with the first that differ.
fn check(label: &str, cases: &Value, answer: impl Fn(&Value) -> Value) {
    let mut wrong = Vec::new();
    for case in cases.as_array().expect("cases") {
        let got = normal(&answer(&input_of(case)), "");
        if got != expected(case) {
            wrong.push(format!("{}: got {got}, want {}", case["i"], expected(case)));
        }
    }
    assert!(
        wrong.is_empty(),
        "{label}: {} of {} differ:\n{}",
        wrong.len(),
        cases.as_array().map_or(0, Vec::len),
        wrong.iter().take(8).cloned().collect::<Vec<_>>().join("\n")
    );
}

#[test]
fn validate_matches_javascript() {
    check("validate", &golden()["validate"], |input| recorded(validate_simulator_input(input)));
}

#[test]
fn parsers_match_javascript() {
    check("simctl", &golden()["simctl"], |input| json!({"o": parse_simctl_devices(input)}));
    check("adb", &golden()["adb"], |input| json!({"o": parse_adb_devices(input.as_str().unwrap_or_default())}));
    check("avds", &golden()["avds"], |input| json!({"o": parse_emulator_avds(input.as_str().unwrap_or_default())}));
}

#[test]
fn image_sizes_match_javascript() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    check("images", &golden()["images"], |input| {
        let (width, height) = image_dimensions(&STANDARD.decode(input.as_str().expect("base64")).expect("bytes"));
        json!({"o": {"width": width, "height": height}})
    });
}

fn found_to_value(found: Option<bk_simulators::Found>) -> Value {
    found.map_or(Value::Null, |found| {
        json!({"hostId": found.host_id, "hostName": found.host_name, "deviceId": found.device_id, "deviceName": found.device_name, "platform": found.platform, "state": found.state})
    })
}

/// Which tools a step asks of: the live turn, or one that was told something else about its run or chat.
fn turn_for(world: &World, step: &Value) -> std::sync::Arc<bk_core::Turn> {
    let run = step.get("run");
    if run.is_none() {
        return world.turn.clone();
    }
    let mut row = bk_state::Run {
        id: "run-other".into(),
        chat_id: "chat-1".into(),
        bot_id: Some("bot-1".into()),
        status: "running".into(),
        time: common::FIXED_NOW,
        ..bk_state::Run::default()
    };
    if let Some(run) = run.and_then(Value::as_object) {
        if run.contains_key("taskId") {
            row.task_id = Some("t".into());
        }
        if run.contains_key("panelId") {
            row.panel_id = Some("p".into());
        }
        if run.contains_key("scheduleId") {
            row.extra.insert("scheduleId".into(), json!("s"));
        }
    }
    world.other_turn("chat-1", row)
}

async fn step_result(world: &World, step: &Value) -> Result<Option<Value>> {
    let args = step.get("args").cloned().unwrap_or(Value::Null);
    let sims: &std::sync::Arc<Simulators> = &world.sims;
    let value = match step["op"].as_str().expect("an op") {
        "enabled" => json!([sims.enabled(), sims.agent_control_enabled()]),
        "setting" => {
            world.ws.write().settings_mut()[step["key"].as_str().expect("a key")] = step["value"].clone();
            return Ok(None);
        }
        "list" => sims.list(&args).await?,
        "hosts" => Value::Array(sims.hosts().await),
        "boot" => sims.boot(&args).await?,
        "shutdown" => sims.shutdown(&args).await?,
        "frame" => sims.frame(&args).await?,
        "input" => sims.input(&args).await?,
        "release" => {
            sims.release_touches(None).await;
            return Ok(None);
        }
        "open" => sims.open_from_call(&args).await?,
        "nodeRpc" => sims.handle_node_rpc(&args).await?,
        "probe" => sims.probe_environment(step.get("force").and_then(Value::as_bool).unwrap_or(false)).await.to_value(),
        "status" => sims.status(step.get("force").and_then(Value::as_bool).unwrap_or(false)).await,
        "toolchain" => sims.toolchain().await.to_value(),
        "resolveDevice" => {
            let search = Search {
                host_id: args.at("hostId").clone(),
                device_id: args.at("deviceId").clone(),
                device: args.at("device").clone(),
                device_name: args.at("deviceName").clone(),
                platform: args.at("platform").clone(),
                query: args.at("query").clone(),
                allow_auto_pick: args.yes("allowAutoPick"),
            };
            found_to_value(sims.resolve_device(&search).await?)
        }
        "forward" => sims.forward_to_node(step["host"].as_str().expect("a host"), step["action"].as_str().expect("an action"), step["payload"].clone()).await?,
        "stopTurn" => {
            world.ws.active.end(&mut world.ws.write(), &world.turn);
            world.turn.state().ended = true;
            return Ok(None);
        }
        "pane" => world.pane(step["chat"].as_str().expect("a chat")),
        "nodeCaps" => {
            let operations: Vec<Value> = sims.node_operations().iter().map(|operation| operation["id"].clone()).collect();
            json!({"operations": operations, "envCache": sims.known_capabilities().map_or(Value::Null, |known| known.to_value())})
        }
        "tools" => {
            let turn = turn_for(world, step);
            if step.get("chat").is_some_and(|chat| chat.yes("helper")) {
                world.ws.write().chat_mut("chat-1").expect("a chat").extra.insert("helper".into(), json!(true));
            }
            let names = world.tool_names(&turn);
            world.ws.write().chat_mut("chat-1").expect("a chat").extra.remove("helper");
            json!(names)
        }
        "catalog" => json!(
            world
                .tools
                .catalog()
                .iter()
                .map(|tool| json!({
                    "name": tool.name,
                    "family": tool.family,
                    "description": tool.description,
                    "parameters": tool.parameters,
                    "skipPermission": tool.skip_permission,
                    "defer": match tool.defer { bk_core::Defer::Auto => "auto", bk_core::Defer::Never => "never" },
                }))
                .collect::<Vec<_>>()
        ),
        "tool" => world.use_tool(&world.turn, step["name"].as_str().expect("a name"), args).await?,
        other => panic!("an op the golden file has and this test does not: {other}"),
    };
    Ok(Some(value))
}

#[test]
fn scenarios_match_javascript() {
    let mut wrong: Vec<String> = Vec::new();
    let mut steps_run = 0;
    for scenario in golden()["scenarios"].as_array().expect("scenarios") {
        let spec = &scenario["spec"];
        let name = spec["name"].as_str().expect("a name").to_owned();
        let world_spec = Spec {
            platform: spec["platform"].as_str().expect("a platform").into(),
            settings: spec.get("settings").cloned().unwrap_or_else(|| json!({})),
            exec: spec.get("exec").and_then(Value::as_array).cloned().unwrap_or_default(),
            peers: spec.get("peers").cloned(),
            native: match spec.get("native") {
                Some(Value::Bool(true)) => Some(true),
                Some(Value::String(_)) => Some(false),
                _ => None,
            },
            agent_device: spec.yes("agentDevice"),
            node_name: spec.get("nodeName").and_then(Value::as_str).map(str::to_owned),
            ..Spec::default()
        };
        run(async {
            let world = World::new(&world_spec);
            let root = world.root();
            for (at, step) in scenario["steps"].as_array().expect("steps").iter().enumerate() {
                let (before, before_peers) = (world.log.len(), world.peers.len());
                let result = step_result(&world, step).await;
                steps_run += 1;
                let mut got = match result {
                    Ok(Some(value)) => json!({"o": value}),
                    Ok(None) => json!({}),
                    Err(error) => json!({"e": error.to_string()}),
                };
                // Whether a program's output was asked for as bytes is not something these stand-ins can tell.
                let log: Vec<Value> = world.log.since(before);
                got["log"] = json!(log);
                got["peers"] = json!(world.peers.since(before_peers));
                let got = normal(&got, &root);
                let mut want = expected(step);
                let strip = |entries: &Value| {
                    Value::Array(
                        entries
                            .as_array()
                            .map(|entries| {
                                entries
                                    .iter()
                                    .map(|entry| {
                                        let mut entry = normal(entry, &root);
                                        if let Some(map) = entry.as_object_mut() {
                                            map.remove("buffer");
                                        }
                                        entry
                                    })
                                    .collect()
                            })
                            .unwrap_or_default(),
                    )
                };
                want["log"] = strip(&step["log"]);
                want["peers"] = strip(&step["peers"]);
                if got != want {
                    wrong.push(format!("{name} #{at} {}\n  args {}\n  got  {got}\n  want {want}", step["op"], step.get("args").unwrap_or(&Value::Null)));
                }
            }
            world.sims.release_touches(None).await;
        });
    }
    assert!(wrong.is_empty(), "{} of {steps_run} steps differ:\n{}", wrong.len(), wrong.iter().take(6).cloned().collect::<Vec<_>>().join("\n\n"));
}

#[test]
fn the_golden_file_has_what_the_report_counts() {
    let golden = golden();
    assert_eq!(golden["validate"].as_array().map(Vec::len), Some(95));
    let steps: usize = golden["scenarios"].as_array().expect("scenarios").iter().map(|scenario| scenario["steps"].as_array().map_or(0, Vec::len)).sum();
    assert_eq!(steps, 307);
}
