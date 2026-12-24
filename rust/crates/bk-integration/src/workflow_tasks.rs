//! The Task Board as a workflow's task step uses it (`executeTaskOutput` of `workflows.mjs`): tasks, their
//! pipelines and their working notes.
use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_projects::{
    feature::ProjectsFeature,
    notes::{Facts, Where, Writer},
};
use bk_state::State;
use bk_tasks::{Tasks, board::MoveOpts, pipelines::stage_in};
use bk_workflows::collab::TaskBoard;

pub struct WorkflowTasks {
    ws: Weak<Workspace>,
    tasks: Weak<Tasks>,
    projects: Weak<ProjectsFeature>,
}

impl WorkflowTasks {
    pub fn new(ws: &Arc<Workspace>, tasks: &Arc<Tasks>, projects: &Arc<ProjectsFeature>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), tasks: Arc::downgrade(tasks), projects: Arc::downgrade(projects) })
    }

    fn tasks(&self) -> Result<Arc<Tasks>> {
        self.tasks.upgrade().ok_or_else(closing)
    }
}

fn closing() -> Error {
    Error::new("Botkins is closing")
}

impl TaskBoard for WorkflowTasks {
    fn get(&self, state: &State, id: &str) -> Result<Value> {
        self.tasks()?.task(state, id)
    }

    fn people(&self, _state: &State) -> Vec<Value> {
        let Some(ws) = self.ws.upgrade() else { return Vec::new() };
        let team = ws.team();
        let person = |item: &Value| json!({"id": item.at("id"), "name": item.at("name")});
        let listed = team.list("people");
        if !listed.is_empty() {
            return listed.iter().map(person).collect();
        }
        std::iter::once(json!({"id": bk_core::OWNER, "name": "Owner"})).chain(team.list("members").iter().map(person)).collect()
    }

    fn save(&self, ws: &Arc<Workspace>, input: Value, by: &str) -> Result<String> {
        self.tasks()?.save_now(ws, &input, by)
    }

    fn move_to(&self, _ws: &Arc<Workspace>, id: &str, status: &str, note: &str, lineage: &Value) -> BoxFuture<Result<()>> {
        let options =
            MoveOpts { by: Some("system".into()), note: note.into(), external_lineage: Some(lineage.clone()).filter(Value::is_object), ..MoveOpts::default() };
        let (tasks, id, status) = (self.tasks(), Value::from(id), status.to_owned());
        Box::pin(async move {
            let tasks = tasks?;
            // On its own: a decision that ships a branch goes on to its end even if the run is stopped meanwhile.
            tokio::spawn(async move { tasks.move_status(&id, &status, &options).await.map(drop) })
                .await
                .map_err(|_| Error::new("The task couldn't be moved."))?
        })
    }

    fn is_stopped_idle(&self, _state: &State, task: &Value) -> bool {
        self.tasks.upgrade().is_some_and(|tasks| tasks.stopped_idle(task))
    }

    fn has_pipeline(&self, state: &State, task: &Value) -> bool {
        self.tasks.upgrade().is_some_and(|tasks| tasks.has_pipeline_in(state, task))
    }

    fn move_to_stage(&self, ws: &Arc<Workspace>, id: &str, stage: &str, note: &str, lineage: &Value) -> Result<()> {
        self.tasks()?.move_stage_now(ws, id, stage, "system", note, lineage)
    }

    fn stage_name(&self, state: &State, task: &Value) -> Option<String> {
        // As the task is now: the caller may hold what it was before a move.
        let now = self.tasks.upgrade().and_then(|tasks| tasks.task(state, task.text("id")?).ok());
        stage_in(state, now.as_ref().unwrap_or(task))?.text("name").map(str::to_owned)
    }

    fn add_note(&self, ws: &Arc<Workspace>, kind: &str, text: &str, bot_id: &str, task: &Value, _workflow_run_id: &str) -> Result<Option<String>> {
        let projects = self.projects.upgrade().ok_or_else(closing)?;
        let (facts, writer, project) = {
            let state = ws.read();
            let bot = state.bot(bot_id).ok_or_else(|| Error::new("Working notes aren't available."))?;
            let facts = Facts::new(&state, Some(bot));
            let project = task.filled("projectId").and_then(|id| facts.projects.iter().find(|project| project.text("id") == Some(id)).cloned());
            (facts, Writer::bot(bot), project)
        };
        // A workflow's step is not a turn the person is part of.
        let place = Where { chat_id: None, run_id: None, job_branch: None, watched: false };
        let input = json!({"kind": kind, "text": text});
        let (note, _) = projects.notes.add(ws, &facts, &input, &writer, &place, Some(task), project.as_ref())?;
        Ok(note.text("id").map(str::to_owned))
    }
}
