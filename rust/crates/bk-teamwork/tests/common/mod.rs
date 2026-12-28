//! What the tests share: golden vectors from the JavaScript host, a workspace in a temporary folder
//! and a state read from the JSON the JavaScript host keeps.
#![allow(dead_code)]

use std::{path::Path, sync::Arc};

use bk_base::{Json, Map, Value};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Chat, Doc, Docs, Message, Run, Step};
use tokio_util::sync::CancellationToken;

/// A golden file, parsed.
pub fn golden(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).expect("golden JSON")
}

/// JSON with every whole number written as an integer, so 5 and 5.0 are the same.
pub fn norm(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(norm).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), norm(item))).collect()),
        other => other.clone(),
    }
}

pub fn workspace(dir: &Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.2.3".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

fn map(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

/// Puts the state of a golden case into the workspace: bots, chats with their messages, runs with
/// their steps, tasks and settings.
pub fn load(ws: &Workspace, input: &Value) {
    let mut state = ws.write();
    *state.settings_mut() = input.at("settings").clone();
    for bot in input.list("bots") {
        state.bots_mut().push(Bot::from_map(map(bot)));
    }
    for item in input.list("chats") {
        let mut fields = map(item);
        let messages = fields.shift_remove("messages");
        let mut chat = Chat::from_map(fields);
        for message in messages.as_ref().and_then(Value::as_array).into_iter().flatten() {
            chat.messages.push(Message::from_map(map(message)));
        }
        state.push_chat(chat);
    }
    for item in input.list("runs") {
        let mut fields = map(item);
        let steps = fields.shift_remove("steps");
        let mut run = Run::from_map(fields);
        for step in steps.as_ref().and_then(Value::as_array).into_iter().flatten() {
            run.steps.push(Step::from_map(map(step)));
        }
        state.add_run(run);
    }
    for task in input.list("tasks") {
        state.docs_mut(Docs::Tasks).push(task.clone());
    }
}

// ── a turn engine that does what a test tells it ────────────────────────────────────────────────

use bk_base::{Error, Result, json};
use bk_core::{Begin, BoxFuture, Tool, Turn, Use};
use bk_teamwork::{
    Hub,
    port::{ChildEngine, ChildReply, ChildTurn, Ports},
};
use parking_lot::Mutex;

/// What a child asked its engine for.
#[derive(Clone)]
pub struct Seen {
    pub turn: Arc<Turn>,
    /// The session the child keeps, when it keeps one.
    pub session: Option<String>,
    pub discard: bool,
    pub prompt: String,
}

type Script = dyn Fn(Seen) -> BoxFuture<Result<String>> + Send + Sync;

/// An engine whose children answer by a script. A child ends with an error when it is stopped.
pub struct Scripted {
    pub seen: Arc<Mutex<Vec<Seen>>>,
    script: Arc<Script>,
}

impl Scripted {
    pub fn new(script: impl Fn(Seen) -> BoxFuture<Result<String>> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { seen: Arc::new(Mutex::new(Vec::new())), script: Arc::new(script) })
    }

    /// Every child answers with the same text.
    pub fn saying(text: &'static str) -> Arc<Self> {
        Self::new(move |_| Box::pin(async move { Ok(text.to_owned()) }))
    }
}

impl ChildEngine for Scripted {
    fn run_child(&self, _ws: &Arc<Workspace>, child: ChildTurn) -> BoxFuture<Result<ChildReply>> {
        let (seen, script) = (self.seen.clone(), self.script.clone());
        Box::pin(async move {
            let ChildTurn { turn, holder, discard, prompt, .. } = child;
            let prompt = prompt().await?;
            let at = Seen { turn: turn.clone(), session: holder.map(|holder| holder.session_id), discard, prompt };
            seen.lock().push(at.clone());
            let cancel = turn.cancel.clone();
            tokio::select! {
                _ = cancel.cancelled() => Err(Error::new("the reply was stopped")),
                said = script(at) => said.map(|text| ChildReply { text, ..ChildReply::default() }),
            }
        })
    }
}

/// A workspace with the state of a golden brief case, a hub that runs children on `engine`, and the
/// turn of the first bot in its chat.
pub struct Fixture {
    pub ws: Arc<Workspace>,
    pub hub: Arc<Hub>,
    pub turn: Arc<Turn>,
    pub chat: String,
    _dir: tempfile::TempDir,
}

impl Fixture {
    pub fn new(engine: Arc<Scripted>) -> Self {
        Self::with(Ports { engine, ..Ports::default() })
    }

    pub fn with(ports: Ports) -> Self {
        let case = golden("briefs.json").list("cases")[0].clone();
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        load(&ws, case.at("input"));
        let hub = Hub::new(ports);
        let chat = case.text("chat").unwrap_or_default().to_owned();
        let turn = Self::begin(&ws, &chat, "r", "pip");
        Self { ws, hub, turn, chat, _dir: dir }
    }

    /// A turn of a bot in the chat, for a run that is in the state.
    pub fn begin(ws: &Arc<Workspace>, chat: &str, run: &str, bot: &str) -> Arc<Turn> {
        let turn = Turn::new(ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: bot.into(), ..Begin::default() });
        assert!(ws.active.begin(&mut ws.write(), &turn));
        turn
    }

    /// Scheduled work has no interactive thread to wake. Exercise its
    /// synchronous ask through the same registered tool as the model.
    pub fn scheduled(self) -> Self {
        self.ws.write().run_mut("r").unwrap().extra.insert("scheduleId".into(), "routine".into());
        self
    }

    /// The tool of this name, as the turn has it from teamwork or subagents.
    pub fn tool(&self, name: &str) -> Tool {
        let mut tools = self.hub.teamwork_tools(&self.ws, &self.turn, false);
        tools.extend(self.hub.subagent_tools(&self.ws, &self.turn));
        tools.into_iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("no tool {name}"))
    }

    /// Uses a tool as the model would. The answer's text, or the sentence it was refused with.
    pub async fn call(&self, name: &str, args: Value) -> std::result::Result<String, String> {
        let used = Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: format!("call-{}", bk_base::uuid()), args, cancel: self.turn.cancel.clone() };
        match self.tool(name).run(used).await {
            Ok(bk_core::Answer::Text(text)) => Ok(text),
            Ok(other) => Ok(format!("{other:?}")),
            Err(error) => Err(error.message().to_owned()),
        }
    }

    /// What the run recorded of its asks.
    pub fn asks(&self) -> Vec<Value> {
        self.ws.read().run("r").map(|run| run.extra.list("teamwork").to_vec()).unwrap_or_default()
    }
}

/// Waits until `fits` is true, as a turn waits for its child to move.
pub async fn until(mut fits: impl FnMut() -> bool) {
    for _ in 0..400 {
        if fits() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("it never happened");
}

pub fn said(text: &str) -> Value {
    json!({"said": text})
}
