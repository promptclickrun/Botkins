//! What the harness asks of the workspace and tells it (the contract of `bk_proto::session`).
//!
//! A session never sees a socket: it holds a [`Workspace`]. [`PeerWorkspace`] is one over a
//! `bk_ipc::Peer`; [`testing::Scripted`] answers from a script, so tests drive the harness without a
//! process. The tells of one session reach the workspace in the order they were made: they go
//! through one queue, read by one task.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use bk_ipc::Peer;
use bk_proto::session::{CompletionCheck, Told, ToolAnswer, ask, tell};
use serde_json::{Value, json};
use tokio::sync::{Notify, oneshot};
use tokio_util::sync::CancellationToken;

use crate::failure::{Failure, Outcome};

/// One workspace snapshot. Steps never come from fields on a chat message.
/// They are only candidates until the harness verifies its own completed request.
#[derive(Default)]
pub struct NativeHistory {
    pub messages: Vec<Value>,
    pub truncated: bool,
    /// The workspace includes the last row for compaction and side questions.
    pub manual: bool,
    /// The workspace's own previous compaction summary, when it has one.
    pub summary: Option<String>,
    pub used: Option<u64>,
    /// Opaque authorization stamp. Never shown to the model.
    pub access: Option<String>,
    /// Stable audience and policy scope for saved summaries. Contains no member names.
    pub audience: Option<String>,
    pub steps: serde_json::Map<String, Value>,
    /// Unverified candidates from the active run only. Never part of historical chat replay.
    pub recovery: Value,
}

impl NativeHistory {
    fn from_reply(mut reply: Value) -> Outcome<Self> {
        // Old chats on the current workspace are supported. An older workspace
        // returning an unscoped array cannot attest to membership or policy.
        if reply["truncated"] != true && reply["access"].as_str().is_none_or(str::is_empty) {
            return Err(Failure::new("Could not verify access to conversation history."));
        }
        let Some(Value::Array(messages)) = reply.get_mut("messages").map(Value::take) else {
            return Err(Failure::new("Could not read conversation history."));
        };
        let steps = match reply["nativeSteps"].take() {
            Value::Object(map) => map,
            _ => Default::default(),
        };
        Ok(Self {
            messages,
            truncated: reply["truncated"] == true,
            manual: reply["manual"] == true,
            summary: reply["summary"].as_str().map(str::to_owned),
            used: reply["used"].as_u64(),
            access: reply["access"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
            audience: reply["audience"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
            steps,
            recovery: reply["nativeRecovery"].take(),
        })
    }
}

/// The workspace, as a session sees it.
#[async_trait]
pub trait Workspace: Send + Sync + 'static {
    /// The engine called a Botkins tool (`tool.call`).
    #[allow(clippy::too_many_arguments)]
    async fn tool(
        &self,
        session: &str,
        turn: Option<&str>,
        call_id: &str,
        name: &str,
        args: &Value,
        cancel: &CancellationToken,
        revision: Option<u64>,
    ) -> Outcome<ToolAnswer>;
    /// A call whose start was told is about to act (`call.started`). It fails when nobody is there who would know of it.
    async fn started(&self, _session: &str, _turn: &str, _call_id: &str, _name: &str, _cancel: &CancellationToken) -> Outcome<()> {
        Ok(())
    }
    /// A permission (`ask.permission`). Answers `{ allow, interactive? }`.
    async fn permission(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value>;
    /// A question (`ask.question`). Answers `{ answer, wasFreeform, answers? }`.
    async fn question(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value>;
    /// A server's form (`ask.form`). Answers `{ action, content? }`.
    async fn form(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value>;
    /// Runs one of the spec's hooks (`hook.run`). Answers what it gives, or null.
    async fn hook(&self, session: &str, turn: &str, hook: &str, input: &Value, cancel: &CancellationToken) -> Outcome<Value>;
    /// A sign-in for a remote MCP server (`mcp.auth`): `{ accessToken, tokenType?, expiresIn? }` or null.
    async fn mcp_auth(&self, session: &str, request: &Value) -> Outcome<Value>;
    async fn mcp_auth_for_turn(&self, session: &str, _turn: &str, request: &Value, _cancel: &CancellationToken) -> Outcome<Value> {
        self.mcp_auth(session, request).await
    }
    /// The chat's messages (`session.history`).
    async fn history(&self, session: &str) -> Outcome<Vec<Value>>;
    async fn native_history(&self, session: &str, _resumed: bool, _cancel: &CancellationToken) -> Outcome<NativeHistory> {
        Ok(NativeHistory { messages: self.history(session).await?, ..NativeHistory::default() })
    }
    async fn native_history_for_turn(&self, session: &str, _turn: &str, resumed: bool, cancel: &CancellationToken) -> Outcome<NativeHistory> {
        self.native_history(session, resumed, cancel).await
    }
    async fn native_history_for_side(&self, session: &str, cancel: &CancellationToken) -> Outcome<NativeHistory> {
        let mut snapshot = self.native_history(session, true, cancel).await?;
        snapshot.manual = true;
        Ok(snapshot)
    }
    async fn validate_native(&self, _session: &str, access: Option<&str>, _cancel: &CancellationToken) -> Outcome<()> {
        if access.is_some() {
            return Err(Failure::new("The workspace cannot verify access to this conversation."));
        }
        Ok(())
    }
    /// Legacy workspaces never approve a deterministic answer.
    async fn check_completion(&self, session: &str, access: &str, _check: &CompletionCheck, cancel: &CancellationToken) -> Outcome<Option<String>> {
        self.validate_native(session, Some(access), cancel).await?;
        Ok(None)
    }
    /// A delivered steer and its queue removal must survive a crash before the next generation.
    async fn confirm_native_steer(&self, session: &str, access: &str, cancel: &CancellationToken) -> Outcome<()> {
        self.validate_native(session, Some(access), cancel).await
    }
    /// Whether the turn's plugins may still run (`plugins.allowed`).
    async fn plugins_allowed(&self, session: &str) -> bool;
    /// One MCP server's tools for the `/` menu (`ask::MCP_TOOLS`), or None when it can't be listed.
    async fn mcp_tools(&self, _session: &str, _server: &str, _config: &Value) -> Option<Vec<Value>> {
        None
    }

    /// Something happened in a session (`session.event`).
    fn event(&self, told: Told);
    /// Whether a message can be added to the turn now (`session.steerable`).
    fn steerable(&self, session: &str, turn: &str, steerable: bool);
    /// A quiet turn was looked after (`session.liveCheck`).
    fn live_check(&self, session: &str, turn: &str, status: &str, started_at: i64);
    /// What keeping an idle session's cache warm used (`session.cacheWarm`).
    fn cache_warm(&self, session: &str, usage: &Value);
    /// The harness's status, a plan or its models changed (`harness.changed`).
    fn changed(&self, what: &str);
    /// A notice about what a request will cost (`plans.billing`). It goes through the same queue as the
    /// events, so it always arrives before the usage of the request it is about.
    fn billing(&self, notice: &Value);
    /// A write the harness process made failed because of the disk (`harness.disk`).
    fn disk_problem(&self, problem: &Value);
    /// The keys made for this run, all of them (`harness.secrets`): told before a session can use one.
    fn run_secrets(&self, values: &[String]);

    /// Waits while too much waits to be told: whoever reads the engine's events awaits this before it
    /// reads the next one, so a workspace that reads slowly slows the engine down. Returns at once
    /// when the connection is gone.
    async fn ready(&self) {}
    /// Waits until everything told before this call has been handed to the connection, in order. A
    /// connection that ends ends the wait.
    async fn fence(&self) {}
}

/// Where the gateway tells a billing notice, and a run a disk it couldn't write to, bound to the
/// workspace once the host has one. Both are made before the host, so they are given this handle and
/// the host fills it.
#[derive(Clone, Default)]
pub struct Billing(Arc<std::sync::Mutex<Option<Arc<dyn Workspace>>>>);

impl Billing {
    pub(crate) fn bind(&self, workspace: Arc<dyn Workspace>) {
        *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(workspace);
    }

    /// Tells the workspace. A notice before the host exists has no one to tell.
    pub fn tell(&self, notice: &Value) {
        let workspace = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if let Some(workspace) = workspace {
            workspace.billing(notice);
        }
    }

    /// Tells the workspace of a disk problem, on the same terms.
    pub fn disk_problem(&self, problem: &Value) {
        let workspace = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if let Some(workspace) = workspace {
            workspace.disk_problem(problem);
        }
    }
}

impl std::fmt::Debug for Billing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Billing")
    }
}

/// How much may wait to be sent to the workspace before the engine's events stop being read.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Bytes of JSON.
    pub bytes: usize,
    /// Tells.
    pub count: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { bytes: 8 * 1024 * 1024, count: 8192 }
    }
}

/// One tell on its way: the method and its params, or a fence.
struct Tell {
    method: &'static str,
    params: Value,
    bytes: usize,
    fence: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
struct Waiting {
    items: VecDeque<Tell>,
    bytes: usize,
    closed: bool,
}

#[derive(Default)]
struct Tells {
    waiting: Mutex<Waiting>,
    /// Something was added.
    added: Notify,
    /// Something was sent, or the connection ended.
    room: Notify,
}

impl Tells {
    fn lock(&self) -> std::sync::MutexGuard<'_, Waiting> {
        self.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// What a delta event adds to the one before it: its text field, and the rest of its data that has
/// to be the same for the two to be one.
fn delta_text(tell: &Tell) -> Option<(&'static str, String)> {
    if tell.method != tell::EVENT {
        return None;
    }
    let kind = tell.params.get("type")?.as_str()?;
    let field = match kind {
        "assistant.message_delta" | "assistant.reasoning_delta" => "deltaContent",
        "tool.shell_output" => "text",
        _ => return None,
    };
    // An event with an id of its own is one the workspace tells apart.
    if tell.params.get("id").is_some_and(|id| !id.is_null()) {
        return None;
    }
    let text = tell.params.pointer(&format!("/data/{field}"))?.as_str()?.to_owned();
    Some((field, text))
}

/// Whether two tells are neighbouring pieces of one stream: the same kind of event of the same
/// session, turn and agent, about the same reasoning or tool call.
fn same_stream(left: &Tell, right: &Tell, field: &str) -> bool {
    let key = |tell: &Tell, name: &str| tell.params.get(name).cloned().unwrap_or(Value::Null);
    let mut left_data = left.params.get("data").cloned().unwrap_or(Value::Null);
    let mut right_data = right.params.get("data").cloned().unwrap_or(Value::Null);
    for data in [&mut left_data, &mut right_data] {
        if let Some(fields) = data.as_object_mut() {
            fields.shift_remove(field);
        }
    }
    ["sessionId", "turn", "type", "agentId"].iter().all(|name| key(left, name) == key(right, name)) && left_data == right_data
}

/// Joins `next` onto `last`'s text when they are neighbouring pieces of one stream.
fn merge(last: &mut Tell, next: &Tell) -> bool {
    let (Some((field, first)), Some((_, second))) = (delta_text(last), delta_text(next)) else { return false };
    if !same_stream(last, next, field) {
        return false;
    }
    let joined = format!("{first}{second}");
    if let Some(slot) = last.params.pointer_mut(&format!("/data/{field}")) {
        *slot = Value::String(joined);
    }
    last.bytes = last.params.to_string().len();
    true
}

/// A workspace over the connection to the host.
///
/// The tells go through one queue, read by one task, so what a session tells arrives in the order it
/// was told. The queue is bounded by bytes and by count. When it is full, neighbouring pieces of one
/// stream of text that still wait are joined into one (nothing is lost); every other tell waits for
/// its turn, and whoever produces tells awaits [`Workspace::ready`], so a slow workspace slows the
/// engine's event reader and nothing grows without a limit.
pub struct PeerWorkspace {
    peer: Peer,
    tells: Arc<Tells>,
    limits: Limits,
}

impl PeerWorkspace {
    /// Starts the task that sends the tells in order.
    pub fn new(peer: Peer) -> Arc<Self> {
        Self::with_limits(peer, Limits::default())
    }

    /// The same with other limits.
    pub fn with_limits(peer: Peer, limits: Limits) -> Arc<Self> {
        let tells = Arc::new(Tells::default());
        let (queue, sender) = (tells.clone(), peer.clone());
        tokio::spawn(async move {
            loop {
                let next = {
                    let mut waiting = queue.lock();
                    let next = waiting.items.pop_front();
                    if let Some(tell) = &next {
                        waiting.bytes = waiting.bytes.saturating_sub(tell.bytes);
                    }
                    next
                };
                let Some(tell) = next else {
                    // Added between the look and the wait is told by the permit `notify_one` leaves.
                    tokio::select! {
                        _ = queue.added.notified() => continue,
                        _ = sender.closed() => break,
                    }
                };
                queue.room.notify_waiters();
                match tell.fence {
                    Some(fence) => {
                        let _ = fence.send(());
                    }
                    None => {
                        if sender.event(tell.method, &tell.params).await.is_err() && sender.is_closed() {
                            break;
                        }
                    }
                }
            }
            // Nobody is left to tell: whoever waits is let go, and what waits is dropped with its fences.
            let mut waiting = queue.lock();
            waiting.closed = true;
            waiting.items.clear();
            waiting.bytes = 0;
            drop(waiting);
            queue.room.notify_waiters();
        });
        Arc::new(Self { peer, tells, limits })
    }

    /// Bytes of JSON that wait to be sent now.
    pub fn waiting_bytes(&self) -> usize {
        self.tells.lock().bytes
    }

    fn full(&self, waiting: &Waiting) -> bool {
        waiting.bytes >= self.limits.bytes || waiting.items.len() >= self.limits.count
    }

    fn tell(&self, method: &'static str, params: Value) {
        let bytes = params.to_string().len();
        let tell = Tell { method, params, bytes, fence: None };
        let mut waiting = self.tells.lock();
        if waiting.closed {
            // The connection is gone: nobody is left to tell.
            return;
        }
        if self.full(&waiting) {
            let before = waiting.items.back().map_or(0, |last| last.bytes);
            if let Some(last) = waiting.items.back_mut()
                && merge(last, &tell)
            {
                let after = last.bytes;
                waiting.bytes = waiting.bytes - before + after;
                drop(waiting);
                self.tells.added.notify_one();
                return;
            }
            Self::squeeze(&mut waiting);
        }
        waiting.bytes += tell.bytes;
        waiting.items.push_back(tell);
        drop(waiting);
        self.tells.added.notify_one();
    }

    /// Joins every neighbouring pieces of one stream that wait, from the front.
    fn squeeze(waiting: &mut Waiting) {
        let mut joined: VecDeque<Tell> = VecDeque::with_capacity(waiting.items.len());
        for tell in waiting.items.drain(..) {
            if tell.fence.is_none()
                && let Some(last) = joined.back_mut()
                && last.fence.is_none()
                && merge(last, &tell)
            {
                continue;
            }
            joined.push_back(tell);
        }
        waiting.bytes = joined.iter().map(|tell| tell.bytes).sum();
        waiting.items = joined;
    }

    async fn ask(&self, method: &str, params: Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.peer.request_cancellable::<_, Value>(method, &params, cancel).await.map_err(|error| {
            let mut failure = Failure::new(error.message);
            failure.code = error.code;
            failure.data = error.data;
            failure
        })
    }
}

#[async_trait]
impl Workspace for PeerWorkspace {
    #[allow(clippy::too_many_arguments)]
    async fn tool(
        &self,
        session: &str,
        turn: Option<&str>,
        call_id: &str,
        name: &str,
        args: &Value,
        cancel: &CancellationToken,
        revision: Option<u64>,
    ) -> Outcome<ToolAnswer> {
        let mut params = json!({ "sessionId": session, "callId": call_id, "name": name, "args": args });
        if let Some(turn) = turn {
            params["turn"] = turn.into();
        }
        if let Some(revision) = revision {
            params["instructionRevision"] = revision.into();
        }
        let answer = self.ask(ask::TOOL, params, cancel).await?;
        serde_json::from_value(answer).map_err(|error| Failure::new(format!("The workspace answered a tool call with something unreadable: {error}")))
    }

    async fn started(&self, session: &str, turn: &str, call_id: &str, name: &str, cancel: &CancellationToken) -> Outcome<()> {
        self.ask(ask::STARTED, json!({ "sessionId": session, "turn": turn, "callId": call_id, "name": name }), cancel).await.map(drop)
    }

    async fn permission(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.ask(ask::PERMISSION, json!({ "sessionId": session, "turn": turn, "request": request }), cancel).await
    }

    async fn question(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.ask(ask::QUESTION, json!({ "sessionId": session, "turn": turn, "request": request }), cancel).await
    }

    async fn form(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.ask(ask::FORM, json!({ "sessionId": session, "turn": turn, "request": request }), cancel).await
    }

    async fn hook(&self, session: &str, turn: &str, hook: &str, input: &Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.ask(ask::HOOK, json!({ "sessionId": session, "turn": turn, "hook": hook, "input": input }), cancel).await
    }

    async fn mcp_auth(&self, session: &str, request: &Value) -> Outcome<Value> {
        self.ask(ask::MCP_AUTH, json!({ "sessionId": session, "request": request }), &CancellationToken::new()).await
    }

    async fn mcp_auth_for_turn(&self, session: &str, turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
        self.ask(ask::MCP_AUTH, json!({"sessionId":session,"turn":turn,"request":request}), cancel).await
    }

    async fn native_history_for_turn(&self, session: &str, turn: &str, resumed: bool, cancel: &CancellationToken) -> Outcome<NativeHistory> {
        let params = json!({"sessionId":session, "turn":turn,"nativeHistory":resumed});
        NativeHistory::from_reply(self.ask(ask::HISTORY, params, cancel).await?)
    }

    async fn native_history(&self, session: &str, resumed: bool, cancel: &CancellationToken) -> Outcome<NativeHistory> {
        let params = json!({"sessionId": session, "nativeHistory": resumed});
        NativeHistory::from_reply(self.ask(ask::HISTORY, params, cancel).await?)
    }

    async fn native_history_for_side(&self, session: &str, cancel: &CancellationToken) -> Outcome<NativeHistory> {
        let params = json!({"sessionId":session,"nativeHistory":true,"manual":true});
        let history = NativeHistory::from_reply(self.ask(ask::HISTORY, params, cancel).await?)?;
        if !history.manual || history.truncated {
            return Err(Failure::new("Could not verify the side question's conversation history."));
        }
        Ok(history)
    }

    async fn validate_native(&self, session: &str, access: Option<&str>, cancel: &CancellationToken) -> Outcome<()> {
        let Some(access) = access else { return Ok(()) };
        let answer = self.ask(ask::NATIVE_ACCESS, json!({"sessionId": session, "access": access}), cancel).await?;
        if answer != true {
            return Err(Failure::new("Access to this conversation changed. Please try again."));
        }
        Ok(())
    }

    async fn check_completion(&self, session: &str, access: &str, check: &CompletionCheck, cancel: &CancellationToken) -> Outcome<Option<String>> {
        self.fence().await;
        let reply = self.ask(ask::NATIVE_ACCESS, json!({"sessionId":session,"access":access,"completion":check}), cancel).await?;
        if reply == true {
            return Ok(None);
        }
        if reply["allowed"] != true {
            return Err(Failure::new("Access to this conversation changed. Please try again."));
        }
        Ok(reply["answer"].as_str().filter(|text| !text.is_empty() && text.len() <= 256).map(str::to_owned))
    }

    async fn confirm_native_steer(&self, session: &str, access: &str, cancel: &CancellationToken) -> Outcome<()> {
        self.fence().await;
        let answer = self.ask(ask::NATIVE_ACCESS, json!({"sessionId":session,"access":access,"steered":true}), cancel).await?;
        if answer != true {
            return Err(Failure::new("The workspace could not confirm the added message."));
        }
        Ok(())
    }

    async fn history(&self, session: &str) -> Outcome<Vec<Value>> {
        let answer = self.ask(ask::HISTORY, json!({ "sessionId": session }), &CancellationToken::new()).await?;
        Ok(match answer {
            Value::Array(messages) => messages,
            other => other.get("messages").and_then(Value::as_array).cloned().unwrap_or_default(),
        })
    }

    async fn mcp_tools(&self, session: &str, server: &str, config: &Value) -> Option<Vec<Value>> {
        let params = json!({ "sessionId": session, "server": server, "config": config });
        // A workspace that lacks the call, or a server that can't be listed, leaves the menu with the tools already seen.
        match self.ask(ask::MCP_TOOLS, params, &CancellationToken::new()).await {
            Ok(Value::Array(tools)) => Some(tools),
            _ => None,
        }
    }

    async fn plugins_allowed(&self, session: &str) -> bool {
        self.ask(ask::PLUGINS_ALLOWED, json!({ "sessionId": session }), &CancellationToken::new()).await.is_ok_and(|answer| answer.as_bool() == Some(true))
    }

    fn event(&self, told: Told) {
        self.tell(tell::EVENT, serde_json::to_value(told).unwrap_or(Value::Null));
    }

    fn steerable(&self, session: &str, turn: &str, steerable: bool) {
        self.tell(tell::STEERABLE, json!({ "sessionId": session, "turn": turn, "steerable": steerable }));
    }

    fn live_check(&self, session: &str, turn: &str, status: &str, started_at: i64) {
        self.tell(tell::LIVE_CHECK, json!({ "sessionId": session, "turn": turn, "status": status, "startedAt": started_at }));
    }

    fn cache_warm(&self, session: &str, usage: &Value) {
        self.tell(tell::CACHE_WARM, json!({ "sessionId": session, "usage": usage }));
    }

    fn changed(&self, what: &str) {
        self.tell(tell::CHANGED, json!({ "what": what }));
    }

    fn billing(&self, notice: &Value) {
        self.tell(tell::BILLING, notice.clone());
    }

    fn disk_problem(&self, problem: &Value) {
        self.tell(tell::DISK, problem.clone());
    }

    fn run_secrets(&self, values: &[String]) {
        self.tell(tell::SECRETS, json!({ "values": values }));
    }

    async fn ready(&self) {
        loop {
            // Asked for before the look, so what is sent in between is not missed.
            let freed = self.tells.room.notified();
            tokio::pin!(freed);
            freed.as_mut().enable();
            if !self.full(&self.tells.lock()) || self.peer.is_closed() {
                return;
            }
            tokio::select! {
                _ = freed => {}
                _ = self.peer.closed() => return,
            }
        }
    }

    async fn fence(&self) {
        let (marker, reached) = oneshot::channel();
        {
            let mut waiting = self.tells.lock();
            if waiting.closed {
                return;
            }
            waiting.items.push_back(Tell { method: "", params: Value::Null, bytes: 0, fence: Some(marker) });
        }
        self.tells.added.notify_one();
        tokio::select! {
            _ = reached => {}
            _ = self.peer.closed() => {}
        }
    }
}

/// Doubles for tests.
pub mod testing {
    use std::collections::VecDeque;

    use super::*;

    /// Everything a [`Scripted`] workspace was told or asked.
    #[derive(Clone, Debug)]
    pub enum Seen {
        Event(Told),
        Steerable(String, bool),
        LiveCheck(String),
        CacheWarm(Value),
        Changed(String),
        /// A call that is about to act.
        Started {
            call: String,
            name: String,
        },
        Tool {
            name: String,
            args: Value,
        },
        Permission(Value),
        Question(Value),
        Form(Value),
        Hook {
            hook: String,
            input: Value,
        },
        McpAuth(Value),
        Billing(Value),
        Secrets(Vec<String>),
    }

    type Answer<T> = Box<dyn Fn(&Value) -> T + Send + Sync>;

    /// A workspace that answers from functions and keeps what it saw.
    pub struct Scripted {
        pub seen: Mutex<Vec<Seen>>,
        pub on_tool: Mutex<Option<Answer<ToolAnswer>>>,
        pub delay_tool: Mutex<Option<Answer<std::time::Duration>>>,
        pub on_completion: Mutex<Option<Answer<Option<String>>>>,
        pub on_permission: Mutex<Option<Answer<Value>>>,
        pub on_question: Mutex<Option<Answer<Value>>>,
        pub on_hook: Mutex<Option<Answer<Value>>>,
        pub on_mcp_auth: Mutex<Option<Answer<Value>>>,
        pub history: Mutex<Vec<Value>>,
        /// Candidate historical tool pairs. The production turn still checks each receipt.
        pub native_steps: Mutex<serde_json::Map<String, Value>>,
        /// A scripted authorization stamp. Changing it withdraws a prior snapshot.
        pub native_access: Mutex<Option<String>>,
        /// Questions and permissions wait for this when it is set, so a test can steer or stop first.
        pub hold: Mutex<Option<CancellationToken>>,
        /// What a call that is about to act waits for: its start being saved.
        pub hold_started: Mutex<Option<CancellationToken>>,
        /// Nobody is there to know of a call.
        pub gone: Mutex<bool>,
        pub plugins: Mutex<bool>,
        pub queue: Mutex<VecDeque<Value>>,
        /// What each MCP server lists (`mcp_tools`); a server not in it can't be listed.
        pub server_tools: Mutex<std::collections::HashMap<String, Vec<Value>>>,
    }

    impl Default for Scripted {
        fn default() -> Self {
            Self {
                seen: Mutex::default(),
                on_tool: Mutex::default(),
                delay_tool: Mutex::default(),
                on_completion: Mutex::default(),
                on_permission: Mutex::default(),
                on_question: Mutex::default(),
                on_hook: Mutex::default(),
                on_mcp_auth: Mutex::default(),
                history: Mutex::default(),
                native_steps: Mutex::default(),
                native_access: Mutex::default(),
                hold: Mutex::default(),
                hold_started: Mutex::default(),
                gone: Mutex::default(),
                plugins: Mutex::new(true),
                queue: Mutex::default(),
                server_tools: Mutex::default(),
            }
        }
    }

    fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    impl Scripted {
        pub fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn note(&self, seen: Seen) {
            lock(&self.seen).push(seen);
        }

        /// What was seen so far.
        pub fn log(&self) -> Vec<Seen> {
            lock(&self.seen).clone()
        }

        /// The events of one kind, in order.
        pub fn events(&self, kind: &str) -> Vec<Told> {
            self.log().into_iter().filter_map(|seen| if let Seen::Event(told) = seen { Some(told) } else { None }).filter(|told| told.kind == kind).collect()
        }

        /// Every event's kind, in order.
        pub fn kinds(&self) -> Vec<String> {
            self.log().into_iter().filter_map(|seen| if let Seen::Event(told) = seen { Some(told.kind) } else { None }).collect()
        }

        async fn waiting(&self, cancel: &CancellationToken) -> Outcome<()> {
            let hold = lock(&self.hold).clone();
            if let Some(hold) = hold {
                tokio::select! {
                    _ = hold.cancelled() => {}
                    _ = cancel.cancelled() => return Err(Failure::coded("CANCELLED", "cancelled")),
                }
            }
            Ok(())
        }
    }

    #[async_trait]
    impl Workspace for Scripted {
        #[allow(clippy::too_many_arguments)]
        async fn tool(
            &self,
            _session: &str,
            _turn: Option<&str>,
            _call_id: &str,
            name: &str,
            args: &Value,
            cancel: &CancellationToken,
            _revision: Option<u64>,
        ) -> Outcome<ToolAnswer> {
            self.note(Seen::Tool { name: name.to_owned(), args: args.clone() });
            self.waiting(cancel).await?;
            let delay = lock(&self.delay_tool).as_ref().map(|delay| delay(args));
            if let Some(duration) = delay {
                tokio::select! {
                    ()=tokio::time::sleep(duration)=>{},
                    ()=cancel.cancelled()=>return Err(Failure::coded("CANCELLED","cancelled")),
                }
            }
            let answer = lock(&self.on_tool).as_ref().map(|answer| answer(args));
            Ok(answer.unwrap_or_else(|| ToolAnswer { content: vec![json!({ "type": "text", "text": "ok" })], is_error: false }))
        }

        async fn started(&self, _session: &str, _turn: &str, call_id: &str, name: &str, cancel: &CancellationToken) -> Outcome<()> {
            self.note(Seen::Started { call: call_id.to_owned(), name: name.to_owned() });
            let hold = lock(&self.hold_started).clone();
            match hold {
                Some(hold) => tokio::select! {
                    _ = hold.cancelled() => Ok(()),
                    _ = cancel.cancelled() => Err(Failure::coded("CANCELLED", "cancelled")),
                },
                None if *lock(&self.gone) => Err(Failure::coded("DISCONNECTED", "The workspace is gone.")),
                None => Ok(()),
            }
        }

        async fn permission(&self, _session: &str, _turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
            self.note(Seen::Permission(request.clone()));
            self.waiting(cancel).await?;
            let answer = lock(&self.on_permission).as_ref().map(|answer| answer(request));
            Ok(answer.unwrap_or_else(|| json!({ "allow": true })))
        }

        async fn question(&self, _session: &str, _turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
            self.note(Seen::Question(request.clone()));
            self.waiting(cancel).await?;
            let answer = lock(&self.on_question).as_ref().map(|answer| answer(request));
            Ok(answer.unwrap_or_else(|| json!({ "answer": "yes", "wasFreeform": true })))
        }

        async fn form(&self, _session: &str, _turn: &str, request: &Value, cancel: &CancellationToken) -> Outcome<Value> {
            self.note(Seen::Form(request.clone()));
            self.waiting(cancel).await?;
            Ok(json!({ "action": "cancel" }))
        }

        async fn hook(&self, _session: &str, _turn: &str, hook: &str, input: &Value, _cancel: &CancellationToken) -> Outcome<Value> {
            self.note(Seen::Hook { hook: hook.to_owned(), input: input.clone() });
            let answer = lock(&self.on_hook).as_ref().map(|answer| answer(&json!({ "hook": hook, "input": input })));
            Ok(answer.unwrap_or(Value::Null))
        }

        async fn mcp_auth(&self, _session: &str, request: &Value) -> Outcome<Value> {
            self.note(Seen::McpAuth(request.clone()));
            Ok(lock(&self.on_mcp_auth).as_ref().map_or(Value::Null, |answer| answer(request)))
        }

        async fn native_history(&self, session: &str, _resumed: bool, _cancel: &CancellationToken) -> Outcome<NativeHistory> {
            let messages = self.history(session).await?;
            let access = lock(&self.native_access).clone();
            Ok(NativeHistory { messages, steps: lock(&self.native_steps).clone(), audience: access.clone(), access, ..NativeHistory::default() })
        }

        async fn validate_native(&self, _session: &str, access: Option<&str>, _cancel: &CancellationToken) -> Outcome<()> {
            if lock(&self.native_access).as_deref() != access {
                return Err(Failure::new("Access to this conversation changed."));
            }
            Ok(())
        }

        async fn check_completion(&self, session: &str, access: &str, check: &CompletionCheck, cancel: &CancellationToken) -> Outcome<Option<String>> {
            self.validate_native(session, Some(access), cancel).await?;
            Ok(lock(&self.on_completion).as_ref().and_then(|answer| answer(&json!(check))))
        }

        async fn history(&self, _session: &str) -> Outcome<Vec<Value>> {
            Ok(lock(&self.history).clone())
        }

        async fn mcp_tools(&self, _session: &str, server: &str, _config: &Value) -> Option<Vec<Value>> {
            lock(&self.server_tools).get(server).cloned()
        }

        async fn plugins_allowed(&self, _session: &str) -> bool {
            *lock(&self.plugins)
        }

        fn event(&self, told: Told) {
            self.note(Seen::Event(told));
        }

        fn steerable(&self, _session: &str, turn: &str, steerable: bool) {
            self.note(Seen::Steerable(turn.to_owned(), steerable));
        }

        fn live_check(&self, _session: &str, turn: &str, _status: &str, _started_at: i64) {
            self.note(Seen::LiveCheck(turn.to_owned()));
        }

        fn cache_warm(&self, _session: &str, usage: &Value) {
            self.note(Seen::CacheWarm(usage.clone()));
        }

        fn changed(&self, what: &str) {
            self.note(Seen::Changed(what.to_owned()));
        }

        fn disk_problem(&self, _problem: &Value) {}

        fn run_secrets(&self, values: &[String]) {
            self.note(Seen::Secrets(values.to_vec()));
        }

        fn billing(&self, notice: &Value) {
            self.note(Seen::Billing(notice.clone()));
        }
    }
}
