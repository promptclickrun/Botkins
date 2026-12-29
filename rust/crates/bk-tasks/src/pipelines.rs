//! The pipeline engine: stages, their entry actions and exit gates, and what moves a task from one to the next.
//!
//! Follows desktop/desktop/pipelines.mjs (the parts that do not wait for jobs; those are in `ships.rs`).

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::rules::complete_answer;
use bk_state::{Docs, Run, State};
use bk_team::task_roles::{Actor, TaskContext, default_person_id, evaluate_review_state, normalize_actor, same_actor, task_assignee, task_orchestrator};

use crate::{
    Tasks,
    cx::{Cx, ancestor_epic_in, external_by_ref, truthy},
    moves::{Decision, Moved},
    pipeline_rules::{
        MAX_STAGE_HISTORY, SOFTWARE_AUTONOMOUS_PIPELINE_ID, find_pipeline, is_builtin, is_pipeline, next_stage, pipeline_id_of, pipelines_for, send_back_stage,
        stage_index, verdict_of,
    },
    util::{clip, id_of},
};

/// Characters of a stage's reply kept on the task.
pub const RESULT_KEPT: usize = 4000;
/// Characters of a note kept on a send-back.
pub const NOTE_MAX: usize = 4000;

/// `"system"`, the actor of what Botkins does by itself.
pub(crate) fn system() -> Value {
    "system".into()
}

/// A pipeline's name or id as a bot gives it; "none" or "" is none.
pub enum PipelineRef {
    /// Not given.
    Unset,
    /// Given as none.
    None,
    /// The pipeline's id.
    Id(String),
}

impl Cx<'_> {
    // ── Pipelines ───────────────────────────────────────────────────────────────────────────────

    /// A pipeline as the apps show it.
    pub fn pipeline_view(p: &Value) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), p.at("id").clone());
        out.insert("name".into(), p.at("name").clone());
        if truthy(p.at("description")) {
            out.insert("description".into(), p.at("description").clone());
        }
        if truthy(p.at("builtin")) {
            out.insert("builtin".into(), true.into());
        }
        out.insert("mode".into(), "pipeline".into());
        if truthy(p.at("projectId")) {
            out.insert("projectId".into(), p.at("projectId").clone());
        }
        out.insert("stages".into(), p.at("stages").clone());
        if truthy(p.at("updatedAt")) {
            out.insert("updatedAt".into(), p.at("updatedAt").clone());
        }
        Value::Object(out)
    }

    /// Every pipeline: the built-in ones and the computer's workflows in pipeline mode (optionally those a project can bind).
    pub fn list_pipelines(&self, project: Option<&str>) -> Vec<Value> {
        pipelines_for(self.st.docs(Docs::Workflows), project).iter().map(Self::pipeline_view).collect()
    }

    pub fn find_pipeline(&self, id: &str) -> Option<Value> {
        find_pipeline(self.st.docs(Docs::Workflows), id)
    }

    /// A pipeline by id, or the sentence that says there is none.
    pub fn get_pipeline(&self, id: &Value) -> Result<Value> {
        id.as_str().and_then(|id| self.find_pipeline(id)).ok_or_else(|| Error::new("This pipeline no longer exists."))
    }

    /// A pipeline by its name or id, for a bot's task_create: "none" or "" is none.
    pub fn pipeline_by_ref(&self, reference: Option<&Value>, project: Option<&str>) -> Result<PipelineRef> {
        let Some(reference) = reference else { return Ok(PipelineRef::Unset) };
        let needle = if reference.is_null() { String::new() } else { js::trim(&js::string(reference)).to_owned() };
        if needle.is_empty() || needle.to_lowercase() == "none" {
            return Ok(PipelineRef::None);
        }
        let list = pipelines_for(self.st.docs(Docs::Workflows), project);
        match list.iter().find(|p| p.text("id") == Some(needle.as_str()) || p.text("name").unwrap_or_default().to_lowercase() == needle.to_lowercase()) {
            Some(found) => Ok(PipelineRef::Id(found.text("id").unwrap_or_default().to_owned())),
            None => {
                let names: Vec<&str> = list.iter().map(|p| p.text("name").unwrap_or_default()).collect();
                Err(Error::new(format!("No pipeline is called “{needle}”. Pipelines: {}", names.join(", "))))
            }
        }
    }

    /// Removes a pipeline. Projects and Epics bound to it fall back to none; tasks in it keep their stage history and leave it.
    pub fn remove_pipeline(&mut self, id: &str) -> Result<()> {
        if is_builtin(id) {
            return Err(Error::new("A built-in pipeline can't be removed."));
        }
        let wf = self.me.links.pipelines.get(self.st, id)?;
        if !is_pipeline(&wf) {
            return Err(Error::new("That workflow is not a task pipeline."));
        }
        let projects: Vec<Value> = self.st.docs(Docs::Projects).iter().filter(|p| p.text("defaultPipelineId") == Some(id)).cloned().collect();
        for project in projects {
            if let Some(held) = self.st.doc_mut(Docs::Projects, id_of(&project)) {
                held.drop_field("defaultPipelineId");
            }
        }
        let ids: Vec<String> = self.all().iter().filter(|t| t.text("pipelineId") == Some(id)).map(|t| id_of(t).to_owned()).collect();
        for task_id in ids {
            let Some(mut task) = self.find(&task_id) else { continue };
            if task.text("kind") == Some("epic") {
                task.drop_field("pipelineId");
            } else {
                self.leave(&mut task, "The pipeline was removed.", &system());
            }
            self.put(&task);
        }
        let links = self.me.links.clone();
        links.pipelines.remove(self.st, id);
        Ok(())
    }

    // ── Binding ─────────────────────────────────────────────────────────────────────────────────

    /// Sets (or clears, with null) a project's default pipeline. New tasks in the project move through it.
    pub fn set_project_pipeline(&mut self, project: &Value, pipeline: &Value) -> Result<Value> {
        let project_id =
            self.st.docs(Docs::Projects).iter().find(|p| p.at("id") == project).map(|p| id_of(p).to_owned()).ok_or_else(|| Error::new("Unknown project"))?;
        if truthy(pipeline) {
            let p = self.get_pipeline(pipeline)?;
            if p.truthy("projectId") && p.text("projectId") != Some(project_id.as_str()) {
                return Err(Error::new("That pipeline belongs to another project."));
            }
            if let Some(held) = self.st.doc_mut(Docs::Projects, &project_id) {
                held.put("defaultPipelineId", p.at("id").clone());
            }
        } else if let Some(held) = self.st.doc_mut(Docs::Projects, &project_id) {
            held.drop_field("defaultPipelineId");
        }
        Ok(self.st.doc(Docs::Projects, &project_id).map(|p| p.at("defaultPipelineId").clone()).unwrap_or(Value::Null))
    }

    /// Sets (or clears) the pipeline of an Epic (its new child tasks move through it) or of a task (it enters the first
    /// stage now, or leaves its pipeline for the six lanes). A running task is changed after it stops.
    pub fn set_task_pipeline(&mut self, task: &mut Value, pipeline: Option<&Value>, by: &Value) -> Result<()> {
        let p = match pipeline.filter(|p| truthy(p)) {
            Some(id) => Some(self.get_pipeline(id)?),
            None => None,
        };
        if let Some(p) = &p
            && p.truthy("projectId")
            && task.truthy("projectId")
            && p.at("projectId") != task.at("projectId")
        {
            return Err(Error::new("That pipeline belongs to another project."));
        }
        if task.text("kind") == Some("epic") {
            match &p {
                Some(p) => task.put("pipelineId", p.at("id").clone()),
                None => task.drop_field("pipelineId"),
            }
            task.put("updatedAt", now_ms());
            return Ok(());
        }
        if task.text("status") == Some("working") {
            return Err(Error::new("Wait until the task stops working to change its pipeline."));
        }
        let Some(p) = p else {
            self.leave(task, "Left its pipeline.", by);
            return Ok(());
        };
        if task.at("pipelineId") == p.at("id") && task.truthy("stageId") {
            return Ok(());
        }
        if task.truthy("pipelineId") {
            self.close_stage(task, "moved", by, &format!("Moved to the {} pipeline.", p.text("name").unwrap_or_default()));
        }
        task.put("pipelineId", p.at("id").clone());
        if matches!(task.text("status"), Some("done" | "archived")) {
            return Ok(());
        }
        if let Some(first) = p.list("stages").first().cloned() {
            self.enter(task, &first, by, "", false);
        }
        Ok(())
    }

    /// What a new task joins: `task.pipelineId` from its Epic or project, entering the first stage. `explicit` (null for
    /// none) wins over the binding.
    pub fn adopt(&mut self, task: &mut Value, explicit: Option<&Value>) {
        if task.text("kind") == Some("epic") {
            return;
        }
        let id: Option<String> = match explicit {
            Some(value) => value.as_str().map(str::to_owned),
            None => pipeline_id_of(task, self.all(), self.st.docs(Docs::Projects)),
        };
        let Some(p) = id.as_deref().and_then(|id| self.find_pipeline(id)) else { return };
        task.put("pipelineId", p.at("id").clone());
        let by = if task.truthy("createdBy") { task.at("createdBy").clone() } else { "person".into() };
        if let Some(first) = p.list("stages").first().cloned() {
            self.enter(task, &first, &by, "", true);
        }
    }

    /// Takes a task out of its pipeline: it keeps its status and history, and moves on the six lanes.
    pub fn leave(&mut self, task: &mut Value, note: &str, by: &Value) {
        self.cancel_external_dispatch(task);
        self.cancel_external_reviews(task, None);
        if task.truthy("stageId") {
            self.close_stage(task, "moved", by, note);
        }
        for key in ["pipelineId", "stageId", "gate", "stageRun"] {
            task.drop_field(key);
        }
        if task.text("status") == Some("review") {
            task.drop_field("reviewerBotId");
        }
        task.put("updatedAt", now_ms());
    }

    // ── Stages ──────────────────────────────────────────────────────────────────────────────────

    pub fn pipeline_of(&self, task: &Value) -> Option<Value> {
        pipeline_in(self.st, task)
    }

    pub fn stage_of_task(&self, task: &Value) -> Option<Value> {
        stage_in(self.st, task)
    }

    /// Whether the engine runs this task (it is in a pipeline that still exists, at a stage).
    pub fn owns(&self, task: &Value) -> bool {
        owns_in(self.st, task)
    }

    /// Ends the open entry of `stageHistory`.
    pub fn close_stage(&mut self, task: &mut Value, outcome: &str, by: &Value, note: &str) {
        let stage = task.text("stageId").unwrap_or_default().to_owned();
        let info = self.actor_info(by);
        let Some(open) = task.list_mut("stageHistory").iter_mut().rev().find(|h| h.text("stageId") == Some(stage.as_str()) && !truthy(h.at("exitedAt"))) else {
            return;
        };
        open.put("exitedAt", now_ms());
        open.put("outcome", outcome);
        open.put("by", info.get("by").cloned().unwrap_or_default());
        open.put("byName", info.get("byName").cloned().unwrap_or_default());
        if !note.is_empty() {
            open.put("note", clip(note, 600));
        }
    }

    /// Puts a task in a stage: a new history entry, then the stage's entry action. A task in Later waits there; the action
    /// runs when it is made Ready. `quiet` skips the entry action (a task being made).
    pub fn enter(&mut self, task: &mut Value, stage: &Value, by: &Value, note: &str, quiet: bool) {
        let now = now_ms();
        task.put("stageId", stage.at("id").clone());
        task.drop_field("gate");
        task.drop_field("stageRun");
        let info = self.actor_info(by);
        let mut entry = Map::new();
        entry.insert("stageId".into(), stage.at("id").clone());
        entry.insert("name".into(), stage.at("name").clone());
        entry.insert("enteredAt".into(), now.into());
        entry.insert("by".into(), info.get("by").cloned().unwrap_or_default());
        entry.insert("byName".into(), info.get("byName").cloned().unwrap_or_default());
        if !note.is_empty() {
            entry.insert("note".into(), clip(note, 600).into());
        }
        let history = task.list_mut("stageHistory");
        history.push(Value::Object(entry));
        if history.len() > MAX_STAGE_HISTORY {
            history.drain(..history.len() - MAX_STAGE_HISTORY);
        }
        task.put("updatedAt", now);
        if quiet || matches!(task.text("status"), Some("later" | "archived")) {
            return;
        }
        self.activate(task, stage, by);
    }

    /// Runs a stage's entry action for a task that is not in Later.
    pub fn activate(&mut self, task: &mut Value, stage: &Value, by: &Value) {
        let none = json!({"kind": "none"});
        let action = if stage.at("entryAction").is_null() { &none } else { stage.at("entryAction") };
        match action.text("kind") {
            Some("run") => {
                let actor = self.stage_actor(task, Some(stage));
                if let Some(actor) = actor.as_ref().filter(|a| a.kind == "person") {
                    self.open_gate(task, stage, vec![actor.clone()], "work");
                    return;
                }
                let Some(actor) = actor else {
                    let who = match action.text("actor") {
                        Some("orchestrator") => "an orchestrator",
                        Some("verifier") => "a verifier",
                        _ => "a bot",
                    };
                    let stage_name = stage.text("name").unwrap_or_default();
                    self.block(task, &format!("Give this task {who} for its {stage_name} stage."), by);
                    return;
                };
                // The dispatcher starts it when the bot or external agent has room.
                let label = self.actor_label(&actor.to_value()).unwrap_or_else(|| "its agent".into());
                self.set_status(task, "ready", by, &format!("{}: waiting for {label}.", stage.text("name").unwrap_or_default()), None);
            }
            Some("review") => self.open_review(task, stage, by),
            Some("ship") => self.open_ship(task, stage, by),
            _ => self.gate_after(task, stage, "", by),
        }
    }

    /// Who works in a run stage: an Actor, or nothing when nobody fits.
    pub fn stage_actor(&self, task: &Value, stage: Option<&Value>) -> Option<Actor> {
        stage_actor_in(self.st, task, stage)
    }

    pub fn set_status(&mut self, task: &mut Value, to: &str, by: &Value, note: &str, problem: Option<&str>) {
        let from = task.text("status").unwrap_or_default().to_owned();
        task.put("status", to);
        if to != "blocked" {
            task.drop_field("problem");
        }
        if let Some(problem) = problem.filter(|p| !p.is_empty()) {
            task.put("problem", problem);
        }
        if from != to || !note.is_empty() {
            self.record_history(task, &from, to, by, note, None);
        }
        task.put("updatedAt", now_ms());
        self.sync_back_to_project_todo(task);
        if from != to {
            self.tell("task.status", json!({"task": task.clone(), "from": from, "to": to, "by": by, "note": note}));
        }
    }

    pub fn block(&mut self, task: &mut Value, problem: &str, by: &Value) {
        self.cancel_external_dispatch(task);
        self.cancel_external_reviews(task, None);
        task.drop_field("gate");
        task.drop_field("shipChecksStartedAt");
        task.drop_field("shipApprovedBy");
        self.set_status(task, "blocked", by, problem, Some(problem));
    }

    // ── Running a stage ─────────────────────────────────────────────────────────────────────────

    /// Whether a finished turn is a pipeline stage's run (or the person's follow-up in a stage's chat).
    pub fn handles_run(&self, task: &Value, run: &Run) -> bool {
        self.owns(task)
            && (run.extra.text("pipelineStageId") == task.text("stageId") && run.extra.truthy("pipelineStageId")
                || (run.extra.text("chatTaskId") == task.text("id") && task.at("stageRun").text("stageId") == task.text("stageId")))
    }

    /// A stage's run ended: its gate decides what comes next.
    pub fn run_finished(&mut self, task: &mut Value, run: &Run) {
        if task.text("status") != Some("working") {
            return;
        }
        let Some(stage) = self.stage_of_task(task) else { return };
        if run.status == "Stopped" || run.ending.as_deref() == Some("stopped") {
            if task.at("stoppedAt").is_null() {
                task.put("stoppedAt", now_ms());
            }
            return;
        }
        task.drop_field("stoppedAt");
        if run.status != "Completed" {
            let problem = run.detail.clone().filter(|d| !d.is_empty()).unwrap_or_else(|| run.status.clone());
            self.block(task, &problem, &system());
            return;
        }
        // Found by the run, as for any task's turn (`finished`).
        let answer = self.st.chat(&run.chat_id).and_then(|chat| complete_answer(chat, &run.id));
        let at = answer.as_ref().map(|answer| answer.first);
        let reply = answer.as_ref().map(|answer| answer.text()).unwrap_or_default();
        if stage.text("id") == Some("spec")
            && run.extra.text("pipelineStageId") == Some("spec")
            && !js::trim(&reply).is_empty()
            && answer.is_some_and(|answer| !answer.has_card())
        {
            let sender = run.bot_id.as_deref().and_then(|id| self.bot_name(id));
            if let Some(message) = at.and_then(|at| self.st.chat_mut(&run.chat_id)?.messages.get_mut(at)) {
                message.extra.insert("taskSpec".into(), json!({"title": task.at("title").clone(), "sender": sender}));
            }
        }
        crate::dispatch::remember_answer(task, run, &reply, stage.text("id"));
        let kept = clip(&reply, RESULT_KEPT);
        task.put("result", kept.clone());
        task.object_mut("stageResults").insert(id_or(&stage), kept.clone().into());
        if self.release_result(task, &system()).is_err() {
            return;
        }
        if stage.at("entryAction").text("kind") == Some("ship") {
            if let Some(said) = pull_request_url_of(&reply)
                && !task.truthy("prUrl")
            {
                task.put("prUrl", said);
            }
            // Autonomous PR Ship waits for required checks and merges on GitHub; non-GitHub repos pass directly.
            let gate = stage.at("exitGate").text("kind").unwrap_or_default().to_owned();
            if gate == "auto" {
                if task.truthy("threadChatId") {
                    self.auto_ship(task, &stage, &system(), false);
                } else {
                    self.pass(task, &system(), "Shipped.");
                }
                return;
            }
            if gate == "reviewers_all" || gate == "reviewers_any" {
                self.open_review(task, &stage, &system());
                return;
            }
            if task.truthy("threadChatId") {
                self.prepare_ship_gate(task, &stage, &system(), "merged");
                return;
            }
            let approvers = self.approvers(task);
            self.open_gate(task, &stage, approvers, "merged");
            return;
        }
        self.gate_after(task, &stage, &reply, &system());
    }

    /// Settles a pipeline stage that ran on an external agent via its durable Inbox.
    pub fn external_stage_finished(&mut self, task: &mut Value, ok: bool, reply: &str, error: Option<&str>, attribution: Option<&Value>) {
        if task.text("status") != Some("working") {
            return;
        }
        let Some(stage) = self.stage_of_task(task) else { return };
        let by: Value = match attribution.and_then(|a| a.filled("agentId")) {
            Some(agent) => external_by_ref(agent).into(),
            None => system(),
        };
        task.drop_field("stoppedAt");
        if !ok {
            let problem = error.filter(|e| !e.is_empty()).unwrap_or("External agent could not finish this stage.");
            self.block(task, problem, &by);
            return;
        }
        task.drop_field("resultRef");
        if task.has("stageResultRefs") {
            task.object_mut("stageResultRefs").shift_remove(&id_or(&stage));
        }
        let kept = clip(reply, RESULT_KEPT);
        task.put("result", kept.clone());
        task.object_mut("stageResults").insert(id_or(&stage), kept.clone().into());
        if let Some(attribution) = attribution {
            task.put("externalAttribution", attribution.clone());
        }
        if self.release_result(task, &by).is_err() {
            return;
        }
        self.gate_after(task, &stage, reply, &by);
    }

    /// After a stage's work: the exit gate.
    pub fn gate_after(&mut self, task: &mut Value, stage: &Value, reply: &str, by: &Value) {
        let gate = stage.at("exitGate").text("kind").unwrap_or_default().to_owned();
        if gate == "auto" {
            self.pass(task, by, "Passed.");
            return;
        }
        if gate == "checks_pass" && stage.at("entryAction").text("kind") == Some("run") {
            match verdict_of(reply) {
                Some("pass") => {
                    self.pass(task, by, "Checks passed.");
                    return;
                }
                Some("fail") => {
                    let _ = self.send_back(task, by, &format!("Checks failed:\n{reply}"), None);
                    return;
                }
                _ => {}
            }
            if task.text("pipelineId") == Some(SOFTWARE_AUTONOMOUS_PIPELINE_ID) && self.reviewers_for_gate(task).iter().any(|r| r.kind == "bot") {
                self.open_review(task, stage, by);
                return;
            }
            let approvers = self.approvers(task);
            self.open_gate(task, stage, approvers, "verdict");
            return;
        }
        if gate == "reviewers_all" || gate == "reviewers_any" {
            self.open_review(task, stage, by);
            return;
        }
        let approvers = self.approvers(task);
        self.open_gate(task, stage, approvers, &gate);
    }

    /// The people who approve a person gate: the task's person reviewers, else whoever set the task, Epic or project up.
    pub fn approvers(&self, task: &Value) -> Vec<Actor> {
        let epic = self.ancestor_epic(task);
        let project = self.project_of(task);
        let people: Vec<Actor> = task
            .list("reviewers")
            .iter()
            .filter(|r| r.text("kind") == Some("person"))
            .map(|r| Actor::new("person", r.text("id").unwrap_or_default()))
            .collect();
        if !people.is_empty() {
            return people;
        }
        vec![Actor::new("person", default_person_id(Some(task), epic.as_ref(), project.as_ref()))]
    }

    /// Opens a gate that waits on people: the task goes to Review and shows in their Inbox.
    pub fn open_gate(&mut self, task: &mut Value, stage: &Value, waiting_on: Vec<Actor>, reason: &str) {
        let mut gate = Map::new();
        gate.insert("stageId".into(), stage.at("id").clone());
        gate.insert("kind".into(), stage.at("exitGate").at("kind").clone());
        gate.insert("waitingOn".into(), Value::Array(waiting_on.iter().map(Actor::to_value).collect()));
        gate.insert("since".into(), now_ms().into());
        if !reason.is_empty() {
            gate.insert("reason".into(), reason.into());
        }
        task.put("gate", Value::Object(gate));
        let words = match reason {
            "setup" => "waiting for the person to allow this project's worktree setup",
            "work" => "assigned to a person",
            _ => "waiting for approval",
        };
        self.set_status(task, "review", &system(), &format!("{}: {words}.", stage.text("name").unwrap_or_default()), None);
        self.tell("task.gate", json!({"task": task.clone(), "stage": stage.clone()}));
    }

    /// A review stage: the task's reviewers, under the stage's rule. Bot reviewers get their review turn.
    pub fn open_review(&mut self, task: &mut Value, stage: &Value, by: &Value) {
        task.drop_field("reviewDecisions");
        let reviewers = self.reviewers_for_gate(task);
        if reviewers.is_empty() {
            self.pass(task, by, "No reviewers: passed.");
            return;
        }
        let kind = if stage.at("exitGate").text("kind") == Some("reviewers_any") { "reviewers_any" } else { "reviewers_all" };
        task.put(
            "gate",
            json!({"stageId": stage.at("id"), "kind": kind, "waitingOn": reviewers.iter().map(Actor::to_value).collect::<Vec<_>>(), "since": now_ms(), "reason": "review"}),
        );
        let first_bot = reviewers.iter().find(|r| r.kind == "bot").map(|r| r.id.clone());
        match &first_bot {
            Some(bot) => task.put("reviewerBotId", bot.clone()),
            None => task.drop_field("reviewerBotId"),
        }
        let count = reviewers.len();
        self.set_status(
            task,
            "review",
            by,
            &format!("{}: waiting for {count}{}", stage.text("name").unwrap_or_default(), if count == 1 { " reviewer." } else { " reviewers." }),
            None,
        );
        self.tell("task.gate", json!({"task": task.clone(), "stage": stage.clone()}));
        if first_bot.is_some() {
            let reply = task.text("result").unwrap_or_default().to_owned();
            self.notify_creator(task, false, false, &reply);
        }
        self.dispatch_external_reviews(task);
    }

    /// Records the merge commit SHA on both `mergeCommit` and `mergedSha` for existing callers.
    pub fn record_merge_commit(task: &mut Value, sha: &str) {
        if sha.is_empty() {
            return;
        }
        task.put("mergeCommit", sha);
        task.put("mergedSha", sha);
    }

    /// Sends a task back from Ship to Build (preferring the gate's `sendBackTo`, else an earlier assignee/worktree run stage).
    pub fn send_back_from_ship(&mut self, task: &mut Value, stage: &Value, reason: &str) {
        let p = self.pipeline_of(task);
        let (index, _) = stage_index(p.as_ref(), stage.text("id").unwrap_or_default());
        let mut target_id: Option<String> = stage.at("exitGate").filled("sendBackTo").map(str::to_owned);
        if target_id.is_none()
            && let Some(p) = &p
            && index > 0
        {
            let earlier = &p.list("stages")[..index as usize];
            let run_of = |s: &&Value| s.at("entryAction").text("kind") == Some("run");
            let build = earlier
                .iter()
                .rev()
                .find(|s| run_of(s) && s.at("entryAction").text("actor") == Some("assignee"))
                .or_else(|| {
                    earlier
                        .iter()
                        .rev()
                        .find(|s| run_of(s) && s.at("entryAction").text("where") == Some("worktree") && s.at("entryAction").text("actor") != Some("verifier"))
                })
                .cloned()
                .or_else(|| send_back_stage(p, stage.text("id").unwrap_or_default()));
            target_id = build.and_then(|b| b.text("id").map(str::to_owned));
        }
        let target = target_id.as_deref().zip(p.as_ref()).and_then(|(id, p)| p.list("stages").iter().find(|s| s.text("id") == Some(id)).cloned());
        match target {
            None => self.block(task, reason, &system()),
            Some(target) => {
                let _ = self.send_back(task, &system(), reason, target.text("id"));
            }
        }
    }

    /// A pull request's description: the task's result, its acceptance criteria, and where it came from.
    pub fn pull_request_body(&self, task: &Value) -> String {
        let p = self.pipeline_of(task);
        let stages: &[Value] = p.as_ref().map_or(&[][..], |p| p.list("stages"));
        let spec = stages.iter().find(|s| s.at("entryAction").text("kind") == Some("run") && s.at("entryAction").text("actor") == Some("orchestrator"));
        let build = stages.iter().find(|s| s.at("entryAction").text("kind") == Some("run") && s.at("entryAction").text("where") == Some("worktree"));
        let result = build.and_then(|b| task.at("stageResults").filled(b.text("id").unwrap_or_default())).or_else(|| task.filled("result")).unwrap_or_default();
        let criteria = spec.and_then(|s| task.at("stageResults").filled(s.text("id").unwrap_or_default()));
        let text = format!(
            "{}{}\n\n---\nOpened by Botkins from the task “{}” ({}), pipeline {}.",
            if result.is_empty() { "(no summary)" } else { js::trim(result) },
            criteria.map(|c| format!("\n\n## Acceptance criteria\n\n{}", js::trim(c))).unwrap_or_default(),
            task.text("title").unwrap_or_default(),
            task.text("id").unwrap_or_default(),
            p.as_ref().and_then(|p| p.text("name")).unwrap_or("none")
        );
        js::head(&text, 60_000).to_owned()
    }

    // ── Gate decisions ──────────────────────────────────────────────────────────────────────────

    /// A release stage has its own authoritative result. Keep any generated
    /// report in chat history, without resolving a resultRef back to its claim.
    fn release_result(&mut self, task: &mut Value, by: &Value) -> std::result::Result<Option<String>, ()> {
        let Some(result) = crate::release::conclusion(task) else { return Ok(None) };
        let stage = task.text("stageId").unwrap_or_default().to_owned();
        task.drop_field("resultRef");
        if task.has("stageResultRefs") {
            task.object_mut("stageResultRefs").remove(&stage);
        }
        let summary = match &result {
            Ok(text) | Err(text) => text,
        };
        task.put("result", summary.clone());
        task.object_mut("stageResults").insert(stage, summary.clone().into());
        result.map(Some).map_err(|problem| self.block(task, &problem, by))
    }

    /// Moves a task past its stage: into the next one, or Done after the last.
    pub fn pass(&mut self, task: &mut Value, by: &Value, note: &str) {
        let (Some(p), Some(stage)) = (self.pipeline_of(task), self.stage_of_task(task)) else { return };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let Ok(verified) = self.release_result(task, by) else { return };
        let note = verified.as_deref().unwrap_or(note);
        self.close_stage(task, "passed", by, note);
        for key in ["gate", "reviewDecisions", "reviewerBotId", "shipChecksStartedAt", "shipApprovedBy"] {
            task.drop_field(key);
        }
        let id = id_of(task).to_owned();
        self.clear_pending_reviews(&id);
        self.cancel_external_reviews(task, None);
        let stage_name = stage.text("name").unwrap_or_default().to_owned();
        let Some(next) = next_stage(&p, &stage_id) else {
            task.drop_field("stageRun");
            let words = format!("{stage_name}: {} Pipeline finished.", if note.is_empty() { "passed" } else { note });
            self.set_status(task, "done", by, &words, None);
            return;
        };
        let status = task.text("status").unwrap_or_default().to_owned();
        let words = format!("{stage_name} → {}{}", next.text("name").unwrap_or_default(), if note.is_empty() { ".".to_owned() } else { format!(". {note}") });
        self.record_history(task, &status, &status, by, &words, None);
        if matches!(status.as_str(), "blocked" | "review" | "working") {
            task.put("status", "ready");
        }
        self.enter(task, &next, by, "", false);
    }

    /// Sends a task back to an earlier stage with a note: its bot continues there, in the same chat or worktree.
    pub fn send_back(&mut self, task: &mut Value, by: &Value, note: &str, to: Option<&str>) -> Result<()> {
        let p = self.pipeline_of(task);
        let stage = self.stage_of_task(task);
        let (Some(p), Some(stage)) = (p, stage) else { return Err(Error::new("This stage has no earlier stage to send work back to.")) };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let target = match to {
            Some(to) => p.list("stages").iter().find(|s| s.text("id") == Some(to)).cloned(),
            None => send_back_stage(&p, &stage_id),
        };
        let Some(target) = target else { return Err(Error::new("This stage has no earlier stage to send work back to.")) };
        let trimmed = js::trim(note);
        let words = clip(if trimmed.is_empty() { "Changes requested." } else { trimmed }, NOTE_MAX);
        self.close_stage(task, "sent_back", by, &words);
        for key in ["gate", "reviewDecisions", "reviewerBotId", "shipChecksStartedAt", "shipApprovedBy"] {
            task.drop_field(key);
        }
        let id = id_of(task).to_owned();
        self.clear_pending_reviews(&id);
        self.cancel_external_reviews(task, None);
        let pending = self.pending_note(by, &words, "review", now_ms());
        task.put("pendingNote", Value::Object(pending));
        let stage_name = stage.text("name").unwrap_or_default();
        let target_name = target.text("name").unwrap_or_default();
        let recorded = self.record_update(task, by, &format!("Sent back from {stage_name} to {target_name}: {words}"), "send_back", false, false);
        self.after_update(&id, recorded);
        let status = task.text("status").unwrap_or_default().to_owned();
        self.record_history(task, &status, &status, by, &format!("{stage_name} → {target_name}: sent back. {words}"), None);
        task.put("status", "ready");
        self.enter(task, &target, by, &format!("Sent back from {stage_name}."), false);
        Ok(())
    }

    /// A person moves a task to any stage of its pipeline (a drag on the Board).
    pub fn move_to_stage(&mut self, task: &mut Value, stage: &Value, by: &Value, note: &str) -> Result<()> {
        let Some(p) = self.pipeline_of(task) else { return Err(Error::new("This task isn't in a pipeline.")) };
        if task.text("status") == Some("working") && !self.is_stopped_idle(task) {
            return Err(Error::new("Stop the task's chat before moving it."));
        }
        if stage.as_str() == Some("done") {
            self.cancel_external_reviews(task, None);
            self.close_stage(task, "moved", by, note);
            task.drop_field("gate");
            self.set_status(task, "done", by, if note.is_empty() { "Moved to Done." } else { note }, None);
            return Ok(());
        }
        let Some(target) = p.list("stages").iter().find(|s| s.at("id") == stage).cloned() else { return Err(Error::new("This pipeline has no such stage.")) };
        let from_status = task.text("status").unwrap_or_default().to_owned();
        self.close_stage(task, "moved", by, note);
        for key in ["gate", "reviewDecisions", "reviewerBotId", "shipChecksStartedAt", "shipApprovedBy"] {
            task.drop_field(key);
        }
        let id = id_of(task).to_owned();
        self.clear_pending_reviews(&id);
        self.cancel_external_reviews(task, None);
        task.drop_field("stoppedAt");
        if task.text("status") != Some("later") {
            task.put("status", "ready");
        }
        let status = task.text("status").unwrap_or_default().to_owned();
        let words = format!("Moved to {}{}", target.text("name").unwrap_or_default(), if note.is_empty() { ".".to_owned() } else { format!(": {note}") });
        self.record_history(task, &from_status, &status, by, &words, None);
        self.enter(task, &target, by, note, false);
        Ok(())
    }

    /// A plain lane move of a pipeline task: Later parks it in its stage, Ready runs its stage again, Done and Archived end
    /// it. A move to Done or Ready from an open review gate is a decision on it, as a bot reviewer's task_update makes.
    pub fn lane_move(&mut self, task: &mut Value, status: &str, by: &Value, note: &str) -> Result<Moved> {
        if task.truthy("gate") && task.text("status") == Some("review") && (status == "done" || status == "ready") {
            let actor = if matches!(by.as_str(), Some("person" | "owner")) {
                json!({"kind": "person", "id": "owner"})
            } else if let Some(principal) = by.as_str().and_then(|b| b.strip_prefix("external:")) {
                json!({"kind": "external", "id": principal})
            } else if by.as_str().is_some_and(|b| self.is_bot(b)) {
                json!({"kind": "bot", "id": by})
            } else {
                json!({"kind": "person", "id": by})
            };
            return Ok(Moved::Decide(Decision {
                task: id_of(task).to_owned(),
                decision: if status == "done" { "approve" } else { "send_back" },
                actor,
                note: note.to_owned(),
            }));
        }
        let stage = self.stage_of_task(task);
        if status == "done" || status == "archived" {
            self.cancel_external_reviews(task, None);
            self.close_stage(task, if status == "done" { "passed" } else { "skipped" }, by, note);
            for key in ["gate", "shipChecksStartedAt", "shipApprovedBy"] {
                task.drop_field(key);
            }
            self.set_status(task, status, by, note, None);
            return Ok(Moved::Done);
        }
        if status == "later" {
            self.cancel_external_reviews(task, None);
            for key in ["gate", "shipChecksStartedAt", "shipApprovedBy"] {
                task.drop_field(key);
            }
            self.set_status(task, "later", by, note, None);
            return Ok(Moved::Done);
        }
        if status == "ready" {
            if !note.is_empty() {
                let clipped = clip(note, NOTE_MAX);
                let from = task.text("status").unwrap_or_default().to_owned();
                let pending = self.pending_note(by, &clipped, &from, now_ms());
                task.put("pendingNote", Value::Object(pending));
                let id = id_of(task).to_owned();
                let recorded = self.record_update(task, by, &clipped, "send_back", false, false);
                self.after_update(&id, recorded);
            }
            for key in ["gate", "shipChecksStartedAt", "shipApprovedBy"] {
                task.drop_field(key);
            }
            let from_status = task.text("status").unwrap_or_default().to_owned();
            task.put("status", "ready");
            self.record_history(task, &from_status, "ready", by, note, None);
            if let Some(stage) = stage {
                self.activate(task, &stage, by);
            }
            return Ok(Moved::Done);
        }
        self.set_status(task, status, by, note, None);
        Ok(Moved::Done)
    }

    /// A Bring in finished: a task whose Ship gate waits on that thread passes it.
    pub fn brought_in(&mut self, chat: &str) {
        let Some(found) = self.all().iter().find(|t| t.text("threadChatId") == Some(chat) && self.owns(t)).cloned() else { return };
        let mut task = found;
        let Some(stage) = self.stage_of_task(&task) else { return };
        if stage.at("exitGate").text("kind") != Some("merged") && stage.at("entryAction").text("kind") != Some("ship") {
            return;
        }
        let sha = self.st.chat(chat).map(|c| c.extra.at("job").text("mergedSha").unwrap_or_default().to_owned()).unwrap_or_default();
        if !sha.is_empty() {
            Self::record_merge_commit(&mut task, &sha);
        }
        let note = format!("Brought in{}.", if sha.is_empty() { String::new() } else { format!(" as {sha}") });
        self.pass(&mut task, &system(), &note);
        self.put(&task);
    }

    /// What a bot reads of a task's pipeline in task_list.
    pub fn pipeline_summary(&self, task: &Value) -> Option<Value> {
        let p = self.pipeline_of(task)?;
        let stage = self.stage_of_task(task);
        let mut out = Map::new();
        out.insert("pipeline".into(), p.at("name").clone());
        if let Some(stage) = &stage {
            out.insert("stage".into(), stage.at("name").clone());
            out.insert("stageId".into(), stage.at("id").clone());
        }
        if truthy(task.at("gate")) {
            let waiting: Vec<Value> =
                task.at("gate").list("waitingOn").iter().map(|a| self.actor_label(a).map_or_else(|| a.at("id").clone(), Value::from)).collect();
            out.insert("gate".into(), json!({"kind": task.at("gate").at("kind"), "waitingOn": waiting}));
        }
        for key in ["branch", "threadChatId", "prUrl", "mergeCommit"] {
            if task.truthy(key) {
                out.insert(key.into(), task.at(key).clone());
            }
        }
        Some(Value::Object(out))
    }

    /// What a pipeline says about whether a gate has been decided by this actor: used by `decide`.
    pub(crate) fn gate_vote(&self, task: &Value, who: &Actor) -> (bool, bool) {
        let owner = who.kind == "person" && who.id == "owner";
        let who_value = who.to_value();
        let waiting = task.at("gate").list("waitingOn").iter().any(|a| same_actor(Some(a), Some(&who_value)));
        let reviewers = task.at("gate").text("kind").unwrap_or_default().starts_with("reviewers")
            && self.reviewers_for_gate(task).iter().any(|a| same_actor(Some(&a.to_value()), Some(&who_value)));
        (owner, waiting || reviewers)
    }

    /// Whether a pipeline's built-in reviewers rule evaluates to approved for the task as it stands at a review gate.
    pub(crate) fn gate_review_state(&self, task: &Value) -> bk_team::task_roles::ReviewState {
        let mut probe = task.clone();
        let reviewers = self.reviewers_for_gate(task);
        probe.put("reviewers", Value::Array(reviewers.iter().map(Actor::to_value).collect()));
        probe.put("reviewRule", if task.at("gate").text("kind") == Some("reviewers_any") { "any" } else { "all" });
        evaluate_review_state(Some(&probe), &TaskContext::default())
    }
}

/// The pipeline a task is in, as `st` has it.
pub(crate) fn pipeline_in(st: &State, task: &Value) -> Option<Value> {
    task.filled("pipelineId").and_then(|id| find_pipeline(st.docs(Docs::Workflows), id))
}

/// The stage a task is at, as `st` has it.
pub fn stage_in(st: &State, task: &Value) -> Option<Value> {
    let p = pipeline_in(st, task)?;
    let id = task.filled("stageId")?;
    p.list("stages").iter().find(|s| s.text("id") == Some(id)).cloned()
}

fn id_or(stage: &Value) -> String {
    stage.text("id").unwrap_or_default().to_owned()
}

/// The first GitHub pull request link in a text (`pullRequestUrlOf` of jobs.mjs).
pub(crate) fn pull_request_url_of(text: &str) -> Option<String> {
    const MARK: &str = "https://github.com/";
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let mut from = 0;
    while let Some(at) = text[from..].find(MARK) {
        let start = from + at;
        let rest = &text[start + MARK.len()..];
        let owner = rest.find(|c| !part(c)).unwrap_or(rest.len());
        if owner > 0 && rest[owner..].starts_with('/') {
            let rest = &rest[owner + 1..];
            let repo = rest.find(|c| !part(c)).unwrap_or(rest.len());
            if repo > 0 && rest[repo..].starts_with("/pull/") {
                let digits = rest[repo + 6..].bytes().take_while(u8::is_ascii_digit).count();
                if digits > 0 {
                    return Some(text[start..start + MARK.len() + owner + 1 + repo + 6 + digits].to_owned());
                }
            }
        }
        from = start + 1;
    }
    None
}

/// Whether the engine runs this task, as `st` has it (it is in a pipeline that still exists, at a stage).
pub fn owns_in(st: &State, task: &Value) -> bool {
    task.text("kind") != Some("epic") && stage_in(st, task).is_some()
}

/// Who a stage's entry action asks to run it, as `st` has it.
pub(crate) fn stage_actor_in(st: &State, task: &Value, stage: Option<&Value>) -> Option<Actor> {
    let own = stage_in(st, task);
    let stage = stage.or(own.as_ref())?;
    let action = stage.at("entryAction");
    if action.text("kind") != Some("run") {
        return None;
    }
    let visible_bot =
        |id: &str| st.bot(id).filter(|b| b.extra.at("hidden") != &Value::Bool(true) && !b.extra.truthy("hidden")).map(|b| Actor::new("bot", b.id.clone()));
    if let Some(id) = action.filled("botId") {
        return visible_bot(id);
    }
    match action.text("actor") {
        Some("orchestrator") => {
            task_orchestrator(Some(task)).or_else(|| task_orchestrator(ancestor_epic_in(st, task).as_ref())).or_else(|| task_assignee(Some(task)))
        }
        Some("verifier") => {
            let verifier = task.at("verifier");
            normalize_actor(if verifier.is_null() { None } else { Some(verifier) }, false, "actor").ok().flatten().or_else(|| task_assignee(Some(task)))
        }
        _ => task_assignee(Some(task)),
    }
}

/// The bot the dispatcher starts for a pipeline task that waits in a run stage, as `st` has it.
pub(crate) fn dispatch_bot_in(st: &State, me: &Tasks, task: &Value) -> Option<String> {
    if !owns_in(st, task) || task.truthy("gate") || me.starting.lock().contains(id_of(task)) {
        return None;
    }
    if let Some(actor) = stage_actor_in(st, task, None).filter(|a| a.kind == "bot") {
        return Some(actor.id);
    }
    let stage = stage_in(st, task)?;
    let action = stage.at("entryAction");
    if action.text("kind") == Some("ship") && action.text("mode") == Some("pr") {
        let assignee = task_assignee(Some(task))?;
        return (assignee.kind == "bot").then_some(assignee.id);
    }
    None
}

/// The runner key (a bot's id or `external:<principalId>`) for a pipeline task waiting in a run stage, as `st` has it.
pub(crate) fn dispatch_runner_in(st: &State, me: &Tasks, task: &Value) -> Option<String> {
    if let Some(bot) = dispatch_bot_in(st, me, task) {
        return Some(bot);
    }
    if !owns_in(st, task) || task.truthy("gate") || me.starting.lock().contains(id_of(task)) {
        return None;
    }
    stage_actor_in(st, task, None).filter(|a| a.kind == "external").map(|a| external_by_ref(&a.id))
}
