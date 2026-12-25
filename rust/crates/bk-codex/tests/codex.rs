//! Codex's own program running a chat, against a stand-in that speaks its app server's protocol.
// The stand-in is started through a shell script.
#![cfg(unix)]
#![allow(clippy::result_large_err)]

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use bk_codex::{CodexAgent, Options};
use bk_next::{
    agents::{Agent, AgentSession, Agents, Desk},
    bridge::{Bridge, BridgeCall, ToolHandler},
    failure::Failure,
    workspace::testing::{Scripted, Seen},
};
use bk_plans::resolver::{CliOptions, ProviderCli};
use bk_proto::session::{Send as SendParams, Sent, Spec, ToolAnswer};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

const FAKE: &str = r#"
const fs = require('node:fs');
const here = __dirname;
if (process.argv[2] === '--version') { console.log('codex-cli 0.200.1'); process.exit(0); }
const say = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const mode = () => { try { return fs.readFileSync(here + '/mode', 'utf8'); } catch { return ''; } };
// The server that runs chats, not the one that only asks a copy whether it speaks the protocol.
const serving = process.argv.includes('thread_unload_delay_secs=0');
// A program that hangs doesn't end because its input does: only a kill ends it.
if (process.argv[2] === 'app-server') {
  if (serving) fs.appendFileSync(here + '/servers', process.pid + '\n');
  if (mode()) setTimeout(() => process.exit(0), 300000);
}
const tell = (method, params) => say({ method, params });
let bridge, policy, steered, asked = 0, copies = 0;
const waiting = new Map();
const ask = (method, params) => new Promise((done) => { const id = 's' + ++asked; waiting.set(id, done); say({ id, method, params }); });
const ended = (threadId, status = 'completed', error) => tell('turn/completed', { threadId, turn: { id: 'turn-1', status, error, durationMs: 5 } });
const reply = (threadId, text) => {
  tell('item/started', { threadId, item: { id: 'msg', type: 'agentMessage', text: '' } });
  tell('item/agentMessage/delta', { threadId, itemId: 'msg', delta: text });
  tell('item/completed', { threadId, item: { id: 'msg', type: 'agentMessage', text } });
  const used = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7, totalTokens: 107 };
  tell('thread/tokenUsage/updated', { threadId, tokenUsage: { total: used, last: used, modelContextWindow: 200000 } });
};
async function turn(threadId, text, approvals) {
  const command = { id: 'cmd', type: 'commandExecution', command: 'touch made', cwd: '/tmp', status: 'inProgress' };
  if (text.includes('run')) {
    tell('item/started', { threadId, item: command });
    let said = 'unasked';
    if (approvals === 'untrusted') said = (await ask('item/commandExecution/requestApproval', { threadId, itemId: 'cmd', command: command.command, cwd: command.cwd })).decision;
    tell('item/completed', { threadId, item: { ...command, status: said === 'decline' ? 'declined' : 'completed', aggregatedOutput: '' } });
    reply(threadId, said);
  } else if (text.includes('tool')) {
    const item = { id: 'mcp', type: 'mcpToolCall', server: 'botkins', tool: 'bot_memory', arguments: { note: 'tea' }, status: 'inProgress' };
    tell('item/started', { threadId, item });
    const answer = await fetch(bridge.url, { method: 'POST', headers: { ...bridge.http_headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: item.tool, arguments: item.arguments } }) });
    const { result } = await answer.json();
    tell('item/completed', { threadId, item: { ...item, status: 'completed', result } });
    reply(threadId, result.content[0].text);
  } else if (text.includes('die')) {
    tell('item/started', { threadId, item: command });
    setTimeout(() => process.exit(1), 100);
    return;
  } else if (text.includes('wait')) {
    return;
  } else if (text.includes('listen')) {
    const heard = (id) => tell('item/started', { threadId, item: { id, type: 'userMessage', content: [] } });
    heard('asked');
    tell('item/started', { threadId, item: { id: 'old', type: 'agentMessage', text: '' } });
    tell('item/agentMessage/delta', { threadId, itemId: 'old', delta: 'Considering' });
    await new Promise((done) => { steered = done; });
    tell('item/agentMessage/delta', { threadId, itemId: 'old', delta: ' red.' });
    tell('item/completed', { threadId, item: { id: 'old', type: 'agentMessage', text: 'Considering red.' } });
    heard('added');
    reply(threadId, 'Green.');
  } else if (text.includes('refuse')) {
    return ended(threadId, 'failed', { message: 'No access to the model.' });
  } else if (text.includes('silent')) {
    // Ends with nothing said.
  } else {
    reply(threadId, 'Hello from Codex.');
  }
  ended(threadId);
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  fs.appendFileSync(here + '/log.jsonl', line + '\n');
  if (!method) { waiting.get(id)?.(result); return; }
  if (id === undefined) return;
  const answer = (value) => say({ id, result: value });
  if (method === 'initialize') {
    if (mode() === 'never says hello' || (mode() === 'server never says hello' && serving)) return;
    return answer({ userAgent: 'botkins/9.8.7 (stand-in)' });
  }
  if (method === 'account/read') {
    const account = () => answer(JSON.parse(fs.readFileSync(here + '/account.json', 'utf8')));
    if (mode() === 'never tells the account') return;
    if (mode() === 'slow') return void setTimeout(account, 5000);
    return account();
  }
  if (method === 'model/list') return answer({ data: [{ id: 'gpt-test', model: 'gpt-test', displayName: 'GPT Test', isDefault: true, supportedReasoningEfforts: [] }] });
  if (method === 'thread/start' || method === 'thread/resume') {
    bridge = params.config['mcp_servers.botkins']; policy = params.approvalPolicy;
    return answer({ thread: { id: params.threadId ?? 'thr-1' } });
  }
  if (method === 'turn/start') {
    answer({ turn: { id: 'turn-1' } });
    return void turn(params.threadId, params.input[0].text, params.approvalPolicy ?? policy);
  }
  if (method === 'turn/steer') { answer({ turnId: 'turn-1' }); return void setTimeout(steered, 50); }
  if (method === 'thread/fork') return answer({ thread: { id: 'copy-' + ++copies } });
  if (method === 'turn/interrupt') { answer({}); return ended(params.threadId, 'interrupted'); }
  if (method === 'thread/unsubscribe') { answer({}); return tell('thread/closed', { threadId: params.threadId }); }
  if (method === 'thread/read') return answer({ thread: { status: { type: 'active' } } });
  answer({});
});
"#;

fn node() -> PathBuf {
    let found = std::env::var_os("PATH").and_then(|path| std::env::split_paths(&path).map(|folder| folder.join("node")).find(|file| file.is_file()));
    found.unwrap_or_else(|| PathBuf::from("/opt/homebrew/bin/node"))
}

struct World {
    folder: tempfile::TempDir,
    workspace: Arc<Scripted>,
    bridge: Arc<Bridge>,
    session: Arc<OnceLock<Arc<dyn AgentSession>>>,
}

struct Handler(Arc<OnceLock<Arc<dyn AgentSession>>>);

impl ToolHandler for Handler {
    fn call(&self, call: BridgeCall, cancel: CancellationToken) -> futures_util::future::BoxFuture<'static, ToolAnswer> {
        let session = self.0.get().cloned().expect("a session");
        Box::pin(async move { session.bridge_call(call, cancel).await })
    }
}

impl World {
    async fn new(account: &str) -> World {
        let folder = tempfile::tempdir().unwrap();
        let script = folder.path().join("codex");
        fs::write(&script, format!("#!{}\n{FAKE}", node().display())).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(folder.path().join("home")).unwrap();
        let session: Arc<OnceLock<Arc<dyn AgentSession>>> = Arc::default();
        let bridge = Arc::new(Bridge::start(Arc::new(Handler(session.clone()))).await.unwrap());
        let world = World { folder, workspace: Scripted::new(), bridge, session };
        world.account(account);
        world
    }

    fn path(&self) -> &Path {
        self.folder.path()
    }

    /// How the stand-in misbehaves from now on.
    fn mode(&self, mode: &str) {
        fs::write(self.path().join("mode"), mode).unwrap();
    }

    /// A ChatGPT plan's sign-in file, with made-up values.
    fn plan_on_disk(&self) {
        fs::write(self.path().join("home/auth.json"), r#"{"tokens":{"access_token":"made-up","account_id":"one"}}"#).unwrap();
    }

    /// The processes of the servers that were started.
    fn servers(&self) -> Vec<String> {
        fs::read_to_string(self.path().join("servers")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    /// What `account/read` answers from now on; the sign-in file changes as it does with Codex's.
    fn account(&self, kind: &str) {
        let account = match kind {
            "out" => json!({"account": null, "requiresOpenaiAuth": true}),
            "own" | "own and a plan" => json!({"account": null, "requiresOpenaiAuth": false}),
            "chatgpt in the keychain" => json!({"account": {"type": "chatgpt"}, "requiresOpenaiAuth": true}),
            kind => json!({"account": {"type": kind}, "requiresOpenaiAuth": true}),
        };
        fs::write(self.path().join("account.json"), account.to_string()).unwrap();
        let file = self.path().join("home/auth.json");
        match kind {
            "chatgpt" | "own and a plan" => self.plan_on_disk(),
            "chatgpt in the keychain" => drop(fs::remove_file(file)),
            kind => fs::write(file, kind).unwrap(),
        }
    }

    fn agent(&self) -> CodexAgent {
        self.agent_at(&self.path().join("home"))
    }

    /// The agent for another folder of Codex, with the same data folder of Botkins.
    fn agent_at(&self, home: &Path) -> CodexAgent {
        let script = self.path().join("codex").to_string_lossy().into_owned();
        let mut options = CliOptions::new("codex", Some(&self.path().join("data")));
        options.override_path = Some(Arc::new(move || Some(script.clone())));
        CodexAgent::new(Options {
            cli: ProviderCli::new(options),
            home: Some(home.to_owned()),
            data_dir: Some(self.path().join("data")),
            version: "1.0.0".into(),
        })
    }

    async fn open(&self, agent: &CodexAgent, approval: &str, established: bool) -> Arc<dyn AgentSession> {
        let spec: Spec = serde_json::from_value(json!({
            "sessionId": "chat-1", "folder": self.path(), "approval": approval, "established": established, "hasReplies": established,
            "model": {"provider": "codex", "model": "gpt-test", "reasoningEffort": "low"},
            "tools": [{"name": "bot_memory", "description": "Remembers.", "parameters": {"type": "object"}}],
            "mcpServers": {"mail": {"type": "stdio", "command": "mail-server"}},
        }))
        .unwrap();
        let desk = Desk { workspace: self.workspace.clone(), bridge: self.bridge.clone(), data_dir: self.path().join("data"), compute: None };
        agent.open(spec, desk).await.unwrap()
    }

    /// What Codex was sent for this method, the newest last.
    fn sent(&self, method: &str) -> Vec<Value> {
        let log = fs::read_to_string(self.path().join("log.jsonl")).unwrap_or_default();
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|line| line["method"] == method)
            .map(|line| line["params"].clone())
            .collect()
    }
}

async fn say(session: &Arc<dyn AgentSession>, prompt: &str) -> Result<Sent, Failure> {
    let message = Map::from_iter([("prompt".to_owned(), json!(prompt))]);
    let params = SendParams { session_id: "chat-1".into(), turn: format!("run-{prompt}"), message, timeout_ms: None };
    tokio::time::timeout(Duration::from_secs(30), session.send(params, CancellationToken::new())).await.expect("a turn that ends")
}

async fn aside(session: &Arc<dyn AgentSession>, question: &str) -> Result<String, Failure> {
    tokio::time::timeout(Duration::from_secs(30), session.side_question(question)).await.expect("an answer")
}

fn model() -> Map<String, Value> {
    Map::from_iter([("provider".to_owned(), json!("codex")), ("model".to_owned(), json!("gpt-test"))])
}

#[tokio::test]
async fn the_sign_in_alone_says_who_answers() {
    let world = World::new("chatgpt").await;
    let agent = world.agent();
    assert!(!agent.runs(&model()).await, "a ChatGPT plan stays on the gateway");
    assert!(agent.models().await.is_none());
    assert!(!agent.runs(&Map::from_iter([("provider".to_owned(), json!("claude"))])).await);
    for (kind, runs) in
        [("apiKey", true), ("out", false), ("amazonBedrock", true), ("gcp", true), ("own and a plan", false), ("own", true), ("chatgpt in the keychain", true)]
    {
        world.account(kind);
        assert_eq!(agent.runs(&model()).await, runs, "{kind}");
    }
    let asked = world.sent("account/read").len();
    assert!(agent.runs(&model()).await);
    assert_eq!(world.sent("account/read").len(), asked, "kept until the sign-in changes");
    agent.changed();
    assert!(agent.runs(&model()).await);
    assert_eq!(world.sent("account/read").len(), asked + 1);
    // What the harness reports: Codex's own list ahead of the gateway's, and the plan as connected.
    let agents = Agents::new(vec![Arc::new(agent)]);
    let gateway = json!([{"provider": "claude", "id": "other", "available": true}]);
    let listed = agents.listed(gateway).await;
    assert_eq!((listed[0]["provider"].as_str(), listed[0]["id"].as_str(), listed[0]["source"].as_str()), (Some("codex"), Some("gpt-test"), Some("chatgpt")));
    assert_eq!((listed[0]["available"].as_bool(), listed[0]["recommended"].as_bool(), listed[1]["id"].as_str()), (Some(true), Some(true), Some("other")));
    let plans = agents.connected(json!([{"id": "codex", "name": "ChatGPT", "connected": false, "message": "Codex is set up with an API key."}])).await;
    assert_eq!((plans[0]["connected"].as_bool(), plans[0]["description"].as_str()), (Some(true), Some("Use models from ChatGPT.")));
    assert!(plans[0].get("message").is_none());
    agents.stop().await;
}

#[tokio::test]
async fn a_chat_streams_asks_uses_botkins_tools_and_stops() {
    let world = World::new("apiKey").await;
    let agent = world.agent();
    let session = world.open(&agent, "ask", false).await;
    world.session.set(session.clone()).ok().unwrap();
    let asked = json!({"role": "user", "text": "hello", "time": 1});
    *world.workspace.history.lock().unwrap() = vec![asked.clone()];

    assert_eq!(say(&session, "hello").await.unwrap().text, "Hello from Codex.");
    assert_eq!(world.workspace.events("assistant.message_delta")[0].data["deltaContent"], "Hello from Codex.");
    let usage = &world.workspace.events("assistant.usage")[0].data;
    assert_eq!((usage["inputTokens"].as_u64(), usage["cacheReadTokens"].as_u64(), usage["metered"].as_bool()), (Some(60), Some(40), Some(true)));
    let start = &world.sent("thread/start")[0];
    assert_eq!((start["approvalPolicy"].as_str(), start["sandbox"].as_str()), (Some("untrusted"), Some("read-only")));

    // Allowed: the card comes first, and the start is saved before the yes.
    assert_eq!(say(&session, "run").await.unwrap().text, "accept");
    let log = world.workspace.log();
    let card = log.iter().position(|seen| matches!(seen, Seen::Permission(_))).unwrap();
    assert!(log[card..].iter().any(|seen| matches!(seen, Seen::Started { call, .. } if call == "cmd")));
    let Seen::Permission(card) = &log[card] else { unreachable!() };
    assert_eq!((card["kind"].as_str(), card["toolCallId"].as_str()), (Some("shell"), Some("cmd")));

    *world.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow": false})));
    assert_eq!(say(&session, "run again").await.unwrap().text, "decline");

    assert_eq!(say(&session, "tool").await.unwrap().text, "ok");
    assert!(world.workspace.log().iter().any(|seen| matches!(seen, Seen::Tool { name, args } if name == "bot_memory" && args["note"] == "tea")));

    let stopping = session.clone();
    let turn = tokio::spawn(async move { say(&stopping, "wait").await });
    while !world.workspace.log().iter().any(|seen| matches!(seen, Seen::Steerable(turn, true) if turn == "run-wait")) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    session.abort();
    turn.await.unwrap().unwrap();
    assert_eq!(world.sent("turn/interrupt").len(), 1);
    assert!(!session.is_working());

    // Closed and opened again by a host that started anew: the same thread, told what another model
    // answered in between and nothing it has heard itself.
    session.close(false).await;
    agent.stop().await;
    *world.workspace.history.lock().unwrap() = vec![
        asked,
        json!({"role": "assistant", "text": "heard by the thread", "time": 2}),
        json!({"role": "user", "text": "asked of another model", "time": 3}),
        json!({"role": "assistant", "text": "its answer", "time": 4}),
        json!({"role": "user", "text": "hello", "time": 5}),
    ];
    let agent = world.agent();
    let again = world.open(&agent, "ask", true).await;
    assert!(again.opened().resumed);
    say(&again, "hello").await.unwrap();
    let words = world.sent("turn/start").last().unwrap()["input"][0]["text"].as_str().unwrap().to_owned();
    assert!(words.contains("asked of another model") && words.contains("its answer") && !words.contains("heard by the thread"), "{words}");
    assert_eq!(world.sent("thread/resume")[0]["threadId"], "thr-1");
    assert_eq!(world.sent("thread/start").len(), 1);
    again.close(true).await;
    agent.stop().await;
}

/// Codex takes a message at once and gives it to the model when the reply under way has ended. It says so with an item.
#[tokio::test]
async fn an_added_message_ends_the_reply_before_it_where_the_model_gets_it() {
    let world = World::new("apiKey").await;
    let agent = world.agent();
    let session = world.open(&agent, "ask", false).await;
    let running = session.clone();
    let turn = tokio::spawn(async move { say(&running, "listen").await });
    while world.workspace.events("assistant.message_delta").is_empty() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let message = Map::from_iter([("prompt".to_owned(), json!("Choose green."))]);
    assert!(session.steer(bk_next::session::Message::from_map(&message)).await.unwrap());
    turn.await.unwrap().unwrap();
    let told: Vec<String> = (world.workspace.log().into_iter())
        .filter_map(|seen| match seen {
            Seen::Event(told) if told.kind == "assistant.message_delta" => told.data["deltaContent"].as_str().map(str::to_owned),
            Seen::Event(told) if told.kind == "user.message" => Some(format!("[{}]", told.data["delivery"].as_str().unwrap_or("own"))),
            _ => None,
        })
        .collect();
    assert_eq!(told.concat().replace("[own]", ""), "Considering red.[steering]\n\nGreen.");
    assert_eq!(told.iter().filter(|told| told.starts_with('[')).count(), 2, "{told:?}");
    agent.stop().await;
}

#[tokio::test]
async fn run_everything_asks_nothing() {
    let world = World::new("apiKey").await;
    let agent = world.agent();
    let session = world.open(&agent, "all", false).await;
    assert_eq!(say(&session, "run").await.unwrap().text, "unasked");
    assert!(!world.workspace.log().iter().any(|seen| matches!(seen, Seen::Permission(_))));
    // What Codex did by itself is still on record.
    assert!(world.workspace.log().iter().any(|seen| matches!(seen, Seen::Started { call, .. } if call == "cmd")));
    assert_eq!(world.sent("thread/start")[0]["sandbox"], "danger-full-access");
    agent.stop().await;
}

#[tokio::test]
async fn a_program_that_dies_with_a_call_open_ends_the_turn_and_names_it() {
    let world = World::new("apiKey").await;
    let agent = world.agent();
    let session = world.open(&agent, "all", false).await;
    let failure = say(&session, "die").await.unwrap_err();
    assert!(failure.message.contains("touch made") && failure.message.contains("may have been done"), "{}", failure.message);
    // No code, so that the workspace doesn't send it again by itself.
    assert_eq!(failure.code, None);
    assert_eq!(world.workspace.events("tool.execution_complete")[0].data["success"], false);
    assert_eq!(world.sent("turn/start").len(), 1);
    agent.stop().await;
}

/// Opens three chats at once on a plan whose Codex hangs, then one more: none waits for Codex.
async fn chats_on_the_plan(agents: &Agents) {
    let began = Instant::now();
    let model = model();
    let (one, two, three) = tokio::join!(agents.of(&model), agents.of(&model), agents.of(&model));
    assert!(one.is_none() && two.is_none() && three.is_none(), "the gateway answers them");
    assert!(began.elapsed() < Duration::from_secs(4), "three chats took {:?}", began.elapsed());
    let next = Instant::now();
    assert!(agents.of(&model).await.is_none());
    assert!(next.elapsed() < Duration::from_millis(500), "the next chat took {:?}", next.elapsed());
}

fn still_runs(process: &str) -> bool {
    std::process::Command::new("kill").args(["-0", process]).output().is_ok_and(|done| done.status.success())
}

#[tokio::test]
async fn a_codex_that_never_says_hello_does_not_hold_up_a_plan() {
    let world = World::new("chatgpt").await;
    world.mode("never says hello");
    let agents = Agents::new(vec![Arc::new(world.agent())]);
    chats_on_the_plan(&agents).await;
    let began = Instant::now();
    agents.connected(json!([{"id": "codex", "name": "ChatGPT", "connected": false}])).await;
    assert!(began.elapsed() < Duration::from_secs(15), "the list of plans took {:?}", began.elapsed());
    agents.stop().await;
}

#[tokio::test]
async fn a_server_that_hangs_is_started_once_and_ended_with_the_host() {
    for hangs in ["server never says hello", "never tells the account"] {
        let world = World::new("chatgpt").await;
        world.mode(hangs);
        let agents = Agents::new(vec![Arc::new(world.agent())]);
        chats_on_the_plan(&agents).await;
        // Where the program takes longer to be found than a chat waits, it starts after them.
        let started = async {
            while world.servers().is_empty() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        assert!(tokio::time::timeout(Duration::from_secs(20), started).await.is_ok(), "{hangs}: no program was started");
        assert_eq!(world.servers().len(), 1, "{hangs}: one program for all of them");

        // Five minutes on, Codex is asked again, and the chat still doesn't wait long.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(5 * 60 + 1)).await;
        tokio::time::resume();
        // The first look's own time ran out with the jump: it is let go of its program before the next.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let again = Instant::now();
        assert!(agents.of(&model()).await.is_none());
        assert!(again.elapsed() > Duration::from_secs(2) && again.elapsed() < Duration::from_secs(4), "{hangs}: {:?}", again.elapsed());

        let stopping = Instant::now();
        agents.stop().await;
        assert!(stopping.elapsed() < Duration::from_secs(5), "{hangs}: stop took {:?}", stopping.elapsed());
        let gone = async {
            while world.servers().iter().any(|process| still_runs(process)) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        assert!(tokio::time::timeout(Duration::from_secs(10), gone).await.is_ok(), "{hangs}: a program was left running");
    }
}

#[tokio::test]
async fn a_codex_that_answers_late_is_used_from_the_next_chat_on() {
    // Codex keeps another sign-in where only Codex reads it: its files speak of the plan alone.
    let world = World::new("amazonBedrock").await;
    world.plan_on_disk();
    world.mode("slow");
    let agent = world.agent();
    let began = Instant::now();
    assert!(!agent.runs(&model()).await, "the plan answers while Codex doesn't");
    assert!(began.elapsed() < Duration::from_secs(4), "the chat took {:?}", began.elapsed());
    answers(&agent).await;
    agent.stop().await;
}

/// Codex's own program answers chats from now on. On a busy machine its first answer comes after a chat has stopped waiting.
async fn answers(agent: &CodexAgent) {
    let used = async {
        while !agent.runs(&model()).await {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    };
    assert!(tokio::time::timeout(Duration::from_secs(20), used).await.is_ok(), "Codex's answer was never used");
}

/// A chat with a Codex that takes longer than a plan is waited for, beside a ChatGPT sign-in from before.
async fn slow_beside_a_plan(auth: Value, config: &str, asked_before: bool) {
    let world = World::new("amazonBedrock").await;
    let home = world.path().join("home");
    let mut held = json!({"tokens": {"access_token": "made-up", "account_id": "one"}});
    held.as_object_mut().unwrap().extend(auth.as_object().cloned().unwrap());
    fs::write(home.join("auth.json"), held.to_string()).unwrap();
    fs::write(home.join("config.toml"), config).unwrap();
    let agent = world.agent();
    if asked_before {
        answers(&agent).await;
        agent.changed();
    }
    world.mode("slow");
    assert!(agent.runs(&model()).await, "a chat went to the ChatGPT plan: {config:?}, asked before: {asked_before}");
    agent.stop().await;
}

#[tokio::test]
async fn a_slow_codex_never_sends_what_is_paid_elsewhere_to_an_old_plan() {
    tokio::join!(
        // Amazon Bedrock, Google Cloud, a profile, a company's rule, and an API key in both of its forms.
        slow_beside_a_plan(json!({}), "model = \"gpt-test\"\nmodel_provider = \"amazon-bedrock\"\n", false),
        slow_beside_a_plan(json!({}), "model_provider = \"google-vertex\"\n[model_providers.google-vertex]\nname = \"Google Cloud\"\n", false),
        slow_beside_a_plan(json!({}), "profile = \"work\"\n", false),
        slow_beside_a_plan(json!({}), "forced_login_method = \"api\"\n", false),
        slow_beside_a_plan(json!({"auth_mode": "apikey", "OPENAI_API_KEY": "made-up"}), "", false),
        slow_beside_a_plan(json!({"OPENAI_API_KEY": "made-up"}), "", false),
        // Nothing on the disk tells, but Codex said so before.
        slow_beside_a_plan(json!({"auth_mode": "chatgpt"}), "# model_provider = \"amazon-bedrock\"\n", true),
    );
}

/// The first chat after a start: whether Codex's own program answers it, and how long that took to say.
async fn after_a_start(world: &World) -> (bool, Duration) {
    first_chat(world.agent()).await
}

async fn first_chat(agent: CodexAgent) -> (bool, Duration) {
    let began = Instant::now();
    let runs = agent.runs(&model()).await;
    let took = began.elapsed();
    agent.stop().await;
    (runs, took)
}

/// A Codex on Amazon Bedrock that was asked once and is slow since. Its files speak of the ChatGPT plan from before alone.
async fn elsewhere_and_slow() -> World {
    let world = World::new("amazonBedrock").await;
    world.plan_on_disk();
    let agent = world.agent();
    answers(&agent).await;
    agent.stop().await;
    world.mode("slow");
    world
}

fn kept(world: &World) -> PathBuf {
    world.path().join("data/last-sign-in")
}

/// The plan answers the first chat, and Codex isn't waited for long.
fn on_the_plan((runs, took): (bool, Duration), why: &str) {
    assert!(!runs && took < Duration::from_secs(4), "{why}: Codex answers it: {runs}, after {took:?}");
}

#[tokio::test]
async fn what_codex_said_last_still_counts_after_a_restart() {
    let world = elsewhere_and_slow().await;
    assert!(after_a_start(&world).await.0, "a chat went to the ChatGPT plan after a restart");

    // Codex notes a trusted folder in its configuration: that is no new sign-in.
    fs::write(world.path().join("home/config.toml"), "[projects.\"/work\"]\ntrust_level = \"trusted\"\n").unwrap();
    assert!(after_a_start(&world).await.0, "a chat went to the ChatGPT plan after a change that is none of the sign-in");

    // One line, the same length whatever the sign-in, and nothing of it.
    let line = fs::read_to_string(kept(&world)).unwrap();
    let hash = line.strip_prefix("1 elsewhere ").expect("the line");
    assert!(hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()), "{line}");
    assert_eq!(fs::metadata(kept(&world)).unwrap().permissions().mode() & 0o077, 0, "only the person reads it");
}

#[tokio::test]
async fn a_new_sign_in_while_botkins_was_closed_counts_and_not_the_answer_before() {
    let to_the_plan = async {
        let world = elsewhere_and_slow().await;
        fs::write(world.path().join("home/auth.json"), r#"{"tokens":{"access_token":"made-up, and new","account_id":"one"}}"#).unwrap();
        on_the_plan(after_a_start(&world).await, "signed in to the plan");
        // Once Codex says so too, nothing is kept.
        world.account("chatgpt");
        world.mode("");
        let agent = world.agent();
        assert!(!agent.runs(&model()).await);
        let told = async {
            while kept(&world).exists() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        assert!(tokio::time::timeout(Duration::from_secs(20), told).await.is_ok(), "the answer from before is still kept");
        agent.stop().await;
    };
    let out = async {
        let world = elsewhere_and_slow().await;
        world.account("out");
        fs::remove_file(world.path().join("home/auth.json")).unwrap();
        // No plan is there to answer: Codex says it, after its five seconds.
        let (runs, took) = after_a_start(&world).await;
        assert!(!runs && took > Duration::from_secs(4), "signed out: {runs} after {took:?}");
        assert!(!kept(&world).exists());
    };
    let to_a_key = async {
        let world = World::new("chatgpt").await;
        on_the_plan(after_a_start(&world).await, "the plan");
        world.account("apiKey");
        fs::write(
            world.path().join("home/auth.json"),
            r#"{"auth_mode":"apikey","OPENAI_API_KEY":"made-up","tokens":{"access_token":"made-up","account_id":"one"}}"#,
        )
        .unwrap();
        world.mode("slow");
        assert!(after_a_start(&world).await.0, "a chat went to the ChatGPT plan after a sign-in with a key");
        assert!(!kept(&world).exists(), "the files say it themselves");
    };
    let another_folder = async {
        let world = elsewhere_and_slow().await;
        let (one, two) = (world.path().join("home"), world.path().join("home-two"));
        fs::create_dir(&two).unwrap();
        fs::copy(one.join("auth.json"), two.join("auth.json")).unwrap();
        // The same time and length, so that only the folder is another.
        let changed = fs::metadata(one.join("auth.json")).unwrap().modified().unwrap();
        fs::File::options().write(true).open(two.join("auth.json")).unwrap().set_modified(changed).unwrap();
        on_the_plan(first_chat(world.agent_at(&two)).await, "another folder of Codex");
    };
    tokio::join!(to_the_plan, out, to_a_key, another_folder);
}

#[tokio::test]
async fn a_kept_answer_that_cannot_be_told_counts_as_none() {
    let worlds = [None, Some("".to_owned()), Some("???".into()), Some("elsewhere".into()), Some("version".into()), Some("half".into()), Some("bytes".into())];
    let each = worlds.into_iter().map(|damage| async move {
        let world = elsewhere_and_slow().await;
        let file = kept(&world);
        let line = fs::read_to_string(&file).unwrap();
        match damage.as_deref() {
            None => fs::remove_file(&file).unwrap(),
            Some("version") => fs::write(&file, line.replacen('1', "2", 1)).unwrap(),
            Some("half") => fs::write(&file, &line[..line.len() / 2]).unwrap(),
            Some("bytes") => fs::write(&file, [0xff, 0xfe]).unwrap(),
            Some(text) => fs::write(&file, text).unwrap(),
        }
        on_the_plan(after_a_start(&world).await, &format!("{damage:?}"));
    });
    futures_util::future::join_all(each).await;
}

#[tokio::test]
async fn a_side_question_asks_a_copy_of_the_thread_while_a_reply_is_written() {
    let world = World::new("amazonBedrock").await;
    let agent = world.agent();
    // Run everything: the copy still changes nothing.
    let session = world.open(&agent, "all", false).await;
    world.session.set(session.clone()).ok().unwrap();
    let running = session.clone();
    let turn = tokio::spawn(async move { say(&running, "wait").await });
    while !world.workspace.log().iter().any(|seen| matches!(seen, Seen::Steerable(turn, true) if turn == "run-wait")) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // What Codex asks of the copy is turned down, and no person is asked.
    assert_eq!(aside(&session, "run it?").await.unwrap(), "decline");
    let fork = &world.sent("thread/fork")[0];
    assert_eq!((fork["threadId"].as_str(), fork["ephemeral"].as_bool(), fork["excludeTurns"].as_bool()), (Some("thr-1"), Some(true), Some(true)));
    assert_eq!((fork["approvalPolicy"].as_str(), fork["sandbox"].as_str()), (Some("never"), Some("read-only")));
    // Neither Botkins' tools nor the chat's own servers: the sandbox doesn't hold those.
    for server in ["mcp_servers.botkins", "mcp_servers.mail"] {
        assert_eq!(fork["config"][server]["enabled"], false, "{server}");
    }
    assert_eq!(fork["config"]["mcp_servers.mail"]["command"], "mail-server");
    let asked = world.sent("turn/start").pop().unwrap();
    assert_eq!((asked["threadId"].as_str(), asked["input"][0]["text"].as_str()), (Some("copy-1"), Some("run it?")));
    assert_eq!((asked["approvalPolicy"].as_str(), asked["sandboxPolicy"]["type"].as_str()), (Some("untrusted"), Some("readOnly")));

    // The conversation has heard nothing of it, and its reply goes on.
    assert!(session.is_working());
    assert!(world.sent("turn/interrupt").is_empty());
    assert!(world.workspace.events("assistant.message_delta").is_empty());
    assert!(world.workspace.events("assistant.usage").is_empty());
    assert!(!world.workspace.log().iter().any(|seen| matches!(seen, Seen::Permission(_) | Seen::Started { .. })));

    // What goes wrong is said, and every copy is let go.
    assert_eq!(aside(&session, "refuse this").await.unwrap_err().message, "No access to the model.");
    assert_eq!(aside(&session, "stay silent").await.unwrap_err().message, "ChatGPT returned an empty side answer.");
    let let_go: Vec<Value> = world.sent("thread/unsubscribe").iter().map(|sent| sent["threadId"].clone()).collect();
    assert_eq!(let_go, ["copy-1", "copy-2", "copy-3"]);

    session.abort();
    turn.await.unwrap().unwrap();
    session.close(true).await;
    agent.stop().await;
}
