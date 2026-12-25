//! The pinned engine itself, with a model on this computer that calls its shell. On Windows the engine
//! keeps its own shell, so what a command started is ended by the engine at a Stop, and by the job that
//! the host puts the harness in when the harness ends. Elsewhere a command runs through `bk-exec`, which this doesn't
//! set up, so these are tests of Windows only.
//!
//! It needs the engine (`BOTKINS_TEST_ENGINE`, or a download) and Node, so it does not run by itself:
//!
//!     cargo test -p bk-next --test real_engine -- --include-ignored

#![cfg(windows)]
// The harness's own failures are asked for whole.
#![allow(clippy::result_large_err)]

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{Router, body::Body, response::Response};
use bk_next::{
    Host, Options,
    gateway::{Address, Connection, ModelFacts, Scripted as ScriptedGateway, Wire},
    install::EngineInstall,
    workspace::testing::Scripted as ScriptedWorkspace,
};
use bk_proto::session::call;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// Each writes its number down and stays: the command, one it started, and one whose parent is gone.
const TREE: &str = r#"
const { spawn } = require("node:child_process");
const { writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
const [dir, role] = process.argv.slice(2);
const file = join(dir, role + ".pid");
writeFileSync(file + ".new", String(process.pid));
renameSync(file + ".new", file);
const start = (next, detached) => spawn(process.execPath, [__filename, dir, next], { detached, stdio: "ignore", windowsHide: true }).unref();
if (role === "command") { start("child", false); start("leaver", false); }
if (role === "leaver") { start("orphan", true); setTimeout(() => process.exit(0), 500); }
setInterval(() => {}, 1000);
"#;

const ROLES: [&str; 3] = ["command", "child", "orphan"];

/// The tests share one installed engine, and two that install it at once get in each other's way.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A model that calls the shell with `command` when the person speaks, and says "Done." after it.
async fn model(command: String) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let base = format!("http://{}", listener.local_addr().expect("an address"));
    let answer = move |body: axum::body::Bytes| {
        let command = command.clone();
        async move {
            let body: Value = serde_json::from_slice(&body).unwrap_or_default();
            let shell = body["tools"].as_array().is_some_and(|tools| tools.iter().any(|tool| tool["function"]["name"] == "shell"));
            let spoke = body["messages"].as_array().and_then(|messages| messages.last()).is_some_and(|last| last["role"] == "user");
            let delta = if shell && spoke {
                json!({"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "shell", "arguments": json!({"command": command}).to_string()}}]})
            } else {
                json!({"content": "Done."})
            };
            let finish = if shell && spoke { "tool_calls" } else { "stop" };
            let chunk = |delta: Value, finish: Value| {
                format!(
                    "data: {}\n\n",
                    json!({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m1", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]})
                )
            };
            let said = format!("{}{}data: [DONE]\n\n", chunk(delta, Value::Null), chunk(json!({}), json!(finish)));
            Response::builder().header("content-type", "text/event-stream").body(Body::from(said)).expect("a response")
        }
    };
    let routes = Router::new().fallback(answer);
    tokio::spawn(async move { axum::serve(listener, routes).await });
    base
}

fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// A harness on the real engine, with one chat open whose bot starts the tree when spoken to.
async fn harness(dir: &Path) -> Arc<Host> {
    let script = dir.join("tree.cjs");
    std::fs::write(&script, TREE).expect("the script");
    let command = format!("node \"{}\" \"{}\" command", slashes(&script), slashes(dir));
    let connection = Connection {
        name: "chatgpt".into(),
        display: Some("ChatGPT".into()),
        wire: Some(Wire::ChatCompletions),
        path: "/chatgpt/s/chat".into(),
        models: vec![ModelFacts {
            id: "m1".into(),
            name: Some("M1".into()),
            input: vec!["text".into()],
            reasoning: false,
            max_tokens: Some(8000),
            context_window: Some(200_000),
            max_prompt: None,
        }],
    };
    let gateway = Arc::new(ScriptedGateway::new(Address { base_url: model(command).await, secret: "s".into() }, vec![connection]));
    // One copy of the engine for the tests of this run.
    let bin = std::env::temp_dir().join("botkins-test-engine");
    if let Some(engine) = std::env::var_os("BOTKINS_TEST_ENGINE") {
        let folder = bin.join(bk_next::install::VERSION);
        std::fs::create_dir_all(&folder).expect("a folder");
        let name = format!("opencode{}", std::env::consts::EXE_SUFFIX);
        if !folder.join(&name).exists() {
            std::fs::copy(engine, folder.join(&name)).expect("a copy of the engine");
        }
    }
    let install = EngineInstall::new(bin).expect("an install");
    let mut options = Options::new(dir.join("botkins-harness"), ScriptedWorkspace::new(), gateway, install);
    options.compute = Some(bk_compute::Compute::open(dir.join("ledger"), bk_compute::Options::default()).expect("a ledger"));
    let host = Host::new(options).await.expect("a host");
    let folder = dir.join("work");
    std::fs::create_dir_all(&folder).expect("a folder");
    let spec = json!({"sessionId": "chat", "folder": folder.to_string_lossy(), "model": {"model": "m1", "provider": "chatgpt", "source": "chatgpt"},
        "approval": "all", "instructions": "Be brief."});
    bk_next::dispatch(&host, call::OPEN, json!({"spec": spec}), CancellationToken::new()).await.expect("opened");
    host
}

fn send(host: &Arc<Host>) -> tokio::task::JoinHandle<bk_next::failure::Outcome<Value>> {
    let host = host.clone();
    tokio::spawn(async move {
        let message = json!({"sessionId": "chat", "turn": "t1", "message": {"prompt": "go"}});
        bk_next::dispatch(&host, call::SEND, message, CancellationToken::new()).await
    })
}

fn numbers(dir: &Path) -> Option<Vec<u32>> {
    ROLES.iter().map(|role| std::fs::read_to_string(dir.join(format!("{role}.pid"))).ok()?.parse().ok()).collect()
}

/// Waits until the three of the tree run.
async fn started(dir: &Path) -> Vec<u32> {
    // The first time the engine is downloaded before anything runs.
    for _ in 0..6000 {
        if let Some(pids) = numbers(dir) {
            return pids;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the command never started");
}

/// Which of the tree still run after a while.
async fn left(pids: &[u32]) -> Vec<&'static str> {
    let still = || ROLES.iter().zip(pids).filter(|(_, pid)| bk_base::os::alive(**pid)).map(|(role, _)| *role).collect::<Vec<_>>();
    for _ in 0..200 {
        if still().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    still()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads, and Node"]
async fn a_stop_ends_the_command_and_everything_it_started() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let host = harness(dir.path()).await;
    let mut sending = send(&host);
    let pids = tokio::select! {
        pids = started(dir.path()) => pids,
        ended = &mut sending => panic!("the turn ended before the command started: {ended:?}"),
    };
    assert!(pids.iter().all(|pid| bk_base::os::alive(*pid)), "{pids:?}");
    bk_next::dispatch(&host, call::ABORT, json!({"sessionId": "chat"}), CancellationToken::new()).await.expect("aborted");
    tokio::time::timeout(Duration::from_secs(30), sending).await.expect("ended in time").expect("joined").expect("a stopped turn is not a failure");
    assert_eq!(left(&pids).await, Vec::<&str>::new());
}

/// The harness of the next test: it holds a running command until it is ended.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a part of nothing_is_left_when_the_harness_ends"]
async fn holds_a_command() {
    let Some(dir) = std::env::var_os("BOTKINS_TEST_HELD") else { return };
    let dir = PathBuf::from(dir);
    // Only once it is in the job: what it starts from now on is in it too.
    while !dir.join("go").exists() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let host = harness(&dir).await;
    let ended = send(&host).await;
    println!("the turn ended: {ended:?}");
}

/// The host puts each of its processes into a job of its own, which ends when the host is gone.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads, and Node"]
async fn nothing_is_left_when_the_harness_ends() {
    use std::os::windows::io::AsRawHandle;

    // Held while the other harness runs: that one is a process of its own.
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let mut command = std::process::Command::new(std::env::current_exe().expect("this program"));
    command.args(["--exact", "holds_a_command", "--include-ignored", "--nocapture"]).env("BOTKINS_TEST_HELD", dir.path());
    let mut harness = command.spawn().expect("a harness");
    let job = bk_base::os::Job::new().expect("a job");
    job.add(harness.as_raw_handle()).expect("in the job");
    std::fs::write(dir.path().join("go"), "").expect("go");
    let pids = started(dir.path()).await;
    assert!(pids.iter().all(|pid| bk_base::os::alive(*pid)), "{pids:?}");
    // Nothing is asked to end: the handle closes, as when the host is killed.
    drop(job);
    let _ = harness.wait();
    assert_eq!(left(&pids).await, Vec::<&str>::new());
}
