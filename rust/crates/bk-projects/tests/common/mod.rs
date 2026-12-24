//! What the tests of the host share: a workspace in a temporary folder with this crate put in, a
//! scripted engine that records what it is asked to send, and temporary git repositories.

#![allow(dead_code)]

use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use bk_base::{Result, Value, json};
use bk_core::{Args, BoxFuture, Call, Caller, Engine, Headless, Opening, Registry, Sent, Workspace};
use bk_projects::{
    feature::{ProjectsFeature, install_with},
    others::Others,
    prs::PullRequests,
};
use bk_state::Bot;
use parking_lot::Mutex;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
pub struct Sending {
    pub chat: String,
    pub text: String,
    pub options: bk_base::Map,
    pub hidden: bool,
}

/// An engine that sends nothing and remembers what it was asked.
#[derive(Default)]
pub struct Scripted {
    pub sent: Mutex<Vec<Sending>>,
}

impl Engine for Scripted {
    fn submit(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> Result<Sent> {
        self.sent.lock().push(Sending { chat: chat.into(), text: text.into(), options, hidden: false });
        Ok(Sent::default())
    }

    fn tell(&self, _ws: &Arc<Workspace>, chat: &str, prompt: &str, options: bk_base::Map) -> Result<Sent> {
        self.sent.lock().push(Sending { chat: chat.into(), text: prompt.into(), options, hidden: true });
        Ok(Sent::default())
    }
}

pub struct World {
    pub ws: Arc<Workspace>,
    pub registry: Registry,
    pub feature: Arc<ProjectsFeature>,
    pub engine: Arc<Scripted>,
    pub dir: TempDir,
}

impl World {
    /// A workspace with these bots (id, name), and this crate put in with nothing of the others.
    pub fn new(bots: &[(&str, &str)]) -> Self {
        Self::with(bots, Others::default())
    }

    pub fn with(bots: &[(&str, &str)], others: Others) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        // Its real path: macOS puts temporary folders behind a link, and git answers with where they lead.
        let real = bk_base::os::realpath(dir.path()).expect("a real folder");
        Self::at(bots, others, dir, &real.join("data"))
    }

    /// The same with its data in this folder, which is in `dir`.
    pub fn at(bots: &[(&str, &str)], others: Others, dir: TempDir, data: &Path) -> Self {
        // Not `canonicalize`: on Windows it gives a `\\?\` path, which git and cmd.exe refuse and no data folder has.
        let real = bk_base::os::realpath(dir.path()).expect("a real folder");
        let ws = Workspace::open(Opening {
            dir: data.to_path_buf(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        {
            let mut state = ws.write();
            for (id, name) in bots {
                state.bots_mut().push(Bot { id: (*id).into(), name: (*name).into(), ..Bot::default() });
            }
        }
        let mut registry = Registry::default();
        let home = real.join("home");
        std::fs::create_dir_all(&home).expect("a home folder");
        let folders = bk_projects::browse::Folders::new(home, "linux", Some(Vec::new()));
        let feature = install_with(&ws, &mut registry, others, folders, PullRequests::new(None, Some(Vec::new())));
        Self { ws, registry, feature, engine, dir }
    }

    /// Makes a call as the owner at this computer.
    pub async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        let Some(answer) = self.registry.dispatch(call) else { panic!("no call named {name}") };
        let answer: BoxFuture<Result<Value>> = answer;
        answer.await
    }

    /// The error a call refuses with.
    pub async fn refused(&self, name: &str, args: Vec<Value>) -> String {
        match self.call(name, args).await {
            Ok(value) => panic!("{name} answered {value}"),
            Err(error) => error.to_string(),
        }
    }

    /// Waits until the engine was asked this many times.
    pub async fn sent(&self, count: usize) -> Vec<Sending> {
        for _ in 0..400 {
            if self.engine.sent.lock().len() >= count {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        self.engine.sent.lock().clone()
    }

    /// A project with this folder, and its id.
    pub async fn project(&self, folder: &Path) -> String {
        let made = self.call("createProject", vec![json!({ "name": "Demo", "folder": folder.to_string_lossy() })]).await.expect("a project");
        made.as_str().expect("an id").to_owned()
    }

    /// The chat as the state has it, as JSON.
    pub fn chat(&self, id: &str) -> Value {
        let state = self.ws.read();
        serde_json::to_value(state.chat(id).expect("a chat")).expect("JSON")
    }

    pub fn dir(&self) -> PathBuf {
        self.dir.path().to_path_buf()
    }
}

/// Runs git in a folder with the test's own identity. Gives what it printed.
pub fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("HOME", cwd)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A repository on main with one commit.
pub fn repo(files: &[(&str, &str)]) -> TempDir {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let root = dir.path();
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["config", "user.name", "Test"]);
    git(root, &["config", "user.email", "test@example.com"]);
    git(root, &["config", "commit.gpgsign", "false"]);
    // The files are compared as they were written, whatever the computer's git does with line ends (Git for Windows
    // turns them into CRLF by default).
    git(root, &["config", "core.autocrlf", "false"]);
    for (path, text) in files {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().expect("a parent")).expect("a folder");
        std::fs::write(file, text).expect("a file");
    }
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "first"]);
    dir
}

impl World {
    /// A chat of this bot, in the state. Gives its id.
    pub fn chat_of(&self, bot: &str) -> String {
        let chat = bk_projects::projects::new_chat(bot, "Chat", bk_base::now_ms());
        let id = chat.id.clone();
        self.ws.write().add_chat(chat);
        id
    }

    /// A live turn of this bot in this chat, after this person's message when there is one.
    pub fn turn(&self, chat: &str, bot: &str, said: Option<&str>) -> Arc<bk_core::Turn> {
        let run = bk_state::Run {
            id: bk_base::uuid(),
            chat_id: chat.into(),
            bot_id: Some(bot.into()),
            status: "running".into(),
            time: bk_base::now_ms(),
            ..bk_state::Run::default()
        };
        let run_id = run.id.clone();
        let turn =
            bk_core::Turn::new(&self.ws, bk_core::Begin { chat_id: chat.into(), run_id: run_id.clone(), bot_id: bot.into(), ..bk_core::Begin::default() });
        let mut state = self.ws.write();
        state.add_run(run);
        if let Some(said) = said
            && let Some(chat) = state.chat_mut(chat)
        {
            chat.messages.push(bk_state::Message { role: "user".into(), text: Some(said.into()), run_id: Some(run_id), ..bk_state::Message::default() });
        }
        assert!(self.ws.active.begin(&mut state, &turn));
        turn
    }

    /// Uses a tool of a source in a turn. Gives what it answered, or its refusal.
    pub async fn use_tool(&self, source: &dyn bk_core::ToolSource, turn: &Arc<bk_core::Turn>, name: &str, args: Value) -> Result<String> {
        self.run_tool(&source.tools(&self.ws, turn), turn, name, args).await
    }

    /// Uses a tool of tools a turn was given once (their counts are per turn).
    pub async fn run_tool(&self, tools: &[bk_core::Tool], turn: &Arc<bk_core::Turn>, name: &str, args: Value) -> Result<String> {
        let Some(tool) = tools.iter().find(|tool| tool.name == name) else {
            panic!("no tool {name} in {:?}", tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>())
        };
        let used = bk_core::Use { ws: self.ws.clone(), turn: turn.clone(), call_id: "c".into(), args, cancel: CancellationToken::new() };
        match tool.run(used).await? {
            bk_core::Answer::Text(text) => Ok(text),
            bk_core::Answer::Json(value) => Ok(value.to_string()),
            bk_core::Answer::Whole(value) => Ok(value.to_string()),
        }
    }

    /// The turn is over: its chat can take another.
    pub fn finish(&self, turn: &Arc<bk_core::Turn>) {
        self.ws.active.end(&mut self.ws.write(), turn);
        turn.state().ended = true;
    }

    pub fn tool_names(&self, source: &dyn bk_core::ToolSource, turn: &Arc<bk_core::Turn>) -> Vec<String> {
        source.tools(&self.ws, turn).into_iter().map(|tool| tool.name).collect()
    }
}
