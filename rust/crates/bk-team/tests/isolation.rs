//! team-isolation.mjs against what the JavaScript answers: the checks, and the turn run through a fake `docker`
//! (tests/fake-docker.mjs, which needs `node` on the search path; without it the turn tests are skipped).

mod common;

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use bk_base::{Map, Value, json};
use bk_team::isolation::{self, Connection, Models, Turn, Workspace};
use common::{Answer, check, expand, load, read, same};
use tokio::sync::watch;

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

#[test]
fn check_goldens() {
    let golden = load("isolation.json");
    check(&golden, |name, a| {
        let none = Value::Null;
        let arg = |index: usize| a.get(index).unwrap_or(&none);
        match name {
            "isolatedChat" => some(isolation::isolated_chat(arg(0), arg(1), arg(2)).into()),
            "isolatedInput" => {
                let world = arg(0);
                let ws = Workspace {
                    team: world.get("team").cloned(),
                    invited: world.get("invited").and_then(Value::as_array).cloned(),
                    linked_team: world.get("linked").and_then(Value::as_bool).unwrap_or(false),
                    active: world.get("active").and_then(Value::as_bool).unwrap_or(false),
                };
                let mut chat = arg(1).clone();
                isolation::isolated_input(&ws, &mut chat, arg(2), arg(3)).map(|()| Some(chat)).map_err(|error| error.to_string())
            }
            other => panic!("no function {other}"),
        }
    });
}

fn node_here() -> bool {
    Command::new("node").arg("--version").output().is_ok_and(|out| out.status.success())
}

static STATIONS: AtomicUsize = AtomicUsize::new(0);

/// A fake docker in a folder of its own, for one mode: its path and the file it records its arguments in.
fn station(mode: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!("bk-team-iso-{}-{}", std::process::id(), STATIONS.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir_all(&dir).expect("a folder");
    let log = dir.join("args.jsonl");
    fs::write(&log, "").expect("a log");
    let fake = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-docker.mjs");
    (program(&dir, &log, mode, &fake), log)
}

#[cfg(unix)]
fn program(dir: &Path, log: &Path, mode: &str, fake: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let script = dir.join("docker");
    fs::write(&script, format!("#!/bin/sh\nFAKE_ARGS='{}' FAKE_MODE='{mode}' exec node '{}' \"$@\"\n", log.display(), fake.display())).expect("a script");
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).expect("executable");
    script
}

/// Windows starts no shell script as a program, so tests/stand-in/docker.rs is built once and copied in.
#[cfg(windows)]
fn program(dir: &Path, log: &Path, mode: &str, fake: &Path) -> PathBuf {
    static BUILT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    let built = BUILT.get_or_init(|| {
        let out = std::env::temp_dir().join(format!("bk-team-docker-{}.exe", std::process::id()));
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/stand-in/docker.rs");
        let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
        let built = Command::new(rustc).args(["--edition", "2024", "-o"]).arg(&out).arg(source).status().expect("rustc");
        assert!(built.success(), "the stand-in for docker did not build");
        out
    });
    let program = dir.join("docker.exe");
    fs::copy(built, &program).expect("a program");
    fs::write(dir.join("station.txt"), format!("{}\n{mode}\n{}\n", log.display(), fake.display())).expect("a station");
    program
}

fn calls(log: &Path) -> Value {
    let text = fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<Value> = text
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            let args: Vec<Value> = serde_json::from_str(line).expect("a list");
            Value::Array(args.into_iter().map(|arg| Value::String(normalize(arg.as_str().unwrap_or_default()))).collect())
        })
        .collect();
    Value::Array(lines)
}

/// "botkins-turn-<uuid>" as "botkins-turn-ID".
fn normalize(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("botkins-turn-") {
        out.push_str(&rest[..at + 13]);
        let tail = &rest[at + 13..];
        let id = tail.bytes().take_while(|b| b.is_ascii_hexdigit() || *b == b'-').count().min(36);
        out.push_str("ID");
        rest = &tail[id..];
    }
    out.push_str(rest);
    out
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread().enable_all().worker_threads(2).build().expect("a runtime")
}

fn stop_after(sender: watch::Sender<bool>, ms: u64) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        let _ = sender.send(true);
    });
}

#[test]
fn the_turn_runs_as_the_javascript_does() {
    if !node_here() {
        eprintln!("skipped: node is not on the search path");
        return;
    }
    let raw = read("isolation-turns.json");
    assert_eq!(raw["image"], isolation::RUNNER_IMAGE);
    let runs = expand(&raw["turns"], &raw);
    let mut wrong = Vec::new();
    for one in runs.as_array().expect("runs") {
        let scenario = &one["scenario"];
        let label = scenario["label"].as_str().unwrap_or_default();
        let mode = scenario.get("mode").and_then(Value::as_str).unwrap_or("real");
        let (script, log) = station(mode);
        let program = if scenario.get("missing").and_then(Value::as_bool).unwrap_or(false) { PathBuf::from("/nonexistent/docker") } else { script };
        let turns = scenario.get("turns").and_then(Value::as_array).cloned().unwrap_or_else(|| vec![json!({ "role": "user", "text": "hi" })]);
        let name = Some(scenario.get("name").cloned().unwrap_or_else(|| "Pip".into()));
        let abort = scenario.get("abort").and_then(Value::as_str).unwrap_or("");
        let infer = scenario.get("infer").cloned().unwrap_or_else(|| json!({ "reply": "Hello" }));
        let inferred: Mutex<Vec<Value>> = Mutex::new(Vec::new());
        let rt = runtime();
        let answer = rt.block_on(async {
            let (sender, receiver) = watch::channel(abort == "start");
            if abort == "late" {
                stop_after(sender.clone(), 400);
            }
            let sender_for_infer = sender.clone();
            let turn = Turn { program, ..Turn::new(name, turns) };
            let result = isolation::run_isolated(
                turn,
                |messages| {
                    inferred.lock().expect("lock").push(Value::Array(messages));
                    let abort = abort.to_owned();
                    async move {
                        if let Some(message) = infer.get("throw").and_then(Value::as_str) {
                            return Err(bk_base::Error::new(message));
                        }
                        if abort == "infer" {
                            stop_after(sender_for_infer, 20);
                            std::future::pending::<()>().await;
                        }
                        if infer.get("wait").is_some() {
                            std::future::pending::<()>().await;
                        }
                        Ok(infer["reply"].as_str().unwrap_or_default().to_owned())
                    }
                },
                receiver,
            )
            .await;
            tokio::time::sleep(Duration::from_millis(700)).await;
            drop(sender);
            result
        });
        let mut have = Map::new();
        match answer {
            Ok(text) => have.insert("v".into(), text.into()),
            Err(error) => have.insert("e".into(), error.to_string().into()),
        };
        let have = json!({ "answer": Value::Object(have), "inferred": inferred.into_inner().expect("lock"), "calls": calls(&log) });
        for key in ["answer", "inferred", "calls"] {
            if !same(&have[key], &one[key]) {
                wrong.push(format!("{label}: {key}\n  JS:   {}\n  Rust: {}", clip(&one[key]), clip(&have[key])));
            }
        }
    }
    assert!(wrong.is_empty(), "{} differences:\n{}", wrong.len(), wrong.join("\n"));
    assert!(runs.as_array().expect("runs").len() >= 20);
}

fn clip(value: &Value) -> String {
    let text = value.to_string();
    if text.len() > 700 { format!("{}…", text.chars().take(700).collect::<String>()) } else { text }
}

/// The host's providers, as a scenario describes them.
struct Providers {
    world: Value,
    posted: Mutex<Vec<Value>>,
    answers: Mutex<usize>,
}

fn pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value
        .and_then(Value::as_object)
        .map(|fields| fields.iter().map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned())).collect())
        .unwrap_or_default()
}

impl Models for Providers {
    fn effective_model(&self, _chat: &Value) -> Option<Value> {
        if self.world.get("noModel").and_then(Value::as_bool).unwrap_or(false) {
            return None;
        }
        Some(self.world.get("choice").cloned().unwrap_or_else(|| json!({ "provider": "openrouter", "model": "m1" })))
    }
    fn is_enabled(&self, provider: &str) -> bool {
        let all = || json!(["openrouter", "foundry", "openai-api", "claude"]);
        let listed =
            |key: &str| self.world.get(key).cloned().unwrap_or_else(all).as_array().is_some_and(|list| list.iter().any(|one| one.as_str() == Some(provider)));
        listed("known") && listed("enabled")
    }
    fn connection(&self, _provider: &str) -> Option<Connection> {
        let connection = match self.world.get("connection") {
            Some(Value::Null) => return None,
            Some(connection) => connection.clone(),
            None => json!({ "baseUrl": "https://api.example/v1", "headers": { "authorization": "Bearer k" } }),
        };
        Some(Connection {
            base_url: connection["baseUrl"].as_str().unwrap_or_default().to_owned(),
            query: pairs(connection.get("query")),
            headers: pairs(connection.get("headers")),
        })
    }
    async fn post(&self, url: &str, headers: &[(String, String)], body: String) -> Option<Value> {
        let headers: Map = headers.iter().map(|(key, value)| (key.clone(), value.as_str().into())).collect();
        self.posted.lock().expect("lock").push(json!({ "url": url, "method": "POST", "redirect": "error", "headers": Value::Object(headers), "body": body }));
        let answers = self
            .world
            .get("answers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_else(|| vec![json!({ "ok": true, "json": { "choices": [{ "message": { "content": "Hi there" } }] } })]);
        let mut seen = self.answers.lock().expect("lock");
        *seen += 1;
        let next = &answers[(*seen).min(answers.len()) - 1];
        if next == "throw" || !next["ok"].as_bool().unwrap_or(false) || next.get("badJson").is_some() { None } else { Some(next["json"].clone()) }
    }
}

#[test]
fn the_reply_asks_the_model_as_the_javascript_does() {
    if !node_here() {
        eprintln!("skipped: node is not on the search path");
        return;
    }
    let raw = read("isolation-turns.json");
    let runs = expand(&raw["replies"], &raw);
    let mut wrong = Vec::new();
    for one in runs.as_array().expect("runs") {
        let scenario = &one["scenario"];
        let label = scenario["label"].as_str().unwrap_or_default();
        let (script, log) = station("real");
        let models = Providers { world: scenario.clone(), posted: Mutex::new(Vec::new()), answers: Mutex::new(0) };
        let bot = scenario.get("bot").cloned().unwrap_or_else(|| json!({ "name": "Pip" }));
        let rt = runtime();
        let result = rt.block_on(async {
            let (_sender, receiver) = watch::channel(false);
            let result = isolation::isolated_reply(&models, script, &scenario["chat"], bot.get("name"), receiver).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            result
        });
        let mut answer = Map::new();
        match result {
            Ok(text) => answer.insert("v".into(), text.into()),
            Err(error) => answer.insert("e".into(), error.to_string().into()),
        };
        let ran = calls(&log).as_array().expect("calls").iter().filter(|call| call[0] == "run").count();
        let have = json!({ "answer": Value::Object(answer), "fetched": models.posted.into_inner().expect("lock"), "ran": ran });
        for key in ["answer", "fetched", "ran"] {
            if !same(&have[key], &one[key]) {
                wrong.push(format!("{label}: {key}\n  JS:   {}\n  Rust: {}", clip(&one[key]), clip(&have[key])));
            }
        }
    }
    assert!(wrong.is_empty(), "{} differences:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn the_container_is_run_with_these_arguments() {
    let args = isolation::docker_args("botkins-turn-ID");
    assert_eq!(
        args[..18].join(" "),
        format!(
            "run --pull=never --rm --name botkins-turn-ID -i --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=65534:65534 --pids-limit=32 --memory=128m --cpus=1 --tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m {} node -e",
            isolation::RUNNER_IMAGE
        )
    );
    assert_eq!(args.len(), 19);
    assert_eq!(args[18], format!("({})()", isolation::RUNNER));
}
