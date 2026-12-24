//! Notifications: what the push service and the computer's own notifier read of the workspace.
//!
//! Follows the options that `LinkHost` gives `Push` in desktop/desktop/link/server.mjs, and the
//! notifier's in desktop/desktop/runtime.mjs.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Json, JsonMut, Map, Value, json, now_ms};
use bk_core::Workspace;
use bk_relay::{
    net::{Answer, Call, Net, Reply, Unreached},
    notify::Desk,
    push::{Attention, DEFAULT_RELAY_URL, Push, PushHost},
};
use bk_state::{Chat, Doc, Docs, Run, State};
use bk_team::{authorize::member_in_chat, notify_targets::Routing, relay_key::RelayKey};

use super::{Around, devices::kept};

/// The runs the watcher looks at.
const RUNS: usize = 300;
/// A run that ended this long ago is on no card any more.
const OVER_MS: i64 = 40 * 60_000;
/// How much of the end of a chat is read for a reply.
const TAIL: usize = 60;

pub type Pushes = bk_relay::push::service::PushService<Phones>;
pub type Notices = bk_relay::feature::Link<Phones, OwnDesk>;

/// The phones that are told, and what they are told of.
pub struct Phones(pub Arc<Around>);

impl Phones {
    pub fn push(around: &Arc<Around>) -> Push<Self> {
        Push::new(Self(around.clone()))
    }
}

/// What a card or a notification can be about: the last runs, and the chats they are in.
fn shown(ws: &Arc<Workspace>, state: &State, open: &HashSet<String>) -> Value {
    let now = now_ms();
    let mut out: Map = Map::new();
    for name in ["requests", "reminders", "mentions", "homeWidgets", "streams", "intents", "thinking", "channels"] {
        if let Some(field) = ws.registry().shown().iter().find(|field| field.name == name) {
            out.put(name, (field.make)(ws, state));
        }
    }
    let mut wanted: HashSet<&str> = open.iter().map(String::as_str).collect();
    let mut runs: Vec<Value> = Vec::new();
    // The newest runs are the last ones. A card that is still up needs the last run of its chat too.
    let mut missing = open.clone();
    for (at, run) in state.runs().iter().enumerate() {
        let last_of_open = missing.remove(&run.chat_id);
        if at >= RUNS && !last_of_open {
            if missing.is_empty() {
                break;
            }
            continue;
        }
        let ended = run.extra.whole("finished").unwrap_or(run.time);
        if run.is_working() || now - ended < OVER_MS {
            wanted.insert(&run.chat_id);
        }
        runs.push(run_shown(run));
    }
    let of_requests: Vec<String> = ["requests", "reminders", "mentions"]
        .iter()
        .flat_map(|name| out.at(name).as_array().into_iter().flatten().filter_map(|one| one.text("chatId")).map(str::to_owned))
        .collect();
    wanted.extend(of_requests.iter().map(String::as_str));
    let chats: Vec<Value> = state.chats().iter().filter(|chat| wanted.contains(&*chat.id)).map(chat_shown).collect();
    out.put("runs", runs);
    out.put("chats", chats);
    out.put("bots", state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect::<Vec<_>>());
    out.put("tasks", state.docs(Docs::Tasks).to_vec());
    out.put("projects", state.docs(Docs::Projects).to_vec());
    out.put("board", state.key("board").clone());
    out.put("settings", state.settings().clone());
    out.put("active", ws.active.all().into_iter().map(|turn| Value::from(&*turn.chat_id)).collect::<Vec<_>>());
    Value::Object(out)
}

fn run_shown(run: &Run) -> Value {
    let mut shown = run.to_map();
    // What a run did is read only while it works.
    if run.is_working() {
        shown.put("steps", run.steps.iter().map(|step| Value::Object(step.to_map())).collect::<Vec<_>>());
    }
    Value::Object(shown)
}

/// A chat with the end of what was said in it.
fn chat_shown(chat: &Chat) -> Value {
    let mut shown = chat.to_map();
    let tail = chat.messages.since(chat.messages.len().saturating_sub(TAIL));
    shown.put("messages", tail.map(|message| Value::Object(message.to_map())).collect::<Vec<_>>());
    Value::Object(shown)
}

impl PushHost for Phones {
    fn devices(&self) -> Vec<Value> {
        self.0.link().map(|link| link.store.read(|data| data.devices.iter().cloned().map(Value::Object).collect())).unwrap_or_default()
    }

    fn push(&self, device: &str) -> Option<Value> {
        self.0.link()?.store.push(device)
    }

    fn tells(&self) -> bool {
        self.0.link().is_some_and(|link| link.store.read(|data| !data.push.is_empty()))
    }

    fn set_push(&self, device: &str, record: Option<Value>) -> bool {
        self.0.link().is_some_and(|link| kept("a phone's notifications", link.store.set_push(device, record)))
    }

    fn relay_key(&self) -> RelayKey {
        self.0.link().map_or_else(|| RelayKey { public_key: String::new(), private_key: String::new() }, |link| link.store.relay_key())
    }

    fn team(&self) -> Value {
        self.0.link().map(|link| link.team_value()).unwrap_or_default()
    }

    // Looks an earlier version kept in the Link's own file, for bots that have none of their own.
    fn looks(&self) -> Value {
        self.0.link().map(|link| link.store.read(|data| data.looks.clone())).unwrap_or_else(|| json!({}))
    }

    fn name(&self) -> String {
        self.0.link().map(|link| link.store.name()).unwrap_or_default()
    }

    fn server_id(&self) -> Option<String> {
        self.0.link().map(|link| link.store.read(|data| data.server_id.clone()))
    }

    /// The key only this computer and that phone have.
    fn device_key(&self, device: &str) -> Option<Vec<u8>> {
        self.0.gate()?.device_key(device).map(|key| key.to_vec())
    }

    fn relay_url(&self) -> String {
        self.0.link().map_or_else(|| DEFAULT_RELAY_URL.to_owned(), |link| link.relay_url())
    }

    fn relay_enabled(&self) -> bool {
        self.0.link().is_some_and(|link| link.relay_settings().is_some())
    }

    fn snapshot(&self) -> Value {
        let (Some(ws), Some(link)) = (self.0.ws(), self.0.link()) else { return json!({}) };
        // The chats that have a card on somebody's phone.
        let open: HashSet<String> = link.store.read(|data| {
            let records = data.push.values().flat_map(|record| record.at("activities").as_object().into_iter().flat_map(Map::keys));
            records.cloned().collect()
        });
        let state = ws.read();
        shown(&ws, &state, &open)
    }

    /// Where the person is looking: the app's own window, or another computer of theirs that uses
    /// this one and says its window is in front.
    fn attention(&self) -> Option<Attention> {
        let ws = self.0.ws()?;
        let focused = ws.host.window_focused();
        Some(Attention { focused, chat_id: focused.then(|| ws.host.window_viewing()).flatten() })
    }

    fn people(&self, chat: &Value, person: &str) -> Option<bool> {
        self.0.link().map(|link| member_in_chat(&link.store.team(), chat, person))
    }

    fn changed(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
        }
    }

    fn log(&self, line: &str) {
        tracing::info!("{line}");
    }
}

/// The computer's own notifications: they are its owner's.
pub struct OwnDesk(pub Arc<Around>);

impl Desk for OwnDesk {
    fn state(&self) -> Value {
        let Some(ws) = self.0.ws() else { return json!({}) };
        let state = ws.read();
        let mut out = Map::new();
        out.put("settings", state.settings().clone());
        out.put("bots", state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect::<Vec<_>>());
        out.put("tasks", state.docs(Docs::Tasks).to_vec());
        out.put("board", state.key("board").clone());
        Value::Object(out)
    }

    fn focused(&self) -> bool {
        self.0.ws().is_some_and(|ws| ws.host.window_focused())
    }

    fn notifies_owner(&self, chat: &str) -> bool {
        self.0.link().is_none_or(|link| link.notifies_owner(chat))
    }

    fn proactive_eligible(&self, person: &str, bot: &Value) -> bool {
        match (self.0.ws(), self.0.proactive()) {
            (Some(ws), Some(proactive)) => proactive.eligible(&ws, person, bot.as_str().unwrap_or_default()),
            _ => true,
        }
    }

    fn routine_targets(&self, chat: &Value, run: &Value) -> Option<Routing> {
        self.0.routing(chat, run)
    }

    fn chat(&self, chat: &str) -> Option<Value> {
        self.0.ws()?.read().chat(chat).map(chat_shown)
    }

    fn run(&self, run: &str) -> Option<Value> {
        self.0.ws()?.read().run(run).map(run_shown)
    }

    fn supported(&self) -> bool {
        self.0.ws().is_some_and(|ws| ws.host.can_notify())
    }

    fn show(&self, notification: Value) -> bool {
        self.0.ws().is_some_and(|ws| ws.host.notify(notification))
    }

    fn log(&self, line: &str) {
        tracing::info!("{line}");
    }
}

/// What a trial run has instead of the network: nothing of it reaches the public relay.
pub struct Trial(pub Arc<dyn Net>);

impl Net for Trial {
    fn send(&self, call: Call) -> Reply<'_> {
        let host = |url: &str| url::Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_owned));
        if host(&call.url) == host(DEFAULT_RELAY_URL) {
            return Box::pin(async { Err::<Answer, _>(Unreached) });
        }
        self.0.send(call)
    }
}
