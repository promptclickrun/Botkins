//! Botkins' turns.
//!
//! A message is sent, or waits while its chat works. It becomes a run, which is a bot's turn on the
//! model: a session is opened with everything the bot has and may do, the message goes to it, and
//! what comes back is written to the chat as it comes. When the turn ends, however it ends, the run
//! says so, whatever the turn asked or started is put away, and the next message goes.
//!
//! Follows the turn's half of desktop/desktop/workspace.mjs.

mod background;
mod calls;
mod channels;
mod chats;
mod commands;
mod compact;
mod costs;
mod cut_off;
mod directives;
mod events;
mod failures;
mod files;
mod goals;
mod group;
mod harness;
mod holder;
mod isolated;
mod jobs;
mod live;
mod menu;
mod models;
pub mod options;
mod outcomes;
mod owner;
mod plans;
mod prompts;
mod reaction;
mod reactions;
mod recovery;
mod send;
mod session;
mod shown;
mod start;
mod steer;
mod stop;
mod texts;
mod turn;
mod voice;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
};

use bk_base::{Map, Result, Value, now_ms};
use bk_core::{Ask, BoxFuture, Engine, Reply, Sent, Served, Workspace};
use bk_models::{
    cache_windows::CacheWindowTracker,
    failover::{HealthRules, ModelHealth, ModelHolds},
};
use bk_state::{Chat, State};
use bk_talk::session_prompts::SessionPrompts;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

pub use calls::install;
pub use chats::new_chat;
pub use commands::{Pairing, clear_approvals};
pub use events::ADDED;
pub use harness::{Answering, Failure, Harness, Then};
pub use live::{Compaction, Emote};
pub use models::Switches;
pub use plans::leave_plan;
pub use prompts::SAID;
pub use send::{Inside, PRIVATE_RUN_FIELDS};
pub use shown::{Beside, intent_of, is_shown, ready_to_show, step_detail};
pub use voice::Line;

/// The turns of a workspace.
pub struct TurnEngine {
    me: Weak<Self>,
    harness: Arc<dyn Harness>,
    /// The sessions that turns have open, by their ids.
    open: Mutex<HashMap<String, Arc<harness::Open>>>,
    /// The commands that run in the background.
    jobs: jobs::Jobs,
    /// Told when a session is opened.
    opened: tokio::sync::Notify,
    /// What each session was told when it began.
    prompts: Mutex<SessionPrompts>,
    /// Models that can't be asked for a while, and how the others do.
    holds: Mutex<ModelHolds>,
    health: Mutex<ModelHealth>,
    /// The plans and the models they offer.
    offers: Mutex<models::Offers>,
    caches: Mutex<CacheWindowTracker<costs::CacheTable>>,
    menus: menu::Menus,
    /// What came with the messages that wait, beside what is kept of them.
    held: Mutex<HashMap<String, Inside>>,
    /// Where the writer of a turn's message is, for as long as the turn runs.
    locations: Mutex<HashMap<String, Value>>,
    /// The owner's time zone as their device last said it.
    zone: Mutex<Option<String>>,
    mentioned: live::Mentioned,
    emotes: Mutex<HashMap<String, Emote>>,
    compactions: Mutex<HashMap<String, Compaction>>,
    /// Chats whose goal is being changed.
    changing_goals: Mutex<HashSet<String>>,
    /// The checklist each session was handed last: its id, and the rows.
    handed_todos: Mutex<HashMap<String, (String, String)>>,
    /// Chats whose reactions wait a moment for more.
    reacting: Mutex<HashMap<String, CancellationToken>>,
    /// How many turns each bot had for reactions today.
    reaction_turns: Mutex<HashMap<String, (String, u32)>>,
    /// When a chat was last got ready ahead of its next message.
    warmed: Mutex<HashMap<String, i64>>,
    /// Tool calls that are being answered, and what waits for the answer to be sent.
    answering: Mutex<HashMap<String, (u64, Vec<harness::Then>)>>,
    /// One at a time in each chat: a turn, a compaction, a question on the side.
    locks: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    /// Counts what is shown for a moment, so an old timer never takes a newer one away.
    shown: std::sync::atomic::AtomicU64,
    /// While set, the chats asked to go on before the turns a restart cut off were taken up again.
    /// What a start goes on with, until every feature is there.
    held_back: Mutex<Option<crate::cut_off::HeldBack>>,
    /// The routine runs that this start found cut off for good, `(chat, run)`, until they are told as ended.
    ended_unseen: Mutex<Vec<(String, String)>>,
}

impl TurnEngine {
    /// The turns of a workspace, which run on this harness. Put it in with [`Workspace::put_engine`]
    /// and [`Workspace::add_feature`].
    pub fn new(ws: &Arc<Workspace>, harness: Arc<dyn Harness>) -> Arc<Self> {
        let now = now_ms();
        let notices = ws.notices.clone();
        let held_changed: Box<dyn Fn() + Send + Sync> = Box::new(move || notices.mark("modelHolds"));
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            harness,
            open: Mutex::default(),
            jobs: jobs::Jobs::default(),
            opened: tokio::sync::Notify::new(),
            prompts: Mutex::new(SessionPrompts::new(Some(ws.dir().join("session-prompts")))),
            holds: Mutex::new(ModelHolds::open(Some(&ws.dir().join("model-holds.json")), now, Some(held_changed))),
            health: Mutex::new(ModelHealth::new(HealthRules::default())),
            offers: Mutex::default(),
            caches: Mutex::new(CacheWindowTracker::new(costs::CacheTable::new(ws.store()), |line| tracing::info!("{line}"))),
            menus: menu::Menus::default(),
            held: Mutex::default(),
            locations: Mutex::default(),
            zone: Mutex::default(),
            mentioned: live::Mentioned::default(),
            emotes: Mutex::default(),
            compactions: Mutex::default(),
            changing_goals: Mutex::default(),
            handed_todos: Mutex::default(),
            reacting: Mutex::default(),
            reaction_turns: Mutex::default(),
            warmed: Mutex::default(),
            answering: Mutex::default(),
            locks: Mutex::default(),
            shown: std::sync::atomic::AtomicU64::new(0),
            held_back: Mutex::default(),
            ended_unseen: Mutex::default(),
        })
    }

    /// What each session was told. Work on it reads and writes files, sometimes all of them, so nobody asks for it with the state
    /// held: everyone would wait for that.
    #[track_caller]
    pub(crate) fn records(&self) -> parking_lot::MutexGuard<'_, SessionPrompts> {
        debug_assert!(!bk_state::Store::is_held(), "what a session was told is a file: let the state go first");
        self.prompts.lock()
    }

    pub(crate) fn me(&self) -> Arc<Self> {
        self.me.upgrade().expect("it is called through its own Arc")
    }

    /// The lock of a chat's session. Whoever opens one, or parks one, has it.
    pub(crate) fn lock_of(&self, chat: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock();
        if let Some(lock) = locks.get(chat).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(chat.to_owned(), Arc::downgrade(&lock));
        lock
    }

    /// The owner's own time zone, when a device of theirs said it.
    pub fn owner_zone(&self) -> Option<String> {
        self.zone.lock().clone()
    }

    /// Where the writer of this turn's message is.
    pub fn location(&self, run: &str) -> Option<Value> {
        self.locations.lock().get(run).cloned()
    }

    /// Who was named with "@" in the last minutes, for a device that comes back.
    pub fn recent_mentions(&self) -> Vec<Value> {
        self.mentioned.recent(now_ms())
    }

    /// Writes a line of a live conversation in its chat.
    pub fn record_voice(&self, ws: &Workspace, chat: &str, line: &Line) -> Result<bool> {
        let mut state = ws.write();
        bk_core::rules::chat(&state, chat)?;
        match state.chat_mut(chat) {
            Some(chat) => voice::record_line(chat, line),
            None => Ok(false),
        }
    }
}

impl Engine for TurnEngine {
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.me().submit_with(ws, chat, text, options, Inside::default())
    }

    fn submit_from_owner(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.me().submit_with(ws, chat, text, options, Inside { channel_owner: true, ..Inside::default() })
    }

    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.me().send_with(ws, chat, text, options, Inside::default())
    }

    fn tell(&self, ws: &Arc<Workspace>, chat: &str, prompt: &str, options: Map) -> Result<Sent> {
        self.me().tell_bot(ws, chat, prompt, &options)
    }

    fn tell_if(&self, ws: &Arc<Workspace>, chat: &str, prompt: &str, options: Map, take: &mut dyn FnMut(&mut State) -> bool) -> Result<Sent> {
        self.me().tell_bot_if(ws, chat, prompt, &options, take)
    }

    fn answer_detached(&self, ws: &Arc<Workspace>, view: &Value, text: &str, person: &str) -> Result<()> {
        self.me().answer_later(ws, view, text, person)
    }

    fn drain(&self, ws: &Arc<Workspace>, chat: &str) {
        self.me().drain_now(ws, chat);
    }

    fn stop(&self, ws: &Arc<Workspace>, chat: &str, options: Map) -> BoxFuture<Result<()>> {
        let (engine, ws, chat) = (self.me(), ws.clone(), chat.to_owned());
        Box::pin(async move { engine.stop_chat(&ws, &chat, &options).await })
    }

    fn corrects_display(&self, ws: &Arc<Workspace>, turn: &Arc<bk_core::Turn>, how: Option<bk_core::Corrects>) {
        self.set_display(ws, turn, how);
    }

    fn steer_update(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> BoxFuture<Value> {
        let (engine, ws, chat, text) = (self.me(), ws.clone(), chat.to_owned(), text.to_owned());
        Box::pin(async move { engine.steer_live(&ws, &chat, &text, &options, &|| true).await })
    }

    fn steer_update_if(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map, allowed: Arc<dyn Fn() -> bool + Send + Sync>) -> BoxFuture<Value> {
        let (engine, ws, chat, text) = (self.me(), ws.clone(), chat.to_owned(), text.to_owned());
        Box::pin(async move { engine.steer_live(&ws, &chat, &text, &options, &*allowed).await })
    }

    fn is_compacting(&self, chat: &str) -> bool {
        TurnEngine::is_compacting(self, chat)
    }

    fn prepare_project(&self, ws: &Arc<Workspace>, chat: &str) {
        self.me().warm_project(ws, chat);
    }

    fn effective_model(&self, ws: &Workspace, state: &State, chat: &Chat) -> Value {
        TurnEngine::effective_model(self, ws, state, chat)
    }

    fn on_hold(&self, choice: &Value) -> bool {
        self.held(choice).is_some()
    }

    fn models(&self, ws: &Arc<Workspace>, options: Map) -> BoxFuture<Result<Vec<Value>>> {
        let (engine, _ws) = (self.me(), ws.clone());
        Box::pin(async move { engine.models(&options).await })
    }

    fn ask(&self, ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<Reply>> {
        let (engine, ws) = (self.me(), ws.clone());
        Box::pin(async move { engine.ask_model(&ws, ask).await })
    }

    fn served(&self, ws: &Arc<Workspace>, choice: Value) -> BoxFuture<Result<Served>> {
        let (engine, ws) = (self.me(), ws.clone());
        Box::pin(async move { engine.served(&ws, choice).await })
    }
}
