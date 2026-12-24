//! A workspace for the tests that need one: the data in a temporary folder, an engine that answers from a script and a
//! host that says what it is told of providers, holds and health.

#![allow(dead_code)]

use std::{collections::VecDeque, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Reply, Router as CoreRouter, Workspace};
use bk_router::pick::Seams;
use bk_state::{Bot, Chat, State};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// What the host says of providers, holds and health, from a description:
/// `{ providers: { id: { enabled?, capabilities? } }, held: ["p/m"], unhealthy: ["p/m"], rates: { "p/m": 0.2 }, default?,
/// decisions: { provider: { baseUrl } } }`.
pub struct Described(pub Value);

impl Seams for Described {
    fn provider(&self, id: &str) -> Option<Value> {
        let mut found = self.0.at("providers").at(id).as_object()?.clone();
        found.shift_insert(0, "id".into(), id.into());
        Some(Value::Object(found))
    }
    fn default_provider(&self) -> Option<String> {
        self.0.text("defaultProvider").map(str::to_owned)
    }
    fn is_enabled(&self, provider: &Value, _settings: Option<&Value>) -> bool {
        provider.at("enabled") != &Value::Bool(false)
    }
    fn held(&self, provider: &str, model: &str) -> Option<Value> {
        self.0.list("held").iter().any(|key| key.as_str() == Some(&format!("{provider}/{model}"))).then(|| json!({"kind": "quota", "until": 0}))
    }
    fn unhealthy(&self, provider: &str, model: &str) -> bool {
        self.0.list("unhealthy").iter().any(|key| key.as_str() == Some(&format!("{provider}/{model}")))
    }
    fn failure_rate(&self, provider: &str, model: &str) -> f64 {
        self.0.at("rates").number(&format!("{provider}/{model}")).unwrap_or(0.0)
    }
    fn decision_connection(&self, provider: &str, _settings: Option<&Value>) -> Option<Value> {
        self.0.at("decisions").get(provider).cloned()
    }
}

/// A question put to the engine.
#[derive(Clone, Debug)]
pub struct Asked {
    pub purpose: String,
    pub model: Value,
    pub prompt: String,
    pub context: String,
}

/// An engine that gives the catalog it was given and answers each question with the next reply of its script
/// (nothing is said when the script is spent).
#[derive(Default)]
pub struct Script {
    pub catalog: Mutex<Vec<Value>>,
    pub replies: Mutex<VecDeque<Result<String>>>,
    pub asked: Mutex<Vec<Asked>>,
    /// Runs when a question comes in, before it is answered: where a test stops the person's turn.
    pub on_ask: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Engine for Script {
    fn models(&self, _ws: &Arc<Workspace>, _options: Map) -> BoxFuture<Result<Vec<Value>>> {
        let catalog = self.catalog.lock().clone();
        Box::pin(async move { Ok(catalog) })
    }

    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<Reply>> {
        if let Some(hook) = self.on_ask.lock().as_ref() {
            hook();
        }
        self.asked.lock().push(Asked { purpose: ask.purpose.to_owned(), model: ask.model.clone(), prompt: ask.prompt.clone(), context: ask.context.clone() });
        let next = self.replies.lock().pop_front();
        Box::pin(async move {
            match next {
                Some(Ok(text)) => Ok(Reply { text, usage: vec![json!({"model": "scripted", "input": 10, "output": 5, "cost": 0.0001})] }),
                Some(Err(error)) => Err(error),
                None => Err(Error::new("The script has no more replies.")),
            }
        })
    }
}

/// What a router choice stands for, as a test says it: the same model whatever the choice.
#[derive(Default)]
pub struct Fixed(pub Mutex<Option<Value>>);

impl CoreRouter for Fixed {
    fn resolve(&self, _state: &State, _choice: &Value, _chat: Option<&Chat>) -> Option<Value> {
        self.0.lock().clone()
    }
}

/// A workspace in a temporary folder with the starter bot "pip" and its chat.
pub struct Host {
    pub ws: Arc<Workspace>,
    pub script: Arc<Script>,
    pub fixed: Arc<Fixed>,
    pub dir: tempfile::TempDir,
    pub chat: String,
}

/// A workspace in a folder with an engine that answers from a script, and no router yet.
pub fn open_in(folder: &std::path::Path) -> (Arc<Workspace>, Arc<Script>) {
    let ws = Workspace::open(Opening {
        dir: folder.join("data"),
        version: "0.0.0-test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let script = Arc::new(Script::default());
    ws.put_engine(script.clone());
    (ws, script)
}

impl Host {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let (ws, script) = open_in(dir.path());
        let fixed = Arc::new(Fixed::default());
        ws.put_router(fixed.clone());
        let chat = bk_base::uuid();
        {
            let mut state = ws.write();
            let bot: Bot = serde_json::from_value(json!({"id": "pip", "name": "Pip", "role": "Helper", "instructions": "Help."})).expect("a bot");
            state.bots_mut().push(bot);
            state.push_chat(Chat { id: chat.clone(), bot_id: "pip".into(), title: Some("Main chat".into()), main: Some(true), ..Chat::default() });
        }
        Self { ws, script, fixed, dir, chat }
    }

    /// Puts a setting, as the person's settings hold it.
    pub fn set(&self, key: &str, value: Value) {
        self.ws.write().settings_mut().put(key, value);
    }

    /// Makes the host say what a description says of providers, holds and health.
    pub fn described(&self, description: &Value) {
        self.ws.services.put::<dyn Seams>(Arc::new(Described(description.clone())));
    }
}
