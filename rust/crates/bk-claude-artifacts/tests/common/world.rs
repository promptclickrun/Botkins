//! A real workspace with the feature in it, and the doubles it is built from: what answers about the account, the program that is run,
//! the neighbours that note what was published, and the saved secrets.
#![allow(dead_code)]

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Error, Json, Map, Value, json};
use bk_claude::command::Env;
use bk_claude_artifacts::{Account, Availability, ClaudeArtifacts, Links, Options, Recorded, RunOutput, RunRequest, Runner, install};
use bk_core::{BoxFuture, Event, Headless, Opening, Registry, Responder, Workspace};
use bk_state::Doc;
use bk_state::{Bot, Chat};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

pub const T0: i64 = 1_800_000_000_000;

/// What the account is, and the environment it gives.
pub struct Fixed {
    pub env: Env,
}

impl Account for Fixed {
    fn locate(&self) -> BoxFuture<bk_base::Result<Option<String>>> {
        Box::pin(async { Ok(Some("/fake/bin/claude".to_owned())) })
    }

    fn status(&self) -> BoxFuture<bk_base::Result<Value>> {
        Box::pin(async { Err(Error::new("the account is never asked in these tests")) })
    }

    fn metered(&self) -> bool {
        false
    }

    fn environment(&self) -> BoxFuture<Env> {
        let env = self.env.clone();
        Box::pin(async move { env })
    }
}

/// What a run was given, as the scenes write it down.
pub fn seen(request: &RunRequest) -> Value {
    let html = std::fs::read_to_string(request.cwd.join("artifact.html")).ok();
    let update = request.require_private_update.then(|| request.expected_url.clone()).flatten();
    json!({
        "binary": request.binary, "args": request.args, "env": request.env, "prompt": request.prompt, "timeoutMs": request.timeout_ms,
        "operation": request.operation, "requirePrivateUpdate": request.require_private_update, "expectedUrl": request.expected_url,
        "expectedUpdateUrl": update, "html": html,
    })
}

/// The program as a script: each run takes the next entry (`{ out }` or `{ throws }`).
#[derive(Default)]
pub struct Scripted {
    pub queue: Mutex<Vec<Value>>,
    pub seen: Mutex<Vec<Value>>,
    pub last_cwd: Mutex<Option<PathBuf>>,
}

impl Runner for Scripted {
    fn run(&self, request: RunRequest) -> BoxFuture<bk_base::Result<RunOutput>> {
        self.seen.lock().push(seen(&request));
        *self.last_cwd.lock() = Some(request.cwd.clone());
        let entry = {
            let mut queue = self.queue.lock();
            if queue.is_empty() { None } else { Some(queue.remove(0)) }
        };
        Box::pin(async move {
            let Some(entry) = entry else { return Err(Error::new("no scripted run")) };
            if let Some(message) = entry.text("throws") {
                return Err(Error::new(message));
            }
            Ok(output(entry.at("out")))
        })
    }
}

/// A run's answer from the JSON a scene writes.
pub fn output(out: &Value) -> RunOutput {
    RunOutput {
        code: Some(out.at("code").as_i64().unwrap_or(0) as i32),
        events: out.list("events").to_vec(),
        tool_results: out.list("toolResults").iter().filter_map(|text| text.as_str().map(str::to_owned)).collect(),
        final_result: Some(out.at("finalResult").clone()).filter(|result| !result.is_null()),
        stderr: out.text("stderr").unwrap_or_default().to_owned(),
        update_visibility: out.text("updateVisibility").map(str::to_owned),
        visibility_refusal: out.text("visibilityRefusal").map(str::to_owned),
        preflight_authorized: out.truthy("preflightAuthorized"),
    }
}

/// The neighbours that note what was published.
pub struct Spy {
    pub dir: PathBuf,
    pub recorded: Mutex<Vec<Value>>,
}

impl Links for Spy {
    fn record(&self, _ws: &Arc<Workspace>, path: &Path, entry: &Recorded) -> Option<String> {
        // With the separators the JavaScript's answers have, which were recorded on a Mac.
        let relative = path.strip_prefix(self.dir.parent().unwrap_or(&self.dir)).unwrap_or(path).to_string_lossy().replace('\\', "/");
        self.recorded.lock().push(json!({
            "path": relative,
            "entry": { "botId": entry.bot_id, "chatId": entry.chat_id, "messageIndex": entry.message_index, "source": "claude", "time": entry.time, "title": entry.title, "url": entry.url },
        }));
        Some(bk_base::uuid())
    }
}

/// The workspace and everything the scenes and rules look at.
pub struct World {
    pub ws: Arc<Workspace>,
    pub me: Arc<ClaudeArtifacts>,
    pub runner: Arc<Scripted>,
    pub spy: Arc<Spy>,
    pub availability: Arc<Mutex<Availability>>,
    pub vault: Arc<Mutex<Vec<String>>>,
    pub clock: Arc<AtomicI64>,
    pub asked: Arc<Mutex<Vec<Value>>>,
    pub answers: Arc<Mutex<Vec<String>>>,
    pub dir: tempfile::TempDir,
}

pub fn available(value: &Value) -> Availability {
    let text = |key: &str| value.text(key).map(str::to_owned);
    Availability {
        available: value.truthy("available"),
        installed: value.truthy("installed"),
        signed_in: value.truthy("signedIn"),
        subscription: value.truthy("subscription"),
        version: text("version"),
        account: text("account"),
        plan: text("plan"),
        binary: text("binary"),
        reason: text("reason"),
    }
}

/// A workspace with three bots, the chats A, B and H (a helper's), and the feature in it, with the program scripted.
pub fn world(env: Env) -> World {
    world_with(env, None, 90_000)
}

/// The same, with the runner of the feature given instead (the program really run, for one), and `timeout_ms` for how long it may take.
pub fn world_with(env: Env, runner_of_feature: Option<Arc<dyn Runner>>, timeout_ms: u64) -> World {
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path().join("data");
    let opening = Opening { dir: data.clone(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    {
        let mut state = ws.write();
        for (id, name) in [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
        }
        for (id, helper) in [("A", false), ("B", false), ("H", true)] {
            let mut fields: Map = json!({"id": id, "botId": "pip", "title": "Chat", "time": 1}).as_object().cloned().unwrap_or_default();
            if helper {
                fields.insert("helper".into(), true.into());
            }
            state.push_chat(Chat::from_map(fields));
        }
    }
    let runner = Arc::new(Scripted::default());
    let spy = Arc::new(Spy { dir: data, recorded: Mutex::new(Vec::new()) });
    let availability = Arc::new(Mutex::new(Availability::default()));
    let vault = Arc::new(Mutex::new(Vec::<String>::new()));
    let clock = Arc::new(AtomicI64::new(T0));
    let mut options = Options::new(Arc::new(Fixed { env }));
    options.runner = runner_of_feature.unwrap_or_else(|| runner.clone());
    options.timeout_ms = timeout_ms;
    options.links = spy.clone();
    let held = availability.clone();
    options.availability = Some(Arc::new(move |_| {
        let value = held.lock().clone();
        Box::pin(async move { value })
    }));
    let secrets = vault.clone();
    options.secrets = Some(Arc::new(move |_| secrets.lock().clone()));
    let time = clock.clone();
    options.now = Arc::new(move || time.load(Ordering::SeqCst));
    let mut registry = Registry::default();
    let me = install(&ws, &mut registry, options);
    ws.set_registry(registry);

    // The person answers every card the next scripted answer.
    let asked = Arc::new(Mutex::new(Vec::new()));
    let answers = Arc::new(Mutex::new(Vec::<String>::new()));
    let (seen_cards, scripted) = (asked.clone(), answers.clone());
    ws.events.on(move |ws, event| {
        let Event::Request { view } = event else { return };
        let mut card = Map::new();
        for key in ["kind", "artifactGrant", "title", "label", "detail", "remember", "rememberScope", "botName"] {
            if let Some(value) = view.get(key) {
                card.insert(key.to_owned(), value.clone());
            }
        }
        seen_cards.lock().push(Value::Object(card));
        let next = {
            let mut scripted = scripted.lock();
            if scripted.is_empty() { None } else { Some(scripted.remove(0)) }
        };
        if let Some(action) = next {
            let (ws, id) = (ws.clone(), view.text("id").unwrap_or_default().to_owned());
            tokio::spawn(async move {
                let _ = ws.asks.respond(
                    &ws,
                    &id,
                    json!({ "action": action }),
                    &Responder { person: bk_core::OWNER.into(), device: None, local: true, human: true },
                );
            });
        }
    });
    World { ws, me, runner, spy, availability, vault, clock, asked, answers, dir }
}
