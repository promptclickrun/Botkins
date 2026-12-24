//! `hook-tools.mjs` against what Node answers: the words of each tool, when they are offered, and what each does with a yes or a no.

#![cfg(unix)]

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use async_trait::async_trait;
use bk_base::json::Json;
use bk_base::{Value, js, json};
use bk_plugins::hook_tools::{HookApprover, HookTools, hook_tool_specs, hook_tools_offered};
use bk_plugins::hooks::{Hooks, HooksHost, ProcessRunner};
use bk_plugins::process::{HookOptions, HookRun};
use common::{expand_deep, golden, same};
use regex::Regex;

#[test]
fn the_words_and_the_gate() {
    let golden = golden("hook-tools");
    same("specs", &Value::Array(hook_tool_specs()), golden.at("specs"));
    for case in golden.list("gate") {
        let given = |key: &str| Some(case.at(key)).filter(|value| !value.has("undef"));
        assert_eq!(hook_tools_offered(case.at("chat"), given("run"), given("task")), case.at("offered").as_bool().unwrap(), "{}", case.at("name"));
    }
}

struct Host(PathBuf);

impl HooksHost for Host {
    fn dir(&self) -> PathBuf {
        self.0.clone()
    }
}

struct Done;

#[async_trait]
impl ProcessRunner for Done {
    async fn run(&self, _command: &str, _input: &Value, _options: &HookOptions<'_>) -> HookRun {
        HookRun {
            output: Some(r#"{"additionalContext":"ran"}"#.to_owned()),
            code: Some(0),
            timed_out: false,
            error: None,
            stderr: String::new(),
            stderr_cut: false,
            ms: 3,
        }
    }
}

struct Turn {
    live: AtomicBool,
    answers: Mutex<Vec<String>>,
    asked: Mutex<Vec<Value>>,
}

#[async_trait]
impl HookApprover for Turn {
    fn active(&self) -> bool {
        self.live.load(Ordering::SeqCst)
    }
    async fn ask(&self, title: &str, detail: &str) -> bool {
        self.asked.lock().unwrap().push(json!({ "botId": "b1", "kind": "permission", "review": true, "title": title, "detail": detail }));
        let mut answers = self.answers.lock().unwrap();
        let action = if answers.is_empty() { "approve".to_owned() } else { answers.remove(0) };
        action == "approve"
    }
    fn bot_name(&self, id: &str) -> Option<String> {
        HashMap::from([("b1", "Pip"), ("b2", "Sc\u{202e}out")]).get(id).map(|name| (*name).to_owned())
    }
}

static HOOK_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"hook_[0-9a-f]{16}").unwrap());
static UUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap());
static TIMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(\\?)"(created|updated|started|timestamp)\\?":\s*(?:\\?"[^"\\]*\\?"|\d+)"#).unwrap());

fn flat(text: &str) -> String {
    let mut hooks: HashMap<String, usize> = HashMap::new();
    let text = HOOK_ID.replace_all(text, |found: &regex::Captures| {
        let next = hooks.len() + 1;
        format!("#hook{}", hooks.entry(found[0].to_owned()).or_insert(next))
    });
    let mut uuids: HashMap<String, usize> = HashMap::new();
    let text = UUID.replace_all(&text, |found: &regex::Captures| {
        let next = uuids.len() + 1;
        format!("#id{}", uuids.entry(found[0].to_owned()).or_insert(next))
    });
    TIMES
        .replace_all(
            &text,
            |found: &regex::Captures| if found[1].is_empty() { format!("\"{}\":\"<t>\"", &found[2]) } else { format!("\\\"{}\\\":\\\"<t>\\\"", &found[2]) },
        )
        .into_owned()
}

#[tokio::test]
async fn each_tool_asks_and_acts_as_node_does() {
    let golden = golden("hook-tools");
    for scenario in golden.list("scenarios") {
        let name = scenario.text("name").unwrap();
        let root = PathBuf::from("/tmp/bk-plugins-golden-hooktools").join(name);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let hooks = Hooks::open(Arc::new(Host(root.clone())), Arc::new(Done)).unwrap();
        let turn = Arc::new(Turn { live: AtomicBool::new(true), answers: Mutex::new(Vec::new()), asked: Mutex::new(Vec::new()) });
        let tools = HookTools::new(hooks, "b1", turn.clone());
        let mut ids: Vec<String> = Vec::new();
        let mut results: Vec<Value> = Vec::new();
        for step in scenario.list("steps") {
            *turn.answers.lock().unwrap() = step.list("answers").iter().map(|answer| answer.as_str().unwrap().to_owned()).collect();
            turn.live.store(step.at("ended") != &Value::Bool(true), Ordering::SeqCst);
            turn.asked.lock().unwrap().clear();
            let mut args = expand_deep(step.at("args"));
            if let Some(map) = args.as_object_mut() {
                for value in map.values_mut() {
                    if let Some(n) = value.get("$hook").and_then(Value::as_u64) {
                        *value = json!(ids.get(n as usize - 1).cloned().unwrap_or_else(|| "hook_unknown".into()));
                    }
                }
            }
            let tool = step.text("tool").unwrap();
            let mut out = json!({ "tool": tool });
            match tools.call(tool, &args).await {
                Ok(text) => {
                    if tool == "hook_add" && text != "The person declined." {
                        ids.push(serde_json::from_str::<Value>(&text).unwrap().at("saved").at("id").as_str().unwrap().to_owned());
                    }
                    out["result"] = json!(text);
                }
                Err(error) => out["error"] = json!(error.message()),
            }
            out["asked"] = Value::Array(turn.asked.lock().unwrap().clone());
            results.push(out);
        }
        let got: Value = serde_json::from_str(&flat(&js::stringify(&Value::Array(results)).replace(root.to_string_lossy().as_ref(), "<root>"))).unwrap();
        for (index, (got, expected)) in got.as_array().unwrap().iter().zip(scenario.list("results")).enumerate() {
            same(&format!("{name}: step {index} ({})", scenario.list("steps")[index].at("tool")), got, expected);
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
