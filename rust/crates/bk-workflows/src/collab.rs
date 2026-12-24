//! What workflows ask of the other parts of the host.
//!
//! workflows.mjs calls into GitHub, the outside agents, the channels, the Task Board and the model
//! lists. Each is a small trait here with an answer for a host without it; whoever wires the host
//! puts the real one in with `Workflows::set_*`. The ones that only compute (the lineage of an
//! outside request, the cycle checks) have their answers here.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_core::{BoxFuture, Workspace};
use bk_state::State;

/// The most hops an outside agent's request may make through workflows.
pub const MAX_EXTERNAL_HOPS: usize = 8;
/// How many channel destinations a notification step names.
pub const MAX_NOTIFY_CHANNELS: usize = 10;

/// GitHub triggers and the GitHub output step, which another crate owns.
pub trait Github: Send + Sync {
    /// A GitHub trigger's config as it is kept.
    fn normalize_trigger_config(&self, config: &Value) -> Value {
        config.clone()
    }
    /// The workflows that watch repositories changed.
    fn repos_changed(&self) {}
    /// The state was opened: brings the GitHub stores and the mention handles up to date.
    fn migrate(&self, _state: &mut State) {}
    /// A run is over: the next delivery that waited for it can start.
    fn run_settled(&self, _ws: &Arc<Workspace>, _run: &Value) {}
    /// Whether a workflow's GitHub binding was revoked, as the snapshot shows it.
    fn revoked(&self, _state: &State, _workflow: &Value) -> Option<Value> {
        None
    }
    /// Runs a GitHub output step, with a way to ask the model for the parts it writes.
    fn output(&self, _ws: &Arc<Workspace>, _input: GithubOutput, _model: AskModel) -> BoxFuture<std::result::Result<Value, Failure>> {
        Box::pin(async { Err(Failure { message: "GitHub is not available on this host.".into(), code: None, uncertain: None }) })
    }
}

/// Asks the step's model one thing, with no tools.
pub type AskModel = Arc<dyn Fn(String) -> BoxFuture<Result<String>> + Send + Sync>;

/// What a GitHub output step is given.
#[derive(Clone, Debug)]
pub struct GithubOutput {
    pub workflow: Value,
    pub run: Value,
    pub node: Value,
    /// How many times the run was retried.
    pub pass: i64,
    pub allow_uncertain_retry: bool,
}

/// How a step that talks to the outside failed.
#[derive(Clone, Debug)]
pub struct Failure {
    pub message: String,
    pub code: Option<String>,
    /// The action may have happened: `{ action, repository, number, pullRequest, url }`. A retry could do it twice.
    pub uncertain: Option<Value>,
}

/// What a relay needs to find the bot an outside agent's step runs through.
#[derive(Clone, Debug, Default)]
pub struct RelayRequest {
    pub principal_id: String,
    pub explicit_bot_id: Option<String>,
    pub preferred_bot_ids: Vec<String>,
    pub project_id: Option<String>,
    pub workflow_id: String,
}

/// What an outside agent may do here, once its grants were checked.
#[derive(Clone, Debug, Default)]
pub struct ExternalAccess {
    pub bot_id: String,
    pub bot_name: String,
    /// The agent's name as the inbox keeps it.
    pub principal_name: String,
    /// How its messages are marked in a chat.
    pub attribution: Value,
}

/// What was sent to an outside agent.
#[derive(Clone, Debug, Default)]
pub struct Receipt {
    pub request_id: String,
    pub conversation_id: Value,
    pub thread_id: Value,
}

/// A request to an outside agent.
#[derive(Clone, Debug, Default)]
pub struct Outgoing {
    pub principal_id: String,
    pub bot_id: String,
    pub chat_id: String,
    pub turn_id: String,
    pub text: String,
    pub idempotency_key: String,
    pub conversation_id: Option<Value>,
    pub thread_id: Option<Value>,
}

/// What an outside agent answered since the last look.
#[derive(Clone, Debug, Default)]
pub struct Updates {
    pub pending_items: Vec<Value>,
    pub events: Vec<Value>,
    pub revoked_error: Option<String>,
}

/// Work for agents outside of Botkins. Another crate owns the inbox.
pub trait ExternalWork: Send + Sync {
    /// Whether outside agents are set up on this computer.
    fn enabled(&self) -> bool {
        false
    }
    /// Refuses when the agent isn't one of the computer's.
    fn find_principal(&self, _state: &State, _id: &str) -> Result<()> {
        Err(Error::new("External agent not found."))
    }
    fn actor_name(&self, _state: &State, _id: &str) -> Option<String> {
        None
    }
    /// The bot an outside agent's step runs through, with the grants checked. The reason when it can't.
    fn resolve_relay(&self, _ws: &Arc<Workspace>, _request: &RelayRequest) -> std::result::Result<ExternalAccess, String> {
        Err("External agents are not configured on this computer.".into())
    }
    /// Checks the live grants of a running step again.
    fn check_access(
        &self,
        _ws: &Arc<Workspace>,
        _principal_id: &str,
        _bot_id: &str,
        _project_id: Option<&str>,
        _workflow_id: &str,
    ) -> std::result::Result<ExternalAccess, String> {
        Err("External agents are not configured on this computer.".into())
    }
    /// The chat the work is shown in, made when there is none.
    fn ensure_chat(&self, _ws: &Arc<Workspace>, _bot_id: &str, _title: &str, _project_id: Option<&str>, _workflow_id: &str) -> Result<String> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    fn send(&self, _ws: &Arc<Workspace>, _outgoing: Outgoing) -> Result<Receipt> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    /// Adds a message to the chat with its attribution: `{ role, text, from?, meta }`.
    fn append_message(&self, _ws: &Arc<Workspace>, _chat_id: &str, _message: Value) {}
    fn cancel(&self, _ws: &Arc<Workspace>, _dispatch: &Value) {}
    /// Tells `changed` when what an agent may do changed (`true`), or when the Inbox heard from one (`false`), for as long
    /// as what this gives is held.
    fn watch(&self, _changed: Arc<dyn Fn(bool) + Send + Sync>) -> Option<Box<dyn Send + Sync>> {
        None
    }
    fn collect_updates(&self, _ws: &Arc<Workspace>, _dispatch: &Value) -> Updates {
        Updates::default()
    }
    fn ack_pending(&self, _ws: &Arc<Workspace>, _items: &[Value]) {}
    fn ack_settled(&self, _ws: &Arc<Workspace>, _request_ids: &[String]) {}
    /// Whether the outside agent a turn runs for may do this to this resource (`ws.inbox.allows`).
    fn allows(&self, _ws: &Arc<Workspace>, _turn: &Arc<bk_core::Turn>, _action: &str, _resource: &str) -> bool {
        false
    }
    /// An outside agent named in a task: `external:<id>` or `@name` resolved to `{ kind, id }`.
    /// Asked without the state held: looking may open the Inbox. None when outside agents are off or none matches a name.
    fn find_by_ref(&self, _reference: &str, _allow_name: bool) -> Result<Option<Value>> {
        Err(Error::new("External agent not found."))
    }
}

/// Channels (Slack, Discord, iMessage) that a notification step reaches.
pub trait NotifyChannels: Send + Sync {
    /// The destinations the owner chose, checked against the connections in `state`, keeping `keep`. An error says which
    /// one its connection doesn't serve. Without channels, none are kept.
    fn check_notify_targets(&self, _state: &State, _wanted: &[Value], _keep: &[Value]) -> Result<Vec<Value>> {
        Ok(Vec::new())
    }
    /// Whether notifications can be sent to channels at all.
    fn can_notify(&self) -> bool {
        false
    }
    /// Sends a notification: one `{ ok, reason? ... }` for each target.
    fn notify_workflow_step(&self, _targets: &[Value], _title: &str, _body: &str, _run_id: &str) -> BoxFuture<Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
}

/// What the model lists and the provider registry say.
pub trait ModelCatalog: Send + Sync {
    /// The provider a model without one runs on.
    fn default_provider(&self) -> Option<String> {
        None
    }
    fn has_provider(&self, _id: &str) -> bool {
        false
    }
}

/// Saved secrets: what must never show up in a step's reply, and the credentials a step may use.
pub trait Secrets: Send + Sync {
    /// Takes the secrets that were typed in recently out of a text.
    fn scrub_recent(&self, text: &str) -> String {
        text.to_owned()
    }
    /// Takes the secrets of the host out of a text.
    fn scrub_output(&self, text: &str) -> String {
        text.to_owned()
    }
    /// The uses of credentials by a step, as the grants audit them: newest first, up to 25.
    fn credential_audit(&self, _run_id: &str, _node_id: &str) -> Vec<Value> {
        Vec::new()
    }
    /// Whether the saved credentials are ready to be read.
    fn credentials_ready(&self) -> bool {
        false
    }
    /// The saved credentials a workflow step may be given, for the picker (`workflowChoices`).
    fn workflow_choices(&self, _input: &Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("Saved credentials are not ready yet.")) })
    }
    /// A saved credential by its id, or nothing.
    fn credential(&self, _id: &str) -> BoxFuture<Result<Option<Value>>> {
        Box::pin(async { Ok(None) })
    }
}

/// What the Decision model answered about a gated step.
#[derive(Clone, Debug, Default)]
pub struct GateVerdict {
    /// How sure it is that the step has to run, 0 to 1.
    pub needs: f64,
    pub latency_ms: Value,
    pub call_id: Option<String>,
}

/// The Decision model that gates agent steps.
pub trait Decisions: Send + Sync {
    /// Whether a gate can ask anything.
    fn can_ask(&self) -> bool {
        false
    }
    fn ask(&self, _ws: &Arc<Workspace>, _model: &Value, _state: Value, _questions: Value, _about: Value) -> BoxFuture<Result<GateVerdict>> {
        Box::pin(async { Err(Error::new("The decision model is not available.")) })
    }
    /// The turn a skipped step avoids, as an estimate.
    fn avoided_turn(&self, _ws: &Arc<Workspace>, _bot_id: &str, _workflow_id: &str, _node_id: &str) -> Option<Value> {
        None
    }
    fn mark_avoided(&self, _ws: &Arc<Workspace>, _call_id: &str, _avoided: Value) {}
}

/// Today's feed, ideas and goals.
pub trait Board: Send + Sync {
    /// Posts an item and gives it back.
    fn post(&self, _ws: &Arc<Workspace>, _bot_id: &str, _item: Value) -> Result<Value> {
        Err(Error::new("Today isn't available here."))
    }
}

/// The Task Board, its pipelines and its working notes, for a task output step.
pub trait TaskBoard: Send + Sync {
    /// A task by id. Refuses when there is none.
    fn get(&self, _state: &State, _id: &str) -> Result<Value> {
        Err(Error::new("Task not found."))
    }
    /// The people a task can name: `{ id, name }`.
    fn people(&self, _state: &State) -> Vec<Value> {
        Vec::new()
    }
    /// Makes or changes a task, and gives its id.
    fn save(&self, _ws: &Arc<Workspace>, _input: Value, _by: &str) -> Result<String> {
        Err(Error::new("The Task Board isn't available here."))
    }
    /// Moves a task to a lane. Answers once the move is made: a move that decides a pipeline's gate waits for that
    /// decision, and fails with its reason when it is refused. The JavaScript step doesn't wait, and shows such a move as made.
    fn move_to(&self, _ws: &Arc<Workspace>, _id: &str, _status: &str, _note: &str, _lineage: &Value) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::new("The Task Board isn't available here.")) })
    }
    fn is_stopped_idle(&self, _state: &State, _task: &Value) -> bool {
        false
    }
    /// Whether the task is on a pipeline.
    fn has_pipeline(&self, _state: &State, _task: &Value) -> bool {
        false
    }
    /// Moves a task to a stage of its pipeline.
    fn move_to_stage(&self, _ws: &Arc<Workspace>, _id: &str, _stage: &str, _note: &str, _lineage: &Value) -> Result<()> {
        Err(Error::new("The Task Board isn't available here."))
    }
    /// The name of a task's stage.
    fn stage_name(&self, _state: &State, _task: &Value) -> Option<String> {
        None
    }
    /// Adds a working note to a task. The note's id, when it has one. Refuses when notes aren't available.
    fn add_note(&self, _ws: &Arc<Workspace>, _kind: &str, _text: &str, _bot_id: &str, _task: &Value, _workflow_run_id: &str) -> Result<Option<String>> {
        Err(Error::new("Working notes aren't available."))
    }
}

/// Everything workflows asks of the rest of the host.
#[derive(Clone)]
pub struct Around {
    pub github: Arc<dyn Github>,
    pub external: Arc<dyn ExternalWork>,
    pub channels: Arc<dyn NotifyChannels>,
    pub models: Arc<dyn ModelCatalog>,
    pub secrets: Arc<dyn Secrets>,
    pub decisions: Arc<dyn Decisions>,
    pub board: Arc<dyn Board>,
    pub tasks: Arc<dyn TaskBoard>,
}

struct Nothing;
impl Github for Nothing {}
impl ExternalWork for Nothing {}
impl NotifyChannels for Nothing {}
impl ModelCatalog for Nothing {}
impl Secrets for Nothing {}
impl Decisions for Nothing {}
impl Board for Nothing {}
impl TaskBoard for Nothing {}

impl Default for Around {
    fn default() -> Self {
        let nothing = Arc::new(Nothing);
        Self {
            github: nothing.clone(),
            external: nothing.clone(),
            channels: nothing.clone(),
            models: nothing.clone(),
            secrets: nothing.clone(),
            decisions: nothing.clone(),
            board: nothing.clone(),
            tasks: nothing,
        }
    }
}

/// What `cleanText` of the channels makes of a value: text without control characters, trimmed and cut.
fn clean_text(value: &str, max: usize) -> String {
    let stripped: String = value.chars().filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}')).collect();
    js::head(js::trim(&stripped), max).to_owned()
}

fn channel_key(target: &Value) -> String {
    format!("{}\0{}\0{}", js::string(target.at("connectionId")), js::string(target.at("conversationId")), target.text("threadId").unwrap_or_default())
}

/// `cleanNotifyChannels`: a list of destinations to their shape only. Malformed and repeated ones are dropped.
pub fn clean_notify_channels(raw: &Value) -> Result<Vec<Value>> {
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = raw.as_array() else { refuse!("Channel destinations must be a list.") };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if !item.is_object() {
            continue;
        }
        let text = |key: &str, max: usize| clean_text(&if item.at(key).is_null() { String::new() } else { js::string(item.at(key)) }, max);
        let (connection, conversation, thread) = (text("connectionId", 80), text("conversationId", 200), text("threadId", 200));
        if connection.is_empty() || conversation.is_empty() {
            continue;
        }
        if !seen.insert(format!("{connection}\0{conversation}\0{thread}")) {
            continue;
        }
        let mut target = Map::new();
        target.insert("connectionId".into(), connection.into());
        target.insert("conversationId".into(), conversation.into());
        if !thread.is_empty() {
            target.insert("threadId".into(), thread.into());
        }
        out.push(Value::Object(target));
    }
    if out.len() > MAX_NOTIFY_CHANNELS {
        refuse!("Choose at most {MAX_NOTIFY_CHANNELS} channel destinations.");
    }
    Ok(out)
}

/// Whether every destination of `next` is already in `before`.
pub fn only_keeps_notify_channels(before: &[Value], next: &[Value]) -> bool {
    let had: std::collections::HashSet<String> = before.iter().map(channel_key).collect();
    next.iter().all(|target| had.contains(&channel_key(target)))
}

/// What an outside request went through: how deep, and which workflows, tasks and agents.
pub fn normalize_lineage(raw: &Value) -> Value {
    if !raw.is_object() {
        return json!({"depth": 0, "workflows": [], "tasks": [], "actors": []});
    }
    let clean = |key: &str| -> Vec<Value> {
        let mut seen: Vec<String> = Vec::new();
        for item in raw.list(key).iter().filter_map(Value::as_str).map(js::trim).filter(|text| !text.is_empty()) {
            if !seen.iter().any(|known| known == item) {
                seen.push(item.to_owned());
            }
        }
        let skip = seen.len().saturating_sub(32);
        seen.into_iter().skip(skip).map(Value::String).collect()
    };
    let depth = raw.at("depth").as_i64().filter(|depth| *depth > 0).unwrap_or(0);
    json!({"depth": depth, "workflows": clean("workflows"), "tasks": clean("tasks"), "actors": clean("actors")})
}

/// The lineage one hop further, with the workflow, task and agent that made it.
pub fn advance_lineage(raw: &Value, workflow: Option<&str>, task: Option<&str>, actor: Option<&str>) -> Value {
    let previous = normalize_lineage(raw);
    let add = |key: &str, value: Option<&str>| -> Vec<Value> {
        let mut list = previous.list(key).to_vec();
        if let Some(value) = value.filter(|value| !value.is_empty())
            && !list.iter().any(|known| known.as_str() == Some(value))
        {
            list.push(Value::String(value.to_owned()));
            let skip = list.len().saturating_sub(32);
            list.drain(..skip);
        }
        list
    };
    json!({"depth": previous.whole("depth").unwrap_or(0) + 1, "workflows": add("workflows", workflow), "tasks": add("tasks", task), "actors": add("actors", actor)})
}

/// Blocks a task-triggered workflow from re-entering a workflow already in the task's lineage.
pub fn check_workflow_trigger_cycle(workflow_id: &str, task: &Value) -> std::result::Result<(), &'static str> {
    let lineage = normalize_lineage(task.at("externalLineage"));
    if lineage.list("workflows").iter().any(|id| id.as_str() == Some(workflow_id)) {
        return Err("Blocked recursive workflow cycle through task updates.");
    }
    if lineage.whole("depth").unwrap_or(0) >= MAX_EXTERNAL_HOPS as i64 {
        return Err("Blocked workflow trigger: maximum external handoff depth reached.");
    }
    Ok(())
}

/// Blocks a workflow's task-output step from cycling back into a task already in its run's lineage.
pub fn check_workflow_output_task_cycle(run: &Value, task_id: Option<&str>, action: &str) -> std::result::Result<(), String> {
    let lineage = normalize_lineage(run.at("lineage"));
    if lineage.whole("depth").unwrap_or(0) >= MAX_EXTERNAL_HOPS as i64 {
        return Err("Blocked task update: maximum external handoff depth reached.".into());
    }
    if let Some(task_id) = task_id.filter(|id| !id.is_empty())
        && lineage.list("tasks").iter().any(|id| id.as_str() == Some(task_id))
        && (action == "move" || action == "assign")
    {
        return Err(format!("Blocked workflow-to-task cycle on task {task_id}."));
    }
    Ok(())
}

/// The most an outside agent's prompt may weigh.
pub const MAX_EXTERNAL_PROMPT_BYTES: usize = 60_000;

/// `@Name ` and the body, cut to the byte budget of the inbox.
pub fn format_external_prompt(principal_name: &str, body: &str) -> String {
    let name = js::trim(principal_name);
    let prefix = format!("@{} ", if name.is_empty() { "Agent" } else { name });
    let full = format!("{prefix}{}", js::trim(body));
    if full.len() <= MAX_EXTERNAL_PROMPT_BYTES {
        return full;
    }
    let suffix = "\n… (truncated)";
    let budget = MAX_EXTERNAL_PROMPT_BYTES.saturating_sub(suffix.len()).max(256);
    let mut out: Vec<u16> = full.encode_utf16().collect();
    let prefix_len = prefix.encode_utf16().count();
    let weight = |units: &[u16]| String::from_utf16_lossy(units).len();
    while weight(&out) > budget && out.len() > prefix_len {
        let excess = weight(&out) - budget;
        let cut = (excess.div_ceil(2)).max(1);
        out.truncate(prefix_len.max(out.len().saturating_sub(cut)));
    }
    format!("{}{suffix}", js::trim_end(&String::from_utf16_lossy(&out)))
}

/// Takes the leading `@BotName` off an outside agent's message.
pub fn strip_leading_mention(text: &str, bot_name: &str) -> String {
    let raw = js::trim(text);
    if raw.is_empty() || bot_name.is_empty() {
        return raw.to_owned();
    }
    let target = format!("@{}", bot_name.to_lowercase());
    let lower = raw.to_lowercase();
    if !lower.starts_with(&target) {
        return raw.to_owned();
    }
    let end = js::len(&target);
    let boundary = js::slice(raw, end, end + 1);
    if boundary.chars().next().is_some_and(|boundary| !(js::is_space(boundary) || ",:;.!?".contains(boundary))) {
        return raw.to_owned();
    }
    let rest = js::slice(raw, end, js::len(raw));
    js::trim(rest.trim_start_matches(|c: char| js::is_space(c) || ",:;.-".contains(c))).to_owned()
}

/// Whether an outside agent's request ended.
pub fn is_terminal_external_state(state: &str) -> bool {
    ["completed", "declined", "failed", "cancelled"].contains(&state)
}

/// How a workflow step is told apart from other work an outside agent has: `external:` and the agent's id.
pub fn external_by_ref(id: &str) -> String {
    format!("external:{id}")
}

/// Whether an actor is an outside agent.
pub fn is_external_actor(actor: &Value) -> bool {
    actor.is_object() && actor.text("kind") == Some("external") && actor.text("id").is_some_and(|id| !js::trim(id).is_empty())
}
