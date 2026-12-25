//! The way to the harness, and what it asks of a turn.
//!
//! The harness is another process. A turn makes calls to it ([`Harness`]) and hears from it through
//! its open session: what happens comes as events, in order, and a tool call or a question comes as
//! a request that waits for its answer. The words of both are in `bk_proto::session`.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, BoxFuture, Heard, Responder, Tool, Turn, Use, Workspace};
use bk_proto::{
    RpcError,
    session::{PROMPT_RENEWED, Told, ToolAnswer, ask, tell},
};
use parking_lot::{Mutex, RwLock};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{TurnEngine, holder::Holder};

/// What is done once the answer to a tool call has gone out.
pub type Then = Box<dyn FnOnce() + Send>;

/// What the engine asks of the harness.
pub trait Harness: Send + Sync {
    /// Makes a call and waits for the answer. When `cancel` ends, the call is taken back.
    fn call(&self, method: &'static str, params: Value, cancel: CancellationToken) -> BoxFuture<std::result::Result<Value, RpcError>>;
}

/// Why the harness could not do what it was asked. The second part is what the system said, when the sentence of the first
/// doesn't say it (see [`Error::cause`]).
#[derive(Clone, Debug, PartialEq)]
pub struct Failure(pub Box<RpcError>, pub Option<String>);

impl Failure {
    pub fn message(&self) -> &str {
        &self.0.message
    }

    pub fn is(&self, code: &str) -> bool {
        self.0.code.as_deref() == Some(code)
    }

    /// The error as the holds and the health of a model read it: `{ message, code, status, resetAt }`.
    pub fn as_value(&self) -> Value {
        let mut error = json!({"message": self.0.message});
        if let (Some(data), Some(fields)) = (self.0.data.as_ref().and_then(Value::as_object), error.as_object_mut()) {
            fields.extend(data.clone());
        }
        if let Some(code) = &self.0.code {
            error["code"] = json!(code);
        }
        error
    }
}

impl From<RpcError> for Failure {
    fn from(error: RpcError) -> Self {
        Self(Box::new(error), None)
    }
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        if error.is_system() {
            tracing::warn!(error = error.message(), "a turn met a system error");
        }
        let cause = error.cause().map(str::to_owned);
        Self(Box::new(RpcError { message: error.shown().into(), code: error.code().map(str::to_owned), data: None }), cause)
    }
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        let Failure(said, cause) = failure;
        let said = *said;
        match said.code {
            Some(code) => Self::coded(code, said.message),
            None => Self::new(said.message),
        }
        .with_cause(cause)
    }
}

/// A tool call whose answer is on its way. Let go of before [`Answering::sent`], the answer never
/// arrived, and nothing that waited for it happens.
pub struct Answering {
    engine: Weak<TurnEngine>,
    call: String,
    /// A harness that starts anew can ask for a call of the same name while the old one is let go.
    number: u64,
}

impl Answering {
    /// The answer is behind everything that was told before it.
    pub fn sent(self) {
        for then in self.take() {
            then();
        }
    }

    fn take(&self) -> Vec<Then> {
        let Some(engine) = self.engine.upgrade() else { return Vec::new() };
        let mut answering = engine.answering.lock();
        if answering.get(&self.call).is_none_or(|(number, _)| *number != self.number) {
            return Vec::new();
        }
        answering.remove(&self.call).map(|(_, waiting)| waiting).unwrap_or_default()
    }
}

impl Drop for Answering {
    fn drop(&mut self) {
        // Outside the lock: what is let go can hold anything.
        drop(self.take());
    }
}

/// A session a turn has open.
pub(crate) struct Open {
    pub id: String,
    pub turn: Arc<Turn>,
    pub bot: String,
    pub holder: Holder,
    pub tools: RwLock<HashMap<String, Tool>>,
    pub hears: Hears,
    pub begun: Begun,
    /// The key of its prompt's record, and the parts the prompt has once the harness renewed it.
    pub renews: OnceLock<(String, Map)>,
}

/// The calls whose start the harness has told.
#[derive(Default)]
pub(crate) struct Begun {
    calls: Mutex<HashSet<String>>,
    more: Notify,
}

/// A start is told before the call asks to act, so it is on its way at most.
const START_WAIT: Duration = Duration::from_secs(2);

impl Begun {
    fn note(&self, call: &str) {
        self.calls.lock().insert(call.to_owned());
        self.more.notify_waiters();
    }

    async fn has(&self, call: &str) -> bool {
        let heard = async {
            loop {
                let more = self.more.notified();
                tokio::pin!(more);
                more.as_mut().enable();
                if self.calls.lock().contains(call) {
                    return;
                }
                more.await;
            }
        };
        tokio::time::timeout(START_WAIT, heard).await.is_ok()
    }
}

/// What of a session's events is written down.
#[derive(Clone)]
pub(crate) enum Hears {
    /// All of it: a turn's.
    Turn,
    /// What it used and how full the conversation is: of a summary, or of a check of the host's own.
    Context,
    /// What each request used, for whoever asked the one question; told as it comes to one that records it.
    Usage(Arc<Mutex<Vec<Value>>>, Option<Arc<dyn Heard>>),
    /// Each is told to whoever started the work: a teammate's, a subagent's.
    Told(Arc<dyn Fn(&Value) + Send + Sync>),
    /// None: a session that is opened ahead, or for its menu.
    Nothing,
}

impl std::fmt::Debug for Hears {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Turn => "Turn",
            Self::Context => "Context",
            Self::Usage(..) => "Usage",
            Self::Told(_) => "Told",
            Self::Nothing => "Nothing",
        })
    }
}

/// A tool's answer as the engine's bridge gives it on.
fn tool_answer(answer: Result<Answer>) -> ToolAnswer {
    let text = |text: String| vec![json!({"type": "text", "text": text})];
    match answer {
        Ok(Answer::Text(said)) => ToolAnswer { content: text(said), is_error: false },
        Ok(Answer::Json(value)) => ToolAnswer { content: text(if value.is_null() { String::new() } else { js::stringify(&value) }), is_error: false },
        Ok(Answer::Whole(value)) => ToolAnswer { content: value.list("content").to_vec(), is_error: value.truthy("isError") },
        Err(error) => {
            let said = if error.message().is_empty() { "The tool failed." } else { error.message() };
            ToolAnswer { content: text(said.into()), is_error: true }
        }
    }
}

impl TurnEngine {
    pub(crate) fn opened(&self, id: &str) -> Option<Arc<Open>> {
        self.open.lock().get(id).cloned()
    }

    /// Does something once the answer to a tool call has been handed to the harness, behind
    /// everything that was told before it. At once when no such call is being answered. Never when
    /// the connection ended first.
    pub fn after_response(&self, call: &str, then: Then) {
        let mut answering = self.answering.lock();
        match answering.get_mut(call) {
            Some((_, waiting)) => waiting.push(then),
            None => {
                drop(answering);
                then();
            }
        }
    }

    /// A tool call comes in, and its answer will be handed over by whoever holds this.
    pub fn answering(&self, call: &str) -> Answering {
        let number = self.shown.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.answering.lock().insert(call.to_owned(), (number, Vec::new()));
        Answering { engine: self.me.clone(), call: call.to_owned(), number }
    }

    /// Answers a request of the harness's. When `cancel` ends, nobody waits for it any more.
    pub async fn asked(self: &Arc<Self>, ws: &Arc<Workspace>, method: &str, params: Value, cancel: CancellationToken) -> std::result::Result<Value, RpcError> {
        let id = params.text("sessionId").unwrap_or_default();
        let Some(open) = self.opened(id) else {
            // Between turns a kept address still lists its tools: a call says why nothing runs.
            return match method {
                ask::TOOL => {
                    Ok(json!({"content": [{"type": "text", "text": "No turn is running in this chat right now. Try again in a moment."}], "isError": true}))
                }
                ask::PERMISSION => Ok(json!({"allow": false})),
                ask::HISTORY => Ok(json!([])),
                _ => Err(RpcError::new("No active turn")),
            };
        };
        let turn = open.turn.clone();
        let request = params.at("request").clone();
        let answered: Result<Value> = match method {
            ask::TOOL => {
                let name = params.text("name").unwrap_or_default();
                let tool = open.tools.read().get(name).cloned();
                let answer = match tool {
                    // A tool that is gone fails as a tool, so that the model reads why.
                    None => Err(Error::new("This tool is not available right now.")),
                    Some(tool) => {
                        let call_id = params.text("callId").unwrap_or_default().to_owned();
                        let args = if params.at("args").is_null() { json!({}) } else { params.at("args").clone() };
                        tool.run(Use { ws: ws.clone(), turn, call_id, args, cancel }).await
                    }
                };
                serde_json::to_value(tool_answer(answer)).map_err(Error::from)
            }
            ask::STARTED => {
                // What a call does can outlast this process: a start that finds nothing of it would go on as if the call had
                // never been made. One that only reads can be made again. A disk that takes nothing holds no work up.
                if !ws.policy().only_reads(params.text("name").unwrap_or_default()) {
                    let call = params.text("callId").unwrap_or_default();
                    if !call.is_empty() && !open.begun.has(call).await {
                        tracing::warn!(call, "a call acts whose start hasn't been heard");
                    }
                    ws.store().settle().await;
                }
                Ok(true.into())
            }
            ask::PERMISSION => self.permission(ws, &turn, request, &cancel).await,
            ask::QUESTION => self.question(ws, &turn, request, &cancel).await,
            ask::FORM if turn.is_live() => Ok(ws.asks.form(ws, &turn, request, &cancel).await),
            ask::FORM => Ok(json!({"action": "cancel"})),
            ask::HOOK => {
                let input = params.at("input").clone();
                ws.plugins().hook(ws, &turn, params.text("hook").unwrap_or_default(), input).await
            }
            ask::MCP_AUTH => ws.servers().sign_in(ws, &turn, &request).await,
            ask::HISTORY => Ok(self.history(ws, &open)),
            ask::PLUGINS_ALLOWED => Ok(ws.plugins().allowed(&turn).into()),
            _ => Err(Error::new(format!("Unknown method: {method}"))),
        };
        answered.map_err(|error| *Failure::from(error).0)
    }

    async fn permission(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, request: Value, cancel: &CancellationToken) -> Result<Value> {
        let by_channel = turn.with_chat(ws, |chat| ws.channels().permission(chat, &request));
        if let Some(decided) = by_channel {
            // An outside agent never rides on what a channel allows.
            let agents = turn.sender.agent().is_some() && decided.truthy("allow");
            return Ok(if agents { json!({"allow": false}) } else { decided });
        }
        ws.asks.permission(ws, turn, request, cancel).await
    }

    async fn question(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, request: Value, cancel: &CancellationToken) -> Result<Value> {
        if !turn.is_live() {
            return Err(Error::new("No active turn"));
        }
        let (helper, channel) = turn.with_chat(ws, |chat| (chat.extra.truthy("helper"), chat.extra.truthy("channel")));
        if helper {
            return Err(Error::new("You can't ask the person from here. Say what you need in your reply to your teammate."));
        }
        if channel {
            return Err(Error::new("External channel turns cannot prompt inside the channel. Ask your question in your reply text."));
        }
        ws.asks.question(ws, turn, request, cancel).await
    }

    /// The conversation as it was, for a session whose data is gone. The lines about a change of
    /// model are for people.
    fn history(&self, ws: &Workspace, open: &Open) -> Value {
        // It can be all of a long history: that is read with the state let go.
        let (messages, from) = {
            let state = ws.read();
            let Some(chat) = state.chat(&open.turn.chat_id) else { return json!([]) };
            let from = chat.extra.at("compacted").whole("through").filter(|_| open.holder.is_chat()).map_or(0, |through| usize::try_from(through).unwrap_or(0));
            (chat.messages.clone(), from)
        };
        let said = messages.since(from).filter(|message| open.holder.has_said(message) && !bk_talk::model_switch::is_model_switch(message));
        Value::Array(said.map(|message| Value::Object(bk_state::Doc::to_map(message))).collect())
    }

    /// Hears something from the harness. The next thing is told when this is done: while the disk
    /// is far behind, the harness waits with us, and what it has to say doesn't pile up here.
    pub async fn heard(self: &Arc<Self>, ws: &Arc<Workspace>, method: &str, params: Value) {
        ws.store().room().await;
        self.hear(ws, method, params);
    }

    fn hear(self: &Arc<Self>, ws: &Arc<Workspace>, method: &str, params: Value) {
        if method == tell::CHANGED {
            return self.harness_changed(ws, params.text("what").unwrap_or_default());
        }
        let Some(open) = self.opened(params.text("sessionId").unwrap_or_default()) else {
            if method == tell::CACHE_WARM {
                self.cache_warmed(ws, &params);
            }
            return;
        };
        match method {
            tell::EVENT => match serde_json::from_value::<Told>(params) {
                Ok(told) if told.kind == PROMPT_RENEWED => {
                    if let Some((key, parts)) = open.renews.get() {
                        self.records().renew(key, parts);
                    }
                }
                Ok(told) => {
                    let begun = (told.kind == "tool.execution_start").then(|| told.data.text("toolCallId").unwrap_or_default().to_owned());
                    let job = matches!(told.kind.as_str(), "job.left_running" | "job.ended") && matches!(open.hears, Hears::Turn | Hears::Told(_));
                    let job = job.then(|| (told.kind == "job.left_running", told.data.clone()));
                    match &open.hears {
                        Hears::Turn => self.happened(ws, &open, &told),
                        Hears::Context => self.summed_up(ws, &open, &told),
                        Hears::Usage(used, heard) => {
                            if told.kind == "assistant.usage" {
                                if let Some(heard) = heard {
                                    heard.usage(&told.data, told.agent_id.as_deref());
                                }
                                used.lock().push(told.data);
                            }
                        }
                        Hears::Told(tell) => {
                            let mut event = json!({"type": told.kind, "data": told.data});
                            event.set("id", told.id);
                            event.set("agentId", told.agent_id);
                            tell(&event);
                        }
                        Hears::Nothing => {}
                    }
                    if let Some((left, data)) = job {
                        self.job_told(ws, &open.turn, &open.id, left, &data);
                    }
                    // Behind the rest: it is written down now, in memory.
                    if let Some(call) = begun {
                        open.begun.note(&call);
                    }
                }
                Err(error) => tracing::warn!("The harness told something that can't be read: {error}"),
            },
            tell::STEERABLE => self.steerable(ws, &open, params.truthy("steerable")),
            tell::LIVE_CHECK => {
                // A tool can work without an event of the provider's own.
                let started = params.whole("startedAt").unwrap_or(0);
                let mut state = open.turn.state();
                if state.live.last_progress_at.is_some_and(|at| at >= started) || state.stopped || state.ended || open.turn.child_id.is_some() {
                    return;
                }
                state.live.live_check = true;
                state.more.insert("liveCheck".into(), json!({"at": bk_base::now_ms(), "status": params.at("status")}));
                drop(state);
                ws.mark("live");
            }
            tell::CACHE_WARM => self.cache_warmed(ws, &params),
            _ => {}
        }
    }

    /// A message can be added to the turn now, or no longer.
    fn steerable(self: &Arc<Self>, ws: &Arc<Workspace>, open: &Arc<Open>, steerable: bool) {
        let turn = &open.turn;
        if !steerable {
            turn.state().steer = None;
            return ws.mark("live");
        }
        // A person's message to a chat with one bot, or to the one that answers in a project's chat.
        // Work on its own takes none.
        let allowed =
            turn.run(&ws.read(), |run| run.extra.at("scheduleId").is_null() && run.panel_id.is_none() && !run.extra.truthy("reaction")).unwrap_or(false);
        let one = {
            let state = ws.read();
            state.chat(&turn.chat_id).is_none_or(|chat| !bk_core::rules::is_group(chat) || (chat.extra.yes("projectChat") && allowed))
        };
        let quiet = turn.run(&ws.read(), |run| !run.extra.at("scheduleId").is_null() || run.panel_id.is_some()).unwrap_or(false);
        if !one || quiet {
            return;
        }
        let ready = turn.parts.get::<crate::background::Ready>();
        let (engine, id) = (self.clone(), open.id.clone());
        {
            let mut state = turn.state();
            state.steer = Some(Arc::new(move |message| {
                let (engine, id) = (engine.clone(), id.clone());
                Box::pin(async move {
                    let params = json!({"sessionId": id, "message": message});
                    let answer = engine.harness.call(bk_proto::session::call::STEER, params, CancellationToken::new()).await;
                    Ok(answer.map_err(Failure::from)? == Value::Bool(true))
                })
            }));
            // Whoever waited for it to take messages knows a turn that did from one that is starting.
            state.more.insert("hadSteer".into(), true.into());
        }
        ws.mark("live");
        if let Some(ready) = ready {
            (ready.0)();
        }
        self.steer_soon(ws, &turn.chat_id);
        ws.tasks().steerable(ws, turn);
    }

    /// Closes the cards a turn that is over left open.
    pub(crate) fn close_asks(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) {
        for view in ws.asks.of_turn(turn) {
            if !view.truthy("detached")
                && let Some(id) = view.text("id")
            {
                let _ = ws.asks.respond(ws, id, json!({"action": "cancel"}), &Responder::host());
            }
        }
    }
}
