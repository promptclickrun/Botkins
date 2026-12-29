//! A turn, from the place it waits for to its last word.
//!
//! Follows `turn`, `scheduledTurn`, `admittedTurn`, `executeTurn` and `keepMoving` in
//! desktop/desktop/workspace.mjs.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{AskSession, Event, Turn, Workspace, queued, rules, work::Lane};
use bk_models::failover::health_failure;
use bk_proto::session::{Sent, failure};
use bk_state::{Message, Run, State};
use bk_talk::keep_moving::{Chain, Move, Reason, next_move};

use crate::{
    TurnEngine,
    failures::Again,
    harness::{Failure, Hears},
    holder::Holder,
    isolated,
    send::hidden,
    session::{Opening, Session, drafting},
    start::{Attempt, Given},
    steer::HeldDraft,
};

/// How an attempt at a turn ended.
pub(crate) enum Ended {
    /// The bot answered, or had nothing to say.
    Done,
    /// The person stopped it, or the host is closing.
    Cut,
    Failed(Failure),
}

impl From<Error> for Ended {
    fn from(error: Error) -> Self {
        Self::Failed(error.into())
    }
}

/// Whether a run is the clock's, a task's or another part's own work.
fn is_background(run: &Run) -> bool {
    run.panel_id.is_some()
        || run.task_id.is_some()
        || run.workflow_run_id.is_some()
        || !run.extra.at("scheduleId").is_null()
        || ["widgetId", "reaction", "proactive"].iter().any(|key| run.extra.truthy(key))
        || run.extra.at("recovery").truthy("proactiveCheck")
}

/// The steps that are the bot's own work: Botkins' notes among them are not.
pub(crate) fn has_worked(run: &Run) -> bool {
    run.steps.iter().any(|step| !step.id.starts_with("plugin-note-") && !step.id.starts_with("botkins-note-"))
}

impl TurnEngine {
    /// Runs a turn, and runs it again when it was cut off by something that can be mended.
    pub(crate) async fn run_turn(self: &Arc<Self>, ws: &Arc<Workspace>, first: Arc<Turn>) {
        let mut turn = first;
        loop {
            let again = {
                let lock = self.lock_of(&turn.chat_id);
                let _one = lock.lock().await;
                self.scheduled(ws, &turn).await
            };
            if !again || ws.is_closing() {
                break;
            }
            let next = if turn.state().stopped {
                None
            } else {
                let mut state = ws.write();
                let message = self.rejoined(&state, &turn.chat_id, &turn.run_id).or_else(|| turn.parts.get::<Given>().map(|given| given.message.clone()));
                message.map(|message| self.begin(ws, &mut state, &turn.run_id, message, Attempt::Again(&turn)))
            };
            match next {
                Some(Ok(next)) => {
                    turn = next;
                    ws.mark("live");
                }
                // It was stopped, or its chat went, before it could begin again.
                other => {
                    let failed = other.and_then(Result::err).filter(|_| !turn.state().stopped);
                    self.settle_run(ws, &turn, failed.map(Failure::from), &Value::Null);
                    break;
                }
            }
        }
        // Nothing of the last attempt may keep the chat busy.
        if ws.active.end(&mut ws.write(), &turn) {
            ws.mark("live");
            ws.store().look_again();
        }
    }

    /// Waits for a place, then runs the turn. True when it has to run again.
    async fn scheduled(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        let background = turn.run(&ws.read(), is_background).unwrap_or(false);
        let waits = || {
            turn.state().waiting = true;
            ws.mark("live");
        };
        let place = ws.work.acquire(Lane::Turn, background, &turn.run_id, &turn.cancel, waits).await;
        if std::mem::take(&mut turn.state().waiting) {
            ws.mark("live");
        }
        let _place = match place {
            Ok(place) => place,
            Err(error) => {
                if ws.is_closing() {
                    return false;
                }
                let ended = if turn.state().stopped { Ended::Cut } else { Ended::Failed(error.into()) };
                return self.finish(ws, turn, None, ended).await;
            }
        };
        if ws.is_closing() {
            return false;
        }
        if !turn.is_live() {
            return self.finish(ws, turn, None, Ended::Cut).await;
        }
        self.admitted(ws, turn).await
    }

    async fn admitted(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        // What was said in a chat that is kept apart never reaches the router, a session of the
        // computer's, a command or a helper.
        let apart = {
            let state = ws.read();
            let people = ws.people(&state);
            state
                .chat(&turn.chat_id)
                .is_some_and(|chat| people.grants(chat, &turn.sender).is_isolated() || isolated::is_isolated(ws, &state, chat, turn.sender.member()))
        };
        if apart {
            {
                let mut state = ws.write();
                if let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) {
                    chat.extra.put("isolated", true);
                    run.extra.put("isolated", true);
                }
            }
            let ended = self.isolated_turn(ws, turn).await;
            return self.finish(ws, turn, None, ended).await;
        }
        let prompt = turn.parts.get::<Given>().map(|given| given.prompt.clone()).unwrap_or_default();
        if turn.run(&ws.read(), |run| run.extra.truthy("routePending")).unwrap_or(false) {
            ws.projects().route(ws, turn, &prompt).await;
        }
        let group = self.settle_mode(ws, turn);
        if !group && let Err(error) = ws.router().prepare(ws, turn, &prompt).await {
            return self.finish(ws, turn, None, error.into()).await;
        }
        if ws.is_closing() {
            return false;
        }
        if group { self.group_turn(ws, turn, &prompt).await } else { self.single_turn(ws, turn, &prompt).await }
    }

    /// The chat's mode for this turn, and the model that was chosen for its work alone. True when
    /// the chat is a group's.
    fn settle_mode(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        let mut state = ws.write();
        let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return false };
        let mode = if drafting(run) {
            Some("plan")
        } else {
            match chat.mode.as_deref() {
                Some("plan") => Some("plan"),
                Some("yolo") if turn.sender.agent().is_none() => Some("yolo"),
                _ => None,
            }
        };
        run.extra.set("mode", mode);
        let group = rules::is_group(chat);
        if !group && run.extra.at("dispatchModel").is_object() {
            chat.extra.put("dispatchModel", json!({"selection": run.extra.at("dispatchModel"), "runId": run.id}));
        }
        group
    }

    async fn single_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> bool {
        let mut session = None;
        let ended = match self.attempt(ws, turn, prompt, &mut session).await {
            Ok(()) if ws.is_closing() || turn.state().stopped => Ended::Cut,
            Ok(()) => Ended::Done,
            Err(error) => Ended::Failed(error),
        };
        self.finish(ws, turn, session, ended).await
    }

    /// One attempt at the turn of a chat with one bot.
    async fn attempt(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str, held: &mut Option<Session>) -> Result<(), Failure> {
        let cut = || ws.is_closing() || !turn.is_live();
        // Only a channel has guests, and it answers them without a session.
        if turn.sender.guest().is_some() {
            return Err(Error::new(crate::session::NO_SESSION_FOR_GUESTS).into());
        }
        let given = turn.parts.get::<Given>().unwrap_or_default();
        // A script command runs its script, and no model.
        if let Some(script) = &given.script {
            let taken = match self.taken_commands(ws, turn).await {
                Ok(taken) => taken,
                Err(_) if cut() => return Ok(()),
                // Without the menu it isn't known whether the name is the harness's: nothing is guessed.
                Err(error) => return self.refuse_script(ws, turn, script.text("name").unwrap_or_default(), &error),
            };
            if ws.scripts().run(ws, turn, script, &taken).await? {
                return Ok(());
            }
        }
        let is_command = turn.sender.agent().is_none() && js::trim(prompt) == "/compact";
        let checks = turn.run(&ws.read(), |run| run.extra.at("recovery").truthy("proactiveCheck")).unwrap_or(false);
        let widget = turn.run(&ws.read(), |run| run.extra.truthy("widgetId")).unwrap_or(false);
        if !is_command && !checks && !widget && !turn.recovering {
            self.compact_first(ws, turn, prompt).await;
            if cut() {
                return Ok(());
            }
        }
        self.start_clock(turn);
        let opening = Opening { bot: turn.bot_id.clone(), holder: Holder::Chat, speaks: true, compacts: is_command, hears: Hears::Turn, apart: false };
        if checks || widget {
            return self.background_turn(ws, turn, opening, checks, prompt, held).await;
        }
        let session = held.insert(self.open_session(ws, turn, opening).await?);
        self.mark_time(turn, "opened");
        self.note_model(ws, turn, session);
        if cut() {
            return Ok(());
        }
        self.apply_mode(ws, turn, session).await?;
        let effect = self.resolve(ws, turn, session, prompt).await?;
        if cut() {
            return Ok(());
        }
        let Some(asked) = self.carry_out(ws, turn, session, effect).await? else { return Ok(()) };

        // The records a message names follow it as text, and the files it names go with it.
        let own = turn.run(&ws.read(), |run| {
            let extra = &run.extra;
            extra.truthy("planTurn") || !extra.at("scheduleId").is_null() || extra.truthy("reaction") || run.panel_id.is_some() || run.task_id.is_some()
        });
        let handoff = if own.unwrap_or(false) || turn.recovering { String::new() } else { self.todo_handoff(ws, turn, session).await };
        if cut() {
            return Ok(());
        }
        let quote = turn.parts.get::<Given>().and_then(|given| given.message.extra.text("quote").map(str::to_owned));
        let hint = self.recipe_hint(ws, turn, prompt);
        let text = [bk_talk::canvas::quoted_prompt(&asked, quote.as_deref()), given.context.clone(), handoff, hint].concat();
        let cascade = |ws: &Workspace| {
            turn.run(&ws.read(), |run| {
                let plan = run.extra.at("router").at("plan");
                (plan.text("pattern") == Some("cascade") && !plan.truthy("done"), plan.is_object() && !plan.truthy("done"))
            })
        };
        let holds = cascade(ws).unwrap_or_default().0;
        turn.state().more.put("routerHold", holds);
        let mut input = Map::new();
        input.put("prompt", text);
        input.put("attachments", given.files.clone());
        let mut said = self.send_turn(ws, turn, session, &turn.bot_id, input, false).await?.text;
        if cut() {
            return Ok(());
        }
        if cascade(ws).unwrap_or_default().1 {
            said = self.reviewed(ws, turn, held, &turn.bot_id, said).await?;
            if cut() {
                return Ok(());
            }
        }
        let Some(session) = held.as_mut() else { return Ok(()) };
        self.commit_reply(ws, turn, session, said).await
    }

    /// A script command that can't run says why, where its result would be.
    fn refuse_script(&self, ws: &Workspace, turn: &Turn, name: &str, error: &Error) -> Result<(), Failure> {
        let why = format!(
            "/{name} did not run: Botkins could not read this chat's commands to be sure that /{name} is not one of its model provider's ({}). Try again.",
            error.shown()
        );
        let mut state = ws.write();
        let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return Ok(()) };
        run.extra.put("command", name);
        // A routine's or a task's script that couldn't run is a run that failed.
        if run.extra.at("scheduleId").is_null() && run.task_id.is_none() {
            chat.messages.push(command_line(Some(&run.id), None, &why));
            return Ok(());
        }
        let mut message = Message::new("assistant", why.clone(), now_ms());
        message.run_id = Some(run.id.clone());
        chat.messages.push(message);
        Err(Error::new(js::head(&why, 300)).into())
    }

    /// The recipes that fit what the person asked for, after their own words.
    fn recipe_hint(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> String {
        let state = ws.read();
        let (Some(chat), Some(bot)) = (state.chat(&turn.chat_id), state.bot(&turn.bot_id)) else { return String::new() };
        if state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("planTurn")) {
            return String::new();
        }
        let asking = bk_core::Prompting {
            ws,
            state: &state,
            chat,
            bot,
            turn: Some(turn),
            sender: &turn.sender,
            owner_only: ws.people(&state).is_owner_only(chat),
            interactive: true,
            external: turn.sender.agent().is_some(),
            light: false,
            window: None,
        };
        ws.recipes().suggestions(&asking, prompt)
    }

    /// Waits for the turns under way to let go, when the host stops. They go on when it opens again.
    pub(crate) async fn close(&self, ws: &Workspace) {
        const PATIENCE: Duration = Duration::from_secs(5);
        let gone = async {
            while !ws.active.is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(PATIENCE, gone).await.is_err() {
            tracing::warn!("Some turns didn't end in time. They go on when Botkins opens again.");
        }
    }

    /// Lets the router's reviewers and judge read what the root wrote, and gives the final reply.
    pub(crate) async fn reviewed(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        held: &mut Option<Session>,
        bot: &str,
        text: String,
    ) -> Result<String, Failure> {
        let Some(session) = held.take() else { return Ok(text) };
        // The router asks the root to mend its work in this same session.
        let shared = Arc::new(tokio::sync::Mutex::new(session));
        let ask: AskSession = {
            let (engine, ws, turn, shared, bot) = (self.clone(), ws.clone(), turn.clone(), shared.clone(), bot.to_owned());
            Arc::new(move |prompt| {
                let (engine, ws, turn, shared, bot) = (engine.clone(), ws.clone(), turn.clone(), shared.clone(), bot.clone());
                Box::pin(async move {
                    let mut session = shared.lock().await;
                    let mut input = Map::new();
                    input.put("prompt", prompt);
                    Ok(engine.send_turn(&ws, &turn, &mut session, &bot, input, true).await?.text)
                })
            })
        };
        let result = ws.router().after(ws, turn, text, ask).await;
        if let Ok(session) = Arc::try_unwrap(shared) {
            *held = Some(session.into_inner());
        }
        Ok(result?)
    }

    /// Writes the reply down, and goes on while the plan has open steps.
    async fn commit_reply(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: &mut Session, text: String) -> Result<(), Failure> {
        let bot = turn.bot_id.clone();
        let promoted = {
            let mut state = ws.write();
            let Some(name) = state.bot(&bot).map(|bot| bot.name.clone()) else { return Ok(()) };
            let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return Ok(()) };
            let mut held = turn.state();
            let live = &mut held.live;
            let empty = js::trim(&text).is_empty();
            let surfaces = run.extra.list("a2uiSurfaces");
            let shows = !run.extra.list("cards").is_empty() || surfaces.iter().any(|surface| surface.is_object() && !surface.truthy("deleted"));
            let updated = !run.extra.list("a2uiUpdatedIds").is_empty();
            let routine = !run.extra.at("scheduleId").is_null();
            let reaction = run.extra.truthy("reaction");
            let interim = !routine && bk_talk::transcript::has_committed_interim(chat, run, live);
            let tail = bk_talk::silent_reply::spoken(if empty { &live.stream } else { &text }).into_owned();
            let silent = !drafting(run) && bk_talk::silent_reply::is_silent(&tail);
            let reacted = held_reaction(&held.more, &bot);
            let mut nothing = run.extra.truthy("noOutput");
            if silent && !interim && !shows {
                run.extra.put("noOutput", true);
                run.extra.put("silent", true);
                nothing = true;
            } else if empty && !shows && !updated && !interim && (routine || reaction || reacted) {
                if reacted {
                    run.extra.put("silent", true);
                }
                run.extra.put("noOutput", true);
                nothing = true;
            }
            // A reaction answered with nothing is told to nobody.
            if reaction && nothing {
                run.extra.put("notify", false);
                held.live.stream.clear();
            } else if reaction && !run.extra.truthy("revealed") {
                run.extra.put("revealed", true);
                if !run.extra.truthy("inbox") {
                    run.extra.shift_remove("notify");
                }
            }
            if empty && !shows && !updated && !interim && !has_worked(run) && js::trim(&held.live.stream).is_empty() && !routine && !reaction && !reacted {
                return Err(Error::new(format!("{name} finished without a reply.")).into());
            }
            drop(held);
            let said = if silent { String::new() } else { tail };
            (nothing, said)
        };
        let (nothing, said) = promoted;
        if !nothing {
            self.commit_assistant(ws, turn, &bot, &said)?;
        }
        self.has_read_all(ws, turn, &Holder::Chat);
        if nothing {
            return Ok(());
        }
        let said = if said.is_empty() {
            let state = ws.read();
            let last = state.chat(&turn.chat_id).and_then(|chat| chat.messages.last());
            let reply = last.filter(|message| message.role == "assistant" && message.interim != Some(true) && message.run_id.as_deref() == Some(&turn.run_id));
            reply.map(|message| message.words().to_owned()).unwrap_or_default()
        } else {
            said
        };
        let goes_on = self.keeps_moving(ws, &ws.read(), turn);
        if goes_on {
            self.keep_moving(ws, turn, session, said).await;
        }
        Ok(())
    }

    /// Whether the work goes on after a reply: a person's turn in a chat with one bot, and none of
    /// Botkins' own, a plan's or a goal's.
    pub(crate) fn keeps_moving(&self, ws: &Workspace, state: &State, turn: &Turn) -> bool {
        let own = state.run(&turn.run_id).is_some_and(|run| {
            let extra = &run.extra;
            let special = ["proactive", "reaction", "goalRevision"].iter().any(|key| extra.truthy(key)) || extra.at("router").at("plan").is_object();
            !special
                && !extra.at("recovery").truthy("proactiveCheck")
                && extra.at("scheduleId").is_null()
                && run.panel_id.is_none()
                && run.task_id.is_none()
                && !drafting(run)
        });
        own && state.chat(&turn.chat_id).is_some_and(|chat| {
            !chat.extra.truthy("helper") && !chat.extra.truthy("temporary") && !rules::is_group(chat) && chat.mode.as_deref() != Some("plan")
        }) && !ws.children().has_pending(state, &turn.chat_id, &turn.run_id)
    }

    /// Gives the bot another turn in the same session while its plan has open steps, or when it
    /// named its next step without doing it. At most a few times, and never past a question, a
    /// waiting message or Stop.
    async fn keep_moving(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: &mut Session, said: String) {
        let kept = turn.run(&ws.read(), |run| run.extra.at("recovery").at("chain").clone()).unwrap_or_default();
        let counted = |key: &str| kept.whole(key).and_then(|count| usize::try_from(count).ok()).unwrap_or(0);
        let mut chain = Chain { count: counted("count"), stalls: counted("stalls"), signature: kept.text("signature").map(str::to_owned) };
        let mut text = said;
        loop {
            if turn.state().more.truthy("todoRead") {
                self.read_todos(ws, turn, session.id()).await;
            }
            let (todos, waits, helps) = {
                let state = ws.read();
                let todos = state.run(&turn.run_id).map(|run| run.extra.at("todos").clone()).unwrap_or_default();
                let waits = queued(&state, &turn.chat_id).iter().any(|item| !item.truthy("taskReviewId"));
                (todos, waits, ws.children().has_pending(&state, &turn.chat_id, &turn.run_id))
            };
            let cut = ws.is_closing() || !turn.is_live();
            // It may have started a helper itself, whose result is the next thing it hears.
            if helps {
                return;
            }
            let blocked = cut || waits || !ws.asks.of_turn(turn).is_empty();
            if !blocked && turn.parts.get::<bk_core::objective::Objective>().is_some_and(|task| task.delivered(turn.instructions().revision(), &text)) {
                return;
            }
            let Move::Continue { reason, open, input, signature, .. } = next_move(&text, &todos, &chain, blocked) else { return };
            chain.count += 1;
            match signature {
                Some(signature) => chain.signature = Some(signature),
                None => chain.stalls += 1,
            }
            {
                let mut state = ws.write();
                let from = state.chat(&turn.chat_id).map_or(0, |chat| chat.messages.len());
                if let Some(run) = state.run_mut(&turn.run_id) {
                    let reason = if reason == Reason::Plan { "plan" } else { "next-step" };
                    run.extra.put(
                        "continued",
                        json!({"count": chain.count, "limit": bk_talk::keep_moving::MAX_CONTINUATIONS, "reason": reason, "open": open.len()}),
                    );
                    let mut kept = json!({"count": chain.count, "stalls": chain.stalls});
                    kept.set("signature", chain.signature.clone());
                    run.extra.object_mut("recovery").put("chain", kept);
                }
                let mut held = turn.state();
                let speaker = held.live.speaker.take();
                held.live.next_reply(speaker, Some(from));
                held.more.put("continues", true);
            }
            let mut message = Map::new();
            message.put("prompt", input);
            let bot = turn.bot_id.clone();
            let reply = self.send_turn(ws, turn, session, &bot, message, true).await;
            if ws.is_closing() || !turn.is_live() {
                return;
            }
            match reply {
                Err(error) => {
                    // The person has the reply before it. The open steps stay open for them.
                    tracing::warn!("Continuation: {}", error.message());
                    session.abort().await;
                    turn.state().live.reply_from = None;
                    return;
                }
                Ok(Sent { text: reply, .. }) => {
                    text = if reply.is_empty() { turn.state().live.stream.clone() } else { reply };
                    if let Err(error) = self.commit_assistant(ws, turn, &bot, &text) {
                        tracing::warn!("Continuation: {}", error.message());
                        return;
                    }
                    self.has_read_all(ws, turn, &Holder::Chat);
                }
            }
        }
    }

    /// The session has read every message of the chat.
    pub(crate) fn has_read_all(&self, ws: &Workspace, turn: &Turn, holder: &Holder) {
        let mut state = ws.write();
        let read = state.chat(&turn.chat_id).map_or(0, |chat| chat.messages.len());
        holder.keep(&mut state, &turn.chat_id, |kept| {
            let under = self.runner(ws, kept.text("sessionProvider")).to_owned();
            if kept.at("sessions").at(&under).is_object() {
                kept.object_mut("sessions").object_mut(&under).put("through", read);
            }
        });
    }

    /// Puts a finished reply in the chat, with the cards the turn made.
    pub(crate) fn commit_assistant(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, text: &str) -> Result<(), Failure> {
        let events = {
            let mut state = ws.write();
            let mut text = text.to_owned();
            if state.run(&turn.run_id).is_some_and(drafting) {
                text = self.finish_plan_draft(ws, &mut state, turn, bot, &text)?;
            }
            let channel = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.truthy("channel"));
            if channel {
                text = ws.channels().scrub(&text);
            }
            let from = turn.state().live.from();
            let speaker = turn.state().live.speaker.clone().unwrap_or_else(|| bot.to_owned());
            let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return Ok(()) };
            let before = (chat.messages.len(), chat.messages.last().is_some_and(|message| message.interim == Some(true)));
            {
                let mut held = turn.state();
                if held.live.ends_with_commentary() {
                    bk_talk::transcript::cut(chat, run, &mut held.live, bk_talk::transcript::Boundary::Progress);
                }
                bk_talk::transcript::finish_reply(chat, run, &mut held.live, Some(&text));
            }
            ws.surfaces().attach(&mut state, &turn.chat_id, &turn.run_id, Some(&speaker), from);
            if channel && let Some(chat) = state.chat_mut(&turn.chat_id) {
                for index in from..chat.messages.len() {
                    if let Some(message) =
                        chat.messages.get_mut(index).filter(|m| m.role == "assistant" && m.run_id.as_deref() == Some(&turn.run_id) && m.interim != Some(true))
                    {
                        message.text = message.text.as_deref().map(|text| ws.channels().scrub(text));
                    }
                }
            }
            let quiet = state.run(&turn.run_id).is_none_or(|run| run.extra.truthy("noOutput") || run.extra.truthy("proactive"));
            let Some(chat) = state.chat(&turn.chat_id).filter(|chat| !quiet && !chat.extra.truthy("temporary") && !chat.extra.truthy("helper")) else {
                return Ok(());
            };
            let committed = bk_core::rules::complete_answer(chat, &turn.run_id)
                .filter(|answer| answer.first >= from && (chat.messages.len() > before.0 || before.1))
                .map(|answer| answer.text());
            if committed.is_some() {
                crate::outcomes::commit(turn, chat);
            }
            match committed.filter(|text| !text.is_empty()) {
                Some(text) => {
                    let name = state.bot(bot).map_or("Botkins", |bot| bot.name.as_str()).to_owned();
                    self.note_mentions(ws, &state, &turn.chat_id, &text, None, Some(&name), Some(&turn.run_id))
                }
                None => Vec::new(),
            }
        };
        ws.artifacts().said(ws, &turn.chat_id);
        for event in events {
            ws.tell(event);
        }
        Ok(())
    }

    /// The end of a turn, however it came. Puts away what it opened and asked, says in the run how
    /// it ended, and lets the next message go. True when the turn runs again instead.
    pub(crate) async fn finish(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: Option<Session>, ended: Ended) -> bool {
        let choice = turn.state().more.at("route").at("choice").clone();
        let mut again = None;
        let mut failed = None;
        if let Ended::Failed(error) = ended
            && !ws.is_closing()
            && !turn.state().stopped
        {
            if choice.is_object() && health_failure(&error.as_value()) {
                self.health.lock().record(&choice, false, now_ms());
            }
            again = self.mend(ws, turn, session.as_ref(), &error, &turn.bot_id, &Holder::Chat).await;
            if again.is_none() {
                failed = Some(error);
            }
        }
        self.wind_down(ws, turn, session, failed, again).await
    }

    /// Puts away what a turn opened and asked, and says how it ended, unless it runs again.
    pub(crate) async fn wind_down(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: Option<Session>,
        failed: Option<Failure>,
        again: Option<Again>,
    ) -> bool {
        let choice = turn.state().more.at("route").at("choice").clone();
        self.close_asks(ws, turn);
        turn.state().finishing = true;
        turn.state().ended = true;
        turn.state().steer = None;
        // Record the session used for this attempt, before writing its span.
        // A failed reopen must not inherit an earlier attempt's resume flag.
        turn.state().more.put("resumed", session.as_ref().map(|session| session.resumed));
        self.record_timing(ws, turn);
        ws.artifacts().turn_over(&turn.run_id);
        ws.children().turn_over(ws, turn);
        ws.asks.cancel(ws, Some(&turn.chat_id), false);
        let stopped = turn.state().stopped;
        if let Some(session) = session {
            if failed.is_some() {
                session.abort().await;
            }
            let widget = turn.run(&ws.read(), |run| run.extra.truthy("widgetId")).unwrap_or(false);
            let discard = widget || (!stopped && (failed.is_some() || again.is_some_and(|again: Again| !again.keeps_session)));
            session.close(discard).await;
        }
        let over = again.is_none() && !ws.is_closing();
        if stopped || over {
            ws.router().end(ws, turn).await;
        }
        if !stopped {
            if again.is_some() {
                return true;
            }
            // What a closing host was in the middle of goes on when it opens again.
            if ws.is_closing() {
                self.keep_draft(&mut ws.write(), turn, false);
                return false;
            }
        }
        self.settle_run(ws, turn, failed, &choice);
        false
    }

    /// Writes the end of a turn in its run and its chat, and tells everyone.
    ///
    /// The change that says how it ended also frees the chat and begins the turn of what waited in
    /// it. Nobody finds the chat free in between, and a restart finds all of it or none.
    pub(crate) fn settle_run(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, failed: Option<Failure>, choice: &Value) {
        let check;
        let next = {
            // A step that is still being written down belongs to the turn: it is closed with the others.
            let _recording = turn.recording.lock();
            let mut state = ws.write();
            check = state.run(&turn.run_id).map(|run| run.extra.at("recovery").at("proactiveCheck").clone()).unwrap_or_default();
            self.settle(ws, &mut state, turn, failed.as_ref(), choice);
            turn.cancel.cancel();
            ws.active.end(&mut state, turn);
            self.next_waiting(ws, &mut state, &turn.chat_id)
        };
        self.locations.lock().remove(&turn.run_id);
        ws.store().look_again();
        ws.mark("live");
        // A harness may send only a final reply, or fail before its first word.
        crate::start::start_pending_title(ws, turn);
        ws.tell(Event::Turn { chat: turn.chat_id.clone(), run: turn.run_id.clone() });
        if check.is_object() {
            // What a check of the bot's own was about, which the run doesn't keep.
            ws.tell(Event::Told { name: "proactive.turn", about: json!({"chatId": turn.chat_id, "runId": turn.run_id, "proactiveCheck": check}) });
        }
        self.resume_reactions(ws, turn);
        self.go_next(ws, &turn.chat_id, next);
    }

    fn settle(&self, ws: &Arc<Workspace>, state: &mut State, turn: &Arc<Turn>, failed: Option<&Failure>, choice: &Value) {
        let stopped = turn.state().stopped;
        let keeps = self.keeps_moving(ws, state, turn);
        let more = turn.state().more.clone();
        let now = now_ms();
        if let Some(run) = state.run_mut(&turn.run_id) {
            for key in ["recovery", "stopRequested", crate::cut_off::OPEN_CALLS] {
                run.extra.shift_remove(key);
            }
            match (failed, stopped) {
                (_, true) => {
                    run.status = "Stopped".into();
                    run.ending = Some("stopped".into());
                }
                (Some(error), _) => {
                    run.status = "Needs you".into();
                    run.ending.get_or_insert_with(|| ending(error).into());
                    run.detail = Some(crate::failures::told(&more, error).to_owned());
                }
                (None, false) => {
                    if run.is_working() {
                        run.status = "Completed".into();
                    }
                    if run.status == "Needs you" {
                        run.ending.get_or_insert_with(|| "failed".into());
                    }
                    if run.status == "Completed" && choice.is_object() {
                        let _ = self.holds.lock().succeeded(choice);
                        self.health.lock().record(choice, true, now);
                    }
                }
            }
        }
        let hid = state.run(&turn.run_id).is_some_and(hidden);
        let held_back = turn.parts.get::<HeldDraft>().is_some_and(|held| !held.0.lock().is_empty());
        {
            let mut held = turn.state();
            if hid || held_back || held.more.truthy("routerHold") {
                held.live.stream.clear();
            }
        }
        self.settle_plan_turn(state, &turn.chat_id, &turn.run_id);
        let (speaker, from) = {
            let held = turn.state();
            (held.live.speaker.clone().unwrap_or_else(|| turn.bot_id.clone()), held.live.from())
        };
        let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return };
        for key in ["routerPolicy", "dispatchModel", "turnModel"] {
            if chat.extra.at(key).text("runId") == Some(&run.id) {
                chat.extra.shift_remove(key);
            }
        }
        if keeps && !run.extra.truthy("noOutput") {
            settle_plan(run);
        }
        if run.ending.is_some() {
            bk_talk::transcript::commit_interim(chat, run, &mut turn.state().live);
        }
        let shows = !run.extra.truthy("noOutput") && !hid && ws.surfaces().are_pending(run);
        if !shows {
            run.extra.shift_remove("a2uiUpdatedIds");
        }
        close_steps(run);
        bk_talk::canvas::finish_canvas(run);
        run.finished = Some(now);
        chat.time = now;
        // Only the end of a turn sets this: the list of threads puts idle chats in its order.
        chat.extra.put("completedAt", now);
        settle_quiet(run);
        let loud = run.status != "Stopped" && run.panel_id.is_none() && !hid && !run.extra.truthy("silent") && !quiet_done(run);
        if loud && !chat.extra.truthy("temporary") && !rules::is_routine_chat(chat) {
            chat.unread = Some(true);
        }
        let panel = run.panel_id.clone();
        let about = json!({"time": now, "runId": run.id, "status": run.status, "detail": run.detail});
        if shows {
            ws.surfaces().attach(state, &turn.chat_id, &turn.run_id, Some(&speaker), from);
        }
        if let Some(panel) = panel {
            ws.routines().panel_checked(state, &panel, &about);
        }
        crate::send::change_queue(state, &turn.chat_id, |list| list.iter_mut().for_each(|item| item.drop_field("steerFailed")));
        self.pause_goal(state, &turn.chat_id, &turn.run_id);
    }

    /// Ends a run that has no turn any more, as Stop does or because the program it ran in is gone.
    pub(crate) fn end_orphan(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, status: &str, ending: &str, detail: &str) {
        let (chat, next, alone) = {
            let mut state = ws.write();
            let Some(chat) = state.run(id).filter(|run| run.is_working()).map(|run| run.chat_id.clone()) else { return };
            self.settle_plan_turn(&mut state, &chat, id);
            let now = now_ms();
            let Some((held, run)) = state.chat_and_run_mut(&chat, id) else { return };
            let draft = run.extra.at("recovery").text("draft").unwrap_or_default().to_owned();
            bk_talk::transcript::commit_interim(held, run, &mut bk_talk::Live::kept(draft, None));
            for key in ["recovery", "stopRequested", "scriptRunning", crate::cut_off::OPEN_CALLS] {
                run.extra.shift_remove(key);
            }
            run.status = status.into();
            run.ending = Some(ending.into());
            run.detail = Some(detail.into());
            close_steps(run);
            bk_talk::canvas::finish_canvas(run);
            run.finished = Some(now);
            settle_quiet(run);
            held.time = now;
            held.extra.put("completedAt", now);
            let loud = run.status != "Stopped" && run.panel_id.is_none() && !hidden(run) && !run.extra.truthy("silent") && !quiet_done(run);
            if loud && !held.extra.truthy("temporary") && !rules::is_routine_chat(held) {
                held.unread = Some(true);
            }
            rules::mark_interrupted(held, run);
            self.pause_goal(&mut state, &chat, id);
            // The chat can have gone on with another turn, whose questions stay.
            let alone = !self.is_busy(ws, &chat);
            let next = self.next_waiting(ws, &mut state, &chat);
            (chat, next, alone)
        };
        ws.compute().cancel_run(id);
        if alone {
            ws.asks.cancel(ws, Some(&chat), false);
        }
        ws.tell(Event::Turn { chat: chat.clone(), run: id.into() });
        self.go_next(ws, &chat, next);
    }
}

fn held_reaction(more: &Map, bot: &str) -> bool {
    more.text("reactedBy") == Some(bot)
}

/// How a failed turn ended: out of time, or not.
pub(crate) fn ending(error: &Failure) -> &'static str {
    if error.is(failure::TIMED_OUT) || error.is("ETIMEDOUT") { "timed-out" } else { "failed" }
}

/// Steps still open when a turn ends were cut off by it.
pub(crate) fn close_steps(run: &mut Run) {
    let open: Vec<usize> = (0..run.steps.len()).filter(|at| run.steps.get(*at).is_some_and(|step| step.status.as_deref() == Some("Running"))).collect();
    for at in open {
        if let Some(step) = run.steps.get_mut(at) {
            step.status = Some("Interrupted".into());
        }
    }
}

/// What the turn's plan came to: how many steps are open, and whether the work stopped there.
fn settle_plan(run: &mut Run) {
    run.extra.shift_remove("stoppedOpen");
    let todos = run.extra.at("todos").clone();
    let total = todos.as_array().map_or(0, Vec::len);
    if total == 0 {
        return;
    }
    let open = bk_talk::keep_moving::open_steps(&todos).len();
    run.extra.put("plan", json!({"open": open, "total": total}));
    if open > 0 && matches!(run.status.as_str(), "Completed" | "Stopped") {
        run.extra.put("stoppedOpen", true);
    }
}

/// A workflow's quiet step keeps only a reply quiet. One that failed tells the person.
pub(crate) fn settle_quiet(run: &mut Run) {
    if run.extra.yes("workflowQuiet") && run.status != "Completed" && !run.is_working() {
        run.extra.shift_remove("notify");
    }
}

fn quiet_done(run: &Run) -> bool {
    run.extra.truthy("inbox") || (run.extra.yes("workflowQuiet") && run.extra.no("notify") && run.status == "Completed")
}

/// A note of Botkins' own among a turn's steps.
pub(crate) fn note_step(run: &mut Run, kind: &str, label: &str, bot: Option<&str>) {
    let now = now_ms();
    let mut step = bk_state::Step {
        id: format!("botkins-note-{kind}-{}", bk_base::uuid()),
        name: Some("Botkins".into()),
        label: Some(label.into()),
        status: Some("Done".into()),
        started: Some(now),
        finished: Some(now),
        ..bk_state::Step::default()
    };
    step.extra.set("botId", bot);
    run.steps.push(step);
}

/// A line of Botkins' own in the chat.
pub(crate) fn command_line(run: Option<&str>, bot: Option<&str>, text: &str) -> Message {
    let mut line = Message::new("command", text, now_ms());
    line.run_id = run.map(str::to_owned);
    line.bot_id = bot.map(str::to_owned);
    line.extra.put("plain", true);
    line
}
