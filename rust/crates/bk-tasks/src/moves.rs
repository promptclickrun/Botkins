//! Moving a task between lanes, a reviewer's decision, taking a task or a bot away, and the board's own files.
//!
//! Follows `move`, `review`, `remove`, `removeBot`, `applyCreatorReviewMigration`, `syncBackToProjectTodo`
//! and the scratch folder in desktop/desktop/tasks.mjs.

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms};
use bk_state::Docs;
use bk_team::task_roles::{Actor, TaskContext, actor_key, evaluate_review_state, same_actor, task_assignee, task_reviewers};

use crate::{
    Tasks,
    board::MoveOpts,
    cx::{Cx, external_by_ref, truthy},
    text::{LANES, allowed_transition, note_field},
    util::id_of,
};

/// A gate's decision that a lane move turned into: it may wait for jobs, so it is made after the state is let go.
#[derive(Clone, Debug)]
pub struct Decision {
    pub task: String,
    pub decision: &'static str,
    pub actor: Value,
    pub note: String,
}

/// What a move did.
pub enum Moved {
    Done,
    /// The move was a decision on an open gate; the caller makes it.
    Decide(Decision),
}

/// What a reviewer's id is called in a history line.
pub(crate) fn by_ref_of(reviewer: &Actor, delegate: Option<&str>) -> Value {
    if let Some(delegate) = delegate.filter(|d| !d.is_empty()) {
        return delegate.into();
    }
    match reviewer.kind {
        "bot" => reviewer.id.clone().into(),
        "external" => external_by_ref(&reviewer.id).into(),
        _ if reviewer.id == "owner" => "person".into(),
        _ => reviewer.id.clone().into(),
    }
}

impl Cx<'_> {
    /// Makes a gate decision a lane move asked for once the state is let go (JS leaves that promise floating).
    pub fn settle(&mut self, moved: Moved) {
        if let Moved::Decide(d) = moved {
            self.fx.then(move |me| {
                let me = Arc::clone(me);
                tokio::spawn(async move {
                    if let Err(error) = me.decide(&d.task, d.decision, &d.actor, &Value::from(d.note.as_str()), None).await {
                        tracing::debug!(%error, "gate decision from a lane move failed");
                    }
                });
            });
        }
    }

    /// Moves a task between lanes. Only the dispatcher puts a task in Working.
    pub fn move_task(&mut self, task: &mut Value, status: &str, options: &MoveOpts) -> Result<Moved> {
        if !LANES.contains(&status) && status != "archived" {
            return Err(Error::new("Unknown lane"));
        }
        if status == "working" {
            return Err(Error::new("Tasks start working on their own once they're Ready with a bot."));
        }
        let working = task.text("status") == Some("working");
        let can_leave_working = working && (self.is_stopped_idle(task) || options.allow_working);
        if working && !can_leave_working {
            return Err(Error::new("Stop the task's chat before moving it."));
        }
        let from = task.text("status").unwrap_or_default().to_owned();
        if !can_leave_working && !allowed_transition(&from, status) {
            return Err(Error::new(format!("Cannot move a task from {from} to {status}.")));
        }
        let note = note_field(&options.note)?;
        let by = options.by.clone().filter(|by| !by.is_null()).unwrap_or_else(|| "person".into());
        let by_person = matches!(by.as_str(), Some("person" | "owner"));
        // A task in a pipeline moves through its stages; a lane move is turned into what it means there.
        if self.owns(task) && from != status {
            if can_leave_working {
                task.drop_field("stoppedAt");
                self.cancel_external_dispatch(task);
            }
            if by_person {
                task.drop_field("externalHops");
                task.drop_field("externalLineage");
            } else if let Some(lineage) = options.external_lineage.as_ref().filter(|l| l.is_object()) {
                task.put("externalLineage", lineage.clone());
            }
            return self.lane_move(task, status, &by, &note);
        }
        let now = now_ms();
        if can_leave_working {
            self.cancel_external_dispatch(task);
        }
        if by_person {
            task.drop_field("externalHops");
            task.drop_field("externalLineage");
        } else if let Some(lineage) = options.external_lineage.as_ref().filter(|l| l.is_object()) {
            task.put("externalLineage", lineage.clone());
        }
        task.put("status", status);
        task.drop_field("stoppedAt");
        let id = id_of(task).to_owned();
        if status == "ready" || status == "later" {
            task.drop_field("problem");
            task.drop_field("reviewerBotId");
            task.drop_field("reviewDecisions");
            self.clear_pending_reviews(&id);
            self.cancel_external_reviews(task, None);
        } else if status == "done" || status == "archived" {
            task.drop_field("reviewerBotId");
            task.drop_field("pendingNote");
            task.drop_field("reviewDecisions");
            self.clear_pending_reviews(&id);
            self.cancel_external_reviews(task, None);
        } else if status == "review" {
            // Explicit move to review waits for the configured reviewers.
            if from != "review" {
                task.drop_field("reviewerBotId");
                task.drop_field("reviewDecisions");
                self.clear_pending_reviews(&id);
                self.cancel_external_reviews(task, None);
            }
        } else {
            self.clear_pending_reviews(&id);
            self.cancel_external_reviews(task, None);
        }
        if (status == "ready" || (status == "later" && from == "review" && !note.is_empty()))
            && matches!(from.as_str(), "review" | "done" | "blocked" | "archived")
        {
            if !note.is_empty() {
                task.put("pendingNote", Value::Object(self.pending_note(&by, &note, &from, now)));
                let recorded = self.record_update(task, &by, &note, "send_back", false, false);
                self.after_update(&id, recorded);
            } else if from == "done" {
                task.put("pendingNote", Value::Object(self.pending_note(&by, "Reopened for another pass.", &from, now)));
            }
        }
        if from != status || !note.is_empty() {
            self.record_history(task, &from, status, &by, &note, Some(now));
        }
        task.put("updatedAt", now);
        self.sync_back_to_project_todo(task);
        if from != status {
            self.tell("task.status", json!({"task": task.clone(), "from": from, "to": status, "note": note, "by": by}));
        }
        if status == "review" && from != "review" {
            self.dispatch_external_reviews(task);
        }
        Ok(Moved::Done)
    }

    /// `{ text, by, byName, …, from, at }` of a note that sends work back.
    pub(crate) fn pending_note(&self, by: &Value, text: &str, from: &str, at: i64) -> bk_base::Map {
        let mut out = bk_base::Map::new();
        out.insert("text".into(), text.into());
        for (key, value) in self.actor_info(by) {
            out.insert(key, value);
        }
        out.insert("from".into(), from.into());
        out.insert("at".into(), at.into());
        out
    }

    /// Follows the reviewers of a task in Review after they changed: the bot that reviews now, if any.
    pub fn refresh_review_assignment(&mut self, task: &mut Value) -> Option<String> {
        let Some(gate) = task.at("gate").as_object().cloned().map(Value::Object) else { return self.resolve_orchestrator_bot_id(task) };
        if !gate.text("kind").unwrap_or_default().starts_with("reviewers") {
            return None;
        }
        let reviewers = self.reviewers_for_gate(task);
        let mut probe = task.clone();
        probe.put("reviewers", Value::Array(reviewers.iter().map(Actor::to_value).collect()));
        probe.put("reviewRule", if gate.text("kind") == Some("reviewers_any") { "any" } else { "all" });
        let state = evaluate_review_state(Some(&probe), &TaskContext::default());
        if state.outcome == "approved" {
            self.pass(task, &"system".into(), "No outstanding reviews after reassignment.");
            return None;
        }
        task.object_mut("gate").insert("waitingOn".into(), Value::Array(state.pending.iter().map(Actor::to_value).collect()));
        state.pending.iter().find(|r| r.kind == "bot").map(|r| r.id.clone())
    }

    /// Takes a task away: its dispatch, reviews, queued reviews, scratch folder, notes and sessions go with it.
    pub fn remove_task(&mut self, id: &Value) -> Result<()> {
        let mut task = self.get(id)?;
        if task.text("status") == Some("working") && !self.is_stopped_idle(&task) {
            return Err(Error::new("Stop the task's chat before deleting it."));
        }
        self.cancel_external_dispatch(&mut task);
        self.cancel_external_reviews(&mut task, None);
        let task_id = id_of(&task).to_owned();
        self.clear_pending_reviews(&task_id);
        let folder = self.scratch_folder(&task);
        let links = self.me.links.clone();
        let removed = task.clone();
        let kind = if task.text("kind") == Some("epic") { "epic" } else { "task" };
        self.fx.then(move |_| {
            if let Some(folder) = folder
                && let Err(error) = std::fs::remove_dir_all(&folder)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::error!("Task scratch folder: {error}");
            }
            links.notes.remove_task(&removed, false);
            links.sessions.forget(kind, removed.text("id").unwrap_or_default());
        });
        self.st.docs_mut(Docs::Tasks).retain(|t| id_of(t) != task_id);
        // Keep folded project.todos in sync so deleting a folded task does not resurrect it on next restart.
        if task.truthy("todoId")
            && task.truthy("projectId")
            && let Some(project) = self.st.doc_mut(Docs::Projects, task.text("projectId").unwrap_or_default())
            && project.at("todos").is_array()
        {
            let todo = task.at("todoId").clone();
            project.list_mut("todos").retain(|item| item.at("id") != &todo);
        }
        // Nothing waits on a task that is gone, or is a part of it.
        let ids: Vec<String> = self.all().iter().map(|t| id_of(t).to_owned()).collect();
        for other_id in ids {
            let Some(mut other) = self.find(&other_id) else { continue };
            let mut changed = false;
            if other.at("parentId").as_str() == Some(task_id.as_str()) {
                other.drop_field("parentId");
                changed = true;
            }
            if other.list("dependsOn").iter().any(|d| d.as_str() == Some(task_id.as_str())) {
                let rest: Vec<Value> = other.list("dependsOn").iter().filter(|d| d.as_str() != Some(task_id.as_str())).cloned().collect();
                if rest.is_empty() {
                    other.drop_field("dependsOn")
                } else {
                    other.put("dependsOn", Value::Array(rest))
                }
                changed = true;
            }
            if changed {
                self.put(&other);
            }
        }
        Ok(())
    }

    /// A bot is taken away: the tasks it was on let go of it.
    pub fn remove_bot(&mut self, bot: &str) {
        let ids: Vec<String> = self.all().iter().map(|t| id_of(t).to_owned()).collect();
        for id in ids {
            let Some(mut task) = self.find(&id) else { continue };
            let before = task.clone();
            let working = task.text("status") == Some("working");
            if task.text("botId") == Some(bot) && !working {
                task.put("botId", Value::Null);
            }
            if task.at("assignee").text("kind") == Some("bot") && task.at("assignee").text("id") == Some(bot) && !working {
                task.drop_field("assignee");
            }
            if task.text("orchestratorBotId") == Some(bot) {
                task.drop_field("orchestratorBotId");
                if task.text("review") == Some("bot") {
                    let mode = if self.is_bot_creator(task.at("createdBy")) { "creator" } else { "person" };
                    task.put("review", mode);
                }
            }
            if task.at("orchestrator").text("kind") == Some("bot") && task.at("orchestrator").text("id") == Some(bot) {
                task.drop_field("orchestrator");
            }
            if task.at("reviewers").is_array() {
                let rest: Vec<Value> =
                    task.list("reviewers").iter().filter(|r| !(r.text("kind") == Some("bot") && r.text("id") == Some(bot))).cloned().collect();
                task.put("reviewers", Value::Array(rest));
            }
            if task.text("reviewerBotId") == Some(bot) {
                task.drop_field("reviewerBotId");
                self.clear_pending_reviews(&id);
            }
            if task != before {
                self.put(&task);
            }
        }
    }

    /// Opt-in (`settings.tasksCreatorReviewExisting`): bot-created tasks in Review without a reviewer go to their creator bot.
    pub fn apply_creator_review_migration(&mut self, enabled: bool) -> usize {
        if !enabled {
            return 0;
        }
        let now = now_ms();
        let mut changed = 0;
        let ids: Vec<String> = self.all().iter().map(|t| id_of(t).to_owned()).collect();
        for id in ids {
            let Some(mut task) = self.find(&id) else { continue };
            if task.text("status") != Some("review")
                || task.truthy("reviewerBotId")
                || !self.is_bot_creator(task.at("createdBy"))
                || task.text("review") == Some("person")
            {
                continue;
            }
            if !truthy(task.at("review")) {
                task.put("review", "creator");
            }
            let creator = task.at("createdBy").clone();
            task.put("reviewerBotId", creator);
            task.put("updatedAt", now);
            self.record_history(&mut task, "review", "review", &"system".into(), "Handed to creator bot for review.", Some(now));
            self.put(&task);
            changed += 1;
        }
        changed
    }

    /// Mirrors status/title changes on a folded to-do task back to `project.todos` so legacy readers stay consistent.
    pub fn sync_back_to_project_todo(&mut self, task: &Value) {
        if !task.truthy("todoId") || !task.truthy("projectId") {
            return;
        }
        let Some(project) = self.st.doc_mut(Docs::Projects, task.text("projectId").unwrap_or_default()) else { return };
        let Some(todo) = project.list_mut("todos").iter_mut().find(|item| item.at("id") == task.at("todoId")) else { return };
        let is_done = task.text("status") == Some("done");
        if todo.flag("done").unwrap_or(false) != is_done {
            todo.put("done", is_done);
            if is_done {
                todo.put("doneAt", now_ms());
            } else {
                todo.drop_field("doneAt");
            }
        }
        if let Some(title) = task.filled("title")
            && title != js::head(todo.text("text").unwrap_or_default(), 160)
        {
            todo.put("text", title);
        }
    }

    /// A task's own scratch folder, for clones, worktrees, builds and downloads: on the data folder's disk, never /tmp.
    pub fn scratch_folder(&self, task: &Value) -> Option<PathBuf> {
        let id = task.text("id").unwrap_or_default();
        let fits = !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        fits.then(|| self.ws.dir().join("scratch").join("tasks").join(id))
    }

    /// The brief's line on where scratch work goes. Made when the task starts.
    pub fn scratch_line(&self, task: &Value) -> String {
        let Some(folder) = self.scratch_folder(task) else { return String::new() };
        if make_private_folder(&folder).is_err() {
            return String::new();
        }
        format!(
            "\n\nScratch folder: {}. Put clones, worktrees, builds and downloads for this task there, not in /tmp. It is removed when the task is done; anything to keep goes in the repository, a pull request or your files folder.",
            folder.display()
        )
    }

    /// Clears the queued reviews of a task from every chat's queue.
    pub fn clear_pending_reviews(&mut self, task: &str) {
        let queues = self.st.key(bk_core::QUEUES).as_object().cloned();
        let Some(queues) = queues else { return };
        for (chat, list) in queues {
            let Some(list) = list.as_array() else { continue };
            let next: Vec<Value> = list.iter().filter(|item| item.text("taskReviewId") != Some(task)).cloned().collect();
            if next.len() == list.len() {
                continue;
            }
            let Some(held) = self.st.key_mut(bk_core::QUEUES).as_object_mut() else { return };
            if next.is_empty() {
                held.shift_remove(&chat);
            } else {
                held.insert(chat, Value::Array(next));
            }
        }
    }
}

fn make_private_folder(folder: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(folder)
    }
}

impl Tasks {
    /// Moves task `id` to `status` (`move`); a decision on an open gate is made and awaited.
    pub async fn move_status(self: &Arc<Self>, id: &Value, status: &str, options: &MoveOpts) -> Result<Value> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let moved = self.with(&ws, |cx| {
            let mut task = cx.get(id)?;
            let result = cx.move_task(&mut task, status, options);
            cx.put(&task);
            result.map(|moved| (moved, task))
        })?;
        match moved {
            // A plain move answers nothing (`move` returns undefined); a decision on a gate answers the task it decided.
            (Moved::Done, _) => Ok(Value::Null),
            (Moved::Decide(d), task) => {
                self.decide(&d.task, d.decision, &d.actor, &Value::from(d.note.as_str()), None).await?;
                Ok(self.with(&ws, |cx| cx.find(id_of(&task))).unwrap_or(task))
            }
        }
    }

    /// A reviewer's decision on a task in Review ("approved" or "changes_requested").
    pub async fn review(self: &Arc<Self>, id: &str, decision: &Value, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Value> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let step = self.with(&ws, |cx| cx.review_sync(id, decision, actor, note, delegate))?;
        match step {
            Reviewed::Done(task) => Ok(task),
            Reviewed::Decide(decision) => {
                self.decide(&decision.task, decision.decision, &decision.actor, &Value::from(decision.note.as_str()), None).await?;
                self.with(&ws, |cx| cx.get(&Value::from(id)))
            }
        }
    }
}

/// What the part of a review that doesn't wait did.
pub(crate) enum Reviewed {
    Done(Value),
    Decide(Decision),
}

impl Cx<'_> {
    pub(crate) fn review_sync(&mut self, id: &str, decision: &Value, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Reviewed> {
        let mut task = self.get(&Value::from(id))?;
        let result = self.review_in_place(&mut task, decision, actor, note, delegate);
        self.put(&task);
        result
    }

    /// An external reviewer's verdict, applied to the task as it is held.
    pub(crate) fn review_sync_in_place(&mut self, task: &mut Value, decision: &str, actor: &Value, note: &Value) -> Result<Reviewed> {
        self.review_in_place(task, &Value::from(decision), actor, note, None)
    }

    fn review_in_place(&mut self, task: &mut Value, decision: &Value, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Reviewed> {
        let id = id_of(task).to_owned();
        let id = id.as_str();
        let decision = match decision.as_str() {
            Some(d @ ("approved" | "changes_requested")) => d,
            _ => return Err(Error::new("Use \"approved\" or \"changes_requested\" for decision.")),
        };
        if task.text("status") != Some("review") {
            return Err(Error::new("Only tasks in Review can receive a review decision."));
        }
        // A pipeline gate decides it (review stage, approval, or a person's work).
        if self.owns(task) && task.truthy("gate") {
            return Ok(Reviewed::Decide(Decision {
                task: id.to_owned(),
                decision: if decision == "approved" { "approve" } else { "send_back" },
                actor: actor.clone(),
                note: js::string(note),
            }));
        }
        self.review_lane(task, decision, actor, note, delegate).map(Reviewed::Done)
    }

    fn review_lane(&mut self, task: &mut Value, decision: &str, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Value> {
        let id = id_of(task).to_owned();
        let reviewer = self.check_actor(actor, "reviewer")?.ok_or_else(|| Error::new("Give the actor as { kind, id }."))?;
        let clean_note = note_field(note)?;
        let configured = self.reviewers_of_task(task);
        let is_owner = reviewer.kind == "person" && reviewer.id == "owner";
        let reviewer_value = reviewer.to_value();
        let listed = configured.iter().any(|r| same_actor(Some(&r.to_value()), Some(&reviewer_value)));
        if !listed && !is_owner {
            return Err(Error::new("Only a configured reviewer or the owner can review this task."));
        }
        if reviewer.kind == "external" {
            let assignee = task_assignee(Some(task));
            if assignee.as_ref().is_some_and(|a| a.kind == "external" && a.id == reviewer.id)
                || task.at("externalAttribution").text("agentId") == Some(reviewer.id.as_str())
            {
                return Err(Error::new("An external agent cannot review a task it is assigned to or produced."));
            }
        }
        let now = now_ms();
        let by_name = match delegate {
            Some(d) => self.bot_name(d),
            None => self.actor_label(&reviewer_value).or_else(|| Some(reviewer.id.clone())),
        };
        let from = (reviewer.kind == "external").then(|| self.me.links.external.attribution_of(&reviewer.id)).flatten();
        let key = actor_key(Some(&reviewer_value));
        let mut entry = bk_base::Map::new();
        entry.insert("decision".into(), decision.into());
        if !clean_note.is_empty() {
            entry.insert("note".into(), clean_note.clone().into());
        }
        entry.insert("at".into(), now.into());
        entry.insert("byName".into(), by_name.map_or(Value::Null, Value::from));
        if let Some(from) = from {
            entry.insert("from".into(), from);
        }
        task.object_mut("reviewDecisions").insert(key, Value::Object(entry));
        let by_ref = by_ref_of(&reviewer, delegate);
        if decision == "changes_requested" {
            let note = if clean_note.is_empty() { "Changes requested.".to_owned() } else { clean_note };
            let moved = self.move_task(task, "ready", &MoveOpts { by: Some(by_ref), note: note.into(), ..Default::default() })?;
            self.settle(moved);
            return Ok(task.clone());
        }
        // The owner's yes counts when the owner isn't listed; otherwise the reviewers' rule decides.
        let state = {
            let epic = self.ancestor_epic(task);
            let project = self.project_of(task);
            let is_bot = |id: &str| self.is_bot(id);
            evaluate_review_state(Some(task), &TaskContext { epic: epic.as_ref(), project: project.as_ref(), is_bot: Some(&is_bot) })
        };
        if state.outcome == "approved" || (is_owner && !listed) {
            let words = if !clean_note.is_empty() {
                clean_note
            } else if state.reviewers.len() > 1 {
                format!("Approved ({}/{}).", state.approved.len(), state.reviewers.len())
            } else {
                "Approved.".to_owned()
            };
            let moved = self.move_task(task, "done", &MoveOpts { by: Some(by_ref), note: words.into(), ..Default::default() })?;
            self.settle(moved);
            return Ok(task.clone());
        }
        // Partial approval: task stays in Review; clear any stale queued review for the previous reviewer
        // and hand off to the next pending bot reviewer if one changed/exists.
        let prev = task.text("reviewerBotId").map(str::to_owned);
        self.clear_pending_reviews(&id);
        let next_bot = state.pending.iter().find(|r| r.kind == "bot").map(|r| r.id.clone());
        match &next_bot {
            Some(bot) => task.put("reviewerBotId", bot.clone()),
            None => task.drop_field("reviewerBotId"),
        }
        let words = if clean_note.is_empty() {
            format!("Approved ({}/{}). Waiting on remaining reviewers.", state.approved.len(), state.reviewers.len())
        } else {
            format!("Approved: {clean_note}")
        };
        self.record_history(task, "review", "review", &by_ref, &words, Some(now));
        task.put("updatedAt", now);
        if let Some(next) = next_bot.filter(|next| Some(next.as_str()) != prev.as_deref()) {
            let _ = next;
            let reply = task.text("result").unwrap_or_default().to_owned();
            self.notify_creator(task, false, false, &reply);
        }
        Ok(task.clone())
    }

    /// `taskReviewers` of a task, for the code that has no context of its own to give.
    pub(crate) fn reviewers_for_gate(&self, task: &Value) -> Vec<Actor> {
        let epic = self.ancestor_epic(task);
        let project = self.project_of(task);
        let is_bot = |id: &str| self.is_bot(id);
        task_reviewers(Some(task), &TaskContext { epic: epic.as_ref(), project: project.as_ref(), is_bot: Some(&is_bot) })
    }
}
