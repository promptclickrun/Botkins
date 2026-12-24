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
    taken::{Tails, TakenChat, TakenRun},
};
use bk_state::{Doc, Docs, State};
use bk_team::{authorize::member_in_chat, notify_targets::Routing, relay_key::RelayKey};

use super::{Around, devices::kept};

/// The runs the watcher looks at.
const RUNS: usize = 300;
/// A run that ended this long ago is on no card any more.
const OVER_MS: i64 = 40 * 60_000;

pub type Pushes = bk_relay::push::service::PushService<Phones>;
pub type Notices = bk_relay::feature::Link<Phones, OwnDesk>;

/// The phones that are told, and what they are told of.
pub struct Phones(Arc<Around>, Tails);

impl Phones {
    pub fn push(around: &Arc<Around>) -> Push<Self> {
        Push::new(Self(around.clone(), Tails::default()))
    }
}

/// What a card or a notification can be about: the last runs, and the chats they are in. The state is
/// held for it, and everyone waits; what was said and done is read afterwards.
struct Taken {
    out: Map,
    runs: Vec<TakenRun>,
    chats: Vec<(String, TakenChat)>,
}

impl Taken {
    fn made(self, tails: &Tails) -> Value {
        let mut out = self.out;
        out.put("runs", self.runs.into_iter().map(TakenRun::made).collect::<Vec<_>>());
        out.put("chats", tails.made(self.chats));
        Value::Object(out)
    }
}

fn taken(ws: &Arc<Workspace>, state: &State, open: &HashSet<String>) -> Taken {
    let now = now_ms();
    let mut out: Map = Map::new();
    for name in ["requests", "reminders", "mentions", "homeWidgets", "streams", "intents", "thinking", "channels"] {
        if let Some(field) = ws.registry().shown().iter().find(|field| field.name == name) {
            out.put(name, (field.make)(ws, state));
        }
    }
    let mut wanted: HashSet<&str> = open.iter().map(String::as_str).collect();
    let mut runs = Vec::new();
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
        let ended = run.finished.unwrap_or(run.time);
        if run.is_working() || now - ended < OVER_MS {
            wanted.insert(&run.chat_id);
        }
        runs.push(TakenRun::of(run));
    }
    let of_requests: Vec<String> = ["requests", "reminders", "mentions"]
        .iter()
        .flat_map(|name| out.at(name).as_array().into_iter().flatten().filter_map(|one| one.text("chatId")).map(str::to_owned))
        .collect();
    wanted.extend(of_requests.iter().map(String::as_str));
    let chats = state.chats().iter().filter(|chat| wanted.contains(&*chat.id)).map(|chat| (chat.id.clone(), TakenChat::of(chat))).collect();
    out.put("bots", state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect::<Vec<_>>());
    out.put("tasks", state.docs(Docs::Tasks).to_vec());
    out.put("projects", state.docs(Docs::Projects).to_vec());
    out.put("board", state.key("board").clone());
    out.put("settings", state.settings().clone());
    out.put("active", ws.active.all().into_iter().map(|turn| Value::from(&*turn.chat_id)).collect::<Vec<_>>());
    Taken { out, runs, chats }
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
        let taken = taken(&ws, &ws.snapshot(), &open);
        taken.made(&self.1)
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
        // Every task and card is copied, and nobody waits for it.
        let state = ws.snapshot();
        let mut out = Map::new();
        out.put("settings", state.settings().clone());
        out.put("bots", state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect::<Vec<_>>());
        out.put("tasks", state.docs(Docs::Tasks).to_vec());
        out.put("board", state.key("board").clone());
        Value::Object(out)
    }

    fn bot(&self, id: &Value) -> Option<Value> {
        self.0.ws()?.read().bot(id.as_str()?).map(|bot| Value::Object(bot.to_map()))
    }

    fn board_item(&self, id: &Value) -> Option<Value> {
        self.0.ws()?.read().key("board").as_array()?.iter().find(|item| item.at("id") == id).cloned()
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
        let taken = self.0.ws()?.read().chat(chat).map(TakenChat::of);
        taken.map(TakenChat::made)
    }

    fn run(&self, run: &str) -> Option<Value> {
        let taken = self.0.ws()?.read().run(run).map(TakenRun::of);
        taken.map(TakenRun::made)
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

#[cfg(test)]
mod tests {
    use bk_core::{Headless, Opening};
    use bk_state::{Chat, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    fn workspace(dir: &std::path::Path) -> Arc<Workspace> {
        let opening = Opening { dir: dir.into(), version: "1.2.3".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        Workspace::open(opening).expect("a workspace")
    }

    fn doc<D: Doc>(value: Value) -> D {
        D::from_map(value.as_object().cloned().unwrap_or_default())
    }

    fn look(ws: &Arc<Workspace>, tails: &Tails) -> Value {
        let taken = taken(ws, &ws.read(), &HashSet::new());
        taken.made(tails)
    }

    /// A phone's card is looked at again with every step of a turn, and everyone waits while the state is held.
    #[cfg(debug_assertions)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_look_for_the_phones_reads_what_was_said_when_the_state_is_free() {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        let now = now_ms();
        {
            let mut state = ws.write();
            let mut chat: Chat = doc(json!({"id": "a", "botId": "ada", "title": "Garden", "time": now, "savedForks": {"f": {"messages": ["long"]}}}));
            for at in 0..200 {
                chat.messages.push(doc(json!({"role": "assistant", "text": format!("Said {at}"), "time": now, "runId": "done"})));
            }
            state.push_chat(chat);
            state.push_chat(doc(json!({"id": "quiet", "botId": "ada", "time": now})));
            let mut done: Run = doc(json!({"id": "done", "chatId": "a", "status": "Completed", "time": now - 1000, "finished": now, "reasoning": "long"}));
            done.steps.push(doc(json!({"id": "s", "name": "shell", "output": "long"})));
            state.add_run(done);
            let mut works: Run =
                doc(json!({"id": "works", "chatId": "a", "status": "Working", "time": now, "todos": [{"title": "Water", "status": "in_progress"}]}));
            works
                .steps
                .push(doc(json!({"id": "s", "name": "shell", "label": "Look around", "status": "Running", "started": now, "input": "long", "output": "long"})));
            state.add_run(works);
        }
        ws.store().flush().await.expect("saved");
        assert!(!ws.store().rest(&HashSet::new()), "the messages are on disk");

        let tails = Tails::default();
        let reads = || (ws.store().message_page_reads(), ws.store().message_page_reads_held());
        let before = reads();
        let first = look(&ws, &tails);
        let chats = first.list("chats");
        assert_eq!((chats.len(), chats[0].text("title"), chats[0].list("messages").len()), (1, Some("Garden"), 60));
        assert_eq!(chats[0].list("messages")[59].text("text"), Some("Said 199"));
        let after = reads();
        assert!(after.0 > before.0, "they came from disk");
        assert_eq!(after.1, before.1, "everyone waited while the messages were read");

        let run = |id: &str| first.list("runs").iter().find(|run| run.text("id") == Some(id)).expect("the turn").clone();
        assert_eq!(
            run("works").list("steps"),
            [json!({"id": "s", "name": "shell", "label": "Look around", "status": "Running", "started": now})],
            "what a step was given and what came out isn't read"
        );
        assert_eq!(run("works").list("todos").len(), 1);
        assert_eq!(run("done"), json!({"id": "done", "chatId": "a", "time": now - 1000, "status": "Completed", "finished": now}));
        assert!(!bk_base::js::stringify(&first).contains("long"), "something long was copied that nobody reads");

        // Nothing was said since: the next look reads nothing. A new message is seen all the same.
        assert_eq!(look(&ws, &tails), first);
        assert_eq!(reads(), after, "the messages were read again");
        ws.write().chat_mut("a").expect("the chat").messages.push(doc(json!({"role": "user", "text": "And now?", "time": now})));
        assert_eq!(look(&ws, &tails).list("chats")[0].list("messages")[59].text("text"), Some("And now?"));
        assert_eq!(reads().1, after.1);
    }

    /// The person is told of a turn when it ends, however long it took.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_turn_that_took_an_hour_is_told_of_when_it_ends() {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        let now = now_ms();
        {
            let mut state = ws.write();
            for (chat, ended) in [("long", now), ("yesterday", now - 24 * 60 * 60_000)] {
                state.push_chat(doc(json!({"id": chat, "botId": "ada", "time": now})));
                state.add_run(doc(json!({"id": format!("of-{chat}"), "chatId": chat, "status": "Completed", "time": ended - 60 * 60_000, "finished": ended})));
            }
        }
        let shown = look(&ws, &Tails::default());
        let chats: Vec<_> = shown.list("chats").iter().filter_map(|chat| chat.text("id")).collect();
        assert_eq!(chats, ["long"]);
    }
}
