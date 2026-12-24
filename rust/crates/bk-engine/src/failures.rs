//! Mending a turn that failed: a conversation too long for its model, a connection that broke, a
//! provider's content filter, a limit that ran out.
//!
//! Each is tried once for a turn (and a bot, in a group chat). The run says what was done, and so
//! does a line in the chat where another model answers. What can't be mended ends the turn, with a
//! sentence that says why.
//!
//! Follows `recoverPayloadTooLarge`, `retryConnection`, `retryFiltered`, `retryHeld`, `backupPlan`
//! and `holdGate` in desktop/desktop/workspace.mjs.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Turn, Workspace, rules};
use bk_models::content_filter::is_content_filter_error;
use bk_models::failover::{Needs, capability_parity, hold_ends, hold_kind_of, is_request_too_large, normalize_backup, same_choice};
use bk_proto::session::failure;
use regex::Regex;

use crate::{
    TurnEngine,
    harness::Failure,
    holder::Holder,
    session::Session,
    turn::{command_line, note_step},
};

/// A turn runs again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Again {
    /// Whether the session it had can stay warm.
    pub keeps_session: bool,
}

/// The code of a turn that never reached its model, because the model is on hold.
const HELD: &str = "BOTKINS_MODEL_HELD";

/// What a turn's state has when a failure that isn't mended is told in other words than its own.
const DETAILS: [&str; 3] = ["engineDetail", "filterDetail", "failoverDetail"];

/// What the person is told of a failure.
pub(crate) fn told<'a>(more: &'a Map, error: &'a Failure) -> &'a str {
    if is_request_too_large(&error.as_value()) {
        return "This message or its attachments are too large to send. Remove large files or split it up.";
    }
    DETAILS.iter().find_map(|detail| more.text(detail)).unwrap_or_else(|| error.message())
}

/// What a backup model can do for a turn.
enum Backup {
    None,
    /// One is set, and can't stand in: why.
    Refused(String),
    Use {
        choice: Map,
        name: String,
    },
}

fn started_command(recovery: &Value) -> bool {
    recovery.truthy("commandStarted") && !recovery.truthy("input")
}

fn short(text: &str) -> String {
    js::head(text, 300).to_owned()
}

impl TurnEngine {
    /// Tries to mend what a turn failed on. Gives nothing when the turn is over.
    pub(crate) async fn mend(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: Option<&Session>,
        error: &Failure,
        bot: &str,
        holder: &Holder,
    ) -> Option<Again> {
        for detail in DETAILS {
            turn.state().more.shift_remove(detail);
        }
        // Up to the last word: it was saved a moment ago at the latest.
        self.keep_draft(&mut ws.write(), turn, false);
        let checks = turn.run(&ws.read(), |run| run.extra.at("recovery").truthy("proactiveCheck")).unwrap_or(false);
        if !checks {
            if let Some(again) = self.mend_size(ws, turn, session, error, bot, holder).await {
                return Some(again);
            }
            if let Some(again) = self.mend_filter(ws, turn, error, bot).await {
                return Some(again);
            }
        }
        if let Some(again) = self.mend_hold(ws, turn, error, bot).await {
            return Some(again);
        }
        self.mend_connection(ws, turn, error)
    }

    fn recovery(&self, ws: &Workspace, turn: &Turn) -> Value {
        turn.run(&ws.read(), |run| run.extra.at("recovery").clone()).unwrap_or_default()
    }

    fn change_recovery(&self, ws: &Workspace, turn: &Turn, change: impl FnOnce(&mut Map)) {
        turn.change_run(&mut ws.write(), |run| change(run.extra.object_mut("recovery")));
    }

    /// The conversation is too large for its gateway: it is summarized, and when that isn't enough,
    /// goes on in a new session with what was said last.
    async fn mend_size(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: Option<&Session>,
        error: &Failure,
        bot: &str,
        holder: &Holder,
    ) -> Option<Again> {
        if !is_request_too_large(&error.as_value()) {
            return None;
        }
        let recovery = self.recovery(ws, turn);
        if started_command(&recovery) {
            return None;
        }
        let member = matches!(holder, Holder::Member(_));
        // The first message of a chat that is too large is too large by itself.
        let has_past = {
            let state = ws.read();
            state.chat(&turn.chat_id).is_some_and(|chat| {
                let earlier =
                    |message: &bk_state::Message| message.run_id.as_deref() != Some(&turn.run_id) && matches!(message.role.as_str(), "assistant" | "user");
                chat.messages.iter().rev().any(earlier) || chat.extra.truthy("compacted") || holder.kept(&state, &turn.chat_id).truthy("forkContext")
            }) || state.run(&turn.run_id).is_some_and(|run| !run.steps.is_empty())
        };
        if !has_past {
            return None;
        }
        let stage = if member { recovery.at("payloadStages").text(bot) } else { recovery.text("payloadStage") };
        if stage == Some("rollover") {
            return None;
        }
        {
            let mut state = turn.state();
            state.more.put("retryReason", "payload");
            state.intent = "Compacting conversation".into();
        }
        ws.mark("live");
        let set = |stage: &str| {
            self.change_recovery(
                ws,
                turn,
                |recovery| if member { recovery.object_mut("payloadStages").put(bot, stage) } else { recovery.put("payloadStage", stage) },
            );
        };
        if stage.is_none()
            && let Some(session) = session
            && session.compact().await.is_ok()
        {
            if !turn.is_live() || ws.is_closing() {
                return None;
            }
            self.prompts.lock().stale(&session.key);
            set("compact");
            return Some(Again { keeps_session: true });
        }
        set("rollover");
        let mut state = ws.write();
        holder.keep(&mut state, &turn.chat_id, |kept| kept.put("restartSession", true));
        if let Some(chat) = state.chat_mut(&turn.chat_id).filter(|_| !member) {
            chat.extra.shift_remove("context");
        }
        Some(Again { keeps_session: false })
    }

    /// The harness went away under the turn, or lost its conversation: once, it is tried again. Not when it took a call with
    /// it that may have changed something: the reply would have it made a second time.
    fn mend_connection(&self, ws: &Workspace, turn: &Turn, error: &Failure) -> Option<Again> {
        static LOST: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)session is disconnected|session disconnected while waiting for a response|connection (?:got disposed|is closed)")
                .expect("a fixed pattern")
        });
        let recovery = self.recovery(ws, turn);
        if recovery.truthy("retried") || started_command(&recovery) {
            return None;
        }
        let gone = ["BOTKINS_PROVIDER_EXIT", failure::SESSION_LOST, "DISCONNECTED"].iter().any(|code| error.is(code)) || LOST.is_match(error.message());
        if !gone {
            return None;
        }
        if let Some(why) = crate::cut_off::taken_along(ws, turn) {
            turn.state().more.put("engineDetail", why);
            return None;
        }
        self.change_recovery(ws, turn, |recovery| recovery.put("retried", true));
        ws.mark("live");
        Some(Again { keeps_session: false })
    }

    /// The name people know a model by.
    fn model_name(&self, catalog: &[Value], choice: &Value) -> String {
        let id = choice.text("model").unwrap_or_default();
        let entry = catalog
            .iter()
            .find(|model| model.text("id") == Some(id) && choice.filled("provider").is_none_or(|provider| model.text("provider") == Some(provider)));
        entry.and_then(|model| model.text("name")).map_or_else(|| bk_models::names::friendly_model(id), str::to_owned)
    }

    fn route_choice(&self, ws: &Workspace, turn: &Turn) -> Value {
        let choice = turn.state().more.at("route").at("choice").clone();
        if choice.is_object() {
            return choice;
        }
        let state = ws.read();
        turn.see(&state, |chat| self.effective_model(ws, &state, chat))
    }

    /// A provider's filter cut the reply off. The same model would most likely be cut off again, so
    /// another provider's model that the person has set up answers it afresh, once.
    async fn mend_filter(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, error: &Failure, bot: &str) -> Option<Again> {
        if !is_content_filter_error(&error.as_value()) {
            return None;
        }
        let catalog = self.catalog(ws).await;
        let from = self.route_choice(ws, turn);
        let recovery = self.recovery(ws, turn);
        let earlier = recovery.at("filtered").at(bot);
        if let (Some(first), Some(second)) = (earlier.text("from"), earlier.text("to")) {
            turn.state().more.put(
                "filterDetail",
                format!("{first} and {second} were both blocked by their providers' content filters, so this reply stopped. Try rewording the request, or pick another model."),
            );
            return None;
        }
        if started_command(&recovery) {
            return None;
        }
        let configured: Vec<Value> = {
            let state = ws.read();
            let settings = state.settings();
            let own = |key: &str| {
                state
                    .bot(bot)
                    .map(|bot| if key == "model" { bot.model.clone().map_or(Value::Null, Value::Object) } else { bot.extra.at(key).clone() })
                    .unwrap_or_default()
            };
            [
                own("model"),
                settings.at("model").clone(),
                settings.at("routineModel").clone(),
                settings.at("subagentModel").clone(),
                own("backupModel"),
                settings.at("backupModel").clone(),
            ]
            .into_iter()
            .filter_map(|choice| if is_router(&choice) { ws.router().resolve(&state, &choice, state.chat(&turn.chat_id)) } else { Some(choice) })
            .collect()
        };
        let fits = |choice: &Value| {
            let provider = provider_of(choice);
            if choice.filled("model").is_none() || provider == provider_of(&from) || self.holds.lock().held_for(choice, now_ms()).is_some() {
                return None;
            }
            let offered = catalog.iter().find(|model| {
                model.text("id") == choice.text("model") && choice.filled("provider").is_none_or(|provider| model.text("provider") == Some(provider))
            })?;
            if !offered.truthy("available") {
                return None;
            }
            let mut next = Map::new();
            next.set("model", choice.text("model"));
            next.set("provider", choice.filled("provider"));
            next.set("reasoningEffort", choice.filled("reasoningEffort").filter(|effort| offered.texts("efforts").contains(effort)));
            Some(Value::Object(next))
        };
        let Some(fallback) = configured.iter().find_map(fits) else {
            let name = self.model_name(&catalog, &from);
            turn.state().more.put(
                "filterDetail",
                format!("{name}'s provider blocked this reply with its content filter, and no model on another provider is set up to try instead. Set a bot or default model on another provider, or reword the request."),
            );
            return None;
        };
        let (first, second) = (self.model_name(&catalog, &from), self.model_name(&catalog, &fallback));
        let switched = json!({"from": first, "to": second});
        self.change_recovery(ws, turn, |recovery| {
            recovery.object_mut("filtered").put(bot, switched.clone());
            recovery.put("botId", bot);
            recovery.put("route", json!({"choice": fallback}));
            // The other model answers the request afresh. It never goes on with text a filter cut.
            recovery.shift_remove("draft");
        });
        turn.state().live.stream.clear();
        let line = format!("{first}'s provider blocked this reply with its content filter, so {second} is answering instead.");
        self.say_switch(ws, turn, bot, "filter", &line, json!({"botId": bot, "from": first, "to": second, "reason": "content_filter"}));
        turn.state().more.put("retryReason", "filter");
        Some(Again { keeps_session: true })
    }

    /// Writes a change of model in the chat and in the run.
    fn say_switch(&self, ws: &Workspace, turn: &Turn, bot: &str, kind: &str, line: &str, fallback: Value) {
        let mut state = ws.write();
        let group = state.chat(&turn.chat_id).is_some_and(rules::is_group);
        let named = group.then_some(bot);
        if let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) {
            chat.messages.push(command_line(Some(&run.id), named, line));
            note_step(run, kind, line, named);
            run.extra.list_mut("fallbacks").push(fallback);
        }
    }

    fn hold_reason(hold: &Value) -> &'static str {
        if hold.text("kind") == Some("signed_out") {
            "'s provider isn't signed in"
        } else if hold.text("provider") == Some("claude") && !hold.truthy("resetAt") {
            " is temporarily rate limited"
        } else {
            " has reached its usage limit"
        }
    }

    /// The model that stands in for one that can't answer: the bot's own backup, else the person's.
    async fn backup(&self, ws: &Arc<Workspace>, bot: &str, from: &Value, needs: &Value, delegated: bool) -> Backup {
        let backup = {
            let state = ws.read();
            let own = state.bot(bot).map(|bot| bot.extra.at("backupModel").clone()).filter(Value::is_object);
            own.unwrap_or_else(|| state.settings().at("backupModel").clone())
        };
        if backup.filled("model").is_none() {
            return Backup::None;
        }
        let catalog = self.catalog(ws).await;
        let same = |model: &&Value, key: &str| backup.filled(key).is_none_or(|value| model.text(key) == Some(value));
        let offered = catalog
            .iter()
            .find(|model| model.text("id") == backup.text("model") && same(model, "provider") && same(model, "source"))
            .cloned()
            .unwrap_or_default();
        let name = offered.text("name").map_or_else(|| bk_models::names::friendly_model(backup.text("model").unwrap_or_default()), str::to_owned);
        let keyed = with_provider(&backup);
        if same_choice(&keyed, from) {
            return Backup::Refused("The backup model is this same model.".into());
        }
        if self.not_here(ws, &backup).is_some() {
            return Backup::Refused(format!("The backup model, {name}, doesn't run in Botkins any more."));
        }
        if let Some(off) = self.switched_off(ws, &provider_of(&backup)) {
            return Backup::Refused(format!("The backup model, {name}, is on {off}, which is switched off."));
        }
        if let Some(held) = self.holds.lock().held_for(&keyed, now_ms()) {
            let why = if held.text("kind") == Some("quota") {
                format!(",{} too", Self::hold_reason(&held))
            } else {
                ", is on a provider that isn't signed in either".into()
            };
            return Backup::Refused(format!(
                "The backup model, {name}{why} (Botkins tries it again {}).",
                hold_ends(held.number("until").unwrap_or(0.0), now_ms(), None)
            ));
        }
        let provider = self.plan(&provider_of(&backup));
        if let Some(refusal) = capability_parity(&Needs::from_json(needs), &offered, &provider).message {
            return Backup::Refused(refusal);
        }
        let effort = from.at("reasoningEffort").clone();
        let choice = normalize_backup(&backup, &offered, if delegated { &Value::Null } else { &effort }, from.at("fastMode"));
        Backup::Use { choice: choice.as_object().cloned().unwrap_or_default(), name }
    }

    /// A model on hold isn't asked when a backup can stand in for it. With none, it is: its limit may
    /// be over already.
    pub(crate) async fn hold_gate(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, model: &Map) -> std::result::Result<(), Failure> {
        let from = with_provider(&Value::Object(model.clone()));
        let Some(hold) = self.holds.lock().held_for(&from, now_ms()) else { return Ok(()) };
        let needs = turn.state().more.at("needs").clone();
        let delegated = turn.run(&ws.read(), |run| run.task_id.is_some() || run.extra.truthy("taskReviewId")).unwrap_or(false);
        if !matches!(self.backup(ws, bot, &from, &needs, delegated).await, Backup::Use { .. }) {
            return Ok(());
        }
        let until = bk_base::time::iso(hold.whole("until").unwrap_or(0));
        let error = Error::coded(HELD, format!("This model{}. It is on hold until {until}.", Self::hold_reason(&hold)));
        let Failure(said, cause) = Failure::from(error);
        Err(Failure(Box::new(said.with_data(json!({"hold": hold}))), cause))
    }

    /// A limit ran out, or a sign-in ended. The model is put on hold, and a backup that can do what
    /// the turn uses goes on with it, once.
    async fn mend_hold(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, error: &Failure, bot: &str) -> Option<Again> {
        let from = with_provider(&self.route_choice(ws, turn));
        let told = error.as_value();
        let preempted = error.is(HELD);
        let (kind, hold) = if preempted {
            let hold = told.at("hold").clone();
            (hold.text("kind")?.to_owned(), hold)
        } else {
            let kind = hold_kind_of(&told, from.text("provider"))?.to_owned();
            let recorded = self.holds.lock().record(&kind, &from, Some(error.message()), told.number("resetAt"), now_ms());
            let hold = recorded.unwrap_or_else(|error| {
                tracing::warn!("A model's hold can't be kept: {error}");
                None
            });
            ws.mark("modelHolds");
            (kind, hold?)
        };
        let catalog = self.catalog(ws).await;
        let name = self.model_name(&catalog, &from);
        let why = Self::hold_reason(&hold);
        let later = format!(" (Botkins tries it again {})", hold_ends(hold.number("until").unwrap_or(0.0), now_ms(), None));
        let recovery = self.recovery(ws, turn);
        let earlier = recovery.at("failover").at(bot);
        if let (Some(first), Some(second)) = (earlier.text("from"), earlier.text("to")) {
            let detail = format!("{first}{}, and {second} couldn't answer either: {}", Self::hold_reason(earlier), short(error.message()));
            turn.state().more.put("failoverDetail", detail);
            return None;
        }
        if started_command(&recovery) {
            return None;
        }
        let needs = turn.state().more.at("needs").clone();
        let delegated = turn.run(&ws.read(), |run| run.task_id.is_some() || run.extra.truthy("taskReviewId")).unwrap_or(false);
        let (choice, to) = match self.backup(ws, bot, &from, &needs, delegated).await {
            // Nothing switches for a person who set no backup: the turn ends with the provider's words.
            Backup::None => return None,
            Backup::Refused(refusal) => {
                turn.state().more.put("failoverDetail", format!("{name}{why}{later}. {refusal}"));
                return None;
            }
            Backup::Use { choice, name } => (choice, name),
        };
        let switched = json!({"from": name, "to": to, "kind": kind, "provider": from.at("provider"), "resetAt": hold.at("resetAt")});
        self.change_recovery(ws, turn, |recovery| {
            recovery.object_mut("failover").put(bot, switched.clone());
            recovery.put("botId", bot);
            recovery.put("route", json!({"choice": choice}));
            // A turn that never reached its model starts afresh. One cut off partway goes on.
            if preempted {
                recovery.shift_remove("draft");
            }
        });
        if preempted {
            turn.state().live.stream.clear();
        }
        let line = format!("{name}{why}{later}, so {to} is answering instead.");
        self.say_switch(ws, turn, bot, "failover", &line, json!({"botId": bot, "from": name, "to": to, "reason": kind}));
        turn.change_run(&mut ws.write(), |run| {
            let mut step = json!({"kind": "failover", "from": name, "to": to, "reason": kind, "status": "done", "finished": now_ms()});
            step.set("model", choice.filled("model"));
            step.set("provider", choice.filled("provider"));
            route_step(run, step);
        });
        turn.state().more.put("retryReason", "failover");
        Some(Again { keeps_session: true })
    }

    /// Refuses a choice that can't answer: none at all, a router with no models, a plan that is
    /// switched off.
    pub(crate) async fn check_model(&self, ws: &Arc<Workspace>, model: &Map) -> Result<()> {
        if is_router(&Value::Object(model.clone())) {
            refuse!("Botkins Router has no model to run on. Choose its models in Settings › Models, or pick another model for this chat.");
        }
        if model.filled("model").is_none() {
            refuse!("No model selected for this session.");
        }
        if let Some(name) = self.not_here(ws, model) {
            refuse!("{name} doesn't run in Botkins any more. Choose another model for this chat.");
        }
        self.know_plans(ws).await;
        if let Some(name) = self.switched_off(ws, &provider_of(&Value::Object(model.clone()))) {
            refuse!("{name} is switched off. Choose another model for this chat, or switch {name} on in Settings › Model providers.");
        }
        Ok(())
    }

    /// The models on hold, the one that is free first before the others.
    pub fn holds_shown(&self) -> Vec<Value> {
        self.holds.lock().list(now_ms()).unwrap_or_default()
    }

    pub fn clear_hold(&self, ws: &Workspace, key: &str) -> Result<Vec<Value>> {
        static KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:model|provider):[^\s]{1,200}$").expect("a fixed pattern"));
        if !KEY.is_match(key) {
            refuse!("Choose a hold to clear.");
        }
        let left = self.holds.lock().clear(key, now_ms())?;
        ws.mark("modelHolds");
        Ok(left)
    }
}

/// Whether a choice is the router, which stands for one of its models.
pub(crate) fn is_router(choice: &Value) -> bool {
    choice.text("provider") == Some("botkins-router")
}

/// The plan a choice is on. One without a provider is from before there were several: Copilot's.
pub(crate) fn provider_of(choice: &Value) -> String {
    choice.filled("provider").unwrap_or("copilot").to_owned()
}

fn with_provider(choice: &Value) -> Value {
    let mut choice = choice.clone();
    choice.put("provider", provider_of(&choice));
    choice
}

/// The steps of a run's route that are kept.
const MOST_ROUTE: usize = 24;

/// Adds a step to the way a turn's work went, which the chat and its inspector show.
pub(crate) fn route_step(run: &mut bk_state::Run, step: Value) {
    let route = run.extra.list_mut("route");
    let mut entry = Map::new();
    entry.put("id", format!("{}-{}", step.text("kind").unwrap_or_default(), route.len() + 1));
    entry.put("started", now_ms());
    entry.put("status", "running");
    entry.extend(step.as_object().cloned().unwrap_or_default());
    route.push(Value::Object(entry));
    let over = route.len().saturating_sub(MOST_ROUTE);
    route.drain(..over);
}
