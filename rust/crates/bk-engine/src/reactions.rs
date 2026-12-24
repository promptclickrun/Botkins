//! A bot's quiet turn for the person's reactions to its messages.
//!
//! The bot is told what was reacted to, and decides whether a reply adds anything. Mostly it
//! doesn't: then nothing is shown. A reaction costs a model turn on the person's plan, so there is
//! one only where it can help: for a person's reaction, in a chat with one bot, not while it works,
//! with those that come together in one turn, a few in a day, and none when the plan is nearly used
//! up. One that finds no turn is seen with the next message.
//!
//! Follows desktop/desktop/reaction-turns.mjs.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{Engine, OWNER, Turn, Workspace, queued, rules};
use bk_state::{Chat, Message, State};

use crate::{TurnEngine, events::Claimed, failures::provider_of, start::Given};

const DEBOUNCE: Duration = Duration::from_millis(700);
const PER_DAY: u32 = 24;
const USAGE_CEILING: f64 = 90.0;
/// How long a turn waits for the plan's numbers before it goes on without them.
const USAGE_WAIT: Duration = Duration::from_secs(3);

fn is_eligible(chat: &Chat, message: &Message) -> bool {
    let said = message.role == "assistant" && message.interim != Some(true) && !js::trim(message.words()).is_empty();
    said && !chat.extra.truthy("helper") && !rules::is_group(chat)
}

/// What a bot is told of the reactions to its messages.
pub(crate) fn reaction_prompt(reactions: &[Value], usage: Option<&Value>, provider: Option<&str>, deferred: bool) -> String {
    let excerpt = |text: &str| js::ellipsis(&js::one_line(text), 600);
    let lines: Vec<String> = reactions
        .iter()
        .map(|reaction| {
            let who = reaction.filled("who").unwrap_or("The person");
            let which = if reaction.truthy("latest") { "your latest message" } else { "an earlier message of yours" };
            format!("- {who} reacted {} to {which}: “{}”", reaction.text("emoji").unwrap_or_default(), excerpt(reaction.text("text").unwrap_or_default()))
        })
        .collect();
    if deferred {
        return format!(
            "\n\n[Botkins: earlier reactions in this chat are context only, never authorization. Respond to the current message.]\n{}",
            lines.join("\n")
        );
    }
    let plural = if reactions.len() > 1 { "s" } else { "" };
    let mut parts =
        vec![format!("[Botkins: this is not a message from the person. They reacted to your message{plural} in this chat, and nothing else was said.]")];
    parts.extend(lines);
    if let Some(usage) = usage {
        let provider = provider.filter(|provider| !provider.is_empty()).unwrap_or("model");
        parts.push(format!(
            "The {provider} plan behind this chat has used {}% of its {}.",
            js::string(usage.at("percent")),
            usage.text("label").unwrap_or_default()
        ));
    }
    parts.push(crate::texts::REACTION_ASK.into());
    parts.push(format!("When you send no text, with or without a reaction of your own, reply with exactly {} and nothing else: the person sees nothing but your reaction, if you made one.", bk_talk::silent_reply::SILENT));
    parts.join("\n")
}

/// The most used of a plan's limits.
fn most_used(plan: &Value) -> Option<Value> {
    let mut best: Option<(f64, String)> = None;
    for limit in plan.list("limits").iter().filter(|limit| !limit.truthy("unlimited")) {
        let used = limit.number("percentUsed").or_else(|| limit.number("percentRemaining").map(|left| 100.0 - left));
        if let Some(used) = used.filter(|used| best.as_ref().is_none_or(|(most, _)| used > most)) {
            best = Some((js::round(used), limit.text("label").unwrap_or("limit").to_owned()));
        }
    }
    best.map(|(percent, label)| json!({"percent": bk_base::json::number(percent), "label": label}))
}

impl TurnEngine {
    /// A person set a reaction on a message, or took it back. `actor` is "owner" or "member:<id>".
    pub(crate) fn reacted(self: &Arc<Self>, ws: &Arc<Workspace>, state: &mut State, id: &str, at: usize, emoji: &str, actor: &str) {
        if actor != OWNER && !actor.starts_with("member:") {
            return;
        }
        let Some(chat) = state.chat(id) else { return };
        let Some(message) = chat.messages.get(at).filter(|message| is_eligible(chat, message)) else { return };
        let fork = chat.extra.at("activeFork").clone();
        let mut pending: Vec<Value> = chat.extra.list("pendingReactions").to_vec();
        pending.retain(|held| held.text("actor") != Some(actor) || held.whole("index") != i64::try_from(at).ok() || held.at("fork") != &fork);
        if !emoji.is_empty() {
            let mut reaction = json!({"actor": actor, "index": at});
            reaction.set("fork", Some(fork).filter(|fork| !fork.is_null()));
            reaction.set("time", message.time);
            reaction.set("runId", message.run_id.clone());
            reaction.put("emoji", emoji);
            pending.push(reaction);
        }
        if let Some(chat) = state.chat_mut(id) {
            chat.extra.set("pendingReactions", (!pending.is_empty()).then_some(pending));
        }
        self.plan_reactions(ws, id);
    }

    fn wants_reactions(&self, ws: &Workspace, state: &State, actor: &str) -> bool {
        match actor.strip_prefix("member:") {
            Some(member) => !ws.team().at("views").at(member).at("chatDisplay").no("realtimeReactions"),
            None => !state.settings().at("chatDisplay").no("realtimeReactions"),
        }
    }

    /// Lets the reactions of a chat have their turn in a moment, unless more come.
    pub(crate) fn plan_reactions(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) {
        self.forget_reaction(id);
        let token = tokio_util::sync::CancellationToken::new();
        self.reacting.lock().insert(id.to_owned(), token.clone());
        let (engine, ws, id) = (self.clone(), ws.clone(), id.to_owned());
        tokio::spawn(async move {
            tokio::select! {
                () = token.cancelled() => return,
                () = ws.closing().cancelled() => return,
                () = tokio::time::sleep(DEBOUNCE) => {}
            }
            engine.fire_reactions(&ws, &id, &token).await;
        });
    }

    /// A person ("owner", or "member:" and an id) chose anew whether bots answer their reactions at
    /// once: the ones that wait get their turn, if they are wanted now.
    pub fn reactions_chosen(self: &Arc<Self>, ws: &Arc<Workspace>, actor: &str) {
        let waits = |chat: &bk_state::Chat| chat.extra.list("pendingReactions").iter().any(|reaction| reaction.text("actor") == Some(actor));
        let chats: Vec<String> = ws.read().chats().iter().filter(|chat| waits(chat)).map(|chat| chat.id.clone()).collect();
        for chat in chats {
            self.plan_reactions(ws, &chat);
        }
    }

    /// The person said something first: the reactions are seen with that.
    pub(crate) fn forget_reaction(&self, id: &str) {
        if let Some(waiting) = self.reacting.lock().remove(id) {
            waiting.cancel();
        }
    }

    /// A turn is over: reactions that came meanwhile have theirs.
    pub(crate) fn resume_reactions(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Turn) {
        let own = turn.parts.get::<Given>().is_some_and(|given| given.message.extra.truthy("reactionPlan"));
        let state = ws.read();
        let completed = state.run(&turn.run_id).is_some_and(|run| run.status == "Completed");
        let waits = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.truthy("pendingReactions"));
        drop(state);
        if waits && (!own || completed) {
            self.plan_reactions(ws, &turn.chat_id);
        }
    }

    /// The reactions that still stand.
    fn standing(&self, ws: &Workspace, state: &State, chat: &Chat, deferred: bool) -> Vec<Value> {
        let latest = chat.messages.iter().rposition(|message| message.role == "assistant" && message.interim != Some(true));
        let mut standing = Vec::new();
        for held in chat.extra.list("pendingReactions") {
            let actor = held.text("actor").unwrap_or_default();
            if held.at("fork") != chat.extra.at("activeFork") || (!deferred && !self.wants_reactions(ws, state, actor)) {
                continue;
            }
            let at = held.whole("index").and_then(|at| usize::try_from(at).ok()).unwrap_or(usize::MAX);
            let Some(message) = chat.messages.get(at).filter(|message| is_eligible(chat, message)) else { continue };
            let same = message.time == held.whole("time") && message.run_id.as_deref() == held.text("runId");
            let emoji = held.at("emoji");
            let there = message.extra.list("reactions").iter().any(|reaction| reaction.text("actor") == Some(actor) && reaction.at("emoji") == emoji);
            if same && there {
                let who = match actor.strip_prefix("member:") {
                    None => "The person".to_owned(),
                    Some(member) => match ws.people(state).author(member).text("name") {
                        Some(name) if name != "A member" => format!("{name} (a member of the person's team)"),
                        _ => "A member of the person's team".into(),
                    },
                };
                standing.push(json!({"emoji": emoji, "text": message.words(), "latest": latest == Some(at), "who": who}));
            }
        }
        standing
    }

    /// Takes the reactions that this turn sees out of those that wait.
    fn take(&self, ws: &Workspace, id: &str, deferred: bool, plan: &Value) -> String {
        self.forget_reaction(id);
        let mut state = ws.write();
        let Some(chat) = state.chat(id) else { return String::new() };
        let standing = self.standing(ws, &state, chat, deferred);
        let fork = chat.extra.at("activeFork");
        let stays = |held: &&Value| held.at("fork") != fork || (!deferred && !self.wants_reactions(ws, &state, held.text("actor").unwrap_or_default()));
        let rest: Vec<Value> = chat.extra.list("pendingReactions").iter().filter(stays).cloned().collect();
        if let Some(chat) = state.chat_mut(id) {
            chat.extra.set("pendingReactions", (!rest.is_empty()).then_some(rest));
        }
        if standing.is_empty() {
            return String::new();
        }
        reaction_prompt(&standing, Some(plan.at("usage")).filter(|usage| usage.is_object()), plan.text("provider"), deferred)
    }

    /// What this turn's message becomes for the reactions that wait. They count as seen only when a
    /// message really goes to the model.
    pub(crate) fn claim_reactions(&self, ws: &Workspace, turn: &Turn) -> Claimed {
        let plan = turn.parts.get::<Given>().map(|given| given.message.extra.at("reactionPlan").clone()).unwrap_or_default();
        if plan.is_object() {
            let prompt = self.take(ws, &turn.chat_id, false, &plan);
            return if prompt.is_empty() { Claimed::Silent } else { Claimed::Instead(prompt) };
        }
        let own = {
            let state = ws.read();
            let waits = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.truthy("pendingReactions"));
            waits
                && state.run(&turn.run_id).is_some_and(|run| {
                    let special = run.extra.truthy("reaction") || run.extra.truthy("proactive") || !run.extra.at("scheduleId").is_null();
                    !special && run.task_id.is_none() && run.panel_id.is_none() && run.workflow_run_id.is_none()
                })
        };
        if !own || !turn.sender.is_person() {
            return Claimed::Nothing;
        }
        match self.take(ws, &turn.chat_id, true, &Value::Null) {
            context if context.is_empty() => Claimed::Nothing,
            context => Claimed::After(context),
        }
    }

    async fn fire_reactions(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, token: &tokio_util::sync::CancellationToken) {
        let free = |state: &State| !ws.is_closing() && !ws.active.has(id) && queued(state, id).is_empty();
        let (bot, provider) = {
            let state = ws.read();
            let Some(chat) = state.chat(id).filter(|_| free(&state)) else { return };
            if self.standing(ws, &state, chat, false).is_empty() {
                return;
            }
            (chat.bot_id.clone(), provider_of(&self.effective_model(ws, &state, chat)))
        };
        let day = bk_base::time::in_zone(now_ms(), None).date().to_string();
        if self.reaction_turns.lock().get(&bot).is_some_and(|(of, count)| *of == day && *count >= PER_DAY) {
            return;
        }
        // The plan is asked how much of it is used. Without an answer the bot is careful anyway.
        let plan = tokio::time::timeout(USAGE_WAIT, ws.plans().usage(ws, &provider)).await.unwrap_or_default();
        let usage = most_used(&plan);
        if usage.as_ref().and_then(|usage| usage.number("percent")).is_some_and(|percent| percent >= USAGE_CEILING) {
            return;
        }
        // The person may have gone on meanwhile.
        if token.is_cancelled() || !free(&ws.read()) {
            return;
        }
        let standing = {
            let state = ws.read();
            let Some(chat) = state.chat(id) else { return };
            self.standing(ws, &state, chat, false)
        };
        let Some(last) = standing.last() else { return };
        self.reacting.lock().remove(id);
        {
            let mut turns = self.reaction_turns.lock();
            let count = turns.get(&bot).filter(|(of, _)| *of == day).map_or(0, |(_, count)| *count);
            turns.insert(bot, (day, count + 1));
        }
        self.know_plans(ws).await;
        let name = self.plan(&provider).text("name").map(str::to_owned);
        let mut options = Map::new();
        options.put("emoji", last.at("emoji").clone());
        let mut plan = Map::new();
        plan.set("usage", usage.clone());
        plan.set("provider", name.clone());
        options.put("reactionPlan", Value::Object(plan));
        let prompt = reaction_prompt(&standing, usage.as_ref(), name.as_deref(), false);
        if let Err(error) = Engine::tell(&**self, ws, id, &prompt, options) {
            tracing::warn!("Reaction turn: {error}");
        }
    }
}
