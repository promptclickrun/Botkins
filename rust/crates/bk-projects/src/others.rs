//! What this crate needs from the parts of the host that are written elsewhere: artifacts, the Task
//! Board with its pipelines and workflows, the wiki, the GitHub command line and the decision
//! models. Each is a small trait whose methods do nothing when the part is not there, so a host
//! without it still works: it only does less.

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Map, Result, Value};
use bk_core::BoxFuture;
use bk_state::{Chat, State};

/// The artifacts a person attached to projects (the index of desktop/artifacts.mjs).
pub trait Artifacts: Send + Sync {
    /// Whether the index holds this id. A look at the index alone: no file is read and no state is needed.
    fn indexed(&self, _id: &str) -> bool {
        false
    }
    /// The artifact with this id as `{ id, path?, ... }`, when its file and bot are still there. It reads the
    /// file. `state` is the one the caller already holds: never take it again.
    fn entry(&self, _state: &State, _id: &str) -> Option<Value> {
        None
    }
    /// The ids of every artifact kept at this path, from the index. Reads no file.
    fn with_path(&self, _path: &str) -> Vec<String> {
        Vec::new()
    }
}

/// What a project asks of the Task Board, its pipelines, its workflows and the team's own record
/// of what is shared.
pub trait Board: Send + Sync {
    /// A to-do of a project is the same as a task: `action` is "upsert" or "delete".
    fn sync_todo_task(&self, _state: &mut State, _project: &str, _todo: &Value, _action: &str) {}
    /// The stage a task in a pipeline has reached.
    fn stage_name(&self, _state: &State, _task: &Value) -> Option<String> {
        None
    }
    /// The bot that reviews a task for its orchestrator.
    fn orchestrator_bot_id(&self, _state: &State, _task: &Value) -> Option<String> {
        None
    }
    /// A project goes: what the team shared about it is forgotten.
    fn forget_project(&self, _state: &mut State, _project: &str) {}
    /// Whether a task invokes a script command, which the Inbox leaves alone.
    fn is_invocation(&self, _state: &State, _task: &Value) -> bool {
        false
    }
    /// Whether the task's pipeline owns the gate it waits at.
    fn owns_gate(&self, _state: &State, _task: &Value) -> bool {
        false
    }
    /// Whether the task needs this person in particular (a role of the epic or the project).
    fn needs_person(&self, _task: &Value, _person: &str, _epic: Option<&Value>, _project: &Value) -> bool {
        false
    }
    /// Moves a task to a status, for a bot's Inbox.
    fn move_task(&self, _ws: &Arc<bk_core::Workspace>, _task: &str, _status: &str, _by: &str, _note: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::new("The Task Board is not available on this host.")) })
    }
    /// Reviews a task: "approved" or "changes_requested".
    fn review_task(&self, _ws: &Arc<bk_core::Workspace>, _task: &str, _decision: &str, _by: &str, _note: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::new("The Task Board is not available on this host.")) })
    }
    /// A workflow's pending approval is answered: `approved` or `rejected`.
    fn respond_approval(&self, _ws: &Arc<bk_core::Workspace>, _run: &str, _node: &str, _decision: &str, _note: &str, _by: &str) -> Result<Value> {
        Err(Error::new("Workflows are not available on this host."))
    }
}

/// The shared wiki.
pub trait Wiki: Send + Sync {
    /// The wiki pages of a project, matching a query.
    fn project_pages(&self, _project: &Value, _query: Option<&str>) -> Vec<Value> {
        Vec::new()
    }
}

/// What the GitHub command line answered.
#[derive(Clone, Debug, Default)]
pub struct GhRan {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// Runs the GitHub command line (`gh`), never failing.
pub trait Gh: Send + Sync {
    fn run(&self, args: Vec<String>, cwd: Option<PathBuf>) -> BoxFuture<GhRan>;
}

/// What the decision models answered a routing question, as the project chat uses it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Verdict {
    pub bot_id: String,
    pub specialist: bool,
    pub reason: String,
    /// What each option got, by bot id.
    pub probabilities: Vec<(String, f64)>,
    pub planning: f64,
    pub latency_ms: f64,
    pub input_tokens: f64,
    pub cost: Option<f64>,
    /// The id the call's usage was kept under, for its saving.
    pub call_id: Option<String>,
}

/// The decision-model routing of a project ("decision-routing-v1", desktop/decisions.mjs). The
/// request to the model itself is the implementer's.
pub trait Decisions: Send + Sync {
    /// A routing setting as saved, checked: `{ model, threshold, gateWakes }` or nothing.
    fn routing_field(&self, _value: &Value) -> Result<Option<Value>> {
        Ok(None)
    }
    /// The routing in force for a project: `{ model: { provider, model }, threshold, gateWakes }`.
    fn routing_of(&self, _project: &Value, _settings: &Value) -> Option<Value> {
        None
    }
    /// Asks which of these bots should answer the message. `state` is what the model reads.
    fn route(&self, _routing: &Value, _request: &RouteRequest) -> BoxFuture<Result<Verdict>> {
        Box::pin(async { Err(Error::coded("DECISION_FAILED", "No decision model is available.")) })
    }
    /// Whether the unseen result cards need nothing from the coordinator: the model's chance that
    /// they do, with the call's latency in milliseconds and its usage id.
    fn wake_needs(&self, _routing: &Value, _project: &Value, _cards: &[Value], _bot: &str) -> BoxFuture<Result<WakeAnswer>> {
        Box::pin(async { Err(Error::coded("DECISION_FAILED", "No decision model is available.")) })
    }
    /// What the call that was skipped would have cost, kept with its usage.
    fn mark_avoided(&self, _call_id: &str, _avoided: Option<Value>) {}
}

/// What a channel asks of the chats and their sessions ("channel-work-v1").
pub trait Conversations: Send + Sync {
    /// Edits a topic channel: its bots with the Lead first, its name and its purpose.
    fn update_topic_channel(&self, _ws: &Arc<bk_core::Workspace>, _chat: &str, _bots: &Value, _title: &Value, _purpose: &Value) -> Result<()> {
        Err(Error::new("Channels are not available on this host."))
    }
    /// Bots were taken out of a project's conversation: what their sessions were told is forgotten and the sessions
    /// are deleted. Each record is a member's own, with the id its session has when the record names none.
    fn members_left(&self, _ws: &Arc<bk_core::Workspace>, _chat: &str, _bots: &[String], _records: Vec<(Value, String)>) {}
}

/// Where a channel's repository is reached. The default is GitHub.
pub trait Hosting: Send + Sync {
    /// The `owner/name` a remote URL names.
    fn identify(&self, url: &str) -> Option<String> {
        crate::jobs::github_repo_of(url)
    }
    /// The URL the branches of a repository are read from before there is a checkout.
    fn url_of(&self, repository: &str) -> String {
        format!("https://github.com/{repository}.git")
    }
    /// Clones a repository into a folder under `parent` and gives that folder.
    fn checkout(&self, repository: String, parent: PathBuf) -> BoxFuture<Result<PathBuf>> {
        Box::pin(async move {
            let repository = Value::from(repository);
            crate::clone::clone_project_repository(&repository, Some(&parent.to_string_lossy()), |folder| Ok(folder.to_path_buf())).await
        })
    }
}

/// What a message is asked of the routing model with.
#[derive(Clone, Debug, Default)]
pub struct RouteRequest {
    pub project: Value,
    pub coordinator: Value,
    pub bots: Vec<Value>,
    /// The last messages of the chat: `{ from, text }`.
    pub recent: Vec<Value>,
    pub message: String,
    pub kind: &'static str,
    pub project_id: String,
    pub bot_id: String,
}

/// The wake question's answer.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WakeAnswer {
    pub needs_coordinator: f64,
    pub latency_ms: f64,
    pub call_id: Option<String>,
}

/// What a turn is told when it should leave a plan (desktop/chat-plan.mjs `leavePlan`).
pub type LeavePlan = Arc<dyn Fn(&mut Chat) + Send + Sync>;

/// What a project's setup commands are run through: the computer's supervised runner, when there is one.
pub trait Supervisor: Send + Sync {
    /// Runs a command of a job's setup. `None` means: run it plainly. The result is the exit code.
    fn run(&self, _command: &str, _cwd: &std::path::Path, _env: &[(String, String)], _context: &Map) -> Option<BoxFuture<Result<SetupRan>>> {
        None
    }
}

/// How a supervised command ended.
#[derive(Clone, Debug, Default)]
pub struct SetupRan {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// Everything this crate takes from elsewhere. Each part has a do-nothing default.
#[derive(Clone)]
pub struct Others {
    pub artifacts: Arc<dyn Artifacts>,
    pub board: Arc<dyn Board>,
    pub wiki: Arc<dyn Wiki>,
    pub decisions: Arc<dyn Decisions>,
    pub supervisor: Arc<dyn Supervisor>,
    pub conversations: Arc<dyn Conversations>,
    pub hosting: Arc<dyn Hosting>,
    /// `None` runs the real `gh`.
    pub gh: Option<Arc<dyn Gh>>,
    /// Leaves a chat's plan. The default only drops the plan from the chat.
    pub leave_plan: LeavePlan,
    /// Looks again at what outside agents may reach after access changed (`inbox.recheckAccess`).
    pub recheck_access: Arc<dyn Fn() + Send + Sync>,
}

struct Nothing;
impl Artifacts for Nothing {}
impl Board for Nothing {}
impl Wiki for Nothing {}
impl Decisions for Nothing {}
impl Supervisor for Nothing {}
impl Conversations for Nothing {}
impl Hosting for Nothing {}

impl Default for Others {
    fn default() -> Self {
        Self {
            artifacts: Arc::new(Nothing),
            board: Arc::new(Nothing),
            wiki: Arc::new(Nothing),
            decisions: Arc::new(Nothing),
            supervisor: Arc::new(Nothing),
            conversations: Arc::new(Nothing),
            hosting: Arc::new(Nothing),
            gh: None,
            leave_plan: Arc::new(|chat| {
                chat.extra.shift_remove("planning");
            }),
            recheck_access: Arc::new(|| {}),
        }
    }
}
