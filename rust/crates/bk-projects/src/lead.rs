//! The live part of a project's Coordinator (desktop/coordinator.mjs `class Coordinator`): the
//! threads it starts, the result cards it posts, its wakes, routing, and its three tools.
//!
//! What can be decided from the state alone is in `coordinator.rs`. This file is what has timers,
//! turns and the engine: a wake that waits for the project chat to be free, a decision that may skip
//! it, and the cards that turns and tasks leave when they end. The listeners are registered by
//! [`Coordinator::listen`]; a wake that waits is sent from a task of its own, as JavaScript's
//! `setImmediate` did.

use std::sync::{
    Arc, Weak,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Answer, Asking, BoxFuture, Event, Tool, ToolSource, Turn, Workspace, people::agent_origin, rules};
use bk_state::{Bot, Chat, Docs, State};
use parking_lot::Mutex;

use crate::{
    channel_work,
    coordinator::{
        self, Live, MAX_PROMPT, MAX_THREADS_PER_TURN, Origin, RESULT_SHOWN, WAKE_SKIP, Wakes, bot_of, card_text, clip, coordinator_bot_id, place_project_card,
        same_origin,
    },
    identity::{agent_from, project_prompt_identity},
    jobs::Jobs,
    others::{Others, RouteRequest},
    projects,
};

/// What a thread starts with.
#[derive(Clone, Default)]
pub struct Started {
    /// "person" or "coordinator".
    pub by: String,
    /// The member whose message it is.
    pub author: Option<Value>,
    /// How deep the wake chain was that led here.
    pub depth: Option<i64>,
    /// A task pipeline's turn (taskId, pipelineStageId, title).
    pub turn: Option<Value>,
    /// Who handed the work over, as the coordinator's display mark.
    pub hand_off_from: Option<Value>,
    /// The outside agent the prompt is for (`agentOrigin`, `from`).
    pub identity: Value,
}

/// Asks the person whether a worktree's setup may run: the answer is true for a yes.
pub type AskSetup = Arc<dyn Fn(Map) -> BoxFuture<bool> + Send + Sync>;

/// What a started thread tells.
#[derive(Clone, Debug, PartialEq)]
pub enum Thread {
    Declined,
    Started(Value),
}

/// The Coordinator of a workspace's projects.
pub struct Coordinator {
    me: Weak<Coordinator>,
    ws: Weak<Workspace>,
    pub others: Others,
    jobs: Arc<Jobs>,
    wakes: Mutex<Wakes>,
}

impl Coordinator {
    pub fn new(ws: &Arc<Workspace>, others: Others, jobs: Arc<Jobs>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self { me: me.clone(), ws: Arc::downgrade(ws), others, jobs, wakes: Mutex::new(Wakes::default()) })
    }

    fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Starts listening to the turns and tasks that end.
    pub fn listen(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let me = Arc::downgrade(self);
        ws.events.on(move |ws, event| {
            let Some(me) = me.upgrade() else { return };
            match event {
                Event::Turn { chat, run } => me.turn_ended(ws, chat, run),
                Event::Told { name: "task.status", about } => me.task_moved(ws, about.at("task"), about.text("to").unwrap_or_default()),
                _ => {}
            }
        });
    }

    /// Runs `work` soon, in a task of its own, when there is a runtime to run it.
    fn later(work: impl FnOnce() + Send + 'static) {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn(async move { work() });
            }
            Err(_) => work(),
        }
    }

    // ── what a project's coordinator is ──

    /// Sets (or clears) a project's coordinator. Gives it.
    pub fn set(&self, project_id: &str, value: &Value) -> Result<Value> {
        let ws = self.ws()?;
        let mut state = ws.write();
        coordinator::set(&mut state, &self.others, project_id, value)
    }

    pub fn brief(&self, project_id: &str) -> Result<Value> {
        coordinator::brief(&self.ws()?.read(), project_id)
    }

    /// Replaces a project's Brief. `by` is "person", a member id, or a bot id.
    pub fn set_brief(&self, project_id: &str, text: &Value, by: &str) -> Result<Value> {
        let ws = self.ws()?;
        let team = ws.team();
        let mut state = ws.write();
        coordinator::set_brief(&mut state, &team, project_id, text, by, now_ms())
    }

    /// Every thread and task in a project, as thread_status and the window read them.
    pub fn status(&self, project_id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let asking = |chat: &str| ws.asks.has_chat(chat);
        let working = |chat: &str| ws.active.has(chat) || self.jobs.is_busy(chat);
        let state = ws.read();
        coordinator::status(&state, project_id, &Live { asking: &asking, working: &working })
    }

    /// The coordinator's bot id, when it can still work.
    pub fn coordinator_of(&self, state: &State, project: &Value) -> Option<String> {
        bot_of(state, project).map(|bot| bot.id.clone())
    }

    // ── threads ──

    /// Opens a thread for a bot under a project: `where` "worktree" (a job in its own git worktree),
    /// "checkout", or "chat" (a plain chat in the project). Posts a link card in the project chat. A
    /// worktree whose setup commands are not approved yet asks the person first when `ask` is given
    /// (a coordinator's turn), else refuses. Gives `{ chatId, where, branch? }`.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_thread(
        &self,
        project_id: &str,
        bot_id: &str,
        prompt: &Value,
        where_: Option<&str>,
        title: Option<&str>,
        context: &Started,
        ask: Option<AskSetup>,
    ) -> Result<Thread> {
        let ws = self.ws()?;
        let where_ = where_.unwrap_or("worktree");
        let by = if context.by.is_empty() { "person" } else { context.by.as_str() };
        let identity = project_prompt_identity(&context.identity, &ws.read())?;
        if by == "coordinator" && bk_base::json::truthy(identity.get("agentOrigin").unwrap_or(&Value::Null)) && where_ != "chat" {
            return Err(Error::new("An external agent can start only a plain chat."));
        }
        let (project, bot) = {
            let state = ws.read();
            let project = projects::get(&state, project_id)?.clone();
            if !prompt.as_str().is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= MAX_PROMPT) {
                return Err(Error::new("Give the thread a prompt (up to 32,000 characters)."));
            }
            if !["worktree", "checkout", "chat"].contains(&where_) {
                return Err(Error::new("Choose worktree, checkout or chat."));
            }
            let bot = rules::bot(&state, bot_id)?;
            if bot.hidden == Some(true) {
                return Err(Error::new("Choose one of your bots."));
            }
            if let Some(refusal) = rules::project_refusal(&state, bot, Some(&project)) {
                return Err(Error::new(refusal));
            }
            (project, bot.clone())
        };
        let prompt_text = prompt.as_str().unwrap_or_default().to_owned();
        let agent_origin = identity.get("agentOrigin").filter(|origin| bk_base::json::truthy(origin)).cloned();
        let mut thread = Map::new();
        thread.insert("by".into(), by.into());
        thread.insert("startedAt".into(), now_ms().into());
        if let Some(depth) = context.depth {
            thread.insert("depth".into(), depth.into());
        }
        if let Some(origin) = &agent_origin {
            thread.insert("agentOrigin".into(), origin.clone());
        }
        // The coordinator wrote this prompt, but its thread runs as the person who asked: a display-only mark, so the apps show the handoff as the coordinator's.
        let lead = context.hand_off_from.as_ref().filter(|lead| by == "coordinator" && agent_origin.is_none() && bk_base::json::truthy(lead));
        let display: Option<Value> = lead.filter(|lead| lead.text("kind") == Some("bot")).map(|lead| {
            let mut mark = lead.clone();
            mark.put("via", "thread");
            mark
        });
        let title = title.map(js::trim).filter(|title| !title.is_empty());
        let chat_id;
        let prepared = by == "pipeline" && where_ == "worktree" && context.turn.is_some();
        if where_ == "chat" {
            let (id, access) = {
                let mut state = ws.write();
                let busy = |chat: &str| self.jobs.is_busy(chat);
                let started = projects::start_chat(
                    &mut state,
                    &busy,
                    &self.others,
                    &Value::Array(vec![bot.id.as_str().into()]),
                    &Value::from(project.text("id").unwrap_or_default()),
                    None,
                    None,
                    now_ms(),
                )?;
                let first_line = js::trim(&prompt_text).split('\n').next().unwrap_or_default().to_owned();
                if let Some(chat) = state.chat_mut(&started.0) {
                    chat.title = Some(clip(title.unwrap_or(&first_line), 80));
                    chat.extra.insert("thread".into(), Value::Object(thread.clone()));
                }
                started
            };
            if access {
                (self.others.recheck_access)();
            }
            chat_id = id;
            let mut options = Map::new();
            options.insert("delivery".into(), "queue".into());
            options.insert("keepTitle".into(), true.into());
            if let Some(author) = context.author.as_ref().filter(|author| bk_base::json::truthy(author)) {
                options.insert("author".into(), author.clone());
            }
            for (key, value) in &identity {
                options.insert(key.clone(), value.clone());
            }
            if let Some(display) = &display {
                options.insert("handoffFrom".into(), display.clone());
            }
            if let Err(error) = ws.engine().submit(&ws, &chat_id, &prompt_text, options) {
                tracing::error!("Thread turn: {error}");
            }
        } else {
            if where_ == "worktree" {
                let info = self.jobs.setup_of(project_id, None).await?;
                if info.repo && !info.hash.is_empty() && !info.approved {
                    let Some(ask) = ask else {
                        return Err(Error::new(
                            "This project's worktree setup commands need the person's yes first. Open the project's Repo card to allow them.",
                        ));
                    };
                    let mut lines = vec![
                        format!(
                            "A new thread for {} starts in its own git worktree of {}. These commands from .botkins/worktrees.json run there first:",
                            bot.name,
                            js::string(project.at("name"))
                        ),
                        String::new(),
                    ];
                    lines.extend(info.setup.iter().map(|command| format!("$ {command}")));
                    let mut view = Map::new();
                    view.insert("botId".into(), bot.id.as_str().into());
                    view.insert("kind".into(), "permission".into());
                    view.insert("review".into(), true.into());
                    view.insert("title".into(), "Run this project's worktree setup?".into());
                    view.insert("detail".into(), lines.join("\n").into());
                    if !ask(view).await {
                        return Ok(Thread::Declined);
                    }
                    self.jobs.approve_setup(project_id, None, &Value::from(info.hash.as_str())).await?;
                }
            }
            let mut options = Map::new();
            options.insert("botIds".into(), json!([bot.id]));
            options.insert("prompt".into(), prompt_text.as_str().into());
            options.insert("where".into(), where_.into());
            if let Some(title) = title {
                options.insert("topic".into(), title.into());
            }
            if let Some(turn) = context.turn.as_ref().filter(|turn| bk_base::json::truthy(turn)) {
                options.insert("turn".into(), turn.clone());
            }
            for (key, value) in &identity {
                options.insert(key.clone(), value.clone());
            }
            if let Some(display) = &display {
                options.insert("handoffFrom".into(), display.clone());
            }
            let ids = self.jobs.start_jobs(project_id, &Value::Object(options), context.author.as_ref(), prepared).await?;
            chat_id = ids.first().cloned().ok_or_else(|| Error::new("No thread was started."))?;
            let mut state = ws.write();
            if let Some(chat) = state.chat_mut(&chat_id) {
                if let Some(title) = title {
                    chat.title = Some(clip(title, 80));
                }
                chat.extra.insert("thread".into(), Value::Object(thread.clone()));
            }
        }
        let (card_title, job) = {
            let state = ws.read();
            let chat = rules::chat(&state, &chat_id)?;
            (chat.title.clone(), chat.extra.at("job").clone())
        };
        let mut card = Map::new();
        card.insert("kind".into(), "thread".into());
        card.insert("chatId".into(), chat_id.as_str().into());
        card.insert("title".into(), card_title.into());
        card.insert("botId".into(), bot.id.as_str().into());
        card.insert("state".into(), "started".into());
        if let Some(branch) = job.filled("branch") {
            card.insert("branch".into(), branch.into());
        }
        card.insert("where".into(), where_.into());
        card.insert("by".into(), by.into());
        let origin = agent_origin.map(Origin::Agent);
        self.post_card(&ws, project_id, Value::Object(card), origin);
        let mut result = Map::new();
        result.insert("chatId".into(), chat_id.as_str().into());
        result.insert("where".into(), where_.into());
        if let Some(branch) = job.filled("branch") {
            result.insert("branch".into(), branch.into());
        }
        if prepared {
            result.insert("prepared".into(), true.into());
        }
        if job.text("setup") == Some("failed") {
            result.insert("setupError".into(), job.at("setupError").clone());
        }
        Ok(Thread::Started(Value::Object(result)))
    }

    // ── cards ──

    /// Posts a compact card in a project's own chat. The card is a message with `projectCard`; no
    /// model reads it unless woken. One task or thread has one live card: a new event moves it to the
    /// end, updated, and an event the card already shows posts nothing (false, so the caller neither
    /// wakes nor notifies).
    pub fn post_card(&self, ws: &Arc<Workspace>, project_id: &str, card: Value, origin: Option<Origin>) -> bool {
        let mut state = ws.write();
        post_card_in(&mut state, project_id, card, origin, now_ms())
    }

    /// A turn ended. In a thread: its first result (and any failure) posts a card in the project chat
    /// and wakes the coordinator. In a project chat: a wake that waited for the chat to be free goes now.
    pub fn turn_ended(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str) {
        let posted = {
            let mut state = ws.write();
            let Some(chat) = state.chat(chat_id) else { return };
            let Some(run) = state.run(run_id) else { return };
            if chat.extra.truthy("projectChat") {
                if let Some(project) = chat.project_id.clone().filter(|project| self.wakes.lock().pending.contains_key(project)) {
                    drop(state);
                    self.flush_soon(project);
                }
                return;
            }
            let Some(project_id) = chat.project_id.clone() else { return };
            if !chat.extra.truthy("thread") {
                return;
            }
            if run.extra.truthy("reaction")
                || run.panel_id.is_some()
                || !run.extra.at("scheduleId").is_null()
                || run.task_id.is_some()
                || run.extra.truthy("taskReviewId")
            {
                return;
            }
            if !bk_core::queued(&state, chat_id).is_empty() {
                return;
            }
            if state.doc(Docs::Projects, &project_id).is_none() {
                return;
            }
            let failed = run.ending.as_deref() == Some("failed") || run.status == "Needs you";
            let stopped = run.status == "Stopped";
            let thread = chat.extra.at("thread");
            // A thread reports its first result once; later turns the person has with it stay there, unless one fails.
            if stopped || (thread.truthy("reportedAt") && !failed) {
                return;
            }
            let last = chat.messages.iter().rev().find(|message| {
                message.role == "assistant" && message.run_id.as_deref() == Some(run_id) && message.interim != Some(true) && !message.words().is_empty()
            });
            let job = chat.extra.at("job");
            let summary = if failed {
                [run.detail.as_deref(), last.map(|last| last.words())].into_iter().flatten().find(|text| !text.is_empty()).unwrap_or("").to_owned()
            } else {
                [last.map(|last| last.words()), run.detail.as_deref()].into_iter().flatten().find(|text| !text.is_empty()).unwrap_or("").to_owned()
            };
            let mut card = Map::new();
            card.insert("kind".into(), "thread".into());
            card.insert("chatId".into(), chat.id.as_str().into());
            card.insert("title".into(), chat.title.clone().into());
            card.insert("botId".into(), chat.bot_id.as_str().into());
            card.insert("state".into(), if failed { "failed" } else { "finished" }.into());
            if let Some(branch) = job.filled("branch") {
                card.insert("branch".into(), branch.into());
            }
            if bk_base::json::truthy(job) {
                card.insert("where".into(), job.at("where").clone());
            }
            card.insert("summary".into(), clip(&summary, RESULT_SHOWN).into());
            card.insert("by".into(), thread.at("by").clone());
            let depth = thread.whole("depth").unwrap_or(0);
            let started =
                agent_origin(thread.as_object().unwrap_or(&Map::new())).or_else(|| agent_origin(job)).cloned().map(|agent| Origin::Agent(Value::Object(agent)));
            let from_run = agent_origin(&run.extra).cloned().or_else(|| {
                chat.messages
                    .iter()
                    .rev()
                    .find(|message| message.role == "user" && message.run_id.as_deref() == Some(run_id))
                    .and_then(|message| agent_origin(&message.extra).cloned())
            });
            let ended = from_run.map(|agent| Origin::Agent(Value::Object(agent)));
            let origin = match (&started, &ended) {
                (Some(a), Some(b)) if !same_origin(Some(a), Some(b)) => Some(Origin::Mixed),
                _ => started.or(ended),
            };
            if let Some(thread) = state.chat_mut(chat_id).and_then(|chat| chat.extra.get_mut("thread")) {
                thread.put("reportedAt", now_ms());
            }
            post_card_in(&mut state, &project_id, Value::Object(card), origin.clone(), now_ms()).then_some((project_id, depth, origin))
        };
        if let Some((project, depth, origin)) = posted {
            self.wake(ws, &project, depth, origin);
        }
    }

    /// A project's task finished, failed or came to review: its card, and the coordinator's wake.
    pub fn task_moved(&self, ws: &Arc<Workspace>, task: &Value, to: &str) {
        let Some(project_id) = task.filled("projectId").map(str::to_owned) else { return };
        if !["done", "review", "blocked"].contains(&to) {
            return;
        }
        let (stage, reviewer, coordinator_id) = {
            let state = ws.read();
            let Some(project) = state.doc(Docs::Projects, &project_id) else { return };
            if !state.chats().iter().any(|chat| chat.extra.truthy("projectChat") && chat.project_id.as_deref() == Some(project_id.as_str())) {
                return;
            }
            let stage = self.others.board.stage_name(&state, task);
            let reviewer = if to == "review" { self.others.board.orchestrator_bot_id(&state, task) } else { None };
            (stage, reviewer, coordinator_bot_id(project))
        };
        let mut card = Map::new();
        card.insert("kind".into(), if task.text("kind") == Some("epic") { "epic" } else { "task" }.into());
        card.insert("taskId".into(), task.at("id").clone());
        card.insert("title".into(), task.at("title").clone());
        if task.truthy("botId") {
            card.insert("botId".into(), task.at("botId").clone());
        }
        if task.truthy("chatId") {
            card.insert("chatId".into(), task.at("chatId").clone());
        }
        card.insert("state".into(), to.into());
        let shown = if to == "blocked" { task.at("problem") } else { task.at("result") };
        card.insert("summary".into(), clip(if bk_base::json::truthy(shown) { shown.as_str().unwrap_or_default() } else { "" }, RESULT_SHOWN).into());
        // A task in a pipeline says which stage it reached, and a gate that waits on a person says so.
        if let Some(stage) = stage.filter(|stage| !stage.is_empty()) {
            card.insert("stage".into(), stage.into());
        }
        let on_owner = task.at("gate").list("waitingOn").iter().any(|waiting| waiting.text("kind") == Some("person") && waiting.text("id") == Some("owner"));
        if on_owner && to == "review" {
            card.insert("needsYou".into(), true.into());
        }
        let origin = agent_origin(task).cloned().map(|agent| Origin::Agent(Value::Object(agent)));
        if !self.post_card(ws, &project_id, Value::Object(card), origin.clone()) {
            return;
        }
        // A task the coordinator reviews already wakes it in the task's review chat: no second wake.
        if reviewer.is_some() && reviewer == coordinator_id {
            return;
        }
        self.wake(ws, &project_id, 0, origin);
    }

    // ── wakes ──

    /// Wakes a project's coordinator in the project chat with a hidden turn, inside the guards. It
    /// reads the cards it has not seen yet from the transcript, so one wake covers several cards.
    /// When the chat is busy the wake waits for its turn to end.
    pub fn wake(&self, ws: &Arc<Workspace>, project_id: &str, depth: i64, origin: Option<Origin>) -> bool {
        let usable = {
            let state = ws.read();
            state.doc(Docs::Projects, project_id).is_some_and(|project| bot_of(&state, project).is_some())
        };
        let (taken, start) = self.wakes.lock().ask(project_id, depth, origin, now_ms(), usable, ws.is_closing());
        if start {
            self.flush_soon(project_id.to_owned());
        }
        taken
    }

    fn flush_soon(&self, project_id: String) {
        let me = self.me.clone();
        Self::later(move || {
            if let Some(me) = me.upgrade()
                && let Ok(ws) = me.ws()
            {
                me.flush(&ws, &project_id);
            }
        });
    }

    /// Whether the unseen cards of the chat are all of the wake's origin: the bot's own unseen words
    /// and cards must agree with it, even on a new provider session.
    fn matches_wake(&self, state: &State, chat: &Chat, bot: &str, origin: Option<&Origin>) -> bool {
        match origin {
            Some(Origin::Mixed) => return false,
            Some(Origin::Agent(agent)) if agent_from(agent, state).is_none() => return false,
            _ => {}
        }
        let member = chat.extra.at("members").at(bot);
        let seen = member.number("seen").unwrap_or(0.0);
        let card_seen = member.number("cardSeen");
        bk_talk::groups::unseen_messages(chat, seen, card_seen).into_iter().all(|message| {
            (!message.extra.truthy("projectCard") && message.role != "user")
                || (!message.extra.truthy("mixedOrigins")
                    && same_origin(agent_origin(&message.extra).map(|agent| Origin::Agent(Value::Object(agent.clone()))).as_ref(), origin))
        })
    }

    /// Sends a waiting wake when the project chat is free; with wake gating on, a decision model may
    /// skip it first.
    pub fn flush(&self, ws: &Arc<Workspace>, project_id: &str) {
        {
            let wakes = self.wakes.lock();
            if !wakes.pending.contains_key(project_id) || ws.is_closing() || wakes.gating.contains(project_id) {
                return;
            }
        }
        let planned = {
            let state = ws.read();
            let project = state.doc(Docs::Projects, project_id);
            let bot = project.and_then(|project| bot_of(&state, project));
            let chat = state.chats().iter().find(|chat| chat.extra.truthy("projectChat") && chat.project_id.as_deref() == Some(project_id));
            let (Some(project), Some(bot), Some(chat)) = (project, bot, chat) else {
                drop(state);
                self.wakes.lock().clear(project_id);
                return;
            };
            // The person's queued messages go first; their turn reads the cards too, so the wake is not needed.
            if ws.active.has(&chat.id) {
                return;
            }
            if !bk_core::queued(&state, &chat.id).is_empty() {
                drop(state);
                self.wakes.lock().clear(project_id);
                return;
            }
            let routing = self.others.decisions.routing_of(project, state.settings()).filter(|routing| routing.truthy("gateWakes"));
            match routing {
                Some(routing) => {
                    // Keep batching while the decision is in flight. Recheck origin and use the deepest request at send time.
                    let origin = self.wakes.lock().origins.get(project_id).cloned();
                    if !self.matches_wake(&state, chat, &bot.id, origin.as_ref()) {
                        drop(state);
                        self.wakes.lock().clear(project_id);
                        return;
                    }
                    Some((routing, project.clone(), chat.id.clone(), chat.extra.at("cardSeq").clone(), bot.id.clone()))
                }
                None => None,
            }
        };
        match planned {
            None => self.send_wake(ws, project_id),
            Some((routing, project, chat_id, seq, bot_id)) => {
                self.wakes.lock().gating.insert(project_id.to_owned());
                let (me, ws, key) = (self.me.clone(), ws.clone(), project_id.to_owned());
                let project_id = key.clone();
                let work = async move {
                    let project_id = key;
                    let Some(me) = me.upgrade() else { return };
                    let skip = me.gate_wake(&ws, &project, &chat_id, &routing, &bot_id).await.unwrap_or(false);
                    me.wakes.lock().gating.remove(&project_id);
                    let same = ws.read().chat(&chat_id).is_some_and(|chat| chat.extra.at("cardSeq") == &seq);
                    if skip && same {
                        me.wakes.lock().clear(&project_id);
                    } else {
                        me.send_wake(&ws, &project_id);
                    }
                };
                match tokio::runtime::Handle::try_current() {
                    Ok(handle) => {
                        handle.spawn(work);
                    }
                    Err(_) => {
                        self.wakes.lock().gating.remove(project_id.as_str());
                    }
                }
            }
        }
    }

    fn send_wake(&self, ws: &Arc<Workspace>, project_id: &str) {
        if ws.is_closing() {
            return;
        }
        let (depth, origin) = {
            let wakes = self.wakes.lock();
            (wakes.pending.get(project_id).copied(), wakes.origins.get(project_id).cloned())
        };
        let (bot_id, chat_id) = {
            let state = ws.read();
            let project = state.doc(Docs::Projects, project_id);
            let bot = project.and_then(|project| bot_of(&state, project));
            let chat = state.chats().iter().find(|chat| chat.extra.truthy("projectChat") && chat.project_id.as_deref() == Some(project_id));
            let (Some(bot), Some(chat)) = (bot, chat) else { return };
            if ws.active.has(&chat.id) {
                return;
            }
            self.wakes.lock().clear(project_id);
            if depth.is_none() {
                return;
            }
            if !bk_core::queued(&state, &chat.id).is_empty() || !self.matches_wake(&state, chat, &bot.id, origin.as_ref()) {
                return;
            }
            (bot.id.clone(), chat.id.clone())
        };
        let Some(depth) = depth else { return };
        let now = now_ms();
        {
            let mut wakes = self.wakes.lock();
            let mut times = wakes.recent_times(project_id, now);
            if times.len() >= coordinator::WAKE_LIMIT {
                return;
            }
            times.push(now);
            wakes.sent.insert(project_id.to_owned(), times);
        }
        let mut options = Map::new();
        options.insert("agent".into(), json!({ "botId": bot_id }));
        options.insert("coordinatorWake".into(), (depth + 1).into());
        options.insert("title".into(), "Coordinator".into());
        if let Some(Origin::Agent(agent)) = origin {
            options.insert("agentOrigin".into(), agent);
        }
        if let Err(error) = ws.engine().tell(ws, &chat_id, "[Botkins] New result cards in this project chat.", options) {
            tracing::error!("Coordinator wake: {error}");
        }
    }

    /// With wake gating on: true when the decision model is sure the unseen result cards need
    /// nothing from the coordinator.
    async fn gate_wake(&self, ws: &Arc<Workspace>, project: &Value, chat_id: &str, routing: &Value, bot_id: &str) -> Result<bool> {
        let (cards, snapshot_len, snapshot_seq, last_seq) = {
            let state = ws.read();
            let chat = rules::chat(&state, chat_id)?;
            let member = chat.extra.at("members").at(bot_id);
            let evaluated: Vec<&bk_state::Message> = bk_talk::groups::unseen_messages(chat, member.number("seen").unwrap_or(0.0), member.number("cardSeen"))
                .into_iter()
                .filter(|message| message.extra.truthy("projectCard"))
                .collect();
            let cards: Vec<Value> = evaluated.iter().map(|message| message.extra.at("projectCard").clone()).collect();
            let last = evaluated.last().map(|message| message.extra.at("projectCard").at("seq").clone());
            (cards, chat.messages.len(), chat.extra.at("cardSeq").as_f64().unwrap_or(0.0), last)
        };
        if cards.is_empty() {
            return Ok(false);
        }
        // A failure, a blocker or a card that waits on the person always wakes it.
        if cards.iter().any(|card| matches!(card.text("state"), Some("failed" | "blocked")) || card.truthy("needsYou")) {
            return Ok(false);
        }
        let Ok(answer) = self.others.decisions.wake_needs(routing, project, &cards, bot_id).await else { return Ok(false) };
        let skip = 1.0 - answer.needs_coordinator >= WAKE_SKIP;
        let mut state = ws.write();
        let Some(chat) = state.chat_mut(chat_id) else { return Ok(false) };
        // Recheck whether any new result cards arrived while the decision was in flight; never apply an old skip to new cards.
        let newer = chat.messages.iter().enumerate().any(|(index, message)| {
            message.extra.truthy("projectCard")
                && match message.extra.at("projectCard").at("seq").as_f64().filter(|seq| seq.is_finite()) {
                    Some(seq) => seq > snapshot_seq,
                    None => index >= snapshot_len,
                }
        });
        if newer {
            return Ok(false);
        }
        if let Some(last_seq) = last_seq {
            let model = routing.at("model").at("model").clone();
            let found = chat.messages.find_last_mut(|message| message.extra.at("projectCard").at("seq") == &last_seq && message.extra.truthy("projectCard"));
            if let Some(message) = found
                && let Some(Value::Object(card)) = message.extra.get_mut("projectCard")
            {
                card.insert(
                    "wake".into(),
                    json!({ "skipped": skip, "needs": (answer.needs_coordinator * 1000.0).round() / 1000.0, "model": model, "latencyMs": answer.latency_ms }),
                );
            }
        }
        drop(state);
        if skip && let Some(call) = &answer.call_id {
            self.others.decisions.mark_avoided(call, None);
        }
        Ok(skip)
    }

    // ── routing ──

    /// Whether a message sent to nobody in particular should be routed.
    pub fn wants_route(&self, state: &State, team: &Value, project: &Value, text: &str, author: Option<&Map>) -> bool {
        coordinator::wants_route(state, &self.others, team, project, text, author)
    }

    /// Picks who answers a message sent to nobody in particular in a project chat, with the decision
    /// model. Nothing when routing is off or there is no coordinator.
    pub async fn route(
        &self,
        ws: &Arc<Workspace>,
        project_id: &str,
        chat_id: &str,
        message: &str,
        skip_run: Option<&str>,
        author: Option<&Map>,
    ) -> Option<coordinator::Routed> {
        let team = ws.team();
        let (routing, request, coordinator, allowed) = {
            let state = ws.read();
            let project = state.doc(Docs::Projects, project_id)?;
            let routing = self.others.decisions.routing_of(project, state.settings())?;
            let found = coordinator::routable(&state, &team, project, author);
            let coordinator = found.coordinator?.clone();
            if found.bots.is_empty() {
                return None;
            }
            let bots: Vec<Value> = found.bots.iter().map(|bot| json!({ "id": bot.id, "name": bot.name, "role": bot.role })).collect();
            let allowed: std::collections::HashSet<String> = found.bots.iter().map(|bot| bot.id.clone()).collect();
            let recent = state.chat(chat_id).map(|chat| coordinator::recent(&state, chat, skip_run)).unwrap_or_default();
            let request = RouteRequest {
                project: project.clone(),
                coordinator: json!({ "id": coordinator.id, "name": coordinator.name, "role": coordinator.role }),
                bots,
                recent,
                message: message.to_owned(),
                kind: "route",
                project_id: project_id.to_owned(),
                bot_id: coordinator.id.clone(),
            };
            (routing, request, coordinator, allowed)
        };
        let author_ok = |id: &str| allowed.contains(id) || id == coordinator.id;
        let routed = coordinator::route(&*self.others.decisions, &routing, request, &coordinator, &author_ok, now_ms()).await;
        Some(routed)
    }

    /// What the decision model would do with a sample message, with every bot's probability. Nothing
    /// is sent in chat and no bot answers.
    pub async fn test_route(&self, project_id: &str, message: &Value, model: Option<&Value>) -> Result<Value> {
        let ws = self.ws()?;
        let team = ws.team();
        let (routing, view) = {
            let state = ws.read();
            let project = projects::get(&state, project_id)?.clone();
            if !message.as_str().is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= 4000) {
                return Err(Error::new("Write a sample message of up to 4,000 characters."));
            }
            let chosen = match model {
                Some(model) => self.others.decisions.routing_of(&json!({ "coordinator": { "routing": { "model": model } } }), state.settings()),
                None => self.others.decisions.routing_of(&project, state.settings()),
            };
            let Some(chosen) = chosen else {
                return Err(Error::new("Choose a decision model first: Settings › Decision model, or this project's Coordinator settings."));
            };
            let found = coordinator::routable(&state, &team, &project, None);
            let Some(coordinator) = found.coordinator else { return Err(Error::new("Set this project's coordinator first.")) };
            if found.bots.is_empty() {
                return Err(Error::new("Give another bot access to this project first: there is nobody to route to."));
            }
            let view = coordinator::TestView { project: project.clone(), coordinator: coordinator.clone(), bots: found.bots.into_iter().cloned().collect() };
            (chosen, view)
        };
        coordinator::test_route(view, &*self.others.decisions, &routing, message.as_str().unwrap_or_default()).await
    }

    /// The default model of a coordinator in a project chat, when the person picked none.
    pub fn default_model(&self, state: &State, project: Option<&Value>, bot_id: &str, inherited: Option<&Value>) -> Option<Value> {
        coordinator::default_model(state, project, bot_id, inherited)
    }

    /// [`Self::matches_wake`] for a bot by id, with the origin as the engine holds it (an agent's, never the mixed one).
    pub fn wake_matches(&self, state: &State, chat: &Chat, bot: &str, origin: Option<&Map>) -> bool {
        self.matches_wake(state, chat, bot, origin.map(|agent| Origin::Agent(Value::Object(agent.clone()))).as_ref())
    }

    /// What the role adds to a bot's instructions in a project chat.
    pub fn instructions(&self, state: &State, bot: &Bot, chat: &Chat) -> String {
        coordinator::instructions(state, bot, chat)
    }
}

/// [`Coordinator::post_card`], inside the state.
pub fn post_card_in(state: &mut State, project_id: &str, card: Value, origin: Option<Origin>, now: i64) -> bool {
    // The channel's conversation: the topic channel a project grew from, else its own chat.
    let Some(chat_id) = state.doc(Docs::Projects, project_id).and_then(|project| channel_work::channel_chat(state, project)).map(|chat| chat.id.clone()) else {
        return false;
    };
    let names: std::collections::HashMap<String, String> = state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect();
    let Some(chat) = state.chat_mut(&chat_id) else { return false };
    let text = |card: &Value| card_text(card, &|id| names.get(id).cloned().unwrap_or_else(|| "A bot".to_owned()));
    if place_project_card(chat, card, now, origin, &text).is_none() {
        return false;
    }
    chat.time = now;
    true
}

// ── the tools ───────────────────────────────────────────────────────────────────────────────────

impl ToolSource for Coordinator {
    /// thread_start, brief_update and thread_status, for a bot wearing the Coordinator role in its project chat.
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let catalog = turn.state().more.yes("catalog");
        let (wears, external, depth) = {
            let state = ws.read();
            let Some(bot) = state.bot(&turn.speaking()) else { return Vec::new() };
            if crate::util::member_turn(ws, turn, &state) {
                return Vec::new();
            }
            let wears = turn.see(&state, |chat| coordinator::wears(&state, bot, chat));
            let depth = turn.run(&state, |run| run.extra.whole("coordinatorWake").unwrap_or(0)).unwrap_or(0);
            (wears, turn.sender.agent().is_some(), depth)
        };
        if !wears && !catalog {
            return Vec::new();
        }
        let started = Arc::new(AtomicUsize::new(0));
        let edits = Arc::new(AtomicUsize::new(0));
        let make = |name: &str, description: String, properties: Value, required: Value| {
            (name.to_owned(), description, json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false }))
        };
        let mut tools = Vec::new();
        let (name, description, parameters) = make(
            "thread_start",
            format!(
                "Open a thread in this project: a bot works on a prompt in a chat of its own, and a link card is posted here. {}Its result comes back here as a card. The bot must have access to this project.",
                if external {
                    "Only a plain chat is available for this request. ".to_owned()
                } else {
                    "where: \"worktree\" (default; its own git branch and folder, for code changes; the person brings it in later), \"checkout\" (the project's folder itself, one at a time) or \"chat\" (no folder, for research or writing). ".to_owned()
                }
            ),
            json!({
                "bot": { "type": "string", "description": "The bot's name or id." },
                "prompt": { "type": "string", "description": "What the bot should do, complete on its own: it sees only this." },
                "where": { "type": "string", "enum": if external { json!(["chat"]) } else { json!(["worktree", "checkout", "chat"]) } },
                "title": { "type": "string", "description": "A short title for the thread (optional)." },
            }),
            json!(["bot", "prompt"]),
        );
        let (me_start, counter) = (self.me.clone(), started.clone());
        tools.push(
            Tool::new(name, description, parameters, move |used| {
                let (me, counter) = (me_start.clone(), counter.clone());
                async move {
                    let me = me.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
                    me.tool_thread_start(&used, depth, &counter).await
                }
            })
            .family("projects"),
        );
        if !external {
            let (name, description, parameters) = make(
                "brief_update",
                "Rewrite this project's Brief: the living document of its goals, decisions and conventions that the person and every agent read. Send the whole new text (Markdown, up to 20,000 characters): keep what still holds, add decisions, and remove stale facts. An empty text clears it.".into(),
                json!({ "text": { "type": "string" } }),
                json!(["text"]),
            );
            let (me_brief, counter) = (self.me.clone(), edits.clone());
            tools.push(
                Tool::new(name, description, parameters, move |used| {
                    let (me, counter) = (me_brief.clone(), counter.clone());
                    async move {
                        let me = me.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
                        me.tool_brief_update(&used, &counter)
                    }
                })
                .family("projects"),
            );
        }
        let (name, description, parameters) = make(
            "thread_status",
            "Read where this project stands: every thread (worktree jobs, chats, task and epic chats) with its bot, state, branch and last reply, and every task with its status.".into(),
            json!({}),
            json!([]),
        );
        let me_status = self.me.clone();
        tools.push(
            Tool::new(name, description, parameters, move |used| {
                let me = me_status.clone();
                async move {
                    let me = me.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
                    let project = me.current(&used)?;
                    Ok(Answer::Text(js::stringify(&me.status(project.text("id").unwrap_or_default())?)))
                }
            })
            .family("projects"),
        );
        tools
    }
}

impl Coordinator {
    /// The project this turn coordinates, when it still does and its bot still has access.
    fn current(&self, used: &bk_core::Use) -> Result<Value> {
        if !used.turn.is_live() || used.ws.is_closing() || used.turn.run(&used.ws.read(), |_| ()).is_none() {
            return Err(Error::new("This turn is no longer active"));
        }
        let state = used.ws.read();
        let bot = rules::bot(&state, &used.turn.speaking())?;
        used.turn.see(&state, |chat| {
            let project = rules::project_of(&state, chat)
                .filter(|_| coordinator::wears(&state, bot, chat))
                .ok_or_else(|| Error::new("You no longer coordinate this project."))?;
            if let Some(refusal) = rules::project_refusal(&state, bot, Some(project)) {
                return Err(Error::new(refusal));
            }
            Ok(project.clone())
        })
    }

    async fn tool_thread_start(&self, used: &bk_core::Use, depth: i64, started: &AtomicUsize) -> Result<Answer> {
        let project = self.current(used)?;
        if started.fetch_add(1, Ordering::SeqCst) + 1 > MAX_THREADS_PER_TURN {
            return Err(Error::new(format!("Start at most {MAX_THREADS_PER_TURN} threads per reply.")));
        }
        let ws = &used.ws;
        let reference = used.args.at("bot");
        let wanted = js::string(&if reference.is_null() { Value::from("") } else { reference.clone() }).to_lowercase();
        let (target, bot, chat_id) = {
            let state = ws.read();
            let target = state
                .bots()
                .iter()
                .find(|bot| bot.hidden != Some(true) && (reference.as_str() == Some(bot.id.as_str()) || bot.name.to_lowercase() == wanted))
                .map(|bot| bot.id.clone());
            let Some(target) = target else { return Err(Error::new(format!("No bot is called “{}”.", js::string(reference)))) };
            let bot = rules::bot(&state, &used.turn.speaking())?.clone();
            (target, bot, used.turn.chat_id.clone())
        };
        let origin = used.turn.sender.agent().cloned().map(Value::Object);
        let where_ = used
            .args
            .text("where")
            .map(str::to_owned)
            .unwrap_or_else(|| if bk_base::json::truthy(project.at("folder")) && origin.is_none() { "worktree" } else { "chat" }.to_owned());
        let turn = used.turn.clone();
        let (ask_ws, ask_chat, ask_bot) = (ws.clone(), chat_id.clone(), bot.id.clone());
        let ask: AskSetup = Arc::new(move |view: Map| {
            let (ws, turn, chat, bot) = (ask_ws.clone(), turn.clone(), ask_chat.clone(), ask_bot.clone());
            Box::pin(async move {
                let asking = Asking { chat, bot, turn: Some(turn.clone()), view, cancel: turn.cancel.clone(), ..Asking::default() };
                let answer = ws.asks.always_ask(&ws, asking, "a project's own setup runs only after the person read it").await;
                answer.text("action") == Some("approve")
            })
        });
        let mut identity = Map::new();
        if let Some(origin) = &origin {
            identity.insert("agentOrigin".into(), origin.clone());
        }
        let context = Started {
            by: "coordinator".into(),
            author: used.turn.sender.author.clone().map(Value::Object),
            depth: Some(depth),
            turn: None,
            hand_off_from: Some(json!({ "kind": "bot", "botId": bot.id, "name": bot.name, "chatId": chat_id })),
            identity: Value::Object(identity),
        };
        let found = self
            .start_thread(project.text("id").unwrap_or_default(), &target, used.args.at("prompt"), Some(&where_), used.args.text("title"), &context, Some(ask))
            .await?;
        Ok(match found {
            Thread::Declined => Answer::Text("The person declined the worktree setup, so no thread was started.".into()),
            Thread::Started(result) => Answer::Text(js::stringify(&result)),
        })
    }

    fn tool_brief_update(&self, used: &bk_core::Use, edits: &AtomicUsize) -> Result<Answer> {
        let project = self.current(used)?;
        if used.turn.sender.agent().is_some() {
            return Err(Error::new("An external agent cannot edit the project Brief."));
        }
        if edits.fetch_add(1, Ordering::SeqCst) + 1 > 5 {
            return Err(Error::new("Update the Brief at most 5 times per reply."));
        }
        let by = used.turn.speaking();
        let brief = self.set_brief(project.text("id").unwrap_or_default(), used.args.at("text"), &by)?;
        Ok(Answer::Text(js::stringify(&json!({ "updated": true, "length": js::len(brief.text("text").unwrap_or_default()) }))))
    }
}
