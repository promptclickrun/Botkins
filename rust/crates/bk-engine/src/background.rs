//! Questions to a model beside the chats' own turns, and work that turns start.
//!
//! One question in a session that is thrown away ([`TurnEngine::ask_model`]); a check or a widget's
//! refresh, whose answer isn't the reply; a teammate's or a subagent's work in a session of its own;
//! a question on the side of a chat; and opening a chat's session ahead, so that its first word
//! comes sooner.
//!
//! Follows the background half of `executeTurn`, `sideQuestion`, `prewarm` and the temporary
//! sessions of summaries.mjs, upkeep.mjs and teamwork.mjs in desktop/desktop.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, time, uuid};
use bk_core::{Ask, AskSession, Begin, BoxFuture, Reply, Sender, Served, Turn, Workspace, rules};
use bk_proto::session::{Send, Sent, Spec, call};
use bk_state::{Chat, Run, State};
use bk_teamwork::port::{ChildEngine, ChildReply, ChildTurn};
use tokio_util::sync::CancellationToken;

use crate::{
    TurnEngine,
    failures::{is_router, provider_of},
    harness::{Begun, Failure, Hears, Open},
    holder::{HARNESS, Holder},
    models::{picks_for_me, take_stand_in},
    options,
    session::{Opening, Session, spec_tool},
    start::Given,
    turn::Ended,
};

/// A chat's session is opened ahead at most this often.
const WARM_AGAIN_MS: i64 = 60_000;
/// Give the foreground chat a head start over servers and previous conversations.
const LAUNCH_AFTER: Duration = Duration::from_millis(1500);
/// How many bots get their last chat opened ahead then.
const LAUNCH_BOTS: usize = 4;

impl TurnEngine {
    /// Asks a model one thing, in a session of its own that is thrown away afterwards.
    pub async fn ask_model(self: &Arc<Self>, ws: &Arc<Workspace>, ask: Ask) -> Result<Reply> {
        ws.open_for_work()?;
        let limit = ask.timeout;
        let work = self.ask_now(ws, ask);
        match limit {
            None => work.await,
            Some(limit) => tokio::time::timeout(limit, work).await.unwrap_or_else(|_| Err(Error::coded("ETIMEDOUT", "The model took too long to answer."))),
        }
    }

    /// What a choice runs on when it is asked (`runnerFor`): the router's pick for a router choice, refused
    /// where a session of it could not be opened.
    pub(crate) async fn served(self: &Arc<Self>, ws: &Arc<Workspace>, mut choice: Value) -> Result<Served> {
        // A bare id, or "provider/model" of a plan that is there.
        if let Some(text) = choice.as_str().map(|text| js::trim(text).to_owned()) {
            self.know_plans(ws).await;
            choice = match text.split_once('/') {
                Some((provider, model)) if !provider.is_empty() && !model.is_empty() && self.plan(provider).is_object() => {
                    json!({"provider": provider, "model": model})
                }
                _ => json!({"model": text}),
            };
        }
        if is_router(&choice) {
            let picked = {
                let state = ws.read();
                ws.router().resolve(&state, &choice, None)
            };
            // One that stays the router's is refused below.
            choice = picked.unwrap_or(choice);
        }
        // Anything else is left to the question, which refuses it.
        if let Some(model) = choice.as_object() {
            self.check_model(ws, model).await?;
            choice.put("provider", provider_of(&choice));
        }
        Ok(Served { choice, harness: Some(HARNESS.into()) })
    }

    async fn ask_now(self: &Arc<Self>, ws: &Arc<Workspace>, ask: Ask) -> Result<Reply> {
        ws.require_ai_sharing()?;
        let Ask { purpose, model, instructions, context, prompt, attachments, folder, tools, turn, cancel, session: more, heard, .. } = ask;
        let Some(mut model) = model.as_object().cloned().filter(|model| model.filled("model").is_some()) else { refuse!("Choose a model first.") };
        if picks_for_me(&model) {
            take_stand_in(&self.catalog(ws).await, &mut model);
        }
        // An empty folder of its own, when it needs none.
        let scratch = match &folder {
            Some(_) => None,
            None => {
                let parent = ws.dir().join("scratch").join("checks");
                std::fs::create_dir_all(&parent)?;
                let own = parent.join(format!("botkins-{purpose}-{}", &uuid()[..8]));
                std::fs::create_dir(&own)?;
                Some(Scratch(own))
            }
        };
        let folder = folder.unwrap_or_else(|| scratch.as_ref().map(|scratch| scratch.0.clone()).unwrap_or_default());
        let id = format!("{purpose}-{}", uuid());
        let mut spec = Spec {
            session_id: id.clone(),
            temporary: true,
            sources_only: true,
            unattended: true,
            folder: folder.to_string_lossy().into_owned(),
            model,
            approval: "ask".into(),
            cache_retention: "short".into(),
            instructions,
            context,
            tools: tools.iter().map(spec_tool).collect(),
            skills: json!({"directories": [], "disabled": []}),
            ..Spec::default()
        };
        // What the caller adds to the session: its servers, its skills, how it asks.
        if let Some(approval) = more.filled("approval") {
            approval.clone_into(&mut spec.approval);
        }
        if let Some(servers) = more.object("mcpServers") {
            spec.mcp_servers.clone_from(servers);
        }
        if more.at("skills").is_object() {
            spec.skills = more.at("skills").clone();
        }
        if more.at("shellHome").is_object() {
            spec.shell_home = more.at("shellHome").clone();
        }
        spec.output_schema = options::present(more.at("outputSchema"));
        // Work with tools of its own has the harness's too.
        spec.sources_only = !more.no("sourcesOnly");
        for limit in ["maxInputTokens", "maxOutputTokens"] {
            spec.more.set(limit, more.whole(limit));
        }
        let turn = match turn {
            Some(turn) => turn,
            None => {
                let run = Run { id: uuid(), time: now_ms(), ..Run::default() };
                Turn::new(
                    ws,
                    Begin {
                        chat_id: id.clone(),
                        run_id: run.id.clone(),
                        own_run: Some(run),
                        child_id: Some(id.clone()),
                        cancel: Some(cancel.clone()),
                        ..Begin::default()
                    },
                )
            }
        };
        let open = Arc::new(Open {
            id: id.clone(),
            turn: turn.clone(),
            bot: turn.bot_id.clone(),
            holder: Holder::Chat,
            tools: parking_lot::RwLock::new(tools.into_iter().map(|tool| (tool.name.clone(), tool)).collect::<HashMap<_, _>>()),
            hears: Hears::Usage(Arc::default(), heard.clone()),
            begun: Begun::default(),
            renews: Default::default(),
        });
        self.open.lock().insert(id.clone(), open.clone());
        let answered = async {
            self.harness.call(call::OPEN, json!({"spec": spec}), cancel.clone()).await.map_err(Failure::from)?;
            let mut message = Map::new();
            message.put("prompt", prompt);
            message.set("attachments", (!attachments.is_empty()).then_some(attachments));
            let send = Send { session_id: id.clone(), turn: turn.run_id.clone(), message, timeout_ms: None };
            if let Some(heard) = heard.as_ref().filter(|_| !cancel.is_cancelled()) {
                heard.sending();
            }
            let answer = self.harness.call(call::SEND, serde_json::to_value(send).map_err(Error::from)?, cancel.clone()).await.map_err(Failure::from)?;
            Ok::<Sent, Failure>(serde_json::from_value(answer).unwrap_or_default())
        }
        .await;
        self.forget_open(&open);
        let _ = self.harness.call(call::CLOSE, json!({"sessionId": id, "discard": true}), CancellationToken::new()).await;
        let usage = match &open.hears {
            Hears::Usage(usage, _) => std::mem::take(&mut *usage.lock()),
            _ => Vec::new(),
        };
        Ok(Reply { text: answered?.text, usage })
    }

    /// A turn that is made of a question of the host's own: a check for the person, or a widget's
    /// refresh. What the model writes on the way is nobody's to see.
    pub(crate) async fn background_turn(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        mut opening: Opening,
        checks: bool,
        prompt: &str,
        held: &mut Option<Session>,
    ) -> std::result::Result<(), Failure> {
        opening.hears = Hears::Context;
        opening.apart = true;
        let session = held.insert(self.open_session(ws, turn, opening).await?);
        self.mark_time(turn, "opened");
        self.note_model(ws, turn, session);
        if ws.is_closing() || !turn.is_live() {
            return Ok(());
        }
        if !checks {
            {
                let state = ws.read();
                let (chat, run) = (rules::chat(&state, &turn.chat_id)?, state.run(&turn.run_id).ok_or_else(|| Error::new("Unknown work item"))?);
                ws.widgets().check(&state, chat, run)?;
            }
            let mut input = Map::new();
            input.put("prompt", format!("Current time: {}. {prompt}", time::iso(now_ms())));
            session.send(ws, input).await?;
            let updated = turn.run(&ws.read(), |run| run.extra.truthy("widgetUpdated")).unwrap_or(false);
            if turn.is_live() && !ws.is_closing() && !updated {
                return Err(Error::new("This widget kept its last data. The source did not return an update.").into());
            }
            return Ok(());
        }
        // Several questions in the one session, which the check asks as it goes.
        let Some(own) = held.take() else { return Ok(()) };
        let shared = Arc::new(tokio::sync::Mutex::new(own));
        let ask: AskSession = {
            let (ws, shared) = (ws.clone(), shared.clone());
            Arc::new(move |prompt| {
                let (ws, shared) = (ws.clone(), shared.clone());
                Box::pin(async move {
                    let mut input = Map::new();
                    input.put("prompt", prompt);
                    Ok(shared.lock().await.send(&ws, input).await?.text)
                })
            })
        };
        let posted = ws.proactive().check(ws, turn, ask).await;
        if let Ok(session) = Arc::try_unwrap(shared) {
            *held = Some(session.into_inner());
        }
        if ws.is_closing() || !turn.is_live() {
            return Ok(());
        }
        match posted? {
            Some(text) => self.commit_assistant(ws, turn, &turn.bot_id, &text)?,
            None => {
                turn.change_run(&mut ws.write(), |run| {
                    run.extra.put("noOutput", true);
                    run.extra.put("silent", true);
                });
            }
        }
        Ok(())
    }

    /// The turn of a chat that is kept apart from the computer: a model without tools answers it.
    pub(crate) async fn isolated_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Ended {
        let (model, name, turns) = {
            let state = ws.read();
            let Some(chat) = state.chat(&turn.chat_id) else { return Ended::Cut };
            let given = turn.parts.get::<Given>().unwrap_or_default();
            let run = state.run(&turn.run_id);
            let special = run.is_some_and(|run| run.extra.at("recovery").truthy("proactiveCheck") || !run.extra.at("scheduleId").is_null());
            if rules::is_group(chat) || special || chat.extra.truthy("channel") || given.script.is_some() || !given.files.is_empty() {
                return Error::new("Isolated chats support single-bot text turns only.").into();
            }
            // The last of the conversation, from the end.
            let said = |message: &&bk_state::Message| matches!(message.role.as_str(), "user" | "assistant") && message.text.is_some();
            let mut turns: Vec<Value> = chat
                .messages
                .iter()
                .rev()
                .filter(said)
                .take(32)
                .map(|message| json!({"role": message.role, "text": js::head(message.words(), 32_000)}))
                .collect();
            turns.reverse();
            (self.effective_model(ws, &state, chat), state.bot(&chat.bot_id).map(|bot| bot.name.clone()).unwrap_or_default(), turns)
        };
        let answer = ws.isolation().reply(ws, &model, &name, turns, &turn.cancel).await;
        if ws.is_closing() || !turn.is_live() {
            return Ended::Cut;
        }
        match answer {
            Ok(text) => match self.commit_assistant(ws, turn, &turn.bot_id, &text) {
                Ok(()) => Ended::Done,
                Err(error) => Ended::Failed(error),
            },
            Err(error) => error.into(),
        }
    }

    /// Answers a question about a chat without adding to its conversation, also while a reply is
    /// being written.
    pub async fn side_question(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, question: &Value) -> Result<String> {
        ws.require_ai_sharing()?;
        let question = rules::text_field(question, options::MESSAGE_CHARS, "side question")?;
        if let Some(turn) = ws.active.get(id).filter(|turn| !turn.state().finishing) {
            let open = self.session_of(&turn).await?;
            let params = json!({"sessionId": open.id, "question": question});
            return self
                .harness
                .call(call::SIDE_QUESTION, params, turn.cancel.clone())
                .await
                .map(|answer| answer.as_str().unwrap_or_default().to_owned())
                .map_err(|error| Failure::from(error).into());
        }
        // A chat without a conversation has nothing to be asked about: the session of its menu answers.
        let (turn, key) = {
            let state = ws.read();
            let chat = rules::chat(&state, id)?;
            rules::bot(&state, &chat.bot_id)?;
            if chat.established == Some(true) { (self.quiet_turn(ws, chat, None), chat.id.clone()) } else { self.menu_turn(ws, &state, chat) }
        };
        let lock = self.lock_of(&key);
        let _one = lock.lock().await;
        let session = self.open_session(ws, &turn, quiet_opening(&turn)).await?;
        let answer = session.side_question(&question, turn.cancel.clone()).await;
        session.close(false).await;
        Ok(answer?)
    }

    /// The session a turn has, once it is open.
    pub(crate) async fn session_of(&self, turn: &Arc<Turn>) -> Result<Arc<Open>> {
        loop {
            let opened = self.opened.notified();
            if let Some(open) = self.open.lock().values().find(|open| Arc::ptr_eq(&open.turn, turn)).cloned() {
                return Ok(open);
            }
            if !turn.is_live() {
                refuse!("The chat stopped before the side question could start.");
            }
            tokio::select! {
                () = opened => {}
                () = turn.cancel.cancelled() => {}
            }
        }
    }

    /// A turn that only looks at a chat: it writes nothing there and no list shows it.
    pub(crate) fn quiet_turn(&self, ws: &Arc<Workspace>, chat: &Chat, view: Option<Chat>) -> Arc<Turn> {
        let run = Run { id: uuid(), chat_id: chat.id.clone(), time: now_ms(), ..Run::default() };
        // It has what the chat's own person has.
        let mut sender = Map::new();
        if let Some(person) = &chat.created_by {
            sender.put("author", json!({"memberId": person}));
        }
        let begin = Begin {
            chat_id: view.as_ref().map_or(&chat.id, |view| &view.id).clone(),
            run_id: run.id.clone(),
            bot_id: chat.bot_id.clone(),
            sender: Sender::of(&sender),
            view,
            own_run: Some(run),
            ..Begin::default()
        };
        Turn::new(ws, begin)
    }

    /// Gets a chat ready while its person writes, so that the first word comes sooner: the engine,
    /// the bot's servers and, for a conversation that goes on, its session. A chat that works, or
    /// was looked at a moment ago, is left alone.
    pub fn prewarm(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) {
        let (engine, ws, id) = (self.clone(), ws.clone(), id.to_owned());
        tokio::spawn(async move { engine.get_ready(&ws, &id, false).await });
    }

    /// Project creation is a hint even in the terminal, where there is no focus event.
    pub(crate) fn warm_project(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) {
        let (engine, ws, id) = (self.clone(), ws.clone(), id.to_owned());
        tokio::spawn(async move { engine.get_ready(&ws, &id, true).await });
    }

    async fn get_ready(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, project_only: bool) {
        let now = now_ms();
        let (turn, goes_on, request) = {
            let state = ws.read();
            let Some(chat) = state.chat(id) else { return };
            let special = ["helper", "hostDispatch", "isolated", "temporary"].iter().any(|key| chat.extra.truthy(key));
            let Some(bot) = state.bot(&chat.bot_id) else { return };
            if ws.is_closing()
                || self.is_busy(ws, id)
                || special
                || rules::is_group(chat)
                || chat.is_archived()
                || bk_core::ai_sharing::denied(state.settings())
                || crate::isolated::is_isolated(ws, &state, chat, None)
                || rules::assert_access(&state, chat, [bot]).is_err()
            {
                return;
            }
            let folder = rules::folder_for(&state, chat);
            let goes_on = chat.established == Some(true);
            if project_only && (goes_on || folder.is_none()) {
                return;
            }
            let mut warmed = self.warmed.lock();
            warmed.retain(|_, at| now - *at < WARM_AGAIN_MS);
            if warmed.contains_key(id) {
                return;
            }
            // A subsequent focus can still warm the bot's own servers.
            if !project_only {
                warmed.insert(id.to_owned(), now);
            }
            drop(warmed);
            let model = self.effective_model(ws, &state, chat);
            let mut request = json!({"coding": folder.is_some(), "model": model, "compaction": crate::session::compaction_of(state.settings())});
            if !goes_on && let Some(folder) = folder {
                if model.filled("model").is_none() {
                    return;
                }
                request["folder"] = json!(folder);
            }
            (self.quiet_turn(ws, chat, None), goes_on, request)
        };
        if !project_only {
            ws.servers().warm(ws, &turn.bot_id);
        }
        // The turn reports whatever is wrong.
        let _ = self.harness.call(call::WARM, request, ws.closing().clone()).await;
        if !goes_on {
            return;
        }
        let lock = self.lock_of(id);
        // A turn or a compaction that has the chat opens the session itself.
        let Ok(_one) = lock.try_lock() else { return };
        if self.is_busy(ws, id) || ws.is_closing() {
            return;
        }
        match self.open_session(ws, &turn, quiet_opening(&turn)).await {
            Ok(session) => {
                session.get_ready(ws.closing().clone()).await;
                session.close(false).await;
            }
            Err(error) => tracing::debug!("A chat could not be opened ahead: {}", error.message()),
        }
    }

    /// After a start: the engine, which is about 100 MB on a computer that doesn't have it yet, the servers of tools, and the
    /// chat written in last of each of the bots used last, so that the first message doesn't wait for them (`warmUp`). Nothing
    /// is sent to a model.
    pub(crate) async fn warm_up(self: Arc<Self>, ws: Arc<Workspace>) {
        let closing = ws.closing().clone();
        let resume_at = tokio::time::Instant::now() + LAUNCH_AFTER;
        // A new workspace has no model yet. The engine comes once one is chosen, while the person still makes their bot.
        let mut changed = ws.notices.changes();
        while !ws.read().settings().truthy("model") {
            tokio::select! {
                () = closing.cancelled() => return,
                more = changed.changed() => if more.is_err() { return },
            }
        }
        let request = {
            let state = ws.read();
            json!({"get": true, "model": state.settings().at("model"), "compaction": crate::session::compaction_of(state.settings())})
        };
        if closing.is_cancelled() || ws.require_ai_sharing().is_err() {
            return;
        }
        let _ = self.harness.call(call::WARM, request, closing.clone()).await;
        tokio::select! {
            () = closing.cancelled() => return,
            () = tokio::time::sleep_until(resume_at) => {}
        }
        ws.servers().warm(&ws, "");
        let last = last_written(&ws.read(), LAUNCH_BOTS);
        for id in last {
            self.get_ready(&ws, &id, false).await;
        }
    }

    async fn child(self: Arc<Self>, ws: Arc<Workspace>, child: ChildTurn) -> Result<ChildReply> {
        let ChildTurn { turn, holder, discard, events, model, ready, prompt } = child;
        let bot = turn.view().map_or_else(|| turn.bot_id.clone(), |view| view.bot_id.clone());
        let keeps = holder.map_or(Holder::Nothing, |holder| Holder::Helper(Arc::new(holder)));
        let opening = Opening { bot: bot.clone(), holder: keeps, speaks: true, compacts: false, hears: Hears::Told(events), apart: false };
        if let Some(ready) = ready {
            turn.parts.put(Arc::new(Ready(ready)));
        }
        let mut session = self.open_session(&ws, &turn, opening).await?;
        if session.model.is_object() {
            model(&session.model);
        }
        let answered: std::result::Result<Sent, Failure> = async {
            if !turn.is_live() || turn.cancel.is_cancelled() {
                return Err(Error::coded("ABORT_ERR", "The request stopped.").into());
            }
            let mut input = Map::new();
            input.put("prompt", prompt().await?);
            input.set("meter", self.meter_for(&ws, &turn));
            session.send(&ws, input).await
        }
        .await;
        let stopped = turn.cancel.is_cancelled() || turn.state().stopped;
        if answered.is_err() {
            session.abort().await;
        }
        let provider = turn.state().more.at("route").at("choice").text("provider").map(str::to_owned);
        session.close(discard || (answered.is_err() && !stopped)).await;
        let text = answered?.text;
        if js::trim(&text).is_empty() {
            let name = ws.read().bot(&bot).map(|bot| bot.name.clone()).unwrap_or_default();
            refuse!("{name} finished without a reply.");
        }
        Ok(ChildReply { text, recovered: false, provider })
    }
}

/// Told once when a child's session can take a message while it works.
pub(crate) struct Ready(pub Arc<dyn Fn() + std::marker::Send + Sync>);

impl ChildEngine for TurnEngine {
    fn run_child(&self, ws: &Arc<Workspace>, child: ChildTurn) -> BoxFuture<Result<ChildReply>> {
        Box::pin(self.me().child(ws.clone(), child))
    }

    fn forget_sessions(&self, gone: Vec<(String, Value)>) {
        let ids: Vec<String> = gone.into_iter().map(|(key, record)| record.filled("sessionId").map_or(key, str::to_owned)).collect();
        self.delete_sessions(ids);
    }
}

/// The conversation written in last of each of the bots used last, `most` of them at most.
fn last_written(state: &State, most: usize) -> Vec<String> {
    let own = |chat: &&Chat| {
        chat.established == Some(true)
            && !chat.is_archived()
            && !["hostDispatch", "temporary", "helper", "subagent"].iter().any(|key| chat.extra.truthy(key))
            && [&chat.panel_id, &chat.task_id, &chat.workflow_id].into_iter().all(|of| of.as_deref().is_none_or(str::is_empty))
            && !rules::is_group(chat)
            && state.bot(&chat.bot_id).is_some()
    };
    let mut chats: Vec<&Chat> = state.chats().iter().filter(own).collect();
    chats.sort_by_key(|chat| std::cmp::Reverse(chat.time));
    let mut bots = HashSet::new();
    chats.into_iter().filter(|chat| bots.insert(&chat.bot_id)).take(most).map(|chat| chat.id.clone()).collect()
}

pub(crate) fn quiet_opening(turn: &Turn) -> Opening {
    Opening { bot: turn.bot_id.clone(), holder: Holder::Chat, speaks: false, compacts: false, hears: Hears::Nothing, apart: false }
}

/// A folder that goes when its work is done.
pub(crate) struct Scratch(pub(crate) std::path::PathBuf);

impl Scratch {
    /// An empty folder of a check's own, on the data folder's disk.
    pub(crate) fn checks(ws: &Workspace) -> std::io::Result<Self> {
        let parent = ws.dir().join("scratch").join("checks");
        std::fs::create_dir_all(&parent)?;
        let own = parent.join(format!("botkins-check-{}", &uuid()[..8]));
        std::fs::create_dir(&own)?;
        Ok(Self(own))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
