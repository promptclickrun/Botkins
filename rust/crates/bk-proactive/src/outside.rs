//! What the proactive agent asks of other parts of the host.
//!
//! The JavaScript `Proactive` reaches them through the workspace (`ws.panels.routines`, `ws.board`, `ws.notes`,
//! `ws.memory`, `ws.policyFor`, `ws.hillClimber`, `ws.learningPolicy`, `ws.interactions` and so on). Their crates are
//! not dependencies of this one, so each thing it needs is a method here with the answer of a host that has nothing
//! of it. Whoever wires the host implements [`Around`] with the real parts and gives it to [`crate::install`].
//!
//! A method given `state` is called while the state is held: it must not ask the workspace for it again.

use std::sync::Arc;

use bk_base::{Error, Result, Value, json};
use bk_core::Workspace;
use bk_state::{Chat, State};

/// A host that has none of the other parts.
#[derive(Debug, Default, Clone, Copy)]
pub struct Alone;

impl Around for Alone {}

/// The parts the agent leans on. Every method has the answer of a host without that part.
pub trait Around: Send + Sync {
    /// Re-evaluate the scheduler deadline when a check is switched on or off.
    fn rearm(&self) {}
    /// What a bot is told it remembers (`ws.memory.context`), for the check's own session.
    fn memory_context(&self, _state: &State, _bot: &str) -> String {
        String::new()
    }
    // ── Routines (`ws.panels.routines`, `dispatch` of routines.mjs) ──

    /// Makes the routine of a person's check: a chat with one schedule (`fields`: `name`, `prompt`, `cadence`,
    /// `timezone`, `deliver`, `botId`). Gives the chat's id.
    fn routine_create(&self, _state: &mut State, _fields: &Value, _now: i64, _created_by: Option<&str>) -> Result<String> {
        Err(Error::new("Routines can't be made on this host."))
    }
    /// The fields of a schedule entry that `fields` stand for (`routines.fields`): they are merged into the entry.
    fn routine_fields(&self, fields: &Value, _now: i64) -> Value {
        fields.clone()
    }
    /// Wakes a routine now (`dispatch(ws, chat, entry, trigger, options)`), for a Feed Brief change or a place. Says whether a
    /// check began at once (what JS reports through `onStarted`).
    fn dispatch(&self, _ws: &Arc<Workspace>, _chat: &str, _entry: &Value, _trigger: &str, _options: Value) -> bool {
        false
    }
    /// Whether this host discovers Feed items by itself (`ws.proactive.feed`, made when the host can fetch headlines).
    fn has_feed(&self) -> bool {
        false
    }
    /// The instant a wall-clock date and time occur in a zone (`zonedTime`); none for a date that does not exist.
    fn zoned_time(&self, date: &str, time: &str, zone: &str) -> Option<i64> {
        crate::util::zoned_time(date, time, zone)
    }

    // ── Chats ──

    /// A person's Main chat with a bot, made when it isn't there (`ws.mainChat`).
    fn main_chat(&self, _state: &mut State, _bot: &str, _person: &str) -> Result<String> {
        Err(Error::new("This host has no Main chat."))
    }
    /// A new chat of a person with a bot (`ws.createChat`), with its title; for a member it is theirs.
    fn create_chat(&self, _state: &mut State, _bot: &str, _title: &str, _created_by: Option<&str>) -> Result<String> {
        Err(Error::new("This host can't make a chat."))
    }
    /// Whether someone was invited into the chat (`ws.chatPeople(id).invited.length`).
    fn invited(&self, _state: &State, _chat: &str) -> bool {
        false
    }
    /// Whether a person is in the chat (`ws.inChat`).
    fn in_chat(&self, state: &State, chat: &str, person: &str) -> bool {
        state.chat(chat).is_some_and(|chat| chat.person() == person)
    }
    /// Whether only the person is in the chat and nobody else sees it (`isPrivateChatOf`).
    fn private_chat_of(&self, state: &State, chat: &Chat, person: &str) -> bool {
        chat.person() == person && !self.invited(state, &chat.id)
    }
    /// Whether the chat is the owner's alone (`isOwnerOnlyChat`).
    fn owner_only_chat(&self, state: &State, chat: &Chat) -> bool {
        chat.person() == "owner" && !self.invited(state, &chat.id)
    }
    /// Whether a board item is the person's own and private (`privateBoardItem`).
    fn private_board_item(&self, _state: &State, _item: &Value) -> bool {
        true
    }
    /// Starts a normal turn in a chat as a message of the person (`ws.submit`), for an alert's offer.
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> Result<()> {
        ws.engine().submit(ws, chat, text, options).map(|_| ())
    }

    // ── Board, notes, memory ──

    /// The person's Feed Brief (`ws.board.getFeedBrief(person).text`).
    fn feed_brief(&self, _state: &State, _person: &str) -> String {
        String::new()
    }
    /// The bot's learned Feed taste (`readFeedTaste`).
    fn feed_taste(&self, _bot: &str) -> String {
        String::new()
    }
    /// The lines of a bot's MEMORY.md (`ws.memory.entries`).
    fn memory_entries(&self, _state: &State, _bot: &str) -> Vec<String> {
        Vec::new()
    }
    /// The live memory entries of every bank the bot may see (`readAllBankEntries` kept by `isLiveEntry` and `canBotSeeEntry`).
    fn bank_entries(&self, _state: &State, _bot: &str) -> Vec<String> {
        Vec::new()
    }
    /// Open working notes of a bot's tasks and projects (`workingNotes`), at most 8.
    fn working_notes(&self, _state: &State, _bot: &str) -> Vec<Value> {
        Vec::new()
    }
    /// The requests waiting for the person (`ws.interactions.snapshot()`).
    fn requests(&self) -> Vec<Value> {
        Vec::new()
    }

    // ── Policy, learning, models, spend ──

    /// Whether a bot's tool is on for a proactive run: its policy says "always" or "deferred" (`ws.policyFor`).
    fn tool_enabled(&self, _state: &State, _bot: &str, _chat: Option<&str>, _tool: &str) -> bool {
        false
    }
    /// What was delivered under a run of this bot to the owner and the private matter it was about (`ws.matters`), for
    /// the learner. Nothing at all while matters aren't kept.
    fn matter_delivery(&self, _run: &str, _bot: &str) -> Option<Option<(Value, Value)>> {
        None
    }
    /// The epoch of the learning policy when it is enabled (`ws.learningPolicy`).
    fn learning_policy(&self) -> Option<i64> {
        None
    }
    /// Whether the hill climber is on for the bot (`ws.hillClimber.enabled`).
    fn hill_climber_enabled(&self, _state: &State, _bot: &str) -> bool {
        false
    }
    /// The cheaper model of the same provider among `models` (`cheapModel`); the choice itself when there is none.
    fn cheap_model(&self, choice: &Value, _models: &[Value]) -> Value {
        choice.clone()
    }
    /// The router's model for a choice (`ws.router.resolve`).
    fn resolve_choice(&self, _state: &State, choice: &Value) -> Value {
        choice.clone()
    }
    /// What a run cost in API money (`runApiCost`).
    fn run_api_cost(&self, _run: &bk_state::Run) -> f64 {
        0.0
    }
    /// Adds to what the bot's upkeep spent (`ws.upkeep.recordSpend`).
    fn record_spend(&self, _bot: &str, _cost: f64, _at: i64) {}
    /// A fingerprint of what the bot's sources are and how they are set (`ws.integrations.servers`, `settings.macTools` and the like).
    fn sources_key(&self, _state: &State, _bot: &str) -> Value {
        json!([])
    }
}
