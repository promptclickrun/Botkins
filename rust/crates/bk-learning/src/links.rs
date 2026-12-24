//! What learning asks of the rest of the host, and nothing else.
//!
//! Learning writes into the owner's board, stages its changes through upkeep and keeps learned skills
//! with the bot's integrations. Those belong to other features. Each is a small trait here with an
//! answer for a host that has none, and the host that wires learning in gives the real ones.

use std::{any::Any, sync::Arc};

use bk_base::{Error, Map, Result, Value};
use bk_core::{BoxFuture, Workspace};
use bk_state::State;

/// The result of staging a change set and promoting it.
#[derive(Clone, Debug, Default)]
pub struct Promoted {
    pub ok: bool,
    /// "promoted", or why not.
    pub status: String,
    pub promote_id: Option<String>,
    pub reason: Option<String>,
}

/// Which lines a review may take back: `(bot, profile file, text before)`, the lines to allow removing.
/// With no file, the lines of every change in the ledger.
pub type AddedLines = Arc<dyn Fn(&str, Option<&str>, &str) -> Vec<String> + Send + Sync>;

/// How a change set is promoted, as upkeep takes it.
#[derive(Clone, Default)]
pub struct PromoteOptions {
    pub lock_already_held: bool,
    pub reject_on_stale_target: bool,
    pub now: i64,
    pub added_lines_by_bot: Option<AddedLines>,
}

/// One file a review changes.
#[derive(Clone, Debug)]
pub struct Target {
    /// Relative to the data folder.
    pub path: String,
    pub content: String,
    pub summary: Option<String>,
    /// Whether the review made the file, and the hash of what it started from.
    pub base: Option<(bool, Option<String>)>,
}

/// A set of changes upkeep stages and promotes under one lock.
#[derive(Clone, Debug, Default)]
pub struct ChangeSet {
    pub pass_id: String,
    pub bot_id: String,
    pub run_id: String,
    pub model: Option<String>,
    pub cost: f64,
    pub summary: String,
    pub targets: Vec<Target>,
}

/// Upkeep: the staging of changes under a lock, and its ledger.
pub trait Upkeep: Send + Sync {
    /// Takes the lock of these scopes ("bot:<id>"). It is let go when the guard is dropped.
    fn lock(&self, _scopes: Vec<String>) -> BoxFuture<Box<dyn Any + Send>> {
        Box::pin(async { Box::new(()) as Box<dyn Any + Send> })
    }
    /// Stages the change set and promotes it.
    fn stage_and_promote(&self, _ws: &Arc<Workspace>, _set: ChangeSet, _options: PromoteOptions) -> BoxFuture<Result<Promoted>> {
        Box::pin(async { Err(Error::new("Upkeep isn't available on this host yet.")) })
    }
    /// The id of the latest promotion by `hill-climber` that was undone and touched this file (relative to the data folder).
    fn last_undone(&self, _ws: &Workspace, _bot: &str, _path: &str) -> Option<String> {
        None
    }
    /// What upkeep shows of a bot, for the learning view: `running`, `activePass`, `onBattery`, `dailySpendUsd`, `runs`, `passes`.
    fn view(&self, _ws: &Workspace, _bot: &str) -> Option<Value> {
        None
    }
    /// Learning was switched off or on somewhere: queued upkeep reviews are dropped and ones running are told to stop.
    fn cancel_reviews(&self) {}
}

/// A host without upkeep.
pub struct NoUpkeep;
impl Upkeep for NoUpkeep {}

/// A learned skill as the bot keeps it.
pub trait Skills: Send + Sync {
    /// Why a name can't be a learned skill of this bot, or nothing.
    fn refusal(&self, _state: &State, _bot: &str, _name: &str) -> Option<String> {
        None
    }
    /// Creates or replaces one learned skill. `skill` is `{ name, description, instructions, at?, updatedAt?, measure? }`.
    /// Gives the one it replaced.
    fn save(&self, _ws: &Arc<Workspace>, _bot: &str, _skill: Value) -> Result<Option<Value>> {
        Err(Error::new("Learned skills aren't available on this host yet."))
    }
    /// Removes one. Gives the one that was there.
    fn remove(&self, _ws: &Arc<Workspace>, _bot: &str, _name: &str) -> Result<Option<Value>> {
        Ok(None)
    }
    /// Changes the `measure` of one: the updater is given the skill and answers the next measure (null for none).
    fn update_measure(&self, _ws: &Arc<Workspace>, _bot: &str, _name: &str, _now: i64, _next: &dyn Fn(&Value) -> Value) -> Result<Value> {
        Err(Error::new("Learned skills aren't available on this host yet."))
    }
    /// Every skill the bot's sessions see: `{ name, description, source, path?, off? }`.
    fn effective(&self, _state: &State, _bot: &str) -> Vec<Value> {
        Vec::new()
    }
    /// The shared skills of the computer: `{ name, origin, … }`.
    fn shared(&self, _state: &State) -> Vec<Value> {
        Vec::new()
    }
    /// Saves a skill for every bot, or as the improved copy of one (`{ name, description, instructions, original?, bots? }`).
    fn save_shared(&self, _ws: &Arc<Workspace>, _skill: Value) -> Result<Value> {
        Err(Error::new("Shared skills aren't available on this host yet."))
    }
    /// The folder of the bot's learned skills on disk.
    fn directory(&self, _ws: &Workspace, _bot: &str) -> Option<std::path::PathBuf> {
        None
    }
}

/// A host without learned skills.
pub struct NoSkills;
impl Skills for NoSkills {}

/// The owner's board, spaces and the cards a bot posts.
pub trait Board: Send + Sync {
    /// Whether this card sits in a space only the owner reads (`privateBoardItem`).
    fn is_private(&self, _state: &State, _item: &Value) -> bool {
        false
    }
    /// The space the owner's Feed cards go to, by its id.
    fn feed_space(&self, _state: &State) -> Option<String> {
        None
    }
    /// Posts a card for a bot: `{ kind, title, body, source }`. Gives it, with its id.
    fn post(&self, _ws: &Arc<Workspace>, _bot: &str, _card: Map) -> Option<Value> {
        None
    }
    /// Notes on a card that the person's yes on it shares a learned skill: `{ botId, name }`.
    fn mark_promotable(&self, _ws: &Arc<Workspace>, _item: &str, _promote: Value) {}
}

/// Matters and proactive follow-ups: a reply to something the bot sent on its own is linked to it.
pub trait Replies: Send + Sync {
    /// The owner's message of a turn answers a delivery of the bot: remember that. Called with the state held;
    /// it must not ask for it.
    fn link_reply(&self, _ws: &Workspace, _state: &State, _chat: &str, _message: usize, _bot: &str) {}
}

/// A host that sends nothing on its own.
pub struct NoReplies;
impl Replies for NoReplies {}

/// A host without a board.
pub struct NoBoard;
impl Board for NoBoard {}

/// Everything learning asks of its neighbours.
#[derive(Clone)]
pub struct Links {
    pub upkeep: Arc<dyn Upkeep>,
    pub skills: Arc<dyn Skills>,
    pub board: Arc<dyn Board>,
    pub replies: Arc<dyn Replies>,
    /// What memory asks of its neighbours when learning takes a line back.
    pub memory: Arc<dyn bk_memory::ground::Neighbours>,
}

impl Default for Links {
    fn default() -> Self {
        Self {
            upkeep: Arc::new(NoUpkeep),
            skills: Arc::new(NoSkills),
            board: Arc::new(NoBoard),
            replies: Arc::new(NoReplies),
            memory: Arc::new(bk_memory::ground::Alone),
        }
    }
}
