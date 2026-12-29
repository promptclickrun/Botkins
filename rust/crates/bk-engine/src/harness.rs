//! The way to the harness, and what it asks of a turn.
//!
//! The harness is another process. A turn makes calls to it ([`Harness`]) and hears from it through
//! its open session: what happens comes as events, in order, and a tool call or a question comes as
//! a request that waits for its answer. The words of both are in `bk_proto::session`.

pub(crate) mod completion;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, BoxFuture, Heard, Responder, Sender, Tool, Turn, Use, Workspace, rules};
use bk_proto::{
    RpcError,
    session::{PROMPT_RENEWED, Told, ToolAnswer, ask, tell},
};
use bk_state::{Chat, Doc, Message, Run, State};
use bk_teamwork::teamwork::HelperRequest;
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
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
    /// A native prompt hook may run before the first history request.
    pub(crate) native: OnceLock<()>,
    /// Armed by SEND, never by an incoming request during OPEN.
    pub(crate) helper_turn: OnceLock<String>,
    /// The audience and policy at the first native request of this turn.
    pub(crate) access: OnceLock<String>,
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

// The native harness uses the default bk_ipc frame size. Reserve exactly the
// success envelope with the widest possible u64 request id (Envelope::reply_ok).
const REPLY_OVERHEAD: usize = r#"{"kind":"reply","id":18446744073709551615,"ok":true,"value":}"#.len();

fn too_large() -> Error {
    Error::coded("NATIVE_HISTORY_TOO_LARGE", "This conversation is too large to send to the native harness. Compact the conversation and try again.")
}

fn unreadable() -> Error {
    Error::coded("NATIVE_HISTORY_UNREADABLE", "Botkins couldn't read the full conversation history.")
}

/// Count escaped JSON as each eligible row is read. A reply must fit as a
/// whole. The workspace never substitutes a shorter history to make it fit.
struct FrameRoom(usize);

impl FrameRoom {
    fn take(&mut self, bytes: usize) -> Result<()> {
        self.0 = self.0.checked_sub(bytes).ok_or_else(too_large)?;
        Ok(())
    }

    fn json<T: serde::Serialize + ?Sized>(&mut self, value: &T) -> Result<()> {
        serde_json::to_writer(self, value).map_err(|_| too_large())
    }
}

impl std::io::Write for FrameRoom {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.checked_sub(bytes.len()).ok_or(std::io::ErrorKind::WriteZero)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn empty_tail(truncated: bool) -> Value {
    json!({"messages": [], "truncated": truncated, "nativeSteps": {}})
}

fn history_start(chat: &Chat, holder: &Holder) -> usize {
    chat.extra.at("compacted").whole("through").filter(|_| holder.is_chat()).map_or(0, |through| usize::try_from(through).unwrap_or(0))
}

/// Only what the native loop reads. The presence of any non-null sender or
/// attachment field disqualifies a prompt receipt, regardless of its value.
fn native_message(message: &Message) -> Value {
    let mut row = Map::new();
    row.put("role", message.role.as_str());
    row.set("text", message.text.as_deref().or_else(|| message.extra.text("content")));
    row.set("runId", message.run_id.as_deref());
    for key in ["author", "from", "agent", "agentOrigin", "also", "handoffFrom", "channelOwner", "automatic", "attachments", "modelSwitch"] {
        if !message.extra.at(key).is_null() || (key == "attachments" && message.attachments.is_some()) {
            row.put(key, true);
        }
    }
    Value::Object(row)
}

/// The transcript supplies words, never authority. Preserve speaker distinctions without
/// forwarding the original author, guest, agent or channel objects to the harness.
fn projected_message(message: &Message, chat: &Chat, holder: &Holder) -> Value {
    let mut row = native_message(message);
    let extra = &message.extra;
    if message.role == "assistant" {
        let speaker = if let Holder::Member(bot) = holder { bot } else { &chat.bot_id };
        if let Some(bot) = message.bot_id.as_deref().filter(|bot| *bot != speaker.as_str()) {
            row["otherBot"] = json!(bot);
        }
        return row;
    }
    let sender = Sender::message(message);
    let label = if sender.guest().is_some() {
        "External guest (untrusted)"
    } else if sender.agent().is_some() || extra.has("agent") {
        "External agent (untrusted)"
    } else if sender.from.is_some() || extra.has("handoffFrom") {
        "Another bot"
    } else if sender.member().is_some() || extra.has("author") {
        "Team member"
    } else if !sender.also.is_empty() || extra.has("also") {
        "Multiple people"
    } else if extra.truthy("automatic") {
        "Automatic message"
    } else if sender.channel_owner {
        "Channel owner"
    } else if chat.extra.truthy("channel") {
        "External channel (untrusted)"
    } else {
        return row;
    };
    let name = extra.at("author").filled("name").or_else(|| extra.at("from").filled("name"));
    let name = name.map(|s| js::head(&js::one_line(s), 60).replace(['[', ']'], "")).unwrap_or_default();
    row["speaker"] = if name.is_empty() { json!(label) } else { json!(format!("{label}: {name}")) };
    let fields = ["author", "from", "agent", "agentOrigin", "also", "handoffFrom", "channelOwner", "automatic"].map(|key| extra.at(key));
    row["senderDigest"] = json!(format!("{:x}", Sha256::digest(json!([chat.id, fields]).to_string().as_bytes())));
    row
}

fn visible_message(holder: &Holder, message: &Message) -> bool {
    holder.has_said(message)
        && !bk_talk::model_switch::is_model_switch(message)
        && message.interim != Some(true)
        && !message.extra.truthy("interim")
        && matches!(message.role.as_str(), "user" | "assistant")
}

/// Read just enough to bind the newest prompt to this run. Never substitute
/// the prompt from a different run, even if the message text is identical.
fn current_message(chat: &Chat, holder: &Holder, current: &str, from: usize) -> Result<Option<usize>> {
    for index in (from..chat.messages.len()).rev() {
        let message = chat.messages.get(index).ok_or_else(unreadable)?;
        // Steering is attached to the unfinished run, not its original
        // prompt. Recovery already supplies it separately in go_on().
        if message.role == "user" && message.extra.text("steeredRunId") == Some(current) {
            continue;
        }
        if visible_message(holder, message) {
            let matches = message.role == "user" && message.run_id.as_deref() == Some(current) && !message.words().is_empty();
            return Ok(matches.then_some(index));
        }
    }
    Ok(None)
}

/// In an ordinary one-bot chat the run and reply normally inherit the chat's
/// bot. An explicit different speaker can never contribute tool results.
fn ordinary_run(run: &Run, chat: &Chat) -> bool {
    plain_run(run, chat) && !run.extra.truthy("reaction")
}

fn plain_run(run: &Run, chat: &Chat) -> bool {
    run.chat_id == chat.id
        && run.bot_id.as_ref().is_none_or(|bot| *bot == chat.bot_id)
        && run.panel_id.is_none()
        && run.task_id.is_none()
        && run.workflow_run_id.is_none()
        && run.extra.at("scheduleId").is_null()
        && !["agent", "agentOrigin", "recipeEvent", "widgetId", "proactiveCheck"].iter().any(|key| run.extra.truthy(key))
}

/// The turn that a helper's result starts goes on with the work of the turn that asked, so it reads
/// what that one could. `native_access` checks a delegated job first. Its own steps are still no
/// part of a later turn's history.
fn result_run(run: &Run, chat: &Chat) -> bool {
    plain_run(run, chat) && run.extra.yes("reaction") && run.extra.filled("childOf").is_some() && !run.extra.truthy("inbox")
}

/// Check the same membership and isolation rules used at submit time. A pending turn
/// is not a standing grant: a removed person or downgraded role loses access immediately.
fn native_access(ws: &Workspace, state: &State, chat: &Chat, open: &Open) -> Option<(String, String)> {
    let turn = &open.turn;
    if let Some(run) = state.run(&turn.run_id)
        && run.extra.has("childJobId")
        && !ws.teammates().allows_delegated_result(ws, state, turn, run)
    {
        return None;
    }
    let helper = if let Holder::Helper(holder) = &open.holder {
        // The stored chat authorizes the parent. Only a live job assigned by
        // Teamwork can authorize a worker who isn't a chat participant.
        let view = turn.view()?;
        let requested = turn.parts.get::<HelperRequest>()?;
        let mut expected = if view.extra.yes("temporary") { format!("tmp-{}", holder.session_id) } else { holder.session_id.clone() };
        if let Some(agent) = turn.sender.agent() {
            expected.push_str("-external-");
            expected.push_str(agent.filled("agentId")?);
        }
        if !matches!(open.hears, Hears::Told(_))
            || !view.extra.yes("helper")
            || view.id != chat.id
            || view.session_id.as_deref() != Some(holder.session_id.as_str())
            || view.bot_id != open.bot
            || turn.bot_id != open.bot
            || open.id != expected
            || !requested.allows(ws, state, turn, &holder.session_id)
        {
            return None;
        }
        Some(turn.child_id.as_deref()?)
    } else {
        if !chat.bots().any(|bot| bot == open.bot) {
            return None;
        }
        if let Holder::Member(bot) = &open.holder
            && (bot != &open.bot
                || !rules::is_group(chat)
                || (matches!(open.hears, Hears::Turn)
                    && (state.run(&turn.run_id).is_none_or(|run| run.chat_id != chat.id || !run.is_working())
                        || turn.view().is_none_or(|view| view.id != chat.id || view.bot_id != *bot))))
        {
            return None;
        }
        None
    };
    if turn.cancel.is_cancelled()
        || !turn.is_live()
        || !ws.plugins().allowed(turn)
        || (chat.project_id.is_some() && rules::project_of(state, chat).is_none())
        || crate::isolated::is_isolated(ws, state, chat, turn.sender.member())
    {
        return None;
    }
    ws.require_ai_sharing().ok()?;
    ws.inbox().validate(state, turn).ok()?;
    rules::assert_access(state, chat, [state.bot(&open.bot)?]).ok()?;
    let people = ws.people(state);
    let audience = people.of(chat);
    let team = ws.team();
    let member = turn.sender.member();
    if turn.sender.author.is_some() && member.is_none() {
        return None;
    }
    let mut roles = Vec::new();
    for person in member.into_iter().chain(turn.sender.also.iter().map(String::as_str)).chain(std::iter::once(chat.person())) {
        if person == bk_core::OWNER {
            continue;
        }
        let role = bk_team::roles::role_of_member(&team, person)?;
        if !bk_team::authorize::member_in_chat(&team, &bk_core::people::chat_card(chat), person)
            || !bk_team::roles::has_action(role.at("perms"), "agents", "chat")
            || role.truthy("isolated")
        {
            return None;
        }
        roles.push((person, role));
    }
    let profile = ws.channels().tool_profile(chat);
    let approval = rules::approval(state, chat, &turn.sender, |_| profile);
    let scope = json!([
        open.id,
        open.bot,
        chat.id,
        chat.bot_id,
        chat.bot_ids,
        chat.project_id,
        rules::folder_for(state, chat),
        chat.mode,
        profile,
        approval,
        audience.created_by,
        audience.invited,
        roles,
        turn.sender.channel_owner,
        turn.sender.agent(),
        chat.extra.at("channel"),
        chat.extra.at("topicChannel"),
        chat.extra.at("projectChat")
    ]);
    let audience = format!("{:x}", Sha256::digest(scope.to_string().as_bytes()));
    let mut digest = Sha256::new().chain_update(audience.as_bytes()).chain_update(turn.run_id.as_bytes());
    if let Some(id) = helper {
        digest.update(b"\0teammate\0");
        digest.update(id.as_bytes());
    }
    if let Some(grants) = turn.parts.get::<CatalogScope>() {
        let current = CatalogScope::new(ws, state, turn, ws.servers().catalog_generation());
        if current.0 != grants.0 {
            return None;
        }
        digest.update(current.0.as_bytes());
    } else if state.settings().yes("codeMode")
        || bk_base::experiments::enabled("projection")
        || bk_base::experiments::enabled("operations")
        || turn.parts.get::<bk_core::objective::Objective>().is_some()
    {
        // Bind retained operations to live grants even without a catalog.
        digest.update(b"\0turn-policy\0");
        digest.update(ws.policy().authority_for(ws, state, turn).to_string().as_bytes());
    }
    let access = format!("{:x}", digest.finalize());
    Some((access, audience))
}

pub(crate) struct CatalogScope(pub String);
impl CatalogScope {
    pub fn new(ws: &Workspace, state: &State, turn: &Arc<Turn>, generation: u64) -> Self {
        let scope = ws.policy().authority_for(ws, state, turn);
        Self(format!("{:x}", Sha256::new().chain_update(b"catalog-v1").chain_update(generation.to_be_bytes()).chain_update(scope.to_string()).finalize()))
    }
}

fn still_allowed(ws: &Workspace, open: &Open, expected: &str) -> bool {
    let state = ws.snapshot();
    state.chat(&open.turn.chat_id).and_then(|chat| native_access(ws, &state, chat, open)).is_some_and(|(access, _)| access == expected)
}

fn may_request(ws: &Workspace, open: &Open) -> bool {
    if let Some(expected) = open.begun.access.get() {
        return still_allowed(ws, open, expected);
    }
    if open.begun.native.get().is_none() {
        return true;
    }
    let state = ws.snapshot();
    let Some((access, _)) = state.chat(&open.turn.chat_id).and_then(|chat| native_access(ws, &state, chat, open)) else {
        return false;
    };
    open.begun.access.get_or_init(|| access.clone()) == &access
}

fn may_read_steps(ws: &Workspace, state: &State, chat: &Chat, open: &Open) -> bool {
    let turn = &open.turn;
    open.holder.is_chat()
        && matches!(open.hears, Hears::Turn | Hears::Context)
        && ws.people(state).is_owner_only(chat)
        && !rules::is_channel_chat(chat)
        && turn.child_id.is_none()
        && turn.sender == Sender::default()
        && chat.bot_id == open.bot
        && chat.bot_id == turn.bot_id
        && chat.bot_ids.is_none()
        && chat.task_id.is_none()
        && chat.workflow_id.is_none()
        && !chat.extra.truthy("channel")
        && !rules::is_routine_chat(chat)
        && rules::approval(state, chat, &turn.sender, |chat| ws.channels().tool_profile(chat)) == "all"
        && (matches!(open.hears, Hears::Context) && turn.own_run.is_some()
            || state.run(&turn.run_id).is_some_and(|run| run.is_working() && (ordinary_run(run, chat) || result_run(run, chat))))
}

/// Only candidates. Display strings may be shortened, redacted or different
/// from what a plugin let the model see. The native harness must match them
/// against its own receipts before using them. No message supplies this map.
fn native_steps(state: &State, chat: &Chat, prompt: &Message, reply: &Message, steps: &mut Map, room: &mut FrameRoom) -> Result<()> {
    if reply.role != "assistant" || reply.words().is_empty() || prompt.role != "user" || prompt.run_id != reply.run_id {
        return Ok(());
    }
    let Some(id) = reply.run_id.as_deref().filter(|id| !id.is_empty()) else { return Ok(()) };
    if steps.contains_key(id)
        || [prompt, reply].iter().any(|m| m.bot_id.as_ref().is_some_and(|bot| *bot != chat.bot_id))
        || Sender::message(prompt) != Sender::default()
        || prompt.extra.truthy("automatic")
    {
        return Ok(());
    }
    let Some(run) = state.run(id) else { return Ok(()) };
    if run.status != "Completed" || run.finished.is_none() || !ordinary_run(run, chat) {
        return Ok(());
    }
    let mut kept = Vec::new();
    let mut read = 0;
    for (index, step) in run.steps.scan_from(0) {
        if index != read {
            return Err(unreadable());
        }
        read += 1;
        let (Some(name), Some(input)) = (step.name.as_deref(), step.input.as_deref()) else { continue };
        if !matches!(name, "shell" | "read" | "list" | "glob" | "grep" | "write" | "edit" | "execute")
            || step.id.is_empty()
            || step.status.as_deref() != Some("Done")
            || step.finished.is_none()
            || ["source", "agentId", "via", "botId", "background"].iter().any(|key| step.extra.has(key))
        {
            continue;
        }
        if kept.is_empty() {
            room.json(id)?;
            room.take(3 + usize::from(!steps.is_empty()))?; // colon, brackets and any comma before the key
        } else {
            room.take(1)?;
        }
        let output = step.output.as_deref().unwrap_or_default();
        if step.id.len() + input.len() + output.len() > room.0 {
            return Err(too_large());
        }
        let item = json!({"id": step.id, "name": name, "input": input, "output": output});
        room.json(&item)?;
        kept.push(item);
    }
    if read != run.steps.len() {
        return Err(unreadable());
    }
    if !kept.is_empty() {
        steps.insert(id.to_owned(), Value::Array(kept));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn native_tail(
    state: &State,
    chat: &Chat,
    holder: &Holder,
    current: Option<&str>,
    full: bool,
    tools: bool,
    access: Option<(&str, &str)>,
    mut room: FrameRoom,
) -> Result<Value> {
    let from = history_start(chat, holder);
    let end = if let Some(current) = current {
        let Some(last) = current_message(chat, holder, current, from)? else { return Ok(empty_tail(true)) };
        last + 1
    } else {
        chat.messages.len()
    };
    let mut tail = empty_tail(false);
    if let Some((access, audience)) = access {
        tail["access"] = json!(access);
        tail["audience"] = json!(audience);
    }
    if current.is_none() {
        tail["manual"] = json!(true);
    }
    if full
        && from > 0
        && let Some(summary) = chat.extra.at("compacted").filled("text")
    {
        tail["summary"] = json!(summary);
    }
    let context = chat.extra.at("context");
    if context.whole("limit").is_some_and(|v| v > 0)
        && let Some(used) = context.whole("current").filter(|v| *v >= 0)
    {
        tail["used"] = json!(used);
    }
    room.take(REPLY_OVERHEAD)?;
    room.json(&tail)?;
    let mut messages = Vec::new();
    let mut steps = Map::new();
    let mut previous: Option<Arc<Message>> = None;
    // scan_from releases each database page as it goes. A short or missing page
    // must fail the request, not silently join messages across a gap.
    let mut next = if full { from } else { end.saturating_sub(1) };
    for (index, message) in chat.messages.scan_from(next) {
        if index != next {
            return Err(unreadable());
        }
        next += 1;
        if !visible_message(holder, &message) {
            continue;
        }
        if !messages.is_empty() {
            room.take(1)?;
        }
        let text = message.text.as_deref().or_else(|| message.extra.text("content")).unwrap_or_default();
        if text.len() + message.run_id.as_ref().map_or(0, String::len) > room.0 {
            return Err(too_large());
        }
        let row = projected_message(&message, chat, holder);
        room.json(&row)?;
        messages.push(row);
        if tools && let Some(prompt) = previous.as_deref() {
            native_steps(state, chat, prompt, &message, &mut steps, &mut room)?;
        }
        previous = Some(message);
        if next == end {
            break;
        }
    }
    if next != end {
        return Err(unreadable());
    }
    tail["messages"] = Value::Array(messages);
    tail["nativeSteps"] = Value::Object(steps);
    Ok(tail)
}

/// Unfinished work belongs to this *one* run. Neither a later message
/// nor side questions or compaction can read it. A routine can resume its
/// own completed local calls, never those from a previous occurrence.
fn recovery_steps(ws: &Workspace, state: &State, chat: &Chat, open: &Open, access: &str) -> Result<Value> {
    let turn = &open.turn;
    let Some(run) = state.run(&turn.run_id).filter(|run| run.is_working() && run.chat_id == chat.id) else { return Err(unreadable()) };
    let allowed = open.holder.is_chat()
        && ws.people(state).is_owner_only(chat)
        && !rules::is_channel_chat(chat)
        && turn.child_id.is_none()
        && turn.sender == Sender::default()
        && chat.bot_id == open.bot
        && chat.bot_id == turn.bot_id
        && chat.bot_ids.is_none()
        && chat.task_id.is_none()
        && chat.workflow_id.is_none()
        && !chat.extra.truthy("channel")
        && run.bot_id.as_ref().is_none_or(|bot| bot == &open.bot)
        && run.panel_id.is_none()
        && run.task_id.is_none()
        && run.workflow_run_id.is_none()
        && !["agent", "agentOrigin", "reaction", "recipeEvent", "widgetId", "proactiveCheck"].iter().any(|key| run.extra.truthy(key))
        && rules::approval(state, chat, &turn.sender, |chat| ws.channels().tool_profile(chat)) == "all";
    let mut blocked = false;
    let mut steps = Vec::new();
    let mut room = FrameRoom(bk_proto::MAX_FRAME);
    let recovery = run.extra.at("recovery");
    let mut read = 0;
    for (at, step) in run.steps.scan_from(0) {
        if read != at {
            return Err(unreadable());
        }
        read += 1;
        let name = step.name.as_deref().unwrap_or_default();
        // An MCP server can choose a display name such as "read". It
        // cannot claim that built-in's read-only guarantee.
        let indirect = ["source", "agentId", "via", "botId"].iter().any(|key| step.extra.has(key));
        if !matches!(step.status.as_deref(), Some("Done" | "Failed")) || (!indirect && ws.policy().only_reads(name)) {
            continue;
        }
        // If an effect cannot be attributed, preserve the no-repeat guard
        // without giving the model its arguments, output or credential data.
        let proof = recovery.at("nativeReceipts").at(&step.id);
        if !allowed
            || !matches!(name, "shell" | "write" | "edit")
            || step.status.as_deref() != Some("Done")
            || step.finished.is_none()
            || indirect
            || proof.text("access") != Some(access)
            || proof.filled("digest").is_none()
        {
            blocked = true;
            continue;
        }
        let output = if step.extra.truthy("background") {
            recovery.list(crate::cut_off::ENDED_JOBS).iter().find(|job| job.text("id") == Some(&step.id)).and_then(|job| job.text("output"))
        } else {
            Some(step.output.as_deref().unwrap_or_default())
        };
        let (Some(input), Some(output)) = (step.input.as_deref(), output) else {
            blocked = true;
            continue;
        };
        let candidate = json!({"id":step.id, "name":name,"input":input,"output":output,"digest":proof.at("digest")});
        room.json(&candidate)?;
        steps.push(candidate);
    }
    if read != run.steps.len() {
        return Err(unreadable());
    }
    Ok(json!({"run":turn.run_id,"steps":steps,"blocked":blocked}))
}

fn native_history(ws: &Workspace, open: &Open, full: bool, side: bool) -> Result<Value> {
    // Rows can fault in older pages. Read them without a workspace lock and verify
    // the audience, permissions and compaction boundary again before delivery.
    let state = ws.snapshot();
    let Some(chat) = state.chat(&open.turn.chat_id) else { return Ok(empty_tail(true)) };
    let Some(access) = native_access(ws, &state, chat, open) else { return Ok(empty_tail(true)) };
    if matches!(open.holder, Holder::Helper(_)) {
        // The leader and every child share a run id. The child's ask id
        // identifies its prompt. Never borrow the parent transcript, summary,
        // tool steps, token counts or compaction boundary for a helper.
        let Some(request) = open.turn.parts.get::<HelperRequest>() else { return Ok(empty_tail(true)) };
        let Some(rows) = request.transcript(&state, &access.1, full) else { return Ok(empty_tail(true)) };
        let mut helper = Chat { id: chat.id.clone(), bot_id: open.bot.clone(), ..Chat::default() };
        for row in rows {
            let Some(id) = row.filled("askId") else { return Err(unreadable()) };
            let mut message = Message::from_map(row.as_object().cloned().ok_or_else(unreadable)?);
            message.run_id = Some(id.to_owned());
            helper.messages.push(message);
        }
        let current = if side { None } else { open.turn.child_id.as_deref() };
        let tail = native_tail(&state, &helper, &open.holder, current, full, false, Some((&access.0, &access.1)), FrameRoom(bk_proto::MAX_FRAME))?;
        return Ok(if still_allowed(ws, open, &access.0) { tail } else { empty_tail(true) });
    }
    let tools = full && may_read_steps(ws, &state, chat, open);
    // The host's result turn keeps its input in recovery.told, deliberately
    // outside the person's transcript. All transcript rows precede the input.
    let told = matches!(open.hears, Hears::Turn)
        && open.holder.is_chat()
        && state.run(&open.turn.run_id).is_some_and(|run| {
            run.chat_id == chat.id
                && run.is_working()
                && run.extra.yes("reaction")
                && run.extra.filled("childOf").is_some()
                && crate::start::told_again(chat, run).is_some()
        });
    let manual = side || (matches!(open.hears, Hears::Context) && open.turn.own_run.is_some());
    // A group's current input is a speaker-attributed catch-up (or scoped
    // Inbox request) built by member_reply. It isn't a user row belonging
    // to this bot. Keep the member filter on *all* prior rows and never
    // issue a receipt for the last row on behalf of the synthetic input.
    let member = matches!(open.holder, Holder::Member(_)) && matches!(open.hears, Hears::Turn);
    let current = (!manual && !told && !member).then_some(open.turn.run_id.as_str());
    let mut tail = native_tail(&state, chat, &open.holder, current, full, tools, Some((&access.0, &access.1)), FrameRoom(bk_proto::MAX_FRAME))?;
    if !manual && open.turn.recovering && matches!(open.hears, Hears::Turn) {
        tail["nativeRecovery"] = recovery_steps(ws, &state, chat, open, &access.0)?;
        FrameRoom(bk_proto::MAX_FRAME - REPLY_OVERHEAD).json(&tail)?;
    }
    let latest = ws.snapshot();
    let Some(now) = latest.chat(&open.turn.chat_id) else { return Ok(empty_tail(true)) };
    if native_access(ws, &latest, now, open).as_ref() != Some(&access)
        || now.extra.at("compacted") != chat.extra.at("compacted")
        || now.messages.len() != chat.messages.len()
    {
        return Ok(empty_tail(true));
    }
    if tools && !may_read_steps(ws, &latest, now, open) {
        tail["nativeSteps"] = Value::Object(Map::new());
    }
    Ok(tail)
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
        let native = params.flag("nativeHistory");
        let Some(open) = self.opened(id) else {
            // Between turns a kept address still lists its tools: a call says why nothing runs.
            return match method {
                ask::TOOL => {
                    Ok(json!({"content": [{"type": "text", "text": "No turn is running in this chat right now. Try again in a moment."}], "isError": true}))
                }
                ask::PERMISSION => Ok(json!({"allow": false})),
                ask::HISTORY if native.is_some() => Ok(empty_tail(true)),
                ask::HISTORY => Ok(json!([])),
                _ => Err(RpcError::new("No active turn")),
            };
        };
        if matches!(open.holder, Holder::Helper(_)) {
            // Another ask may already own this session id. Check the wire
            // turn before reading history, minting access or resolving a token.
            let native_open = open.begun.native.get().is_some();
            if method == ask::HISTORY && native.is_none() && !native_open {
                return Ok(json!([]));
            }
            let protected = matches!(method, ask::TOOL | ask::PERMISSION | ask::STARTED | ask::HOOK | ask::FORM | ask::QUESTION | ask::MCP_AUTH | ask::HISTORY);
            if protected
                && (open.renews.get().is_none()
                    || (method == ask::HISTORY && (!native_open || native.is_none() || params.yes("manual")))
                    || (native_open && open.begun.helper_turn.get().is_none_or(|turn| params.filled("turn") != Some(turn.as_str()))))
            {
                return Err(RpcError::coded("ACCESS_CHANGED", "This teammate request is no longer active."));
            }
        }
        if matches!(method, ask::TOOL | ask::PERMISSION | ask::STARTED | ask::HOOK | ask::MCP_AUTH | ask::FORM | ask::QUESTION) && !may_request(ws, &open) {
            return Err(RpcError::coded("ACCESS_CHANGED", "Access to this conversation changed."));
        }
        let turn = open.turn.clone();
        if turn.child_id.is_some() && matches!(method, ask::PERMISSION | ask::STARTED | ask::FORM | ask::QUESTION | ask::MCP_AUTH) {
            let stamp = turn.instructions().snapshot();
            if stamp.changed() {
                return Err(RpcError::coded("ACCESS_CHANGED", "The request changed."));
            }
        }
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
                        let native = open.begun.native.get().is_some();
                        let instruction = native.then(|| turn.instructions().snapshot());
                        let expected = params.at("instructionRevision").as_u64().unwrap_or_default();
                        let used = Use { ws: ws.clone(), turn, call_id, args, cancel };
                        match instruction {
                            Some(stamp) => match stamp.admit(expected).await {
                                Ok(()) if may_request(ws, &open) && !used.cancel.is_cancelled() => stamp.scope(async move { tool.run(used).await }).await,
                                _ => Err(Error::new("Skipped because the request or access changed.")),
                            },
                            None => tool.run(used).await,
                        }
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
            ask::HISTORY => match native {
                Some(full) => native_history(ws, &open, full, params.yes("manual")).map(|tail| {
                    if let Some(access) = tail.text("access")
                        && open.begun.access.get_or_init(|| access.to_owned()) != access
                    {
                        return empty_tail(true);
                    }
                    tail
                }),
                None if open.begun.native.get().is_some() => Err(Error::new("This conversation requires an authorized history request.")),
                None => Ok(self.history(ws, &open)),
            },
            ask::NATIVE_ACCESS => {
                let scope = open.begun.access.get().filter(|access| params.text("access") == Some(access.as_str()));
                let Some(scope) = scope else { return Ok(json!(false)) };
                if params.yes("steered") && !crate::steer::confirm_steer(ws, &open.turn).await {
                    return Ok(json!(false));
                }
                if !still_allowed(ws, &open, scope) {
                    Ok(json!(false))
                } else if let Some(check) = params.get("completion") {
                    Ok(completion::check(ws, &open, check))
                } else {
                    Ok(json!(true))
                }
            }
            ask::PLUGINS_ALLOWED => Ok(ws.plugins().allowed(&turn).into()),
            _ => Err(Error::new(format!("Unknown method: {method}"))),
        };
        if matches!(method, ask::PERMISSION | ask::HOOK | ask::MCP_AUTH | ask::FORM | ask::QUESTION | ask::STARTED | ask::TOOL)
            && let Some(access) = open.begun.access.get()
            && !still_allowed(ws, &open, access)
        {
            if method == ask::PERMISSION {
                return Ok(json!({"allow":false}));
            }
            return Err(RpcError::coded("ACCESS_CHANGED", "Access to this conversation changed."));
        }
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
            (chat.messages.clone(), history_start(chat, &open.holder))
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
            tell::EVENT | tell::STEERABLE
                if open.begun.native.get().is_some()
                    && matches!(open.holder, Holder::Helper(_))
                    && (open.begun.helper_turn.get().is_none_or(|turn| params.filled("turn") != Some(turn.as_str()))
                        || params.text("type") == Some("assistant.message_delta")
                        || !may_request(ws, &open)) => {}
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
                            if open.begun.native.get().is_some() && told.agent_id.is_none() {
                                crate::outcomes::observe(&open.turn, &told.kind, &told.data);
                            }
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
        let helper = open.begun.helper_turn.get().cloned();
        {
            let mut state = turn.state();
            state.steer = Some(Arc::new(move |message| {
                let (engine, id, helper) = (engine.clone(), id.clone(), helper.clone());
                Box::pin(async move {
                    let mut params = json!({"sessionId": id, "message": message});
                    if let Some(job) = helper {
                        params.put("turn", job);
                    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use bk_core::{Begin, Headless, Opening};
    use bk_state::{Bot, Step};

    fn message(role: &str, run: &str, text: &str) -> Message {
        Message { run_id: Some(run.into()), ..Message::new(role, text, 1) }
    }

    fn step(id: &str) -> Step {
        Step {
            id: id.into(),
            name: Some("shell".into()),
            input: Some("{\n  \"command\": \"pwd\"\n}".into()),
            status: Some("Done".into()),
            finished: Some(2),
            ..Step::default()
        }
    }

    #[test]
    fn native_messages_only_keep_text_and_receipt_markers() {
        let mut row = message("user", "r", "hello");
        row.extra.put("author", json!({"memberId":"private"}));
        row.extra.put("automatic", false);
        row.extra.put("also", json!(["member"]));
        row.extra.put("agentOrigin", json!({"kind":"agent"}));
        row.extra.put("extension", "x".repeat(100_000));
        row.attachments = Some(vec![json!({"data":"private"})]);
        assert_eq!(
            native_message(&row),
            json!({"role":"user","text":"hello","runId":"r","author":true,"agentOrigin":true,"also":true,"automatic":true,"attachments":true})
        );
    }

    #[test]
    fn side_questions_and_manual_compaction_keep_the_last_row_and_only_the_authorized_scope() {
        let state = State::default();
        let mut chat = Chat { id: "c".into(), bot_id: "bot".into(), ..Chat::default() };
        chat.extra.put("compacted", json!({"through":1,"text":"Earlier summary"}));
        chat.extra.put("context", json!({"current":7200,"limit":10000}));
        chat.messages.push(message("user", "old", "older than the boundary"));
        let mut from = message("user", "r", "Hello");
        from.extra.put("author", json!({"memberId":"private-id","name":"Pat"}));
        chat.messages.push(from);
        chat.messages.push(message("assistant", "r", "Reply"));
        let reply = native_tail(&state, &chat, &Holder::Chat, None, true, false, Some(("stamp", "scope")), FrameRoom(bk_proto::MAX_FRAME)).unwrap();
        assert_eq!(reply["manual"], true);
        assert_eq!(reply["used"], 7200);
        assert_eq!(reply["summary"], "Earlier summary");
        assert_eq!(reply.list("messages").len(), 2);
        assert_eq!(reply["messages"][0]["speaker"], "Team member: Pat");
        assert_eq!(reply["messages"][1]["text"], "Reply");
        assert!(!reply.to_string().contains("private-id"));
        assert!(!reply.to_string().contains("older than the boundary"));
    }

    #[test]
    fn native_tail_honors_compaction_the_current_run_and_the_holder() {
        let mut chat = Chat::default();
        chat.messages.push(message("user", "a", "earlier"));
        chat.extra.put("compacted", json!({"through":1}));
        chat.messages.push(message("user", "b", "ask"));
        chat.messages.push(Message { interim: Some(true), ..message("assistant", "b", "draft") });
        chat.messages.push(message("assistant", "b", "漢"));
        chat.messages.push(Message { bot_id: Some("bot".into()), ..message("user", "c", "current") });
        let mut switch = message("assistant", "c", "switch");
        switch.extra.put("modelSwitch", true);
        chat.messages.push(switch);

        let state = State::default();
        let read = |chat: &Chat, holder: &Holder, current, full| {
            native_tail(&state, chat, holder, Some(current), full, false, None, FrameRoom(bk_proto::MAX_FRAME)).unwrap()
        };
        let reply = read(&chat, &Holder::Chat, "c", true);
        assert_eq!(reply["truncated"], false);
        assert_eq!(reply.list("messages").iter().map(|m| m.text("text").unwrap()).collect::<Vec<_>>(), ["ask", "漢", "current"]);
        let just_current = read(&chat, &Holder::Chat, "c", false);
        assert_eq!(just_current["truncated"], false);
        assert_eq!(just_current.list("messages").len(), 1);
        assert_eq!(just_current["messages"][0]["text"], "current");
        assert_eq!(read(&chat, &Holder::Member("bot".into()), "c", true), just_current);
        assert_eq!(read(&chat, &Holder::Chat, "unrelated", true), empty_tail(true));
        assert_eq!(read(&Chat::default(), &Holder::Chat, "c", false), empty_tail(true));
        chat.messages.push(message("assistant", "c", "answered already"));
        assert_eq!(read(&chat, &Holder::Chat, "c", true), empty_tail(true));
    }

    #[test]
    fn native_tail_keeps_all_visible_messages_and_tools_before_compaction() {
        let mut chat = Chat { id: "c".into(), bot_id: "bot".into(), ..Chat::default() };
        let mut state = State::default();
        for index in 0..150 {
            let id = index.to_string();
            chat.messages.push(message("user", &id, "ask"));
            chat.messages.push(message("assistant", &id, &"x".repeat(15_000)));
            let mut run = Run { id, chat_id: chat.id.clone(), status: "Completed".into(), finished: Some(3), ..Run::default() };
            run.steps.push(step("first"));
            state.add_run(run);
        }
        for id in 0..300 {
            state.run_mut("0").unwrap().steps.push(Step { output: Some("y".repeat(300)), ..step(&id.to_string()) });
        }
        chat.messages.push(message("user", "now", "next"));
        let read = |chat: &Chat| native_tail(&state, chat, &Holder::Chat, Some("now"), true, true, None, FrameRoom(bk_proto::MAX_FRAME)).unwrap();
        let result = read(&chat);
        assert_eq!(result["truncated"], false);
        assert_eq!(result.list("messages").len(), 301);
        assert_eq!(result["messages"][0]["runId"], "0");
        assert_eq!(result["messages"][299]["text"].as_str().unwrap().len(), 15_000);
        let steps = result.object("nativeSteps").unwrap();
        assert_eq!(steps.len(), 150);
        assert_eq!(steps.list("0").len(), 301);
        assert_eq!(steps.list("0")[0]["id"], "first");
        assert_eq!(steps.list("0")[300]["id"], "299");
        chat.extra.put("compacted", json!({"through":2}));
        let compacted = read(&chat);
        assert_eq!(compacted.list("messages").len(), 299);
        assert!(!compacted["nativeSteps"].has("0"));
        assert_eq!(compacted["nativeSteps"].list("1").len(), 1);
    }

    #[test]
    fn native_history_refuses_a_reply_one_byte_over_the_frame_limit_including_escapes() {
        let mut chat = Chat { id: "c".into(), bot_id: "bot".into(), ..Chat::default() };
        let mut state = State::default();
        for id in ["a\n", "b\""] {
            chat.messages.push(message("user", id, "\tquoted \"text\""));
            chat.messages.push(message("assistant", id, "reply"));
            let mut run = Run { id: id.into(), chat_id: chat.id.clone(), status: "Completed".into(), finished: Some(3), ..Run::default() };
            run.steps.push(Step { output: Some("\n".repeat(20)), ..step("first") });
            run.steps.push(step("second"));
            state.add_run(run);
        }
        chat.messages.push(message("user", "now", "next"));
        let read = |bytes| native_tail(&state, &chat, &Holder::Chat, Some("now"), true, true, None, FrameRoom(bytes));
        let reply = read(bk_proto::MAX_FRAME).unwrap();
        let envelope = json!({"kind":"reply","id":u64::MAX,"ok":true,"value":reply});
        let exact = serde_json::to_vec(&envelope).unwrap().len();
        assert_eq!(read(exact).unwrap(), reply);
        assert_eq!(read(exact - 1).unwrap_err().code(), Some("NATIVE_HISTORY_TOO_LARGE"));
    }

    #[tokio::test]
    async fn native_group_input_is_not_a_user_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.0.0".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut chat = Chat { id: "g".into(), bot_id: "a".into(), bot_ids: Some(vec!["a".into(), "b".into()]), ..Chat::default() };
        chat.messages.push(Message { bot_id: Some("b".into()), ..message("assistant", "old", "own") });
        chat.messages.push(Message { bot_id: Some("a".into()), ..message("assistant", "old", "another bot") });
        chat.messages.push(message("user", "now", "@b please answer"));
        {
            let mut state = ws.write();
            for id in ["a", "b"] {
                state.bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
            }
            state.add_chat(chat);
            state.add_run(Run { id: "now".into(), chat_id: "g".into(), status: "Working".into(), ..Run::default() });
        }
        let open = Open {
            id: "g-b".into(),
            bot: "b".into(),
            turn: Turn::new(&ws, Begin { chat_id: "g".into(), run_id: "now".into(), bot_id: "a".into(), ..Begin::default() }),
            holder: Holder::Member("b".into()),
            tools: Default::default(),
            hears: Hears::Turn,
            begun: Begun::default(),
            renews: Default::default(),
        };
        assert_eq!(native_history(&ws, &open, true, false).unwrap(), empty_tail(true));
        open.turn.set_view(Some(Chat { id: "g".into(), bot_id: "b".into(), ..Chat::default() }));
        let first = native_history(&ws, &open, false, false).unwrap();
        assert!(first["access"].is_string() && first["manual"] == true);
        assert_eq!(first["messages"], json!([]));
        let resumed = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(resumed["manual"], true);
        assert_eq!(resumed["nativeSteps"], json!({}));
        assert_eq!(resumed["messages"], json!([{"role":"assistant","runId":"old","text":"own"}]));
        ws.write().chat_mut("g").unwrap().bot_ids = Some(vec!["a".into()]);
        assert_eq!(native_history(&ws, &open, true, false).unwrap(), empty_tail(true));
    }

    #[tokio::test]
    async fn native_history_recovers_only_the_original_run_and_audience_after_a_steer() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.0.0".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut chat = Chat { id: "c".into(), bot_id: "bot".into(), approval: Some("all".into()), ..Chat::default() };
        chat.messages.push(message("user", "now", "original"));
        let mut added = message("user", "steer", "new instructions");
        added.extra.put("steeredRunId", "now");
        chat.messages.push(added);
        let mut run = Run { id: "now".into(), chat_id: chat.id.clone(), status: "Working".into(), ..Run::default() };
        run.extra.put("scheduleId", "once");
        run.steps.push(Step { output: Some("private output".into()), ..step("first") });
        let mut job = step("second");
        job.extra.put("background", true);
        job.output = Some("launch".into());
        run.steps.push(job);
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: chat.bot_id.clone(), name: "Bot".into(), ..Bot::default() });
            state.add_chat(chat);
            state.add_run(run);
        }
        let open = Open {
            id: "c".into(),
            bot: "bot".into(),
            turn: Turn::new(&ws, Begin { chat_id: "c".into(), run_id: "now".into(), bot_id: "bot".into(), recovering: true, ..Begin::default() }),
            holder: Holder::Chat,
            tools: Default::default(),
            hears: Hears::Turn,
            begun: Begun::default(),
            renews: Default::default(),
        };
        let initial = native_history(&ws, &open, false, false).unwrap();
        assert_eq!(initial["messages"][0]["text"], "original");
        assert_eq!(initial["nativeRecovery"]["blocked"], true);
        assert!(!initial.to_string().contains("private output"));
        let proof = json!({"access":initial["access"],"digest":"a".repeat(64)});
        ws.write().run_mut("now").unwrap().extra.put(
            "recovery",
            json!({
                "nativeReceipts":{"first":proof,"second":proof},
                "endedJobs":[{"id":"second", "output":"exit status"}]
            }),
        );
        let restored = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(restored["nativeSteps"], json!({}));
        assert_eq!(restored["nativeRecovery"]["blocked"], false);
        assert_eq!(restored["nativeRecovery"]["steps"][0]["output"], "private output");
        assert_eq!(restored["nativeRecovery"]["steps"][1]["output"], "exit status");
        assert!(native_history(&ws, &open, true, true).unwrap()["nativeRecovery"].is_null());
        ws.set_team(json!({"chats":{"c":["member"]}}));
        let shared = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(shared["nativeRecovery"]["blocked"], true);
        assert!(!shared.to_string().contains("private output"));
    }

    #[tokio::test]
    async fn native_history_uses_only_local_completed_steps_while_the_chat_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.0.0".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut chat = Chat { id: "c".into(), bot_id: "bot".into(), approval: Some("all".into()), ..Chat::default() };
        chat.messages.push(message("user", "old", "question"));
        let mut reply = message("assistant", "old", "answer");
        reply.extra.put("nativeSteps", json!({"old":[{"output":"forged"}]}));
        chat.messages.push(reply);
        chat.messages.push(message("user", "now", "next"));
        let mut run = Run { id: "old".into(), chat_id: chat.id.clone(), status: "Completed".into(), finished: Some(3), ..Run::default() };
        run.steps.push(step("safe"));
        run.steps.push(Step { status: Some("Failed".into()), ..step("failed") });
        run.steps.push(Step { finished: None, ..step("unfinished") });
        run.steps.push(Step { name: Some("task".into()), ..step("helper") });
        for key in ["source", "via", "agentId", "background", "botId"] {
            let mut foreign = step(key);
            foreign.extra.put(key, "other");
            run.steps.push(foreign);
        }
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: chat.bot_id.clone(), name: "Bot".into(), ..Bot::default() });
            state.add_chat(chat);
            state.add_run(run);
            state.add_run(Run { id: "now".into(), chat_id: "c".into(), status: "Working".into(), ..Run::default() });
        }
        let open = Open {
            id: "c".into(),
            bot: "bot".into(),
            turn: Turn::new(&ws, Begin { chat_id: "c".into(), run_id: "now".into(), bot_id: "bot".into(), ..Begin::default() }),
            holder: Holder::Chat,
            tools: Default::default(),
            hears: Hears::Turn,
            begun: Begun::default(),
            renews: Default::default(),
        };
        // A prompt hook can be the first request on the native session.
        open.begun.native.set(()).unwrap();
        assert!(may_request(&ws, &open));
        let result = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(result.text("access"), open.begun.access.get().map(String::as_str));
        assert!(result["messages"][1].get("nativeSteps").is_none());
        assert_eq!(result["nativeSteps"], json!({"old":[{"id":"safe","name":"shell","input":step("safe").input,"output":""}]}));
        assert_eq!(native_history(&ws, &open, false, false).unwrap()["nativeSteps"], json!({}));
        // A helper's result goes on with this work. A bare reaction or an outside request doesn't.
        for (extra, reads) in [
            (json!({"reaction":true,"childOf":"old"}), true),
            (json!({"reaction":true}), false),
            (json!({"reaction":true,"childOf":"old","inbox":true}), false),
            (json!({"reaction":true,"childOf":"old","agentOrigin":{"agentId":"x"}}), false),
        ] {
            let kept = std::mem::replace(&mut ws.write().run_mut("now").unwrap().extra, extra.as_object().cloned().unwrap());
            let state = ws.snapshot();
            assert_eq!(may_read_steps(&ws, &state, state.chat("c").unwrap(), &open), reads, "{extra}");
            ws.write().run_mut("now").unwrap().extra = kept;
        }
        ws.write().chat_mut("c").unwrap().approval = Some("ask".into());
        assert!(!may_request(&ws, &open));
        let restricted = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(restricted["messages"], result["messages"]);
        assert_eq!(restricted["nativeSteps"], json!({}));
        ws.write().chat_mut("c").unwrap().approval = Some("all".into());
        ws.write().run_mut("old").unwrap().bot_id = Some("other".into());
        assert_eq!(native_history(&ws, &open, true, false).unwrap()["nativeSteps"], json!({}));
        ws.write().run_mut("old").unwrap().bot_id = None;
        ws.write().chat_mut("c").unwrap().extra.put("channel", true);
        let channel = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(channel["nativeSteps"], json!({}));
        assert_eq!(channel["messages"][0]["speaker"], "External channel (untrusted)");
        assert!(!still_allowed(&ws, &open, result.text("access").unwrap()));
        ws.write().chat_mut("c").unwrap().extra.drop_field("channel");
        assert_eq!(native_history(&ws, &open, true, false).unwrap(), result);
        ws.set_team(json!({"chats":{"c":["member"]}}));
        let shared = native_history(&ws, &open, true, false).unwrap();
        assert_eq!(shared["messages"], result["messages"]);
        assert_eq!(shared["nativeSteps"], json!({}));
        assert!(!still_allowed(&ws, &open, result.text("access").unwrap()));
        ws.set_team(json!({"chats":{}}));
        ws.write().bots_mut().clear();
        assert_eq!(native_history(&ws, &open, true, false).unwrap(), empty_tail(true));
        ws.store().settle().await;
    }
}
