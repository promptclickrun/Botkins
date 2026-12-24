//! What the tests of this crate share: real workspaces in temporary folders with the features a move needs, two of them
//! wired to each other without a network, and helpers to put a bot with its data into one.

#![allow(dead_code)]

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Map, Result, Value, json};
use bk_bundles::{Bundles, Hooks, NoHooks, install};
use bk_core::{Args, BoxFuture, Call, Caller, Headless, Opening, Registry, Workspace};
use bk_node::{host::NodeHost, ports::Adapters};
use bk_prefs::{feature::Setup, neighbours::Alone};
use bk_state::{Bot, Chat, Doc, Message, Rows};
use bk_teamwork::peers::{Peer, PeerHost, Peers, pin_for};
use parking_lot::Mutex;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// The clock every scenario runs at.
pub const FIXED_NOW: i64 = 1_768_480_245_123;

/// A runtime for a test, with the clock fixed.
pub fn run<T>(work: impl std::future::Future<Output = T>) -> T {
    bk_base::time::with_now(FIXED_NOW, || {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("a runtime");
        runtime.block_on(work)
    })
}

/// One call another computer got, and what it answered.
pub type Intercept = Box<dyn Fn(&str, &Value) -> Option<Result<Value>> + Send + Sync>;

/// The way a computer reaches the other one: straight into its node host.
/// A call that goes wrong: the one at this place among the calls to the other computer (capability questions do not count).
#[derive(Clone, Copy)]
pub struct Fault {
    pub at: usize,
    /// Whether the other computer still gets the call; the answer is lost either way.
    pub deliver: bool,
}

pub struct Wire {
    me: String,
    pub fault: Mutex<Option<Fault>>,
    seen: std::sync::atomic::AtomicUsize,
    other: Mutex<Option<(String, String, Arc<NodeHost>)>>,
    pub calls: Mutex<Vec<(String, Value)>>,
    pub intercept: Mutex<Option<Intercept>>,
}

impl Wire {
    pub fn new(me: &str) -> Arc<Self> {
        Arc::new(Self {
            me: me.into(),
            fault: Mutex::new(None),
            seen: std::sync::atomic::AtomicUsize::new(0),
            other: Mutex::new(None),
            calls: Mutex::new(Vec::new()),
            intercept: Mutex::new(None),
        })
    }
}

pub const PROFILE: &str = "owner-profile";

fn key_of(id: &str) -> String {
    format!("{id}-key")
}

impl Peers for Wire {
    fn available(&self) -> bool {
        self.other.lock().is_some()
    }

    fn self_id(&self) -> String {
        self.me.clone()
    }

    fn hosts(&self, _with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        let other = self.other.lock().clone();
        let me = self.me.clone();
        Box::pin(async move {
            Ok(other
                .map(|(id, name, _)| {
                    // What `verify` on this computer asks for: the pin of the sender, seen from here.
                    let pin = pin_for(PROFILE, (&me, &key_of(&me)), (&id, &key_of(&id)));
                    vec![PeerHost { server_id: id, name, pin: Some(pin) }]
                })
                .unwrap_or_default())
        })
    }

    fn call(&self, server: &str, operation: &str, payload: Value, _pin: Option<&str>) -> BoxFuture<Result<Value>> {
        let mut lose = None;
        if operation != "capabilities" {
            self.calls.lock().push((operation.to_owned(), payload.clone()));
            let at = self.seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            lose = self.fault.lock().filter(|fault| fault.at == at);
        }
        if let Some(fault) = lose
            && !fault.deliver
        {
            return Box::pin(async { Err(bk_teamwork::peers::offline()) });
        }
        if let Some(intercept) = self.intercept.lock().as_ref()
            && let Some(answer) = intercept(operation, &payload)
        {
            return Box::pin(async move { answer });
        }
        let other = self.other.lock().clone();
        let (server, operation, me) = (server.to_owned(), operation.to_owned(), self.me.clone());
        Box::pin(async move {
            let Some((id, name, node)) = other.filter(|(id, ..)| *id == server) else { return Err(bk_teamwork::peers::offline()) };
            let _ = name;
            if operation == "capabilities" {
                return Ok(node.capabilities());
            }
            let peer = Peer {
                profile_id: PROFILE.into(),
                server_id: me.clone(),
                server_key: key_of(&me),
                name: format!("{me} computer"),
                target_id: id.clone(),
                target_key: key_of(&id),
                target_name: id,
            };
            let answer = node.answer(peer, operation, payload).await;
            if lose.is_some() { Err(bk_teamwork::peers::offline()) } else { answer }
        })
    }
}

/// A workspace with the node host and the conversion wiring, in a temporary folder.
pub struct World {
    pub id: String,
    pub ws: Arc<Workspace>,
    pub node: Arc<NodeHost>,
    pub bundles: Arc<Bundles>,
    pub wire: Arc<Wire>,
    pub dir: TempDir,
    data: PathBuf,
}

impl World {
    pub fn new(id: &str) -> Self {
        Self::with_hooks(id, Arc::new(NoHooks))
    }

    pub fn with_hooks(id: &str, hooks: Arc<dyn Hooks>) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let data = dir.path().join("data");
        Self::at(id, hooks, dir, data)
    }

    /// A computer whose data folder is `data`, which may be reached through links; `dir` is only removed with it.
    pub fn at(id: &str, hooks: Arc<dyn Hooks>, dir: TempDir, data: PathBuf) -> Self {
        Self::open(id, hooks, dir, data, |_, _| ())
    }

    /// A computer with more of the app's features installed than a move needs.
    pub fn with_features(id: &str, more: impl FnOnce(&Arc<Workspace>, &mut Registry)) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let data = dir.path().join("data");
        Self::open(id, Arc::new(NoHooks), dir, data, more)
    }

    fn open(id: &str, hooks: Arc<dyn Hooks>, dir: TempDir, data: PathBuf, more: impl FnOnce(&Arc<Workspace>, &mut Registry)) -> Self {
        let ws = open(&data);
        let wire = Wire::new(id);
        let mut registry = Registry::default();
        let prefs =
            bk_prefs::feature::install(&ws, &mut registry, Setup { neighbours: Arc::new(Alone), native_browser_default: false, link_looks: Value::Null });
        bk_skills::install(&ws, &mut registry, bk_skills::Options { bundled: Vec::new(), ..Default::default() });
        let bundles = install(&ws, &mut registry, wire.clone(), hooks, prefs);
        let node = NodeHost::install(&ws, &mut registry, wire.clone(), Adapters { conversions: Some(bundles.clone()), ..Default::default() });
        bundles.bind(&node);
        more(&ws, &mut registry);
        ws.set_registry(registry);
        Self { id: id.into(), ws, node, bundles, wire, dir, data }
    }

    pub fn data(&self) -> PathBuf {
        self.data.clone()
    }

    /// Lets this computer reach the other one and the other reach this one.
    pub fn link(&self, other: &World) {
        *self.wire.other.lock() = Some((other.id.clone(), format!("{} computer", other.id), other.node.clone()));
        *other.wire.other.lock() = Some((self.id.clone(), format!("{} computer", self.id), self.node.clone()));
    }

    /// Makes this computer a node host with a name.
    pub fn host(&self, name: &str) {
        self.node.setup(&json!(name)).expect("set up");
    }

    /// One call of the registry, as the window makes it.
    pub async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        match self.ws.registry().dispatch(call) {
            Some(answer) => answer.await,
            None => Err(bk_base::Error::new(format!("No call {method}"))),
        }
    }

    pub fn bot_ids(&self) -> Vec<String> {
        self.ws.read().bots().iter().map(|bot| bot.id.clone()).collect()
    }

    pub fn has_bot(&self, id: &str) -> bool {
        self.ws.read().bot(id).is_some()
    }

    /// A file below the data folder.
    pub fn file(&self, rel: &str) -> PathBuf {
        self.data().join(rel)
    }

    pub fn write(&self, rel: &str, text: &str) {
        let path = self.file(rel);
        fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
        fs::write(path, text).expect("a file");
    }

    pub fn read(&self, rel: &str) -> Option<String> {
        fs::read_to_string(self.file(rel)).ok()
    }
}

pub fn open(dir: &Path) -> Arc<Workspace> {
    Workspace::open(Opening {
        dir: dir.to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace")
}

/// A chat from JSON, messages included.
pub fn chat(value: Value) -> Chat {
    let Value::Object(mut map) = value else { return Chat::default() };
    let messages = map.shift_remove("messages");
    let mut chat = Chat::from_map(map);
    if let Some(Value::Array(items)) = messages {
        chat.messages = Rows::from(items.into_iter().map(|item| Message::from_map(item.as_object().cloned().unwrap_or_default())).collect::<Vec<_>>());
    }
    chat
}

/// A bot with its main chat; the chat has two messages.
pub fn add_bot(world: &World, id: &str, name: &str) {
    add_bot_to(&world.ws, id, name);
}

pub fn add_bot_to(ws: &Arc<Workspace>, id: &str, name: &str) {
    let mut state = ws.write();
    state.bots_mut().push(Bot::from_map(
        json!({"id": id, "name": name, "role": "Helper", "instructions": format!("You are {name}.")}).as_object().cloned().unwrap_or_default(),
    ));
    state.push_chat(chat(json!({
        "id": format!("chat-{id}"), "botId": id, "title": name, "time": 1_700_000_000_000i64, "createdAt": 1_700_000_000_000i64, "main": true,
        "messages": [
            {"role": "user", "text": format!("Hello {name}"), "time": 1_700_000_001_000i64},
            {"role": "assistant", "text": format!("Hi from {name}!"), "time": 1_700_000_002_000i64},
        ],
    })));
}

/// Gives the bot's main chat a routine.
pub fn add_routine(world: &World, bot: &str, enabled: bool) {
    let mut state = world.ws.write();
    let chat = state.chat_mut(&format!("chat-{bot}")).expect("the main chat");
    chat.schedules.get_or_insert_with(Vec::new).push(json!({
        "id": format!("sched-{bot}"), "name": "Morning Check", "prompt": "Run check", "cron": "0 9 * * 1-5", "timezone": "America/Chicago",
        "recurring": true, "routine": true, "enabled": enabled, "nextAt": FIXED_NOW + 3_600_000,
    }));
}

/// Writes the memory of a bot as its file.
pub fn put_memory(world: &World, bot: &str, text: &str) {
    world.write(&format!("memory/{bot}/MEMORY.md"), text);
}

/// The enabled routines of a bot, as the state has them.
pub fn live_routines(world: &World, bot: &str) -> usize {
    let state = world.ws.read();
    state
        .chats()
        .iter()
        .filter(|chat| chat.bot_id == bot)
        .flat_map(|chat| chat.schedules.iter().flatten())
        .filter(|schedule| schedule.at("enabled") == &Value::Bool(true))
        .count()
}

/// Every file below a folder with its bytes, by path below it.
pub fn tree(root: &Path) -> Map {
    fn walk(dir: &Path, root: &Path, out: &mut Map) {
        let Ok(read) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = read.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out);
            } else if let Ok(bytes) = fs::read(&path) {
                let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
                out.insert(rel, json!(bk_convert::text::sha256_hex(&bytes)));
            }
        }
    }
    let mut out = Map::new();
    walk(root, root, &mut out);
    out
}

pub fn golden() -> &'static Value {
    static GOLDEN: OnceLock<Value> = OnceLock::new();
    GOLDEN.get_or_init(|| serde_json::from_str(include_str!("../golden/bundles.json")).expect("the golden file is JSON"))
}

pub fn scenario(name: &str) -> &'static Value {
    golden().list("scenarios").iter().find(|scenario| scenario.text("name") == Some(name)).expect("a scenario")
}

/// The JavaScript's workspace, made again in a fresh Rust one: its files and its state.
pub fn rebuild(scenario: &Value) -> World {
    let world = World::new("src");
    for (rel, data) in scenario.at("before").at("files").as_object().into_iter().flatten() {
        if rel.starts_with("workspace.json") {
            continue;
        }
        let path = world.file(rel);
        fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
        fs::write(&path, STANDARD.decode(data.as_str().unwrap_or_default()).expect("base64")).expect("a file");
    }
    let saved: Map = scenario.at("before").at("state").as_object().cloned().unwrap_or_default();
    bk_bundles::restore::put_state(&mut world.ws.write(), saved, &[]);
    world
}

/// Adds a message, given as JSON, to the end of a chat.
pub fn push_message(world: &World, chat: &str, message: Value) {
    let message = Message::from_map(message.as_object().cloned().unwrap_or_default());
    world.ws.write().chat_mut(chat).expect("a chat").messages.push(message);
}

/// Changes one message of a chat.
pub fn edit_message(world: &World, chat: &str, index: usize, change: impl FnOnce(&mut Message)) {
    let mut state = world.ws.write();
    change(state.chat_mut(chat).expect("a chat").messages.get_mut(index).expect("a message"));
}

/// Gives a chat a title and exactly these messages.
pub fn put_chat(world: &World, id: &str, title: &str, messages: Vec<Value>) {
    let mut state = world.ws.write();
    let chat = state.chat_mut(id).expect("a chat");
    chat.title = Some(title.to_owned());
    chat.messages = Rows::from(messages.into_iter().map(|item| Message::from_map(item.as_object().cloned().unwrap_or_default())).collect::<Vec<_>>());
}

/// Adds a chat given as JSON.
pub fn add_chat(world: &World, value: Value) {
    world.ws.write().push_chat(chat(value));
}
