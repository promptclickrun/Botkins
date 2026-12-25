//! The memory code on the running host: the state it holds for a moment as a [`Ground`], and the effects it asks for, kept until the
//! state is let go.
//!
//! The index of memory is a table of the workspace's database. The database lock is the one that comes after the state's (the store
//! takes it while it saves a change), so the index may be used while the state is held. The neighbours may not: they often need the
//! state themselves, so [`Effects`] only records what they are asked and [`Effects::replay`] does it once the state is let go.

use std::path::Path;

use bk_base::Value;
use bk_core::{Workspace, people::ChatPeople};
use bk_state::{Bot, Chat, List, Run, State};
use parking_lot::Mutex;

use crate::{
    files::{Failure, migrated_marker_path},
    ground::{Alone, Ground, Index, Neighbours},
    memory::Memory,
    sqlite::StoreIndex,
};

/// The workspace and the state a call holds, as memory sees them.
pub struct Live<'a> {
    ws: &'a Workspace,
    state: &'a State,
    index: StoreIndex<'a>,
}

impl<'a> Live<'a> {
    /// Memory's view of a state that is held.
    pub fn new(ws: &'a Workspace, state: &'a State) -> Self {
        Self { ws, state, index: StoreIndex(ws.store()) }
    }
}

impl Ground for Live<'_> {
    fn dir(&self) -> &Path {
        self.ws.dir()
    }

    fn chat(&self, id: &str) -> Option<&Chat> {
        self.state.chat(id)
    }

    fn chats(&self) -> &List<Chat> {
        self.state.chats()
    }

    fn run(&self, id: &str) -> Option<&Run> {
        self.state.run(id)
    }

    fn bot(&self, id: &str) -> Option<&Bot> {
        self.state.bot(id)
    }

    fn bots(&self) -> &[Bot] {
        self.state.bots()
    }

    fn settings(&self) -> &Value {
        self.state.settings()
    }

    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople> {
        Some(self.ws.people(self.state).of(chat))
    }

    fn index(&self) -> Option<&dyn Index> {
        Some(&self.index)
    }
}

/// Brings what an earlier version left of a bot's memory into the tiered store, the first time somebody looks through it. That reads and
/// writes the files of all memories, so nobody else has the state meanwhile: two at once would both bring it over, and a memory that is
/// erased at that moment would be back.
#[track_caller]
pub fn bring_over(ws: &Workspace, bot_id: &str) -> Result<(), Failure> {
    if migrated_marker_path(ws.dir(), bot_id).is_ok_and(|marker| marker.exists()) {
        return Ok(());
    }
    let state = ws.write();
    let live = Live::new(ws, &state);
    let memory = Memory::new(&live, &Alone);
    memory.check_bot(bot_id)?;
    memory.ensure_migrated(bot_id)
}

/// What the views of bots need of the state: the bots and the settings, copied, so that the state can be let go while the views are made.
/// It has no chats, so it is no ground for a guard that looks up a source.
pub struct Kept {
    dir: std::path::PathBuf,
    bots: Vec<Bot>,
    settings: Value,
    none: List<Chat>,
}

impl Kept {
    pub fn new(ws: &Workspace) -> Self {
        let state = ws.read();
        Self { dir: ws.dir().to_owned(), bots: state.bots().to_vec(), settings: state.settings().clone(), none: List::default() }
    }
}

impl Ground for Kept {
    fn dir(&self) -> &Path {
        &self.dir
    }

    fn chat(&self, _id: &str) -> Option<&Chat> {
        None
    }

    fn chats(&self) -> &List<Chat> {
        &self.none
    }

    fn run(&self, _id: &str) -> Option<&Run> {
        None
    }

    fn bot(&self, id: &str) -> Option<&Bot> {
        self.bots.iter().find(|bot| bot.id == id)
    }

    fn bots(&self) -> &[Bot] {
        &self.bots
    }

    fn settings(&self) -> &Value {
        &self.settings
    }

    fn chat_people(&self, _chat: &Chat) -> Option<ChatPeople> {
        None
    }
}

/// One thing memory asked of its neighbours.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    ReleaseBotSessions { bot_id: String, busy: bool },
    StaleForBot(String),
    StaleAll,
    StaleForBots(Vec<String>),
    ScheduleVoiceContext(String),
    RemoveVoiceContext(String),
    Changed,
    RebuildPeopleDerived(Vec<String>),
}

/// The neighbours of a call that holds the state: it keeps what it is asked, and passes on the questions that have an answer.
pub struct Effects<'a> {
    asked: Mutex<Vec<Effect>>,
    to: &'a dyn Neighbours,
}

impl<'a> Effects<'a> {
    /// A collector in front of these neighbours.
    pub fn new(to: &'a dyn Neighbours) -> Self {
        Self { asked: Mutex::new(Vec::new()), to }
    }

    fn ask(&self, effect: Effect) {
        let mut asked = self.asked.lock();
        if !asked.contains(&effect) {
            asked.push(effect);
        }
    }

    /// What was asked so far, in order and without repeats.
    pub fn asked(&self) -> Vec<Effect> {
        self.asked.lock().clone()
    }

    /// Asks the neighbours for all of it. Call it with no state held.
    pub fn replay(&self) {
        let asked = std::mem::take(&mut *self.asked.lock());
        for effect in asked {
            match effect {
                Effect::ReleaseBotSessions { bot_id, busy } => self.to.release_bot_sessions(&bot_id, busy),
                Effect::StaleForBot(bot_id) => self.to.stale_for_bot(&bot_id),
                Effect::StaleAll => self.to.stale_all(),
                Effect::StaleForBots(bot_ids) => self.to.stale_for_bots(&bot_ids),
                Effect::ScheduleVoiceContext(bot_id) => self.to.schedule_voice_context(&bot_id),
                Effect::RemoveVoiceContext(bot_id) => self.to.remove_voice_context(&bot_id),
                Effect::Changed => self.to.changed(),
                Effect::RebuildPeopleDerived(bot_ids) => self.to.rebuild_people_derived(&bot_ids),
            }
        }
    }
}

impl Neighbours for Effects<'_> {
    fn release_bot_sessions(&self, bot_id: &str, busy: bool) {
        self.ask(Effect::ReleaseBotSessions { bot_id: bot_id.to_owned(), busy });
    }

    fn stale_for_bot(&self, bot_id: &str) {
        self.ask(Effect::StaleForBot(bot_id.to_owned()));
    }

    fn stale_all(&self) {
        self.ask(Effect::StaleAll);
    }

    fn stale_for_bots(&self, bot_ids: &[String]) {
        self.ask(Effect::StaleForBots(bot_ids.to_vec()));
    }

    fn schedule_voice_context(&self, bot_id: &str) {
        self.ask(Effect::ScheduleVoiceContext(bot_id.to_owned()));
    }

    fn remove_voice_context(&self, bot_id: &str) {
        self.ask(Effect::RemoveVoiceContext(bot_id.to_owned()));
    }

    fn changed(&self) {
        self.ask(Effect::Changed);
    }

    fn rebuild_people_derived(&self, bot_ids: &[String]) {
        self.ask(Effect::RebuildPeopleDerived(bot_ids.to_vec()));
    }

    fn learn_proactive_rule(&self, bot_id: &str, rule: &str, topic: &str) -> Result<Value, String> {
        self.to.learn_proactive_rule(bot_id, rule, topic)
    }

    fn proactive_traces(&self, bot_id: &str, args: &Value) -> Vec<Value> {
        self.to.proactive_traces(bot_id, args)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ground::Alone;

    #[derive(Default)]
    struct Seen(Mutex<Vec<String>>);

    impl Neighbours for Seen {
        fn stale_for_bot(&self, bot_id: &str) {
            self.0.lock().push(format!("stale {bot_id}"));
        }
        fn changed(&self) {
            self.0.lock().push("changed".to_owned());
        }
    }

    #[test]
    fn effects_wait_for_the_replay_and_do_not_repeat() {
        let seen = Seen::default();
        let effects = Effects::new(&seen);
        effects.stale_for_bot("a");
        effects.changed();
        effects.stale_for_bot("a");
        assert!(seen.0.lock().is_empty());
        effects.replay();
        assert_eq!(*seen.0.lock(), vec!["stale a".to_owned(), "changed".to_owned()]);
        effects.replay();
        assert_eq!(seen.0.lock().len(), 2);
    }

    #[test]
    fn answers_are_not_kept() {
        let effects = Effects::new(&Alone);
        assert!(effects.learn_proactive_rule("a", "b", "c").is_err());
        assert!(effects.asked().is_empty());
    }
}
