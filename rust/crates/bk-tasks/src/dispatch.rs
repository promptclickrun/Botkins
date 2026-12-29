//! Starting tasks, what a turn's end does to its task, reviews queued to the reviewer's chat, and the tick that starts Ready tasks.
//!
//! Follows `start`, `needsCreatorReview`, `creatorReviewStarted`, `resolveReviewChat`, `notifyCreator`, `chatTurnStarted`,
//! `expireStopped`, `finished` and `tick` in desktop/desktop/tasks.mjs.

use std::{
    collections::HashMap,
    sync::{Arc, atomic::Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::{Event, QUEUES, Workspace, queued, rules::complete_answer};
use bk_state::{Message, Run, State};
use bk_team::task_roles::task_assignee;

use crate::{
    Tasks,
    cx::{Cx, external_by_ref, truthy},
    limits::{at_limit, limits_of, process_env},
    pipelines::{dispatch_runner_in, owns_in},
    text::PRIORITIES,
    updates::can_steer,
    util::{cut, id_of, tasks},
};

/// What `start` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Started {
    /// The task is Working already.
    Already,
    /// A turn was started for it.
    Working,
    /// A pipeline stage is starting (a worktree may be made first).
    Stage,
}

/// What the first part of a start decided.
pub(crate) enum Plan {
    Already,
    Stage(crate::ships::StageStart),
    Working,
    Send(Box<Prepared>),
}

/// A turn that is about to be started for a task.
pub(crate) struct Prepared {
    pub id: String,
    pub chat: String,
    pub text: String,
    pub options: Map,
    pub from: String,
    pub unseen: bool,
    pub invoked: bool,
    pub prev_seen_id: Value,
    pub prev_seen_seq: Value,
}

impl Cx<'_> {
    /// Whether a chat is busy for a review: a turn, a job, or other work waiting that is not this task's review.
    fn busy_for(&self, chat: &str, task: &str) -> bool {
        self.ws.active.has(chat) || self.me.links.jobs.is_busy(chat) || queued(self.st, chat).iter().any(|item| item.text("taskReviewId") != Some(task))
    }

    /// The chat where an orchestrator/reviewer bot receives a task completion or failure notice. Each bot keeps its own
    /// scoped chat for the work, so a reviewer asked again after fixes picks up where it left off. A review never waits
    /// behind other work: when the chosen chat is busy, the review goes to the bot's own chat for this task instead.
    pub fn resolve_review_chat(&mut self, task: &mut Value, reviewer: &str) -> Result<String> {
        let task_id = id_of(task).to_owned();
        let title = task.text("title").unwrap_or_default().to_owned();
        if let Some(mut epic) = self.ancestor_epic(task) {
            let epic_id = id_of(&epic).to_owned();
            let legacy = epic.filled("orchestrationChatId").map(str::to_owned);
            let chat = self.scoped_chat(reviewer, "epic", &epic_id, epic.text("title").unwrap_or_default(), legacy.as_deref())?;
            let orchestrator_here = match epic.filled("orchestratorBotId") {
                Some(bot) => bot == reviewer,
                None => !epic.truthy("orchestrationChatId"),
            };
            if orchestrator_here {
                epic.put("orchestrationChatId", chat.clone());
                self.put(&epic);
            }
            if self.busy_for(&chat, &task_id) {
                return self.dedicated_review_chat(task, reviewer, &title);
            }
            task.put("reviewChatId", chat.clone());
            return Ok(chat);
        }
        let origin = task.filled("createdChatId").and_then(|id| self.st.chat(id)).filter(|c| c.bot_id == reviewer).map(|c| c.id.clone());
        match origin {
            Some(origin) if !self.busy_for(&origin, &task_id) => Ok(origin),
            _ => self.dedicated_review_chat(task, reviewer, &title),
        }
    }

    fn dedicated_review_chat(&mut self, task: &mut Value, reviewer: &str, title: &str) -> Result<String> {
        let legacy = task.filled("reviewChatId").map(str::to_owned);
        let id = id_of(task).to_owned();
        let chat = self.scoped_chat(reviewer, "task", &id, title, legacy.as_deref())?;
        task.put("reviewChatId", chat.clone());
        Ok(chat)
    }

    /// Delivers a task completion notice to the orchestrating/reviewing bot so it can review and accept or send back the
    /// work without stalling behind a busy main chat. Gives the chat and how it was told: "turn", "queued" or "posted".
    pub fn notify_creator(&mut self, task: &mut Value, auto_accepted: bool, failed: bool, reply: &str) -> Option<(String, &'static str)> {
        let epic = self.ancestor_epic(task);
        let reviewer_id: Option<String> = if auto_accepted {
            task.filled("orchestratorBotId")
                .or_else(|| epic.as_ref().and_then(|e| e.filled("orchestratorBotId")))
                .map(str::to_owned)
                .or_else(|| self.is_bot_creator(task.at("createdBy")).then(|| task.text("createdBy").unwrap_or_default().to_owned()))
        } else {
            task.filled("reviewerBotId").map(str::to_owned).or_else(|| self.resolve_orchestrator_bot_id(task))
        };
        let reviewer_id = reviewer_id?;
        let creator = self.st.bot(&reviewer_id)?.id.clone();
        let assignee = task_assignee(Some(task));
        let worker_name = if let Some(name) = task.at("externalAttribution").filled("name") {
            format!("{name} (external agent)")
        } else if let Some(external) = assignee.as_ref().filter(|a| a.kind == "external") {
            format!("{} (external agent)", self.actor_label(&external.to_value()).unwrap_or_else(|| external.id.clone()))
        } else {
            task.text("botId").and_then(|id| self.bot_name(id)).unwrap_or_else(|| "Unassigned".into())
        };
        let chat_id: String = if auto_accepted {
            let pick = epic
                .as_ref()
                .and_then(|e| e.filled("orchestrationChatId"))
                .filter(|id| self.st.chat(id).is_some_and(|c| c.bot_id == creator))
                .or_else(|| task.filled("createdChatId").filter(|id| self.st.chat(id).is_some_and(|c| c.bot_id == creator)))
                .map(str::to_owned)
                .or_else(|| self.st.chats().iter().find(|c| c.bot_id == creator && c.main == Some(true) && c.created_by.is_none()).map(|c| c.id.clone()))
                .or_else(|| self.st.chats().iter().find(|c| c.bot_id == creator).map(|c| c.id.clone()));
            match pick {
                Some(id) => id,
                None => self.create_chat(&creator, &format!("Task review · {}", cut(task.text("title").unwrap_or_default(), 70)), None).ok()?,
            }
        } else {
            self.resolve_review_chat(task, &Value::Null.as_str().map_or(creator.clone(), |_| creator.clone())).ok()?
        };
        let project = self.project_of(task);
        let title = task.text("title").unwrap_or_default().to_owned();
        let task_id = id_of(task).to_owned();
        let epic_line = match &epic {
            Some(epic) => {
                let progress = self.epic_progress(epic);
                format!(
                    "\nEpic: {} (id: {}, {}/{} child tasks done)",
                    epic.text("title").unwrap_or_default(),
                    id_of(epic),
                    js::string(progress.at("done")),
                    js::string(progress.at("total"))
                )
            }
            None => String::new(),
        };
        let project_line = project.as_ref().map(|p| format!("\nProject: {}", p.text("name").unwrap_or_default())).unwrap_or_default();
        let role_label = if task.text("orchestratorBotId") == Some(creator.as_str())
            || epic.as_ref().is_some_and(|e| e.text("orchestratorBotId") == Some(creator.as_str()))
        {
            "orchestrator"
        } else if task.text("createdBy") == Some(creator.as_str()) {
            "creator"
        } else {
            "reviewer"
        };
        let summary_source = [reply, task.text("result").unwrap_or_default(), task.text("problem").unwrap_or_default()]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or("(no summary)");
        let summary = js::head(summary_source, 3000).to_owned();
        let prompt = if auto_accepted {
            format!(
                "[Task completed and auto-accepted]\nTask: {title} (id: {task_id}){epic_line}{project_line}\nCompleted by: {worker_name}\nStatus: done (auto-accepted)\n\nResult:\n{summary}"
            )
        } else if failed {
            format!(
                "[Task failed]\nTask: {title} (id: {task_id}){epic_line}{project_line}\nWorker: {worker_name}\nStatus: blocked\n\nProblem:\n{summary}\n\nDecide how to proceed and inform the person or retry via task_update with id \"{task_id}\"."
            )
        } else {
            format!(
                "[Task ready for your review]\nTask: {title} (id: {task_id}){epic_line}{project_line}\nCompleted by: {worker_name}\nStatus: review (assigned to you as {role_label})\n\nResult:\n{summary}\n\nReview the work and call task_update with id \"{task_id}\": set status \"done\" to accept it, or status \"ready\" with a \"note\" to send it back to {worker_name} in the same chat."
            )
        };
        let now = now_ms();
        let mut result = Map::new();
        result.insert("taskId".into(), task_id.clone().into());
        result.insert("title".into(), title.clone().into());
        result.insert("workerBotId".into(), task.at("botId").clone());
        result.insert("workerName".into(), worker_name.clone().into());
        if task.truthy("externalAttribution") {
            result.insert("from".into(), task.at("externalAttribution").clone());
        }
        result.insert("status".into(), task.at("status").clone());
        result.insert("autoAccepted".into(), auto_accepted.into());
        result.insert("result".into(), summary.clone().into());
        let notice = Notice { chat: chat_id.clone(), prompt: prompt.clone(), result: Value::Object(result), time: now, title: title.clone() };
        let host_dispatch = self.st.chat(&chat_id).is_some_and(|c| c.extra.truthy("hostDispatch"));
        if auto_accepted {
            self.post_notice(&notice);
            self.tell("task.creatorNotified", json!({"task": task.clone(), "chatId": chat_id, "autoAccepted": true}));
            return Some((chat_id, "posted"));
        }
        // Drop any stale queued review for this task before delivering or queueing the current pass.
        self.clear_pending_reviews(&task_id);
        let review_title = format!("Review · {}", cut(&title, 80));
        // Trigger a review turn in the target chat if free; otherwise queue on that chat's durable queue so it wakes
        // automatically when busy clears (and skips if resolved or overridden first).
        if !self.closing() && !self.ws.active.has(&chat_id) && queued(self.st, &chat_id).is_empty() && !host_dispatch {
            let task_for_event = task.clone();
            let id = chat_id.clone();
            let text = prompt.clone();
            let result = notice.result.clone();
            let review_title_now = review_title.clone();
            let notice_later = notice;
            self.fx.then(move |tasks| {
                let Some(ws) = tasks.ws() else { return };
                let mut options = Map::new();
                options.insert("title".into(), review_title_now.clone().into());
                options.insert("taskReviewId".into(), task_for_event.at("id").clone());
                options.insert("taskResult".into(), result);
                match ws.engine().send(&ws, &id, &text, options) {
                    Ok(_) => ws.tell(Event::Told {
                        name: "task.creatorNotified",
                        about: json!({"task": task_for_event, "chatId": id, "autoAccepted": false, "mode": "turn"}),
                    }),
                    Err(error) => {
                        tracing::error!("Task review notify: {error}");
                        tasks.with(&ws, |cx| {
                            let mut task = task_for_event;
                            cx.queue_or_post(&mut task, &notice_later, &review_title_now);
                        });
                    }
                }
            });
            return Some((chat_id, "turn"));
        }
        let mode = self.queue_or_post(task, &notice, &review_title);
        Some((chat_id, mode))
    }

    /// Queues a review on the chat's durable queue, or (for a chat that takes no turns) posts it as a card for the next turn.
    fn queue_or_post(&mut self, task: &mut Value, notice: &Notice, review_title: &str) -> &'static str {
        let host_dispatch = self.st.chat(&notice.chat).is_some_and(|c| c.extra.truthy("hostDispatch"));
        if !host_dispatch {
            let item = json!({
                "id": uuid(),
                "steer": false,
                "title": review_title,
                "taskReviewId": task.at("id").clone(),
                "taskResult": notice.result.clone(),
                "text": notice.prompt.clone(),
                "attachments": [],
            });
            let queues = self.st.key_mut(QUEUES);
            if !queues.is_object() {
                *queues = Value::Object(Map::new());
            }
            queues.list_mut(&notice.chat).push(item);
            self.tell("task.creatorNotified", json!({"task": task.clone(), "chatId": notice.chat, "autoAccepted": false, "mode": "queued"}));
            return "queued";
        }
        // Fallback for chats that cannot accept turns (hostDispatch): record card and inject into next turn.
        self.post_notice(notice);
        self.tell("task.creatorNotified", json!({"task": task.clone(), "chatId": notice.chat, "autoAccepted": false, "mode": "posted"}));
        "posted"
    }

    /// Records a structured rail card/context entry on the chat so both the app and the next turn see the result.
    fn post_notice(&mut self, notice: &Notice) {
        let Some(chat) = self.st.chat_mut(&notice.chat) else { return };
        let mut message = Message { role: "assistant".into(), text: Some(notice.prompt.clone()), time: Some(notice.time), ..Default::default() };
        message.extra.insert("id".into(), uuid().into());
        message.extra.insert("taskResult".into(), notice.result.clone());
        chat.messages.push(message);
        let mut posted: Vec<Value> = chat.extra.list("posted").to_vec();
        posted.push(json!({"from": format!("Task · {}", cut(&notice.title, 60)), "text": notice.prompt.clone(), "time": notice.time}));
        if posted.len() > 20 {
            posted.drain(..posted.len() - 20);
        }
        chat.extra.insert("posted".into(), Value::Array(posted));
        chat.time = notice.time;
    }

    /// Keeps a task in `working` (or resumes it from `blocked` / `review`) when the person sends a follow-up message in the
    /// task's chat. Uses `run.chatTaskId` rather than `run.taskId` so the person's turn keeps full interactive tools.
    pub fn chat_turn_started(&mut self, chat_id: &str, run_id: &str, prompt: &str) {
        let Some(run) = self.st.run(run_id).cloned() else { return };
        let Some(chat) = self.st.chat(chat_id).cloned() else { return };
        if let Some(task_id) = run.task_id.as_deref().filter(|id| !id.is_empty()) {
            let Some(mut task) = self.find(task_id) else { return };
            if self.external_owns_turn(&task) {
                return;
            }
            if task.text("status") == Some("working") && !task.at("stoppedAt").is_null() {
                task.drop_field("stoppedAt");
                self.sync_handoffs(&task);
                task.put("runId", run.id.clone());
                task.put("updatedAt", now_ms());
            } else if task.text("status") == Some("blocked") {
                let now = now_ms();
                task.drop_field("stoppedAt");
                task.drop_field("problem");
                task.drop_field("pendingNote");
                task.drop_field("reviewerBotId");
                self.clear_pending_reviews(task_id);
                task.put("status", "working");
                task.put("runId", run.id.clone());
                task.put("updatedAt", now);
                self.record_history(&mut task, "blocked", "working", &"person".into(), "Retried in task chat.", Some(now));
                self.tell("task.status", json!({"task": task.clone(), "from": "blocked", "to": "working", "by": "person"}));
            }
            self.put(&task);
            return;
        }
        if run.extra.has("scheduleId") && !run.extra.at("scheduleId").is_null()
            || run.panel_id.as_deref().is_some_and(|p| !p.is_empty())
            || run.extra.truthy("reaction")
            || run.workflow_run_id.as_deref().is_some_and(|p| !p.is_empty())
            || run.extra.truthy("taskReviewId")
            || chat.extra.truthy("helper")
        {
            return;
        }
        if is_compact_or_models(prompt) {
            return;
        }
        let found = self
            .all()
            .iter()
            .find(|t| {
                t.text("kind") != Some("epic")
                    && t.text("chatId") == Some(chat.id.as_str())
                    && !self.external_owns_turn(t)
                    && matches!(t.text("status"), Some("working" | "blocked" | "review"))
            })
            .cloned();
        let Some(mut task) = found else { return };
        let from = task.text("status").unwrap_or_default().to_owned();
        let now = now_ms();
        if let Some(held) = self.st.run_mut(run_id) {
            held.extra.insert("chatTaskId".into(), task.at("id").clone());
        }
        // The person picked the work up in the stage's chat: a gate that waited is decided again when this turn ends.
        if self.owns(&task) {
            task.drop_field("gate");
        }
        task.drop_field("stoppedAt");
        task.drop_field("problem");
        task.drop_field("pendingNote");
        task.drop_field("reviewerBotId");
        let id = id_of(&task).to_owned();
        self.clear_pending_reviews(&id);
        task.put("status", "working");
        task.put("runId", run.id.clone());
        task.put("updatedAt", now);
        if from != "working" {
            self.record_history(&mut task, &from, "working", &"person".into(), "Continued in task chat.", Some(now));
            self.tell("task.status", json!({"task": task.clone(), "from": from, "to": "working", "by": "person"}));
        }
        self.put(&task);
    }

    /// Moves stopped tasks to Blocked only after their chat has stayed idle (no active run and no ready queued message)
    /// for the idle window (15 minutes).
    pub fn expire_stopped(&mut self, now: i64) {
        let mut notifications: Vec<(String, String, Option<String>)> = Vec::new();
        // Only the stopped tasks are looked at, and only they are cloned.
        let ids: Vec<String> =
            self.all().iter().filter(|t| t.text("status") == Some("working") && !t.at("stoppedAt").is_null()).map(|t| id_of(t).to_owned()).collect();
        for id in ids {
            let Some(mut task) = self.find(&id) else { continue };
            let chat = task.filled("chatId").map(str::to_owned);
            if self.has_pending_chat_work(chat.as_deref()) {
                if chat.as_deref().is_some_and(|c| self.ws.active.has(c)) {
                    task.drop_field("stoppedAt");
                    self.put(&task);
                }
                continue;
            }
            let stopped = task.number("stoppedAt").unwrap_or(0.0);
            if (now as f64) - stopped < self.me.stop_idle_ms as f64 {
                continue;
            }
            let from = task.text("status").unwrap_or_default().to_owned();
            task.drop_field("stoppedAt");
            task.drop_field("reviewerBotId");
            task.put("status", "blocked");
            task.put("problem", "Stopped");
            task.put("updatedAt", now);
            self.record_history(&mut task, &from, "blocked", &"system".into(), "Stopped", Some(now));
            let reviewer = self.resolve_orchestrator_bot_id(&task);
            self.put(&task);
            notifications.push((id, from, reviewer));
        }
        for (id, from, reviewer) in notifications {
            let Some(mut task) = self.find(&id) else { continue };
            self.tell("task.status", json!({"task": task.clone(), "from": from, "to": "blocked"}));
            if reviewer.is_some() {
                self.notify_creator(&mut task, false, true, "Stopped");
                self.put(&task);
            }
        }
    }

    /// A turn is over: what it means for the task it was running.
    pub fn finished(&mut self, run: &Run) {
        let task_id = run.task_id.clone().filter(|id| !id.is_empty()).or_else(|| run.extra.filled("chatTaskId").map(str::to_owned));
        let Some(task_id) = task_id else { return };
        let Some(mut task) = self.find(&task_id) else { return };
        if task.text("status") != Some("working") || self.external_owns_turn(&task) {
            return;
        }
        if self.handles_run(&task, run) {
            self.run_finished(&mut task, run);
            self.put(&task);
            return;
        }
        if task.truthy("runId") && task.text("runId") != Some(run.id.as_str()) && task.filled("chatId").is_some_and(|c| self.ws.active.has(c)) {
            return;
        }
        let from = task.text("status").unwrap_or_default().to_owned();
        let mode = self.review_mode(&task);
        let bot_creator = self.is_bot_creator(task.at("createdBy"));
        let resolved_reviewer = self.resolve_orchestrator_bot_id(&task);
        let has_auto_recipient = task.truthy("orchestratorBotId") || self.ancestor_epic(&task).is_some_and(|e| e.truthy("orchestratorBotId")) || bot_creator;
        let now = now_ms();
        let next_status: &str;
        let mut notify: Option<(bool, bool, String)> = None;
        let chat_task = run.extra.truthy("chatTaskId");
        if run.status == "Completed" {
            task.drop_field("stoppedAt");
            task.drop_field("reviewDecisions");
            // The board holds the state: only the answer is read, not the chat's history.
            let reply = self.st.chat(&run.chat_id).and_then(|chat| complete_answer(chat, &run.id)).map(|answer| answer.text());
            let result_text = match &reply {
                Some(reply) => {
                    remember_answer(&mut task, run, reply, None);
                    js::head(reply, crate::pipelines::RESULT_KEPT).to_owned()
                }
                None if chat_task => task.text("result").unwrap_or_default().to_owned(),
                None => String::new(),
            };
            let zero_explicit = task.at("reviewers").as_array().is_some_and(Vec::is_empty);
            if mode == "auto" || zero_explicit {
                next_status = "done";
                task.put("status", "done");
                task.put("result", result_text.clone());
                task.drop_field("reviewerBotId");
                self.record_history(&mut task, &from, "done", &"system".into(), "Auto-accepted.", Some(now));
                if has_auto_recipient {
                    notify = Some((true, false, result_text));
                }
            } else if let Some(reviewer) = resolved_reviewer.clone() {
                next_status = "review";
                task.put("status", "review");
                task.put("result", result_text.clone());
                task.put("reviewerBotId", reviewer.clone());
                let name = self.bot_name(&reviewer).unwrap_or_else(|| "reviewer".into());
                self.record_history(&mut task, &from, "review", &"system".into(), &format!("Waiting for {name} to review."), Some(now));
                notify = Some((false, false, result_text));
            } else {
                next_status = "review";
                task.put("status", "review");
                task.put("result", result_text);
                task.drop_field("reviewerBotId");
                self.record_history(&mut task, &from, "review", &"system".into(), "", Some(now));
            }
        } else if run.status == "Stopped" || run.ending.as_deref() == Some("stopped") {
            // Keep the task in Working across interrupt-and-send, steer fallback, or a brief pause. If no follow-up message
            // arrives within the idle window, `expire_stopped` moves it to Blocked.
            if !task.at("stoppedAt").is_null() {
                return;
            }
            task.put("stoppedAt", now);
            self.sync_handoffs(&task);
            task.put("updatedAt", now);
            self.put(&task);
            return;
        } else {
            task.drop_field("stoppedAt");
            next_status = "blocked";
            let problem = run.detail.clone().filter(|d| !d.is_empty()).unwrap_or_else(|| run.status.clone());
            task.put("status", "blocked");
            task.put("problem", problem.clone());
            task.drop_field("reviewerBotId");
            self.record_history(&mut task, &from, "blocked", &"system".into(), &problem, Some(now));
            if resolved_reviewer.is_some() {
                notify = Some((false, true, problem));
            }
        }
        task.put("updatedAt", now);
        self.put(&task);
        if from != next_status {
            self.tell("task.status", json!({"task": task.clone(), "from": from, "to": next_status}));
        }
        if let Some((auto, failed, reply)) = notify {
            self.notify_creator(&mut task, auto, failed, &reply);
            self.put(&task);
        }
        if next_status == "review" {
            self.dispatch_external_reviews(&mut task);
            self.put(&task);
        }
    }

    /// What a task's run takes from how it was made: the model and effort it was given, and the Botkins Router policy of the
    /// routed job that made it, while the router is on.
    pub fn dispatch_options(&self, task: &Value) -> Map {
        let mut out = Map::new();
        if truthy(task.at("model")) {
            out.insert("dispatchModel".into(), task.at("model").clone());
        }
        if truthy(task.at("routerPolicy")) && self.me.links.models.router_ready(self.st.settings()) {
            out.insert("routerPolicy".into(), task.at("routerPolicy").clone());
        }
        out
    }

    /// The first part of starting a task: checks it, makes its chat and its brief.
    pub(crate) fn plan_start(&mut self, id: &str) -> Result<Plan> {
        let mut task = self.get(&Value::from(id))?;
        if task.text("kind") == Some("epic") {
            return Err(Error::new("Epics organize child tasks rather than running directly. Start its child tasks instead."));
        }
        if task.text("status") == Some("working") {
            return Ok(Plan::Already);
        }
        // A pipeline stage runs in its own chat or the task's worktree thread, with its own bot.
        if self.owns(&task) {
            if task.truthy("gate") {
                let stage = self.stage_of_task(&task).and_then(|s| s.text("name").map(str::to_owned)).unwrap_or_else(|| "stage".into());
                return Err(Error::new(format!("This task waits at its {stage} gate.")));
            }
            return Ok(crate::ships::StageStart::reserve(self.me, &task).map_or(Plan::Already, Plan::Stage));
        }
        let assignee = task_assignee(Some(&task));
        if assignee.as_ref().is_some_and(|a| a.kind == "external") {
            let result = self.start_external(&mut task, None, None);
            self.put(&task);
            return result.map(|_| Plan::Working);
        }
        let Some(bot) = task.filled("botId").map(str::to_owned) else { return Err(Error::new("Give the task to a bot first.")) };
        if self.closing() {
            return Err(Error::new("Botkins is closing"));
        }
        if !self.me.launching.lock().insert(id.to_owned()) {
            return Ok(Plan::Already);
        }
        // Reuse the task's chat unless it is gone or busy with something else; then start a fresh one.
        let reuse = task.filled("chatId").is_some_and(|chat| self.st.chat(chat).is_some_and(|c| c.bot_id == bot) && !self.ws.active.has(chat));
        let title = task.text("title").unwrap_or_default().to_owned();
        let chat = if reuse {
            task.text("chatId").unwrap_or_default().to_owned()
        } else {
            match self.create_chat(&bot, &format!("Task · {}", cut(&title, 80)), None) {
                Ok(chat) => chat,
                Err(error) => {
                    self.me.launching.lock().remove(id);
                    return Err(error);
                }
            }
        };
        let unseen = self.unseen_updates(&task);
        let prev_seen_id = task.at("seenUpdateId").clone();
        let prev_seen_seq = task.at("seenUpdateSeq").clone();
        let from = task.text("status").unwrap_or_default().to_owned();
        let text_source = {
            let body = task.text("body").map(js::trim).unwrap_or_default();
            let text = if body.is_empty() { task.text("title").unwrap_or_default() } else { body };
            js::trim(text).to_owned()
        };
        let invoked = self.me.links.scripts.invocation(self.st, &text_source);
        let message = match &invoked {
            Some(_) => text_source.clone(),
            None => self.prompt(&task, reuse, &unseen),
        };
        // Advance the cursor as soon as the send begins so `on_turn_steerable` never repeats updates the prompt has.
        if let (false, true, Some(last)) = (invoked.is_some(), !unseen.is_empty(), unseen.last().and_then(|u| u.text("id"))) {
            let last = last.to_owned();
            self.mark_updates_seen(&mut task, &last);
        }
        let mut options = Map::new();
        options.insert("taskId".into(), id.into());
        options.insert("title".into(), format!("Task · {}", cut(&title, 90)).into());
        // A task another bot created arrives as a message from that bot, shown as a rail card.
        if self.is_bot_creator(task.at("createdBy")) {
            let creator = task.text("createdBy").unwrap_or_default();
            let mut sender = Map::new();
            sender.insert("kind".into(), "bot".into());
            sender.insert("botId".into(), creator.into());
            sender.insert("name".into(), self.bot_name(creator).unwrap_or_else(|| "a bot".into()).into());
            if task.truthy("createdChatId") {
                sender.insert("chatId".into(), task.at("createdChatId").clone());
            }
            sender.insert("via".into(), "task".into());
            options.insert("from".into(), Value::Object(sender));
        }
        if invoked.is_some() {
            options.insert("allowScript".into(), true.into());
        }
        // Pass existing task/epic attachments to the initial turn (skip files removed from disk since save).
        if !reuse && invoked.is_none() {
            let mut files: Vec<Value> = Vec::new();
            for file in self.effective_attachments(&task) {
                if let Ok(valid) = bk_talk::canvas::validate_attachments(&Value::Array(vec![file])) {
                    files.extend(valid);
                }
            }
            if !files.is_empty() {
                options.insert("attachments".into(), Value::Array(files));
            }
        }
        for (key, value) in self.dispatch_options(&task) {
            options.insert(key, value);
        }
        self.put(&task);
        Ok(Plan::Send(Box::new(Prepared {
            id: id.to_owned(),
            chat,
            text: message,
            options,
            from,
            unseen: !unseen.is_empty(),
            invoked: invoked.is_some(),
            prev_seen_id,
            prev_seen_seq,
        })))
    }

    /// The last part of starting a task: what became of the turn.
    pub(crate) fn start_sent(&mut self, p: &Prepared, sent: Result<bk_core::Sent>) -> Result<Started> {
        self.me.launching.lock().remove(&p.id);
        let Some(mut task) = self.find(&p.id) else { return sent.map(|_| Started::Working) };
        let now = now_ms();
        if let Err(error) = sent {
            if p.unseen && !p.invoked {
                crate::updates::restore_updates_seen(&mut task, &p.prev_seen_id, &p.prev_seen_seq);
            }
            let message = error.to_string();
            task.put("chatId", p.chat.clone());
            task.put("status", "blocked");
            task.put("problem", message.clone());
            task.put("updatedAt", now);
            self.record_history(&mut task, &p.from, "blocked", &"system".into(), &message, None);
            if p.from != "blocked" {
                self.tell("task.status", json!({"task": task.clone(), "from": p.from, "to": "blocked"}));
            }
            self.put(&task);
            return Err(error);
        }
        task.put("chatId", p.chat.clone());
        task.put("status", "working");
        task.put("updatedAt", now);
        for key in ["stoppedAt", "problem", "pendingNote", "reviewerBotId"] {
            task.drop_field(key);
        }
        self.clear_pending_reviews(&p.id);
        let title = format!("Task · {}", cut(task.text("title").unwrap_or_default(), 80));
        if let Some(chat) = self.st.chat_mut(&p.chat) {
            chat.title = Some(title);
        }
        if let Some(run) = self.st.runs().iter().find(|r| r.chat_id == p.chat) {
            task.put("runId", run.id.clone());
        } else {
            task.drop_field("runId");
        }
        self.record_history(&mut task, &p.from, "working", &"system".into(), "", None);
        if p.from != "working" {
            self.tell("task.status", json!({"task": task.clone(), "from": p.from, "to": "working"}));
        }
        // If an update arrived synchronously during startup and the turn already takes steers, flush it now.
        if let Some(turn) = self.ws.active.get(&p.chat)
            && can_steer(&turn)
            && !self.unseen_updates(&task).is_empty()
        {
            let chat = p.chat.clone();
            self.fx.then(move |tasks| {
                let tasks = tasks.clone();
                tokio::spawn(async move { tasks.on_turn_steerable(&chat, &turn).await });
            });
        }
        self.put(&task);
        Ok(Started::Working)
    }
}

/// A message that is a command and not work: `/compact` or `/model(s)`.
fn is_compact_or_models(prompt: &str) -> bool {
    let text = js::trim(prompt).to_ascii_lowercase();
    let Some(rest) = text.strip_prefix('/') else { return false };
    for word in ["compact", "models", "model"] {
        if let Some(after) = rest.strip_prefix(word) {
            return after.chars().next().is_none_or(js::is_space);
        }
    }
    false
}

/// What a notice to a reviewer's chat carries.
struct Notice {
    chat: String,
    prompt: String,
    result: Value,
    time: i64,
    title: String,
}

impl Tasks {
    /// Starts a task in its own chat. Called by the dispatcher or by Start now.
    pub fn start(self: &Arc<Self>, id: &str) -> Result<Started> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let _files = self.ready_files(&ws, id);
        match self.with(&ws, |cx| cx.plan_start(id))? {
            Plan::Already => Ok(Started::Already),
            Plan::Working => Ok(Started::Working),
            Plan::Stage(launch) => {
                let me = self.clone();
                tokio::spawn(async move {
                    if let Err(error) = me.run_reserved(launch).await {
                        tracing::error!("Task: {error}");
                    }
                });
                Ok(Started::Stage)
            }
            Plan::Send(prepared) => {
                let sent = ws.engine().send(&ws, &prepared.chat, &prepared.text, prepared.options.clone());
                self.with(&ws, |cx| cx.start_sent(&prepared, sent))
            }
        }
    }

    /// Starts a task for a person who asked (Start now) and waits for a pipeline stage to be under way, so a stage that cannot start says why.
    pub async fn start_now(self: &Arc<Self>, id: &str) -> Result<()> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let _files = self.ready_files(&ws, id);
        match self.with(&ws, |cx| cx.plan_start(id))? {
            Plan::Already | Plan::Working => Ok(()),
            Plan::Stage(launch) => self.run_reserved(launch).await,
            Plan::Send(prepared) => {
                let sent = ws.engine().send(&ws, &prepared.chat, &prepared.text, prepared.options.clone());
                self.with(&ws, |cx| cx.start_sent(&prepared, sent)).map(|_| ())
            }
        }
    }

    /// Starts the most urgent Ready tasks: all of them by default, or as many as the person's limits allow (Tasks at once on
    /// the whole computer, and Tasks at once per bot). Each task runs in its own chat, so one bot's tasks run side by side.
    ///
    /// The board is looked at once, by reference, under the read lock. The write lock is taken only for what really changes: a
    /// stopped task whose window ended, an outside request to mend, and each task that starts.
    pub fn tick(self: &Arc<Self>) {
        let Some(ws) = self.ws() else { return };
        if ws.is_closing() {
            return;
        }
        self.ticks.fetch_add(1, Ordering::Relaxed);
        let now = now_ms();
        let mut round = self.survey(&ws, &ws.read(), now);
        if round.expiring || round.external {
            self.with(&ws, |cx| {
                if round.expiring {
                    cx.expire_stopped(now);
                }
                if round.external {
                    cx.recover_external();
                }
            });
            // What those changed may free a place or end a wait.
            round = self.survey(&ws, &ws.read(), now);
        }
        for chat in &round.drain {
            ws.engine().drain(&ws, chat);
        }
        let (tasks_max, per_bot_max) = round.limits;
        let mut per_bot = round.per_bot;
        let mut count = round.running;
        for (id, runner) in round.ready {
            if at_limit(count, tasks_max) || ws.is_closing() {
                break;
            }
            if at_limit(count_of(&per_bot, &runner), per_bot_max) {
                continue;
            }
            if let Err(error) = self.start(&id) {
                tracing::error!("Task: {error}");
                continue;
            }
            // A pipeline stage starts asynchronously (a worktree may be made first): count it as started.
            let counts = self.with(&ws, |cx| cx.find(&id).is_some_and(|t| t.text("status") == Some("working") || cx.owns(&t)));
            if !counts {
                continue;
            }
            bump(&mut per_bot, runner);
            count += 1;
        }
    }

    /// What the board asks of a tick, from one pass over it by reference.
    fn survey(&self, ws: &Arc<Workspace>, st: &State, now: i64) -> Round {
        let queues = st.key(QUEUES).as_object();
        let drain = queues
            .into_iter()
            .flatten()
            .filter(|(chat, list)| !ws.active.has(chat) && list.as_array().is_some_and(|l| l.iter().any(|item| item.truthy("taskReviewId"))))
            .map(|(chat, _)| chat.clone())
            .collect();
        let limits = limits_of(st.settings(), &process_env);
        let mut round = Round { drain, limits, running: 0, per_bot: Vec::new(), ready: Vec::new(), expiring: false, external: false };
        let mut statuses: Option<HashMap<&str, &str>> = None;
        let mut ready: Vec<(usize, i64, &Value, String)> = Vec::new();
        let rank = |t: &Value| PRIORITIES.iter().position(|p| Some(*p) == t.text("priority")).map_or(-1, |i| i as i64);
        let mut external = false;
        for (index, task) in tasks(st).iter().enumerate() {
            external |= truthy(task.at("externalDispatch")) || task.at("externalReviews").as_object().is_some_and(|o| !o.is_empty());
            match task.text("status") {
                Some("working") => {
                    let active = task.filled("chatId").is_some_and(|chat| ws.active.has(chat));
                    if !task.at("stoppedAt").is_null() {
                        // A stopped task in its grace window does not hold a place; one whose window ended, or whose chat took up work again, changes.
                        let window_over = (now as f64) - task.number("stoppedAt").unwrap_or(0.0) >= self.stop_idle_ms as f64;
                        let waiting = chat_holds(ws, st, task);
                        round.expiring |= if waiting { active } else { window_over };
                        if !active {
                            continue;
                        }
                    }
                    round.running += 1;
                    bump(&mut round.per_bot, runner_in(st, self, task));
                }
                Some("ready") if task.text("kind") != Some("epic") => {
                    let Some(runner) = runner_in(st, self, task) else { continue };
                    let busy = task.filled("chatId").is_some_and(|chat| ws.active.has(chat));
                    if busy || self.launching.lock().contains(id_of(task)) || waiting_in(st, task, &mut statuses) {
                        continue;
                    }
                    ready.push((index, rank(task), task, runner));
                }
                _ => {}
            }
        }
        round.external = external && !self.syncing.load(Ordering::SeqCst) && self.links.external.enabled();
        // Most urgent first; among equals, the oldest (new tasks are added at the front of the list).
        ready.sort_by(|a, b| b.1.cmp(&a.1).then(b.0.cmp(&a.0)));
        round.ready = ready.into_iter().map(|(_, _, task, runner)| (id_of(task).to_owned(), Some(runner))).collect();
        round
    }
}

/// Whether the chat of a task runs a turn or has a queued message that is to drain: a stopped task in that chat is not looked at
/// until that changes.
pub(crate) fn chat_holds(ws: &Workspace, st: &State, task: &Value) -> bool {
    task.filled("chatId").is_some_and(|chat| ws.active.has(chat) || queued(st, chat).iter().any(|item| !item.truthy("heldAfterStop")))
}

/// What a tick found: the chats to drain, the limits, and who may start.
struct Round {
    drain: Vec<String>,
    limits: (i64, i64),
    running: i64,
    per_bot: Vec<(Option<String>, i64)>,
    ready: Vec<(String, Option<String>)>,
    /// A stopped task changes (its window ended, or its chat took up work again).
    expiring: bool,
    /// An outside request is open and needs a look.
    external: bool,
}

/// Whether a task waits on another that is not Done: the statuses are read once, when a task with a wait first asks.
fn waiting_in<'a>(st: &'a State, task: &Value, statuses: &mut Option<HashMap<&'a str, &'a str>>) -> bool {
    let wanted = task.list("dependsOn");
    if wanted.is_empty() {
        return false;
    }
    let known = statuses.get_or_insert_with(|| tasks(st).iter().filter_map(|t| Some((t.text("id")?, t.text("status").unwrap_or_default()))).collect());
    wanted.iter().filter_map(Value::as_str).any(|id| known.get(id).is_some_and(|status| !matches!(*status, "done" | "archived")))
}

fn bump(counts: &mut Vec<(Option<String>, i64)>, key: Option<String>) {
    match counts.iter_mut().find(|(k, _)| *k == key) {
        Some((_, n)) => *n += 1,
        None => counts.push((key, 1)),
    }
}

fn count_of(counts: &[(Option<String>, i64)], key: &Option<String>) -> i64 {
    counts.iter().find(|(k, _)| k == key).map_or(0, |(_, n)| *n)
}

/// Who runs a task the dispatcher starts: a bot, or `external:<id>`, as `st` has it. Nothing is changed or cloned of the board.
pub(crate) fn runner_in(st: &State, me: &Tasks, task: &Value) -> Option<String> {
    if owns_in(st, task) {
        return dispatch_runner_in(st, me, task).or_else(|| task.at("stageRun").filled("botId").map(str::to_owned));
    }
    let assignee = task_assignee(Some(task));
    if let Some(external) = assignee.as_ref().filter(|a| a.kind == "external") {
        return Some(external_by_ref(&external.id));
    }
    task.filled("botId").map(str::to_owned)
}

/// Keep a cheap route back to a multipart or clipped result in its authorized
/// chat. Never duplicate a file path, card payload or the entire history on a task.
pub(crate) fn remember_answer(task: &mut Value, run: &Run, text: &str, stage: Option<&str>) {
    let reference = (js::len(text) > crate::pipelines::RESULT_KEPT).then(|| json!({"chatId":run.chat_id,"runId":run.id}));
    task.set("resultRef", reference.clone());
    if let Some(id) = stage
        && (reference.is_some() || task.has("stageResultRefs"))
    {
        task.object_mut("stageResultRefs").set(id, reference);
    }
}

#[cfg(test)]
mod delivery {
    use super::*;
    use bk_core::{Headless, Opening};
    use bk_state::Chat;

    #[tokio::test]
    async fn the_board_keeps_the_full_answer_address_and_finds_a_pr_before_clipping() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: Default::default(),
        })
        .unwrap();
        let board = Tasks::new(&ws, Default::default(), 0);
        let url = "https://github.com/example/plan/pull/678";
        for (i, lead) in ["Plan".to_owned(), "x".repeat(4100)].into_iter().enumerate() {
            let mut run =
                Run { id: format!("run-{i}"), chat_id: format!("chat-{i}"), status: "Completed".into(), task_id: Some("task".into()), ..Default::default() };
            let mut chat = Chat { id: run.chat_id.clone(), ..Default::default() };
            let first = format!("{lead} {url}");
            for (n, text) in ["progress", &first, "Cost note"].into_iter().enumerate() {
                let mut msg = Message {
                    role: "assistant".into(),
                    text: Some(text.into()),
                    run_id: Some(run.id.clone()),
                    interim: (n == 0).then_some(true),
                    ..Default::default()
                };
                msg.extra.put("answerId", "a");
                if n == 1 {
                    msg.extra.put("a2uiSurfaces", json!([{"surfaceId":"first"}]));
                    msg.attachments = Some(vec![json!({"name":"report.pdf"})]);
                }
                chat.messages.push(msg);
            }
            let answer = complete_answer(&chat, &run.id).unwrap();
            assert_eq!(answer.text(), format!("{first}\n\nCost note"));
            assert!(answer.has_card());
            assert_eq!(answer.parts[0].attachments.as_ref().unwrap().len(), 1);
            board.with(&ws, |cx| {
                cx.st.add_chat(chat);
                cx.st.add_doc_front(bk_state::Docs::Tasks, json!({"id":"task","status":"working","reviewers":[]}));
                cx.finished(&run);
                let task = cx.find("task").unwrap();
                assert_eq!(task["result"], js::head(&format!("{first}\n\nCost note"), 4000));
                let mut stage = json!({"id":"task","status":"working","pipelineId":"builtin:software","stageId":"ship"});
                run.extra.put("pipelineStageId", "ship");
                cx.run_finished(&mut stage, &run);
                assert_eq!(stage["prUrl"], url);
                assert_eq!(stage["stageResults"]["ship"], stage["result"]);
                if i == 1 {
                    assert_eq!(task["resultRef"]["runId"], run.id);
                    assert_eq!(stage["stageResultRefs"]["ship"], task["resultRef"]);
                }
            });
        }
    }
}
