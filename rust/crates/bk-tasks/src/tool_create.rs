//! `task_create`, the tool that makes a task or an Epic, and the choice of a model that it and `task_update` share.
//!
//! Follows `task_create` and `taskModel` in `tools` of desktop/desktop/tasks.mjs.

use std::sync::{Arc, atomic::AtomicUsize, atomic::Ordering};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::Use;
use bk_talk::activity::{Binding, bind_rail_step};
use bk_team::task_roles::Actor;

use crate::{
    Tasks,
    board::work_type_field,
    cx::{Cx, truthy},
    pipelines::PipelineRef,
    text::MAX_OPEN,
    tools::{Scene, shown, within_turn},
    util::cut,
};

/// A model chosen for a task: the selection to set, or a clear.
#[derive(Default)]
pub(crate) struct ModelPick {
    pub clear: bool,
    pub selection: Option<Value>,
    pub confirmed: bool,
}

/// What `task_create` settled before it may have to ask the person.
struct Pre {
    tied: Map,
    kind: &'static str,
    assignee: Option<Actor>,
    assigned_bot: Option<String>,
    orchestrator: Option<Option<Actor>>,
    reviewers: Option<Vec<Actor>>,
    status: Option<Value>,
    invocation: Option<Value>,
    assignee_label: Option<String>,
}

impl Cx<'_> {
    /// Whether an owner-approved routine may make ready tasks (`routineAllowsReady`).
    fn routine_allows_ready(&self, chat: &str, run: &bk_state::Run) -> bool {
        let Some(schedule) = run.extra.filled("scheduleId") else { return false };
        self.st.chat(chat).and_then(|chat| chat.schedules.as_ref()).is_some_and(|list| {
            list.iter().any(|entry| entry.text("id") == Some(schedule) && entry.truthy("routine") && entry.at("allowReadyTasks") == &Value::Bool(true))
        })
    }

    /// Everything `task_create` checks before it asks the person about a script command.
    fn create_before(&self, scene: &Scene, args: &Value, created: &AtomicUsize) -> Result<Pre> {
        let kind = args.at("kind");
        if kind.as_str() == Some("epic") && (args.has("model") || args.has("reasoning_effort")) {
            return Err(Error::new("An Epic runs nothing itself: give its child tasks a model instead."));
        }
        let tied = self.ties_from(&scene.bot, args)?;
        within_turn(created)?;
        let open = self.all().iter().filter(|t| !matches!(t.text("status"), Some("done" | "archived"))).count();
        if open >= MAX_OPEN {
            return Err(Error::new("The task board is full. Ask the person to finish or archive some tasks."));
        }
        let effective_kind = if kind.as_str() == Some("epic") { "epic" } else { "task" };
        let name = args.at("bot");
        let assignee = if effective_kind == "epic" {
            None
        } else if args.has("assignee") {
            self.actor_by_ref(&scene.bot, args.at("assignee"), "assignee")?
        } else if truthy(name) {
            self.bot_by_name(&scene.bot, name)?.map(|id| Actor::new("bot", id))
        } else {
            None
        };
        let assigned_bot = assignee.as_ref().filter(|a| a.kind == "bot").map(|a| a.id.clone());
        let orch_ref = if args.has("orchestrator") {
            Some(args.at("orchestrator"))
        } else if !args.has("reviewers") && args.has("reviewer") {
            Some(args.at("reviewer"))
        } else {
            None
        };
        let orchestrator = match orch_ref {
            Some(reference) if reference.as_str() == Some("") => Some(None),
            Some(reference) => Some(self.actor_by_ref(&scene.bot, reference, "orchestrator")?),
            None if effective_kind == "epic" => Some(Some(Actor::new("bot", scene.bot.id.clone()))),
            None => None,
        };
        let reviewers = if args.has("reviewers") {
            let list = args.at("reviewers").as_array().ok_or_else(|| Error::new("reviewers.map is not a function"))?;
            Some(list.iter().map(|r| self.actor_by_ref(&scene.bot, r, "reviewer")).collect::<Result<Vec<_>>>()?.into_iter().flatten().collect())
        } else if args.has("reviewer") && args.has("orchestrator") {
            Some(self.actor_by_ref(&scene.bot, args.at("reviewer"), "reviewer")?.into_iter().collect())
        } else {
            None
        };
        // Work that runs without the person (a routine or another task) waits in Later by default. An owner-approved routine may make a ready task.
        let run = &scene.run;
        let unattended = run.extra.truthy("scheduleId") || run.task_id.is_some() || run.workflow_run_id.is_some();
        let routine_ready = run.extra.truthy("scheduleId") && run.task_id.is_none() && assigned_bot.is_some() && self.routine_allows_ready(&scene.chat, run);
        let status = if unattended && !routine_ready { Some(Value::from("later")) } else { args.has("status").then(|| args.at("status").clone()) };
        let words = args.text("details").map(js::trim).filter(|d| !d.is_empty()).or(args.text("title")).unwrap_or_default();
        let invocation = (effective_kind != "epic").then(|| self.me.links.scripts.invocation(self.st, words)).flatten();
        // A task that runs a script command waits for the person's yes, so work nobody watches can't make one, even in Later.
        if invocation.is_some() && unattended {
            return Err(Error::new("A task that runs a script command can only be made with the person there. Ask them to."));
        }
        let assignee_label = match &assignee {
            Some(actor) => Some(self.actor_name(actor)),
            None => name.as_str().map(str::to_owned),
        };
        Ok(Pre { tied, kind: effective_kind, assignee, assigned_bot, orchestrator, reviewers, status, invocation, assignee_label })
    }
}

impl Tasks {
    /// A task's model from `model` and `reasoning_effort`, checked against the catalog: a selection, a clear, or nothing.
    /// An effort alone applies to the assignee's own model. A model or effort the catalog lacks fails the call.
    pub(crate) async fn task_model(self: &Arc<Self>, ws: &Arc<bk_core::Workspace>, args: &Value, assignee_bot: Option<&str>) -> Result<ModelPick> {
        let model = args.at("model");
        if args.has("model") && (model.as_str() == Some("") || model.is_null()) {
            return Ok(ModelPick { clear: true, ..Default::default() });
        }
        let effort = args.text("reasoning_effort").map(js::trim).filter(|e| !e.is_empty());
        if !args.has("model") && effort.is_none() {
            return Ok(ModelPick::default());
        }
        let catalog = self.links.models.catalog(ws).await?;
        let base = if let Some(wanted) = model.as_str().map(js::trim).filter(|m| !m.is_empty()) {
            let lower = wanted.to_lowercase();
            let live: Vec<&Value> =
                catalog.iter().filter(|m| m.at("available") != &Value::Bool(false) && m.text("provider") != Some("botkins-router")).collect();
            let named = |m: &&&Value| format!("{}/{}", m.text("provider").unwrap_or_default(), m.text("id").unwrap_or_default()).to_lowercase() == lower;
            let found = live
                .iter()
                .find(named)
                .or_else(|| live.iter().find(|m| m.text("id").unwrap_or_default().to_lowercase() == lower))
                .or_else(|| live.iter().find(|m| m.text("name").is_some_and(|n| n.to_lowercase() == lower)));
            let Some(found) = found else { return Err(Error::new(format!("Unknown model “{}” for this task.", cut(wanted, 80)))) };
            let mut base = json!({"provider": found.at("provider"), "model": found.at("id")});
            if truthy(found.at("source")) {
                base.put("source", found.at("source").clone());
            }
            base
        } else {
            let own = {
                let state = ws.read();
                let bot_model = assignee_bot.and_then(|id| state.bot(id)).and_then(|bot| bot.extra.get("model").cloned()).filter(truthy);
                bot_model.unwrap_or_else(|| state.settings().at("model").clone())
            };
            let base = if own.text("provider") == Some("botkins-router") { self.links.models.router_model(&own).unwrap_or(Value::Null) } else { own };
            if !truthy(base.at("model")) {
                return Err(Error::new("Name a model to set reasoning_effort on."));
            }
            base
        };
        let mut chosen = base;
        if let Some(effort) = effort {
            chosen.put("reasoningEffort", effort);
        }
        Ok(ModelPick { selection: Some(self.links.models.validate_selection(&catalog, &chosen)?), ..Default::default() })
    }

    /// `task_create`.
    pub(crate) async fn tool_create(self: &Arc<Self>, created: &Arc<AtomicUsize>, scene: Scene, used: Use) -> Result<Value> {
        let ws = used.ws.clone();
        let args = if used.args.is_object() { used.args.clone() } else { Value::Object(Map::new()) };
        let pre = self.with(&ws, |cx| cx.create_before(&scene, &args, created))?;
        if let Some(invocation) = &pre.invocation {
            let status = pre.status.as_ref().filter(|s| !s.is_null()).map_or_else(|| "later".to_owned(), js::string);
            let label = pre.assignee_label.as_deref().filter(|l| !l.is_empty());
            let mut about = vec![
                format!("Task: {}", shown(&js::string(args.at("title")))),
                format!("Status: {status}{}", label.map(|l| format!(", for {}", shown(l))).unwrap_or_default()),
            ];
            if status == "ready"
                && pre.assigned_bot.is_some()
                && let Some(label) = label
            {
                about.push(format!("It starts by itself when {} is free.", shown(label)));
            }
            let what = format!("Let a task run the script command /{}?", js::string(invocation.at("name")));
            let yes = self.links.scripts.approve(&ws, &scene.bot.id, &scene.chat, invocation, what, about).await;
            scene.still_active(&ws)?;
            if !yes {
                return Ok(Value::from("The person declined."));
            }
        }
        // The project: an explicit one, else the chat's own (a parent Epic's is inherited when the task is saved).
        let project_id = self.with(&ws, |cx| -> Result<Option<Option<String>>> {
            let here = scene.turn.see(cx.st, |chat| {
                chat.project_id.clone().or_else(|| {
                    chat.panel_id.as_ref().and_then(|panel| cx.st.doc(bk_state::Docs::Panels, panel)).and_then(|p| p.text("projectId").map(str::to_owned))
                })
            });
            let here = here.and_then(|id| cx.project(Some(&id)));
            let for_bot = cx.st.bot(pre.assigned_bot.as_deref().unwrap_or(&scene.bot.id)).cloned();
            let explicit = cx.project_by_ref(&scene.bot, args.has("project").then(|| args.at("project")), for_bot.as_ref())?;
            Ok(explicit.or_else(|| {
                here.filter(|project| for_bot.as_ref().is_some_and(|b| bk_core::rules::can_use_project(cx.st, b, project)))
                    .map(|p| p.text("id").map(str::to_owned))
            }))
        })?;
        let pick = if pre.kind == "epic" { ModelPick::default() } else { self.task_model(&ws, &args, pre.assigned_bot.as_deref()).await? };
        let confirmed = args.at("confirm_override") == &Value::Bool(true)
            && self
                .links
                .models
                .confirm_delegation(
                    &ws,
                    &scene.chat,
                    &scene.run.id,
                    pick.selection.as_ref(),
                    format!(
                        "Task and its stages: {}\n{}",
                        js::string(args.at("title")),
                        if args.has("details") { js::string(args.at("details")) } else { String::new() }
                    ),
                )
                .await;
        let work_type = args.has("work_type").then(|| args.at("work_type").clone());
        self.with(&ws, |cx| -> Result<Value> {
            // A task made by a routed turn belongs to its job: it inherits the Botkins Router policy so every task started from the session can be routed per task.
            let inherited = (pre.kind != "epic" && truthy(scene.run.extra.at("routerPolicy")) && cx.me.links.models.router_ready(cx.settings()))
                .then(|| child_policy(scene.run.extra.at("routerPolicy")))
                .flatten();
            let mut input = Map::new();
            let mut put = |key: &str, value: Value| {
                input.insert(key.into(), value);
            };
            if args.has("title") {
                put("title", args.at("title").clone());
            }
            if args.has("details") {
                put("body", args.at("details").clone());
            }
            put("kind", pre.kind.into());
            put("botId", pre.assigned_bot.clone().map_or(Value::Null, Value::from));
            if let Some(actor) = &pre.assignee {
                put("assignee", actor.to_value());
            }
            if args.has("priority") {
                put("priority", args.at("priority").clone());
            }
            if let Some(status) = &pre.status {
                put("status", status.clone());
            }
            if args.has("review") {
                put("review", args.at("review").clone());
            }
            if let Some(orchestrator) = &pre.orchestrator {
                put("orchestrator", orchestrator.as_ref().map_or(Value::Null, Actor::to_value));
            }
            if let Some(reviewers) = &pre.reviewers {
                put("reviewers", Value::Array(reviewers.iter().map(Actor::to_value).collect()));
            }
            if args.has("review_rule") {
                put("reviewRule", args.at("review_rule").clone());
            }
            if args.has("target_date") {
                put("targetDate", args.at("target_date").clone());
            }
            put("createdChatId", scene.chat.clone().into());
            if let Some(id) = &project_id {
                put("projectId", id.clone().map_or(Value::Null, Value::from));
            }
            if args.has("attachments") {
                put("attachments", args.at("attachments").clone());
            }
            if args.has("pipeline") {
                let id = match cx.pipeline_by_ref(Some(args.at("pipeline")), project_id.clone().flatten().as_deref())? {
                    PipelineRef::Id(id) => Value::from(id),
                    PipelineRef::None | PipelineRef::Unset => Value::Null,
                };
                put("pipelineId", id);
            }
            if args.has("verifier") {
                put("verifier", cx.actor_by_ref(&scene.bot, args.at("verifier"), "verifier")?.map_or(Value::Null, |a| a.to_value()));
            }
            if let Some(selection) = &pick.selection {
                put("model", selection.clone());
            }
            if let Some(work_type) = &work_type {
                put("workType", work_type.clone());
            }
            if let Some(policy) = inherited {
                put("routerPolicy", policy);
            }
            for (key, value) in &pre.tied {
                put(key, value.clone());
            }
            let id = cx.save(&Value::Object(input), &scene.bot.id, false, Some(confirmed), None)?;
            let task = cx.get(&Value::from(id.as_str()))?;
            // Record bot-to-bot task handoffs on the creating run so the chat shows a rail card with live task status.
            if let Some(assigned) = pre.assigned_bot.as_deref().filter(|assigned| *assigned != scene.bot.id) {
                let mut handoff = json!({
                    "id": task.at("id"), "taskId": task.at("id"), "botId": assigned, "fromBotId": scene.bot.id,
                    "from": {"kind": "bot", "botId": scene.bot.id, "name": scene.bot.name, "chatId": scene.chat, "via": "task"},
                    "title": task.at("title"),
                });
                if truthy(task.at("body")) {
                    handoff.put("details", task.at("body").clone());
                }
                handoff.put("priority", task.at("priority").clone());
                handoff.put("status", task.at("status").clone());
                handoff.put("started", task.at("createdAt").clone());
                let mut held = scene.turn.state();
                scene.turn.change_run(cx.st, |run| {
                    run.extra.entry("taskHandoffs").or_insert_with(|| Value::Array(Vec::new()));
                    if let Some(list) = run.extra.get_mut("taskHandoffs").and_then(Value::as_array_mut) {
                        list.push(handoff);
                        let at = list.len() - 1;
                        // The card is tied to the step of the call that made it, so it shows under that step.
                        let call = Some(used.call_id.as_str()).filter(|call| !call.is_empty());
                        let made = Binding { tool_name: Some("task_create"), tool_call_id: call, args: Some(&args) };
                        bind_rail_step(run, &mut held.live, "taskHandoffs", at, made);
                    }
                });
            }
            created.fetch_add(1, Ordering::SeqCst);
            Ok(cx.task_view(&task))
        })
    }
}

/// A policy handed down to a task a routed turn made: one level deeper (`childPolicy`).
pub(crate) fn child_policy(policy: &Value) -> Option<Value> {
    let level = crate::board::policy_field(policy)?;
    let depth = level.whole("depth").unwrap_or(0);
    let mut out = level;
    out.put("depth", (depth + 1).min(8));
    Some(out)
}

/// A work type given as text; nothing when it is not given. A given one that is not an identifier fails.
pub(crate) fn work_type_of(args: &Value) -> Result<Option<Value>> {
    if !args.has("work_type") {
        return Ok(None);
    }
    work_type_field(args.at("work_type"))?;
    Ok(Some(args.at("work_type").clone()))
}
