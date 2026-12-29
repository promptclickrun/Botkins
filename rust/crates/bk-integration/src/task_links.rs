//! What desktop/tasks.mjs and pipelines.mjs use of projects, jobs, notes and scoped helpers.
use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Map, Result, Value, json, now_ms};
use bk_core::{BoxFuture, Workspace};
use bk_projects::{
    feature::ProjectsFeature,
    lead::{Started, Thread},
    notes::{Facts, view},
    projects,
};
use bk_state::{Bot, State};
use bk_tasks::links::{Jobs, Links, ScopedSessions, TaskNotes};
use bk_teamwork::Hub;

struct Project {
    ws: Weak<Workspace>,
    feature: Arc<ProjectsFeature>,
}

impl Jobs for Project {
    fn setup_of(&self, project: &str) -> BoxFuture<Result<Value>> {
        let (jobs, project) = (self.feature.jobs.clone(), project.to_owned());
        Box::pin(async move { Ok(jobs.setup_of(&project, None).await?.to_value()) })
    }

    fn pull_request_target(&self, thread: &str) -> BoxFuture<Result<Option<Value>>> {
        let (jobs, thread) = (self.feature.jobs.clone(), thread.to_owned());
        Box::pin(async move { Ok(jobs.pull_request_target(&thread).await?.map(|repo| json!({"repo":repo}))) })
    }

    fn branch_merged(&self, thread: &str, target: Option<&Value>, url: Option<&str>) -> BoxFuture<Result<Value>> {
        let (jobs, thread, url) = (self.feature.jobs.clone(), thread.to_owned(), url.map(str::to_owned));
        let target = target.and_then(|target| target.filled("repo")).map(str::to_owned);
        // The pipeline has already looked up the target. None means no GitHub repo.
        Box::pin(async move { Ok(jobs.branch_merged(&thread, Some(target), url.as_deref()).await) })
    }

    fn open_pull_request(&self, thread: &str, title: &str, body: &str, url: Option<&str>) -> BoxFuture<Result<Value>> {
        let (jobs, thread, url) = (self.feature.jobs.clone(), thread.to_owned(), url.map(str::to_owned));
        let (title, body) = (title.to_owned(), body.to_owned());
        Box::pin(async move { jobs.open_pull_request(&thread, Some(&title), Some(&body), url.as_deref()).await })
    }

    fn pull_request_checks(&self, thread: &str, url: &str, repo: &str) -> BoxFuture<Result<Value>> {
        let (jobs, thread, url, repo) = (self.feature.jobs.clone(), thread.to_owned(), url.to_owned(), repo.to_owned());
        Box::pin(async move {
            Ok(if bk_base::experiments::enabled("release-gates") {
                jobs.bound_checks(&thread, &url, &repo).await
            } else {
                jobs.pull_request_checks(&thread, &url, &repo).await
            })
        })
    }

    fn merge_pull_request(&self, thread: &str, url: &str, repo: &str, bypass_rules: bool) -> BoxFuture<Result<Value>> {
        let (jobs, thread, url, repo) = (self.feature.jobs.clone(), thread.to_owned(), url.to_owned(), repo.to_owned());
        Box::pin(async move { jobs.merge_pull_request(&thread, Some(&url), Some(&repo), bypass_rules).await })
    }

    fn merge_after_checks(
        &self,
        thread: &str,
        url: &str,
        repo: &str,
        bypass: bool,
        checks: &Value,
        current: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> BoxFuture<Result<Value>> {
        if !bk_base::experiments::enabled("release-gates") {
            return self.merge_pull_request(thread, url, repo, bypass);
        }
        let (jobs, thread, url, repo, checks) = (self.feature.jobs.clone(), thread.to_owned(), url.to_owned(), repo.to_owned(), checks.clone());
        Box::pin(async move { jobs.merge_checked(&thread, &url, &repo, &checks, move || current()).await })
    }

    fn bring_in(&self, thread: &str, note: Option<&str>) -> BoxFuture<Result<Value>> {
        let (jobs, thread, note) = (self.feature.jobs.clone(), thread.to_owned(), note.map(Value::from));
        Box::pin(async move { jobs.bring_in(&thread, note.as_ref()).await })
    }

    fn mark_merged(&self, thread: &str, merged: Value) -> BoxFuture<Result<()>> {
        let (jobs, thread) = (self.feature.jobs.clone(), thread.to_owned());
        Box::pin(async move { jobs.mark_merged(&thread, merged.text("url"), merged.text("repo"), merged.text("mergeCommit")).await })
    }

    fn is_busy(&self, chat: &str) -> bool {
        self.feature.jobs.is_busy(chat)
    }

    fn start_thread(&self, project: &str, bot: &str, prompt: &str, title: &str, turn: Map) -> BoxFuture<Result<Value>> {
        let (lead, project, bot, prompt, title) = (self.feature.coordinator.clone(), project.to_owned(), bot.to_owned(), Value::from(prompt), title.to_owned());
        Box::pin(async move {
            let started = Started { by: "pipeline".into(), turn: Some(Value::Object(turn)), ..Default::default() };
            match lead.start_thread(&project, &bot, &prompt, Some("worktree"), Some(&title), &started, None).await? {
                Thread::Started(result) => Ok(result),
                Thread::Declined => Err(Error::new("The worktree setup was declined.")),
            }
        })
    }

    fn prepare_prompt(&self, thread: &str, current: Arc<dyn Fn() -> bool + Send + Sync>) -> BoxFuture<bool> {
        let (jobs, thread) = (self.feature.jobs.clone(), thread.to_owned());
        Box::pin(async move { jobs.prepare_prompt(&thread, move || current()).await })
    }

    fn start_chat(&self, bots: &[String], project: &str) -> Result<String> {
        let ws = self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        let busy = |id: &str| self.feature.jobs.is_busy(id);
        let (id, recheck) = projects::start_chat(&mut ws.write(), &busy, &self.feature.others, &json!(bots), &project.into(), None, None, now_ms())?;
        if recheck {
            (self.feature.others.recheck_access)();
        }
        Ok(id)
    }
}

impl TaskNotes for Project {
    fn remove_task(&self, task: &Value, moving: bool) {
        if let Some(ws) = self.ws.upgrade()
            && let Err(error) = self.feature.notes.remove_task(&ws, task, moving)
        {
            tracing::warn!("Could not detach task notes: {error}");
        }
    }

    fn of_task(&self, task: &Value) -> Vec<Value> {
        let (Some(ws), Some(id)) = (self.ws.upgrade(), task.filled("id")) else { return Vec::new() };
        let facts = Facts::new(&ws.read(), None);
        let notes = self.feature.notes.of_tasks(&ws, &facts, &[id.to_owned()]).unwrap_or_else(|error| {
            tracing::warn!("Could not read task notes: {error}");
            Vec::new()
        });
        notes.iter().map(|note| view(&facts, note)).collect()
    }

    fn brief(&self, state: &State, task: &Value, bot: Option<&Bot>) -> String {
        let Some(ws) = self.ws.upgrade() else { return String::new() };
        let facts = Facts::borrowed(state, bot);
        self.feature.notes.brief(&ws, &facts, Some(task), bot.map(|b| b.id.as_str())).unwrap_or_else(|error| {
            tracing::warn!("Could not read the task brief: {error}");
            String::new()
        })
    }
}

pub(crate) struct Sessions {
    pub ws: Weak<Workspace>,
    pub hub: Arc<Hub>,
}

impl ScopedSessions for Sessions {
    // The board calls this after dropping the state that removed the task.
    fn forget(&self, kind: &str, id: &str) {
        if let Some(ws) = self.ws.upgrade() {
            self.hub.forget_scoped(&ws, &mut ws.write(), Some(kind), Some(id), None);
        }
    }
}

pub(crate) fn connect(links: &mut Links, ws: &Arc<Workspace>, feature: Arc<ProjectsFeature>, sessions: Arc<Sessions>) {
    let project = Arc::new(Project { ws: Arc::downgrade(ws), feature });
    links.jobs = project.clone();
    links.notes = project;
    links.sessions = sessions;
}
