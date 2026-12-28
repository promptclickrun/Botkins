//! A workspace with the turn engine on a harness that answers from a script.

// Each test file uses its own part of this.
#![allow(dead_code)]

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, OnceLock, Weak},
    time::{Duration, Instant},
};

use bk_base::{Json, Map, Value, json};
use bk_core::{BoxFuture, Call, Caller, Headless, Opening, Registry, Sent, Workspace};
use bk_engine::{Harness, TurnEngine, install};
use bk_proto::{
    RpcError,
    session::{call, tell},
};
use bk_state::{Bot, Chat, Doc, Run};
use parking_lot::Mutex;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// What the model does with one message.
#[derive(Clone, Default)]
pub struct Play {
    /// `(type, data)` of what happens before the answer.
    pub events: Vec<(&'static str, Value)>,
    pub text: String,
    /// The answer waits for a permit of this.
    pub gate: Option<Arc<Semaphore>>,
    pub error: Option<RpcError>,
    /// Whether messages can be added while it works.
    pub steerable: bool,
}

pub fn says(text: impl Into<String>) -> Play {
    Play { text: text.into(), ..Play::default() }
}

impl Play {
    pub fn after(mut self, events: Vec<(&'static str, Value)>) -> Self {
        self.events = events;
        self
    }

    pub fn when(mut self, gate: &Arc<Semaphore>) -> Self {
        self.gate = Some(gate.clone());
        self
    }

    pub fn steerable(mut self) -> Self {
        self.steerable = true;
        self
    }
}

type Script = Box<dyn Fn(&str, &str) -> Play + Send + Sync>;

/// The harness of a test.
pub struct Scripted {
    host: OnceLock<(Weak<TurnEngine>, Weak<Workspace>)>,
    /// Every call, in order.
    pub calls: Mutex<Vec<(String, Value)>>,
    /// How many turns each session has at the model now, and had at most.
    pub at_work: Mutex<HashMap<String, (usize, usize)>>,
    /// The turns whose message was called off before it was answered: the harness stops them for that alone.
    pub called_off: Mutex<Vec<String>>,
    /// Calls other than messages that wait for a permit.
    pub waits: Mutex<HashMap<&'static str, Arc<Semaphore>>>,
    /// `(session, prompt)` gives what happens.
    script: Mutex<Script>,
    /// How the commands in the background do that the engine knows, by the call that started them (`call::JOBS`).
    pub jobs: Mutex<HashMap<String, Value>>,
    /// The answer to a message that is added waits for a permit of this.
    steers: Mutex<Option<Arc<Semaphore>>>,
    /// What the harness says it adds to a bot's instructions.
    pub added: Mutex<Value>,
    /// Opt in when the harness reconstructs the transcript from workspace messages.
    pub native_history: OnceLock<()>,
}

impl Scripted {
    pub fn new(script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            host: OnceLock::new(),
            calls: Mutex::default(),
            at_work: Mutex::default(),
            called_off: Mutex::default(),
            waits: Mutex::default(),
            script: Mutex::new(Box::new(script)),
            jobs: Mutex::default(),
            steers: Mutex::default(),
            added: Mutex::default(),
            native_history: OnceLock::new(),
        })
    }

    pub fn plays(&self, script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) {
        *self.script.lock() = Box::new(script);
    }

    /// From now on a message that is added is taken only with a permit of this.
    pub fn hold_steers(&self) -> Arc<Semaphore> {
        self.steers.lock().insert(Arc::new(Semaphore::new(0))).clone()
    }

    /// The parameters of every call by this name.
    pub fn called(&self, method: &str) -> Vec<Value> {
        self.calls.lock().iter().filter(|(name, _)| name == method).map(|(_, params)| params.clone()).collect()
    }

    /// The prompts that went to the model, in order.
    pub fn prompts(&self) -> Vec<String> {
        self.called(call::SEND).iter().map(|send| send.at("message").text("prompt").unwrap_or_default().to_owned()).collect()
    }

    async fn play(self: Arc<Self>, params: Value, cancel: CancellationToken) -> Result<Value, RpcError> {
        let session = params.text("sessionId").unwrap_or_default().to_owned();
        let turn = params.text("turn").unwrap_or_default().to_owned();
        let prompt = params.at("message").text("prompt").unwrap_or_default().to_owned();
        let play = (self.script.lock())(&session, &prompt);
        {
            let mut at_work = self.at_work.lock();
            let (now, most) = at_work.entry(session.clone()).or_default();
            *now += 1;
            *most = (*most).max(*now);
        }
        let tell_event = |kind: &str, data: Value| json!({"sessionId": session, "turn": turn, "type": kind, "data": data});
        let answer = async {
            let (engine, ws) = self.host.get().expect("the host is there");
            let (Some(engine), Some(ws)) = (engine.upgrade(), ws.upgrade()) else { return Err(RpcError::disconnected()) };
            engine
                .heard(&ws, tell::EVENT, json!({"sessionId": session, "turn": turn, "type": "user.message", "data": {}, "id": format!("event-{turn}")}))
                .await;
            if play.steerable {
                engine.heard(&ws, tell::STEERABLE, json!({"sessionId": session, "turn": turn, "steerable": true})).await;
            }
            for (kind, data) in &play.events {
                engine.heard(&ws, tell::EVENT, tell_event(kind, data.clone())).await;
            }
            drop((engine, ws));
            if let Some(gate) = &play.gate {
                gate.acquire().await.expect("open").forget();
            }
            match &play.error {
                Some(error) => Err(error.clone()),
                None => Ok(json!({"text": play.text})),
            }
        };
        let answer = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                self.called_off.lock().push(turn.clone());
                Err(RpcError::cancelled())
            }
            answer = answer => answer,
        };
        self.at_work.lock().entry(session.clone()).or_default().0 -= 1;
        answer
    }
}

/// The harness as the engine has it.
struct Port(Arc<Scripted>);

impl Harness for Port {
    fn call(&self, method: &'static str, params: Value, cancel: CancellationToken) -> BoxFuture<Result<Value, RpcError>> {
        self.0.calls.lock().push((method.to_owned(), params.clone()));
        let script = self.0.clone();
        let gate = self.0.waits.lock().get(method).cloned();
        Box::pin(async move {
            if let Some(gate) = gate {
                gate.acquire().await.expect("open").forget();
            }
            match method {
                call::OPEN => {
                    let mut opened = json!({"resumed": params.at("spec").yes("established"), "harness": "botkins", "model": params.at("spec").at("model"), "added": script.added.lock().clone()});
                    if script.native_history.get().is_some() {
                        opened["nativeHistory"] = true.into();
                    }
                    Ok(opened)
                }
                call::SEND => script.play(params, cancel).await,
                call::MODELS => {
                    let model = |id: &str, name: &str| json!({"id": id, "name": name, "provider": "codex", "available": true, "efforts": ["low", "high"]});
                    Ok(json!([model("m", "Model M"), model("small-1", "Small 1"), model("mid-1", "Mid 1"), model("big-1", "Big 1")]))
                }
                call::PLANS => Ok(json!([{"id": "codex", "name": "ChatGPT", "enabled": true, "connected": true}])),
                call::INVENTORY => Ok(json!({"choices": [
                    {"name": "help", "command": "help", "kind": "Command", "source": "Botkins", "description": "Show the commands."},
                    {"name": "model", "command": "model", "kind": "Command", "source": "Botkins", "description": "Choose the model."},
                    {"name": "permissions", "command": "permissions", "kind": "Command", "source": "Botkins", "description": "Approvals."},
                    {"name": "deploy", "command": "deploy", "kind": "Skill", "source": "you", "description": "Ships it."},
                ], "servers": [], "plugins": []})),
                call::STEER => {
                    let gate = script.steers.lock().clone();
                    if let Some(gate) = gate {
                        gate.acquire().await.expect("open").forget();
                    }
                    Ok(json!(true))
                }
                call::SET_MODE => Ok(json!(true)),
                call::JOBS => {
                    let jobs = script.jobs.lock();
                    Ok(params.list("jobs").iter().map(|job| jobs.get(job.text("id").unwrap_or_default()).cloned().unwrap_or_default()).collect())
                }
                call::STOP_JOB => Ok(script.jobs.lock().remove(params.text("id").unwrap_or_default()).is_some().into()),
                _ => Ok(Value::Null),
            }
        })
    }
}

pub struct Host {
    pub ws: Arc<Workspace>,
    pub engine: Arc<TurnEngine>,
    pub harness: Arc<Scripted>,
}

/// Opens the workspace in a folder, as the host does when it starts.
pub fn open(dir: &Path, harness: &Arc<Scripted>) -> Host {
    open_with(dir, harness, |_, _| {})
}

/// [`open`], with features of a test's own beside the engine.
pub fn open_with(dir: &Path, harness: &Arc<Scripted>, more: impl FnOnce(&Arc<Workspace>, &mut Registry)) -> Host {
    open_scrubbing(dir, harness, None, more)
}

/// [`open_with`], with what takes secrets out of text.
pub fn open_scrubbing(dir: &Path, harness: &Arc<Scripted>, scrub: Option<bk_state::Scrub>, more: impl FnOnce(&Arc<Workspace>, &mut Registry)) -> Host {
    open_on(dir, harness, Arc::new(Headless::default()), scrub, more)
}

fn open_on(
    dir: &Path,
    harness: &Arc<Scripted>,
    window: Arc<dyn bk_core::Host>,
    scrub: Option<bk_state::Scrub>,
    more: impl FnOnce(&Arc<Workspace>, &mut Registry),
) -> Host {
    let opening = Opening { dir: dir.into(), version: "1.0.0".into(), host: window, scrub, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).unwrap();
    let mut registry = Registry::default();
    let engine = install(&ws, &mut registry, Arc::new(Port(harness.clone())));
    let _ = harness.host.set((Arc::downgrade(&engine), Arc::downgrade(&ws)));
    more(&ws, &mut registry);
    ws.set_registry(registry);
    for feature in ws.every_feature() {
        feature.migrate(&mut ws.write());
    }
    Host { ws, engine, harness: harness.clone() }
}

/// A workspace with two bots, Ada and Bo, and these chats of Ada's.
pub fn start(dir: &Path, chats: &[&str], script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Host {
    furnish(open(dir, &Scripted::new(script)), chats)
}

/// [`start`], on a host with a window of the test's own.
pub fn start_on(dir: &Path, window: Arc<dyn bk_core::Host>, chats: &[&str], script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Host {
    furnish(open_on(dir, &Scripted::new(script), window, None, |_, _| {}), chats)
}

/// Puts two bots, Ada and Bo, and these chats of Ada's in a workspace.
pub fn furnish(host: Host, chats: &[&str]) -> Host {
    let mut state = host.ws.write();
    *state.settings_mut() = json!({"model": {"provider": "codex", "model": "m"}, "approval": "ask", "chatDisplay": {}});
    for (id, name) in [("ada", "Ada"), ("bo", "Bo")] {
        state.bots_mut().push(Bot { id: id.into(), name: name.into(), instructions: Some(format!("You are {name}.")), ..Bot::default() });
    }
    for id in chats {
        state.add_chat(Chat {
            id: (*id).into(),
            bot_id: "ada".into(),
            title: Some("New".into()),
            time: 1,
            created_at: Some(1),
            established: Some(false),
            ..Chat::default()
        });
    }
    drop(state);
    host
}

impl Host {
    pub fn send(&self, chat: &str, text: &str) -> Sent {
        self.send_with(chat, text, json!({}))
    }

    pub fn send_with(&self, chat: &str, text: &str, options: Value) -> Sent {
        self.try_send(chat, text, options).unwrap()
    }

    pub fn try_send(&self, chat: &str, text: &str, options: Value) -> bk_base::Result<Sent> {
        let mut given = options.as_object().cloned().unwrap_or_default();
        given.insert("allowScript".into(), true.into());
        self.ws.engine().submit(&self.ws, chat, text, given)
    }

    /// Makes a call as a person does.
    pub async fn call(&self, person: &str, method: &str, args: Value) -> bk_base::Result<Value> {
        let caller = Caller { person: person.into(), ..Caller::local() };
        let args = args.as_array().cloned().unwrap_or_default().into();
        self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args, caller, cancel: CancellationToken::new() }).await
    }

    /// A field as the apps are shown it.
    pub fn shown(&self, name: &str) -> Value {
        let field = self.ws.registry().shown().iter().find(|shown| shown.name == name).unwrap_or_else(|| panic!("{name} is shown"));
        (field.make)(&self.ws, &self.ws.read())
    }

    /// `(role, text)` of a chat's messages.
    pub fn said(&self, chat: &str) -> Vec<(String, String)> {
        self.ws.read().chat(chat).unwrap().messages.iter().map(|message| (message.role.clone(), message.words().to_owned())).collect()
    }

    pub fn run(&self, sent: &Sent) -> Run {
        self.ws.read().run(sent.run.as_deref().unwrap()).unwrap().clone()
    }

    pub fn chat(&self, id: &str) -> Map {
        self.ws.read().chat(id).unwrap().to_map()
    }

    /// Waits until something is so.
    pub async fn until(&self, what: &str, fits: impl Fn(&Self) -> bool) {
        let begun = Instant::now();
        while !fits(self) {
            assert!(
                begun.elapsed() < Duration::from_secs(20),
                "{what}: not in time. Calls: {:?}",
                self.harness.calls.lock().iter().map(|(name, _)| name.clone()).collect::<Vec<_>>()
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    /// Waits until nothing works and nothing waits.
    pub async fn quiet(&self) {
        self.until("everything is quiet", |host| {
            let state = host.ws.read();
            let waits = state.key("pendingMessages").as_object().is_some_and(|queues| !queues.is_empty());
            !waits && host.ws.active.is_empty() && !state.runs().iter().any(Run::is_working)
        })
        .await;
    }
}

pub fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
    expected.iter().map(|(role, text)| ((*role).to_owned(), (*text).to_owned())).collect()
}

/// The folder as it is on disk at this moment: what a host finds that was cut off.
pub fn cut_off(host: &Host, into: &Path) {
    host.ws.store().execute("VACUUM INTO ?1", &[into.join("workspace.db").to_string_lossy().into()]).unwrap();
    for entry in std::fs::read_dir(host.ws.dir()).unwrap().flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("workspace.db") {
            copy(&entry.path(), &into.join(name));
        }
    }
}

/// What goes away while it is copied is not there after a crash either.
fn copy(from: &Path, to: &Path) {
    if from.is_dir() {
        let _ = std::fs::create_dir_all(to);
        for entry in std::fs::read_dir(from).into_iter().flatten().flatten() {
            copy(&entry.path(), &to.join(entry.file_name()));
        }
    } else {
        let _ = std::fs::copy(from, to);
    }
}
