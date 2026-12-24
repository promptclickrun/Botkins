//! Which model answers.
//!
//! A chat's own choice comes first, then what its work was given, the routine's, the bot's and the
//! person's default. The router is a choice too: it stands for one of its models. What the plans
//! offer is asked of the harness and remembered for a while.
//!
//! Follows `effectiveModel`, `chosenModel`, `setModel` and `noteModelSwitch` in
//! desktop/desktop/workspace.mjs.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Result, Value, json, now_ms, refuse};
use bk_core::{
    Turn, Workspace,
    chat_model::{self, Inputs, pinned},
    rules,
};
use bk_proto::session::call;
use bk_state::{Chat, Run, State};
use bk_talk::model_switch::{model_switch_message, same_choice};
use tokio_util::sync::CancellationToken;

use crate::{
    TurnEngine,
    failures::{is_router, provider_of},
};

/// How long the list of models, and of plans, is believed.
const FRESH_MS: i64 = 60_000;

/// What the person switched off in Settings › Model providers, which the harness's list of plans doesn't say
/// (`providers.isEnabled(providers.for(choice))`). Asked with the state let go.
pub trait Switches: Send + Sync {
    /// The name of the provider behind a choice of this provider, when it is switched off.
    fn switched_off(&self, provider: &str) -> Option<String>;

    /// Whether this version of Botkins has no provider by this name. A bot or a chat may still be set to an agent
    /// that ran itself, which only the JavaScript host could start.
    fn unknown(&self, _provider: &str) -> bool {
        false
    }
}

/// The agents that ran themselves in the JavaScript host, by the name a person knows.
const RAN_THEMSELVES: [(&str, &str); 4] = [("grok", "Grok"), ("kiro", "Kiro"), ("antigravity", "Antigravity"), ("fx", "fx")];

/// What the plans offer, as they last said.
#[derive(Debug, Default)]
pub(crate) struct Offers {
    generation: u64,
    models: Vec<Value>,
    models_at: i64,
    plans: Vec<Value>,
    plans_at: i64,
}

/// The settings that hold a default for one kind of work, by its scope.
const DEFAULTS: [(&str, &str); 7] = [
    ("routines", "routineModel"),
    ("subagents", "subagentModel"),
    ("computerUse", "computerUseModel"),
    ("avatar", "avatarModel"),
    ("compaction", "compactionModel"),
    ("backup", "backupModel"),
    ("upkeep", "upkeepModel"),
];
/// Where the router can be chosen.
const ROUTER_SCOPES: [&str; 5] = ["global", "bot", "chat", "routines", "subagents"];
/// The names a plan has for "pick one for me" that Botkins can't run: Copilot's Auto, which only the Copilot
/// runtime's own harness can, and Claude's "default".
const PICK_FOR_ME: [(&str, &str); 2] = [("copilot", "auto"), ("claude", "default")];

fn object(value: Option<&Map>) -> Option<Value> {
    value.map(|map| Value::Object(map.clone()))
}

/// A turn that a change of the default, or of its chat's model, reaches: it goes on with the model it began on.
struct HeldTurn {
    turn: Arc<Turn>,
    /// What the chat named before the change.
    before: Value,
}

/// Holds every running turn that a change reaches to the model it began on. For before the change, `moved_turns` is for after it.
fn hold_turns(ws: &Workspace, state: &mut State, scope: &str, id: &Value) -> Vec<HeldTurn> {
    let mut held = Vec::new();
    for turn in ws.active.all() {
        let reached = if scope == "chat" { id.as_str() == Some(&turn.chat_id) } else { scope == "global" };
        if !reached || !state.run(&turn.run_id).is_some_and(Run::is_working) {
            continue;
        }
        let Some(chat) = state.chat(&turn.chat_id) else { continue };
        let now = Inputs::now(state, chat);
        let before = chat_model::chosen(state, chat, &now).0;
        let has = pinned(state, chat, "turnModel").and_then(|pin| pin.text("runId")) == Some(&turn.run_id);
        if !has && let Some(chat) = state.chat_mut(&turn.chat_id) {
            chat.extra.put("turnModel", now.hold(&turn.run_id));
        }
        held.push(HeldTurn { turn, before });
    }
    held
}

/// Says of each held turn whether its chat now names another model or speed. A change that is taken back lets it be steered again.
fn moved_turns(state: &State, held: &[HeldTurn]) {
    for HeldTurn { turn, .. } in held {
        let Some(chat) = state.chat(&turn.chat_id) else { continue };
        let (was, is) = (Inputs::of_turn(state, chat), Inputs::now(state, chat));
        let (then, now) = (chat_model::chosen(state, chat, &was).0, chat_model::chosen(state, chat, &is).0);
        let same = same_choice(&then, &now) && ["source", "reasoningEffort"].iter().all(|key| then.at(key) == now.at(key)) && was.fast_mode == is.fast_mode;
        turn.state().more.put("modelChanged", !same);
    }
}

impl TurnEngine {
    /// The choice a chat names, before the router stands for a model.
    pub fn chosen_model(&self, state: &State, chat: &Chat) -> Value {
        chat_model::chosen(state, chat, &Inputs::now(state, chat)).0
    }

    /// The model a chat answers with now, with the speed that was chosen for it. A turn under way keeps the one it began on.
    pub fn effective_model(&self, ws: &Workspace, state: &State, chat: &Chat) -> Value {
        let from = Inputs::of_turn(state, chat);
        let mut chosen = chat_model::chosen(state, chat, &from).0;
        if from.model.is_none() {
            // A model its work was given wins over the defaults, never over the person's for the chat.
            if let Some(pin) = pinned(state, chat, "dispatchModel") {
                chosen = pin.at("selection").clone();
            } else if !is_router(&chosen)
                && let (Some(pin), true) = (pinned(state, chat, "routerPolicy"), router_ready(state))
            {
                chosen = json!({"provider": "botkins-router", "model": "router", "reasoningEffort": pin.at("level")});
            }
        }
        let mut model = if is_router(&chosen) { ws.router().resolve(state, &chosen, Some(chat)).unwrap_or(chosen) } else { chosen };
        if let Some(model) = model.as_object_mut() {
            take_stand_in(&self.offers.lock().models, model);
        }
        let speed = [&from.fast_mode, state.bot(&chat.bot_id).map_or(&Value::Null, |bot| bot.extra.at("fastMode")), state.settings().at("fastMode")];
        if let Some(speed) = speed.into_iter().find(|speed| !speed.is_null()).filter(|speed| bk_base::json::truthy(speed)) {
            model.put("fastMode", speed.clone());
        }
        model
    }

    /// Every model of the plans that are on, as they last said it, or asked again when that is old.
    pub(crate) async fn catalog(&self, _ws: &Workspace) -> Vec<Value> {
        self.models(&Map::new()).await.unwrap_or_default()
    }

    pub async fn models(&self, options: &Map) -> Result<Vec<Value>> {
        let plain = options.is_empty();
        let generation = {
            let offers = self.offers.lock();
            if plain && now_ms() - offers.models_at < FRESH_MS {
                return Ok(offers.models.clone());
            }
            offers.generation
        };
        let answer = self.harness.call(call::MODELS, Value::Object(options.clone()), CancellationToken::new()).await;
        match answer {
            Ok(models) => {
                let models = models.as_array().cloned().unwrap_or_default();
                if !options.truthy("computerUse") && options.at("provider").is_null() {
                    let mut offers = self.offers.lock();
                    if generation == offers.generation {
                        offers.models.clone_from(&models);
                        offers.models_at = now_ms();
                    }
                }
                Ok(models)
            }
            Err(error) => {
                let kept = self.offers.lock().models.clone();
                if plain && !kept.is_empty() { Ok(kept) } else { Err(crate::harness::Failure::from(error).into()) }
            }
        }
    }

    /// Asks how the plans do, when that is not known.
    pub(crate) async fn know_plans(&self, ws: &Workspace) {
        if now_ms() - self.offers.lock().plans_at < FRESH_MS {
            return;
        }
        let _ = self.plans(ws, false).await;
    }

    /// Every plan as Settings shows it.
    pub async fn plans(&self, _ws: &Workspace, refresh: bool) -> Result<Vec<Value>> {
        let generation = self.offers.lock().generation;
        let answer = self.harness.call(call::PLANS, json!({"refresh": refresh}), CancellationToken::new()).await;
        let plans = answer.map_err(crate::harness::Failure::from)?.as_array().cloned().unwrap_or_default();
        let mut offers = self.offers.lock();
        if generation == offers.generation {
            offers.plans.clone_from(&plans);
            offers.plans_at = now_ms();
        }
        Ok(plans)
    }

    /// What is known of a plan. Null when nothing is.
    pub(crate) fn plan(&self, id: &str) -> Value {
        bk_base::json::by_id(&self.offers.lock().plans, id).cloned().unwrap_or_default()
    }

    /// The provider a choice names, when Botkins can't run it: never quietly another one, which could be billed.
    pub(crate) fn not_here(&self, ws: &Workspace, choice: &impl Json) -> Option<&'static str> {
        let provider = choice.filled("provider")?;
        let unknown = ws.services.get::<dyn Switches>().is_some_and(|switches| switches.unknown(provider));
        unknown.then(|| RAN_THEMSELVES.iter().find(|(id, _)| *id == provider).map_or("This model", |(_, name)| name))
    }

    /// The name of this choice's provider when it is switched off.
    pub(crate) fn switched_off(&self, ws: &Workspace, provider: &str) -> Option<String> {
        if let Some(name) = ws.services.get::<dyn Switches>().and_then(|switches| switches.switched_off(provider)) {
            return Some(name);
        }
        let plan = self.plan(provider);
        plan.no("enabled").then(|| plan.text("name").unwrap_or_default().to_owned())
    }

    /// What the catalog last said of a choice's model, without asking.
    pub(crate) fn known(&self, choice: &impl Json) -> Option<Value> {
        let provider = choice.filled("provider").unwrap_or("copilot");
        let model = choice.filled("model")?;
        self.offers.lock().models.iter().find(|entry| entry.text("id") == Some(model) && entry.text("provider") == Some(provider)).cloned()
    }

    /// What holds a model now, a quota or a sign-out: `{ key, kind, until, … }`.
    pub fn held(&self, choice: &Value) -> Option<Value> {
        self.holds.lock().held_for(choice, now_ms())
    }

    /// Notes how a request to a model went, for whoever asks models beside the turns.
    pub fn note_health(&self, choice: &Value, went_well: bool) {
        self.health.lock().record(choice, went_well, now_ms());
    }

    /// Whether a model failed too often lately to be asked first.
    pub fn is_unhealthy(&self, choice: &Value) -> bool {
        self.health.lock().unhealthy(choice, now_ms()).is_some()
    }

    /// How often a model failed lately, 0 to 1.
    pub fn failure_rate(&self, choice: &Value) -> f64 {
        self.health.lock().stats(choice, now_ms()).rate
    }

    /// How much a model can read, when that is known.
    pub(crate) fn known_window(&self, model: &Map) -> Option<u64> {
        let known = self.known(model).and_then(|entry| bk_models::details::meter_limit(&entry));
        known.or_else(|| model.number("contextWindow")).filter(|window| *window > 0.0).map(|window| window as u64)
    }

    /// A provider can change in the workspace without a notice from the harness.
    /// A listing already in flight must not make the previous catalog fresh again.
    pub(crate) fn invalidate_offers(&self) {
        let mut offers = self.offers.lock();
        offers.generation = offers.generation.wrapping_add(1);
        offers.plans_at = 0;
        offers.models_at = 0;
    }

    /// The harness, a plan or its models changed.
    pub(crate) fn harness_changed(self: &Arc<Self>, ws: &Workspace, what: &str) {
        if what != "status" {
            self.invalidate_offers();
        }
        ws.mark("providers");
    }

    /// Checks a choice of a model against what is offered, and gives it as it is kept.
    async fn checked(&self, value: &Value, computer: bool) -> Result<Map> {
        let mut options = Map::new();
        options.set("computerUse", computer.then_some(true));
        validate(&self.models(&options).await?, value)
    }

    /// Sets a choice of a model: the default (`global`), one for a kind of work, a bot's, a chat's
    /// or a bot's backup. Null clears it where there can be none.
    pub async fn set_model(self: &Arc<Self>, ws: &Arc<Workspace>, scope: &str, id: &Value, value: &Value, speed: Option<&Value>) -> Result<()> {
        let key = DEFAULTS.iter().find(|(name, _)| *name == scope).map(|(_, key)| *key);
        let given = !value.is_null();
        let mut value = value.clone();
        let asks_router = is_router(&value) || (value.text("model") == Some("router") && value.filled("provider").is_none());
        for (name, what) in [("computerUse", "a computer-use model or clear it with null."), ("avatar", "an avatar model or clear it with null for Automatic.")]
        {
            if scope == name {
                if !id.is_null() {
                    refuse!("Choose {what}");
                }
                if asks_router {
                    refuse!("Botkins Router can't be the {} model.", if name == "avatar" { "avatar" } else { "computer-use" });
                }
            }
        }
        let known_speed = |speed: &Value| speed.is_null() || matches!(speed.as_str(), Some("off" | "fast" | "ultrafast"));
        if speed.is_some_and(|speed| key.is_some() || scope == "botBackup" || !known_speed(speed)) {
            refuse!("Unknown fast mode or scope");
        }
        let ready = router_ready(&ws.read());
        if asks_router && ready {
            value.put("provider", "botkins-router");
        }
        let routed = is_router(&value);
        if routed {
            if !ROUTER_SCOPES.contains(&scope) {
                refuse!("Botkins Router can't be the {} model.", if scope == "botBackup" { "backup" } else { scope });
            }
            if !ready {
                refuse!("Turn on Botkins Router and choose its models in Settings › Models first.");
            }
        }
        // Checked before anything changes.
        let selection = if !given {
            None
        } else if routed {
            let level = value.text("reasoningEffort").unwrap_or("balanced").to_owned();
            if !crate::options::ROUTER_LEVELS.contains(&level.as_str()) {
                refuse!("The Botkins Router level is lite, balanced or ultra.");
            }
            json!({"provider": "botkins-router", "model": "router", "reasoningEffort": level}).as_object().cloned()
        } else {
            Some(self.checked(&value, scope == "computerUse").await?)
        };
        let changed: Vec<(String, Value)> = {
            let mut state = ws.write();
            if scope == "botBackup" {
                let Some(bot) = id.as_str().and_then(|id| state.bot_mut(id)) else { refuse!("Unknown bot") };
                bot.extra.set("backupModel", selection.map(Value::Object));
                return Ok(());
            }
            if let Some(key) = key {
                state.settings_mut().set(key, selection.map(Value::Object));
                return Ok(());
            }
            if scope == "global" && selection.is_none() && speed.is_none() {
                refuse!("Choose a global model");
            }
            let before = if scope == "chat" { Some(self.chosen_model(&state, rules::chat(&state, id.as_str().unwrap_or_default())?)) } else { None };
            let held = hold_turns(ws, &mut state, scope, id);
            match scope {
                "global" => {
                    if let Some(selection) = selection {
                        let settings = state.settings_mut();
                        settings.put("model", Value::Object(selection));
                        settings.drop_field("modelUnset");
                    }
                }
                "bot" => {
                    let id = id.as_str().unwrap_or_default();
                    rules::bot(&state, id)?;
                    if given || speed.is_none() {
                        keep_chat_defaults(&mut state, id, selection.as_ref());
                        if let Some(bot) = state.bot_mut(id) {
                            bot.model = selection;
                        }
                    }
                }
                "chat" => {
                    let id = id.as_str().unwrap_or_default();
                    if let Some(chat) = state.chat_mut(id).filter(|_| given || speed.is_none()) {
                        if selection.is_none() {
                            chat.extra.shift_remove("botModel");
                            for member in members(chat) {
                                member.drop_field("botModel");
                            }
                        }
                        chat.model = selection;
                    }
                }
                _ => refuse!("Unknown model scope"),
            }
            if let Some(speed) = speed {
                let speed = Some(speed.clone()).filter(|speed| !speed.is_null());
                match (scope, id.as_str()) {
                    ("global", _) => state.settings_mut().set("fastMode", speed),
                    ("bot", Some(id)) => state.bot_mut(id).into_iter().for_each(|bot| bot.extra.set("fastMode", speed.clone())),
                    (_, Some(id)) => state.chat_mut(id).into_iter().for_each(|chat| chat.extra.set("fastMode", speed.clone())),
                    _ => {}
                }
            }
            moved_turns(&state, &held);
            match (before, id.as_str()) {
                (Some(before), Some(id)) => vec![(id.to_owned(), before)],
                // A new default reaches a chat in the middle of a reply: it says so there, as a change of its own does.
                _ => held.into_iter().map(|held| (held.turn.chat_id.clone(), held.before)).collect(),
            }
        };
        for (chat, before) in changed {
            self.note_switch(ws, &chat, &before, "picker").await;
        }
        Ok(())
    }

    /// Writes a change of model in the chat, as a line between its messages.
    pub(crate) async fn note_switch(&self, ws: &Arc<Workspace>, id: &str, from: &Value, cause: &str) {
        let speaks = |chat: &Chat| !chat.messages.is_empty() && !chat.extra.truthy("helper") && !chat.extra.truthy("temporary");
        if !ws.read().chat(id).is_some_and(speaks) {
            return;
        }
        let catalog = self.catalog(ws).await;
        let mut state = ws.write();
        let Some(chat) = state.chat(id) else { return };
        let to = self.chosen_model(&state, chat);
        let next = cause == "picker" && pinned(&state, chat, "turnModel").is_some();
        let switch = bk_talk::model_switch::Switch { catalog: &catalog, cause, time: Some(now_ms()), scope: Some(chat_model::scope(&state, chat)), next };
        let Some(line) = model_switch_message(from, &to, switch) else { return };
        self.break_cache(ws, &mut state, id, "model_switch", &to);
        if let Some(chat) = state.chat_mut(id) {
            chat.messages.push(line);
            chat.extra.shift_remove("routerShown");
            for member in members(chat) {
                member.drop_field("routerShown");
            }
        }
    }

    /// Writes down the model a turn really runs on, and through what.
    pub(crate) fn note_model(&self, ws: &Workspace, turn: &Turn, session: &crate::session::Session) {
        let choice = turn.state().more.at("route").at("choice").clone();
        let mut model = Map::new();
        model.set("model", choice.text("model"));
        model.put("provider", provider_of(&choice));
        model.set("reasoningEffort", session.model.filled("reasoningEffort"));
        model.put("harness", session.harness.clone());
        turn.change_run(&mut ws.write(), |run| run.model = Some(model));
    }
}

/// A choice as it is kept, when the catalog offers it with that thinking level. A model may be named
/// by the id an alias stands for: it is kept under the plan's own.
/// Whether a choice leaves the model to its plan in a way Botkins can't run.
pub(crate) fn picks_for_me(choice: &impl Json) -> bool {
    let provider = choice.filled("provider").unwrap_or("copilot");
    choice.filled("model").is_some_and(|model| PICK_FOR_ME.contains(&(provider, model)))
}

/// The model that runs in place of such a choice: the one the plan recommends, else its first. None
/// for an ordinary model, for a name the plan does offer, and while the plan's models aren't known.
fn stand_in<'a>(catalog: &'a [Value], choice: &impl Json) -> Option<&'a Value> {
    if !picks_for_me(choice) {
        return None;
    }
    let provider = choice.filled("provider").unwrap_or("copilot");
    let offered = || catalog.iter().filter(move |model| model.text("provider") == Some(provider) && !model.no("available"));
    if offered().any(|model| model.text("id") == choice.filled("model")) {
        return None;
    }
    offered().find(|model| model.truthy("recommended")).or_else(|| offered().next())
}

/// Puts the stand-in into a choice that is about to run. What is saved stays as it is.
pub(crate) fn take_stand_in(catalog: &[Value], choice: &mut Map) {
    let Some(model) = stand_in(catalog, choice) else { return };
    choice.set("model", model.text("id"));
    choice.set("source", model.filled("source"));
    if !choice.at("reasoningEffort").is_null() && !model.list("efforts").contains(choice.at("reasoningEffort")) {
        choice.drop_field("reasoningEffort");
    }
}

pub(crate) fn validate(catalog: &[Value], choice: &Value) -> Result<Map> {
    // Such a choice from before (an older phone, a folder of the app's) is kept as the person made it.
    if stand_in(catalog, choice).is_some() {
        let mut kept = Map::new();
        kept.set("model", choice.filled("model"));
        kept.set("provider", choice.filled("provider"));
        kept.set("reasoningEffort", choice.filled("reasoningEffort"));
        return Ok(kept);
    }
    let fits = |model: &&Value| ["provider", "source"].iter().all(|key| choice.filled(key).is_none_or(|value| model.text(key) == Some(value)));
    let id = choice.filled("model");
    let named = |key: &str| id.and_then(|id| catalog.iter().filter(fits).find(|model| model.text(key) == Some(id)));
    let Some(model) = named("id").or_else(|| named("resolvedModel")).filter(|model| model.truthy("available")) else {
        refuse!("That model is unavailable in your account.");
    };
    let effort = choice.at("reasoningEffort");
    if !effort.is_null() && !model.list("efforts").contains(effort) {
        refuse!("That thinking level is unavailable for {}.", model.text("name").unwrap_or_default());
    }
    let mut kept = Map::new();
    kept.set("model", model.text("id"));
    kept.set("provider", model.filled("provider"));
    kept.set("source", model.filled("source"));
    kept.set("reasoningEffort", effort.as_str().filter(|effort| !effort.is_empty()));
    Ok(kept)
}

fn members(chat: &mut Chat) -> impl Iterator<Item = &mut Value> {
    let members = chat.extra.get_mut("members").and_then(Value::as_object_mut);
    members.into_iter().flat_map(|members| members.values_mut()).filter(|member| member.is_object())
}

pub(crate) fn router_ready(state: &State) -> bool {
    let router = state.settings().at("router");
    router.yes("enabled") && !router.list("pool").is_empty()
}

/// A bot's new default leaves its chats on the model they had, until the person picks one there.
fn keep_chat_defaults(state: &mut State, bot: &str, selection: Option<&Map>) {
    let default = state.settings().at("model").clone();
    let previous = state.bot(bot).and_then(|bot| object(bot.model.as_ref())).unwrap_or_else(|| default.clone());
    let next = object(selection).unwrap_or(default);
    let same = |key: &str| previous.at(key) == next.at(key);
    if !previous.is_object() || (same_choice(&previous, &next) && same("source") && same("reasoningEffort") && same("harness")) {
        return;
    }
    let follows = |chat: &Chat| {
        let ordinary = chat.model.is_none() && !chat.extra.truthy("helper") && !chat.extra.truthy("temporary");
        let own = if rules::is_group(chat) {
            chat.bot_ids.iter().flatten().any(|id| id == bot) && !chat.extra.at("members").at(bot).truthy("botModel")
        } else {
            chat.bot_id == bot && !chat.extra.truthy("botModel")
        };
        ordinary && own
    };
    state.change_chats(follows, |chat| {
        if rules::is_group(chat) {
            let member = chat.extra.object_mut("members").entry(bot).or_insert_with(|| json!({"seen": 0, "established": false}));
            member.put("botModel", previous.clone());
        } else {
            chat.extra.put("botModel", previous.clone());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> Vec<Value> {
        vec![
            json!({"provider": "copilot", "id": "gpt-6", "efforts": ["low"], "available": true}),
            json!({"provider": "copilot", "id": "claude-sonnet-5", "efforts": ["high"], "source": "copilot-api", "recommended": true, "available": true}),
        ]
    }

    #[test]
    fn auto_saved_before_runs_on_the_recommended_model_and_stays_saved() {
        let saved = json!({"provider": "copilot", "model": "auto", "reasoningEffort": "low"});
        let mut running = saved.as_object().cloned().unwrap_or_default();
        take_stand_in(&plan(), &mut running);
        assert_eq!(Value::Object(running), json!({"provider": "copilot", "model": "claude-sonnet-5", "source": "copilot-api"}));
        assert_eq!(validate(&plan(), &saved).map(Value::Object).ok(), Some(saved));
        // Without a provider it is Copilot's, from before there were several.
        let mut old = json!({"model": "auto"}).as_object().cloned().unwrap_or_default();
        take_stand_in(&plan(), &mut old);
        assert_eq!(old.filled("model"), Some("claude-sonnet-5"));
        // An ordinary model, and a plan whose list isn't known, are left alone.
        for (catalog, choice) in [(plan(), json!({"provider": "copilot", "model": "gpt-6"})), (Vec::new(), json!({"provider": "copilot", "model": "auto"}))] {
            let mut running = choice.as_object().cloned().unwrap_or_default();
            take_stand_in(&catalog, &mut running);
            assert_eq!(Value::Object(running), choice);
        }
        assert!(validate(&plan(), &json!({"provider": "copilot", "model": "gone"})).is_err());
    }
}
