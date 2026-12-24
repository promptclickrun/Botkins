//! When the pinned engine itself reduces a chat's context, with a model on this computer that counts what it is sent.
//! Botkins takes no tool result out by itself, so the engine is all that keeps a long chat inside its model's window:
//! it does so at the point the person set, and not before.
//!
//! It needs the engine (`BOTKINS_TEST_ENGINE`, or a download), so it does not run by itself:
//!
//!     cargo test -p bk-next --test real_compaction -- --include-ignored

// The harness's own failures are asked for whole.
#![allow(clippy::result_large_err)]

use std::{
    path::Path,
    sync::{Arc, Mutex},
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

/// The tests share one installed engine, and two that install it at once get in each other's way.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const SUMMARY: &str = "## Objective\n- Read the files.\n\n## Next Move\n1. Go on.";

/// One request as the model saw it.
#[derive(Clone, Debug)]
struct Seen {
    tokens: usize,
    /// The engine asked for a summary.
    summary: bool,
    refused: bool,
    /// The files whose whole text it has.
    files: Vec<usize>,
    /// It starts with a summary of what came before.
    compacted: bool,
}

type Log = Arc<Mutex<Vec<Seen>>>;

fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        other => other.as_array().into_iter().flatten().filter_map(|part| part["text"].as_str()).collect(),
    }
}

/// A model with a window of `window` tokens. To "read 3 to 7" it reads those files, all at once, and then says "Done.".
/// It refuses what is larger than its window, and tells the size of what it takes.
async fn model(window: usize, files: usize, log: Log) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let base = format!("http://{}", listener.local_addr().expect("an address"));
    let answer = move |body: axum::body::Bytes| {
        let log = log.clone();
        async move {
            let request: Value = serde_json::from_slice(&body).unwrap_or_default();
            let messages = request["messages"].as_array().cloned().unwrap_or_default();
            let tokens = (request["messages"].to_string().len() + request["tools"].to_string().len()) / 4;
            let last = messages.last().cloned().unwrap_or_default();
            let said = text_of(&last);
            let whole = messages.iter().map(text_of).collect::<Vec<_>>().join("\n");
            let summary = said.contains("MUST use this format");
            let refused = tokens > window;
            log.lock().expect("the log").push(Seen {
                tokens,
                summary,
                refused,
                files: (0..files).filter(|at| whole.contains(&format!("start-{at}.")) && whole.contains(&format!("end-{at}."))).collect(),
                compacted: whole.contains("<conversation-checkpoint>"),
            });
            if refused {
                let error =
                    json!({"error": {"message": format!("This model's maximum context length is {window} tokens."), "code": "context_length_exceeded"}});
                return Response::builder().status(400).header("content-type", "application/json").body(Body::from(error.to_string())).expect("a response");
            }
            let asked = (last["role"] == "user" && !summary)
                .then(|| said.rsplit("read ").next().and_then(|rest| rest.split_once(" to ")))
                .flatten()
                .and_then(|(from, to)| Some((from.trim().parse::<usize>().ok()?, to.split_whitespace().next()?.parse::<usize>().ok()?)));
            let (delta, finish) = match asked {
                Some((from, to)) => {
                    let calls: Vec<Value> = (from..=to)
                        .enumerate()
                        .map(|(at, file)| {
                            let input = json!({"path": format!("file-{file}.txt")}).to_string();
                            json!({"index": at, "id": format!("call_{file}"), "type": "function", "function": {"name": "read", "arguments": input}})
                        })
                        .collect();
                    (json!({"tool_calls": calls}), "tool_calls")
                }
                None => (json!({"content": if summary { SUMMARY } else { "Done." }}), "stop"),
            };
            let chunk = |delta: Value, finish: Value, usage: Value| {
                let choices = json!([{"index": 0, "delta": delta, "finish_reason": finish}]);
                format!("data: {}\n\n", json!({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m1", "choices": choices, "usage": usage}))
            };
            let usage = json!({"prompt_tokens": tokens, "completion_tokens": 20, "total_tokens": tokens + 20});
            let said = format!("{}{}data: [DONE]\n\n", chunk(delta, Value::Null, Value::Null), chunk(json!({}), json!(finish), usage));
            Response::builder().header("content-type", "text/event-stream").body(Body::from(said)).expect("a response")
        }
    };
    let routes = Router::new().fallback(answer).layer(axum::extract::DefaultBodyLimit::disable());
    tokio::spawn(async move { axum::serve(listener, routes).await });
    base
}

/// A chat on the real engine whose folder has `files` files of `size` bytes, compacted at `trigger` percent of `window`.
async fn chat(dir: &Path, window: usize, trigger: u64, files: usize, size: usize) -> (Arc<Host>, Log) {
    let folder = dir.join("work");
    std::fs::create_dir_all(&folder).expect("a folder");
    for at in 0..files {
        let line = format!("{}\n", "word ".repeat(16));
        let text = format!("start-{at}.\n{}end-{at}.\n", line.repeat(size / line.len()));
        std::fs::write(folder.join(format!("file-{at}.txt")), text).expect("a file");
    }
    let log = Log::default();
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
            max_tokens: Some(4000),
            context_window: Some(window as u64),
        }],
    };
    let address = Address { base_url: model(window, files, log.clone()).await, secret: "s".into() };
    let gateway = Arc::new(ScriptedGateway::new(address, vec![connection]));
    // One copy of the engine for the tests of this run.
    let bin = std::env::temp_dir().join("botkins-test-engine");
    if let Some(engine) = std::env::var_os("BOTKINS_TEST_ENGINE") {
        let version = bin.join(bk_next::install::VERSION);
        std::fs::create_dir_all(&version).expect("a folder");
        let name = format!("opencode{}", std::env::consts::EXE_SUFFIX);
        if !version.join(&name).exists() {
            std::fs::copy(engine, version.join(&name)).expect("a copy of the engine");
        }
    }
    let install = EngineInstall::new(bin).expect("an install");
    let mut options = Options::new(dir.join("botkins-harness"), ScriptedWorkspace::new(), gateway, install);
    options.compute = Some(bk_compute::Compute::open(dir.join("ledger"), bk_compute::Options::default()).expect("a ledger"));
    let host = Host::new(options).await.expect("a host");
    let spec = json!({"sessionId": "chat", "folder": folder.to_string_lossy(), "model": {"model": "m1", "provider": "chatgpt", "source": "chatgpt"},
        "approval": "all", "instructions": "Be brief.", "compaction": {"triggerPercent": trigger, "keepPercent": 20}});
    bk_next::dispatch(&host, call::OPEN, json!({"spec": spec}), CancellationToken::new()).await.expect("opened");
    (host, log)
}

async fn say(host: &Arc<Host>, turn: usize, prompt: &str) {
    let message = json!({"sessionId": "chat", "turn": format!("t{turn}"), "message": {"prompt": prompt}});
    let answer = bk_next::dispatch(host, call::SEND, message, CancellationToken::new()).await.expect("a reply");
    assert_eq!(answer["text"], "Done.", "{prompt}");
}

/// The requests of the conversation itself.
fn turns(log: &Log) -> Vec<Seen> {
    log.lock().expect("the log").iter().filter(|seen| !seen.summary && !seen.files.is_empty()).cloned().collect()
}

fn shown(log: &Log) -> String {
    log.lock().expect("the log").iter().map(|seen| format!("{seen:?}\n")).collect()
}

/// Turn by turn past the set point: every result is there in full until then, and then the chat is compacted.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_long_chat_is_whole_until_the_set_point_and_compacted_there() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    // Five files of 5,000 tokens for each turn: 100,000 tokens are reached with the fourth.
    let (window, files) = (200_000, 35);
    let (host, log) = chat(dir.path(), window, 50, files, 20_000).await;
    for turn in 0..7 {
        say(&host, turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
    }
    println!("{}", shown(&log));
    let turns = turns(&log);
    assert!(turns.iter().all(|seen| !seen.refused), "nothing was too large");
    let first = turns.iter().position(|seen| seen.compacted).expect("compacted at some point");
    for seen in &turns[..first] {
        let newest = seen.files.last().expect("a file");
        assert_eq!(seen.files, (0..=*newest).collect::<Vec<_>>(), "all that was read is there");
    }
    let before = turns[first - 1].tokens;
    assert!(before < window / 2 && before > window * 35 / 100, "compacted at half the window: the last whole request had {before} tokens");
    assert!(turns.iter().all(|seen| seen.tokens < window / 2), "no request went past the set point");
}

/// One turn that alone is larger than a small window: 20 files of 2,500 tokens, all read at once.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_small_window_does_not_overflow() {
    let _turn = ONE_AT_A_TIME.lock().await;
    for (window, trigger) in [(32_000, 50), (32_000, 95), (64_000, 50), (64_000, 95)] {
        let dir = tempfile::tempdir().expect("a folder");
        let (host, log) = chat(dir.path(), window, trigger, 30, 10_000).await;
        say(&host, 0, "read 0 to 1").await;
        say(&host, 1, "read 2 to 21").await;
        say(&host, 2, "read 22 to 24").await;
        println!("{window} at {trigger}%\n{}", shown(&log));
        let seen = log.lock().expect("the log").clone();
        assert!(seen.iter().all(|seen| !seen.refused), "{window} at {trigger}%: a request was too large");
        assert!(seen.iter().any(|seen| seen.compacted), "{window} at {trigger}%: never compacted");
    }
}

/// Twenty results at once at a quarter of a large window, then a question: all of them are still there.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn twenty_results_of_one_turn_are_there_for_the_next() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let (host, log) = chat(dir.path(), 1_000_000, 50, 20, 50_000).await;
    say(&host, 0, "read 0 to 19").await;
    say(&host, 1, "what did the third one say?").await;
    println!("{}", shown(&log));
    let turns = turns(&log);
    let last = turns.last().expect("a request");
    assert_eq!(last.files, (0..20).collect::<Vec<_>>());
    assert!(last.tokens > 240_000, "{}", last.tokens);
    assert!(turns.iter().all(|seen| !seen.compacted && !seen.refused));
    assert!(log.lock().expect("the log").iter().all(|seen| !seen.summary), "nothing was summarized");
}
