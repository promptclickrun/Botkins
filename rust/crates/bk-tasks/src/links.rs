//! What the Task Board needs of other areas of the host.
//!
//! Jobs and worktrees, the outside Inbox, working notes, models and the router, script commands,
//! teamwork sessions and workflows are other crates. Each is a small trait here, named
//! for what it does, whose methods answer as a host without that area would. The host puts its
//! own in [`Links`] when it installs the board.

use std::sync::Arc;

use bk_base::{Error, Map, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_state::{Bot, State};

fn later<T: Send + 'static>(value: Result<T>) -> BoxFuture<Result<T>> {
    Box::pin(async move { value })
}

const NO_JOBS: &str = "Git worktrees and pull requests aren't available on this host.";

/// Working notes bots leave on tasks and projects (desktop/notes.mjs). The notes have a store of their own.
pub trait TaskNotes: Send + Sync {
    /// A task is moved to another project (`moving`) or goes away: its notes let go of it.
    fn remove_task(&self, _task: &Value, _moving: bool) {}
    /// The notes of a task as a bot reads them.
    fn of_task(&self, _task: &Value) -> Vec<Value> {
        Vec::new()
    }
    /// What a task's bot starts from beside the task: the notes on it, on what it waited on, and in its project. "" when there are none.
    fn brief(&self, _state: &State, _task: &Value, _bot: Option<&Bot>) -> String {
        String::new()
    }
}

/// The model catalog and the Botkins Router, for the model a task runs on.
pub trait ModelChoice: Send + Sync {
    /// Every model that can be chosen.
    fn catalog(&self, _ws: &Arc<Workspace>) -> BoxFuture<Result<Vec<Value>>> {
        later(Ok(Vec::new()))
    }
    /// A model checked against the catalog, as it is saved (`validateSelection`).
    fn validate_selection(&self, _catalog: &[Value], selection: &Value) -> Result<Value> {
        Ok(selection.clone())
    }
    /// The real model a router choice stands for, when it can say.
    fn router_model(&self, _own: &Value) -> Option<Value> {
        None
    }
    /// Whether the Botkins Router is on in these settings.
    fn router_ready(&self, _settings: &Value) -> bool {
        false
    }
    /// The owner is asked once whether a model chosen by a bot may stand. True when they agreed.
    fn confirm_delegation(&self, _ws: &Arc<Workspace>, _chat: &str, _run: &str, _selection: Option<&Value>, _about: String) -> BoxFuture<bool> {
        Box::pin(async { false })
    }
}

/// Script commands (desktop/script-commands.mjs): a task whose words are `/name words`.
pub trait ScriptTasks: Send + Sync {
    /// `{ name, args }` of the command a text invokes, when Botkins keeps one of that name. Asked with the state held.
    fn invocation(&self, _state: &State, _text: &str) -> Option<Value> {
        None
    }
    /// Asks the person whether a task may run the command. True when they agreed.
    fn approve(&self, _ws: &Arc<Workspace>, _bot: &str, _chat: &str, _invocation: &Value, _what: String, _about: Vec<String>) -> BoxFuture<bool> {
        Box::pin(async { false })
    }
}

/// Sessions a bot keeps for one task, Epic or project (desktop/teamwork.mjs).
pub trait ScopedSessions: Send + Sync {
    /// The task or Epic is gone: so are the sessions kept for it.
    fn forget(&self, _kind: &str, _id: &str) {}
}

/// Workflows, where a pipeline is kept (a workflow in pipeline mode).
pub trait PipelineStore: Send + Sync {
    /// A new pipeline, made with these fields. Gives the saved one.
    fn create(&self, state: &mut State, fields: Map, _by: &str) -> Result<Value> {
        let mut pipeline = Map::new();
        let now = bk_base::now_ms();
        pipeline.insert("id".into(), bk_base::uuid().into());
        pipeline.insert("name".into(), clamped(fields.get("name"), 80, true)?.into());
        pipeline.insert("description".into(), clamped(fields.get("description"), 500, false)?.into());
        pipeline.insert("enabled".into(), true.into());
        pipeline.insert("pausedAt".into(), Value::Null);
        for (key, value) in fields {
            // A workflow without a scope has no `projectId`.
            if key != "name" && key != "description" && !value.is_null() {
                pipeline.insert(key, value);
            }
        }
        pipeline.insert("createdAt".into(), now.into());
        pipeline.insert("updatedAt".into(), now.into());
        let value = Value::Object(pipeline);
        state.docs_mut(bk_state::Docs::Workflows).insert(0, value.clone());
        Ok(value)
    }
    /// A change to a pipeline. Gives the saved one.
    fn update(&self, state: &mut State, id: &str, fields: Map, _by: &str) -> Result<Value> {
        let Some(held) = state.doc_mut(bk_state::Docs::Workflows, id) else { return Err(Error::new("Workflow not found.")) };
        let name = fields.get("name").map(|name| clamped(Some(name), 80, true)).transpose()?;
        let description = fields.get("description").map(|text| clamped(Some(text), 500, false)).transpose()?;
        if let Some(object) = held.as_object_mut() {
            if let Some(name) = name {
                object.insert("name".into(), name.into());
            }
            if let Some(description) = description {
                object.insert("description".into(), description.into());
            }
            for (key, value) in fields {
                if key == "name" || key == "description" {
                    continue;
                }
                if value.is_null() {
                    object.shift_remove(&key);
                } else {
                    object.insert(key, value);
                }
            }
            object.insert("updatedAt".into(), bk_base::now_ms().into());
        }
        Ok(held.clone())
    }
    /// The workflow, or the sentence that says there is none.
    fn get(&self, state: &State, id: &str) -> Result<Value> {
        state.doc(bk_state::Docs::Workflows, id).cloned().ok_or_else(|| Error::new("Workflow not found."))
    }
    fn remove(&self, state: &mut State, id: &str) {
        state.docs_mut(bk_state::Docs::Workflows).retain(|workflow| workflow.get("id").and_then(Value::as_str) != Some(id));
    }
}

/// Jobs: the git worktree of a task, its branch and pull request (desktop/jobs.mjs, coordinator.mjs).
pub trait Jobs: Send + Sync {
    /// What a project's repository needs before a worktree: `{ repo, sha?, error?, hash?, approved? }`.
    fn setup_of(&self, _project: &str) -> BoxFuture<Result<Value>> {
        later(Ok(json!({"repo": false})))
    }
    /// Where a thread's pull request goes, when it is a GitHub repository with a signed-in `gh`: `{ repo }`.
    fn pull_request_target(&self, _thread: &str) -> BoxFuture<Result<Option<Value>>> {
        later(Ok(None))
    }
    /// Whether the thread's branch is merged already: `{ merged, url?, mergeCommit? }`.
    fn branch_merged(&self, _thread: &str, _target: Option<&Value>, _pr_url: Option<&str>) -> BoxFuture<Result<Value>> {
        later(Ok(json!({"merged": false})))
    }
    /// Opens or reuses the pull request: `{ url, empty? }`.
    fn open_pull_request(&self, _thread: &str, _title: &str, _body: &str, _pr_url: Option<&str>) -> BoxFuture<Result<Value>> {
        later(Err(Error::new(NO_JOBS)))
    }
    /// The required checks: `{ state: "pending" | "failed" | "passed" | "error", pendingNames?, checks?, summary?, message? }`.
    fn pull_request_checks(&self, _thread: &str, _url: &str, _repo: &str) -> BoxFuture<Result<Value>> {
        later(Err(Error::new(NO_JOBS)))
    }
    /// Merges the pull request: `{ ok, reason?, url?, mergeCommit?, alreadyMerged? }`.
    fn merge_pull_request(&self, _thread: &str, _url: &str, _repo: &str, _bypass_rules: bool) -> BoxFuture<Result<Value>> {
        later(Err(Error::new(NO_JOBS)))
    }
    /// A host can bind the checks to the merge and recheck the gate after
    /// waiting for GitHub. Unsupported hosts retain the existing merge path.
    fn merge_after_checks(
        &self,
        thread: &str,
        url: &str,
        repo: &str,
        bypass: bool,
        _checks: &Value,
        current: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> BoxFuture<Result<Value>> {
        if !current() {
            return later(Err(Error::new("Shipping stopped before the merge.")));
        }
        self.merge_pull_request(thread, url, repo, bypass)
    }
    /// Brings the branch into the person's checkout: `{ ok, conflicts?, commit? }`.
    fn bring_in(&self, _thread: &str, _note: Option<&str>) -> BoxFuture<Result<Value>> {
        later(Err(Error::new(NO_JOBS)))
    }
    /// Records that the thread's branch was merged: `{ url, repo, mergeCommit }`.
    fn mark_merged(&self, _thread: &str, _merged: Value) -> BoxFuture<Result<()>> {
        later(Ok(()))
    }
    /// How long a Ship stage waits for required checks, in milliseconds.
    fn check_max_wait_ms(&self) -> i64 {
        2 * 60 * 60_000
    }
    /// How often it looks at them while it waits.
    fn check_poll_ms(&self) -> i64 {
        15_000
    }
    /// Whether a job of this chat sets up, brings in or removes its worktree now.
    fn is_busy(&self, _chat: &str) -> bool {
        false
    }
    /// Starts a thread in a worktree of the project, like a coordinator's: `{ chatId, setupError? }`.
    fn start_thread(&self, _project: &str, _bot: &str, _prompt: &str, _title: &str, _turn: Map) -> BoxFuture<Result<Value>> {
        later(Err(Error::new(NO_JOBS)))
    }
    /// Hosts that return `prepared: true` leave the actual prompt to the
    /// board. Check the task between approved setup commands as well.
    fn prepare_prompt(&self, _thread: &str, _current: Arc<dyn Fn() -> bool + Send + Sync>) -> BoxFuture<bool> {
        Box::pin(async { false })
    }
    /// A chat of these bots in the project, which works in an open worktree afterwards.
    fn start_chat(&self, _bots: &[String], _project: &str) -> Result<String> {
        Err(Error::new(NO_JOBS))
    }
}

/// What an outside agent (desktop/external-work.mjs, the Inbox) does for tasks. Every method answers
/// as a host with no Inbox: nobody is there.
///
/// The board has the state while it works. A method that needs it to answer is given it, and never asks for it
/// a second time: that ends the work it was asked in. Only `cancel` and `watch` are asked with the state let go.
pub trait ExternalWork: Send + Sync {
    /// Whether outside agents are set up on this computer.
    fn enabled(&self) -> bool {
        false
    }
    /// Tells the board when the Inbox's requests change (`changed(false)`) or an agent's access changes (`changed(true)`). The board
    /// keeps the answer for as long as it listens; dropping it ends the watch. Nothing for a host without an Inbox.
    fn watch(&self, _changed: Arc<dyn Fn(bool) + Send + Sync>) -> Option<Box<dyn Send + Sync>> {
        None
    }
    /// The agent's name, when there is such an agent.
    fn name_of(&self, _principal: &str) -> Option<String> {
        None
    }
    /// The bounded mark that says a message is the agent's.
    fn attribution_of(&self, _principal: &str) -> Option<Value> {
        None
    }
    /// An agent named by an id, a reference or (when allowed) a name: `{ kind: "external", id }`.
    fn find_principal(&self, _reference: &Value, _allow_name: bool) -> Result<Value> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    /// Whether the agent, working through the bot, may read and write the task now. When it may: `{ bot: { id, name },
    /// principal: { profile: { name } }, attribution }`; when it may not, the error says why. Called while the state is held.
    fn check_access(&self, _state: &State, _principal: &str, _bot: &str, _project: Option<&str>, _task: &str) -> Result<Value> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    /// Which bot relays to the agent, in the shape of `check_access`. Called while the state is held.
    fn resolve_relay(&self, _state: &State, _principal: &str, _preferred: &[String], _project: Option<&str>, _task: &str) -> Result<Value> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    /// The chat that relays to the agent: the task's own when it is the relay bot's, else a new one. Called while the state is held.
    fn ensure_chat(&self, _state: &mut State, existing: Option<&str>, _bot: &str, _title: &str, _project: Option<&str>) -> String {
        existing.unwrap_or_default().to_owned()
    }
    /// Adds a message of or for the agent to a relay chat, with its attribution. Called while the state is held.
    fn append_message(&self, _state: &mut State, _chat: &str, _role: &str, _text: &str, _from: Option<&Value>, _meta: Value) {}
    /// The text with secrets taken out, as every output of the agent is.
    fn scrub(&self, text: &str) -> String {
        text.to_owned()
    }
    /// A cycle check before a task is handed to (or reviewed by) an agent.
    fn check_cycle(&self, _task: &Value, _principal: &str, _role: &str) -> Result<()> {
        Ok(())
    }
    /// Whether a run of an agent in `chat` may read this record with a tool. The caller has the state.
    fn check_read_tool(&self, _state: &State, _chat: &str, _run: &Value, _action: &str, _resource: &str, _project: Option<&str>) -> bool {
        false
    }
    /// Sends the request: `{ requestId, conversationId, threadId }`.
    #[allow(clippy::too_many_arguments)]
    fn send(&self, _state: &State, _principal: &str, _bot: &str, _chat: &str, _turn: &str, _text: &str, _key: &str, _attachments: &[Value]) -> Result<Value> {
        Err(Error::new("External agents are not configured on this computer."))
    }
    /// Cancels an open request. False when it could not be. Asked while the state is free.
    fn cancel(&self, _dispatch: &Value) -> bool {
        true
    }
    /// What came back for a request: `{ pending, events, revoked }` (`revoked` is a sentence).
    fn collect(&self, _state: &State, _dispatch: &Value) -> Value {
        json!({"pending": [], "events": [], "revoked": null})
    }
    fn ack_pending(&self, _state: &State, _pending: &[Value]) {}
    fn ack_settled(&self, _state: &State, _request_ids: &[String]) {}
    /// Reads files that `upload_attachments` may be asked for next, so that it doesn't have to while the state is held. They
    /// are ready for as long as the answer is kept. Asked while the state is free.
    fn ready_attachments(&self, _files: &[Value]) -> Option<Box<dyn Send + Sync>> {
        None
    }
    /// Files the agent may read, uploaded for it: `[{ name, … }]`.
    fn upload_attachments(&self, _state: &State, _principal: &str, _bot: &str, _files: &[Value]) -> Vec<Value> {
        Vec::new()
    }
    /// A reviewer's reply as a verdict: `{ decision: "approved" | "changes_requested" | null, note }`.
    fn parse_verdict(&self, reply: &str, _bot_name: &str) -> Value {
        json!({"decision": null, "note": reply})
    }
    /// The text without the leading "@bot".
    fn strip_mention(&self, text: &str, _bot_name: &str) -> String {
        bk_base::js::trim(text).to_owned()
    }
    /// The request's text with the agent's name in front, cut to what the Inbox takes.
    fn format_prompt(&self, name: &str, body: &str) -> String {
        format!("@{} {}", if bk_base::js::trim(name).is_empty() { "Agent" } else { bk_base::js::trim(name) }, bk_base::js::trim(body))
    }
    /// Whether a state of a request is its end.
    fn is_terminal(&self, state: &str) -> bool {
        matches!(state, "completed" | "failed" | "canceled" | "cancelled" | "rejected" | "expired")
    }
}

/// Everything the board takes from other areas.
#[derive(Clone)]
pub struct Links {
    pub notes: Arc<dyn TaskNotes>,
    pub models: Arc<dyn ModelChoice>,
    pub scripts: Arc<dyn ScriptTasks>,
    pub sessions: Arc<dyn ScopedSessions>,
    pub pipelines: Arc<dyn PipelineStore>,
    pub jobs: Arc<dyn Jobs>,
    pub external: Arc<dyn ExternalWork>,
}

struct Quiet;
impl TaskNotes for Quiet {}
impl ModelChoice for Quiet {}
impl ScriptTasks for Quiet {}
impl ScopedSessions for Quiet {}
impl PipelineStore for Quiet {}
impl Jobs for Quiet {}
impl ExternalWork for Quiet {}

impl Default for Links {
    fn default() -> Self {
        let quiet = Arc::new(Quiet);
        Self {
            notes: quiet.clone(),
            models: quiet.clone(),
            scripts: quiet.clone(),
            sessions: quiet.clone(),
            pipelines: quiet.clone(),
            jobs: quiet.clone(),
            external: quiet,
        }
    }
}

/// A workflow's name or description as it is kept: trimmed and cut at `most` characters; a name must not be empty.
fn clamped(value: Option<&Value>, most: usize, required: bool) -> Result<String> {
    let text: String = value.and_then(Value::as_str).map(|text| text.trim().chars().take(most).collect()).unwrap_or_default();
    if required && text.is_empty() {
        return Err(Error::new("Workflow name is required."));
    }
    Ok(text)
}
