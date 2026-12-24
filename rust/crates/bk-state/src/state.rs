//! Everything the workspace holds, in memory.
//!
//! Reading is free. Whatever is taken to be changed is noted ([`Changes`]), so nobody has to say
//! afterwards what to save or which parts to show again.

use std::collections::{BTreeMap, BTreeSet};

use bk_base::{Json, Map, Value, json::by_id};

use crate::model::{Bot, Chat, Run};

/// The collections kept as plain JSON documents, each with an `id`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Docs {
    Projects,
    Spaces,
    Panels,
    Tasks,
    Workflows,
    WorkflowRuns,
}

impl Docs {
    pub const ALL: [Self; 6] = [Self::Projects, Self::Spaces, Self::Panels, Self::Tasks, Self::Workflows, Self::WorkflowRuns];

    /// Its key in the app's state.
    pub fn key(self) -> &'static str {
        match self {
            Self::Projects => "projects",
            Self::Spaces => "spaces",
            Self::Panels => "panels",
            Self::Tasks => "tasks",
            Self::Workflows => "workflows",
            Self::WorkflowRuns => "workflowRuns",
        }
    }
}

/// What was changed since it was last asked.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changes {
    /// Every bot, or these.
    pub all_bots: bool,
    pub bots: BTreeSet<String>,
    /// Which chats there are, or their order.
    pub chat_list: bool,
    pub chats: BTreeSet<String>,
    /// First message changed, including a removed suffix. Absent for metadata-only writes.
    pub messages_from: BTreeMap<String, usize>,
    pub run_list: bool,
    pub runs: BTreeSet<String>,
    pub docs: BTreeSet<Docs>,
    /// The other keys of the state.
    pub keys: BTreeSet<String>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Whether this names the collection or key: "bots", "chats", "runs", "tasks", "settings".
    pub fn touches(&self, name: &str) -> bool {
        match name {
            "bots" => self.all_bots || !self.bots.is_empty(),
            "chats" => self.chat_list || !self.chats.is_empty(),
            "runs" => self.run_list || !self.runs.is_empty(),
            _ => self.keys.contains(name) || self.docs.iter().any(|docs| docs.key() == name),
        }
    }
}

#[derive(Debug, Default)]
pub struct State {
    bots: Vec<Bot>,
    chats: Vec<Chat>,
    runs: Vec<Run>,
    docs: BTreeMap<Docs, Vec<Value>>,
    keys: Map,
    changes: Changes,
}

static NONE: Value = Value::Null;

impl State {
    pub(crate) fn new(bots: Vec<Bot>, chats: Vec<Chat>, runs: Vec<Run>, docs: BTreeMap<Docs, Vec<Value>>, keys: Map) -> Self {
        Self { bots, chats, runs, docs, keys, changes: Changes::default() }
    }

    /// All but the turns, for [`crate::Store::copy`]. The ways a chat took before aren't in it. What was said is read as in the
    /// state itself.
    pub(crate) fn copy_but_runs(&self) -> Self {
        Self {
            bots: self.bots.clone(),
            chats: self.chats.iter().map(|chat| chat.without(&["savedForks", "compacted"])).collect(),
            runs: Vec::new(),
            docs: self.docs.clone(),
            keys: self.keys.clone(),
            changes: Changes::default(),
        }
    }

    pub(crate) fn with_runs(self, runs: Vec<Run>) -> Self {
        Self { runs, ..self }
    }

    // ── bots ────────────────────────────────────────────────────────────────────────────────────

    pub fn bots(&self) -> &[Bot] {
        &self.bots
    }

    pub fn bot(&self, id: &str) -> Option<&Bot> {
        self.bots.iter().find(|bot| bot.id == id)
    }

    pub fn bot_mut(&mut self, id: &str) -> Option<&mut Bot> {
        let bot = self.bots.iter_mut().find(|bot| bot.id == id)?;
        self.changes.bots.insert(id.to_owned());
        Some(bot)
    }

    /// The bots, to add, remove or put in another order.
    pub fn bots_mut(&mut self) -> &mut Vec<Bot> {
        self.changes.all_bots = true;
        &mut self.bots
    }

    // ── chats ───────────────────────────────────────────────────────────────────────────────────

    pub fn chats(&self) -> &[Chat] {
        &self.chats
    }

    pub fn chat(&self, id: &str) -> Option<&Chat> {
        self.chats.iter().find(|chat| chat.id == id)
    }

    pub fn chat_mut(&mut self, id: &str) -> Option<&mut Chat> {
        let chat = self.chats.iter_mut().find(|chat| chat.id == id)?;
        self.changes.chats.insert(id.to_owned());
        Some(chat)
    }

    /// Puts a new chat in front of the others, as the app does.
    pub fn add_chat(&mut self, chat: Chat) {
        self.note_new_chat(&chat);
        self.chats.insert(0, chat);
    }

    /// Puts a new chat after the others.
    pub fn push_chat(&mut self, chat: Chat) {
        self.note_new_chat(&chat);
        self.chats.push(chat);
    }

    fn note_new_chat(&mut self, chat: &Chat) {
        self.changes.chat_list = true;
        self.changes.chats.insert(chat.id.clone());
    }

    pub fn remove_chat(&mut self, id: &str) -> Option<Chat> {
        let at = self.chats.iter().position(|chat| chat.id == id)?;
        self.changes.chat_list = true;
        Some(self.chats.remove(at))
    }

    /// Changes every chat that fits.
    pub fn change_chats(&mut self, fits: impl Fn(&Chat) -> bool, mut change: impl FnMut(&mut Chat)) {
        for chat in self.chats.iter_mut().filter(|chat| fits(chat)) {
            self.changes.chats.insert(chat.id.clone());
            change(chat);
        }
    }

    // ── runs ────────────────────────────────────────────────────────────────────────────────────

    /// The runs, newest first.
    pub fn runs(&self) -> &[Run] {
        &self.runs
    }

    pub fn run(&self, id: &str) -> Option<&Run> {
        self.runs.iter().find(|run| run.id == id)
    }

    pub fn run_mut(&mut self, id: &str) -> Option<&mut Run> {
        let run = self.runs.iter_mut().find(|run| run.id == id)?;
        self.changes.runs.insert(id.to_owned());
        Some(run)
    }

    /// A chat and one of its runs, to change together.
    pub fn chat_and_run_mut(&mut self, chat: &str, run: &str) -> Option<(&mut Chat, &mut Run)> {
        let chat = self.chats.iter_mut().find(|held| held.id == chat)?;
        let run = self.runs.iter_mut().find(|held| held.id == run)?;
        self.changes.chats.insert(chat.id.clone());
        self.changes.runs.insert(run.id.clone());
        Some((chat, run))
    }

    /// Puts a new run in front of the others.
    pub fn add_run(&mut self, run: Run) {
        self.changes.run_list = true;
        self.changes.runs.insert(run.id.clone());
        self.runs.insert(0, run);
    }

    /// Takes away every run that doesn't fit.
    pub fn retain_runs(&mut self, keep: impl FnMut(&Run) -> bool) {
        let before = self.runs.len();
        self.runs.retain(keep);
        self.changes.run_list |= self.runs.len() != before;
    }

    /// Changes every run that fits.
    pub fn change_runs(&mut self, fits: impl Fn(&Run) -> bool, mut change: impl FnMut(&mut Run)) {
        for run in self.runs.iter_mut().filter(|run| fits(run)) {
            self.changes.runs.insert(run.id.clone());
            change(run);
        }
    }

    // ── other documents ─────────────────────────────────────────────────────────────────────────

    pub fn docs(&self, docs: Docs) -> &[Value] {
        self.docs.get(&docs).map_or(&[], Vec::as_slice)
    }

    pub fn doc(&self, docs: Docs, id: &str) -> Option<&Value> {
        by_id(self.docs(docs), id)
    }

    pub fn docs_mut(&mut self, docs: Docs) -> &mut Vec<Value> {
        self.changes.docs.insert(docs);
        self.docs.entry(docs).or_default()
    }

    pub fn doc_mut(&mut self, docs: Docs, id: &str) -> Option<&mut Value> {
        let at = self.docs(docs).iter().position(|doc| doc.text("id") == Some(id))?;
        self.docs_mut(docs).get_mut(at)
    }

    // ── the other keys ──────────────────────────────────────────────────────────────────────────

    /// A key of the state that isn't a collection, or null.
    pub fn key(&self, key: &str) -> &Value {
        self.keys.get(key).unwrap_or(&NONE)
    }

    pub fn keys(&self) -> &Map {
        &self.keys
    }

    /// A key to change. It is null when it wasn't there.
    pub fn key_mut(&mut self, key: &str) -> &mut Value {
        self.changes.keys.insert(key.to_owned());
        self.keys.entry(key).or_insert(Value::Null)
    }

    pub fn remove_key(&mut self, key: &str) -> Option<Value> {
        let removed = self.keys.shift_remove(key);
        if removed.is_some() {
            self.changes.keys.insert(key.to_owned());
        }
        removed
    }

    pub fn settings(&self) -> &Value {
        self.key("settings")
    }

    pub fn settings_mut(&mut self) -> &mut Value {
        self.key_mut("settings")
    }

    // ── what changed ────────────────────────────────────────────────────────────────────────────

    pub fn changes(&self) -> &Changes {
        &self.changes
    }

    pub(crate) fn take_changes(&mut self) -> Changes {
        std::mem::take(&mut self.changes)
    }

    /// A chat for the store alone: looking after its rows is no change.
    pub(crate) fn chat_rows(&mut self, id: &str) -> Option<&mut Chat> {
        self.chats.iter_mut().find(|chat| chat.id == id)
    }

    pub(crate) fn run_rows(&mut self, id: &str) -> Option<&mut Run> {
        self.runs.iter_mut().find(|run| run.id == id)
    }

    pub(crate) fn all_rows(&mut self) -> (&mut [Chat], &mut [Run]) {
        (&mut self.chats, &mut self.runs)
    }
}
