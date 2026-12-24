//! What is known of each turn that is shown, kept in step with the state.
//!
//! A reply that grows says nothing new of the turns of other chats, and there can be thousands of
//! them. So a turn is looked at again only when it changed, and all of them only when one came or
//! went.

use std::collections::{HashMap, HashSet};

use bk_base::{Json, Value};
use bk_core::{Marks, Workspace};
use bk_engine::is_shown;
use bk_state::{Run, State};

#[derive(Clone, Debug, Default, PartialEq)]
struct Fact {
    chat: String,
    shown: bool,
    working: bool,
    /// Botkins began it by itself: its prompt is nobody's.
    automatic: bool,
    /// The surfaces it put to the person anew while it works.
    refreshed: Vec<String>,
    /// It has cards of its own.
    cards: bool,
}

impl Fact {
    fn of(ws: &Workspace, run: &Run) -> Self {
        let working = run.is_working();
        let refreshed = if working { run.extra.list("a2uiUpdatedIds").iter().filter_map(Value::as_str).map(str::to_owned).collect() } else { Vec::new() };
        Self {
            chat: run.chat_id.clone(),
            shown: is_shown(ws, run),
            working,
            automatic: !run.extra.at("scheduleId").is_null()
                || [&run.panel_id, &run.task_id, &run.workflow_run_id].iter().any(|id| id.as_deref().is_some_and(|id| !id.is_empty()))
                || ["reaction", "proactive", "internal"].iter().any(|key| run.extra.truthy(key)),
            refreshed,
            cards: !run.extra.list("connects").is_empty() || !run.extra.list("a2uiSurfaces").is_empty(),
        }
    }
}

/// What changed since the turns were looked at last.
#[derive(Debug, Default)]
pub struct Moved {
    /// Which turns are shown, or in which order.
    pub list: bool,
    /// The chats with a turn that changed.
    pub chats: HashSet<String>,
    /// The chats whose cards can have changed with it.
    pub cards: HashSet<String>,
    /// The chats where it was one that is over: a page shows it with its messages.
    pub finished: HashSet<String>,
}

#[derive(Default)]
pub struct Turns {
    facts: HashMap<String, Fact>,
    /// The ones that work.
    working: HashSet<String>,
    /// The chats where a turn has cards of its own.
    with_cards: HashSet<String>,
}

impl Turns {
    /// Looks at the turns that changed. `all` is for the first time.
    pub fn follow(&mut self, ws: &Workspace, state: &State, marks: &Marks, all: bool) -> Moved {
        let mut moved = Moved::default();
        let mut cards = false;
        if all || marks.state.run_list {
            moved.list = true;
            // Of thousands of runs one came or went: the others stay as they are held.
            for run in state.runs() {
                let held = self.facts.get(&run.id);
                if !all && held.is_some_and(|held| !held.working) && !marks.state.runs.contains(&run.id) {
                    continue;
                }
                let fact = Fact::of(ws, run);
                cards |= compare(held, &fact, &mut moved);
                self.keep(&run.id, fact);
            }
            if self.facts.len() != state.runs().len() {
                let there: HashSet<&str> = state.runs().iter().map(|run| run.id.as_str()).collect();
                let gone: Vec<String> = self.facts.keys().filter(|id| !there.contains(id.as_str())).cloned().collect();
                for id in gone {
                    self.working.remove(&id);
                    let Some(gone) = self.facts.remove(&id) else { continue };
                    cards |= compare(Some(&gone), &Fact { chat: gone.chat.clone(), ..Fact::default() }, &mut moved);
                }
            }
        } else {
            for id in &marks.state.runs {
                let fact = state.run(id).map(|run| Fact::of(ws, run));
                let held = self.facts.remove(id);
                self.working.remove(id);
                let Some(fact) = fact else { continue };
                cards |= compare(held.as_ref(), &fact, &mut moved);
                self.keep(id, fact);
            }
            // A turn that did nothing but react is shown once it writes something.
            if marks.has("stream") || marks.has("live") {
                for turn in ws.active.all().into_iter().filter(|turn| !marks.state.runs.contains(&turn.run_id)) {
                    let (Some(run), Some(held)) = (state.run(&turn.run_id), self.facts.get_mut(&turn.run_id)) else { continue };
                    let shown = is_shown(ws, run);
                    if held.shown != shown {
                        held.shown = shown;
                        moved.list = true;
                        moved.chats.insert(held.chat.clone());
                        moved.cards.insert(held.chat.clone());
                        cards |= held.cards;
                    }
                }
            }
        }
        if cards {
            self.with_cards.clear();
            for run in state.runs() {
                if self.facts.get(&run.id).is_some_and(|fact| fact.cards && fact.shown) {
                    self.with_cards.insert(run.chat_id.clone());
                }
            }
        }
        moved
    }

    fn keep(&mut self, run: &str, fact: Fact) {
        if fact.working {
            self.working.insert(run.to_owned());
        } else {
            self.working.remove(run);
        }
        self.facts.insert(run.to_owned(), fact);
    }

    fn shown(&self, run: &str) -> Option<&Fact> {
        self.facts.get(run).filter(|fact| fact.shown)
    }

    pub fn is_shown(&self, run: &str) -> bool {
        self.shown(run).is_some()
    }

    pub fn is_automatic(&self, run: &str) -> bool {
        self.shown(run).is_some_and(|fact| fact.automatic)
    }

    pub fn is_live(&self, run: &str) -> bool {
        self.shown(run).is_some_and(|fact| fact.working)
    }

    /// Whether a turn of the chat put this surface to the person anew.
    pub fn refreshes(&self, chat: &str, surface: &str) -> bool {
        self.working.iter().filter_map(|run| self.shown(run)).any(|fact| fact.chat == chat && fact.refreshed.iter().any(|id| id == surface))
    }

    /// The turns of these chats that have cards of their own, by chat and newest first, with what [`crate::inbox::Inbox::rows`]
    /// reads of them. All turns are gone through once: finding one by its name is no faster.
    pub fn with_cards(&self, state: &State, chats: &HashSet<String>) -> HashMap<String, Vec<Run>> {
        let mut found: HashMap<String, Vec<Run>> = HashMap::new();
        if !chats.iter().any(|chat| self.with_cards.contains(chat)) {
            return found;
        }
        for run in state.runs() {
            if chats.contains(&run.chat_id) && self.facts.get(&run.id).is_some_and(|fact| fact.cards && fact.shown) {
                found.entry(run.chat_id.clone()).or_default().push(run.only(&crate::inbox::READ_OF_A_RUN));
            }
        }
        found
    }
}

/// Notes what follows from a turn that changed. True when its own cards did.
fn compare(before: Option<&Fact>, now: &Fact, moved: &mut Moved) -> bool {
    let nothing = Fact::default();
    let before = before.unwrap_or(&nothing);
    moved.chats.insert(now.chat.clone());
    moved.list |= before.shown != now.shown;
    let cards = before.cards || now.cards;
    if cards || before.working != now.working || before.automatic != now.automatic || before.refreshed != now.refreshed {
        moved.cards.insert(now.chat.clone());
    }
    if !now.working || (before.shown && !before.working) {
        moved.finished.insert(now.chat.clone());
    }
    cards
}
