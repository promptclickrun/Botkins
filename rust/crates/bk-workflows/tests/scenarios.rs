//! Replays `tests/golden/scenarios.json.gz`: the same calls, made to a real JavaScript Workspace and to this crate, with what
//! each answered and what the workflows, runs and chats held after it. Regenerate it with `node tests/scenarios.mjs`.
//!
//! Ids, times and secrets differ between runs, so both sides are written with <id:n> (by first appearance), <t> and <secret>.

use std::{collections::HashMap, fs::File, io::Read, path::PathBuf, time::Duration};

use bk_base::{Json, Value, json};
use regex::Regex;

mod common;

use common::World;

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/scenarios.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(File::open(path).expect("the golden file")).read_to_string(&mut text).expect("gzip");
    serde_json::from_str(&text).expect("json")
}

/// Writes ids, times and secrets the same way for both sides.
struct Plain {
    ids: HashMap<String, usize>,
    uuid: Regex,
    hex: Regex,
    time: Regex,
    secret: Regex,
}

impl Plain {
    fn new() -> Self {
        Self {
            ids: HashMap::new(),
            uuid: Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern"),
            hex: Regex::new(r"\b[0-9a-f]{32}\b").expect("a pattern"),
            time: Regex::new(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z").expect("a pattern"),
            secret: Regex::new(r"whsec_[A-Za-z0-9+/=_-]+").expect("a pattern"),
        }
    }

    fn id(&mut self, found: &str) -> String {
        let next = self.ids.len();
        format!("<id:{}>", self.ids.entry(found.to_owned()).or_insert(next))
    }

    fn text(&mut self, text: &str) -> String {
        let text = self.time.replace_all(text, "<t>").into_owned();
        let text = self.secret.replace_all(&text, "<secret>").into_owned();
        let mut out = String::new();
        let mut rest = text.as_str();
        // Ids are numbered in the order they are met, so one pass over the text keeps that order.
        while !rest.is_empty() {
            let uuid = self.uuid.find(rest);
            let hex = self.hex.find(rest);
            let found = match (uuid, hex) {
                (Some(a), Some(b)) => Some(if a.start() <= b.start() { a } else { b }),
                (a, b) => a.or(b),
            };
            let Some(found) = found else {
                out.push_str(rest);
                break;
            };
            out.push_str(&rest[..found.start()]);
            out.push_str(&self.id(found.as_str()));
            rest = &rest[found.end()..];
        }
        out
    }

    fn value(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.text(text)),
            Value::Number(number) if number.as_i64().is_some_and(|n| (100_000_000_000..10_000_000_000_000).contains(&n)) => "<t>".into(),
            Value::Array(items) => Value::Array(items.iter().map(|item| self.value(item)).collect()),
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, inner)| (key.clone(), if key == "secretRef" && inner.is_string() { "<ref>".into() } else { self.value(inner) }))
                    .collect(),
            ),
            other => other.clone(),
        }
    }
}

fn chats(world: &World) -> Value {
    let state = world.ws.read();
    Value::Array(
        state
            .chats()
            .iter()
            .map(|chat| json!({"title": chat.title, "messages": chat.messages.iter().map(|message| json!([message.role, message.text])).collect::<Vec<_>>()}))
            .collect(),
    )
}

async fn settled(world: &World) {
    for _ in 0..300 {
        let busy = world.ws.read().runs().iter().any(|run| run.workflow_run_id.is_some() && run.finished.is_none());
        let listed = world.call("workflowsList", vec![]).await.expect("a list");
        let running = listed.list("runs").iter().any(|run| matches!(run.text("status"), Some("running" | "queued")));
        if !running && !busy {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[derive(Default)]
struct Known {
    wf: Vec<String>,
    run: Vec<String>,
    export: Vec<Value>,
}

fn resolve(arg: &Value, known: &Known) -> Value {
    let Some(text) = arg.as_str() else { return arg.clone() };
    let number = |rest: &str| rest.parse::<usize>().ok();
    if let Some(index) = text.strip_prefix("@wf").and_then(number) {
        return known.wf.get(index).cloned().map_or("@missing".into(), Value::from);
    }
    if let Some(index) = text.strip_prefix("@run").and_then(number) {
        return known.run.get(index).cloned().map_or("@missing".into(), Value::from);
    }
    if let Some(index) = text.strip_prefix("$export").and_then(number) {
        return known.export.get(index).cloned().unwrap_or_else(|| "@missing".into());
    }
    arg.clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_scenario_goes_as_it_did_in_javascript() {
    let golden = golden();
    let mut failures: Vec<String> = Vec::new();
    let mut steps = 0;
    for scenario in golden.as_array().expect("a list") {
        let title = scenario["title"].as_str().unwrap_or_default();
        let world = World::new();
        let mut known = Known::default();
        // Numbered over the whole scenario, so an id that comes back is the same number each time.
        let (mut plain_actual, mut plain_expected) = (Plain::new(), Plain::new());
        for (index, step) in scenario["steps"].as_array().expect("steps").iter().enumerate() {
            steps += 1;
            let name = step["call"].as_str().expect("a call");
            let args: Vec<Value> = step["args"].as_array().expect("args").iter().map(|arg| resolve(arg, &known)).collect();
            let result = world.call(name, args).await;
            if let Ok(value) = &result {
                let found = value.get("workflow").or_else(|| value.get("run")).unwrap_or(value);
                if matches!(name, "workflowRun" | "workflowCreate" | "workflowImportText")
                    && let Some(id) = found.text("id")
                {
                    if found.at("nodes").is_array() {
                        known.wf.push(id.to_owned());
                    } else if found.has("steps") {
                        known.run.push(id.to_owned());
                    }
                }
                if name == "workflowExportText" {
                    known.export.push(value.clone());
                }
            }
            settled(&world).await;
            let listed = world.call("workflowsList", vec![]).await.expect("a list");
            let actual = json!({
                "answer": match &result { Ok(Value::Null) => json!({}), Ok(value) => json!({"v": value}), Err(error) => json!({"e": error.message()}) },
                "workflows": listed.at("workflows"),
                "runs": listed.at("runs"),
                "chats": chats(&world),
            });
            let expected = json!({"answer": step["answer"], "workflows": step["workflows"], "runs": step["runs"], "chats": step["chats"]});
            let (actual, expected) = (plain_actual.value(&actual), plain_expected.value(&expected));
            if actual != expected {
                let part = ["answer", "workflows", "runs", "chats"].into_iter().find(|key| actual[key] != expected[key]).unwrap_or("answer");
                failures.push(format!(
                    "{title} / step {index} {name} {}\n  differs in {part}\n  want: {}\n  got:  {}",
                    step["args"].to_string().chars().take(100).collect::<String>(),
                    expected[part].to_string().chars().take(900).collect::<String>(),
                    actual[part].to_string().chars().take(900).collect::<String>()
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{} of {steps} steps differ:\n{}", failures.len(), failures.iter().take(8).cloned().collect::<Vec<_>>().join("\n"));
}
