//! The turns under way.

use std::{
    collections::BTreeMap,
    ops::{Deref, DerefMut},
    sync::{Arc, Weak},
};

use bk_base::{Json, Map, Result, Value};
use bk_state::{Chat, Inner, Message, Run, State};
use bk_talk::Live;
use parking_lot::{Mutex, MutexGuard, RwLock};
use tokio_util::sync::CancellationToken;

use crate::{Workspace, people::Sender, registry::BoxFuture, services::Services};

/// Adds a message to a reply under way. True when the model will read it.
pub type Steer = Arc<dyn Fn(Value) -> BoxFuture<Result<bool>> + Send + Sync>;
/// Does again what a group of requests was for, after a restart.
pub type Restore = Arc<dyn Fn(Value) -> BoxFuture<Result<Value>> + Send + Sync>;

/// A bot at work on a message.
///
/// A busy chat has one. Teammates, subagents and quiet background work have one of their own each,
/// which no chat shows as its reply.
pub struct Turn {
    ws: Weak<Workspace>,
    pub chat_id: String,
    pub run_id: String,
    /// The bot that was asked. In a group chat the one who speaks is [`Live::speaker`].
    pub bot_id: String,
    /// Ends when the turn is stopped.
    pub cancel: CancellationToken,
    /// Who the message is from.
    pub sender: Sender,
    /// It goes on with a turn that a restart cut off.
    pub recovering: bool,
    /// Set for the turn of a teammate, a subagent or a background job: its own id.
    pub child_id: Option<String>,
    /// The chat as this turn has it, when that isn't the chat itself.
    view: RwLock<Option<Arc<Chat>>>,
    /// The run of a turn that is not in the workspace's list of runs.
    pub own_run: Option<Mutex<Run>>,
    /// What features keep with the turn, by type.
    pub parts: Services,
    /// Held while a tool event is cleaned of secrets and written into the turn's run, which can take long: the turn's
    /// events are written one at a time, and its end waits for the one under way. Taken before the state.
    pub recording: Mutex<()>,
    state: Mutex<TurnState>,
    /// [`Live::speaker`] as it was last let go of, for who asks while the state is held.
    speaker: RwLock<Option<String>>,
}

/// What changes while a turn runs.
#[derive(Default)]
pub struct TurnState {
    /// The reply as far as it is written, and what the model thinks.
    pub live: Live,
    /// What it is doing, in a few words.
    pub intent: String,
    pub stopped: bool,
    /// The reply is written, and what follows it runs.
    pub finishing: bool,
    pub ended: bool,
    /// It waits for a place, because of the person's own limit.
    pub waiting: bool,
    /// How a message is added to it now, when that is possible.
    pub steer: Option<Steer>,
    /// The waiting message that is being added.
    pub delivering: Option<String>,
    pub restore: Option<Restore>,
    /// Anything else, as JSON.
    pub more: Map,
}

/// A turn's [`TurnState`], held.
pub struct TurnHeld<'a> {
    state: MutexGuard<'a, TurnState>,
    speaker: &'a RwLock<Option<String>>,
    _inner: Inner,
}

impl Drop for TurnHeld<'_> {
    fn drop(&mut self) {
        let now = &self.state.live.speaker;
        if *self.speaker.read() != *now {
            self.speaker.write().clone_from(now);
        }
    }
}

impl Deref for TurnHeld<'_> {
    type Target = TurnState;
    fn deref(&self) -> &TurnState {
        &self.state
    }
}

impl DerefMut for TurnHeld<'_> {
    fn deref_mut(&mut self) -> &mut TurnState {
        &mut self.state
    }
}

/// How a turn begins.
#[derive(Clone, Debug, Default)]
pub struct Begin {
    pub chat_id: String,
    pub run_id: String,
    pub bot_id: String,
    pub sender: Sender,
    pub recovering: bool,
    pub child_id: Option<String>,
    pub view: Option<Chat>,
    pub own_run: Option<Run>,
    /// Ends the turn too. The host's own when there is none.
    pub cancel: Option<CancellationToken>,
}

impl Turn {
    pub fn new(ws: &Arc<Workspace>, begin: Begin) -> Arc<Self> {
        let Begin { chat_id, run_id, bot_id, sender, recovering, child_id, view, own_run, cancel } = begin;
        Arc::new(Self {
            ws: Arc::downgrade(ws),
            chat_id,
            run_id,
            bot_id,
            cancel: cancel.map_or_else(|| ws.closing().child_token(), |cancel| cancel.child_token()),
            sender,
            recovering,
            child_id,
            view: RwLock::new(view.map(Arc::new)),
            own_run: own_run.map(Mutex::new),
            parts: Services::default(),
            recording: Mutex::default(),
            state: Mutex::default(),
            speaker: RwLock::default(),
        })
    }

    /// What changes while the turn runs, for a moment. Who also needs the workspace's state asks for
    /// that first: the other way round is a panic, and so is asking for this twice.
    #[track_caller]
    pub fn state(&self) -> TurnHeld<'_> {
        let inner = Inner::new();
        TurnHeld { state: self.state.lock(), speaker: &self.speaker, _inner: inner }
    }

    pub fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    /// Whether it can still do anything.
    pub fn is_live(&self) -> bool {
        let state = self.state();
        !state.stopped && !state.ended
    }

    /// The bot that speaks now. Asked wherever a tool acts, so it needs no lock that may be held there.
    pub fn speaking(&self) -> String {
        self.speaker.read().clone().unwrap_or_else(|| self.bot_id.clone())
    }

    /// The chat as this turn has it, when that isn't the chat itself: a group member's or a
    /// teammate's view of it, or the disposable chat of a background job. It has no messages of the
    /// real chat's: look those up there.
    pub fn view(&self) -> Option<Arc<Chat>> {
        self.view.read().clone()
    }

    /// The turn goes on for another bot of the group, or for the chat itself.
    pub fn set_view(&self, view: Option<Chat>) {
        *self.view.write() = view.map(Arc::new);
    }

    /// The bot whose request a card is.
    pub(crate) fn asking_bot(&self) -> String {
        match self.view() {
            Some(view) => view.bot_id.clone(),
            None => self.speaking(),
        }
    }

    /// Whether another of the owner's computers sent the work.
    pub fn is_dispatched(&self) -> bool {
        let dispatched = |chat: &Chat| chat.extra.truthy("hostDispatch");
        match (self.view(), self.workspace()) {
            (Some(view), _) => dispatched(&view),
            (None, Some(ws)) => ws.read().chat(&self.chat_id).is_some_and(dispatched),
            (None, None) => false,
        }
    }

    /// The chat as this turn has it (see [`Turn::view`]). An empty one when the chat is gone.
    pub fn see<T>(&self, state: &State, look: impl FnOnce(&Chat) -> T) -> T {
        match self.view().as_deref().or_else(|| state.chat(&self.chat_id)) {
            Some(chat) => look(chat),
            None => look(&Chat { id: self.chat_id.clone(), bot_id: self.bot_id.clone(), ..Chat::default() }),
        }
    }

    /// [`Turn::see`], with the state asked for.
    pub fn with_chat<T>(&self, ws: &Workspace, look: impl FnOnce(&Chat) -> T) -> T {
        self.see(&ws.read(), look)
    }

    /// The run, wherever it is kept.
    pub fn run<T>(&self, state: &State, look: impl FnOnce(&Run) -> T) -> Option<T> {
        match &self.own_run {
            Some(run) => Some(look(&run.lock())),
            None => state.run(&self.run_id).map(look),
        }
    }

    pub fn change_run<T>(&self, state: &mut State, change: impl FnOnce(&mut Run) -> T) -> Option<T> {
        match &self.own_run {
            Some(run) => Some(change(&mut run.lock())),
            None => state.run_mut(&self.run_id).map(change),
        }
    }

    /// Puts what the bot wrote so far in the chat, as an update on the way.
    pub fn commit_interim(&self, ws: &Arc<Workspace>) {
        self.cut_reply(ws, bk_talk::transcript::Boundary::Progress);
    }

    pub fn cut_reply(&self, ws: &Arc<Workspace>, boundary: bk_talk::transcript::Boundary) {
        let said = self.cut_reply_in(&mut ws.write(), boundary);
        if let Some(said) = said {
            ws.tell(said);
        }
    }

    /// The same as a part of a change. Gives what to tell when the state is free again.
    pub fn commit_interim_in(&self, state: &mut State) -> Option<crate::Event> {
        self.cut_reply_in(state, bk_talk::transcript::Boundary::Progress)
    }

    fn cut_reply_in(&self, state: &mut State, boundary: bk_talk::transcript::Boundary) -> Option<crate::Event> {
        let (chat, run) = state.chat_and_run_mut(&self.chat_id, &self.run_id)?;
        let before = chat.messages.len();
        bk_talk::transcript::cut(chat, run, &mut self.state().live, boundary);
        (chat.messages.len() > before).then(|| crate::Event::Said { chat: self.chat_id.clone() })
    }

    /// Puts the last words of a reply that was cut off with the update it was cut from (`complete_interim`).
    pub fn complete_interim_in(&self, state: &mut State, index: usize, begun: &str) -> bool {
        let Some((chat, run)) = state.chat_and_run_mut(&self.chat_id, &self.run_id) else { return false };
        bk_talk::transcript::complete_interim(chat, run, &mut self.state().live, index, begun)
    }

    /// Adds a message to the chat, unless the turn shows nothing there.
    pub fn add_message(&self, ws: &Workspace, message: Message) {
        let mut state = ws.write();
        if self.run(&state, |run| run.extra.truthy("noOutput")).unwrap_or(false) {
            return;
        }
        if let Some(chat) = state.chat_mut(&self.chat_id) {
            chat.messages.push(message);
        }
    }

    /// How a group of requests goes on after a restart, when the turn's session can do that.
    pub(crate) fn restores_batches(&self) -> Option<Restore> {
        self.state().restore.clone()
    }
}

/// The turn each busy chat has.
///
/// A chat is taken and freed by who has the state to change. So of two that want it one gets it,
/// and a message, its run and the turn that answers it are there together or not at all.
#[derive(Default)]
pub struct Active(RwLock<BTreeMap<String, Arc<Turn>>>);

impl Active {
    pub fn get(&self, chat: &str) -> Option<Arc<Turn>> {
        self.0.read().get(chat).cloned()
    }

    pub fn has(&self, chat: &str) -> bool {
        self.0.read().contains_key(chat)
    }

    pub fn is_empty(&self) -> bool {
        self.0.read().is_empty()
    }

    pub fn all(&self) -> Vec<Arc<Turn>> {
        self.0.read().values().cloned().collect()
    }

    /// Whether the chat is still this turn's.
    pub fn is(&self, turn: &Arc<Turn>) -> bool {
        self.0.read().get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(held, turn))
    }

    /// Takes the chat for this turn. False when another has it.
    pub fn begin(&self, _state: &mut State, turn: &Arc<Turn>) -> bool {
        let mut active = self.0.write();
        if active.contains_key(&turn.chat_id) {
            return false;
        }
        active.insert(turn.chat_id.clone(), turn.clone());
        true
    }

    /// Hands the chat from one attempt at a run to the next. False when it isn't the first one's.
    pub fn hand_on(&self, _state: &mut State, from: &Arc<Turn>, to: &Arc<Turn>) -> bool {
        let mut active = self.0.write();
        match active.get_mut(&from.chat_id) {
            Some(held) if Arc::ptr_eq(held, from) && from.chat_id == to.chat_id => {
                *held = to.clone();
                true
            }
            _ => false,
        }
    }

    /// Frees the chat, when it is still this turn's.
    pub fn end(&self, _state: &mut State, turn: &Arc<Turn>) -> bool {
        let mut active = self.0.write();
        let own = active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(held, turn));
        if own {
            active.remove(&turn.chat_id);
        }
        own
    }
}

/// The messages that wait in each chat for the turn under way to end. They are kept with the state,
/// under `pendingMessages`, so a restart loses none.
pub const QUEUES: &str = "pendingMessages";

/// Of a run: the commands its calls left running in the background, `[{ id, session, label, command?, agentId?, started, status,
/// finished?, detail? }]`. `id` is the call's, and the status is as a step has it. They can outlive the turn (`bk-engine`'s `jobs`).
pub const BACKGROUND_JOBS: &str = "backgroundJobs";

/// The waiting messages of a chat.
pub fn queued<'a>(state: &'a State, chat: &str) -> &'a [Value] {
    state.key(QUEUES).list(chat)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Headless, Opening};

    #[tokio::test]
    async fn the_speaking_bot_can_be_asked_while_the_turn_is_held() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let turn = Turn::new(&ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "robin".into(), ..Begin::default() });
        assert_eq!(turn.speaking(), "robin");
        turn.state().live.speaker = Some("wren".into());
        let held = turn.state();
        assert_eq!(turn.speaking(), "wren");
        drop(held);
        turn.state().live.speaker = None;
        assert_eq!(turn.speaking(), "robin");
    }
}
