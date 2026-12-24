//! What the test files share: a workspace with the starter bots, this crate installed, an engine that answers from a script and a
//! vault that keeps secrets in memory.

#![allow(dead_code)]

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::{Json, Map, Result, Value, json};
use bk_core::{Args, Call, Caller, Engine, Headless, Opening, Registry, Sent, Vault, Workspace};
use bk_state::{Bot, Chat, Message, Run};
use bk_workflows::Workflows;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

pub const STARTERS: [(&str, &str, &str, &str); 3] = [
    ("pip", "Pip", "Everyday helper", "Help the user plan, write and think clearly."),
    ("scout", "Scout", "Research partner", "Help investigate questions. Distinguish evidence from inference."),
    ("patch", "Patch", "Coding companion", "Help write and explain maintainable software."),
];

/// A vault that keeps secrets in memory.
#[derive(Default)]
pub struct Memory(Mutex<HashMap<String, String>>);

impl Vault for Memory {
    fn is_locked(&self) -> bool {
        false
    }
    fn get(&self, id: &str) -> Option<String> {
        self.0.lock().get(id.strip_prefix("vault:").unwrap_or(id)).cloned()
    }
    fn put(&self, id: &str, secret: &str, _about: Map) -> Result<()> {
        self.0.lock().insert(id.to_owned(), secret.to_owned());
        Ok(())
    }
    fn remove(&self, id: &str) {
        self.0.lock().remove(id.strip_prefix("vault:").unwrap_or(id));
    }
}

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
pub struct Sending {
    pub chat: String,
    pub text: String,
    pub options: Map,
}

/// An engine whose turns end at once, each with the next reply of the script (or "ok" when the script is spent).
#[derive(Default)]
pub struct Scripted {
    pub sent: Mutex<Vec<Sending>>,
    pub replies: Mutex<Vec<Result<String>>>,
}

impl Engine for Scripted {
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.sent.lock().push(Sending { chat: chat.into(), text: text.into(), options: options.clone() });
        let reply = {
            let mut replies = self.replies.lock();
            if replies.is_empty() { Ok("ok".to_owned()) } else { replies.remove(0) }
        };
        let mut state = ws.write();
        let id = bk_base::uuid();
        let now = bk_base::now_ms();
        let mut run = Run { id: id.clone(), chat_id: chat.into(), time: now, finished: Some(now), ..Run::default() };
        run.workflow_run_id = options.get("workflowRunId").and_then(Value::as_str).map(str::to_owned);
        if let Some(node) = options.get("workflowNodeId") {
            run.extra.insert("workflowNodeId".into(), node.clone());
        }
        match reply {
            Ok(reply) => {
                run.status = "Done".into();
                let mut message = Message::new("assistant", reply, now);
                message.run_id = Some(id);
                if let Some(chat) = state.chat_mut(chat) {
                    chat.messages.push(message);
                }
            }
            Err(error) => {
                run.status = "Needs you".into();
                run.ending = Some("failed".into());
                run.detail = Some(error.message().to_owned());
            }
        }
        state.add_run(run);
        Ok(Sent::default())
    }
}

pub struct World {
    pub ws: Arc<Workspace>,
    pub registry: Registry,
    pub workflows: Arc<Workflows>,
    pub engine: Arc<Scripted>,
    _dir: tempfile::TempDir,
}

impl World {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "0.0.0-test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        ws.put_vault(Arc::new(Memory::default()));
        {
            let mut state = ws.write();
            for (id, name, role, instructions) in STARTERS {
                let bot: Bot = serde_json::from_value(json!({"id": id, "name": name, "role": role, "instructions": instructions})).expect("a bot");
                state.bots_mut().push(bot);
            }
            for (id, ..) in STARTERS {
                state.push_chat(Chat { id: bk_base::uuid(), bot_id: id.into(), title: Some("Main chat".into()), main: Some(true), ..Chat::default() });
            }
        }
        let mut registry = Registry::default();
        let workflows = bk_workflows::install(&ws, &mut registry);
        Self { ws, registry, workflows, engine, _dir: dir }
    }

    pub async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        let Some(answer) = self.registry.dispatch(call) else { panic!("no call named {name}") };
        answer.await
    }

    /// Waits until no run is running.
    pub async fn settled(&self) {
        for _ in 0..500 {
            let listed = self.call("workflowsList", vec![]).await.expect("a list");
            if !listed.list("runs").iter().any(|run| matches!(run.text("status"), Some("running" | "queued"))) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("a run never settled");
    }

    /// The runs, newest first.
    pub async fn runs(&self) -> Vec<Value> {
        self.call("workflowsList", vec![]).await.expect("a list").list("runs").to_vec()
    }

    /// What the chat of a bot holds, as (role, text).
    pub fn said(&self, chat: &str) -> Vec<(String, String)> {
        let state = self.ws.read();
        state.chat(chat).map(|chat| chat.messages.iter().map(|message| (message.role.clone(), message.words().to_owned())).collect()).unwrap_or_default()
    }

    /// The id of the main chat of a starter bot.
    pub fn main_chat(&self, bot: &str) -> String {
        self.ws.read().chats().iter().find(|chat| chat.bot_id == bot && chat.main == Some(true)).map(|chat| chat.id.clone()).expect("a main chat")
    }
}
