//! `task_update`, the tool that changes a task or an Epic, moves it between lanes and stages, and decides a gate it reviews.
//!
//! Follows `task_update` in `tools` of desktop/desktop/tasks.mjs. It is in three steps, because the person may be asked, a model is
//! looked up and a gate may wait for jobs, and none of that is done while the state is held. Every step reads the task again.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::Use;
use bk_team::task_roles::{Actor, REVIEW_RULES, same_actor, task_assignee, task_reviewers};

use crate::{
    Tasks,
    board::{MoveOpts, TieSet, Ties},
    cx::{Cx, truthy},
    moves::Reviewed,
    pipelines::PipelineRef,
    text::{body, target_date_field, text_field},
    tool_create::{ModelPick, work_type_of},
    tools::{Scene, shown},
    updates::Recorded,
};

/// What the first step found.
enum Opening {
    /// The task is the one being worked on: its answer is ready.
    Answer(Value),
    /// A script command is in the words: the person is asked first.
    Ask {
        invocation: Value,
        about: Vec<String>,
    },
    Go,
}

/// What the second step settled, before a model may be looked up.
struct Plan {
    next_assignee: Option<Option<Actor>>,
    next_bot_id: Option<String>,
    next_project: Option<Option<String>>,
    next_orchestrator: Option<Option<Actor>>,
    next_reviewers: Option<Vec<Actor>>,
    next_target: Option<Option<String>>,
    editing: bool,
    running: bool,
    checked_title: Option<String>,
    checked_body: Option<String>,
    checked_files: Option<Vec<Value>>,
    next_verifier: Option<Option<Actor>>,
    next_links: Option<TieSet>,
    changed_links: bool,
    work_type: Option<Value>,
    wants_model: bool,
    version: Value,
}

/// What is left to do once the state is let go.
enum Tail {
    None,
    Decide { decision: &'static str, actor: Value, note: Value },
}

fn is_epic(task: &Value) -> bool {
    task.text("kind") == Some("epic")
}

impl Cx<'_> {
    fn update_open(&mut self, scene: &Scene, args: &Value) -> Result<Opening> {
        let bot = &scene.bot;
        let run = &scene.run;
        let mut t = self.get(args.at("id"))?;
        if !self.can_manage(&bot.id, &t) {
            return Err(Error::new("You can only change your own tasks, or tasks you created or orchestrate."));
        }
        let status = args.at("status");
        let has_status = truthy(status);
        let retie = args.has("depends_on") || args.has("parent") || args.has("project");
        // A bot-reviewed task in review can only be accepted or sent back by a configured reviewer or orchestrator (or its creator).
        let active_reviewer = t.filled("reviewerBotId").map(str::to_owned).or_else(|| self.resolve_orchestrator_bot_id(&t));
        let bot_reviewers = self.resolve_bot_reviewer_ids(&t);
        let bot_is_reviewer =
            active_reviewer.as_deref() == Some(bot.id.as_str()) || bot_reviewers.contains(&bot.id) || t.text("createdBy") == Some(bot.id.as_str());
        if run.task_id.as_deref() != t.text("id")
            && has_status
            && t.text("status") == Some("review")
            && status.as_str() != Some("review")
            && (active_reviewer.is_some() || !bot_reviewers.is_empty() || self.is_bot_creator(t.at("createdBy")))
            && !bot_is_reviewer
        {
            return Err(Error::new("Only the bot that created this task or orchestrates it can accept or send it back from Review."));
        }
        // The task being worked on keeps the person's wording, and its status is the board's to set when the reply ends. A bot that marks
        // its own task done, or hands it in for review, has done nothing wrong: the call succeeds and says what will happen.
        if run.task_id.as_deref() == t.text("id")
            && (has_status || args.has("title") || args.has("details") || retie || args.has("kind") || args.has("attachments"))
        {
            if args.has("priority") {
                t.put("priority", args.at("priority").clone());
                t.put("updatedAt", now_ms());
                self.put(&t);
            }
            let resolved = self.resolve_orchestrator_bot_id(&t);
            let review_dest = if self.review_mode(&t) == "auto" && (resolved.is_some() || self.is_bot_creator(t.at("createdBy"))) {
                "Done (auto-accepted)".to_owned()
            } else if let Some(resolved) = &resolved {
                format!("{} for review", self.bot_name(resolved).unwrap_or_else(|| "its reviewer".into()))
            } else {
                "Review".to_owned()
            };
            let mut notes = Vec::new();
            if matches!(status.as_str(), Some("done" | "review")) {
                notes.push(format!("Noted. This task moves to {review_dest} when your reply ends, with your reply as its result, and the person marks it done. Put the result in your reply."));
            } else if has_status {
                notes.push(format!("You are working on this task now, so its status stays as it is: it moves to {review_dest} by itself when your reply ends. To leave it unfinished, say in your reply what is left."));
            }
            if args.has("title") || args.has("details") {
                notes.push("Its title and details stay as the person wrote them while you work on it. Put what you found in your reply: that is recorded as the task's result.".to_owned());
            }
            if retie {
                notes.push("What it waits on and what it is a part of stay as they are while you work on it.".to_owned());
            }
            // The note comes first, and what happens next is said beside the status, so a bot that reads only `status: "working"` doesn't take its request for ignored.
            let mut out = Map::new();
            out.insert("note".into(), notes.join(" ").into());
            if let Value::Object(view) = self.task_view(&t) {
                out.extend(view);
            }
            out.insert("next".into(), "review, when your reply ends".into());
            return Ok(Opening::Answer(Value::Object(out)));
        }
        // A task whose text is a script command, as it would be after this change: a bot changes it, or readies it, only with the person's yes.
        let after_title = if args.has("title") { args.at("title").clone() } else { t.at("title").clone() };
        let after_body = if args.has("details") { Value::from(body(args.at("details"))?) } else { t.at("body").clone() };
        let invocation = if args.has("title") || args.has("details") || status.as_str() == Some("ready") {
            let words = after_body.as_str().map(js::trim).filter(|b| !b.is_empty()).or(after_title.as_str().filter(|t| !t.is_empty())).unwrap_or_default();
            self.me.links.scripts.invocation(self.st, words)
        } else {
            None
        };
        let Some(invocation) = invocation else { return Ok(Opening::Go) };
        if truthy(run.extra.at("scheduleId")) || run.task_id.is_some() || run.workflow_run_id.is_some() {
            return Err(Error::new("A task that runs a script command can only be changed with the person there. Ask them to."));
        }
        let changes: Vec<String> = [
            args.has("title").then(|| "title".to_owned()),
            args.has("details").then(|| "details".to_owned()),
            has_status.then(|| format!("status {}", js::string(status))),
        ]
        .into_iter()
        .flatten()
        .collect();
        let about = vec![format!("Task: {}", shown(&js::string(&after_title))), format!("Change: {}", changes.join(", "))];
        Ok(Opening::Ask { invocation, about })
    }

    /// Everything `task_update` checks up to the choice of a model.
    fn update_plan(&mut self, scene: &Scene, args: &Value) -> Result<Plan> {
        let bot = &scene.bot;
        let run = &scene.run;
        let t = self.get(args.at("id"))?;
        let own = run.task_id.as_deref() == t.text("id");
        let chat_task = run.extra.text("chatTaskId") == t.text("id");
        let _status = args.at("status");
        let orch_ref = if args.has("orchestrator") {
            Some(args.at("orchestrator"))
        } else if !args.has("reviewers") && args.has("reviewer") {
            Some(args.at("reviewer"))
        } else {
            None
        };
        let retie = args.has("depends_on") || args.has("parent") || args.has("project");
        let blank = |value: &Value| value.is_null() || value.as_str() == Some("");
        let next_assignee = if args.has("assignee") {
            Some(if blank(args.at("assignee")) { None } else { self.actor_by_ref(bot, args.at("assignee"), "assignee")? })
        } else if args.has("bot") {
            Some(if blank(args.at("bot")) { None } else { self.bot_actor(bot, args.at("bot"), "assignee")? })
        } else {
            None
        };
        let next_bot_id = match &next_assignee {
            Some(actor) => actor.as_ref().filter(|a| a.kind == "bot").map(|a| a.id.clone()),
            None => t.filled("botId").map(str::to_owned),
        };
        let for_bot = next_bot_id.as_deref().and_then(|id| self.st.bot(id)).cloned();
        let next_project = self.project_by_ref(bot, args.has("project").then(|| args.at("project")), for_bot.as_ref())?;
        let next_orchestrator = match orch_ref {
            Some(reference) => Some(if blank(reference) { None } else { self.actor_by_ref(bot, reference, "orchestrator")? }),
            None => None,
        };
        let next_reviewers = if args.has("reviewers") {
            let list = args.at("reviewers").as_array().ok_or_else(|| Error::new("reviewers.map is not a function"))?;
            Some(list.iter().map(|r| self.actor_by_ref(bot, r, "reviewer")).collect::<Result<Vec<_>>>()?.into_iter().flatten().collect::<Vec<_>>())
        } else {
            None
        };
        let next_target = if args.has("target_date") { target_date_field(Some(args.at("target_date")))? } else { None };
        let editing = ["title", "details", "priority", "kind", "review", "attachments", "review_rule"].iter().any(|key| args.has(key))
            || next_assignee.is_some()
            || next_orchestrator.is_some()
            || next_reviewers.is_some()
            || next_target.is_some();
        let running = t.text("status") == Some("working") && !own && !chat_task && !self.is_stopped_idle(&t);
        // Pre-validate all running-task refusals and field checks before changing the task or steering.
        let checked_title = if args.has("title") { Some(text_field(args.at("title"), 160, "task title")?) } else { None };
        let checked_body = if args.has("details") { Some(body(args.at("details"))?) } else { None };
        let checked_files = if args.has("attachments") { Some(bk_talk::canvas::validate_attachments(args.at("attachments"))?) } else { None };
        let next_verifier = if args.has("verifier") && !own {
            Some(if blank(args.at("verifier")) { None } else { self.actor_by_ref(bot, args.at("verifier"), "verifier")? })
        } else {
            None
        };
        let mut next_links = None;
        let mut changed_links = false;
        if retie {
            let tied = self.ties_from(bot, args)?;
            let project_value = next_project.as_ref().map(|id| id.clone().map_or(Value::Null, Value::from));
            let links = self.links(
                t.text("id"),
                next_bot_id.as_deref(),
                Ties { project: project_value.as_ref(), parent: tied.get("parentId"), depends: tied.get("dependsOn") },
            )?;
            let joined = |list: &[Value]| list.iter().map(js::string).collect::<Vec<_>>().join(",");
            changed_links = (next_project.is_some() && links.get("projectId").unwrap_or(&Value::Null) != t.at("projectId"))
                || (args.has("parent") && links.get("parentId").unwrap_or(&Value::Null) != t.at("parentId"))
                || (args.has("depends_on")
                    && joined(links.get("dependsOn").and_then(Value::as_array).map_or(&[], Vec::as_slice)) != joined(t.list("dependsOn")));
            if changed_links && t.text("status") == Some("working") && !chat_task && !self.is_stopped_idle(&t) {
                return Err(Error::new("That task is running."));
            }
            next_links = Some(links);
        }
        let work_type = work_type_of(args)?;
        if work_type.as_ref().is_some_and(truthy) && (own || running) {
            return Err(Error::new("Change the work type when the task stops."));
        }
        let wants_model = (args.has("model") || args.has("reasoning_effort")) && !own;
        if wants_model {
            if is_epic(&t) {
                return Err(Error::new("An Epic runs nothing itself: give its child tasks a model instead."));
            }
            if t.text("status") == Some("working") && !self.is_stopped_idle(&t) {
                return Err(Error::new("That task is running. Change its model when it stops."));
            }
        }
        Ok(Plan {
            next_assignee,
            next_bot_id,
            next_project,
            next_orchestrator,
            next_reviewers,
            next_target,
            editing,
            running,
            checked_title,
            checked_body,
            checked_files,
            next_verifier,
            next_links,
            changed_links,
            work_type,
            wants_model,
            version: t.at("updatedAt").clone(),
        })
    }

    /// The rest of `task_update`: the pipeline and stage checks, then every change. Gives what is left to do once the state is let go.
    fn update_apply(&mut self, scene: &Scene, args: &Value, plan: Plan, pick: Option<ModelPick>, recorded: &mut Option<Recorded>) -> Result<(Tail, Value)> {
        let bot = &scene.bot;
        let _run = &scene.run;
        let by = Value::from(bot.id.as_str());
        let mut t = self.get(args.at("id"))?;
        let outcome = self.update_changes(scene, args, plan, pick, &mut t, &by, recorded);
        self.put(&t);
        let tail = outcome?;
        Ok((tail, t))
    }

    #[allow(clippy::too_many_arguments)]
    fn update_changes(
        &mut self,
        scene: &Scene,
        args: &Value,
        plan: Plan,
        pick: Option<ModelPick>,
        t: &mut Value,
        by: &Value,
        recorded: &mut Option<Recorded>,
    ) -> Result<Tail> {
        let bot = &scene.bot;
        let run = &scene.run;
        let id = t.text("id").unwrap_or_default().to_owned();
        let own = run.task_id.as_deref() == Some(id.as_str());
        let chat_task = run.extra.text("chatTaskId") == Some(id.as_str());
        let status = args.at("status");
        let has_status = truthy(status);
        let note = args.at("note");
        let note_text = if note.is_null() { String::new() } else { js::string(note) };
        let mut next_pipeline: Option<Option<String>> = None;
        if args.has("pipeline") && !own {
            let project = match &plan.next_project {
                Some(id) => id.clone(),
                None => t.text("projectId").map(str::to_owned),
            };
            next_pipeline = Some(match self.pipeline_by_ref(Some(args.at("pipeline")), project.as_deref())? {
                PipelineRef::Id(id) => Some(id),
                PipelineRef::None | PipelineRef::Unset => None,
            });
            if plan.running && next_pipeline.as_ref().unwrap_or(&None).as_deref() != t.text("pipelineId") {
                return Err(Error::new("That task is running. Change its pipeline when it stops."));
            }
        }
        let mut stage_target: Option<Value> = None;
        if args.has("stage") && !own {
            let Some(pipeline) = self.pipeline_of(t) else { return Err(Error::new("That task isn't in a pipeline.")) };
            let wanted = js::trim(&js::string(args.at("stage"))).to_lowercase();
            let stages = pipeline.list("stages");
            let found = if wanted == "done" {
                Some(json!({"id": "done"}))
            } else {
                stages.iter().find(|s| s.text("id") == Some(wanted.as_str()) || s.text("name").unwrap_or_default().to_lowercase() == wanted).cloned()
            };
            let Some(found) = found else {
                let names: Vec<&str> = stages.iter().map(|s| s.text("name").unwrap_or_default()).collect();
                return Err(Error::new(format!("Its pipeline has no stage “{}”. Stages: {}, done.", js::string(args.at("stage")), names.join(", "))));
            };
            if t.text("status") == Some("working") && !self.is_stopped_idle(t) {
                return Err(Error::new("Stop the task's chat before moving it."));
            }
            stage_target = Some(found);
        }
        if has_status && status.as_str() != t.text("status") && !own && !chat_task && plan.running {
            return Err(Error::new("Stop the task's chat before moving it."));
        }
        if (plan.editing || args.has("verifier")) && plan.running {
            if !self.can_interject(&json!({"kind": "bot", "id": bot.id}), t) {
                return Err(Error::new("Only the owner, creator, orchestrator or a reviewer can update a running task."));
            }
            if args.has("kind") && args.text("kind").unwrap_or("") != t.text("kind").unwrap_or("task") {
                return Err(Error::new("That task is running. Change its type when it stops."));
            }
            if let Some(next) = &plan.next_assignee {
                let current = task_assignee(Some(t)).map(|a| a.to_value());
                if !same_actor(current.as_ref(), next.as_ref().map(|a| a.to_value()).as_ref()) {
                    return Err(Error::new("That task is running. Change its assignee when it stops."));
                }
            }
        }
        if plan.editing {
            let before_edit = plan.running.then(|| self.snapshot_editable_fields(t));
            let prev_reviewer = t.text("reviewerBotId").map(str::to_owned);
            if let Some(title) = &plan.checked_title {
                t.put("title", title.as_str());
            }
            if let Some(text) = &plan.checked_body {
                t.put("body", text.as_str());
            }
            if args.has("priority") {
                t.put("priority", args.at("priority").clone());
            }
            if args.has("kind") {
                if args.text("kind") == Some("epic") {
                    t.put("kind", "epic");
                } else {
                    t.drop_field("kind");
                }
            }
            if args.has("review") {
                t.put("review", args.at("review").clone());
            }
            t.put("updatedAt", now_ms());
            if let Some(files) = &plan.checked_files {
                if files.is_empty() {
                    t.drop_field("attachments");
                } else {
                    t.put("attachments", Value::Array(files.clone()));
                }
            }
            if let Some(date) = &plan.next_target {
                match date {
                    Some(date) if !date.is_empty() => t.put("targetDate", date.as_str()),
                    _ => t.drop_field("targetDate"),
                }
            }
            if is_epic(t) {
                t.put("botId", Value::Null);
                t.drop_field("assignee");
            } else if let Some(next) = &plan.next_assignee {
                match next {
                    Some(actor) => {
                        t.put("assignee", actor.to_value());
                        t.put("botId", if actor.kind == "bot" { Value::from(actor.id.as_str()) } else { Value::Null });
                    }
                    None => {
                        t.drop_field("assignee");
                        t.put("botId", Value::Null);
                    }
                }
            }
            let review_given = args.has("review");
            if let Some(next) = &plan.next_orchestrator {
                match next {
                    None => {
                        t.drop_field("orchestrator");
                        t.drop_field("orchestratorBotId");
                        if !review_given && t.text("review") == Some("bot") {
                            t.put("review", if self.is_bot_creator(t.at("createdBy")) { "creator" } else { "person" });
                        }
                    }
                    Some(actor) => {
                        t.put("orchestrator", actor.to_value());
                        if actor.kind == "bot" {
                            t.put("orchestratorBotId", actor.id.as_str());
                            if !review_given && plan.next_reviewers.is_none() && !is_epic(t) && t.text("review") != Some("auto") {
                                t.put("review", "bot");
                            }
                        } else {
                            t.drop_field("orchestratorBotId");
                        }
                    }
                }
            }
            if let Some(reviewers) = &plan.next_reviewers {
                t.put("reviewers", Value::Array(reviewers.iter().map(Actor::to_value).collect()));
                if reviewers.is_empty() && !args.has("review_rule") {
                    t.drop_field("reviewRule");
                }
                if !review_given && !is_epic(t) {
                    let has_bot = reviewers.iter().any(|r| r.kind == "bot");
                    let has_person = reviewers.iter().any(|r| r.kind == "person");
                    t.put(
                        "review",
                        if reviewers.is_empty() {
                            "auto"
                        } else if has_bot && !has_person {
                            "bot"
                        } else {
                            "person"
                        },
                    );
                }
            }
            if plan.next_reviewers.is_none() && (review_given || plan.next_orchestrator.is_some()) && !is_epic(t) {
                let mut bare = t.clone();
                bare.drop_field("reviewers");
                bare.drop_field("reviewerBotId");
                let epic = self.ancestor_epic(&bare);
                let project = self.project_of(&bare);
                let is_bot = |id: &str| self.is_bot_creator(&Value::from(id));
                let list =
                    task_reviewers(Some(&bare), &bk_team::task_roles::TaskContext { epic: epic.as_ref(), project: project.as_ref(), is_bot: Some(&is_bot) });
                t.put("reviewers", Value::Array(list.iter().map(Actor::to_value).collect()));
            }
            if args.has("review_rule") {
                let rule = args.at("review_rule");
                if rule.is_null() || rule.as_str() == Some("") {
                    t.drop_field("reviewRule");
                } else if rule.as_str().is_some_and(|rule| REVIEW_RULES.contains(&rule)) {
                    t.put("reviewRule", rule.clone());
                }
            }
            if !has_status && t.text("status") == Some("review") && (plan.next_reviewers.is_some() || plan.next_orchestrator.is_some() || review_given) {
                let next = self.refresh_review_assignment(t);
                if let Some(next) = next.clone().filter(|next| Some(next.as_str()) != prev_reviewer.as_deref()) {
                    t.put("reviewerBotId", next.as_str());
                    let words = format!("Assigned review to {}.", self.bot_name(&next).unwrap_or_else(|| "a bot".into()));
                    self.record_history(t, "review", "review", by, &words, None);
                    self.put(t);
                    let reply = t.text("result").unwrap_or_default().to_owned();
                    self.notify_creator(t, false, false, &reply);
                } else if next.is_none() && prev_reviewer.is_some() {
                    t.drop_field("reviewerBotId");
                    self.clear_pending_reviews(&id);
                }
            }
            if let Some(before) = before_edit {
                *recorded = self.deliver_field_update(t, &before, by);
            }
        }
        if plan.next_links.is_some()
            && plan.changed_links
            && let Some(links) = &plan.next_links
        {
            self.tie(t, links, by);
            t.put("updatedAt", now_ms());
        }
        if let Some(pick) = &pick {
            if pick.confirmed {
                t.put("ownerModel", true);
            } else {
                t.drop_field("ownerModel");
            }
            if pick.clear {
                t.drop_field("model");
            } else if let Some(selection) = &pick.selection {
                t.put("model", selection.clone());
            }
            t.put("updatedAt", now_ms());
        }
        if let Some(work_type) = plan.work_type.as_ref().filter(|w| truthy(w)) {
            t.put("workType", work_type.clone());
            t.put("updatedAt", now_ms());
        }
        if let Some(next) = &plan.next_verifier {
            match next {
                Some(actor) => t.put("verifier", actor.to_value()),
                None => t.drop_field("verifier"),
            }
        }
        if let Some(next) = &next_pipeline {
            let pipeline = next.as_deref().map(Value::from);
            self.set_task_pipeline(t, pipeline.as_ref(), by)?;
        }
        if let Some(stage) = &stage_target {
            self.move_to_stage(t, stage.at("id"), by, &note_text)?;
        }
        if has_status && !own && self.owns(t) && t.truthy("gate") {
            // A gate this bot reviews: done approves, ready (or later) sends it back with the note.
            return Ok(Tail::Decide {
                decision: if status.as_str() == Some("done") { "approve" } else { "send_back" },
                actor: json!({"kind": "bot", "id": bot.id}),
                note: Value::from(note_text),
            });
        }
        if has_status && !own {
            let configured = self.reviewers_of_task(t);
            let multi = t.text("status") == Some("review") && configured.len() > 1 && configured.iter().any(|r| r.kind == "bot" && r.id == bot.id);
            if multi && matches!(status.as_str(), Some("done" | "ready")) {
                self.put(t);
                let decision = Value::from(if status.as_str() == Some("done") { "approved" } else { "changes_requested" });
                let reviewed = self.review_sync(
                    &id,
                    &decision,
                    &json!({"actor": {"kind": "bot", "id": bot.id}}).at("actor").clone(),
                    &Value::from(note_text.as_str()),
                    None,
                );
                if let Some(fresh) = self.find(&id) {
                    *t = fresh;
                }
                if let Reviewed::Decide(d) = reviewed? {
                    self.settle(crate::moves::Moved::Decide(d));
                }
            } else {
                let moved = self.move_task(
                    t,
                    status.as_str().unwrap_or_default(),
                    &MoveOpts { by: Some(by.clone()), note: note.clone(), allow_working: chat_task, external_lineage: None },
                )?;
                self.settle(moved);
            }
        }
        Ok(Tail::None)
    }
}

impl Tasks {
    /// What a recorded update came to once it was steered or queued: `{ update, delivery, deliveryNote? }`.
    pub(crate) async fn delivered(self: &Arc<Self>, ws: &Arc<bk_core::Workspace>, task_id: &str, recorded: &Recorded) -> Value {
        if recorded.steer
            && let Some((chat, turn)) = &recorded.live
        {
            self.flush_updates(task_id, chat, turn).await;
        }
        self.with(ws, |cx| {
            let task = cx.find(task_id).unwrap_or_default();
            let entry = task.list("updates").iter().find(|u| u.at("id") == recorded.entry.at("id")).cloned().unwrap_or_else(|| recorded.entry.clone());
            let mut out = json!({"update": entry.clone(), "delivery": entry.at("delivery")});
            if truthy(entry.at("deliveryNote")) {
                out.put("deliveryNote", entry.at("deliveryNote").clone());
            }
            out
        })
    }

    /// `task_update`.
    pub(crate) async fn tool_update(self: &Arc<Self>, scene: Scene, used: Use) -> Result<Value> {
        let ws = used.ws.clone();
        let args = if used.args.is_object() { used.args.clone() } else { Value::Object(Map::new()) };
        match self.with(&ws, |cx| cx.update_open(&scene, &args))? {
            Opening::Answer(answer) => return Ok(answer),
            Opening::Ask { invocation, about } => {
                let what = format!("Let a task run the script command /{}?", js::string(invocation.at("name")));
                let yes = self.links.scripts.approve(&ws, &scene.bot.id, &scene.chat, &invocation, what, about).await;
                scene.still_active(&ws)?;
                if !yes {
                    return Ok(Value::from("The person declined."));
                }
            }
            Opening::Go => {}
        }
        let plan = self.with(&ws, |cx| cx.update_plan(&scene, &args))?;
        let id = args.at("id").clone();
        let mut pick = None;
        if plan.wants_model {
            let mut chosen = self.task_model(&ws, &args, plan.next_bot_id.as_deref()).await?;
            if args.at("confirm_override") == &Value::Bool(true) {
                let (title, details) = self.with(&ws, |cx| {
                    let t = cx.get(&id).unwrap_or_default();
                    let title = if args.has("title") && !args.at("title").is_null() { js::string(args.at("title")) } else { js::string(t.at("title")) };
                    let details = if args.has("details") && !args.at("details").is_null() { js::string(args.at("details")) } else { js::string(t.at("body")) };
                    (title, details)
                });
                chosen.confirmed = self
                    .links
                    .models
                    .confirm_delegation(&ws, &scene.chat, &scene.run.id, chosen.selection.as_ref(), format!("Task and its stages: {title}\n{details}"))
                    .await;
                let same = self.with(&ws, |cx| cx.find(id.as_str().unwrap_or_default()).is_some_and(|t| t.at("updatedAt") == &plan.version));
                if !same {
                    return Err(Error::new("This task changed during review."));
                }
            }
            pick = Some(chosen);
        }
        let mut recorded: Option<Recorded> = None;
        let outcome = self.with(&ws, |cx| cx.update_apply(&scene, &args, plan, pick, &mut recorded));
        let task_id = id.as_str().unwrap_or_default().to_owned();
        let delivery = match &recorded {
            Some(recorded) => Some(self.delivered(&ws, &task_id, recorded).await),
            None => None,
        };
        let (tail, _) = outcome?;
        if let Tail::Decide { decision, actor, note } = tail {
            self.decide(&task_id, decision, &actor, &note, None).await?;
        }
        let mut view = self.with(&ws, |cx| cx.find(&task_id).map(|t| cx.task_view(&t)).unwrap_or_default());
        if let (Some(delivery), Value::Object(out)) = (delivery, &mut view) {
            out.insert("update".into(), delivery.at("update").clone());
            out.insert("delivery".into(), delivery.at("delivery").clone());
            if truthy(delivery.at("deliveryNote")) {
                out.insert("deliveryNote".into(), delivery.at("deliveryNote").clone());
            }
        }
        Ok(view)
    }
}
