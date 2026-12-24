//! The feature on a real workspace, step by step as the JavaScript one went: what each call answered, what the person was asked, what
//! the program was given, and what lay on disk and on the turn's card after (`tests/golden/scenes.json`).

mod common;

use std::{path::Path, sync::Arc};

use bk_base::{Json, Map, Value, json};
use bk_claude::command::Env;
use bk_core::{Begin, Sender, Turn};
use bk_state::{Doc, Run};
use common::world::{World, available, world};
use regex::Regex;

/// `{"$rep":[char,times],"pre":…,"post":…}` back into the long string it stands for.
fn expand(value: &Value) -> Value {
    match value {
        Value::Object(map) if map.contains_key("$rep") => {
            let rep = map.at("$rep").as_array().cloned().unwrap_or_default();
            let (character, times) =
                (rep.first().and_then(Value::as_str).unwrap_or_default().to_owned(), rep.get(1).and_then(Value::as_u64).unwrap_or(0) as usize);
            Value::String(format!("{}{}{}", map.text("pre").unwrap_or_default(), character.repeat(times), map.text("post").unwrap_or_default()))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect()),
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        other => other.clone(),
    }
}

/// Every file under `folder`, by its path from it.
fn tree(folder: &Path) -> Value {
    fn walk(base: &Path, current: &Path, out: &mut Map) {
        let Ok(entries) = std::fs::read_dir(current) else { return };
        let mut paths: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
        paths.sort();
        for path in paths {
            if path.is_dir() {
                walk(base, &path, out);
            } else {
                let name = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().into_owned();
                out.insert(name, Value::String(std::fs::read_to_string(&path).unwrap_or_default()));
            }
        }
    }
    let mut out = Map::new();
    walk(folder, folder, &mut out);
    Value::Object(out)
}

/// The outcome with the host's own words (the folder, ids) as the scenes write them.
fn normal(value: &Value, root: &str) -> Value {
    static UUID: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern"));
    static UNDER: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new("\\$DIR[^\"]*").expect("a pattern"));
    // A backslash is written twice in JSON. The answers were recorded on a Mac: the paths under the folder get its separators.
    let text = serde_json::to_string(value).unwrap_or_default().replace(&root.replace('\\', "\\\\"), "$DIR");
    let text = UNDER.replace_all(&text, |found: &regex::Captures| found[0].replace("\\\\", "/"));
    serde_json::from_str(&UUID.replace_all(&text, "<uuid>")).unwrap_or(Value::Null)
}

fn persisted(world: &World) -> Value {
    let held = world.ws.read().key("claudeArtifacts").clone();
    if held.is_null() { json!({}) } else { json!({ "claudeArtifacts": held }) }
}

fn turn_of(world: &World, step: &Value, number: usize) -> Arc<Turn> {
    let chat = step.text("chat").unwrap_or("A");
    let run_id = format!("run-{number}");
    let mut fields: Map = json!({"id": run_id, "chatId": chat, "botId": "pip", "time": 10, "status": "Working"}).as_object().cloned().unwrap_or_default();
    if !step.truthy("noRun") {
        fields.extend(step.at("run").as_object().cloned().unwrap_or_default());
        world.ws.write().add_run(Run::from_map(fields));
    }
    let task = step.at("task");
    let sender = Sender { agent_origin: task.object("agentOrigin").cloned(), from: task.object("from").cloned(), ..Sender::default() };
    let turn = Turn::new(&world.ws, Begin { chat_id: chat.into(), run_id, bot_id: "pip".into(), sender, ..Begin::default() });
    if task.truthy("stopped") {
        turn.state().stopped = true;
    }
    turn
}

fn tool_value(tool: &bk_core::Tool) -> Value {
    json!({
        "name": tool.name, "family": tool.family, "description": tool.description, "parameters": tool.parameters, "skipPermission": tool.skip_permission,
        "defer": match tool.defer { bk_core::Defer::Never => "never", bk_core::Defer::Auto => "auto" },
    })
}

/// Where the two differ, as paths with a short look at each side.
fn first_difference(path: &str, want: &Value, got: &Value, found: &mut Vec<String>) {
    if found.len() >= 4 || want == got {
        return;
    }
    let short = |value: &Value| serde_json::to_string(value).unwrap_or_default().chars().take(300).collect::<String>();
    match (want, got) {
        (Value::Object(a), Value::Object(b)) => {
            for key in a.keys().chain(b.keys().filter(|key| !a.contains_key(*key))) {
                first_difference(&format!("{path}/{key}"), a.at(key), b.at(key), found);
            }
        }
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
            for (index, (x, y)) in a.iter().zip(b).enumerate() {
                first_difference(&format!("{path}/{index}"), x, y, found);
            }
        }
        _ => found.push(format!("{path}: want {} got {}", short(want), short(got))),
    }
}

async fn play(scene: &Value) -> Vec<String> {
    let env: Env = scene
        .at("base")
        .as_object()
        .map(|map| map.iter().map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned())).collect())
        .unwrap_or_default();
    let world = world(env);
    let root = world.ws.dir().to_string_lossy().into_owned();
    let files = world.ws.dir().join("files").join("pip");
    let mut bad = Vec::new();
    for (number, step) in scene.list("steps").iter().enumerate() {
        let step = expand(step);
        let want = expand(step.at("out"));
        let mut out = Map::new();
        let result = |out: &mut Map, result: bk_base::Result<Value>| {
            match result {
                Ok(value) => out.insert("ok".into(), value),
                Err(error) => out.insert("err".into(), Value::from(error.message())),
            };
        };
        match step.text("op").unwrap_or_default() {
            "availability" => *world.availability.lock() = available(step.at("value")),
            "vault" => *world.vault.lock() = step.list("values").iter().filter_map(|value| value.as_str().map(str::to_owned)).collect(),
            "file" => {
                let path = files.join(step.text("path").unwrap_or_default());
                std::fs::create_dir_all(path.parent().unwrap_or(&files)).expect("a folder");
                std::fs::write(path, step.text("content").unwrap_or_default()).expect("a file");
            }
            "time" => world.clock.store(step.at("t").as_i64().unwrap_or(0), std::sync::atomic::Ordering::SeqCst),
            "state" => {
                out.insert("ok".into(), persisted(&world));
            }
            "status" => result(&mut out, world.me.status(&world.ws, step.truthy("refresh")).await),
            "grant" => result(&mut out, world.me.set_grant(&world.ws, step.text("bot").unwrap_or_default(), step.truthy("allowed")).await),
            "revoke" => result(&mut out, world.me.revoke_grant(&world.ws, step.text("bot").unwrap_or_default()).await),
            "model" => {
                let outcome = match world.me.set_model(&world.ws, step.at("model")) {
                    Ok(_) => world.me.status(&world.ws, false).await,
                    Err(error) => Err(error),
                };
                result(&mut out, outcome);
                out.insert("settings".into(), world.ws.read().settings().at("claudeArtifactModel").clone());
            }
            "clear" => {
                world.me.clear_grants(&world.ws, step.text("chat"));
                out.insert("state".into(), persisted(&world));
            }
            "tools" => {
                let turn = turn_of(&world, &step, number);
                let list: Vec<bk_core::Tool> = if step.truthy("catalog") {
                    vec![world.me.catalog_tool()]
                } else {
                    world.ws.registry().tool_sources().iter().flat_map(|source| source.tools(&world.ws, &turn)).collect()
                };
                out.insert("ok".into(), Value::Array(list.iter().map(tool_value).collect()));
            }
            "call" => {
                let turn = turn_of(&world, &step, number);
                *world.runner.queue.lock() = step.list("runs").to_vec();
                *world.answers.lock() = step.list("answers").iter().filter_map(|answer| answer.as_str().map(str::to_owned)).collect();
                world.runner.seen.lock().clear();
                world.spy.recorded.lock().clear();
                world.asked.lock().clear();
                *world.runner.last_cwd.lock() = None;
                if !step.at("task").truthy("notActive") {
                    let mut state = world.ws.write();
                    world.ws.active.begin(&mut state, &turn);
                }
                result(&mut out, world.me.call(&world.ws, step.at("args"), &turn, &turn.cancel.clone()).await);
                {
                    let mut state = world.ws.write();
                    world.ws.active.end(&mut state, &turn);
                }
                out.insert("asked".into(), Value::Array(world.asked.lock().clone()));
                out.insert("runner".into(), Value::Array(world.runner.seen.lock().clone()));
                out.insert(
                    "cards".into(),
                    turn.run(&world.ws.read(), |run| run.extra.at("claudeArtifacts").clone()).filter(|cards| cards.is_array()).unwrap_or_else(|| json!([])),
                );
                out.insert("recorded".into(), Value::Array(world.spy.recorded.lock().clone()));
                out.insert("staged".into(), world.runner.last_cwd.lock().as_ref().map_or(Value::Null, |cwd| Value::Bool(cwd.exists())));
                out.insert("unanswered".into(), Value::from(world.answers.lock().len()));
                out.insert("files".into(), tree(&world.ws.dir().join("claude-artifacts")));
                out.insert("read".into(), tree(&files.join("claude-artifacts")));
            }
            other => panic!("no such step: {other}"),
        }
        let got = normal(&Value::Object(out), &root);
        // The answer is compared down to the order of its fields, since it is what the model reads; the rest by what it holds.
        let strict = serde_json::to_string(got.at("ok")).ok() == serde_json::to_string(want.at("ok")).ok();
        if got != want || !strict {
            let name = format!("{} step {number} {}", scene.text("name").unwrap_or_default(), step.text("op").unwrap_or_default());
            let mut found = Vec::new();
            first_difference("", &want, &got, &mut found);
            bad.push(format!("{name}\n   {}", found.join("\n   ")));
        }
    }
    bad
}

#[tokio::test(flavor = "multi_thread")]
async fn every_scene_goes_as_it_did_in_javascript() {
    let path = format!("{}/tests/golden/scenes.json", env!("CARGO_MANIFEST_DIR"));
    let scenes: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).expect("golden")).expect("JSON");
    let mut bad = Vec::new();
    for scene in &scenes {
        bad.extend(play(scene).await);
    }
    assert!(bad.is_empty(), "{} steps differ:\n{}", bad.len(), bad.iter().take(6).cloned().collect::<Vec<_>>().join("\n"));
}
