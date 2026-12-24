//! A workspace with the turn engine, two bots in a channel, and models for guests that answer from a script.

// Each test file uses its own part of this.
#![allow(dead_code)]

#[path = "../../../bk-engine/tests/common/mod.rs"]
pub mod host;

use std::{
    path::Path,
    sync::{Arc, OnceLock},
    task::{Context, Poll, Waker},
    time::Duration,
};

use bk_base::{Json, Result, Value, json};
use bk_cards::artifacts::Artifacts;
use bk_core::{BoxFuture, Call, Caller, Responder, Workspace};
use bk_guests::{Ask, Fail, Guests, Models, Parts, secret_hash};
use bk_state::{Bot, Chat};
use host::{Host, Scripted, says};
use parking_lot::Mutex;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

pub const PRIVATE: &str = "The owner's salary is 90,000";

/// What one plain request to a model held.
#[derive(Clone)]
pub struct Asked {
    pub system: String,
    pub prompt: String,
    pub bot: String,
}

/// The models a bot answers a guest with.
#[derive(Default)]
pub struct Model {
    pub asked: Mutex<Vec<Asked>>,
    reply: Mutex<Option<String>>,
    /// The answer waits for a permit of this.
    gate: Mutex<Option<Arc<Semaphore>>>,
}

impl Model {
    pub fn says(&self, text: &str) {
        *self.reply.lock() = Some(text.to_owned());
    }

    pub fn holds(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        *self.gate.lock() = Some(gate.clone());
        gate
    }
}

struct Port(Arc<Model>);

impl Models for Port {
    fn choose(&self, _ws: &Arc<Workspace>, _requested: Value) -> BoxFuture<Result<Option<Value>>> {
        Box::pin(async { Ok(Some(json!({"model": "m", "provider": "codex"}))) })
    }

    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<String>> {
        self.0.asked.lock().push(Asked { system: ask.system.clone(), prompt: ask.prompt.clone(), bot: ask.bot_id.clone() });
        let (model, gate) = (self.0.clone(), self.0.gate.lock().clone());
        Box::pin(async move {
            if let Some(gate) = gate {
                tokio::select! {
                    permit = gate.acquire() => permit.expect("open").forget(),
                    () = ask.cancel.cancelled() => return Err(bk_base::Error::new("stopped")),
                }
            }
            Ok(model.reply.lock().clone().unwrap_or_else(|| "Hello from the channel.".into()))
        })
    }
}

pub struct Fixture {
    pub host: Host,
    pub guests: Arc<Guests>,
    pub model: Arc<Model>,
    pub artifacts: Arc<Artifacts>,
    /// The channel "Shop plans", of Pip and Scout.
    pub channel: String,
}

/// Opens the workspace of a folder with guests in it, as the host does when it starts.
pub fn open(dir: &Path) -> (Host, Arc<Guests>, Arc<Model>, Arc<Artifacts>) {
    open_scrubbing(dir, None)
}

fn open_scrubbing(dir: &Path, scrub: Option<bk_state::Scrub>) -> (Host, Arc<Guests>, Arc<Model>, Arc<Artifacts>) {
    let harness = Scripted::new(|_, _| says("Noted."));
    let model = Arc::new(Model::default());
    let made: Arc<OnceLock<(Arc<Guests>, Arc<Artifacts>)>> = Arc::default();
    let (kept, port) = (made.clone(), model.clone());
    let host = host::open_scrubbing(dir, &harness, scrub, move |ws, registry| {
        let wiki = bk_wiki::install(ws, registry);
        bk_projects::feature::install(ws, registry);
        let artifacts = Arc::new(Artifacts::new(ws).unwrap());
        let parts = Parts { artifacts: artifacts.clone(), wiki: wiki.wiki().clone(), models: Arc::new(Port(port)) };
        let _ = kept.set((bk_guests::install(ws, registry, parts), artifacts));
    });
    let (guests, artifacts) = made.get().expect("installed").clone();
    (host, guests, model, artifacts)
}

/// The relay address a guest link points at.
pub fn address() -> Value {
    json!({"url": "https://relay.example", "room": "r".repeat(43), "key": "k".repeat(43)})
}

pub async fn setup(dir: &Path) -> Fixture {
    setup_scrubbing(dir, None).await
}

pub async fn setup_scrubbing(dir: &Path, scrub: Option<bk_state::Scrub>) -> Fixture {
    let (host, guests, model, artifacts) = open_scrubbing(dir, scrub);
    {
        let mut state = host.ws.write();
        *state.settings_mut() = json!({"model": {"provider": "codex", "model": "m"}, "approval": "ask", "chatDisplay": {}});
        for (id, name) in [("pip", "Pip"), ("scout", "Scout")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), instructions: Some(format!("You are {name}.")), ..Bot::default() });
        }
    }
    guests.set_address(&host.ws, &address());
    let channel = host.call("owner", "createTopicChannel", json!([["pip", "scout"], "Shop plans", "Open the bike shop"])).await.unwrap();
    let channel = channel.as_str().unwrap().to_owned();
    Fixture { host, guests, model, artifacts, channel }
}

/// The four parts after "#" of a link's address: link, secret, key, room.
pub fn parts(url: &str) -> [String; 4] {
    let mut parts = url.split('#').nth(1).unwrap().split('.').map(str::to_owned);
    std::array::from_fn(|_| parts.next().unwrap())
}

/// The code of a refusal, or what was answered.
pub fn code(answer: std::result::Result<Value, Fail>) -> std::result::Result<Value, &'static str> {
    answer.map_err(|fail| match fail {
        Fail::Refused(code, _) => code,
        Fail::Broken(error) => panic!("{error}"),
    })
}

/// What `work` gives, which has to come soon: a wait that nothing ends fails the test.
pub async fn soon<T>(work: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), work).await.expect("answered in time")
}

/// Polls a future that has nothing to wait for. For calls under a held clock.
pub fn now<T>(work: impl Future<Output = T>) -> T {
    let mut work = std::pin::pin!(work);
    match work.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("that had something to wait for"),
    }
}

impl Fixture {
    pub fn ws(&self) -> &Arc<Workspace> {
        &self.host.ws
    }

    /// A call of the owner's, as their own device makes it.
    pub async fn owner(&self, method: &str, args: Value) -> Result<Value> {
        let args = args.as_array().cloned().unwrap_or_default().into();
        let call = Call { ws: self.ws().clone(), method: method.into(), args, caller: Caller::local(), cancel: CancellationToken::new() };
        soon(self.ws().call(call)).await
    }

    /// A new link of the channel: what the owner is told of it, and its address.
    pub async fn link(&self, input: Value) -> (Value, String) {
        let made = self.owner("createGuestLink", json!([self.channel, input])).await.unwrap();
        (made.at("link").clone(), made.text("url").unwrap().to_owned())
    }

    pub async fn links(&self) -> Vec<Value> {
        self.owner("guestLinks", json!([self.channel])).await.unwrap().list("links").to_vec()
    }

    pub fn enter(&self, url: &str, more: Value) -> std::result::Result<Value, &'static str> {
        let [link, secret, ..] = parts(url);
        let mut asked = json!({"linkId": link, "hash": secret_hash(&secret)});
        for (key, value) in more.as_object().into_iter().flatten() {
            asked.as_object_mut().unwrap().insert(key.clone(), value.clone());
        }
        code(self.guests.enter(self.ws(), &asked))
    }

    /// Who a new guest of this link is.
    pub fn visit(&self, url: &str, name: &str) -> Value {
        self.enter(url, json!({"name": name})).unwrap().at("who").clone()
    }

    /// One request of a guest's.
    pub async fn guest(&self, who: &Value, op: &str, args: Value) -> std::result::Result<Value, &'static str> {
        code(soon(self.guests.call(self.ws(), who, op, &args)).await)
    }

    /// The view a guest is sent now.
    pub async fn view(&self, who: &Value) -> Value {
        self.guest(who, "view", json!({})).await.unwrap().at("view").clone()
    }

    pub async fn quiet(&self) {
        self.host.quiet().await;
    }

    pub fn chat(&self, id: &str) -> Chat {
        self.ws().read().chat(id).unwrap().clone()
    }

    /// The channel's messages as they are kept.
    pub fn said(&self) -> Vec<Value> {
        self.chat(&self.channel).messages.iter().map(|message| serde_json::to_value(message).unwrap()).collect()
    }

    /// Puts messages in a chat as they are.
    pub fn put(&self, chat: &str, messages: Value) {
        let mut state = self.ws().write();
        let chat = state.chat_mut(chat).unwrap();
        for message in messages.as_array().unwrap() {
            chat.messages.push(serde_json::from_value(message.clone()).unwrap());
        }
    }

    /// Answers the one open card, as the owner does at this computer.
    pub fn respond(&self, id: &str, answer: Value, person: &str) -> Result<Value> {
        let by = Responder { person: person.into(), device: None, local: person == "owner", human: true };
        self.ws().asks.respond(self.ws(), id, answer, &by)
    }
}
