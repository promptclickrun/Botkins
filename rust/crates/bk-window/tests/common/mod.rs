//! A workspace with its window and a shell that only collects what it is sent, for the tests of this crate. The harness is
//! never asked anything, and no other computer is paired.

// Each test file uses its own part.
#![allow(dead_code)]

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json};
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_engine::{Harness, TurnEngine};
use bk_fleet::Device;
use bk_proto::shell::{BASE_GONE, Facts, Patch};
use bk_state::{Bot, Chat, Message};
use bk_window::{Around, FleetSetup, Pages, Parts, Signal, Sink, Windows, install, push::patch_size, ser};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

struct NoHarness;

impl Harness for NoHarness {
    fn call(&self, method: &'static str, _: Value, _: CancellationToken) -> bk_core::BoxFuture<std::result::Result<Value, bk_proto::RpcError>> {
        panic!("unexpected harness call {method}");
    }
}

struct NoPages;

impl Pages for NoPages {
    fn frame(&self, _: &Workspace, _: &str) -> Result<String> {
        Err(Error::new("Not found"))
    }
    fn guarded_frame(&self, html: &str, _: &Value) -> String {
        html.to_owned()
    }
    fn view(&self, _: &Workspace, _: &str) -> Result<bk_proto::shell::Page> {
        Err(Error::new("Not found"))
    }
    fn reaches(&self, _: &Workspace, _: &str, _: &str) -> bool {
        false
    }
    fn file(&self, _: &Workspace, _: &str, _: Option<&str>) -> Result<Value> {
        Err(Error::new("This file is unavailable."))
    }
    fn file_part(&self, _: &Workspace, _: &str, _: Option<&str>, _: &Value, _: u64, _: u64) -> Result<Vec<u8>> {
        Err(Error::new("This file is unavailable."))
    }
    fn app(&self, _: &Workspace, _: &str) -> Result<Value> {
        Err(Error::new("Not found"))
    }
}

#[derive(Debug)]
pub enum Event {
    State { patch: Patch, bytes: usize },
    Hot { bytes: usize, message: Value },
}

#[derive(Default)]
pub struct Collect {
    pub events: Mutex<Vec<Event>>,
    pub facts: Mutex<Vec<Facts>>,
    pub refuse_once: Mutex<bool>,
    arrived: Notify,
}

#[async_trait]
impl Sink for Collect {
    async fn state(&self, patch: Patch) -> Result<()> {
        if std::mem::take(&mut *self.refuse_once.lock()) {
            return Err(Error::coded(BASE_GONE, "The shell holds nothing to build on."));
        }
        let bytes = patch_size(&patch);
        self.events.lock().push(Event::State { patch, bytes });
        self.arrived.notify_waiters();
        Ok(())
    }

    async fn hot(&self, message: Value) {
        let bytes = ser::text(&message).len();
        self.events.lock().push(Event::Hot { bytes, message });
        self.arrived.notify_waiters();
    }

    async fn facts(&self, facts: Facts) {
        self.facts.lock().push(facts);
    }
}

impl Collect {
    /// Waits until more than `seen` states and steps arrived.
    pub async fn next(&self, seen: usize) -> usize {
        for _ in 0..200 {
            let waiting = self.arrived.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.events.lock().len() > seen {
                return self.events.lock().len();
            }
            let _ = tokio::time::timeout(Duration::from_millis(100), waiting).await;
        }
        panic!("nothing was sent");
    }
}

pub struct World {
    pub ws: Arc<Workspace>,
    pub windows: Arc<Windows>,
    pub sink: Arc<Collect>,
    pub stream: Arc<Mutex<String>>,
    pub fleet: Arc<bk_fleet::RemoteHosts>,
    _dir: tempfile::TempDir,
}

/// A world with `chats` chats of `messages` messages. `before` registers what other features answer, ahead of the window.
pub fn world(chats: usize, messages: usize, around: Arc<dyn Around>, before: impl FnOnce(&mut Registry)) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    open(dir, chats, messages, around, before)
}

pub fn open(dir: tempfile::TempDir, chats: usize, messages: usize, around: Arc<dyn Around>, before: impl FnOnce(&mut Registry)) -> World {
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let engine = TurnEngine::new(&ws, Arc::new(NoHarness));
    let stream = Arc::new(Mutex::new(String::new()));
    let mut registry = Registry::default();
    before(&mut registry);
    let held = stream.clone();
    let stream_chat = if ws.read().chat("large-0").is_some() { "large-0" } else { "chat-0" };
    registry.show("streams", &["stream"], move |_, _| {
        let text = held.lock().clone();
        if text.is_empty() { json!({}) } else { json!({ (stream_chat): text }) }
    });
    let signal = Arc::new(Signal::default());
    let fleet = bk_window::open(FleetSetup {
        file: dir.path().join("remote-hosts.json"),
        keys: None,
        persist_profile_keys: false,
        device: Device::default(),
        signal: signal.clone(),
        on_event: Arc::new(|_| {}),
        local_stt: Arc::new(|| false),
    })
    .expect("the other computers");
    let windows = install(&ws, &mut registry, Parts { around, pages: Arc::new(NoPages), engine, fleet: fleet.clone(), signal }).expect("the window");
    ws.set_registry(registry);
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot-1".into(), name: "Bot".into(), ..Bot::default() });
        for number in 0..chats {
            let mut chat = Chat {
                id: format!("chat-{number}"),
                bot_id: "bot-1".into(),
                title: Some(format!("Chat {number}")),
                time: 1_000 + number as i64,
                ..Chat::default()
            };
            for at in 0..messages {
                let role = if at % 2 == 0 { "user" } else { "assistant" };
                chat.messages.push(Message::new(
                    role,
                    format!("Message {at} of chat {number}: the quick brown fox jumps over the lazy dog."),
                    1_000 + at as i64,
                ));
            }
            state.push_chat(chat);
        }
    }
    World { ws, windows, sink: Arc::new(Collect::default()), stream, fleet, _dir: dir }
}
