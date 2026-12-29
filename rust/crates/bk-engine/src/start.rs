//! How a run becomes a turn.
//!
//! The message, its run and the turn that answers it are made in one change of the state: whoever
//! looks sees all of them or none, and of two messages that come at once one waits for the other.
//! What a turn's start brings with it (events, the work itself) follows when the state is free.
//!
//! Follows `startTurn`, `reactionTurn` and `answerDetached` in desktop/desktop/workspace.mjs.

use std::{panic::AssertUnwindSafe, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, now_ms, refuse, uuid};
use bk_core::{Begin, Event, OWNER, Sender, Sent, Turn, Workspace, rules};
use bk_state::{Chat, Message, Run, State};
use futures_util::FutureExt;

use crate::{Inside, TurnEngine, options, owner, send::speakers_of};

/// In a run's recovery: the message of a turn that tells of a late result, `{ text, author?, also? }`.
const TOLD: &str = "told";

/// A project's first title waits for the model's first output, so the extra session and
/// request never compete with getting the person's work started.
const TITLE_PENDING: &str = "titlePending";

pub(crate) fn start_pending_title(ws: &Arc<Workspace>, turn: &Turn) {
    let wanted = {
        let mut held = turn.state();
        held.more.shift_remove(TITLE_PENDING).is_some() && !held.more.truthy("discardPrivateOutput")
    };
    if wanted && !ws.is_closing() && ws.read().chat(&turn.chat_id).is_some_and(|chat| !chat.is_archived()) {
        ws.titles().started(ws, &turn.chat_id);
    }
}

/// The message of such a turn again, for one a restart cut off.
pub(crate) fn told_again(chat: &Chat, run: &Run) -> Option<Message> {
    let told = run.extra.at("recovery").at(TOLD);
    // A main chat that has been started over since has nothing to tell it in.
    if chat.main == Some(true) && run.extra.at("forkId") != chat.extra.at("activeFork") {
        return None;
    }
    let mut message = Message::new("user", told.text("text")?, run.time);
    message.run_id = Some(run.id.clone());
    for key in ["author", "also"] {
        message.extra.set(key, options::present(told.at(key)));
    }
    // [`TurnEngine::begin`] asks again whether it is still the person's.
    message.extra.set("channelOwner", run.extra.has(owner::OWNERS_RUN).then_some(true));
    Some(message)
}

/// What a turn was started with, for the parts of it that need the message again.
#[derive(Clone, Debug, Default)]
pub(crate) struct Given {
    pub message: Message,
    /// What the model is asked, before anything is added to it.
    pub prompt: String,
    /// The files the person attached, and those a mention names, which go to the model without being
    /// listed.
    pub files: Vec<Value>,
    /// What follows the message: the records it names, and what was posted meanwhile.
    pub context: String,
    /// A script command the person typed: `{ name, args }`.
    pub script: Option<Value>,
}

/// Which attempt at a run a turn is.
#[derive(Clone, Copy)]
pub(crate) enum Attempt<'a> {
    First,
    /// It goes on with one that a restart cut off.
    Resumed,
    /// It takes the place of this one, which ended and has to run again.
    Again(&'a Arc<Turn>),
    /// The bot's part of a run whose first part, a script, was another's and holds the chat.
    After(&'a Arc<Turn>),
}

/// A change that may have begun a turn, and what follows from it once the state is free again.
#[derive(Default)]
#[must_use = "a turn that has begun has to be run: see `TurnEngine::go`"]
pub(crate) struct Begun {
    pub turn: Option<Arc<Turn>>,
    /// The run of a message that went to somebody outside: it has no turn here.
    pub sent: Option<String>,
    pub events: Vec<Event>,
    /// The offer to pay that the message takes back.
    pub offer: Option<String>,
    /// It is the first message of the chat, which may give it a name.
    pub first: bool,
    /// The task whose result the turn is to look at.
    pub review: Option<String>,
    /// The bot is greeted.
    pub greets: Option<String>,
    /// The chat's mode was switched, and what waits in it can go.
    pub drains: bool,
}

impl TurnEngine {
    /// Tells a bot something in a turn no message is shown for. It stays hidden from the apps until
    /// the bot really replies, and an answer of nothing leaves nothing at all.
    ///
    /// `options`: `emoji` and `reactionPlan` of a reaction; `child`, whose result it is; `agent`,
    /// `coordinatorWake` and `title` for a project's coordinator; `agentOrigin`; `inbox`.
    pub(crate) fn tell_bot(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, prompt: &str, options: &Map) -> Result<Sent> {
        self.tell_bot_if(ws, id, prompt, options, &mut |_| true)
    }

    /// [`Self::tell_bot`], where `take` claims what is told of in the change that begins the turn.
    pub(crate) fn tell_bot_if(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        id: &str,
        prompt: &str,
        options: &Map,
        take: &mut dyn FnMut(&mut State) -> bool,
    ) -> Result<Sent> {
        ws.open_for_work()?;
        let begun = {
            let mut state = ws.write();
            let Some(chat) = state.chat(id).filter(|_| !self.is_busy(ws, id)) else { return Err(options::unavailable()) };
            rules::assert_access(&state, chat, rules::bots_of(&state, chat)?)?;
            let now = now_ms();
            let emoji = options.filled("emoji").map(|emoji| format!(" {emoji}")).unwrap_or_default();
            let mut run =
                Run { id: uuid(), chat_id: id.into(), title: Some(format!("Reaction{emoji}")), time: now, status: "Working".into(), ..Run::default() };
            run.detail = Some(String::new());
            run.extra.set("forkId", options::present(chat.extra.at("activeFork")).filter(|_| chat.is_main()));
            run.extra.put("reaction", true);
            // It notifies once it replies: an unseen turn that fails is nobody's to fix.
            run.extra.put("notify", false);
            let child = options.at("child");
            if child.is_object() {
                run.title = Some(format!("{} result", child.text("kind").unwrap_or_default()));
                run.task_id = child.text("taskId").map(str::to_owned);
                run.panel_id = child.text("panelId").map(str::to_owned);
                run.extra.set("scheduleId", options::present(child.at("scheduleId")));
                // The run that started it. A live voice that asked for that run says this reply too.
                run.extra.set("childOf", child.filled("runId"));
                if child.yes("delegated") {
                    run.extra.set("childJobId", child.filled("id"));
                }
                run.extra.set("childBotId", child.filled("parentBotId"));
                // What a person wrote to a helper themself is new work of theirs, unless its first answer comes along.
                run.extra.set("childFollowUp", (child.truthy("followUp") && !child.truthy("earlier")).then_some(true));
            }
            let project_chat = chat.extra.yes("projectChat");
            if let Some(bot) = options.at("agent").filled("botId").filter(|_| project_chat) {
                crate::send::add_project_agent(&mut state, id, bot)?;
                run.extra.put("agent", bk_base::json!({"botId": bot}));
                run.extra.set("coordinatorWake", options::present(options.at("coordinatorWake")));
                if let Some(title) = options.filled("title") {
                    run.title = Some(title.to_owned());
                }
            }
            let origin = bk_core::people::agent_origin(options).or_else(|| child.as_object().and_then(bk_core::people::agent_origin)).cloned();
            // A helper's result goes on with the turn that asked for it, with the person's approval level when that was
            // their own channel turn. Not one for an outside agent or a member, or one a person wrote to the helper about.
            let theirs = origin.is_none()
                && !child.truthy("followUp")
                && child.at("author").filled("memberId").is_none()
                && child.texts("also").iter().all(|person| *person == OWNER);
            let owners = child.filled("runId").filter(|_| theirs).and_then(|asked| owner::owners_run(ws, &state, id, asked));
            run.extra.set("agentOrigin", origin.map(Value::Object));
            run.extra.set("inbox", options::present(options.at("inbox")));
            let mut message = Message::new("user", prompt, now);
            message.run_id = Some(run.id.clone());
            for key in ["author", "also"] {
                message.extra.set(key, options::present(child.at(key)));
            }
            message.extra.set("reactionPlan", options::present(options.at("reactionPlan")));
            if let Some(owners) = owners {
                run.extra.put(owner::OWNERS_RUN, owners);
                message.extra.put("channelOwner", true);
            }
            // A late result is taken once and its message is in no chat: it stays with the run, so that a turn a restart
            // cuts off goes on. (The Inbox keeps its own.)
            if child.is_object() && options.at("inbox").is_null() {
                let mut told = Map::new();
                told.put("text", prompt);
                for key in ["author", "also"] {
                    told.set(key, options::present(child.at(key)));
                }
                run.extra.put("recovery", bk_base::json!({ TOLD: told }));
            }
            let run_id = run.id.clone();
            if !take(&mut state) {
                return Err(options::unavailable());
            }
            state.add_run(run);
            Begun { turn: Some(self.begin(ws, &mut state, &run_id, message, Attempt::First)?), ..Begun::default() }
        };
        Ok(self.go(ws, id, begun))
    }

    /// Sends the answer to a question that outlived its turn, quoting the question.
    pub(crate) fn answer_later(self: &Arc<Self>, ws: &Arc<Workspace>, view: &Value, text: &str, person: &str) -> Result<()> {
        let mut options = Map::new();
        options.set("quote", view.text("title"));
        if person != OWNER && !person.is_empty() {
            options.put("author", Value::Object(ws.people(&ws.read()).author(person)));
        }
        self.submit_with(ws, view.text("chatId").unwrap_or_default(), text, options, Inside::default()).map(drop)
    }

    /// Goes on with a run as the bot's turn, in the chat that a turn of another kind (a script's)
    /// holds, in the change that ended that part. Gives what starts the turn, for when the state is
    /// free again. When it refuses, nothing was changed and the chat is still `held`'s.
    pub fn follow_up(self: &Arc<Self>, ws: &Arc<Workspace>, state: &mut State, held: &Arc<Turn>) -> Result<Box<dyn FnOnce() + Send>> {
        let message = self.rejoined(state, &held.chat_id, &held.run_id).ok_or_else(|| Error::new("Unknown work item"))?;
        let turn = self.begin(ws, state, &held.run_id, message, Attempt::After(held))?;
        let (engine, ws, id) = (self.clone(), ws.clone(), held.chat_id.clone());
        Ok(Box::new(move || {
            engine.go(&ws, &id, Begun { turn: Some(turn), ..Begun::default() });
        }))
    }

    /// Whether a chat works on something: a turn, or a summary of its conversation.
    pub(crate) fn is_busy(&self, ws: &Workspace, id: &str) -> bool {
        ws.active.has(id) || self.is_compacting(id)
    }

    /// Takes the chat for a run that is in the state, in the same change, and makes its turn. The
    /// chat is this turn's from here on: it has to be run ([`TurnEngine::go`]).
    pub(crate) fn begin(&self, ws: &Arc<Workspace>, state: &mut State, run_id: &str, message: Message, attempt: Attempt<'_>) -> Result<Arc<Turn>> {
        let Some(run) = state.run(run_id) else { refuse!("Unknown work item") };
        let id = run.chat_id.clone();
        let Some(chat) = state.chat(&id) else { return Err(options::unavailable()) };
        let recovering = matches!(attempt, Attempt::Resumed | Attempt::Again(_));
        let mut sender = Sender::message(&message);
        // After a failure or a restart the person's own channel turn keeps their level only while it is still theirs.
        if recovering && sender.channel_owner {
            sender.channel_owner = owner::owners_run(ws, state, &id, run_id).is_some();
        }
        // The author that is shown can be a bot. Whoever started the turn stays with the run.
        let origin = bk_core::people::agent_origin(&run.extra).or(sender.agent()).cloned();
        sender.agent_origin.clone_from(&origin);
        let recovery = run.extra.at("recovery").clone();
        let prompt = recovery.text("voicePrompt").unwrap_or_else(|| message.words()).to_owned();
        let attached = message.attachments.clone().unwrap_or_default();
        let named = |mention: &&Value| mention.text("kind") == Some("file") && !attached.iter().any(|file| file.at("path") == mention.at("path"));
        let named: Vec<Value> = message
            .extra
            .list("mentions")
            .iter()
            .filter(named)
            .map(|mention| bk_base::json!({"kind": "file", "path": mention.at("path"), "name": mention.at("label")}))
            .collect();
        let mut context = message.extra.text("context").unwrap_or_default().to_owned();
        if let Some(extra) = recovery.filled("extra") {
            context = format!("{context}\n\n{extra}");
        }
        let group = rules::is_group(chat);
        // Known from the start, so the chat is busy with the script. Only a run that says it may be
        // one is: everything else that begins a turn takes "/name" as the text it is.
        let extra = &run.extra;
        let may_script = origin.is_none()
            && extra.yes("allowScript")
            && !["reaction", "proactive"].iter().any(|key| extra.truthy(key))
            && run.panel_id.is_none()
            && !recovery.truthy("proactiveCheck")
            && !(recovering && recovery.truthy("input"))
            && !group;
        let script = if may_script { ws.scripts().command_in(state, chat, &prompt) } else { None };
        let speaker = group.then(|| speakers_of(state, &ws.team(), chat, &prompt, Some(extra), sender.author.as_ref()).into_iter().next()).flatten();
        let first = rules::message_of_run(chat, run).unwrap_or(chat.messages.len());
        let begin = Begin { chat_id: id, run_id: run_id.into(), bot_id: chat.bot_id.clone(), sender, recovering, ..Begin::default() };
        let turn = Turn::new(ws, begin);
        let revision = run.extra.at("instructionRevision").as_u64().unwrap_or_default();
        if revision > 0 {
            turn.parts.put(Arc::new(bk_core::Instructions::starting(revision)));
        }
        crate::outcomes::start(ws, &turn, revision);
        // The original claim covered the first admission. A restart or
        // retry may be on the other side of an access or audience change.
        if recovering && run.extra.has("childJobId") && !ws.teammates().allows_delegated_result(ws, state, &turn, run) {
            return Err(options::unavailable());
        }
        {
            let mut held = turn.state();
            // What the person attached themself, for the tools that read a file of theirs.
            held.more.put("attachedFiles", attached.clone());
            held.live.speaker = speaker;
            held.live.first = first;
            if recovering {
                held.intent = if recovery.truthy("payloadStage") { "Compacting conversation" } else { "Resuming reply" }.into();
                held.live.stream = recovery.text("draft").unwrap_or_default().into();
            }
        }
        let files = attached.iter().cloned().chain(named).collect();
        // What a phone stops by. A steer or a retry doesn't own the message that began the run.
        let sent = message.client_message_id.clone().filter(|_| !recovering && message.run_id.as_deref() == Some(run_id));
        turn.state().more.set("clientMessageId", sent);
        turn.parts.put(Arc::new(Given { message, prompt, files, context, script }));
        let taken = match attempt {
            Attempt::Again(before) | Attempt::After(before) => ws.active.hand_on(state, before, &turn),
            _ => ws.active.begin(state, &turn),
        };
        if !taken {
            return Err(options::unavailable());
        }
        if let Attempt::Again(before) = attempt
            && before.state().more.shift_remove(TITLE_PENDING).is_some()
        {
            turn.state().more.put(TITLE_PENDING, true);
        }
        if let Some(origin) = origin
            && let Some(run) = state.run_mut(run_id)
        {
            run.extra.put("agentOrigin", Value::Object(origin));
        }
        Ok(turn)
    }

    /// Does what follows from a change that is done: tells it, and runs the turn it began.
    pub(crate) fn go(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, begun: Begun) -> Sent {
        for event in begun.events {
            ws.tell(event);
        }
        if let Some(bot) = begun.greets {
            self.emote(ws, id, Some(&bot), "wave", None);
        }
        if let Some(offer) = begun.offer {
            ws.checkouts().withdraw(ws, id, &offer);
        }
        if let Some(task) = begun.review {
            ws.tasks().review_started(ws, &task, id);
        }
        if begun.first {
            let project = ws
                .read()
                .chat(id)
                .is_some_and(|chat| chat.project_id.is_some() || chat.extra.truthy("worktree") || chat.extra.at("job").text("where") == Some("worktree"));
            if let Some(turn) = begun.turn.as_ref().filter(|_| project) {
                turn.state().more.put(TITLE_PENDING, true);
            } else {
                ws.titles().started(ws, id);
            }
        }
        if begun.drains {
            self.drain_soon(ws, id);
        }
        let Some(turn) = begun.turn else { return Sent { run: begun.sent, ..Sent::default() } };
        // The plugins' limits begin again with a new turn. One that is recovered goes on with its own.
        if !turn.recovering {
            ws.plugins().turn_started(id);
        }
        ws.mark("live");
        let (ended, over) = tokio::sync::watch::channel(None);
        let run = turn.run_id.clone();
        let (engine, ws) = (self.clone(), ws.clone());
        tokio::spawn(async move {
            let chat = turn.chat_id.clone();
            if AssertUnwindSafe(engine.run_turn(&ws, turn)).catch_unwind().await.is_err() {
                // A mistake of ours ends this turn, and not the chat.
                tracing::error!(chat, "a turn broke off");
                if let Some(turn) = ws.active.get(&chat) {
                    engine.settle_run(&ws, &turn, Some(Error::system("the turn broke off").into()), &Value::Null);
                }
            }
            let _ = ended.send(Some(Ok(())));
        });
        Sent { run: Some(run), queued: false, over: Some(over) }
    }
}
