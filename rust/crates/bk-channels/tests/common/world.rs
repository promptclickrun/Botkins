//! A workspace in a temporary folder with stand-ins for what the manager talks to: the engine, the vault, an adapter that
//! records what it is told to send, the other computers and the owner's alerts.
#![allow(dead_code)]

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, JsonMut, Map, Result, Value, json, now_ms};
use bk_channels::{
    CapHit, ChannelManager, OwnerAlerts, Ports,
    adapter::{Adapter, Capabilities, Delivery, Event, Factory, NodeBridge, Outgoing, Secrets, StartContext, Status, Tested, WebhookOutcome, WebhookRequest},
    remote_bridge::{RemoteTurns, TurnAnswer},
};
use bk_core::{Engine, Feature, Headless, Opening, Sent, Vault, Workspace};
use bk_state::{Bot, Message, Run};
use parking_lot::Mutex;
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

/// A workspace whose data lives in `dir`.
pub fn workspace(dir: &Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

/// Keeps secrets in memory.
#[derive(Default)]
pub struct MemoryVault(pub Mutex<HashMap<String, String>>);

impl Vault for MemoryVault {
    fn is_locked(&self) -> bool {
        false
    }
    fn get(&self, id: &str) -> Option<String> {
        self.0.lock().get(id).cloned()
    }
    fn put(&self, id: &str, secret: &str, _about: Map) -> Result<()> {
        self.0.lock().insert(id.to_owned(), secret.to_owned());
        Ok(())
    }
    fn remove(&self, id: &str) {
        self.0.lock().remove(id);
    }
}

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
pub struct Submitted {
    pub chat: String,
    pub text: String,
    pub options: Map,
    /// It was sent as the person's own message, which has their approval level.
    pub owner: bool,
}

/// An engine that adds the run and the message to the chat and goes no further.
#[derive(Default)]
pub struct Recorder {
    pub submits: Mutex<Vec<Submitted>>,
    pub runs: Mutex<HashMap<String, String>>,
    pub refuse: Mutex<Option<String>>,
    /// Runs once: before the next message is taken in, or right after.
    pub before: Mutex<Option<Hook>>,
    pub after: Mutex<Option<Hook>>,
}

pub type Hook = Box<dyn FnOnce(&Arc<Workspace>) + Send>;

/// What is on disk at this moment, as a computer finds it that was cut off. For a [`Hook`] on a runtime of many threads.
pub fn on_disk(ws: &Arc<Workspace>) -> tempfile::TempDir {
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(ws.store().flush())).expect("saved");
    copy(ws)
}

fn copy(ws: &Arc<Workspace>) -> tempfile::TempDir {
    let into = tempfile::tempdir().expect("a temporary folder");
    ws.store().execute("VACUUM INTO ?1", &[into.path().join("workspace.db").to_string_lossy().into()]).expect("copied");
    into
}

impl Engine for Recorder {
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.take(ws, chat, text, options, false)
    }

    fn submit_from_owner(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.take(ws, chat, text, options, true)
    }
}

impl Recorder {
    fn take(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map, owner: bool) -> Result<Sent> {
        if let Some(refusal) = self.refuse.lock().clone() {
            return Err(Error::new(refusal));
        }
        if let Some(before) = self.before.lock().take() {
            before(ws);
        }
        let run = format!("run-{}", self.submits.lock().len() + 1);
        {
            let mut state = ws.write();
            state.add_run(Run { id: run.clone(), chat_id: chat.into(), time: now_ms(), status: "Working".into(), ..Run::default() });
            if let Some(held) = state.chat_mut(chat) {
                held.messages.push(Message {
                    role: "user".into(),
                    text: Some(text.into()),
                    run_id: Some(run.clone()),
                    client_message_id: options.get("clientMessageId").and_then(Value::as_str).map(str::to_owned),
                    time: Some(now_ms()),
                    ..Message::default()
                });
            }
        }
        if let Some(after) = self.after.lock().take() {
            after(ws);
        }
        self.runs.lock().insert(chat.to_owned(), run.clone());
        self.submits.lock().push(Submitted { chat: chat.into(), text: text.into(), options, owner });
        Ok(Sent { run: Some(run), ..Sent::default() })
    }
}

/// What an adapter was told to send.
pub type Sends = Arc<Mutex<Vec<Value>>>;

/// An adapter that sends nowhere: it records.
pub struct Recording {
    pub sent: Sends,
}

#[async_trait]
impl Adapter for Recording {
    fn capabilities(&self) -> Capabilities {
        Capabilities { max_length: 200, markdown_flavor: "plain", threads: true, files: true, typing: false, read_receipts: false, tier: None }
    }
    async fn start(&self, ctx: StartContext) -> Result<()> {
        (ctx.on_status)(Status::new("connected", "Fake connected"));
        Ok(())
    }
    async fn stop(&self) {}
    async fn send(&self, to: &Outgoing) -> Result<Delivery> {
        let mut sent = json!({"conversationId": to.conversation_id});
        if let Some(thread) = &to.thread_id {
            sent.put("threadId", thread.clone());
        }
        sent.put("text", to.text.clone());
        self.sent.lock().push(sent);
        Ok(Delivery::default())
    }
    async fn test(&self, _connection: &Value, _secrets: &Secrets, _node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        Ok(Tested { ok: true, detail: "Fake test OK".into(), ..Tested::default() })
    }
    async fn handle_webhook(&self, request: &WebhookRequest) -> Option<WebhookOutcome> {
        let parsed: Value = serde_json::from_str(&request.raw_body).unwrap_or(Value::Null);
        Some(WebhookOutcome { status: 200, body: json!({"ok": true}), events: vec![Event::new(parsed)] })
    }
}

/// The computers of the owner, none of which can be reached.
pub struct NoComputers;

#[async_trait]
impl RemoteTurns for NoComputers {
    fn self_host_id(&self) -> String {
        String::new()
    }
    async fn list_remote_bots(&self) -> Vec<Value> {
        Vec::new()
    }
    async fn check_bot(&self, _host: &str, _bot: &str) -> Value {
        json!({"ok": false, "detail": "Remote host unavailable."})
    }
    async fn run_turn(&self, _host: &str, _payload: Value, _lines: UnboundedSender<String>, _cancel: &CancellationToken) -> Result<TurnAnswer> {
        Err(Error::new("Remote host unavailable."))
    }
}

/// Keeps the owner's alerts.
#[derive(Default)]
pub struct Alerts(pub Mutex<Vec<Value>>);

impl OwnerAlerts for Alerts {
    fn daily_cap_hit(&self, _ws: &Arc<Workspace>, hit: &CapHit) {
        self.0.lock().push(json!({"title": hit.title, "body": hit.body, "connectionId": hit.connection_id, "kind": hit.kind}));
    }
}

/// The recording adapter for every kind, as a factory.
pub fn recording(sent: &Sends) -> Factory {
    let sent = sent.clone();
    Arc::new(move |_connection, _node| Arc::new(Recording { sent: sent.clone() }) as Arc<dyn Adapter>)
}

pub struct World {
    pub ws: Arc<Workspace>,
    pub manager: Arc<ChannelManager>,
    pub engine: Arc<Recorder>,
    pub vault: Arc<MemoryVault>,
    pub sent: Sends,
    pub alerts: Arc<Alerts>,
    pub dir: tempfile::TempDir,
    pub ticks: AtomicUsize,
}

impl World {
    /// Two bots, and a manager with the recording adapter for telegram, slack and imessage.
    pub fn new() -> Self {
        Self::with(|_| {})
    }

    pub fn with(change: impl FnOnce(&mut Ports)) -> Self {
        Self::on(tempfile::tempdir().expect("a temporary folder"), change)
    }

    /// The computer whose data is in `dir`: a new one, or one that starts again.
    pub fn on(dir: tempfile::TempDir, change: impl FnOnce(&mut Ports)) -> Self {
        let ws = workspace(dir.path());
        let engine = Arc::new(Recorder::default());
        let vault = Arc::new(MemoryVault::default());
        let sent: Sends = Arc::default();
        let alerts = Arc::new(Alerts::default());
        ws.put_engine(engine.clone());
        ws.put_vault(vault.clone());
        if ws.read().bots().is_empty() {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot_a".into(), name: "Alpha".into(), ..Bot::default() });
            state.bots_mut().push(Bot { id: "bot_b".into(), name: "Beta".into(), ..Bot::default() });
        }
        let mut ports = Ports { remote: Some(Arc::new(NoComputers)), alerts: Some(alerts.clone()), ..Ports::default() };
        for kind in ["telegram", "slack", "imessage"] {
            ports.adapters.push((kind.to_owned(), recording(&sent)));
        }
        change(&mut ports);
        let mut registry = bk_core::Registry::default();
        let manager = bk_channels::install(&ws, &mut registry, ports);
        // As the host does: every feature goes through what it keeps before any starts.
        manager.migrate(&mut ws.write());
        manager.start(&ws);
        Self { ws, manager, engine, vault, sent, alerts, dir, ticks: AtomicUsize::new(0) }
    }

    /// Stops this computer as it is, and gives a folder with what it had saved by then.
    pub async fn stopped(&self) -> tempfile::TempDir {
        self.ws.store().flush().await.expect("saved");
        let into = copy(&self.ws);
        self.ws.closing().cancel();
        into
    }

    /// Waits until nothing more is sent: the replies of finished turns go out from tasks of their own.
    pub async fn settle(&self) {
        let (mut last, mut quiet) = (usize::MAX, 0);
        for _ in 0..300 {
            tokio::time::sleep(Duration::from_millis(10)).await;
            self.ticks.fetch_add(1, Ordering::Relaxed);
            let now = self.sent.lock().len();
            quiet = if now == last { quiet + 1 } else { 0 };
            last = now;
            if quiet >= 4 {
                return;
            }
        }
    }
}
