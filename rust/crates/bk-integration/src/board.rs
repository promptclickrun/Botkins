//! Project to-dos, the Task Board and live updates in desktop/{projects,tasks,teamwork}.mjs.
//! Install together so the board a project writes is the one the dispatcher and teammates see.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::{BoxFuture, Registry, Turn, Workspace};
use bk_projects::{
    browse::Folders,
    feature::{self, ProjectsFeature},
    others::{self, Others},
    prs::PullRequests,
};
use bk_state::State;
use bk_tasks::{
    Tasks,
    board::MoveOpts,
    cx,
    links::{Links, ModelChoice},
    pipelines,
    text::STOP_IDLE_MS,
};
use bk_team::task_roles::{TaskContext, task_needs_specific_person};
use bk_teamwork::{
    Hub,
    port::{self, LiveUpdate, Ports},
};

use crate::task_links::{self, Sessions};

/// The workflow engine's respond_approval, called with run, node, decision, note and delegate.
pub type Approval = Arc<dyn Fn(&str, &str, &Value, &Value, &str) -> Result<Value> + Send + Sync>;

/// The features to retain for other adapters after installation.
pub struct Installed {
    pub projects: Arc<ProjectsFeature>,
    pub tasks: Arc<Tasks>,
    pub teamwork: Arc<Hub>,
}

/// The workspace supplies its remaining ports, including the engine, approvals and response delivery.
pub struct Bindings {
    pub others: Others,
    pub links: Links,
    pub ports: Ports,
    pub folders: Folders,
    pub pull_requests: PullRequests,
    pub approve: Approval,
    pub router_ready: fn(&Value) -> bool,
}

/// Register once, before publishing the registry or starting any feature.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, bindings: Bindings) -> Installed {
    let Bindings { mut others, mut links, mut ports, folders, pull_requests, approve, router_ready } = bindings;
    // A once-only weak back edge. No feature owns the board it calls back into.
    let board = Arc::new(TeamBoard { tasks: OnceLock::new(), mcp: ports.board });
    ports.board = board.clone();
    ports.steering = Arc::new(Steer);
    links.models = Arc::new(Choices { router: ports.router.clone(), rules: ports.rules.clone(), router_ready });
    let teamwork = Hub::new(ports);
    let sessions = Arc::new(Sessions { ws: Arc::downgrade(ws), hub: teamwork.clone() });
    others.board = Arc::new(ProjectBoard { board: board.clone(), sessions: sessions.clone(), approve });
    let projects = feature::install_with(ws, registry, others, folders, pull_requests);
    task_links::connect(&mut links, ws, projects.clone(), sessions);
    let tasks = bk_tasks::install_with(ws, registry, links, STOP_IDLE_MS);
    board.tasks.set(Arc::downgrade(&tasks)).expect("a fresh task board");
    teamwork.install(ws, registry);
    Installed { projects, tasks, teamwork }
}

/// The tasks MCP servers took on, as teamwork's list of background work has them.
pub struct McpTaskRows(pub Arc<bk_mcp::tasks::McpTasks>);

impl port::Board for McpTaskRows {
    fn mcp_rows(&self, ws: &Workspace, state: &State) -> Vec<Value> {
        self.0.rows(ws, state)
    }
    fn mcp_detail(&self, ws: &Arc<Workspace>, chat: &str, id: &str) -> Option<Value> {
        self.0.detail(ws, chat, id)
    }
    fn mcp_deliver(&self, ws: &Arc<Workspace>, chat: &str) -> bool {
        self.0.deliver(ws, chat)
    }
}

struct TeamBoard {
    tasks: OnceLock<Weak<Tasks>>,
    mcp: Arc<dyn port::Board>,
}

impl TeamBoard {
    fn get(&self) -> Option<Arc<Tasks>> {
        self.tasks.get()?.upgrade()
    }
}

impl port::Board for TeamBoard {
    fn mcp_rows(&self, ws: &Workspace, state: &State) -> Vec<Value> {
        self.mcp.mcp_rows(ws, state)
    }
    fn mcp_detail(&self, ws: &Arc<Workspace>, chat: &str, id: &str) -> Option<Value> {
        self.mcp.mcp_detail(ws, chat, id)
    }
    fn mcp_deliver(&self, ws: &Arc<Workspace>, chat: &str) -> bool {
        self.mcp.mcp_deliver(ws, chat)
    }

    fn active_task_chat(&self, _ws: &Arc<Workspace>, state: &State, task: &Value) -> Option<Arc<Turn>> {
        self.get()?.active_task_chat_in(state, task)
    }
    fn can_interject(&self, state: &State, actor: &Value, task: &Value) -> bool {
        self.get().is_some_and(|t| t.can_interject_in(state, actor, task))
    }
    fn ancestor_epic(&self, state: &State, task: &Value) -> Option<Value> {
        cx::ancestor_epic_in(state, task)
    }
    fn is_starting(&self, task: &str) -> bool {
        self.get().is_some_and(|t| t.is_starting(task))
    }
    fn can_steer(&self, turn: &Arc<Turn>) -> bool {
        turn.is_live() && turn.state().steer.is_some()
    }
}

struct ProjectBoard {
    board: Arc<TeamBoard>,
    sessions: Arc<Sessions>,
    approve: Approval,
}

impl others::Board for ProjectBoard {
    fn sync_todo_task(&self, state: &mut State, project: &str, todo: &Value, action: &str) {
        bk_tasks::sync_todo_task(state, project, todo, action);
    }

    fn stage_name(&self, state: &State, task: &Value) -> Option<String> {
        pipelines::stage_in(state, task)?.text("name").map(str::to_owned)
    }

    fn orchestrator_bot_id(&self, state: &State, task: &Value) -> Option<String> {
        cx::orchestrator_in(state, task)
    }

    fn forget_project(&self, state: &mut State, project: &str) {
        if let Some(ws) = self.sessions.ws.upgrade() {
            self.sessions.hub.forget_scoped(&ws, state, Some("project"), Some(project), None);
        }
    }

    fn is_invocation(&self, state: &State, task: &Value) -> bool {
        let words = task.text("body").map(js::trim).filter(|s| !s.is_empty()).or_else(|| task.text("title")).unwrap_or_default();
        self.board.get().is_none_or(|t| t.links.scripts.invocation(state, js::trim(words)).is_some())
    }

    fn owns_gate(&self, state: &State, task: &Value) -> bool {
        pipelines::owns_in(state, task)
    }

    fn needs_person(&self, task: &Value, person: &str, epic: Option<&Value>, project: &Value) -> bool {
        task_needs_specific_person(Some(task), person, &TaskContext { epic, project: Some(project), is_bot: None })
    }

    fn move_task(&self, _: &Arc<Workspace>, task: &str, status: &str, by: &str, note: &str) -> BoxFuture<Result<()>> {
        let (tasks, task, status) = (self.board.get(), Value::from(task), status.to_owned());
        let opts = MoveOpts { by: Some(by.into()), note: note.into(), ..Default::default() };
        Box::pin(async move {
            let tasks = tasks.ok_or_else(|| Error::new("Botkins is closing"))?;
            tasks.move_status(&task, &status, &opts).await?;
            Ok(())
        })
    }

    fn review_task(&self, _: &Arc<Workspace>, task: &str, decision: &str, by: &str, note: &str) -> BoxFuture<Result<()>> {
        let (tasks, task, decision, by, note) = (self.board.get(), task.to_owned(), Value::from(decision), by.to_owned(), Value::from(note));
        Box::pin(async move {
            let tasks = tasks.ok_or_else(|| Error::new("Botkins is closing"))?;
            let owner = json!({"kind":"person","id":"owner"});
            tasks.review(&task, &decision, &owner, &note, Some(&by)).await?;
            Ok(())
        })
    }

    fn respond_approval(&self, _: &Arc<Workspace>, run: &str, node: &str, decision: &str, note: &str, by: &str) -> Result<Value> {
        (self.approve)(run, node, &decision.into(), &note.into(), by)
    }
}

struct Choices {
    router: Arc<dyn port::Router>,
    rules: Arc<dyn port::Rules>,
    router_ready: fn(&Value) -> bool,
}

impl ModelChoice for Choices {
    fn catalog(&self, ws: &Arc<Workspace>) -> BoxFuture<Result<Vec<Value>>> {
        ws.engine().models(ws, Map::new())
    }
    fn validate_selection(&self, catalog: &[Value], selection: &Value) -> Result<Value> {
        bk_teamwork::models::validate_selection(catalog, selection)
    }
    fn router_model(&self, own: &Value) -> Option<Value> {
        self.router.resolve(own)
    }
    fn router_ready(&self, settings: &Value) -> bool {
        (self.router_ready)(settings)
    }
    fn confirm_delegation(&self, ws: &Arc<Workspace>, chat: &str, run: &str, selection: Option<&Value>, about: String) -> BoxFuture<bool> {
        let Some(turn) = ws.active.get(chat).filter(|t| t.run_id == run && t.is_live()) else { return Box::pin(async { false }) };
        let answer = self.rules.confirm(ws, &turn, selection, &about);
        let ws = ws.clone();
        Box::pin(async move { answer.await.is_ok() && turn.is_live() && ws.active.is(&turn) })
    }
}

struct Steer;

impl port::Steering for Steer {
    fn steer(&self, ws: &Arc<Workspace>, update: LiveUpdate) -> BoxFuture<Value> {
        let LiveUpdate { chat, text, expected, allowed, from, board } = update;
        if expected.chat_id != chat || !ws.active.is(&expected) || !expected.is_live() {
            return Box::pin(async { json!({"steered":false,"reason":"ended"}) });
        }
        let mut options = Map::new();
        options.insert("run".into(), expected.run_id.clone().into());
        options.insert("from".into(), from);
        if let Some(id) = board {
            options.insert("taskId".into(), id.clone().into());
            options.insert("board".into(), id.into());
        }
        ws.engine().steer_update_if(ws, &chat, &text, options, allowed)
    }
}

/// Bind to the engine's after_response callback. There is no independent queue here.
pub struct Delivery<F>(pub F);

impl<F> port::Delivery for Delivery<F>
where
    F: Fn(&str, Box<dyn FnOnce() + Send>) + Send + Sync,
{
    fn after_response(&self, call: &str, then: Box<dyn FnOnce() + Send>) {
        (self.0)(call, then);
    }
}
