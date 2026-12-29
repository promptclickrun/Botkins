//! One turn of a session, and what the engine's events do to it.
//!
//! Follows `received` of `providers/opencode/index.mjs` and the Botkins session's additions in
//! `providers/botkins/default/index.mjs`: steering and its early deliveries, background commands, goals
//! and the order of what a person sees. Everything a turn shows goes out in the order it happened,
//! because the events are heard one at a time and a tell is a synchronous push.

use std::{
    collections::{HashMap, HashSet, hash_map::Entry},
    sync::Arc,
};

use bk_proto::session::{PROMPT_RENEWED, Told};
use serde_json::{Map, Value, json};
use tokio::{sync::oneshot, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    keep_moving,
    liveness::Quiet,
    scrub::{Scrubber, scrub_details, scrub_stream},
    usage::{context_breakdown, native_usage, usage_data},
    wording::{BRAND, botkins_wording},
    workspace::Workspace,
};

/// Events that come between two parts of the same reply text, so they don't show its held-back tail.
const STREAM_QUIET: [&str; 6] =
    ["assistant.reasoning_delta", "assistant.reasoning", "assistant.intent", "tool.execution_progress", "tool.shell_output", "task.changed"];

/// One tool call of the turn.
#[derive(Clone, Debug, Default)]
pub struct Call {
    pub order: usize,
    pub name: String,
    pub input: Value,
    /// The whole call has arrived.
    pub complete: bool,
    pub started: bool,
    pub done: bool,
    pub failed: bool,
    /// The bridge has taken it for one of its own calls.
    pub claimed: bool,
    pub shell: Option<String>,
    pub cancelled: bool,
    pub watch: Option<CancellationToken>,
    /// The helper that made the call, when it is not the session's own.
    pub agent: Option<String>,
}

/// Messages added to the turn while it runs.
#[derive(Debug, Default)]
pub struct Steers {
    pub(crate) revision: u64,
    /// Cancelled on steering. Replaced only after that update is in model input.
    pub(crate) changed: CancellationToken,
    pub(crate) approvals: HashMap<String, CancellationToken>,
    /// The next native generation includes a steer the workspace must first save.
    pub(crate) checkpoint: bool,
    /// Proof of the exact direct messages accepted by a named worker, never their text.
    pub(crate) helper_receipts: Vec<String>,
    /// Sent, and not known to be with the model yet.
    pub pending: usize,
    /// Taken by the engine, waiting for their delivery. Each has its inbox id.
    pub waiting: HashSet<String>,
    pub delivered: HashSet<String>,
    /// Deliveries heard before the engine's answer named them, with the endings heard until then.
    pub early: HashMap<String, usize>,
    pub endings: usize,
    pub ended_meanwhile: bool,
    /// The answer under way was ended for a steer that the model doesn't have yet.
    pub cut: bool,
    /// Ends once the engine has answered the one that is on its way.
    pub posting: Option<oneshot::Receiver<()>>,
}

/// Commands that went on in the background when their call ended.
#[derive(Debug, Default)]
pub struct Shells {
    /// The native loop can be woken by either a finished job or an accepted steer.
    pub(crate) wake: Option<std::sync::Arc<tokio::sync::Notify>>,
    pub(crate) results: Vec<(String, &'static str, String)>,
    pub launched: HashSet<String>,
    pub running: HashSet<String>,
    /// Only admitted, explicitly scoped native jobs. Omitted declarations
    /// continue to use the existing plan and wording checks.
    pub(crate) required: Vec<String>,
    pub(crate) detached: HashSet<String>,
    /// What each of them runs.
    pub commands: HashMap<String, String>,
    /// Those that were meant to be waited for and ran out of the tool's time.
    pub foreground_timeouts: HashSet<String>,
    /// The call of each command, a helper's too, that went on without its result. None once the engine has its end.
    pub open: HashMap<String, Option<String>>,
    /// Inbox items that will bring a command's result, by their id.
    pub inbox: HashMap<String, String>,
    pub waiting: bool,
    pub revision: u64,
    /// Those a steer moved to the background, or is moving: the engine's interrupt doesn't reach them. Each with what
    /// waits for its end while a Stop ends it.
    pub moved: HashMap<String, Option<oneshot::Sender<()>>>,
    /// Inbox items whose delivery says that a moved command's end has reached the idle session.
    pub receipts: HashMap<String, String>,
    /// A Stop is ending the moved commands. Their receipts wake the session, and the interrupt that follows ends the turn.
    pub ending: bool,
    /// Counts the steers that asked for commands to be moved: the latest one's question goes on.
    pub releasing: u64,
}

#[derive(Debug, Default)]
pub struct Used {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cache_write_1h: u64,
    pub cost: f64,
}

/// A goal the turn pursues: the objective, and how it ends.
#[derive(Clone, Debug)]
pub struct Goal {
    pub objective: String,
    pub resume: bool,
}

enum ShellWait {
    Pending,
    Progress,
}

pub struct Turn {
    pub id: String,
    /// Ends what the turn is waiting for: cards, Botkins' tools, a command's output.
    pub cancel: CancellationToken,
    pub started: u64,
    /// The message was handed to the engine, as this inbox item.
    pub posted: bool,
    pub posted_id: Option<String>,
    /// An execution began, or took the message, since this turn did: an ending is this turn's.
    pub executing: bool,
    pub ended: bool,
    pub interrupted: bool,
    pub stop_reason: Option<&'static str>,
    pub text: Vec<String>,
    pub section: String,
    pub any: bool,
    pub finish: Option<String>,
    pub failure: String,
    pub intent: String,
    pub usage: Used,
    pub requests: Vec<Value>,
    pub(crate) measurements: Option<Box<bk_proto::outcome::Measurements>>,
    pub(crate) measure_from: Option<Instant>,
    pub(crate) request_offset: u64,
    pub resolved_model: Option<String>,
    pub usage_emitted: bool,
    pub reported_context: bool,
    pub context_breakdown: Option<Value>,
    pub meter: Option<crate::meter::Meter>,
    pub last_sign: Instant,
    pub signs: u64,
    pub asked: HashSet<String>,
    pub steers: Steers,
    pub shells: Shells,
    pub goal: Option<Goal>,
    pub hook_rewrites: HashMap<String, u32>,
    pub preempting: bool,
    pub stop_round: u32,
    pub quiet: Option<Arc<Quiet>>,
    pub done: Option<oneshot::Sender<Outcome<()>>>,
}

impl Turn {
    pub fn new(id: &str, cancel: CancellationToken, started: u64, done: oneshot::Sender<Outcome<()>>) -> Self {
        Self {
            id: id.to_owned(),
            cancel,
            started,
            posted: false,
            posted_id: None,
            executing: false,
            ended: false,
            interrupted: false,
            stop_reason: None,
            text: Vec::new(),
            section: String::new(),
            any: false,
            finish: None,
            failure: String::new(),
            intent: String::new(),
            usage: Used::default(),
            requests: Vec::new(),
            measurements: None,
            measure_from: None,
            request_offset: 0,
            resolved_model: None,
            usage_emitted: false,
            reported_context: false,
            context_breakdown: None,
            meter: None,
            last_sign: Instant::now(),
            signs: 0,
            asked: HashSet::new(),
            steers: Steers::default(),
            shells: Shells::default(),
            goal: None,
            hook_rewrites: HashMap::new(),
            preempting: false,
            stop_round: 0,
            quiet: None,
            done: Some(done),
        }
    }

    /// Ends the turn: its waiter hears `ended` once.
    pub fn end(&mut self, ended: Outcome<()>, after: &mut Vec<After>) {
        self.ended = true;
        if let Some(done) = self.done.take() {
            after.push(After::Done(done, ended));
        }
    }

    pub(crate) fn required_jobs(&self) -> bool {
        self.shells.required.iter().any(|id| self.shells.running.contains(id))
    }

    pub fn awaits_shell(&self, reply: &str, plan_rows: &Value) -> bool {
        self.shell_wait(reply, plan_rows).is_some()
    }

    fn shell_wait(&self, reply: &str, plan_rows: &Value) -> Option<ShellWait> {
        let required = self.required_jobs();
        if !required && (self.shells.running.is_subset(&self.shells.detached) || keep_moving::asks_user(reply)) {
            return None;
        }
        if reply.trim().is_empty() || keep_moving::is_silent(reply) {
            return Some(ShellWait::Pending);
        }
        // An explicit progress update stays in work even when the result is required.
        if self.names_wait(reply) {
            return Some(ShellWait::Progress);
        }
        (required || !self.shells.foreground_timeouts.is_empty() || !keep_moving::open_steps(plan_rows).is_empty()).then_some(ShellWait::Pending)
    }

    fn names_wait(&self, reply: &str) -> bool {
        keep_moving::names_next_step(reply)
            || keep_moving::awaits_command(reply, self.shells.running.iter().filter_map(|shell| self.shells.commands.get(shell)).map(String::as_str))
    }
}

/// What follows once a turn's events are out.
pub enum After {
    Permission(Value),
    Form(Value),
    Watch {
        call: String,
        shell: String,
        agent: Option<String>,
        stop: CancellationToken,
    },
    Done(oneshot::Sender<Outcome<()>>, Outcome<()>),
    /// The engine's execution ended with a goal under way: its verdict is read.
    Goal,
    /// The engine took a steer: the held-back reply text is shown.
    Delivered,
    /// A command started behind a steer that the model hasn't read yet.
    Release,
    /// A call ended and its command goes on in the background.
    LeftRunning {
        call: String,
        shell: String,
    },
}

/// A stream's held-back tail.
#[derive(Clone, Debug)]
pub struct Held {
    pub text: String,
    pub message_id: Option<String>,
    pub tool_call: Option<String>,
    pub agent: Option<String>,
}

/// What `State` needs to tell the workspace and to hide secrets, the same for every event.
pub struct Ctx {
    pub session: String,
    pub bridge: String,
    pub workspace: Arc<dyn Workspace>,
    pub scrubber: Arc<Scrubber>,
    pub model: String,
    pub window: Option<u64>,
    pub mcp_servers: Vec<String>,
    pub plan_rows: Value,
    pub sources_only: bool,
}

/// What a session keeps of its events: the streams' tails, the calls, the turn.
#[derive(Default)]
pub struct Live {
    pub turn: Option<Turn>,
    pub calls: HashMap<String, Call>,
    pub streams: HashMap<String, Held>,
    pub todos: Option<Value>,
    pub last_turn: String,
    pub failed_calls: HashSet<String>,
    pub reported_cache_writes: Vec<(u64, u64)>,
    /// The model that answers for "auto", as the gateway last said.
    pub answers: Option<String>,
    pub last_context_breakdown: Option<Value>,
    pub cache_retention_long: bool,
    pub anthropic: bool,
}

impl Live {
    /// Tells the workspace, after what was held back is shown and secrets are removed.
    pub fn emit(&mut self, ctx: &Ctx, kind: &str, data: Value, id: Option<String>, agent: Option<String>) {
        let field = match kind {
            "assistant.message_delta" => Some("deltaContent"),
            "tool.shell_output" => Some("text"),
            _ => None,
        };
        if let Some(field) = field
            && let Some(delta) = data.get(field).and_then(Value::as_str)
        {
            let tool_call = if field == "text" { data.get("toolCallId").and_then(Value::as_str).map(str::to_owned) } else { None };
            let key = format!("{}\n{}", tool_call.as_deref().unwrap_or("reply"), agent.as_deref().unwrap_or(""));
            let held = self.streams.get(&key).map(|held| held.text.clone()).unwrap_or_default();
            let (shown, kept) = scrub_stream(&ctx.scrubber, &format!("{held}{delta}"));
            if kept.is_empty() {
                self.streams.remove(&key);
            } else {
                self.streams.insert(key, Held { text: kept, message_id: data["messageId"].as_str().map(str::to_owned), tool_call, agent: agent.clone() });
            }
            if !shown.is_empty() {
                let mut clean = scrub_details(&ctx.scrubber, &data);
                clean[field] = json!(shown);
                self.tell(ctx, kind, clean, id, agent);
            }
            return;
        }
        // A tool call, usage or any other step ends the reply text before it: show its held tail first.
        // A shell command's output ends with its tool.
        if kind == "tool.execution_complete" {
            let call = data.get("toolCallId").and_then(Value::as_str).map(str::to_owned);
            self.flush(ctx, |held| held.tool_call.is_some() && held.tool_call == call);
        } else if !STREAM_QUIET.contains(&kind) {
            let agent = agent.clone();
            self.flush(ctx, |held| held.tool_call.is_none() && held.agent == agent);
        }
        let clean = if data.is_object() || data.is_array() { scrub_details(&ctx.scrubber, &data) } else { data };
        self.tell(ctx, kind, clean, id, agent);
    }

    /// Only the typed, content-free numeric measurements go directly to the
    /// local timing channel. Avoid a second traversal of up to 1,000 rows.
    pub(crate) fn emit_measurements(&mut self, ctx: &Ctx) {
        if let Some(trace) = self.turn.as_mut().and_then(|turn| turn.measurements.take()) {
            self.tell(ctx, "turn.timing", json!({"attempts":trace}), None, None);
        }
    }

    fn tell(&self, ctx: &Ctx, kind: &str, data: Value, id: Option<String>, agent: Option<String>) {
        ctx.workspace.event(Told { session_id: ctx.session.clone(), turn: self.last_turn.clone(), kind: kind.to_owned(), data, id, agent_id: agent });
    }

    /// Shows what the streams `which` picks held back, scrubbed.
    pub fn flush(&mut self, ctx: &Ctx, which: impl Fn(&Held) -> bool) {
        let keys: Vec<String> = self.streams.iter().filter(|(_, held)| which(held)).map(|(key, _)| key.clone()).collect();
        for key in keys {
            let Some(held) = self.streams.remove(&key) else { continue };
            if held.text.is_empty() {
                continue;
            }
            let text = ctx.scrubber.replace(&held.text);
            match held.tool_call {
                Some(call) => self.tell(ctx, "tool.shell_output", json!({"toolCallId": call, "text": text}), None, held.agent),
                None => {
                    let mut delta = json!({"deltaContent": text});
                    if let Some(id) = held.message_id {
                        delta["messageId"] = id.into();
                    }
                    self.tell(ctx, "assistant.message_delta", delta, None, held.agent);
                }
            }
        }
    }

    pub fn flush_all(&mut self, ctx: &Ctx) {
        self.flush(ctx, |_| true);
    }

    /// The engine gave the model a steer: the reply before it has ended, so what was held back is shown. The workspace is
    /// told where that reply ends and the next one begins.
    pub fn steer_delivered(&mut self, ctx: &Ctx, inbox: &str) {
        self.flush(ctx, |held| held.tool_call.is_none());
        // Before the turn's own message is with the engine there is no reply to end.
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.posted) else { return };
        let cut = std::mem::take(&mut turn.steers.cut);
        self.emit(ctx, "user.message", json!({"delivery": "steering", "interrupted": cut}), Some(inbox.to_owned()), None);
    }

    fn retrying(&mut self, ctx: &Ctx, said: Option<&str>) {
        let intent = said.filter(|said| !said.is_empty()).map_or_else(|| "Retrying…".to_owned(), |said| format!("Retrying: {}", botkins_wording(said)));
        // The engine says it in two ways, one after the other.
        let same = self.turn.as_ref().is_some_and(|turn| turn.intent == intent);
        if !same {
            if let Some(turn) = self.turn.as_mut() {
                turn.intent.clone_from(&intent);
            }
            self.emit(ctx, "assistant.intent", json!({"intent": intent}), None, None);
        }
    }

    /// A tool's name as the person should read it: its name, and the MCP server it is from.
    pub fn tool_name(&self, ctx: &Ctx, raw: &str) -> (String, Option<String>) {
        let raw = if raw.is_empty() { "tool" } else { raw };
        if let Some(rest) = raw.strip_prefix(&format!("{}_", ctx.bridge)) {
            return (rest.to_owned(), None);
        }
        // The longest server name that begins the action (git_hub before git).
        let server = ctx.mcp_servers.iter().filter(|server| raw.starts_with(&format!("{server}_"))).max_by_key(|server| server.len());
        match server {
            Some(server) => (raw[server.len() + 1..].to_owned(), Some(server.clone())),
            None => (raw.to_owned(), None),
        }
    }

    /// The engine has the end of a command that went on in the background.
    fn job_ended(&mut self, ctx: &Ctx, shell: &str, said: Option<&Value>, state: Option<&str>) {
        let Some(call) = self.turn.as_mut().and_then(|turn| turn.shells.open.insert(shell.to_owned(), None).flatten()) else { return };
        let said = ctx.scrubber.replace(said.and_then(Value::as_str).unwrap_or_default());
        let mut ended = json!({"toolCallId": call, "result": {"content": said}});
        if let Some(state) = state.filter(|state| *state != "completed") {
            ended["state"] = json!(state);
        }
        self.emit(ctx, "job.ended", ended, None, None);
    }

    fn shell_delivered(&mut self, ctx: &Ctx, shell: &str) {
        let Some(turn) = self.turn.as_mut() else { return };
        if !turn.shells.running.remove(shell) {
            return;
        }
        turn.shells.foreground_timeouts.remove(shell);
        turn.shells.required.retain(|id| id != shell);
        let detached = turn.shells.detached.remove(shell);
        let none_left = turn.shells.running.is_subset(&turn.shells.detached);
        let was_waiting = !detached && !turn.required_jobs() && std::mem::take(&mut turn.shells.waiting);
        if none_left && !detached {
            self.emit(ctx, "session.background_resumed", json!({}), None, None);
        }
        if was_waiting {
            self.emit(ctx, "assistant.intent", json!({"intent": ""}), None, None);
        }
    }

    /// The engine finished an execution. A command it left running can still owe the turn its result.
    pub fn finish_execution(&mut self, ctx: &Ctx, after: &mut Vec<After>) {
        self.finish_execution_with_phase(ctx, after, None);
    }

    pub(crate) fn finish_execution_with_phase(&mut self, ctx: &Ctx, after: &mut Vec<After>, phase: Option<&str>) {
        let Some(turn) = self.turn.as_ref() else { return };
        if turn.ended {
            return;
        }
        if turn.shells.ending {
            if let Some(turn) = self.turn.as_mut() {
                turn.shells.waiting = true;
            }
            return;
        }
        let last = turn.text.last().cloned().unwrap_or_default();
        if (turn.goal.is_none() || turn.required_jobs())
            && !turn.interrupted
            && !turn.cancel.is_cancelled()
            && turn.stop_reason != Some("interrupted")
            && let Some(reason) = turn.shell_wait(&last, &ctx.plan_rows)
        {
            let count = turn.shells.running.difference(&turn.shells.detached).count();
            if !turn.shells.waiting {
                self.flush_all(ctx);
                let mut wait = json!({"count": count});
                if let Some(phase) = phase {
                    wait["phase"] = json!(phase);
                } else if matches!(reason, ShellWait::Progress) {
                    wait["progress"] = json!(true);
                    wait["progressOnly"] = json!(true);
                }
                self.emit(ctx, "session.background_wait", wait, None, None);
                if let Some(turn) = self.turn.as_mut() {
                    turn.shells.waiting = true;
                    // The next answer starts after this interim, including a silent yield.
                    turn.text.clear();
                    turn.section.clear();
                }
                self.emit(ctx, "assistant.intent", json!({"intent": "Waiting for background work"}), None, None);
            }
            return;
        }
        if turn.goal.is_some() && !turn.cancel.is_cancelled() && turn.stop_reason != Some("interrupted") {
            after.push(After::Goal);
            return;
        }
        if let Some(turn) = self.turn.as_mut() {
            turn.end(Ok(()), after);
        }
    }

    /// The turn's own commands that the engine still waits for while a steer it took is unread.
    pub fn holding_steer(&self, turn: &str) -> Vec<String> {
        let held = |turn: &&Turn| !turn.ended && !turn.interrupted && !turn.shells.ending && !turn.cancel.is_cancelled() && !turn.steers.waiting.is_empty();
        if self.turn.as_ref().filter(|now| now.id == turn).filter(held).is_none() {
            return Vec::new();
        }
        self.calls.values().filter(|call| call.name == "shell" && call.agent.is_none() && !call.done).filter_map(|call| call.shell.clone()).collect()
    }

    /// A moved command is over once its call or its background receipt says so.
    fn moved_heard(&mut self, kind: &str, data: &Value) {
        let Some(turn) = self.turn.as_mut().filter(|turn| !turn.shells.moved.is_empty()) else { return };
        let text = |path: &str| data.pointer(path).and_then(Value::as_str);
        let of_call = || self.calls.get(text("/id")?)?.shell.clone();
        let over = match kind {
            "session.tool.failed" => of_call(),
            "session.tool.success" if text("/metadata/status") != Some("running") => of_call(),
            "session.inbox.enqueued" if text("/item/payload/metadata/source") == Some("shell") => {
                let shell = text("/item/payload/metadata/shellID").unwrap_or_default().to_owned();
                // An idle session starts on the receipt only after this event. It is interrupted once it has.
                if turn.shells.moved.get(&shell).is_some_and(Option::is_some) && (turn.ended || turn.shells.waiting) {
                    turn.shells.receipts.insert(text("/inboxID").unwrap_or_default().to_owned(), shell);
                    return;
                }
                Some(shell)
            }
            "session.inbox.delivered" => turn.shells.receipts.remove(text("/inboxID").unwrap_or_default()),
            _ => None,
        };
        if let Some(Some(waits)) = over.and_then(|shell| turn.shells.moved.remove(&shell)) {
            let _ = waits.send(());
        }
    }

    /// One event of this session's engine session, or of a helper it started (`child`).
    pub fn hear(&mut self, ctx: &Ctx, kind: &str, data: &Value, child: bool, after: &mut Vec<After>) {
        if !child {
            self.moved_heard(kind, data);
        }
        if kind == "session.inbox.enqueued"
            && let Some(item) = data.pointer("/item/payload")
            && item.pointer("/metadata/source").and_then(Value::as_str) == Some("shell")
            && let Some(shell) = item.pointer("/metadata/shellID").and_then(Value::as_str)
        {
            self.job_ended(ctx, shell, item.get("text"), item.pointer("/metadata/state").and_then(Value::as_str));
        }
        let text = |name: &str| data.get(name).and_then(Value::as_str).unwrap_or_default();
        let message = || data.pointer("/error/message").or_else(|| data.get("message")).and_then(Value::as_str).map(str::to_owned);
        let agent = if child { Some(text("sessionID").to_owned()) } else { None };
        match kind {
            "permission.asked" | "form.created" => {
                let request = data.get("form").unwrap_or(data).clone();
                let key = request.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
                // Heard again when the engine was asked what it waits for.
                let fresh = self.turn.as_mut().is_none_or(|turn| turn.asked.insert(key));
                if fresh {
                    after.push(if kind == "form.created" { After::Form(request) } else { After::Permission(request) });
                }
                return;
            }
            _ => {}
        }
        if !child && matches!(kind, "session.compacted" | "session.compaction.ended" | "session.compaction.completed" | "session.compaction.complete") {
            self.emit(ctx, "session.compaction_complete", json!({}), None, None);
            // The next request has what is current in its prompt (`Session::renew`). It may have been before this was heard.
            self.emit(ctx, PROMPT_RENEWED, json!({}), None, None);
        }
        if !child && kind == "session.compaction.started" {
            self.emit(ctx, "session.compaction_start", json!({}), None, None);
        }
        match kind {
            "session.execution.started" if !child => {
                if let Some(turn) = self.turn.as_mut() {
                    turn.executing = true;
                    turn.preempting = false;
                }
            }
            "session.inbox.enqueued" if !child => {
                let source = data.pointer("/item/payload/metadata/source").and_then(Value::as_str);
                let shell = data.pointer("/item/payload/metadata/shellID").and_then(Value::as_str);
                if let (Some("shell"), Some(shell), Some(turn)) = (source, shell, self.turn.as_mut()) {
                    turn.shells.inbox.insert(text("inboxID").to_owned(), shell.to_owned());
                }
            }
            "session.inbox.delivered" if !child => {
                let id = text("inboxID").to_owned();
                let shell = self.turn.as_mut().and_then(|turn| turn.shells.inbox.remove(&id));
                let mut delivered_steer = false;
                if let Some(shell) = shell {
                    if let Some(turn) = self.turn.as_mut() {
                        turn.shells.revision += 1;
                    }
                    self.shell_delivered(ctx, &shell);
                } else if let Some(turn) = self.turn.as_mut() {
                    if turn.posted_id.as_deref() == Some(id.as_str()) {
                        turn.executing = true;
                    } else if turn.steers.waiting.remove(&id) {
                        turn.steers.delivered.insert(id);
                        turn.steers.pending = turn.steers.pending.saturating_sub(1);
                        delivered_steer = true;
                    } else if !turn.steers.delivered.contains(&id) && (!turn.posted || turn.steers.pending > 0) {
                        // Heard before the engine's answer to the message it delivers.
                        let endings = turn.steers.endings;
                        turn.steers.early.entry(id).or_insert(endings);
                        delivered_steer = true;
                    }
                }
                if delivered_steer {
                    after.push(After::Delivered);
                    self.steer_delivered(ctx, text("inboxID"));
                }
            }
            "session.status" if !child && data.pointer("/status/type").and_then(Value::as_str) == Some("retry") => {
                let said = data.pointer("/status/message").and_then(Value::as_str).map(botkins_wording);
                self.retrying(ctx, said.as_deref());
            }
            "session.retry.scheduled" if !child => {
                let said = message().map(|said| botkins_wording(&said));
                self.retrying(ctx, said.as_deref());
            }
            "session.text.started" => {
                if !child && let Some(turn) = self.turn.as_mut() {
                    turn.section.clear();
                    if turn.any {
                        self.emit(ctx, "assistant.message_delta", json!({"deltaContent": "\n\n"}), None, None);
                    }
                }
            }
            "session.text.delta" => {
                let more = text("delta");
                if !child
                    && !more.is_empty()
                    && let Some(turn) = self.turn.as_mut()
                {
                    turn.section.push_str(more);
                    turn.any = true;
                }
                if !more.is_empty() {
                    let mut delta = json!({"deltaContent": more});
                    if let Some(id) = data.get("messageId") {
                        delta["messageId"] = id.clone();
                    }
                    self.emit(ctx, "assistant.message_delta", delta, None, agent);
                }
            }
            "session.text.ended" => {
                if child {
                    return;
                }
                let Some(turn) = self.turn.as_mut() else { return };
                // The last part of a section can come with its end. A rewrite can't be shown as one.
                let whole = text("text");
                let rest = whole.strip_prefix(turn.section.as_str()).unwrap_or_default().to_owned();
                turn.section.clear();
                if whole.is_empty() {
                    return;
                }
                turn.text.push(whole.to_owned());
                turn.any = true;
                if !rest.is_empty() {
                    self.emit(ctx, "assistant.message_delta", json!({"deltaContent": rest}), None, None);
                }
            }
            "session.reasoning.delta" => {
                if !text("delta").is_empty() {
                    self.emit(ctx, "assistant.reasoning_delta", json!({"reasoningId": part_id(data), "deltaContent": text("delta")}), None, agent);
                }
            }
            "session.reasoning.ended" => {
                self.emit(ctx, "assistant.reasoning", json!({"reasoningId": part_id(data), "content": text("text")}), None, agent);
            }
            "session.tool.input.started" => {
                let order = self.calls.len();
                let call = self.calls.entry(text("id").to_owned()).or_insert_with(|| Call { order, ..Call::default() });
                if !call.complete {
                    call.name = text("name").to_owned();
                }
                call.agent = agent;
            }
            "session.tool.called" => self.tool_called(ctx, data, child, agent),
            "session.tool.progress" => {
                let id = text("id");
                if id.is_empty() {
                    return;
                }
                let order = self.calls.len();
                let call = self.calls.entry(id.to_owned()).or_insert_with(|| Call { order, name: "tool".into(), started: true, ..Call::default() });
                let meta = |name: &str| data.pointer(&format!("/metadata/{name}")).and_then(Value::as_str).filter(|said| !said.is_empty());
                if let Some(shell) = meta("shellID")
                    && call.shell.as_deref() != Some(shell)
                    && !call.done
                {
                    call.shell = Some(shell.to_owned());
                    let stop = self.turn.as_ref().map_or_else(CancellationToken::new, |turn| turn.cancel.child_token());
                    if let Some(earlier) = call.watch.replace(stop.clone()) {
                        earlier.cancel();
                    }
                    after.push(After::Watch { call: id.to_owned(), shell: shell.to_owned(), agent: agent.clone(), stop });
                    // After its approval, say: it would hold the steer as well.
                    if !child {
                        after.push(After::Release);
                    }
                    self.emit(ctx, "task.changed", json!({"toolCallId": id}), None, None);
                }
                let progress = meta("message").or(meta("status")).map(str::to_owned);
                let mut event = json!({"toolCallId": id});
                if let Some(progress) = progress {
                    event["progressMessage"] = json!(progress);
                }
                self.emit(ctx, "tool.execution_progress", event, None, agent);
            }
            "session.tool.success" => self.tool_ended(ctx, data, child, agent, true, after),
            "session.tool.failed" => self.tool_ended(ctx, data, child, agent, false, after),
            "session.step.ended" | "session.step.failed" => {
                if !child
                    && let Some(finish) = data.get("finish").or_else(|| data.get("rawFinish")).and_then(Value::as_str)
                    && let Some(turn) = self.turn.as_mut()
                {
                    turn.finish = Some(finish.to_owned());
                }
                if self.turn.is_some() && data.get("tokens").is_some() {
                    self.add_step_usage(ctx, data, child, false);
                }
                if kind == "session.step.failed" && !child {
                    let failure = message();
                    if let (Some(turn), Some(failure)) = (self.turn.as_mut(), failure) {
                        turn.failure = failure;
                    }
                }
            }
            "session.execution.failed" if !child => {
                let Some(turn) = self.turn.as_mut() else { return };
                if let Some(failure) = message() {
                    turn.failure = failure;
                }
                turn.stop_reason = Some("error");
                if turn.executing {
                    // The engine continues a reply cut off at its output limit twice, then fails it as
                    // "output-limit": with no reply that is the same "ran out of room" as a length stop.
                    let nothing = data.pointer("/error/type").and_then(Value::as_str) == Some("output-limit")
                        && turn.text.iter().all(|section| section.trim().is_empty());
                    let failure = if nothing { Failure::formatted(crate::failure::out_of_room()) } else { Failure::new(turn.failure.clone()) };
                    turn.end(Err(failure), after);
                }
            }
            "session.execution.succeeded" | "session.execution.interrupted" if !child => {
                let Some(turn) = self.turn.as_mut() else { return };
                if !turn.executing {
                    return;
                }
                if kind == "session.execution.succeeded" && turn.steers.pending > 0 {
                    turn.steers.endings += 1;
                    turn.steers.ended_meanwhile = true;
                    return;
                }
                turn.stop_reason = Some(if kind == "session.execution.interrupted" { "interrupted" } else { "end_turn" });
                turn.interrupted = kind == "session.execution.interrupted";
                self.finish_execution(ctx, after);
            }
            _ => {}
        }
    }

    fn tool_called(&mut self, ctx: &Ctx, data: &Value, child: bool, agent: Option<String>) {
        let id = data.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let order = self.calls.len();
        let call = self.calls.entry(id.clone()).or_insert_with(|| Call { order, name: "tool".into(), ..Call::default() });
        if let Some(name) = data.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
            call.name = name.to_owned();
        }
        call.complete = true;
        call.input = data.get("input").cloned().unwrap_or_else(|| json!({}));
        call.agent = agent.clone();
        if call.started {
            return;
        }
        call.started = true;
        // The engine's helper tool is Botkins' `task`.
        let raw = if call.name == "subagent" { "task".to_owned() } else { call.name.clone() };
        if call.name == "subagent" {
            call.name.clone_from(&raw);
            if let Some(kind) = call.input.get("agent").cloned()
                && let Some(input) = call.input.as_object_mut()
            {
                input.insert("subagent_type".into(), kind);
            }
        }
        tracing::debug!(order = call.order, child, "engine reported a tool call");
        let helper = (!child && raw == "task").then(|| {
            json!({
                "toolCallId": id,
                "agentName": call.input.get("subagent_type"),
                "agentDescription": call.input.get("description"),
                "prompt": call.input.get("prompt"),
            })
        });
        let input = call.input.clone();
        let (name, server) = self.tool_name(ctx, &raw);
        let mut start = json!({"toolCallId": id, "toolName": name});
        start["arguments"] = input;
        if data["via"] == "execute" {
            start["via"] = json!("execute");
        } else if !child && let Some(phase @ ("commentary" | "final_answer")) = data["phase"].as_str() {
            start["phase"] = json!(phase);
        }
        if let Some(server) = server {
            start["mcpServerName"] = json!(server);
            start["mcpToolName"] = json!(name);
        }
        self.emit(ctx, "tool.execution_start", start, None, agent);
        if let Some(helper) = helper {
            self.emit(ctx, "subagent.started", helper, None, None);
        }
    }

    fn tool_ended(&mut self, ctx: &Ctx, data: &Value, child: bool, agent: Option<String>, ok: bool, after: &mut Vec<After>) {
        let id = data.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let mut had_shell = false;
        let mut name = String::new();
        if let Some(call) = self.calls.get_mut(&id) {
            tracing::debug!(order = call.order, child, ok, "engine reported a tool result");
            call.done = true;
            call.failed = !ok;
            if let Some(watch) = call.watch.take() {
                watch.cancel();
            }
            had_shell = call.shell.is_some();
            name.clone_from(&call.name);
        }
        if !ok {
            self.failed_calls.insert(id.clone());
        }
        if had_shell {
            self.emit(ctx, "task.changed", json!({"toolCallId": id}), None, None);
        }
        // A command goes on in the background when it was asked to, or when it ran out of the tool's
        // time. Only the engine's own word for it counts.
        let left = (ok && name == "shell" && data.pointer("/metadata/status").and_then(Value::as_str) == Some("running"))
            .then(|| data.pointer("/metadata/shellID").and_then(Value::as_str))
            .flatten();
        // Told before the call's receipt, which is no result: a host that ends in between knows that it has none.
        if let Some(shell) = left
            && let Some(turn) = self.turn.as_mut()
            && let Entry::Vacant(open) = turn.shells.open.entry(shell.to_owned())
        {
            open.insert(Some(id.clone()));
            after.push(After::LeftRunning { call: id.clone(), shell: shell.to_owned() });
            self.emit(ctx, "job.left_running", json!({"toolCallId": id}), None, None);
        }
        if let Some(shell) = left
            && !child
            && let Some(turn) = self.turn.as_mut()
            && turn.shells.launched.insert(shell.to_owned())
        {
            turn.shells.running.insert(shell.to_owned());
            let input = self.calls.get(&id).map_or(&Value::Null, |call| &call.input);
            if let Some(command) = input.get("command").and_then(Value::as_str) {
                turn.shells.commands.insert(shell.to_owned(), command.to_owned());
            }
            turn.shells.revision += 1;
            if input.get("background").and_then(Value::as_bool) != Some(true) {
                turn.shells.foreground_timeouts.insert(shell.to_owned());
            }
            self.emit(ctx, "tool.backgrounded", json!({"toolCallId": id}), None, None);
        }
        if ok {
            let output = ctx.scrubber.replace(&content_text(data.get("content")));
            if name == "todowrite"
                && !child
                && let Some(todos) = data.pointer("/metadata/todos").and_then(Value::as_array)
            {
                let rows: Vec<Value> = todos
                    .iter()
                    .enumerate()
                    .map(|(index, todo)| {
                        let id = match todo.get("id") {
                            Some(Value::String(text)) => text.clone(),
                            Some(Value::Number(number)) => number.to_string(),
                            _ => (index + 1).to_string(),
                        };
                        json!({"id": id, "title": todo.get("content"), "status": todo.get("status")})
                    })
                    .collect();
                self.todos = Some(json!({"rows": rows, "dependencies": []}));
                self.emit(ctx, "session.todos_changed", json!({}), None, None);
            }
            if !child && name == "task" {
                if let Some(instance) = data.pointer("/metadata/sessionId").or_else(|| data.pointer("/metadata/sessionID")).and_then(Value::as_str) {
                    self.emit(ctx, "subagent.started", json!({"toolCallId": id, "instanceId": instance}), None, None);
                }
                self.emit(ctx, "subagent.completed", json!({"toolCallId": id, "result": output}), None, None);
            }
            let mut done = json!({"toolCallId": id, "success": true});
            if !output.is_empty() {
                done["result"] = json!({"content": output});
            }
            self.emit(ctx, "tool.execution_complete", done, None, agent);
        } else {
            let raw = data
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| data.get("error").and_then(Value::as_str).map(str::to_owned))
                .unwrap_or_else(|| "Failed".into());
            let message = ctx.scrubber.replace(&raw);
            if !child && name == "task" {
                self.emit(ctx, "subagent.failed", json!({"toolCallId": id, "error": message}), None, None);
            }
            self.emit(ctx, "tool.execution_complete", json!({"toolCallId": id, "success": false, "error": {"message": message}}), None, agent);
        }
    }

    /// One step's usage, added to the turn: its tokens, and from the provider's own usage record the
    /// 1-hour part of the cache writes and the model that really answered, when it said them.
    pub(crate) fn add_step_usage(&mut self, ctx: &Ctx, data: &Value, child: bool, rejected: bool) {
        // Stream bounded blocks to the existing ledger. It prices each row before
        // folding excess rows. Dropping row 1001 here used to lose its charge.
        if self.turn.as_ref().is_some_and(|turn| turn.requests.len() == 1000) {
            self.emit_usage(ctx);
            if let Some(turn) = self.turn.as_mut() {
                turn.request_offset += turn.requests.len() as u64;
                turn.requests.clear();
                turn.usage = Used::default();
                turn.usage_emitted = false;
            }
        }
        let tokens = data.get("tokens").cloned().unwrap_or(Value::Null);
        let number = |pointer: &str| tokens.pointer(pointer).and_then(Value::as_f64).unwrap_or_default().max(0.0) as u64;
        let input = number("/input");
        let output = number("/output") + number("/reasoning");
        let (cache_read, cache_write) = (number("/cache/read"), number("/cache/write"));
        let mut said = native_usage(data.get("native"), &ctx.model);
        if ctx.model == "auto" && said.resolved_model.is_none() {
            said.resolved_model.clone_from(&self.answers);
        }
        // When the provider explicitly sent `cache_creation`, trust its 1h/5m split (including 0 for 1h);
        // otherwise ask what the gateway saw, then whether every write is 1h.
        let write_1h = if said.has_cache_creation || said.cache_write_1h > 0 {
            said.cache_write_1h.min(cache_write)
        } else {
            self.cache_write_1h(cache_write).min(cache_write)
        };
        let write_5m = if said.cache_write_5m > 0 { said.cache_write_5m.min(cache_write) } else { 0 };
        let Some(turn) = self.turn.as_mut() else { return };
        {
            let mut request = usage_data(input, output, cache_read, cache_write, write_1h, write_5m);
            request.insert("model".into(), json!(ctx.model));
            if let Some(resolved) = &said.resolved_model {
                request.insert("resolvedModel".into(), json!(resolved));
            }
            if child {
                request.insert("agentId".into(), data.get("sessionID").cloned().unwrap_or(Value::Null));
            }
            request.insert("at".into(), json!(bk_base::now_ms()));
            turn.requests.push(Value::Object(request));
        }
        turn.usage.input += input;
        turn.usage.output += output;
        turn.usage.cache_read += cache_read;
        turn.usage.cache_write += cache_write;
        turn.usage.cache_write_1h += write_1h;
        turn.usage.cost += data.get("cost").and_then(Value::as_f64).unwrap_or_default();
        if !child && let Some(resolved) = said.resolved_model {
            turn.resolved_model = Some(resolved);
        }
        if !child && !rejected {
            let cache = turn.meter.as_mut().filter(|_| tokens.is_object()).map(|meter| meter.step(&tokens, write_1h, bk_base::now_ms().max(0) as u64));
            self.report_context(ctx, &tokens, cache);
        }
    }

    /// The 1-hour part of a step's cache writes when the provider's record didn't say it.
    fn cache_write_1h(&mut self, cache_write: u64) -> u64 {
        if let Some(at) = self.reported_cache_writes.iter().position(|(total, _)| *total == cache_write) {
            return self.reported_cache_writes.remove(at).1.min(cache_write);
        }
        if self.cache_retention_long && self.anthropic { cache_write } else { 0 }
    }

    /// Reports one step's context fill for the chat's context window meter.
    fn report_context(&mut self, ctx: &Ctx, tokens: &Value, cache: Option<Value>) {
        let number = |pointer: &str| tokens.pointer(pointer).and_then(Value::as_f64).unwrap_or_default().max(0.0) as u64;
        let current = number("/input") + number("/output") + number("/reasoning") + number("/cache/read") + number("/cache/write");
        if current == 0 {
            return;
        }
        let mut data = Map::new();
        data.insert("currentTokens".into(), json!(current));
        if let Some(cache) = cache.filter(|value| !value.is_null()) {
            data.insert("cache".into(), cache);
        }
        if let Some(window) = ctx.window.filter(|window| *window > 0) {
            data.insert("tokenLimit".into(), json!(window));
        }
        if let Some(raw) = self.turn.as_ref().and_then(|turn| turn.context_breakdown.as_ref()).or(self.last_context_breakdown.as_ref()) {
            let parts = context_breakdown(current, raw);
            for (from, to) in [
                ("system", "systemTokens"),
                ("tools", "toolDefinitionsTokens"),
                ("subagents", "subagentDefinitionsTokens"),
                ("conversation", "conversationTokens"),
            ] {
                data.insert(to.into(), parts[from].clone());
            }
            for name in ["toolCount", "subagentCount", "messagesLength"] {
                if let Some(value) = parts.get(name) {
                    data.insert(name.into(), value.clone());
                }
            }
        }
        self.emit(ctx, "session.usage_info", Value::Object(data), None, None);
        if let Some(turn) = self.turn.as_mut() {
            turn.reported_context = true;
        }
    }

    /// Emits accumulated turn usage at most once (including on failed or interrupted turns).
    pub fn emit_usage(&mut self, ctx: &Ctx) {
        let Some(turn) = self.turn.as_mut() else { return };
        let usage = &turn.usage;
        if turn.usage_emitted || turn.requests.is_empty() && usage.input + usage.output + usage.cache_read + usage.cache_write == 0 {
            return;
        }
        turn.usage_emitted = true;
        let mut data = usage_data(usage.input, usage.output, usage.cache_read, usage.cache_write, usage.cache_write_1h, 0);
        if usage.cost > 0.0 {
            data.insert("cost".into(), json!(usage.cost));
        }
        data.insert("model".into(), json!(ctx.model));
        if let Some(resolved) = &turn.resolved_model {
            data.insert("resolvedModel".into(), json!(resolved));
        }
        if turn.request_offset > 0 {
            data.insert("requestOffset".into(), json!(turn.request_offset));
        }
        if !turn.requests.is_empty() {
            data.insert("requests".into(), Value::Array(turn.requests.clone()));
        }
        self.emit(ctx, "assistant.usage", Value::Object(data), None, None);
    }

    /// The turn ended without its events reaching us: finishes it from the engine's own messages, newest first.
    pub fn finish_from(&mut self, ctx: &Ctx, messages: &[Value], idle: u64, after: &mut Vec<After>) {
        let Some(turn) = self.turn.as_ref() else { return };
        let started = turn.started;
        let kind = |message: &Value, wanted: &str| message.get("type").and_then(Value::as_str) == Some(wanted);
        let created = |message: &Value| message.pointer("/time/created").and_then(Value::as_f64).unwrap_or_default() as u64;
        // An engine that doesn't say when it was last busy still shows the tool it is running.
        let runs = |part: &Value| kind(part, "tool") && part.pointer("/state/status").and_then(Value::as_str) == Some("running");
        let newest = messages.iter().find(|message| kind(message, "assistant") && created(message) + 1000 >= started);
        if newest.and_then(|message| message.get("content")).and_then(Value::as_array).is_some_and(|content| content.iter().any(runs)) {
            return;
        }
        let latest = messages
            .iter()
            .position(|message| kind(message, "assistant"))
            .filter(|at| created(&messages[*at]) + 1000 >= started && created(&messages[*at]) <= idle);
        let texts: Vec<String> = latest
            .and_then(|at| messages[at].get("content"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
            .collect();
        if !turn.shells.launched.is_empty() {
            // The engine is also idle between a command it left running and the message that brings
            // the result. Only a result followed by an answer proves that the wait is over.
            let Some(at) = latest else { return };
            let results: Vec<(usize, String)> = messages
                .iter()
                .enumerate()
                .filter(|(_, message)| kind(message, "synthetic") && message.pointer("/metadata/source").and_then(Value::as_str) == Some("shell"))
                .filter_map(|(index, message)| {
                    message
                        .pointer("/metadata/shellID")
                        .and_then(Value::as_str)
                        .filter(|id| turn.shells.launched.contains(*id))
                        .map(|id| (index, id.to_owned()))
                })
                .collect();
            if results.iter().any(|(index, _)| *index < at || created(&messages[*index]) > created(&messages[at])) {
                return;
            }
            let reply = texts.join("\n");
            let answered = !turn.shells.waiting && !turn.shells.running.is_empty() && !turn.awaits_shell(&reply, &ctx.plan_rows);
            if !answered {
                for (at, id) in &results {
                    self.job_ended(ctx, id, messages[*at].get("text"), messages[*at].pointer("/metadata/state").and_then(Value::as_str));
                    self.shell_delivered(ctx, id);
                }
                let still = self.turn.as_ref().is_none_or(|turn| !turn.shells.running.is_empty());
                if results.is_empty() || still {
                    return;
                }
            }
        }
        let Some(turn) = self.turn.as_mut() else { return };
        for text in texts {
            if !turn.text.iter().any(|heard| heard.trim() == text.trim()) {
                turn.text.push(text);
            }
        }
        self.finish_execution(ctx, after);
    }
}

fn part_id(data: &Value) -> String {
    format!(
        "{}:{}",
        data.get("assistantMessageID").and_then(Value::as_str).unwrap_or_default(),
        data.get("ordinal").map(|ordinal| ordinal.to_string().trim_matches('"').to_owned()).unwrap_or_default()
    )
}

/// What a tool's content parts say, as the engine's text.
pub fn content_text(content: Option<&Value>) -> String {
    content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|part| {
            part.get("text").and_then(Value::as_str).map(str::to_owned).or_else(|| part.get("type").and_then(Value::as_str).map(|kind| format!("[{kind}]")))
        })
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The sentence a failed turn ends with.
pub fn failure_text(raw: &str) -> String {
    let said = botkins_wording(raw.trim());
    if said.is_empty() { format!("{BRAND} couldn't finish this reply.") } else { said }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_required_wait_preserves_the_difference_between_progress_and_an_answer() {
        let (tx, _) = oneshot::channel();
        let mut turn = Turn::new("t", CancellationToken::new(), 0, tx);
        turn.shells.running.insert("j".into());
        turn.shells.commands.insert("j".into(), "sleep 1".into());
        let progress = "Noted, the tests are still running.";
        let answer = "The proposal is to keep the full reply in the conversation.";
        let plan = json!([{"status":"pending"}]);
        assert!(matches!(turn.shell_wait(progress, &json!([])), Some(ShellWait::Progress)));
        assert!(turn.shell_wait(answer, &json!([])).is_none());
        assert!(matches!(turn.shell_wait(progress, &plan), Some(ShellWait::Progress)));
        assert!(matches!(turn.shell_wait(answer, &plan), Some(ShellWait::Pending)));
        turn.shells.foreground_timeouts.insert("j".into());
        assert!(matches!(turn.shell_wait(progress, &json!([])), Some(ShellWait::Progress)));
        assert!(matches!(turn.shell_wait(answer, &json!([])), Some(ShellWait::Pending)));
    }
}
