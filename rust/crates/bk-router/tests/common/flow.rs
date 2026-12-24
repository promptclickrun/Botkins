//! A routed turn to play from its routing to its end: a workspace whose engine, decision model and workers all
//! answer from a script, over a real git folder and a decision endpoint on this computer.

#![allow(dead_code)]

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{AskSession, Begin, BoxFuture, Turn, Workspace};
use bk_router::{
    fetch::HttpDecisionFetch,
    host::{Drafts, RouterHost},
    pick::Seams,
};
use bk_state::{Bot, Chat, Message, Run};
use bk_teamwork::subagents::WorkerSpec;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

use super::host::{Described, Script, open_in};

/// A decision endpoint on this computer that gives the same answer to every question, and how many it was asked.
pub async fn decision_server(answer: Value) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let base = format!("http://{}", listener.local_addr().expect("an address"));
    let body = answer.to_string();
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let body = body.clone();
            let counted = counted.clone();
            tokio::spawn(async move {
                let mut read = Vec::new();
                let mut chunk = [0u8; 8192];
                // The request is read whole (its head and as many bytes as it says), so the answer is not sent into a closed door.
                loop {
                    let Ok(count) = stream.read(&mut chunk).await else { return };
                    if count == 0 {
                        break;
                    }
                    read.extend_from_slice(&chunk[..count]);
                    let text = String::from_utf8_lossy(&read).into_owned();
                    let Some(split) = text.find("\r\n\r\n") else { continue };
                    let length = text[..split]
                        .to_ascii_lowercase()
                        .split("content-length:")
                        .nth(1)
                        .and_then(|rest| rest.lines().next()?.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if read.len() >= split + 4 + length {
                        break;
                    }
                }
                counted.fetch_add(1, Ordering::SeqCst);
                let reply = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (base, asked)
}

/// What the decision model says of a message: the tier it needs, and how much of each of reasoning, code, debugging,
/// tools, complexity and verifiability it sees in it (0 to 1).
pub fn decision(tier: &str, level: f64) -> Value {
    let choice = |name: &str| json!({"choice": name, "probabilities": {"fast": if name == "fast" { 0.9 } else { 0.05 }, "balanced": if name == "balanced" { 0.9 } else { 0.05 }, "frontier": if name == "frontier" { 0.9 } else { 0.05 }}});
    json!({"answers": {
        "tier": choice(tier),
        "domain": {"choice": "general", "probabilities": {"frontend": 0.05, "architecture": 0.05, "debug_review": 0.05, "general": 0.85}},
        "reasoning": {"noul": level}, "code": {"noul": level}, "debugging": {"noul": level}, "tools": {"noul": level},
        "complexity": {"noul": level}, "scopeShift": {"noul": 0.05}, "verifiable": {"noul": level}
    }, "usage": {"input": 120, "output": 12}})
}

/// A request that wants a stronger model than the root, to be drafted by the root and judged: a Cascade.
pub fn cascade_decision() -> Value {
    decision("frontier", 0.7)
}

/// A request hard enough that the root's work is read by critics: a Critique.
pub fn critique_decision() -> Value {
    decision("balanced", 0.95)
}

/// What a worker does to the folder it is given.
pub type Work = Box<dyn Fn(&Path) + Send + Sync>;

/// A worker that answers from a script and may change the folder it was given, as a drafter or a repairer does.
#[derive(Default)]
pub struct ScriptDrafts {
    pub results: Mutex<VecDeque<Result<Value>>>,
    pub work: Mutex<Option<Work>>,
    pub asked: Mutex<Vec<WorkerSpec>>,
}

impl Drafts for ScriptDrafts {
    fn run_worker(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, spec: WorkerSpec) -> BoxFuture<Result<Value>> {
        if let (Some(work), Some(folder)) = (self.work.lock().as_ref(), spec.folder.as_deref()) {
            work(Path::new(folder));
        }
        self.asked.lock().push(spec);
        let next = self.results.lock().pop_front();
        Box::pin(async move { next.unwrap_or_else(|| Err(bk_base::Error::new("The script has no more workers."))) })
    }
}

/// Runs git in a folder, with a name for the commits.
pub fn git(folder: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(folder)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// The person's message and the run it starts, as the engine adds them, and the turn that goes with them.
pub fn begin(ws: &Arc<Workspace>, chat: &str, run: &str, bot: &str, text: &str) -> Arc<Turn> {
    let turn = Turn::new(ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: bot.into(), ..Begin::default() });
    let mut state = ws.write();
    let chat_length = state.chat(chat).map_or(0, |chat| chat.messages.len());
    turn.state().live.first = chat_length;
    let mut message = Message::new("user", text, 5_000_000);
    message.run_id = Some(run.into());
    state.chat_mut(chat).expect("the chat").messages.push(message);
    state.add_run(Run { id: run.into(), chat_id: chat.into(), bot_id: Some(bot.into()), time: 5_000_000, status: "Working".into(), ..Run::default() });
    assert!(ws.active.begin(&mut state, &turn), "the chat is free");
    turn
}

/// A router of two models over a folder that is a git repository, with a first commit.
pub struct Flow {
    pub ws: Arc<Workspace>,
    pub script: Arc<Script>,
    pub drafts: Arc<ScriptDrafts>,
    pub router: Arc<RouterHost>,
    pub dir: tempfile::TempDir,
    /// The folder the bot works in.
    pub repo: PathBuf,
    pub chat: String,
    /// How many questions the decision model was asked.
    pub decisions: Arc<AtomicUsize>,
}

/// The message of a request long enough, and hard enough, for the router to plan work for it.
pub const REQUEST: &str = "Please rework the parser so that it handles nested lists, and add tests for it.";

impl Flow {
    /// The root is model "root" (balanced, provider "p"), the stronger one "strong" (frontier, provider "q"); the
    /// decision model answers `answer`.
    pub async fn new(level: &str, answer: Value) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let (ws, script) = open_in(dir.path());
        *script.catalog.lock() = vec![
            json!({"id": "root", "provider": "p", "name": "Root", "available": true}),
            json!({"id": "strong", "provider": "q", "name": "Strong", "available": true}),
            json!({"id": "other", "provider": "r", "name": "Other", "available": true}),
        ];
        let (base, decisions) = decision_server(answer).await;
        ws.services.put::<dyn Seams>(Arc::new(Described(json!({
            "providers": {"p": {}, "q": {}, "r": {}, "openai-api": {}},
            "decisions": {"openai-api": {"baseUrl": base}}
        }))));
        let router = RouterHost::new(&ws, Arc::new(HttpDecisionFetch::new().expect("a client")));
        ws.put_router(router.clone());
        let drafts = Arc::new(ScriptDrafts::default());
        router.put_drafts(drafts.clone());
        let repo = ws.dir().join("files").join("pip");
        std::fs::create_dir_all(&repo).expect("the bot's folder");
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("parser.txt"), "first\n").expect("a file");
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "first"]);
        let chat = "chat-1".to_owned();
        {
            let mut state = ws.write();
            let bot: Bot = serde_json::from_value(json!({"id": "pip", "name": "Pip", "role": "Helper", "instructions": "Help."})).expect("a bot");
            state.bots_mut().push(bot);
            let model = json!({"provider": "botkins-router", "model": "router", "reasoningEffort": level});
            let mut made = Chat { id: chat.clone(), bot_id: "pip".into(), title: Some("Main chat".into()), main: Some(true), time: 1, ..Chat::default() };
            made.model = model.as_object().cloned();
            // The root is already there, so a turn that needs more asks for a plan, not a new root.
            made.extra.insert("router".into(), json!({"level": level, "choice": {"provider": "p", "model": "root"}, "boundary": 0}));
            state.push_chat(made);
            let settings = state.settings_mut();
            settings.put(
                "router",
                json!({"enabled": true, "pool": [
                    {"provider": "p", "model": "root", "tier": "balanced", "roles": ["balanced"]},
                    {"provider": "q", "model": "strong", "tier": "frontier", "roles": ["frontier"]},
                    {"provider": "r", "model": "other", "tier": "balanced", "roles": ["balanced"]}
                ]}),
            );
            settings.put("decisionModel", json!({"provider": "openai-api", "model": "decider"}));
        }
        Self { ws, script, drafts, router, dir, repo, chat, decisions }
    }

    /// Starts a turn on `text` and routes it.
    pub async fn route(&self, run: &str, text: &str) -> Arc<Turn> {
        let turn = begin(&self.ws, &self.chat, run, "pip", text);
        self.router.prepare_turn(&self.ws, &turn, text).await.expect("routing never fails");
        turn
    }

    /// The router's record of a run.
    pub fn record(&self, run: &str) -> Value {
        self.ws.read().run(run).and_then(|run| bk_router::record::record_of(run, None)).unwrap_or_default()
    }

    /// The folder a Cascade's root drafts in, when it has one.
    pub fn sandbox(turn: &Turn) -> Option<PathBuf> {
        turn.state().more.at("routerSandbox").text("folder").map(PathBuf::from)
    }

    /// The session the root's revise turn asks, answering from `says` and recording what it was asked.
    pub fn session(says: &[&str]) -> (AskSession, Arc<Mutex<Vec<String>>>) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let replies = Arc::new(Mutex::new(says.iter().map(|text| (*text).to_owned()).collect::<VecDeque<_>>()));
        let seen = asked.clone();
        let session: AskSession = Arc::new(move |prompt: String| {
            seen.lock().push(prompt);
            let next = replies.lock().pop_front();
            Box::pin(async move { next.ok_or_else(|| bk_base::Error::new("The root has nothing more to say.")) })
        });
        (session, asked)
    }

    /// The folders of throwaway worktrees that are left.
    pub fn leftovers(&self) -> Vec<PathBuf> {
        let mut found = Vec::new();
        {
            let place = self.ws.dir().join("worktrees");
            if let Ok(entries) = std::fs::read_dir(&place) {
                found.extend(entries.flatten().map(|entry| entry.path()));
            }
        }
        found
    }
}
