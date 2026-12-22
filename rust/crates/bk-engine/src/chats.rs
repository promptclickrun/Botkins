//! What a person does with a chat beside writing in it: a fork, a reaction, a card, a fresh start,
//! its name and its place, and deleting it. And what becomes of the turns that a restart cut off.
//!
//! Follows `forkChat`, `changeMainFork`, `reactToMessage`, `resumeActive` in
//! desktop/desktop/workspace.mjs, the chats of agents.mjs, and link/main-chat.mjs.

use std::{sync::Arc, time::Duration};

use bk_a2ui::avatar::emote_from_emoji;
use bk_base::{Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::{BoxFuture, Event, Feature, OWNER, Turn, Workspace, queued, rules};
use bk_proto::session::call;
use bk_state::{Chat, Message, State};
use bk_talk::session_prompts::RECORD_DAYS;
use tokio_util::sync::CancellationToken;

use crate::{
    TurnEngine,
    commands::sessions_of,
    goals::settle as settle_goal,
    harness::Failure,
    holder::HARNESS,
    isolated, options,
    plans::{leave_plan, remove_plans},
    reaction::{Reacted, set_reaction},
    start::{Attempt, Begun},
    turn::{close_steps, command_line, settle_quiet},
};

const CONTEXT_CLEARED: &str = "Context cleared. The bot starts fresh from here; the messages above stay for you.";
/// What belongs to the conversation a bot goes on with. Everything else stays with the chat.
const FORK_FIELDS: [&str; 17] = [
    "messages",
    "sessionId",
    "sessionProvider",
    "sessionFolder",
    "sessions",
    "established",
    "forkContext",
    "restartSession",
    "context",
    "compacted",
    "posted",
    "helpers",
    "todos",
    "chatGoal",
    "planApplied",
    "planModel",
    "planning",
];
const FORK_FIELDS_LATER: [&str; 2] = ["acceptedPlan", "canvasClear"];

fn from_map(map: Map) -> Chat {
    <Chat as bk_state::Doc>::from_map(map)
}

impl TurnEngine {
    // ── forks and fresh starts ──────────────────────────────────────────────────────────────────

    /// Makes a chat of its own from another one up to a message. The harness copies the
    /// conversation when it can; otherwise the new one begins from the transcript.
    pub async fn fork_chat(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, index: &Value, created_by: Option<&str>) -> Result<String> {
        let (source, bot, boundary, native) = {
            let state = ws.read();
            let source = rules::chat(&state, id)?.clone();
            let Some(index) = js::integer(index).and_then(|index| usize::try_from(index).ok()).filter(|index| *index < source.messages.len()) else {
                refuse!("Choose a message to fork from.");
            };
            if rules::is_group(&source) {
                refuse!("Group chats can't be forked yet.");
            }
            if self.is_busy(ws, id) {
                refuse!("Wait for the reply to finish, or stop it, before forking.");
            }
            let bot = rules::bot(&state, &source.bot_id)?.name.clone();
            // A turn stays whole: a fork from a person's message leaves its reply out.
            let next = source.messages.get(index + 1).filter(|message| message.role == "user").and_then(|message| message.run_id.as_deref());
            let of_fork = |run: &&bk_state::Run| !source.is_main() || run.extra.at("forkId") == source.extra.at("activeFork");
            let event = next.and_then(|run| state.run(run)).filter(of_fork).and_then(|run| run.extra.filled("eventId")).map(str::to_owned);
            let at_end = index + 1 == source.messages.len();
            let entry = source.extra.at("sessions").at(source.session_provider.as_deref().unwrap_or_default()).clone();
            // The copy holds more than the visible transcript: only a private conversation of the
            // same person is copied.
            let person = created_by.unwrap_or(OWNER);
            let private = entry.text("accountPerson") == Some(person) && !entry.truthy("agentOriginId");
            let through = source.extra.at("compacted").whole("through").and_then(|through| usize::try_from(through).ok()).unwrap_or(0);
            let whole = !source.is_main() || (source.extra.list("posted").is_empty() && !source.extra.truthy("restartSession") && index >= through);
            let native =
                source.established == Some(true) && source.session_provider.as_deref() == Some(HARNESS) && private && whole && (at_end || event.is_some());
            (source, bot, (index, event.filter(|_| !at_end)), native.then_some(entry))
        };
        let (index, event) = boundary;
        let isolated = isolated::is_isolated(ws, &ws.read(), &source, created_by);
        let now = now_ms();
        let mut chat = Chat {
            id: uuid(),
            bot_id: source.bot_id.clone(),
            created_by: created_by.map(str::to_owned),
            title: Some(format!("Fork of {}", js::head(source.title.as_deref().unwrap_or_default(), 70))),
            time: now,
            created_at: Some(now),
            established: Some(false),
            model: source.model.clone(),
            ..Chat::default()
        };
        chat.extra.put("forkedFrom", json!({"chatId": id, "messageIndex": index}));
        chat.extra.set("isolated", isolated.then_some(true));
        chat.extra.set("fastMode", options::present(source.extra.at("fastMode")));
        // Read from the copy, with the state let go: a history can be long.
        let messages: Vec<Message> = source.messages.range(0, index + 1).map(forked).collect();
        let through = messages.len();
        chat.messages = messages.into();
        if let Some(entry) = native.filter(|_| !isolated) {
            let own = source.session_id.clone().unwrap_or_else(|| source.id.clone());
            let mut params = json!({"sessionId": entry.filled("ref").unwrap_or(&own)});
            params.set("toEventId", event);
            match self.harness.call(call::FORK, params, CancellationToken::new()).await {
                Ok(forked) => {
                    let same = ws.read().chat(id).is_some_and(|chat| chat.extra.at("sessions").at(HARNESS) == &entry);
                    if let Some(forked) = forked.as_str().filter(|forked| !forked.is_empty() && same) {
                        chat.established = Some(true);
                        chat.session_provider = Some(HARNESS.into());
                        let mut kept = json!({"ref": forked, "accountPerson": created_by.unwrap_or(OWNER)});
                        kept.set("folder", options::present(source.extra.at("sessionFolder")));
                        kept.put("through", through);
                        chat.extra.object_mut("sessions").put(HARNESS, kept);
                    }
                }
                Err(error) => tracing::warn!("A conversation could not be copied: {}", error.message),
            }
        }
        if chat.established != Some(true) {
            let text = if source.is_main() {
                bk_talk::canvas::main_transcript(&source, &bot, Some(index + 1))
            } else {
                bk_talk::canvas::fork_transcript(chat.messages.iter(), &bot, bk_talk::canvas::FORK_CAP)
            };
            chat.extra.put("forkContext", text);
        }
        let new = chat.id.clone();
        ws.write().add_chat(chat);
        Ok(new)
    }

    /// Changes the conversation of a person's Main chat in place: "reset" lets the bot begin anew,
    /// "switch" goes back to a fork from before, "clear" and "show" change only what is seen.
    pub async fn change_main(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        id: &str,
        action: &str,
        value: Option<&str>,
        expected: Option<&str>,
        person: &str,
    ) -> Result<String> {
        let idle = |state: &State| -> Result<()> {
            let chat = rules::chat(state, id)?;
            if expected.is_some_and(|expected| Some(expected) != chat.extra.text("activeFork")) {
                refuse!("The active fork changed. Choose it again.");
            }
            let working = state.runs().iter().any(|run| run.chat_id == id && run.is_working());
            if self.is_busy(ws, id) || working || !queued(state, id).is_empty() || ws.asks.views().iter().any(|ask| ask.text("chatId") == Some(id)) {
                refuse!("Finish the reply, waiting messages and questions before changing forks.");
            }
            Ok(())
        };
        {
            let mut state = ws.write();
            let chat = rules::chat(&state, id)?;
            if chat.person() != person {
                refuse!("Only the person whose Main chat this is can change its context.");
            }
            // What is only seen differently doesn't wait for the session.
            if action == "clear" || action == "show" {
                if expected.is_some_and(|expected| Some(expected) != chat.extra.text("activeFork")) {
                    refuse!("The active fork changed. Choose it again.");
                }
                change_canvas(ws, &mut state, id, action)?;
                return Ok(id.to_owned());
            }
            idle(&state)?;
        }
        let lock = self.lock_of(id);
        let _one = lock.lock().await;
        {
            let mut state = ws.write();
            idle(&state)?;
            let choice = self.effective_model(ws, &state, rules::chat(&state, id)?);
            let Some(chat) = state.chat_mut(id) else { refuse!("Unknown chat") };
            if action == "reset" {
                leave_plan(chat);
            }
            change_context(chat, action, value)?;
            self.break_cache(ws, &mut state, id, "new_session", &choice);
        }
        ws.inbox().recover(ws);
        self.plan_reactions(ws, id);
        self.clear_menus();
        self.drain_soon(ws, id);
        Ok(id.to_owned())
    }

    // ── reactions and cards ─────────────────────────────────────────────────────────────────────

    /// A model can acknowledge only the last person who spoke in its turn.
    /// A turn started by a reaction has no new user message of its own.
    pub fn react_as_bot(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, emoji: &str) -> Result<String> {
        let mut state = ws.write();
        let reaction = turn.run(&state, |run| run.extra.truthy("reaction"));
        let mut held = turn.state();
        if ws.is_closing()
            || turn.cancel.is_cancelled()
            || held.stopped
            || held.ended
            || held.live.speaker.as_deref().unwrap_or(&turn.bot_id) != bot
            || !(ws.active.is(turn) || turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)))
            || reaction.is_none()
        {
            refuse!("This turn is no longer active.");
        }
        let chat = rules::chat(&state, &turn.chat_id)?;
        let Some((at, message)) = chat.messages.iter().enumerate().rev().find(|(_, message)| {
            message.role == "user"
                && (reaction == Some(true) || message.run_id.as_deref() == Some(&turn.run_id) || message.extra.text("steeredRunId") == Some(&turn.run_id))
        }) else {
            refuse!("There is no person message to acknowledge in this turn.");
        };
        let actor = format!("bot:{bot}");
        if message.extra.list("reactions").iter().any(|item| item.text("actor") == Some(&actor)) {
            held.more.put("reactedBy", bot);
            return Ok("Already reacted to this message.".into());
        }
        // Validate before making the message dirty. Person reactions use the
        // same writer. A bot reaction never schedules a second reply.
        let mut next = message.clone();
        set_reaction(&mut next, emoji, &actor, None)?;
        let Some(message) = state.chat_mut(&turn.chat_id).and_then(|chat| chat.messages.get_mut(at)) else {
            refuse!("The message changed. Choose it again.");
        };
        *message = next;
        held.more.put("reactedBy", bot);
        if let Some(gesture) = emote_from_emoji(&emoji.into()) {
            self.emote(ws, &turn.chat_id, Some(bot), gesture, None);
        }
        Ok("Reaction saved.".into())
    }

    /// The speaker that was offered the tool still has to own the turn.
    pub fn emote_as_bot(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, expression: &str) -> Result<String> {
        let state = ws.read();
        let held = turn.state();
        if ws.is_closing()
            || turn.cancel.is_cancelled()
            || held.stopped
            || held.ended
            || held.live.speaker.as_deref().unwrap_or(&turn.bot_id) != bot
            || !(ws.active.is(turn) || turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)))
            || state.chat(&turn.chat_id).is_none()
        {
            refuse!("This turn is no longer active.");
        }
        let Some(name) = bk_a2ui::avatar::normalize_text(expression) else {
            refuse!("Unknown avatar expression \"{expression}\".");
        };
        self.emote(ws, &turn.chat_id, Some(bot), name, None);
        Ok(format!("Avatar expression set to {name}."))
    }

    /// Sets a reaction on a message, or takes it back with an empty one. `actor` is "owner",
    /// "member:<id>" or "bot:<id>".
    #[allow(clippy::too_many_arguments)]
    pub fn react(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        id: &str,
        index: &Value,
        time: &Value,
        emoji: &str,
        actor: &str,
        write_id: Option<&str>,
    ) -> Result<Value> {
        let (reactions, bot, changed) = {
            let mut state = ws.write();
            let chat = rules::chat(&state, id)?;
            let at = js::integer(index).and_then(|index| usize::try_from(index).ok());
            let message = at.and_then(|at| chat.messages.get(at)).filter(|message| message.time.map_or(Value::Null, Value::from) == *time);
            let (Some(at), Some(message)) = (at, message) else { refuse!("The message changed. Choose it again.") };
            let bot = actor.strip_prefix("bot:").map(str::to_owned).or_else(|| message.bot_id.clone()).unwrap_or_else(|| chat.bot_id.clone());
            let mut next = message.clone();
            match set_reaction(&mut next, emoji, actor, write_id)? {
                Reacted::Stale => return Ok(options::present(message.extra.at("reactions")).unwrap_or_else(|| json!([]))),
                reacted => {
                    let changed = reacted == Reacted::Changed;
                    let run = message.extra.filled("proactiveRunId").map(str::to_owned);
                    let run = run.or_else(|| message.run_id.clone().filter(|_| message.role == "assistant" && message.interim != Some(true)));
                    let own = !rules::is_group(chat) && ws.people(&state).is_owner_only(chat);
                    let reactions = options::present(next.extra.at("reactions")).unwrap_or_else(|| json!([]));
                    if let Some(message) = state.chat_mut(id).and_then(|chat| chat.messages.get_mut(at)) {
                        *message = next;
                    }
                    if changed {
                        self.reacted(ws, &mut state, id, at, emoji, actor);
                    }
                    (reactions, bot, changed.then_some((run, own)))
                }
            }
        };
        let Some((run, own)) = changed else { return Ok(reactions) };
        if let Some(gesture) = emote_from_emoji(&emoji.into()) {
            self.emote(ws, id, Some(&bot), gesture, None);
        }
        if let Some(run) = run.filter(|_| actor == OWNER || actor.starts_with("member:")) {
            let about = json!({"chatId": id, "runId": run, "person": actor.strip_prefix("member:").unwrap_or(actor), "emoji": emoji, "ownerOnly": own});
            ws.tell(Event::Told { name: "chat.reaction", about });
        }
        Ok(reactions)
    }

    // ── a chat's name, its place, and its end ───────────────────────────────────────────────────

    /// Deletes a chat with everything that belongs to it.
    pub async fn delete_chat(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) -> Result<()> {
        self.delete_chats(ws, &[id.to_owned()], "chat", None).await
    }

    /// Takes chats out of the workspace: every feature lets go of them first, then their runs,
    /// their waiting messages and their sessions go. `bot` names one that is deleted with them.
    pub async fn delete_chats(self: &Arc<Self>, ws: &Arc<Workspace>, ids: &[String], what: &str, bot: Option<&str>) -> Result<()> {
        let sessions = {
            let mut state = ws.write();
            for id in ids {
                rules::chat(&state, id)?;
                if self.is_busy(ws, id) {
                    refuse!("Stop the running reply before deleting this {what}.");
                }
                if ws.projects().is_busy(id) {
                    refuse!("This job is setting up or changing its worktree. Wait for that to finish.");
                }
            }
            let features = ws.every_feature();
            for feature in &features {
                feature.chats_go(ws, &mut state, ids);
            }
            let mut sessions: Vec<String> = ids.iter().filter_map(|id| state.chat(id)).flat_map(|chat| sessions_of(chat, None)).collect();
            if let Some(bot) = bot {
                sessions.extend(state.chats().iter().flat_map(|chat| sessions_of(chat, Some(bot))));
                for feature in &features {
                    feature.bot_goes(ws, &mut state, bot);
                }
            }
            for id in ids {
                state.remove_chat(id);
            }
            state.retain_runs(|run| !ids.contains(&run.chat_id));
            for panel in state.docs(bk_state::Docs::Panels).iter().filter_map(|panel| panel.text("id")).map(str::to_owned).collect::<Vec<_>>() {
                let refreshes =
                    state.doc(bk_state::Docs::Panels, &panel).and_then(|panel| panel.text("refreshChatId")).is_some_and(|chat| ids.iter().any(|id| id == chat));
                if refreshes && let Some(panel) = state.doc_mut(bk_state::Docs::Panels, &panel) {
                    panel.drop_field("refreshChatId");
                }
            }
            sessions
        };
        self.forget_chats(ws, ids, bot);
        self.delete_sessions(sessions);
        Ok(())
    }

    /// Lets go of what the engine holds for chats that are gone: their questions, compactions, menus, reactions, plans,
    /// waiting messages and what their sessions were told (and what the sessions of `bot` were told, when it went too).
    /// Takes the state itself.
    pub fn forget_chats(&self, ws: &Arc<Workspace>, ids: &[String], bot: Option<&str>) {
        {
            let mut state = ws.write();
            for id in ids {
                crate::send::change_queue(&mut state, id, Vec::clear);
            }
        }
        for id in ids {
            // A question left waiting in the chat goes with it.
            ws.asks.cancel(ws, Some(id), true);
            self.clear_compaction(ws, id);
            self.forget_menu(id);
            self.forget_reaction(id);
            remove_plans(ws, id);
        }
        self.prompts.lock().forget(&|record| {
            let of = |key: &str, id: &str| record.text(key) == Some(id);
            ids.iter().any(|id| of("chatId", id)) || bot.is_some_and(|bot| of("botId", bot))
        });
        ws.mark("queues");
    }

    /// Forgets sessions at the harness. One that isn't there is fine.
    pub(crate) fn delete_sessions(&self, ids: Vec<String>) {
        if ids.is_empty() {
            return;
        }
        let engine = self.me();
        tokio::spawn(async move {
            for id in ids {
                if let Err(error) = engine.harness.call(call::DELETE, json!({"sessionId": id}), CancellationToken::new()).await
                    && !error.message.to_lowercase().contains("not found")
                {
                    tracing::warn!("Session cleanup: {}", Failure::from(error).message());
                }
            }
        });
    }

    // ── after a restart ─────────────────────────────────────────────────────────────────────────

    /// Until [`Self::resume`], no chat goes on: what a feature finds waiting as it starts must not take the chat of a
    /// turn that a restart cut off.
    pub fn hold_drains(&self) {
        *self.held_drains.lock() = Some(Default::default());
    }

    /// Goes on with the turns that a restart cut off, and with the messages that waited. Once, when
    /// every feature is there.
    pub fn resume(self: &Arc<Self>, ws: &Arc<Workspace>) -> usize {
        let runs: Vec<(String, String)> = ws.read().runs().iter().filter(|run| run.is_working()).map(|run| (run.id.clone(), run.chat_id.clone())).collect();
        let mut resumed = 0;
        for (run_id, chat_id) in runs {
            let begun = {
                let mut state = ws.write();
                if self.is_busy(ws, &chat_id) {
                    continue;
                }
                let message = self.rejoined(&state, &chat_id, &run_id).or_else(|| {
                    let (chat, run) = (state.chat(&chat_id)?, state.run(&run_id)?);
                    ws.inbox().resume_message(&state, run, chat)
                });
                let Some(message) = message else { continue };
                match self.begin(ws, &mut state, &run_id, message, Attempt::Resumed) {
                    Ok(turn) => Begun { turn: Some(turn), ..Begun::default() },
                    Err(error) => {
                        tracing::warn!("A turn could not go on: {error}");
                        continue;
                    }
                }
            };
            resumed += 1;
            self.go(ws, &chat_id, begun);
        }
        // A run that nothing goes on with says so.
        let stranded: Vec<String> = ws.read().runs().iter().filter(|run| run.is_working() && !ws.active.has(&run.chat_id)).map(|run| run.id.clone()).collect();
        for run in stranded {
            self.end_orphan(ws, &run, "Interrupted", "interrupted", "The original message or bot is missing.");
        }
        let held = self.held_drains.lock().take().unwrap_or_default();
        let mut waiting: Vec<String> = ws.read().key(bk_core::QUEUES).as_object().into_iter().flat_map(Map::keys).cloned().collect();
        waiting.extend(held.into_iter().filter(|chat| !waiting.contains(chat)).collect::<Vec<_>>());
        for chat in waiting {
            self.drain_now(ws, &chat);
        }
        let reacting: Vec<String> = ws.read().chats().iter().filter(|chat| chat.extra.truthy("pendingReactions")).map(|chat| chat.id.clone()).collect();
        for chat in reacting {
            self.plan_reactions(ws, &chat);
        }
        resumed
    }
}

/// How long after a start the old records of sessions are looked for.
const SWEEP_AFTER: Duration = Duration::from_secs(60);

impl Feature for TurnEngine {
    /// Turns that were cut off are brought to where they can go on, or end.
    fn migrate(&self, state: &mut State) {
        let working: Vec<String> = state.runs().iter().filter(|run| run.is_working()).map(|run| run.id.clone()).collect();
        for id in working {
            close_cut_off(state, &id);
        }
    }

    fn start(&self, ws: &Arc<Workspace>) {
        tokio::spawn(self.me().watch(ws.clone()));
        tokio::spawn(self.me().warm_up(ws.clone()));
        // A minute after the start, the records of sessions nobody has used for a month go.
        let (engine, closing) = (self.me(), ws.closing().clone());
        tokio::spawn(async move {
            tokio::select! {
                () = closing.cancelled() => {}
                () = tokio::time::sleep(SWEEP_AFTER) => {
                    let _ = tokio::task::spawn_blocking(move || engine.prompts.lock().sweep(RECORD_DAYS, now_ms())).await;
                }
            }
        });
    }

    /// Nothing starts any more: the turns under way go on when the host opens again.
    fn stop(&self, ws: &Arc<Workspace>) -> BoxFuture<()> {
        let (engine, ws) = (self.me(), ws.clone());
        Box::pin(async move { engine.close(&ws).await })
    }
}

/// Ends what a cut off turn had open, and the turn itself when nothing can go on with it.
fn close_cut_off(state: &mut State, id: &str) {
    let Some(run) = state.run_mut(id) else { return };
    let open: Vec<usize> = (0..run.steps.len()).filter(|at| run.steps.get(*at).is_some_and(|step| step.extra.has("stoppable"))).collect();
    for at in open {
        if let Some(step) = run.steps.get_mut(at) {
            step.extra.shift_remove("stoppable");
        }
    }
    close_steps(run);
    for agent in run.extra.list_mut("agents") {
        agent.drop_field("stoppable");
    }
    bk_talk::canvas::close_route(run, None);
    for call in run.extra.list_mut("calls").iter_mut().filter(|call| call.text("status") == Some("running")) {
        call.put("status", "stopped");
    }
    // Teammates that were still at work.
    for ask in run.extra.list_mut("teamwork").iter_mut().filter(|ask| !ask.truthy("inboxRequest")) {
        if matches!(ask.text("status"), Some("waiting" | "working")) {
            ask.put("status", "stopped");
        }
        ask.drop_field("intent");
        for step in ask.list_mut("steps").iter_mut().filter(|step| step.text("status") == Some("Running")) {
            step.put("status", "Interrupted");
        }
    }
    let chat_id = run.chat_id.clone();
    let goal = run.extra.truthy("goalRevision");
    if goal {
        settle_goal(state, &chat_id, id, "paused", "Botkins restarted. Resume when you’re ready.");
        if let Some(run) = state.run_mut(id) {
            run.extra.put("stopRequested", true);
        }
    }
    let Some(run) = state.run(id) else { return };
    let chat = state.chat(&chat_id);
    let asked = chat.is_some_and(|chat| rules::message_of_run(chat, run).is_some());
    let woken = chat.is_some() && run.extra.truthy("inbox") && run.extra.truthy("reaction");
    let bot = chat.is_some_and(|chat| state.bot(&chat.bot_id).is_some());
    let (stop, script, reaction) = (run.extra.truthy("stopRequested"), run.extra.truthy("scriptRunning"), run.extra.truthy("reaction"));
    // A routine's script that was cut off isn't run again on its own.
    if !stop && !script && bot && (asked || woken) {
        return;
    }
    let (status, ending, detail) = match (stop, script, reaction) {
        (true, ..) => ("Stopped", "stopped", ""),
        (_, true, _) => ("Interrupted", "interrupted", "Botkins closed while the script ran."),
        (_, _, true) => ("Interrupted", "interrupted", "Botkins closed during this answer to a reaction."),
        _ => ("Interrupted", "interrupted", "The original message or bot is missing."),
    };
    crate::plans::settle_turn(state, &chat_id, id);
    let group = state.chat(&chat_id).is_some_and(rules::is_group);
    if let Some((chat, run)) = state.chat_and_run_mut(&chat_id, id) {
        let recovery = run.extra.at("recovery");
        let speaker = recovery.text("botId").filter(|_| group).map(str::to_owned);
        let mut live = bk_talk::Live::kept(recovery.text("draft").unwrap_or_default().to_owned(), speaker);
        bk_talk::transcript::commit_interim(chat, run, &mut live);
    }
    let mut panel = None;
    if let Some(run) = state.run_mut(id) {
        run.status = status.into();
        run.ending = Some(ending.into());
        run.detail = Some(detail.into());
        for key in ["stopRequested", "scriptRunning", "recovery"] {
            run.extra.shift_remove(key);
        }
        settle_quiet(run);
        panel = run.panel_id.clone().map(|panel| (panel, json!({"time": run.time, "runId": run.id, "status": run.status, "detail": run.detail})));
    }
    if let Some((panel, about)) = panel
        && let Some(panel) = state.doc_mut(bk_state::Docs::Panels, &panel)
    {
        panel.put("lastCheck", about);
    }
}

/// A message as a fork has it: no run is behind it, and a plan stays with the chat it was written in.
fn forked(message: &Message) -> Message {
    let mut message = message.clone();
    message.run_id = None;
    if message.extra.list("a2uiSurfaces").iter().any(|surface| surface.truthy("hostPlan")) {
        message.extra.list_mut("a2uiSurfaces").retain(|surface| !surface.truthy("hostPlan"));
    }
    message
}

/// What a Main chat shows from now on: "clear" hides what is finished, "show" brings it back.
fn change_canvas(ws: &Workspace, state: &mut State, id: &str, action: &str) -> Result<()> {
    let chat = rules::chat(state, id)?;
    if !chat.is_main() {
        refuse!("Choose a Main chat.");
    }
    if action == "show" {
        if let Some(chat) = state.chat_mut(id) {
            chat.extra.shift_remove("canvasClear");
        }
        return Ok(());
    }
    let mut open: Vec<String> = state.runs().iter().filter(|run| run.chat_id == id && run.is_working()).map(|run| run.id.clone()).collect();
    open.extend(ws.asks.views().iter().filter(|ask| ask.text("chatId") == Some(id)).filter_map(|ask| ask.filled("runId")).map(str::to_owned));
    let is_open = |message: &Message| {
        let run = message.run_id.as_deref().or_else(|| message.extra.text("steeredRunId")).or_else(|| message.extra.at("answer").text("runId"));
        message.extra.truthy("voicePartial") || run.is_some_and(|run| open.iter().any(|held| held == run))
    };
    // What is still open is near the end. A finished history isn't looked through.
    let oldest = state.runs().iter().filter(|run| open.contains(&run.id)).map(|run| run.time).min();
    let from = oldest.map_or(chat.messages.len().saturating_sub(64), |oldest| rules::place_since(chat, oldest));
    let mut before = chat.messages.since(from).position(is_open).map_or(chat.messages.len(), |offset| from + offset);
    for decision in ws.inbox().waiting_in(state, chat) {
        if let Some(at) = decision.whole("at").and_then(|at| usize::try_from(at).ok()) {
            before = before.min(at);
        }
    }
    // A turn is shown whole.
    if let Some(owner) = chat.messages.get(before).and_then(|message| message.run_id.clone()) {
        while before > 0 && chat.messages.get(before - 1).and_then(|message| message.run_id.as_deref()) == Some(&owner) {
            before -= 1;
        }
    }
    if before > 0
        && let Some(chat) = state.chat_mut(id)
    {
        chat.extra.put("canvasClear", json!({"before": before, "at": now_ms()}));
    }
    Ok(())
}

fn change_context(chat: &mut Chat, action: &str, value: Option<&str>) -> Result<()> {
    if !chat.is_main() {
        refuse!("Choose a Main chat.");
    }
    match action {
        "reset" => {
            if !chat.messages.is_empty() {
                chat.messages.push(command_line(None, None, CONTEXT_CLEARED));
            }
            chat.extra.put("compacted", json!({"text": "", "through": chat.messages.len()}));
            chat.extra.put("restartSession", true);
            for key in ["forkContext", "context", "posted", "todos", "chatGoal", "planApplied", "planModel", "planning", "acceptedPlan"] {
                chat.extra.shift_remove(key);
            }
            chat.time = now_ms();
            Ok(())
        }
        "fork" => refuse!("A fork is a new chat now: fork from the message instead."),
        "switch" => {
            let Some(value) = value.filter(|value| chat.extra.list("forks").iter().any(|fork| fork.text("id") == Some(value))) else {
                refuse!("Choose a fork of this Main chat.");
            };
            let active = chat.extra.text("activeFork").unwrap_or_default().to_owned();
            if value == active {
                return Ok(());
            }
            let Some(next) = chat.extra.at("savedForks").object(value).cloned() else { refuse!("This fork is no longer available.") };
            // The conversation of now is kept where the other one was, whole.
            let mut whole = chat.whole().as_object().cloned().unwrap_or_default();
            let mut held = Map::new();
            for key in FORK_FIELDS.iter().chain(&FORK_FIELDS_LATER) {
                held.set(key, whole.shift_remove(*key));
            }
            let forks = whole.object_mut("savedForks");
            forks.put(&active, Value::Object(held));
            forks.shift_remove(value);
            whole.extend(next);
            whole.put("activeFork", value);
            whole.put("time", now_ms());
            let messages: Vec<Message> = whole
                .shift_remove("messages")
                .as_ref()
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_object)
                .map(|message| <Message as bk_state::Doc>::from_map(message.clone()))
                .collect();
            chat.messages.truncate(0);
            let mut rows = std::mem::take(&mut chat.messages);
            messages.into_iter().for_each(|message| rows.push(message));
            *chat = Chat { messages: rows, ..from_map(whole) };
            Ok(())
        }
        _ => refuse!("Choose reset."),
    }
}

/// A new chat with a bot, in the state.
pub fn new_chat(state: &mut State, bot: &str, title: &str) -> Result<String> {
    let bot = rules::bot(state, bot)?.id.clone();
    let now = now_ms();
    let chat = Chat { id: uuid(), bot_id: bot, title: Some(title.to_owned()), time: now, created_at: Some(now), established: Some(false), ..Chat::default() };
    let id = chat.id.clone();
    state.add_chat(chat);
    Ok(id)
}
