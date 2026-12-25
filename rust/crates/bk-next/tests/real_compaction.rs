//! When a chat is compacted and what it keeps then, on the pinned engine and through the real gateway, with models on
//! this computer that count what they are sent. Botkins takes no tool result out by itself: a chat is whole up to the
//! point the person set (`autoCompactPercent`), and from there has a summary and its newest part, as much of it as the
//! person set (`compactKeepPercent`) of its own model's window.
//!
//! It needs the engine (`BOTKINS_TEST_ENGINE`, or a download), so it does not run by itself:
//!
//!     cargo test -p bk-next --test real_compaction -- --include-ignored

#![cfg(feature = "gateway")]
// The harness's own failures are asked for whole.
#![allow(clippy::result_large_err)]

use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use axum::{Router, body::Body, response::Response};
use bk_gateway::{GatewayOptions, PlanError, history::said, request_prompt::Api, seams::*};
use bk_ipc::BoxFuture;
use bk_next::{
    Host, Options,
    install::EngineInstall,
    plans::{ModelSource, Plans, Setup},
    workspace::testing::Scripted as ScriptedWorkspace,
};
use bk_proto::session::{CONTEXT_NOTE, PROMPT_RENEWED, call};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// The tests share one installed engine, and two that install it at once get in each other's way.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const SUMMARY: &str = "## Objective\n- Read the files.\n\n## Next Move\n1. Go on.";

/// How the message ends and begins that a compacted conversation starts with, around what is kept of it.
const KEPT: (&str, &str) = ("\n\n<recent-context>\n", "\n</recent-context>\n</conversation-checkpoint>");

/// One request as the model saw it.
#[derive(Clone)]
struct Seen {
    model: String,
    tokens: usize,
    /// The engine asked for a summary.
    summary: bool,
    refused: bool,
    /// The files whose whole text it has.
    files: Vec<usize>,
    /// It starts with a summary of what came before.
    compacted: bool,
    /// What it has of the conversation beside that summary, as text, and in tokens.
    kept: String,
    kept_tokens: usize,
    /// All of it in the order a model's cache holds it: the tools, the system prompt, the conversation.
    sent: String,
}

impl std::fmt::Debug for Seen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kind = if self.summary { "summary" } else { "request" };
        write!(
            f,
            "{} {kind} {} tokens, compacted {}, kept {}, refused {}, files {:?}",
            self.model, self.tokens, self.compacted, self.kept_tokens, self.refused, self.files
        )
    }
}

type Log = Arc<Mutex<Vec<Seen>>>;

fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        other => other.as_array().into_iter().flatten().filter_map(|part| part["text"].as_str()).collect(),
    }
}

/// A model of the tests: its window, the most one prompt may hold when that is less, and the bytes it counts a token for.
#[derive(Clone, Copy)]
struct Model {
    window: usize,
    prompt: Option<usize>,
    bytes: usize,
}

impl Model {
    fn id(self) -> String {
        format!("m{}", self.window)
    }
}

fn plain(window: usize) -> Model {
    Model { window, prompt: None, bytes: 4 }
}

/// A model that only talks, in another format than chat completions.
fn talks(log: &Log, api: Api, request: &Value) -> Response {
    let whole = request.to_string();
    let compacted = whole.contains("<conversation-checkpoint>");
    let kept = whole.split_once("<recent-context>").filter(|_| compacted).map_or("", |(_, kept)| kept).to_owned();
    let summary = whole.contains("MUST use this format");
    let tokens = whole.len() / 4;
    let (model, kept_tokens) = (format!("{api:?}"), kept.len() / 4);
    log.lock().expect("the log").push(Seen { model, tokens, summary, refused: false, files: Vec::new(), compacted, kept, kept_tokens, sent: whole });
    let reply = said(api, "m", if summary { SUMMARY } else { "Done." });
    Response::builder().header("content-type", "text/event-stream").body(Body::from(reply)).expect("a response")
}

struct Claude(Log);

impl ClaudePlan for Claude {
    fn messages(&self, request: ClaudeRequest) -> BoxFuture<Result<ClaudeAnswer, PlanError>> {
        let body = talks(&self.0, Api::Messages, &request.body).into_body();
        Box::pin(async move {
            let bytes = axum::body::to_bytes(body, usize::MAX).await.expect("a body");
            let headers = [("content-type".to_owned(), "text/event-stream".to_owned())].into();
            Ok(ClaudeAnswer { status: 200, headers, body: Box::pin(futures_util::stream::once(async move { Ok(bytes) })) })
        })
    }

    fn warm(&self, _model: &str) -> BoxFuture<()> {
        Box::pin(async {})
    }

    fn set_session_policy(&self, _session: &str, _policy: Value) {}

    fn clear_session(&self, _session: &str) {}

    fn on_request(&self, _listener: RequestListener) -> Off {
        Box::new(|| {})
    }

    fn on_tool_usage(&self, _listener: UsageListener) -> Off {
        Box::new(|| {})
    }
}

/// Models, each of which has a window. To "read 3 to 7" it reads those files, all at once, and then says "Done.".
/// It refuses what is larger than its window, and tells the size of what it takes.
async fn serve(models: Vec<Model>, files: usize, log: Log) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let base = format!("http://{}", listener.local_addr().expect("an address"));
    let answer = move |body: axum::body::Bytes| {
        let (log, models) = (log.clone(), models.clone());
        async move {
            let request: Value = serde_json::from_slice(&body).unwrap_or_default();
            let model = request["model"].as_str().unwrap_or_default().to_owned();
            let (window, bytes) = models.iter().find(|each| each.id() == model).map_or((0, 4), |each| (each.prompt.unwrap_or(each.window), each.bytes));
            if request["input"].is_array() {
                return talks(&log, Api::Responses, &request);
            }
            let messages = request["messages"].as_array().cloned().unwrap_or_default();
            let tokens = (request["messages"].to_string().len() + request["tools"].to_string().len()) / bytes;
            let last = messages.last().cloned().unwrap_or_default();
            let said = text_of(&last);
            let whole = messages.iter().map(text_of).collect::<Vec<_>>().join("\n");
            let summary = said.contains("MUST use this format");
            let refused = tokens > window;
            let start = messages.iter().map(text_of).find(|text| text.starts_with("<conversation-checkpoint>")).unwrap_or_default();
            let kept = start.split_once(KEPT.0).and_then(|(_, rest)| rest.rsplit_once(KEPT.1)).map_or("", |(kept, _)| kept);
            log.lock().expect("the log").push(Seen {
                model,
                tokens,
                summary,
                refused,
                files: (0..files).filter(|at| whole.contains(&format!("start-{at}.")) && whole.contains(&format!("end-{at}."))).collect(),
                compacted: !start.is_empty(),
                kept: kept.to_owned(),
                kept_tokens: kept.len() / bytes,
                sent: format!("{}{}", request["tools"], request["messages"]),
            });
            if refused {
                let error =
                    json!({"error": {"message": format!("This model's maximum context length is {window} tokens."), "code": "context_length_exceeded"}});
                return Response::builder().status(400).header("content-type", "application/json").body(Body::from(error.to_string())).expect("a response");
            }
            // Compacted in the middle of a turn, what was asked is answered by what follows it there.
            let open =
                if said.starts_with("<conversation-checkpoint>") { kept.rsplit("\n\n").next().is_some_and(|end| end.starts_with("[User]: ")) } else { true };
            let said = if open { said.trim_end_matches(KEPT.1).to_owned() } else { String::new() };
            let asked = (last["role"] == "user" && !summary)
                .then(|| said.rsplit("read ").next().and_then(|rest| rest.split_once(" to ")))
                .flatten()
                .and_then(|(from, to)| Some((from.trim().parse::<usize>().ok()?, to.split_whitespace().next()?.parse::<usize>().ok()?)));
            let (delta, finish) = match asked {
                Some((from, to)) => {
                    let calls: Vec<Value> = (from..=to)
                        .enumerate()
                        .map(|(at, file)| {
                            let input = json!({"path": format!("file-{file}.txt"), "limit": 2000}).to_string();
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

/// The harness on the real engine and the real gateway, with a folder of `files` files of `size` bytes.
struct Rig {
    host: Arc<Host>,
    log: Log,
    folder: String,
    workspace: Arc<ScriptedWorkspace>,
    /// The provider its chats are on.
    provider: &'static str,
    trigger: u64,
    keep: u64,
}

async fn rig(dir: &Path, models: &[Model], trigger: u64, files: usize, size: usize) -> Rig {
    rig_of(dir, Api::Chat, models, trigger, files, size).await
}

async fn rig_of(dir: &Path, api: Api, models: &[Model], trigger: u64, files: usize, size: usize) -> Rig {
    let provider = if api == Api::Messages { "claude" } else { "openai-api" };
    let folder = dir.join("work");
    std::fs::create_dir_all(&folder).expect("a folder");
    for at in 0..files {
        let line = format!("{}\n", "word ".repeat(80));
        let text = format!("start-{at}.\n{}end-{at}.\n", line.repeat(size / line.len()));
        std::fs::write(folder.join(format!("file-{at}.txt")), text).expect("a file");
    }
    let log = Log::default();
    let base = serve(models.to_vec(), files, log.clone()).await;
    let config = json!({"baseUrl": format!("{base}/v1"), "api": if api == Api::Responses { "responses" } else { "completions" }});
    let listed: Vec<Value> = models
        .iter()
        .map(|model| {
            let mut entry =
                json!({"id": model.id(), "name": model.id(), "provider": provider, "contextWindow": model.window, "maxOutput": 4000, "vision": false});
            if let Some(prompt) = model.prompt {
                entry["maxPrompt"] = json!(prompt);
            }
            entry
        })
        .collect();
    let source: ModelSource = Arc::new(move |_| {
        let listed = listed.clone();
        Box::pin(async move { listed })
    });
    let options = GatewayOptions { contexts_dir: Some(dir.join("contexts")), ..GatewayOptions::default() };
    let talked = log.clone();
    let gateway = Plans::with_setup(
        options,
        Default::default(),
        Default::default(),
        Arc::new(move |setup: Setup<'_>| {
            setup.gateway.set_claude(Some(Arc::new(Claude(talked.clone()))));
            setup.gateway.keyed().settings.configure("openai-api", &config).expect("a service");
        }),
    )
    .with_models(provider, source);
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
    let workspace = ScriptedWorkspace::new();
    let mut options = Options::new(dir.join("botkins-harness"), workspace.clone(), Arc::new(gateway), install);
    options.compute = Some(bk_compute::Compute::open(dir.join("ledger"), bk_compute::Options::default()).expect("a ledger"));
    let host = Host::new(options).await.expect("a host");
    Rig { host, log, folder: folder.to_string_lossy().into_owned(), workspace, provider, trigger, keep: 20 }
}

impl Rig {
    async fn call(&self, method: &str, params: Value) -> Value {
        bk_next::dispatch(&self.host, method, params, CancellationToken::new()).await.unwrap_or_else(|error| panic!("{method}: {}", error.message))
    }

    /// Opens a chat, named after its model.
    async fn open(&self, model: Model) {
        self.open_with(model, json!({})).await;
    }

    /// [`Self::open`], with more in its spec. Gives what the harness adds to the instructions.
    async fn open_with(&self, model: Model, more: Value) -> Value {
        let id = model.id();
        let mut spec = json!({"sessionId": id, "folder": self.folder, "model": {"model": id, "provider": self.provider, "source": self.provider},
            "approval": "all", "instructions": "Be brief.", "compaction": {"triggerPercent": self.trigger, "keepPercent": self.keep}});
        spec.as_object_mut().expect("a spec").extend(more.as_object().cloned().unwrap_or_default());
        self.call(call::OPEN, json!({"spec": spec})).await["added"].clone()
    }

    async fn say(&self, model: Model, turn: usize, prompt: &str) {
        let message = json!({"sessionId": model.id(), "turn": format!("t{turn}"), "message": {"prompt": prompt}});
        let answer = self.call(call::SEND, message).await;
        assert_eq!(answer["text"], "Done.", "{prompt}");
    }

    /// The requests of one chat's conversation itself.
    fn turns(&self, model: Model) -> Vec<Seen> {
        turns(&self.log).into_iter().filter(|seen| seen.model == model.id()).collect()
    }
}

/// A chat on a model with this window.
async fn chat(dir: &Path, window: usize, trigger: u64, files: usize, size: usize) -> (Rig, Log) {
    let rig = rig(dir, &[plain(window)], trigger, files, size).await;
    rig.open(plain(window)).await;
    let log = rig.log.clone();
    (rig, log)
}

/// What a chat kept is `percent` of its window, less at most one of its files, and its newest part, in one piece.
fn assert_kept(seen: &[Seen], window: usize, percent: usize, file: usize, what: &str) {
    assert!(seen.iter().all(|seen| !seen.refused), "{what}: a request was too large");
    let first = seen.iter().position(|seen| seen.compacted).unwrap_or_else(|| panic!("{what}: never compacted"));
    let (tokens, most) = (seen[first].kept_tokens, window * percent / 100);
    println!("{what}: kept {tokens} of {most} tokens");
    assert!(tokens <= most * 105 / 100 && tokens + file * 5 / 4 >= most * 90 / 100, "{what}: kept {tokens} tokens, and the setting says {most}");
    let files = &seen[first].files;
    let newest = seen[first - 1].files.last().expect("a file");
    assert!(files.len() > 1 && files.windows(2).all(|two| two[0] + 1 == two[1]) && files.last() >= Some(newest), "{what}: {files:?} up to {newest}");
    // Nothing that was read last is ever missing, also after the next compaction.
    for two in seen.windows(2).filter(|two| two[1].compacted) {
        let (files, newest) = (&two[1].files, two[0].files.last());
        assert!(files.last() >= newest && files.windows(2).all(|two| two[0] + 1 == two[1]), "{what}: {files:?} after {newest:?}");
    }
    // From then on every request starts the same, up to the next compaction.
    let next = seen[first..].iter().take_while(|each| each.kept == seen[first].kept).count();
    assert!(next == seen.len() - first || next > 1, "{what}: the start of the conversation changed");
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
    let (rig, log) = chat(dir.path(), window, 50, files, 20_000).await;
    for turn in 0..7 {
        rig.say(plain(window), turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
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
    for (window, trigger, keep) in [(32_000, 50, 20), (32_000, 95, 20), (64_000, 50, 20), (64_000, 95, 20), (64_000, 95, 85)] {
        let dir = tempfile::tempdir().expect("a folder");
        let mut rig = rig(dir.path(), &[plain(window)], trigger, 30, 10_000).await;
        rig.keep = keep;
        rig.open(plain(window)).await;
        let log = rig.log.clone();
        rig.say(plain(window), 0, "read 0 to 1").await;
        rig.say(plain(window), 1, "read 2 to 21").await;
        rig.say(plain(window), 2, "read 22 to 24").await;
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
    let (rig, log) = chat(dir.path(), 1_000_000, 50, 20, 50_000).await;
    rig.say(plain(1_000_000), 0, "read 0 to 19").await;
    rig.say(plain(1_000_000), 1, "what did the third one say?").await;
    println!("{}", shown(&log));
    let turns = turns(&log);
    let last = turns.last().expect("a request");
    assert_eq!(last.files, (0..20).collect::<Vec<_>>());
    assert!(last.tokens > 240_000, "{}", last.tokens);
    assert!(turns.iter().all(|seen| !seen.compacted && !seen.refused));
    assert!(log.lock().expect("the log").iter().all(|seen| !seen.summary), "nothing was summarized");
}

/// Large, middling and small windows: each chat keeps what the setting says of its own, also when the summary was
/// written ahead of time.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_compacted_chat_keeps_its_share_of_the_window() {
    let _turn = ONE_AT_A_TIME.lock().await;
    for (window, size) in [(1_000_000, 48_000), (200_000, 16_000), (64_000, 4_800)] {
        let dir = tempfile::tempdir().expect("a folder");
        let (rig, log) = chat(dir.path(), window, 50, 60, size).await;
        for turn in 0..12 {
            rig.say(plain(window), turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
        }
        println!("{window}\n{}", shown(&log));
        assert_kept(&rig.turns(plain(window)), window, 20, size / 4, &window.to_string());
    }
}

/// Two chats at once whose models have different windows: neither has the other's share.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn chats_with_different_windows_keep_their_own_share() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let (large, small) = (plain(400_000), plain(64_000));
    let rig = rig(dir.path(), &[large, small], 50, 60, 16_000).await;
    rig.open(large).await;
    rig.open(small).await;
    for turn in 0..12 {
        let (from, both) = (turn * 5, format!("read {} to {}", turn * 5, turn * 5 + 4));
        // The small one reads one file a turn.
        let one = format!("read {} to {}", from / 5, from / 5);
        tokio::join!(rig.say(large, turn, &both), rig.say(small, turn, &one));
    }
    println!("{}", shown(&rig.log));
    assert_kept(&rig.turns(large), large.window, 20, 4_000, "the large one");
    assert_kept(&rig.turns(small), small.window, 20, 4_000, "the small one");
}

/// After a rest the host has a summary already. The chat goes on from it with its share, no model is asked for
/// another one, and a restart of Botkins sends the same start again. At 50 percent the engine has just written one
/// of its own ahead of time, and uses that.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_summary_that_is_there_already_keeps_the_same_share() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let window = 200_000;
    for trigger in [80, 50] {
        let dir = tempfile::tempdir().expect("a folder");
        let (one, log) = chat(dir.path(), window, trigger, 30, 16_000).await;
        for turn in 0..3 {
            one.say(plain(window), turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
        }
        one.call(call::COMPACT, json!({"sessionId": plain(window).id(), "summary": "They read files."})).await;
        one.say(plain(window), 3, "what now?").await;
        one.say(plain(window), 4, "and now?").await;
        println!("{}", shown(&log));
        let seen = one.turns(plain(window));
        assert_kept(&seen, window, 20, 4_000, &format!("after a rest, at {trigger}%"));
        assert!(trigger == 50 || log.lock().expect("the log").iter().all(|seen| !seen.summary), "the summary was there");
        let last = seen.last().expect("a request").clone();
        one.host.shutdown().await;
        drop(one);
        let (two, _) = chat(dir.path(), window, trigger, 30, 16_000).await;
        two.say(plain(window), 5, "still there?").await;
        let after = two.turns(plain(window));
        assert!(after.last().expect("a request").kept == last.kept, "the same start after a restart");
    }
}

/// A model that takes less in one prompt than its window holds: both settings count from that.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn the_settings_count_from_what_a_prompt_may_hold() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let model = Model { window: 400_000, prompt: Some(200_000), bytes: 4 };
    let rig = rig(dir.path(), &[model], 50, 40, 16_000).await;
    rig.open(model).await;
    for turn in 0..8 {
        rig.say(model, turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
    }
    println!("{}", shown(&rig.log));
    let seen = rig.turns(model);
    assert!(seen.iter().all(|seen| seen.tokens < 100_000), "compacted at half of what a prompt may hold");
    assert_kept(&seen, 200_000, 20, 4_000, "by the prompt");
}

/// The summary that is there already reaches the engine in every format it speaks with a model.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_summary_is_taken_in_every_format() {
    let _turn = ONE_AT_A_TIME.lock().await;
    for api in [Api::Responses, Api::Messages] {
        let dir = tempfile::tempdir().expect("a folder");
        let model = plain(200_000);
        let rig = rig_of(dir.path(), api, &[model], 80, 0, 0).await;
        rig.open(model).await;
        for turn in 0..12 {
            rig.say(model, turn, &format!("Note {turn}: {}", "word ".repeat(3_200))).await;
        }
        rig.call(call::COMPACT, json!({"sessionId": model.id(), "summary": "They took notes."})).await;
        rig.say(model, 12, "what now?").await;
        println!("{}", shown(&rig.log));
        let seen = rig.log.lock().expect("the log").clone();
        assert!(seen.iter().all(|seen| !seen.summary), "{api:?}: no model is asked for it");
        let last = seen.last().expect("a request");
        let tokens = last.kept_tokens;
        assert!(last.compacted && tokens > 34_000 && tokens < 42_000, "{api:?}: kept {tokens} tokens");
    }
}

/// A message of the person that is larger than the share, and is already in the summary when it is sent: the model has
/// it whole.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_message_larger_than_the_share_is_there_for_its_answer() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let dir = tempfile::tempdir().expect("a folder");
    let model = plain(64_000);
    let (rig, log) = chat(dir.path(), model.window, 50, 10, 8_000).await;
    for turn in 0..3 {
        rig.say(model, turn, &format!("read {} to {}", turn * 2, turn * 2 + 1)).await;
    }
    let long = format!("Begins here. {}Ends here.", "word ".repeat(15_000));
    rig.say(model, 3, &long).await;
    println!("{}", shown(&log));
    let last = log.lock().expect("the log").iter().rfind(|seen| !seen.summary).expect("a request").clone();
    assert!(last.compacted && !last.refused && last.kept.contains(&long), "kept {} tokens", last.kept_tokens);
}

/// One result larger than the share, and a turn whose results are more than it: what was asked and the newest result
/// are there, and the chat goes on.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn what_a_turn_was_asked_stays_when_its_results_fill_the_share() {
    let _turn = ONE_AT_A_TIME.lock().await;
    for (window, size, before, asked) in [(32_000, 40_000, "read 0 to 0", "read 1 to 1"), (64_000, 16_000, "read 0 to 0", "read 1 to 9")] {
        let dir = tempfile::tempdir().expect("a folder");
        let model = plain(window);
        let (rig, log) = chat(dir.path(), window, 50, 10, size).await;
        rig.say(model, 0, before).await;
        rig.say(model, 1, asked).await;
        println!("{window}\n{}", shown(&log));
        let last = log.lock().expect("the log").iter().rfind(|seen| !seen.summary).expect("a request").clone();
        let (share, newest) = (window / 5, asked.rsplit(' ').next().expect("a file"));
        assert!(last.compacted && !last.refused, "{window}: {last:?}");
        assert!(last.kept.contains(&format!("[User]: {asked}")), "{window}: what was asked is there");
        assert!(last.kept.contains(&format!("start-{newest}.")), "{window}: the newest result is there");
        assert!(last.kept_tokens <= share * 105 / 100 && last.kept_tokens >= share / 2, "{window}: kept {} of {share}", last.kept_tokens);
    }
}

/// Text of which a token is two bytes, near the end of the window: the share is counted as the model counts, also
/// after a restart, and nothing is too large.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn dense_text_is_counted_as_the_model_counts_it() {
    let _turn = ONE_AT_A_TIME.lock().await;
    for keep in [20, 80] {
        let dir = tempfile::tempdir().expect("a folder");
        let model = Model { bytes: 2, ..plain(200_000) };
        let mut one = rig(dir.path(), &[model], 95, 70, 8_000).await;
        one.keep = keep;
        one.open(model).await;
        // Up to about 70 percent, then a restart, and on past the set point.
        for turn in 0..30 {
            one.say(model, turn, &format!("read {turn} to {turn}")).await;
        }
        let mut seen = one.turns(model);
        one.host.shutdown().await;
        drop(one);
        let mut two = rig(dir.path(), &[model], 95, 70, 8_000).await;
        two.keep = keep;
        two.open(model).await;
        for turn in 30..60 {
            two.say(model, turn, &format!("read {turn} to {turn}")).await;
        }
        println!("{}", shown(&two.log));
        seen.extend(two.turns(model));
        assert_kept(&seen, model.window, keep as usize, 4_000, &format!("dense, {keep}%"));
    }
}

/// What a model's cache has of a request after another one, in tokens: what is read, and what is written.
fn cached(before: &Seen, now: &Seen) -> (usize, usize) {
    let same = before.sent.bytes().zip(now.sent.bytes()).take_while(|(a, b)| a == b).count();
    (same / 4, (now.sent.len() - same) / 4)
}

/// A bot's instructions, about 9,000 tokens, with this rule among them.
fn rules(rule: &str) -> String {
    let others = (0..400).map(|at| format!("- Rule {at}: do what is asked, in the order it is asked, and say what was done.\n")).collect::<String>();
    format!("# Rules\n{rule}\n{others}")
}

const OLD: &str = "- Answer in one paragraph.";
const NEW: &str = "- Answer in two paragraphs.";

/// The instructions change in a long chat. In the prompt, that costs the whole of it again; told at the end, a few lines.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn changed_instructions_leave_the_cache_of_a_long_chat_whole() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let model = plain(1_000_000);
    let note = format!("{CONTEXT_NOTE} The newest counts.\nYour AGENTS.md, now also:\n+ {NEW}\nYour AGENTS.md, no longer:\n- {OLD}");
    let mut found = Vec::new();
    for at_the_end in [false, true] {
        let dir = tempfile::tempdir().expect("a folder");
        let rig = rig(dir.path(), &[model], 80, 40, 20_000).await;
        let added = rig.open_with(model, json!({"instructions": rules(OLD)})).await;
        for turn in 0..8 {
            rig.say(model, turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
        }
        let before = rig.turns(model).last().expect("a request").clone();
        if at_the_end {
            let now = json!({"instructions": rules(NEW), "context": ""});
            // The harness's own words are others now as well.
            let more = json!({"instructions": rules(OLD), "added": added, "renewed": now, "unattended": true, "skills": {"directories": [], "disabled": []}});
            let current = rig.open_with(model, more).await;
            assert_eq!((added["mode"].as_str(), current["mode"].as_str()), (Some("attended"), Some("unattended")));
            rig.say(model, 8, &format!("what now?\n\n{note}")).await;
        } else {
            rig.open_with(model, json!({"instructions": rules(NEW)})).await;
            rig.say(model, 8, "what now?").await;
        }
        let now = rig.turns(model).last().expect("a request").clone();
        let (read, written) = cached(&before, &now);
        println!("{}: {read} tokens read, {written} written", if at_the_end { "told at the end" } else { "in the prompt" });
        assert!(now.sent.contains(NEW) && read + written > 200_000);
        found.push((read, written));
    }
    assert!(found[0].1 > 200_000 && found[1].1 < 500, "{found:?}");
}

/// A compaction in the middle of a turn: the request after it has the current instructions in its prompt and no note of
/// them, and the next turn goes on from there.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the engine, which it downloads"]
async fn a_compaction_puts_what_is_current_in_the_prompt() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let model = plain(200_000);
    let note = format!("{CONTEXT_NOTE} The newest counts.\nYour AGENTS.md, now also:\n+ {NEW}\nYour AGENTS.md, no longer:\n- {OLD}");
    for renews in [false, true] {
        let dir = tempfile::tempdir().expect("a folder");
        let rig = rig(dir.path(), &[model], 50, 40, 20_000).await;
        let added = rig.open_with(model, json!({"instructions": rules(OLD)})).await;
        for turn in 0..2 {
            rig.say(model, turn, &format!("read {} to {}", turn * 5, turn * 5 + 4)).await;
        }
        let now = json!({"instructions": rules(NEW), "context": ""});
        let more = if renews { json!({"instructions": rules(OLD), "added": added, "renewed": now}) } else { json!({"instructions": rules(OLD)}) };
        let mut turn = 2;
        while !rig.turns(model).last().expect("a request").compacted {
            rig.open_with(model, more.clone()).await;
            rig.say(model, turn, &format!("read {} to {}\n\n{note}", turn * 5, turn * 5 + 4)).await;
            turn += 1;
        }
        let seen = rig.turns(model);
        let first = seen.iter().position(|seen| seen.compacted).expect("compacted");
        assert!(seen[..first].iter().all(|seen| seen.sent.contains(&rules(OLD).replace('\n', "\\n"))), "until then the prompt stays as it began");
        assert!(seen[first].kept.contains("[User]: read ") && !seen[first].kept.contains(CONTEXT_NOTE), "the note is gone");
        let last = seen.last().expect("a request").clone();
        // The next turn, as the workspace opens it: with what is current.
        rig.open_with(model, json!({"instructions": rules(NEW), "added": added})).await;
        rig.say(model, turn, "what now?").await;
        let next = rig.turns(model).last().expect("a request").clone();
        let (read, written) = cached(&last, &next);
        println!("the turn after a compaction, {}: {read} tokens read, {written} written", if renews { "renewed with it" } else { "renewed by the turn" });
        assert_eq!(seen[first..].iter().all(|seen| seen.sent.contains(NEW)), renews);
        assert_eq!(written < 500, renews);
        assert!(!rig.workspace.events(PROMPT_RENEWED).is_empty(), "the workspace hears of it");
    }
}
