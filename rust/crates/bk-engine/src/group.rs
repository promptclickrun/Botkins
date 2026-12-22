//! A turn of a chat with several bots, of a channel, or of a project's chat.
//!
//! The bots answer one after the other, each in a session of its own that is told what was said
//! since it last spoke. A reply that names another member wakes it to answer too, up to
//! [`groups::GROUP_REPLY_MAX`] replies. One that fails doesn't keep the others from answering. In a
//! project's chat one bot answers: the one that was picked, or the project's coordinator.
//!
//! Follows `executeGroupTurn`, `memberTurn` and what they use in desktop/desktop/workspace.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{
    RoutedSpeaker, Speaker, Turn, Workspace,
    chat_model::{self, Inputs},
    people::guest_origin,
    rules,
};
use bk_models::failover::{health_failure, is_request_too_large};
use bk_state::{Bot, Chat, State};
use bk_talk::groups;

use crate::{
    TurnEngine,
    failures::{Again, is_router},
    harness::{Failure, Hears},
    holder::{HARNESS, Holder},
    models::{router_ready, validate},
    options,
    send::{is_compact, speakers_of},
    session::{Opening, Session, drafting},
    start::Given,
    turn::has_worked,
};

/// Why one bot of the group didn't answer, and whether the turn runs again for it.
struct Missed {
    error: Failure,
    again: Option<Again>,
}

impl<E: Into<Failure>> From<E> for Missed {
    fn from(error: E) -> Self {
        Self { error: error.into(), again: None }
    }
}

/// The chat as one of its bots has it: the group's id for approvals and requests, its own session,
/// model and instructions. It has no messages: those are the chat's.
pub(crate) fn member_view(ws: &Workspace, state: &State, chat: &Chat, bot: &Bot) -> Chat {
    let members: Vec<Bot> = chat.bot_ids.iter().flatten().filter_map(|id| state.bot(id)).cloned().collect();
    let project_chat = chat.extra.yes("projectChat");
    let mut view = Chat {
        id: chat.id.clone(),
        session_id: Some(rules::member_session(chat, &bot.id)),
        bot_id: bot.id.clone(),
        title: chat.title.clone(),
        approval: chat.approval.clone(),
        created_by: chat.created_by.clone(),
        // The project gives each member its context and its to-do tools, never a folder.
        project_id: chat.project_id.clone(),
        ..Chat::default()
    };
    let instructions = if project_chat {
        groups::project_chat_instructions(bot, &members, rules::project_of(state, chat)) + &ws.projects().instructions(state, bot, chat)
    } else {
        groups::group_instructions(bot, &members, chat)
    };
    view.extra.put("groupInstructions", instructions);
    view.extra.put("group", true);
    view.extra.set("channel", options::present(chat.extra.at("channel")));
    view.extra.set("projectChat", project_chat.then_some(true));
    // A guest wrote here once, so this bot's turn is no private one either.
    view.extra.set("hadGuest", chat.extra.truthy("hadGuest").then_some(true));
    view.extra.set("inTopicChannel", chat.extra.truthy("topicChannel").then_some(true));
    // Later speakers of a turn keep the model the turn began on.
    let from = Inputs::of_turn(state, chat);
    view.extra.set("fastMode", options::present(&from.fast_mode));
    view.extra.set("botModel", chat_model::speaker_default(state, chat, &bot.id, &from).or_else(|| options::present(&from.global)));
    // A model chosen for the whole chat is for every member without one of its own.
    view.model = from.model.filter(|model| !is_router(model)).and_then(|model| model.as_object().cloned());
    view
}

/// Whether whoever wrote the message may use every bot of the channel now.
fn topic_access(ws: &Workspace, state: &State, turn: &Turn) -> Result<()> {
    state.chat(&turn.chat_id).map_or(Ok(()), |chat| crate::send::assert_topic_access(&ws.team(), chat, turn.sender.author.as_ref()))
}

/// The place behind the last reply that a bot gave in this turn, when it gave one.
fn said_until(state: &State, turn: &Turn, bot: &str) -> Option<usize> {
    let (chat, first) = (state.chat(&turn.chat_id)?, turn.state().live.first);
    let own = |message: &bk_state::Message| {
        message.run_id.as_deref() == Some(&turn.run_id)
            && message.role == "assistant"
            && message.interim != Some(true)
            && message.bot_id.as_deref() == Some(bot)
    };
    let behind = chat.messages.since(first).rposition(own)?;
    Some(first + behind + 1)
}

/// Marks the replies just made to a guest: the bot's own session never heard them.
fn told_to_a_guest(state: &mut State, turn: &Turn) {
    let from = turn.state().live.from();
    let Some(chat) = state.chat_mut(&turn.chat_id) else { return };
    let own = |(_, message): &(usize, &bk_state::Message)| message.role == "assistant" && message.run_id.as_deref() == Some(&turn.run_id);
    let replies: Vec<usize> = chat.messages.since(from).enumerate().filter(own).map(|(at, _)| from + at).collect();
    for at in replies {
        if let Some(message) = chat.messages.get_mut(at) {
            message.extra.put("toGuest", true);
        }
    }
}

/// A bot has read the chat to its end.
pub(crate) fn end_of_speakers(state: &mut State, chat: &str, bot: &str) {
    if let Some(chat) = state.chat_mut(chat) {
        groups::mark_seen(chat, bot);
    }
}

impl TurnEngine {
    pub(crate) async fn group_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> bool {
        let compacting = !turn.run(&ws.read(), |run| run.extra.truthy("reaction")).unwrap_or(false) && turn.sender.agent().is_none() && is_compact(prompt);
        // A guest's message: answered without a session, and by nobody once the link has ended.
        let guest = turn.sender.guest().cloned().or_else(|| turn.run(&ws.read(), |run| guest_origin(&run.extra).cloned()).flatten());
        // What a guest attached is among the channel's files before anyone answers, as the JavaScript keeps it at every save.
        if guest.is_some() {
            ws.artifacts().said(ws, &turn.chat_id);
        }
        // Members that a mention woke before a retry or a restart stay in the line.
        let asked = {
            let state = ws.read();
            let Some(chat) = state.chat(&turn.chat_id) else { return false };
            let run = state.run(&turn.run_id).map(|run| run.extra.clone()).unwrap_or_default();
            let mut order = speakers_of(&state, &ws.team(), chat, prompt, Some(&run), turn.sender.author.as_ref());
            let woken = run.at("recovery").list("woken");
            let there = |id: &&str| chat.bot_ids.iter().flatten().any(|held| held == id) && state.bot(id).is_some();
            order.extend(woken.iter().filter_map(|woken| woken.text("botId")).filter(there).map(str::to_owned));
            order
        };
        let asked = match &guest {
            Some(from) => ws.guests().speakers(ws, &turn.chat_id, asked, prompt, from),
            None => asked,
        };
        let (mut order, mut woken, over) = {
            let mut state = ws.write();
            let recovery = state.run(&turn.run_id).map(|run| run.extra.at("recovery").clone()).unwrap_or_default();
            let order = asked;
            let woken = recovery.list("woken").to_vec();
            let over = recovery.whole("done").and_then(|done| usize::try_from(done).ok()).unwrap_or(0);
            if let Some(run) = state.run_mut(&turn.run_id) {
                run.extra.put("speakers", order.clone());
                if compacting {
                    run.extra.put("command", "compact");
                } else if !run.extra.has("routerInherited") {
                    // The policy the run came with, kept apart from the one its first routed bot sets.
                    run.extra.put("routerInherited", options::router_policy(run.extra.at("routerPolicy")).map_or(Value::Null, Value::Object));
                }
            }
            (order, woken, over)
        };
        let caller = if compacting { None } else { self.caller_of(ws, turn, prompt, &order) };
        self.start_clock(turn);
        let cut = || ws.is_closing() || !turn.is_live();
        let mut failures: Vec<Value> = turn.run(&ws.read(), |run| run.extra.list("failures").to_vec()).unwrap_or_default();
        let mut ending = "failed";
        let mut again = None;
        // What a retry or a restart doesn't repeat. A bot's next reply has a checkpoint of its own.
        let done = |at: usize| {
            if let Some(run) = ws.write().run_mut(&turn.run_id) {
                let recovery = run.extra.object_mut("recovery");
                recovery.put("done", at + 1);
                recovery.shift_remove("botId");
            }
        };
        // The line grows while it is worked off.
        let mut next = 0;
        while next < order.len() {
            let at = next;
            next += 1;
            if cut() {
                break;
            }
            if at < over {
                continue;
            }
            let bot = &order[at].clone();
            let nth = order[..=at].iter().filter(|held| *held == bot).count();
            if nth == 1 && self.has_spoken(ws, turn, bot, compacting, &failures) {
                continue;
            }
            {
                // A second reply doesn't take up the updates of the first.
                let from = said_until(&ws.read(), turn, bot);
                let mut held = turn.state();
                held.live.next_reply(Some(bot.clone()), from);
                held.intent.clear();
                held.more.shift_remove("streamBreak");
            }
            ws.mark("live");
            // The team's roles can have changed since the message came.
            let allowed = topic_access(ws, &ws.read(), turn);
            if compacting {
                let compacted = match allowed {
                    Ok(()) => self.compact_speaker(ws, turn, bot).await,
                    Err(error) => Err(error.into()),
                };
                match compacted {
                    Ok(()) if cut() => break,
                    Ok(()) => end_of_speakers(&mut ws.write(), &turn.chat_id, bot),
                    Err(error) => {
                        ending = self.missed(ws, turn, bot, &error, &mut failures);
                    }
                }
                done(at);
                continue;
            }
            let from = woken.iter().find(|woken| woken.whole("turn") == i64::try_from(at).ok()).and_then(|woken| woken.filled("from")).map(str::to_owned);
            let by = match from {
                Some(from) => Some(groups::Caller { via: Some(json!("mention")), from_bot_id: Some(from), from_name: None }),
                None => caller.clone(),
            };
            let call = by.as_ref().and_then(|caller| {
                let mut state = ws.write();
                let bot = state.bot(bot).cloned()?;
                state.run_mut(&turn.run_id).and_then(|run| groups::begin_call(run, &bot, caller, now_ms(), nth))
            });
            let answered = match allowed {
                Ok(()) => self.speaker_turn(ws, turn, bot, prompt, call, guest.is_some()).await,
                Err(error) => Err(error.into()),
            };
            let ends = |status: &str| {
                if let Some(run) = ws.write().run_mut(&turn.run_id) {
                    groups::end_call(run, call, status, now_ms());
                }
            };
            match answered {
                _ if cut() => break,
                Ok(said) => {
                    // Nobody is woken by what was said to a guest.
                    if said && guest.is_none() {
                        self.wake_named(ws, turn, bot, at, &failures, &mut order, &mut woken);
                    }
                    done(at);
                    ends("done");
                    self.settle_speaker(ws, turn, bot);
                }
                Err(missed) if missed.again.is_some() => {
                    again = missed.again;
                    break;
                }
                Err(missed) => {
                    // A draft that was never judged is dropped, not kept as this bot's update.
                    if turn.state().more.truthy("routerHold") {
                        crate::steer::drop_held(ws, turn);
                    }
                    turn.commit_interim(ws);
                    ends("failed");
                    ending = self.missed(ws, turn, bot, &missed.error, &mut failures);
                    done(at);
                    self.settle_speaker(ws, turn, bot);
                }
            }
        }
        if again.is_none() && !ws.is_closing() && !turn.state().stopped {
            // A link that ended leaves a guest's message with nobody to answer it, and nothing to show for that.
            if guest.is_some()
                && order.is_empty()
                && let Some(run) = ws.write().run_mut(&turn.run_id)
            {
                run.extra.put("noOutput", true);
                run.extra.put("silent", true);
            }
            self.group_ended(ws, turn, &order, &failures, ending);
        }
        self.wind_down(ws, turn, None, None, again).await
    }

    /// The members that a reply names answer next, unless they wait to already.
    #[allow(clippy::too_many_arguments)]
    fn wake_named(&self, ws: &Workspace, turn: &Turn, bot: &str, at: usize, failures: &[Value], order: &mut Vec<String>, woken: &mut Vec<Value>) {
        let mut state = ws.write();
        let named: Vec<String> = {
            let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return };
            if chat.extra.yes("projectChat") || run.extra.truthy("reaction") || run.extra.truthy("inbox") || drafting(run) {
                return;
            }
            let own = |message: &&bk_state::Message| {
                message.run_id.as_deref() == Some(&run.id) && message.role == "assistant" && message.bot_id.as_deref() == Some(bot)
            };
            let said: Vec<&str> = chat.messages.since(turn.state().live.from()).filter(own).map(|message| message.words()).collect();
            groups::woken_by(chat, state.bots(), bot, &said.join("\n\n")).into_iter().map(|bot| bot.id.clone()).collect()
        };
        let before = order.len();
        for next in named {
            if order.len() >= groups::GROUP_REPLY_MAX {
                break;
            }
            if order[at + 1..].contains(&next) || failures.iter().any(|failure| failure.text("botId") == Some(&next)) {
                continue;
            }
            woken.push(json!({"turn": order.len(), "botId": next, "from": bot}));
            order.push(next);
        }
        if order.len() > before
            && let Some(run) = state.run_mut(&turn.run_id)
        {
            run.extra.object_mut("recovery").put("woken", woken.clone());
            run.extra.list_mut("speakers").extend(order[before..].iter().map(|id| json!(id)));
        }
    }

    /// Whether a bot had its say already, before a restart or in an attempt before this one.
    fn has_spoken(&self, ws: &Workspace, turn: &Turn, bot: &str, compacting: bool, failures: &[Value]) -> bool {
        let state = ws.read();
        let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return true };
        let role = if compacting { "command" } else { "assistant" };
        let own = |message: &bk_state::Message| {
            message.run_id.as_deref() == Some(&run.id) && message.role == role && message.interim != Some(true) && message.bot_id.as_deref() == Some(bot)
        };
        run.extra.at("recovery").texts("silentMembers").contains(&bot)
            || failures.iter().any(|failure| failure.text("botId") == Some(bot))
            || chat.messages.since(turn.state().live.first).any(own)
    }

    /// Notes that a bot didn't answer, and why. Gives how the run ends when none did.
    fn missed(&self, ws: &Workspace, turn: &Turn, bot: &str, error: &Failure, failures: &mut Vec<Value>) -> &'static str {
        let more = turn.state().more.clone();
        let detail = if is_request_too_large(&error.as_value()) {
            "This message or its attachments are too large to send. Remove large files or split it up."
        } else {
            more.text("filterDetail").or_else(|| more.text("failoverDetail")).unwrap_or_else(|| error.message())
        };
        failures.push(json!({"botId": bot, "detail": detail}));
        if let Some(run) = ws.write().run_mut(&turn.run_id) {
            run.extra.put("failures", failures.clone());
        }
        crate::turn::ending(error)
    }

    /// A routed bot's trace goes on its reply, and its saving is counted, once.
    fn settle_speaker(&self, ws: &Workspace, turn: &Turn, bot: &str) {
        ws.router().settle_speaker(&mut ws.write(), &turn.chat_id, &turn.run_id, bot);
    }

    /// What the bots' turns came to together.
    fn group_ended(&self, ws: &Workspace, turn: &Turn, order: &[String], failures: &[Value], ending: &str) {
        let mut state = ws.write();
        let names: Vec<String> = failures
            .iter()
            .map(|failure| {
                let name = failure.text("botId").and_then(|id| state.bot(id)).map_or("A bot", |bot| bot.name.as_str());
                format!("{name}: {}", failure.text("detail").unwrap_or_default())
            })
            .collect();
        let first = turn.state().live.first;
        let replied = state
            .chat(&turn.chat_id)
            .is_some_and(|chat| chat.messages.since(first).any(|message| message.role == "assistant" && message.run_id.as_deref() == Some(&turn.run_id)));
        let pending = state.run(&turn.run_id).is_some_and(|run| ws.surfaces().are_pending(run));
        let Some(run) = state.run_mut(&turn.run_id) else { return };
        let extra = &mut run.extra;
        // The run's own policy is the one of its first routed bot, as its trace is.
        let router = extra.at("router").clone();
        if router.is_object() && extra.list("routers").contains(&router) {
            extra.put("routerPolicy", json!({"level": router.at("level"), "job": router.at("job"), "depth": router.whole("depth").unwrap_or(0)}));
        }
        if !order.is_empty() && extra.at("recovery").list("silentMembers").len() == order.len() {
            extra.put("silent", true);
            extra.put("noOutput", true);
        }
        // A bot that was woken and said something is shown. One that had nothing to say stays hidden.
        if extra.truthy("reaction") && !extra.truthy("noOutput") && !extra.truthy("revealed") && (replied || pending) {
            extra.put("revealed", true);
            if !extra.truthy("inbox") {
                extra.shift_remove("notify");
            }
        }
        if !names.is_empty() {
            run.detail = Some(names.join(" · "));
        }
        if failures.len() == order.len() && !run.extra.truthy("silent") {
            run.status = "Needs you".into();
            run.ending = Some(ending.into());
        } else {
            run.status = "Completed".into();
        }
    }

    /// Who called the bots that answer: the person by name, or the project's coordinator.
    fn caller_of(&self, ws: &Workspace, turn: &Turn, prompt: &str, order: &[String]) -> Option<groups::Caller> {
        let state = ws.read();
        let (chat, run) = (state.chat(&turn.chat_id)?, state.run(&turn.run_id)?);
        let first = order.first()?;
        if run.extra.truthy("reaction") || run.extra.truthy("coordinatorWake") {
            return None;
        }
        let agent = turn.sender.agent().map(bk_core::people::agent_name).filter(|name| !name.is_empty());
        let author = || turn.sender.author.as_ref().and_then(|author| author.filled("name")).map(str::to_owned);
        let person = agent.or_else(author).unwrap_or_else(|| "You".into());
        if !chat.extra.yes("projectChat") {
            // Only the bots that a message names are called. Without a name every one answers in turn.
            let named = !groups::mentioned(chat, state.bots(), prompt).is_empty();
            return named.then(|| groups::Caller { via: Some(json!("mention")), from_bot_id: None, from_name: Some(person) });
        }
        let routing = run.extra.at("routing");
        if routing.truthy("specialist") && routing.text("botId") == Some(first) {
            let coordinator = rules::project_of(&state, chat).and_then(|project| ws.projects().coordinator(&state, project)).filter(|bot| bot != first);
            if let Some(coordinator) = coordinator {
                return Some(groups::Caller { via: Some(json!("routed")), from_bot_id: Some(coordinator), from_name: None });
            }
        }
        Some(groups::Caller { via: Some(json!("project")), from_bot_id: None, from_name: Some(person) })
    }

    /// One bot's reply, from its route to its message in the chat. True when it said something. A guest's message
    /// (`guest`) is answered without a route or a session.
    // A turn that is missed carries what is said of it, a few times in a turn at most.
    #[allow(clippy::result_large_err)]
    async fn speaker_turn(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        bot: &str,
        prompt: &str,
        call: Option<usize>,
        guest: bool,
    ) -> std::result::Result<bool, Missed> {
        let text = if guest {
            let text = ws.guests().reply(ws, turn, bot).await?;
            if let Some(run) = ws.write().run_mut(&turn.run_id) {
                let model = run.model.clone().map_or(Value::Null, Value::Object);
                groups::note_call_model(run, call, &model);
            }
            text
        } else {
            let folder = ws.dir().join("files").join(bot);
            std::fs::create_dir_all(&folder).map_err(Error::from)?;
            let attachments = {
                let state = ws.read();
                let seen = state.chat(&turn.chat_id).map(|chat| unseen_from(chat, bot)).unwrap_or_default();
                self.unseen_attachments(&state, turn, bot, seen)
            };
            let routed = ws.router().prepare_speaker(ws, turn, Speaker { bot: bot.to_owned(), prompt: prompt.to_owned(), attachments, folder }).await?;
            if ws.is_closing() || !turn.is_live() {
                return Ok(false);
            }
            self.member_turn(ws, turn, bot, routed.as_ref(), call).await?
        };
        if ws.is_closing() || !turn.is_live() {
            return Ok(false);
        }
        let choice = turn.state().more.at("route").at("choice").clone();
        let (silent, nothing) = {
            let state = ws.read();
            let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return Ok(false) };
            let held = turn.state();
            let tail = if text.is_empty() { &held.live.stream } else { &text };
            let silent = !drafting(run) && bk_talk::silent_reply::is_silent(tail);
            let reacted = held.more.text("reactedBy") == Some(bot) && text.is_empty() && held.live.stream.is_empty();
            (silent, (silent || reacted) && !bk_talk::transcript::has_committed_interim(chat, run, &held.live))
        };
        if nothing {
            if let Some(run) = ws.write().run_mut(&turn.run_id) {
                run.extra.object_mut("recovery").list_mut("silentMembers").push(json!(bot));
            }
            turn.state().live.stream.clear();
        } else {
            self.commit_assistant(ws, turn, bot, if silent { "" } else { &text })?;
            if guest {
                told_to_a_guest(&mut ws.write(), turn);
            }
        }
        if choice.is_object() {
            let _ = self.holds.lock().succeeded(&choice);
            self.health.lock().record(&choice, true, now_ms());
        }
        // Its own session never saw what a guest said, so that stays unread for its next turn.
        if guest {
            return Ok(!nothing);
        }
        let card_seen = turn.state().more.at("cardSeen").number(bot);
        if let Some(chat) = ws.write().chat_mut(&turn.chat_id) {
            match card_seen {
                Some(seen) => groups::mark_seen_at(chat, bot, Some(seen)),
                None => groups::mark_seen(chat, bot),
            }
        }
        Ok(!nothing)
    }

    /// The bot's session, what it is told, and its reply.
    // A turn that is missed carries what is said of it, a few times in a turn at most.
    #[allow(clippy::result_large_err)]
    async fn member_turn(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        bot: &str,
        routed: Option<&RoutedSpeaker>,
        call: Option<usize>,
    ) -> std::result::Result<String, Missed> {
        let holder = Holder::Member(bot.to_owned());
        let view = self.view_for(ws, turn, bot, routed).await?;
        turn.set_view(Some(view));
        let opening = Opening { bot: bot.to_owned(), holder: holder.clone(), speaks: true, compacts: false, hears: Hears::Turn, apart: false };
        let opened = self.open_session(ws, turn, opening).await;
        let mut held = match opened {
            Ok(session) => Some(session),
            Err(error) => {
                turn.set_view(None);
                let again = self.mend(ws, turn, None, &error, bot, &holder).await;
                return Err(Missed { error, again });
            }
        };
        self.mark_time(turn, "opened");
        if let Some(session) = &held {
            self.note_model(ws, turn, session);
        }
        if call.is_some() {
            let mut state = ws.write();
            if let Some(run) = state.run_mut(&turn.run_id) {
                let model = run.model.clone().map_or(Value::Null, Value::Object);
                groups::note_call_model(run, call, &model);
            }
        }
        let answered = self.member_reply(ws, turn, bot, &mut held, routed).await;
        turn.set_view(None);
        ws.artifacts().turn_over(&turn.run_id);
        let cut = ws.is_closing() || !turn.is_live();
        let Some(session) = held else { return answered.map_err(Missed::from) };
        match answered {
            Ok(text) => {
                session.close(false).await;
                Ok(text)
            }
            // Interrupted: a send that was refused is no second failure.
            Err(_) if cut => {
                session.close(false).await;
                Ok(String::new())
            }
            Err(error) => {
                let again = self.mend(ws, turn, Some(&session), &error, bot, &holder).await;
                if again.is_none() {
                    let choice = turn.state().more.at("route").at("choice").clone();
                    if choice.is_object() && health_failure(&error.as_value()) {
                        self.health.lock().record(&choice, false, now_ms());
                    }
                    session.abort().await;
                }
                let keeps = again.as_ref().is_some_and(|again| again.keeps_session);
                session.close(!keeps).await;
                Err(Missed { error, again })
            }
        }
    }

    async fn member_reply(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        bot: &str,
        held: &mut Option<Session>,
        routed: Option<&RoutedSpeaker>,
    ) -> std::result::Result<String, Failure> {
        let cut = || ws.is_closing() || !turn.is_live();
        let Some(session) = held.as_mut().filter(|_| !cut()) else { return Ok(String::new()) };
        let (project_chat, plans, wakes, inbox, child) = {
            let state = ws.read();
            let project = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.yes("projectChat"));
            let has = |key: &str| state.run(&turn.run_id).is_some_and(|run| run.extra.truthy(key));
            (project, has("planTurn"), has("coordinatorWake"), has("inbox"), has("childBotId"))
        };
        if project_chat {
            self.apply_mode(ws, turn, session).await?;
        }
        let handoff = if turn.recovering || plans { String::new() } else { self.todo_handoff(ws, turn, session).await };
        if cut() {
            return Ok(String::new());
        }
        let given = turn.parts.get::<Given>().unwrap_or_default();
        let (told, attachments) = {
            let state = ws.read();
            let chat = rules::chat(&state, &turn.chat_id)?;
            let speaker = rules::bot(&state, bot)?;
            if wakes && !ws.projects().matches_wake(&state, chat, bot, turn.sender.agent()) {
                turn.state().stopped = true;
                turn.cancel.cancel();
                return Ok(String::new());
            }
            // A session that read less than the bot itself hears the bot's own replies elsewhere
            // too. A bot that was woken reads only what is new.
            let read = chat.extra.at("members").at(bot).at("sessions").at(HARNESS).number("through").unwrap_or(0.0);
            let since = Some(read).filter(|read| !wakes && *read < chat.extra.at("members").at(bot).number("seen").unwrap_or(0.0)).map(|read| read as usize);
            // One that is posted while the bot answers is read in its next turn.
            if let Some(seq) = chat.extra.number("cardSeq") {
                turn.state().more.object_mut("cardSeen").put(bot, bk_base::json::number(seq));
            }
            let told = if inbox {
                let hidden = state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("reaction"));
                let text = ws.inbox().request(&state, turn, hidden)?;
                if hidden {
                    text
                } else {
                    let from = given.message.extra.object("from").or(turn.sender.from.as_ref());
                    let who = Some(bk_core::people::agent_speaker(from)).filter(|who| !who.is_empty()).unwrap_or_else(|| "External agent".into());
                    format!("{who}: {text}\n\n(Reply as {}.)", speaker.name)
                }
            } else {
                let speakers = ws.people(&state).speakers(chat);
                let mut told = groups::catch_up(chat, speaker, state.bots(), &|message| speakers.name(message), since);
                if wakes {
                    told += ws.projects().wake_note();
                }
                if child {
                    told += "\n\n";
                    told += given.message.words();
                }
                told
            };
            let files =
                if project_chat && !inbox { self.unseen_attachments(&state, turn, bot, since.unwrap_or_else(|| unseen_from(chat, bot))) } else { Vec::new() };
            (told, files)
        };
        turn.state().more.put("routerHold", routed.is_some_and(|routed| routed.drafts));
        let mut input = Map::new();
        input.put("prompt", [told.as_str(), routed.map_or("", |routed| routed.note.as_str()), &handoff].concat());
        input.set("attachments", (!attachments.is_empty()).then_some(attachments));
        let mut text = self.send_turn(ws, turn, session, bot, input, false).await?.text;
        if cut() {
            return Ok(String::new());
        }
        if routed.is_some_and(|routed| routed.reviews) {
            text = self.reviewed(ws, turn, held, bot, text).await?;
            if cut() {
                return Ok(String::new());
            }
        }
        let reacted = turn.state().more.text("reactedBy") == Some(bot);
        let worked = turn.run(&ws.read(), has_worked).unwrap_or(false);
        if text.is_empty() && !reacted && !worked && js::trim(&turn.state().live.stream).is_empty() {
            let name = ws.read().bot(bot).map(|bot| bot.name.clone()).unwrap_or_default();
            return Err(Error::new(format!("{name} finished without a reply.")).into());
        }
        // The session has read everything, its own reply too, which is about to be the last message.
        let mut state = ws.write();
        let read = state.chat(&turn.chat_id).map_or(0, |chat| chat.messages.len()) + usize::from(!text.is_empty());
        Holder::Member(bot.to_owned()).keep(&mut state, &turn.chat_id, |kept| {
            if kept.at("sessions").at(HARNESS).is_object() {
                kept.object_mut("sessions").object_mut(HARNESS).put("through", read);
            }
        });
        Ok(text)
    }

    /// The view of the chat for a bot's turn, with the model it answers on now.
    async fn view_for(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, routed: Option<&RoutedSpeaker>) -> Result<Chat> {
        let (mut view, project, picked) = {
            let state = ws.read();
            let chat = rules::chat(&state, &turn.chat_id)?;
            let view = member_view(ws, &state, chat, rules::bot(&state, bot)?);
            let agent = state.run(&turn.run_id).map(|run| run.extra.at("agent").clone()).unwrap_or_default();
            let picked = agent.at("model").clone();
            let picked = (agent.text("botId") == Some(bot) && picked.is_object()).then_some(picked);
            let project = if chat.extra.yes("projectChat") {
                let own = chat.extra.at("members").at(bot).at("botModel");
                let choice =
                    picked.clone().or_else(|| ws.projects().model_for(&state, rules::project_of(&state, chat), bot, Some(own).filter(|own| own.is_object())));
                choice.and_then(|choice| self.real_model(ws, &state, chat, choice))
            } else {
                None
            };
            (view, project, picked)
        };
        if let Some(choice) = project {
            match validate(&self.catalog(ws).await, &choice) {
                Ok(model) => view.model = Some(model),
                // A model of the coordinator's that is gone gives way to the bot's own. One that the
                // person picked is an error.
                Err(error) if picked.is_some() => return Err(error),
                Err(_) => {}
            }
        }
        if let Some(model) = routed.and_then(|routed| routed.model.as_ref()).and_then(Value::as_object) {
            view.model = Some(model.clone());
        }
        Ok(view)
    }

    /// The model a choice stands for: the router's own pick when it is the router.
    fn real_model(&self, ws: &Workspace, state: &State, chat: &Chat, choice: Value) -> Option<Value> {
        if !is_router(&choice) {
            return Some(choice);
        }
        if !router_ready(state) {
            return None;
        }
        let effort = choice.filled("reasoningEffort").filter(|effort| !options::ROUTER_LEVELS.contains(effort)).map(str::to_owned);
        let mut plain = choice.clone();
        plain.drop_field("reasoningEffort");
        let mut real = ws.router().resolve(state, &plain, Some(chat))?;
        if let Some(effort) = effort {
            real.put("reasoningEffort", effort);
        }
        Some(real)
    }

    /// The files a bot hasn't seen in a project's chat, and the ones of this turn. One that is gone
    /// is passed over.
    fn unseen_attachments(&self, state: &State, turn: &Turn, bot: &str, since: usize) -> Vec<Value> {
        let Some(chat) = state.chat(&turn.chat_id).filter(|chat| chat.extra.yes("projectChat")) else { return Vec::new() };
        if state.bot(bot).is_none() || state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("inbox")) {
            return Vec::new();
        }
        let given = turn.parts.get::<Given>().unwrap_or_default();
        let sent = chat.messages.since(since).filter(|message| message.role == "user").flat_map(|message| message.attachments.iter().flatten());
        let mut files: Vec<Value> = Vec::new();
        for file in sent.chain(&given.files) {
            let known = |file: &Value| files.iter().any(|held: &Value| held.at("path") == file.at("path"));
            if file.filled("path").is_none() || known(file) {
                continue;
            }
            if let Some(checked) = options::attachments(&Value::Array(vec![file.clone()])).ok().and_then(|checked| checked.into_iter().next())
                && !known(&checked)
            {
                files.push(checked);
            }
        }
        files
    }
}

/// From which message on a bot hasn't read a chat, in the session that read the least of it.
fn unseen_from(chat: &Chat, bot: &str) -> usize {
    let member = chat.extra.at("members").at(bot);
    let read = member.at("sessions").as_object().into_iter().flat_map(Map::values).filter_map(|session| session.number("through"));
    read.fold(member.number("seen").unwrap_or(0.0), f64::min).max(0.0) as usize
}
