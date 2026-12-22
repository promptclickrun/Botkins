//! Where a chat's model comes from: its own choice, then its routine's default, then one it kept when its bot's
//! default changed, then its bot's, then the person's. A channel has one default, its Lead's. A change made while a
//! reply is written starts with the next message: the turn holds on to what the model was made from when it began.
//!
//! Follows `chosenModel`, `modelInputs`, `turnInputs`, `modelScope` and `speakerDefault` of
//! desktop/desktop/workspace.mjs.

use bk_base::{Json, JsonMut, Map, Value};
use bk_state::{Chat, State};

/// What a chat's model is made from, as it is saved, or as it was when a turn began.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Inputs {
    /// The chat's own choice.
    pub model: Option<Value>,
    pub fast_mode: Value,
    /// What the chat kept from its bot's earlier default.
    pub bot_model: Option<Value>,
    /// What each member of a group or a channel kept, by the bot.
    pub kept: Map,
    /// The person's default.
    pub global: Value,
}

/// Which setting a chat's model comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// Proactive work has a model of its own.
    Upkeep,
    Chat,
    Routines,
    /// From before a bot's default changed.
    Kept,
    /// The bot's. In a channel its Lead's.
    Bot,
    Global,
}

fn some(value: &Value) -> Option<Value> {
    Some(value).filter(|value| value.is_object()).cloned()
}

impl Inputs {
    /// As they are saved now.
    pub fn now(state: &State, chat: &Chat) -> Self {
        let members = chat.extra.at("members").as_object();
        let kept = members.into_iter().flatten().filter(|(_, member)| member.truthy("botModel"));
        Self {
            model: chat.model.clone().map(Value::Object),
            fast_mode: chat.extra.at("fastMode").clone(),
            bot_model: some(chat.extra.at("botModel")),
            kept: kept.map(|(bot, member)| (bot.clone(), member.at("botModel").clone())).collect(),
            global: state.settings().at("model").clone(),
        }
    }

    /// For the turn under way: as they were before a change made during it.
    pub fn of_turn(state: &State, chat: &Chat) -> Self {
        pinned(state, chat, "turnModel").map_or_else(|| Self::now(state, chat), Self::held)
    }

    fn held(pin: &Value) -> Self {
        Self {
            model: some(pin.at("model")),
            fast_mode: pin.at("fastMode").clone(),
            bot_model: some(pin.at("botModel")),
            kept: pin.object("kept").cloned().unwrap_or_default(),
            global: pin.at("global").clone(),
        }
    }

    /// As a chat holds them for a run (`chat.turnModel`).
    pub fn hold(&self, run: &str) -> Value {
        let mut pin = Map::new();
        pin.put("runId", run);
        pin.set("model", self.model.clone());
        pin.set("fastMode", Some(self.fast_mode.clone()).filter(|speed| !speed.is_null()));
        pin.set("botModel", self.bot_model.clone());
        pin.put("kept", self.kept.clone());
        pin.set("global", Some(self.global.clone()).filter(|model| !model.is_null()));
        Value::Object(pin)
    }

    fn kept(&self, chat: &Chat) -> Option<Value> {
        if chat.extra.truthy("topicChannel") { some(self.kept.at(&chat.bot_id)) } else { self.bot_model.clone() }
    }
}

/// A chat's hold for one run, while that run still works (`turnPin`). One that a crash left behind says nothing.
pub fn pinned<'a>(state: &State, chat: &'a Chat, key: &str) -> Option<&'a Value> {
    let pin = chat.extra.at(key);
    let run = pin.filled("runId")?;
    state.run(run).filter(|run| run.is_working()).map(|_| pin)
}

fn model_of(state: &State, bot: &str) -> Option<Value> {
    state.bot(bot)?.model.clone().map(Value::Object)
}

/// The choice a chat names, before the router stands for a model, and the setting it comes from.
pub fn chosen(state: &State, chat: &Chat, from: &Inputs) -> (Value, Source) {
    let proactive = chat.schedules.iter().flatten().any(|entry| entry.truthy("routine") && entry.truthy("proactive"));
    match some(state.settings().at("upkeepModel")).filter(|_| proactive) {
        Some(model) => (model, Source::Upkeep),
        None => named(state, chat, from),
    }
}

/// [`chosen`] without the model of proactive work, which no person chose for the chat.
fn named(state: &State, chat: &Chat, from: &Inputs) -> (Value, Source) {
    let routine = || some(state.settings().at("routineModel")).filter(|_| chat.schedules.iter().flatten().any(|entry| entry.truthy("routine")));
    let found = |model: Option<Value>, source: Source| model.map(|model| (model, source));
    found(from.model.clone(), Source::Chat)
        .or_else(|| found(routine(), Source::Routines))
        .or_else(|| found(from.kept(chat), Source::Kept))
        .or_else(|| found(model_of(state, &chat.bot_id), Source::Bot))
        .unwrap_or_else(|| (some(&from.global).unwrap_or_default(), Source::Global))
}

/// The setting a chat's model comes from, as a line in the chat names it (`modelScope`).
pub fn scope(state: &State, chat: &Chat) -> &'static str {
    match named(state, chat, &Inputs::now(state, chat)).1 {
        Source::Chat => "chat",
        Source::Upkeep | Source::Routines => "routines",
        Source::Kept => "kept",
        Source::Bot if chat.extra.truthy("topicChannel") => "lead",
        Source::Bot => "bot",
        Source::Global => "global",
    }
}

/// What one speaker of a group runs on when the chat names no model. A channel has one default, its Lead's. In other
/// groups each bot keeps its own.
pub fn speaker_default(state: &State, chat: &Chat, bot: &str, from: &Inputs) -> Option<Value> {
    if !chat.extra.truthy("topicChannel") {
        return some(from.kept.at(bot)).or_else(|| model_of(state, bot));
    }
    some(from.kept.at(&chat.bot_id)).or_else(|| model_of(state, &chat.bot_id)).or_else(|| some(&from.global))
}
