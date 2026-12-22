//! The Proactive agent as a part of the host: what it answers, shows and listens to, and how one check runs.
//!
//! Follows the way `workspace.mjs` runs a proactive check in `executeTurn` (the propose / follow-up / refresh round, the decision in
//! its `finally`) and the handlers of `runtime.mjs` for `setProactiveChatMode`, `setBotProactive`, `proactiveAct`, `proactiveTraces` and
//! `proactiveTrace`. The turn itself belongs to the engine: it opens the session, asks [`bk_core::Proactive::check`] for the text to
//! post, and tells `proactive.turn` when the run is over.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, time};
use bk_core::{AskSession, Briefing, Call, Event, Feature, Proactive, Registry, Turn, Workspace};
use bk_memory::{
    ground::{Alone as NoNeighbours, Neighbours},
    guard::strip_precise_location_lines,
    live::Live,
    profile_files::prompt_profile_context,
    synthesis::{SYNTHESIS_MAX_BYTES, WHOLE_PERSONAL_CONTEXT_MAX_BYTES, apply_whole_context_cap, render_synthesis_context},
};
use bk_state::{Chat, State};
use tokio_util::sync::CancellationToken;

use crate::agent::{Agent, OWNER};
use crate::automation::AutomationMetrics;
use crate::check::{Check, SILENT, SourceWindow, is_silent};
use crate::learning::proposals_from;
use crate::outside::{Alone, Around};
use crate::traces::{Cards, Store, find_trace, prune_all_traces, query_traces};
use crate::verifier::Upkeep;

/// What the agent leans on besides the workspace. Every part has the answer of a host without it.
#[derive(Clone)]
pub struct Links {
    /// The routines, chats, board, memory and policy it asks of.
    pub around: Arc<dyn Around>,
    /// The reviewer's model.
    pub upkeep: Arc<dyn Upkeep>,
    /// What memory is told when a profile file changes (stale prompts and the like).
    pub neighbours: Arc<dyn Neighbours>,
}

/// The first line of the card a check became, read from what is the owner's alone (`resolveAuthorizedCardText`). For a
/// search by words only: it is never written to the traces.
struct SeenCards<'a> {
    around: &'a dyn Around,
    state: &'a State,
}

impl Cards for SeenCards<'_> {
    fn text(&self, bot: &str, entry: &Value) -> String {
        let delivery = entry.at("delivery");
        let outcome = entry.text("outcome");
        if !(outcome == Some("alerted") || outcome == Some("silent") && delivery.text("to") == Some("feed")) {
            return String::new();
        }
        let run = entry.filled("runId");
        if let Some(item) = delivery.filled("itemId") {
            let board = self.state.key("board").as_array();
            let Some(item) = board.and_then(|board| board.iter().find(|row| row.text("id") == Some(item) && row.text("botId") == Some(bot))) else {
                return String::new();
            };
            if run.is_some() && item.filled("proactiveRunId").is_some_and(|other| Some(other) != run) {
                return String::new();
            }
            let words: Vec<&str> = ["title", "summary"].into_iter().filter_map(|key| item.filled(key)).collect();
            return js::head(&js::one_line(&words.join(" ")), 240).to_owned();
        }
        let Some(chat) = delivery.filled("chatId").and_then(|id| self.state.chat(id)) else { return String::new() };
        if chat.bot_id != bot || chat.extra.truthy("channel") || chat.person() != OWNER || self.around.invited(self.state, &chat.id) {
            return String::new();
        }
        let message = chat.messages.iter().rev().find(|message| {
            message.role == "assistant"
                && match message.extra.at("alert").filled("runId") {
                    Some(alert) => Some(alert) == run,
                    None => message.extra.filled("proactiveRunId") == run || message.run_id.as_deref() == run,
                }
        });
        let first = message.and_then(|message| message.text.as_deref()).and_then(|text| text.split('\n').next()).unwrap_or_default();
        js::head(&js::one_line(first), 160).to_owned()
    }
}

/// A reviewer that has no model: a delivery that needs the audit is dropped.
struct NoModel;

impl Upkeep for NoModel {
    fn resolve_model<'a>(&'a self, _bot: &'a str, _pass: &'a Value) -> crate::util::Fut<'a, Result<Option<Value>, Error>> {
        Box::pin(async { Ok(None) })
    }
    fn run_pass<'a>(
        &'a self,
        _call: &'a crate::verifier::PassCall<'a>,
        _request: &'a crate::verifier::PassRequest,
    ) -> crate::util::Fut<'a, Result<crate::verifier::PassReply, Error>> {
        Box::pin(async { Err(Error::new("This host has no model for the check's review.")) })
    }
}

impl Default for Links {
    fn default() -> Self {
        Links { around: Arc::new(Alone), upkeep: Arc::new(NoModel), neighbours: Arc::new(NoNeighbours) }
    }
}

/// The Proactive agent and the counters of the drivers, as the host has them.
pub struct Proactively {
    me: Weak<Proactively>,
    ws: Weak<Workspace>,
    pub agent: Arc<Agent>,
    pub metrics: Arc<AutomationMetrics>,
}

/// Puts the agent in the host with nothing around it.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Proactively> {
    install_with(ws, registry, Links::default())
}

/// Puts the agent in the host: its calls, what it shows, and what it listens to. It has no timer of its own: the scheduler's tick
/// calls [`Agent::in_step`] and [`Agent::sync`] (at least every 30 seconds), a routine's tick calls [`Agent::wake`].
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, links: Links) -> Arc<Proactively> {
    let me = Arc::new_cyclic(|me| Proactively {
        me: me.clone(),
        ws: Arc::downgrade(ws),
        agent: Arc::new(Agent::new(links.around, links.upkeep, links.neighbours)),
        metrics: Arc::new(AutomationMetrics::new()),
    });
    ws.add_feature(me.clone());
    ws.put_proactive(me.clone());
    ws.services.put::<dyn bk_core::Automation>(me.metrics.clone());
    me.listen(ws);
    me.register(registry);
    me
}

/// The person a call is made for: the window and the command line may name one, a device is always its own person.
fn person_of(call: &Call, at: usize) -> String {
    match call.args.text(at) {
        Some(person) if call.caller.is_local() && !person.is_empty() => person.to_owned(),
        _ => call.caller.person.clone(),
    }
}

impl Proactively {
    /// Delivery is synchronous with the turn event, just before the trace is finalized.
    pub fn check_for_delivery(&self, run: &str) -> Option<Value> {
        self.agent.running.lock().get(run).map(|check| check.v.clone())
    }

    /// Hears when a run ends: a check's gets its log entry, any other turn finishes the follow-through of an alert.
    fn listen(&self, ws: &Arc<Workspace>) {
        let me = self.me.clone();
        ws.events.on(move |ws, event| {
            let Some(me) = me.upgrade() else { return };
            match event {
                Event::Told { name: "proactive.turn", about } => me.finish_check(ws, about),
                Event::Told { name: "chat.reaction", about } => me.reacted(ws, about),
                Event::Turn { chat, run } => me.turn_ended(ws, chat, run),
                _ => {}
            }
        });
    }

    fn turn_ended(&self, ws: &Arc<Workspace>, chat: &str, run: &str) {
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        let Some(run) = state.run(run) else { return };
        if run.extra.truthy("proactive") || run.is_working() {
            return;
        }
        let (id, status) = (run.id.clone(), run.status.clone());
        self.agent.follow_through(state, chat, &id, &status);
    }

    fn finish_check(&self, ws: &Arc<Workspace>, about: &Value) {
        let Some(run) = about.filled("runId") else { return };
        // What the check decided stays in memory: only the wake that was reserved is on the run.
        let check = self.agent.running.lock().remove(run).or_else(|| about.get("proactiveCheck").filter(|check| check.is_object()).cloned().map(Check::new));
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        self.agent.finished(ws, state, run, check.as_ref());
    }

    /// A thumb on a message: the recipient's own vote teaches their own check.
    fn reacted(&self, ws: &Arc<Workspace>, about: &Value) {
        let (Some(chat), Some(run), Some(person), Some(emoji)) = (about.filled("chatId"), about.filled("runId"), about.filled("person"), about.text("emoji"))
        else {
            return;
        };
        // The skin tone and the emoji form of a thumb do not make another one.
        let thumb: String = emoji.chars().filter(|ch| !('\u{1F3FB}'..='\u{1F3FF}').contains(ch) && *ch != '\u{FE0F}').collect();
        let vote = match thumb.as_str() {
            "👍" => Some("up"),
            "👎" => Some("down"),
            _ => None,
        };
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        let Some(bot) = state.chat(chat).map(|chat| chat.bot_id.clone()) else { return };
        if self.agent.around.learning_policy().is_none() || (person == OWNER && about.yes("ownerOnly")) {
            self.agent.feedback(ws, state, &bot, run, person, vote);
        }
    }

    fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("The host is closing."))
    }

    /// A standing rule the person stated, kept in the bot's preferences (`ws.proactive.learn`), for the memory tool `proactive_rule`.
    pub fn learn_rule(&self, bot: &str, rule: &str, topic: &str) -> std::result::Result<Value, String> {
        let ws = self.workspace().map_err(|error| error.message().to_owned())?;
        let learned = self.agent.learn(&ws, &ws.read(), bot, rule, topic).map_err(|error| error.message().to_owned());
        self.agent.replay(&ws);
        learned
    }

    /// The bot's recent checks, for the memory tool `proactive_trace`.
    pub fn traces(&self, bot: &str, args: &Value) -> Vec<Value> {
        self.trace_query(bot, args).unwrap_or_default()
    }

    fn trace_query(&self, bot: &str, query: &Value) -> Result<Vec<Value>> {
        let ws = self.workspace()?;
        let state = ws.read();
        if state.bot(bot).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        let known = |id: &str| state.bot(id).is_some();
        let store = Store { dir: ws.dir(), known: &known };
        let cards = SeenCards { around: &*self.agent.around, state: &state };
        query_traces(&store, &cards, bot, query, time::now_ms())
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.answer("setProactiveChatMode", move |call| {
            let mut state = call.ws.write();
            me.agent.set_chat_mode(&mut state, call.args.text(0).unwrap_or_default(), &person_of(call, 1))?;
            Ok(Value::Null)
        });
        let me = self.clone();
        registry.answer("setBotProactive", move |call| {
            let id = call.args.text(0).unwrap_or_default();
            let changed = me.agent.set_bot(&call.ws, &mut call.ws.write(), id, call.args.at(1), &person_of(call, 2));
            me.agent.replay(&call.ws);
            changed
        });
        let me = self.clone();
        // What a person does with an alert they were sent: "take" or "alternative" starts a normal turn with the chosen offer and gives
        // that chat's id, "later" holds what it was about back for a day. Only the person it was for has it.
        registry.answer("proactiveAct", move |call| {
            me.agent.act(
                &call.ws,
                call.args.text(0).unwrap_or_default(),
                call.args.text(1).unwrap_or_default(),
                call.args.text(2).unwrap_or_default(),
                &person_of(call, 3),
            )
        });
        let me = self.clone();
        registry.work("proactiveTraces", move |call| {
            let bot = call.args.text(0).unwrap_or_default();
            Ok(Value::Array(me.trace_query(bot, call.args.at(1))?))
        });
        let me = self.clone();
        registry.work("proactiveTrace", move |call| {
            let bot = call.args.text(0).unwrap_or_default();
            let state = call.ws.read();
            if state.bot(bot).is_none() {
                return Err(Error::new("Unknown bot"));
            }
            let known = |id: &str| state.bot(id).is_some();
            let store = Store { dir: call.ws.dir(), known: &known };
            let _ = &me;
            Ok(find_trace(&store, bot, call.args.at(1), time::now_ms())?.unwrap_or(Value::Null))
        });
        let me = self.clone();
        // The computer's switch, and each bot that has settings, as the apps' snapshot shows them.
        registry.show("proactive", &["proactive", "settings", "bots", "chats"], move |ws, state| me.agent.views(ws, state));
    }

    /// Asks the model and reads what it proposes. A reply that is no proposal gets one more chance to be short and plain.
    async fn propose(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, ask: &AskSession, check: &mut Check, prompt: String) -> Result<Value> {
        let reply = SourceWindow::lend(turn, check, ask(prompt)).await?;
        match proposals_from(&Value::String(reply)) {
            Err(error)
                if error.code() == Some("INVALID_PROACTIVE_PACKET")
                    && turn.is_live()
                    && !ws.is_closing()
                    && self.agent.still_current(ws, &turn.chat_id, check) =>
            {
                let retry = SourceWindow::lend(turn, check, ask("Your reply was incomplete. Return just the alert as short plain text, or [SILENT] if you chose not to notify. Do not include tool results, internal notes or action prompts.".to_owned())).await?;
                proposals_from(&Value::String(retry))
            }
            found => found,
        }
    }

    /// One check, from the first question to the text to post (or none). Nothing is held across a wait, and a check that was cut off
    /// by a restart goes on or ends silently: what was posted already is never posted twice.
    async fn run_check(&self, ws: Arc<Workspace>, turn: Arc<Turn>, ask: AskSession) -> Result<Option<String>> {
        let agent = &self.agent;
        let (chat_id, bot) = (turn.chat_id.clone(), turn.bot_id.clone());
        let saved = turn.run(&ws.read(), |run| run.extra.at("recovery").at("proactiveCheck").clone()).unwrap_or(Value::Null);
        if !saved.is_object() {
            return Ok(None);
        }
        let mut check = Check::new(saved);
        if turn.recovering {
            // A turn the restart cut off may have written its reply before the check was over.
            let state = ws.read();
            let said = state.chat(&chat_id).is_some_and(|chat| {
                chat.messages.iter().any(|m| m.run_id.as_deref() == Some(turn.run_id.as_str()) && m.role == "assistant" && !m.interim.unwrap_or(false))
            });
            let delivered = state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("delivery"));
            if said || delivered {
                return Ok(None);
            }
        }
        let may_propose = |check: &Check| {
            let state = ws.read();
            ws.active.is(&turn)
                && turn.is_live()
                && !ws.is_closing()
                && state.chat(&chat_id).is_some_and(|chat| agent.current(&ws, &state, chat, check.person(), bk_base::time::now_ms()))
        };
        let mut proposals: Option<Value> = None;
        if may_propose(&check) {
            check.v.put("live", json!([]));
            {
                let mut state = ws.write();
                agent.refresh_evidence(&ws, &mut state, &bot, &mut check);
            }
            let first = {
                let state = ws.read();
                agent.prompt(&ws, &state, &bot, &mut check)
            };
            let mut found = self.propose(&ws, &turn, &ask, &mut check, first).await?;
            if may_propose(&check) {
                let follow = {
                    let state = ws.read();
                    agent.source_follow_up(&ws, &state, &chat_id, &check, &found).map(str::to_owned)
                };
                if let Some(follow) = follow {
                    found = self.propose(&ws, &turn, &ask, &mut check, follow).await?;
                }
                if may_propose(&check) {
                    if let Some(update) = agent.refresh_sources(&ws, &turn, &mut check, &found).await.filter(|_| may_propose(&check)) {
                        found = self.propose(&ws, &turn, &ask, &mut check, update).await?;
                    }
                    proposals = Some(found);
                }
            }
            if proposals.is_none() && !may_propose(&check) {
                return Ok(None);
            }
        }
        // A reread can retain a tool and its originating turn. No further reads are allowed once
        // proposals are final. The verifier needs only the observations.
        check.rereads.clear();
        let proposals = proposals.unwrap_or_else(|| json!({"candidates": []}));
        let cancel: CancellationToken = turn.cancel.clone();
        let reply = match agent.decide(&ws, &chat_id, &mut check, &proposals, &cancel).await {
            Ok(reply) => reply,
            // Provider errors can contain private evidence. Report the failure without consuming this wake.
            Err(_) => return Err(Error::new("The proactive check could not finish. The next check can try again.")),
        };
        if ws.is_closing() || !turn.is_live() {
            return Ok(None);
        }
        let duplicate = {
            let mut state = ws.write();
            if !ws.active.is(&turn) || !turn.is_live() {
                return Ok(None);
            }
            !is_silent(&reply) && agent.duplicate_at_delivery(&mut state, &mut check)
        };
        let silent = is_silent(&reply) || duplicate;
        agent.running.lock().insert(turn.run_id.clone(), check);
        Ok((!silent).then_some(reply))
    }
}

impl Feature for Proactively {
    fn migrate(&self, state: &mut State) {
        self.agent.migrate(state);
    }

    fn start(&self, ws: &Arc<Workspace>) {
        {
            let mut guard = ws.write();
            let state: &mut State = &mut guard;
            self.agent.move_preferences(ws, state);
            self.agent.sync(ws, state, time::now_ms());
        }
        self.agent.replay(ws);
        prune_regularly(ws);
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        for chat in chats {
            self.agent.routine_removed(state, chat);
        }
    }

    fn bot_goes(&self, _ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        self.agent.drop_bot(state, bot);
    }
}

/// How often old traces are dropped from a host that stays open.
const PRUNE_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// Drops what is older than a month from every bot's traces, now and then every six hours.
fn prune_regularly(ws: &Arc<Workspace>) {
    let (held, closing) = (Arc::downgrade(ws), ws.closing().clone());
    tokio::spawn(async move {
        let mut every = tokio::time::interval(PRUNE_EVERY);
        loop {
            tokio::select! {
                () = closing.cancelled() => return,
                _ = every.tick() => {}
            }
            let Some(ws) = held.upgrade() else { return };
            // Files of every bot: not on the threads that answer.
            let _ = tokio::task::spawn_blocking(move || {
                let bots: Vec<String> = ws.read().bots().iter().map(|bot| bot.id.clone()).collect();
                let known = |id: &str| bots.iter().any(|bot| bot == id);
                prune_all_traces(&Store { dir: ws.dir(), known: &known }, &bots, time::now_ms());
            })
            .await;
        }
    });
}

impl Proactive for Proactively {
    fn owns(&self, state: &State, chat: &Chat) -> bool {
        self.agent.owns(state, chat).is_some()
    }

    fn check(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, ask: AskSession) -> bk_core::BoxFuture<Result<Option<String>>> {
        let (me, ws, turn) = (self.me.upgrade(), ws.clone(), turn.clone());
        Box::pin(async move {
            let Some(me) = me else { return Ok(None) };
            me.run_check(ws, turn, ask).await
        })
    }

    /// The instructions and the memory of a check's session (`executeTurn`): the owner's check knows
    /// their bot's profile, synthesis and memory, and a member's is told none of them.
    fn briefing(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, window: Option<f64>) -> Option<Briefing> {
        const SUGGEST: &str = "Generate evidence-grounded suggestions for this person's Botkins agent. Use the supplied evidence and available tools. Follow profile guidance on interests and exclusions. The host delivers the result: do not post, render cards or take the proposed action. Return only the requested JSON.\n\n";
        let state = ws.read();
        let saved = turn.run(&state, |run| run.extra.at("recovery").at("proactiveCheck").clone()).filter(Value::is_object)?;
        if Check::new(saved).person() != OWNER {
            return Some(Briefing { instructions: SUGGEST.into(), context: String::new() });
        }
        let ground = Live::new(ws, &state);
        let profile = strip_precise_location_lines(&prompt_profile_context(&ground, &turn.bot_id, &["PROACTIVE_PREFERENCES.md"]));
        let synthesis = if state.settings().text("continuityParts") == Some("off") {
            String::new()
        } else {
            strip_precise_location_lines(&render_synthesis_context(&ground, &turn.bot_id, window, SYNTHESIS_MAX_BYTES, 0))
        };
        let memory = strip_precise_location_lines(&self.agent.around.memory_context(&state, &turn.bot_id));
        let (synthesis, memory) = apply_whole_context_cap(&profile, &synthesis, &memory, window, WHOLE_PERSONAL_CONTEXT_MAX_BYTES);
        let context = [synthesis, memory].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
        Some(Briefing { instructions: format!("{SUGGEST}{profile}"), context })
    }
}

/// The text that says a check has nothing to say.
pub const SILENT_REPLY: &str = SILENT;
