//! The tools that bots have for workflows: `workflow_answer` for a step that declares fields, and `workflow_list`, `workflow_get`,
//! `workflow_create`, `workflow_update`, `workflow_run`, `workflow_pause`, `workflow_resume` and `workflow_delete`.
//!
//! Follows `tools` at the end of desktop/desktop/workflows.mjs. The descriptions and schemas are in `tools.json`, which
//! `tests/tools.mjs` writes from the JavaScript, so the words models read are never retyped.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Docs, Run};

use crate::{
    credentials::{clean_workflow_credentials, credential_card_detail, credential_changes, credential_review_key},
    engine::{Manual, Save, Workflows},
    fields::analyze_workflow_fields,
    graph::sanitize_workflow,
    structured::{Checked, validate_structured_fields},
};

/// What a tool is, from `tools.json`.
const TOOLS: &str = include_str!("tools.json");

/// The placeholder the generator wrote for the id of the bot the examples are for.
const BOT_PLACEHOLDER: &str = "\u{0}BOT\u{0}";

static DEFINITIONS: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(TOOLS).unwrap_or_default());

/// The tools of workflows, for the turns that may have them.
pub struct WorkflowTools {
    pub(crate) workflows: Arc<Workflows>,
}

/// The tool as `tools.json` has it, with the bot's id in the examples.
fn definition(name: &str, bot_id: &str, handler: impl Fn(Use) -> bk_core::BoxFuture<Result<Answer>> + Send + Sync + 'static) -> Option<Tool> {
    let spec = DEFINITIONS.iter().find(|spec| spec.text("name") == Some(name))?;
    let mut tool = Tool::new(name, js::string(spec.at("description")), spec.at("parameters").clone(), handler).family("workflows");
    for key in ["shortDescription", "fullDescription", "fullParameters"] {
        if let Some(value) = spec.get(key) {
            tool = tool.about(key, value.clone());
        }
    }
    if let Some(examples) = spec.get("inputExamples") {
        tool = tool.about("inputExamples", with_bot(examples, bot_id));
    }
    Some(tool)
}

fn with_bot(value: &Value, bot_id: &str) -> Value {
    match value {
        Value::String(text) if text == BOT_PLACEHOLDER => Value::String(bot_id.to_owned()),
        Value::Array(items) => Value::Array(items.iter().map(|item| with_bot(item, bot_id)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), with_bot(item, bot_id))).collect()),
        other => other.clone(),
    }
}

/// Whether a tool call made for this turn may still act: the chat's running turn, or a helper still working for the chat.
fn turn_live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.stopped && !state.ended
}

/// Whether the run is for an outside agent.
fn acts_for_agent(run: &Map) -> bool {
    bk_core::people::agent_origin(run).is_some()
}

impl ToolSource for WorkflowTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let (run, helper, bot_id) = {
            let state = ws.read();
            let run = turn.run(&state, Run::clone);
            let helper = state.chat(&turn.chat_id).is_some_and(|chat| chat.extra.get("helper").is_some_and(bk_base::json::truthy));
            (run, helper, state.bot(&turn.speaking()).or_else(|| state.bot(&turn.bot_id)).map(|bot| bot.id.clone()))
        };
        let bot_id = bot_id.unwrap_or_else(|| "bot-id".to_owned());
        let catalog = turn.state().more.yes("catalog");
        let mut tools: Vec<Tool> = Vec::new();
        let this = self.workflows.clone();
        // A turn that is a workflow's agent step with declared output fields can hand in its answer.
        if let Some(run) = run
            .as_ref()
            .filter(|run| run.workflow_run_id.as_deref().is_some_and(|id| !id.is_empty()) && run.extra.get("workflowNodeId").is_some_and(bk_base::json::truthy))
        {
            let declared: Vec<Value> = {
                let state = ws.read();
                let workflow = run
                    .workflow_run_id
                    .as_deref()
                    .and_then(|id| state.doc(Docs::WorkflowRuns, id))
                    .and_then(|flow| flow.text("workflowId"))
                    .and_then(|id| state.doc(Docs::Workflows, id));
                let node = workflow
                    .and_then(|workflow| workflow.list("nodes").iter().find(|node| node.at("id") == run.extra.get("workflowNodeId").unwrap_or(&Value::Null)));
                node.map(|node| node.at("config").list("outputFields").to_vec()).unwrap_or_default()
            };
            if !declared.is_empty() {
                let run_id = run.id.clone();
                if let Some(tool) = definition("workflow_answer", &bot_id, move |used: Use| {
                    let (this, declared, run_id) = (this.clone(), declared.clone(), run_id.clone());
                    Box::pin(async move {
                        let check = validate_structured_fields(Some(used.args.at("fields")), &declared);
                        match check {
                            Checked::Problem(problem) => Ok(Answer::Json(json!({"error": problem}))),
                            Checked::Fields(fields) => {
                                if let Some(waiter) = this.waiting.lock().get_mut(&run_id) {
                                    waiter.structured = Some(Value::Object(fields.clone()));
                                }
                                Ok(Answer::Json(json!({"saved": true, "fields": fields})))
                            }
                        }
                    })
                }) {
                    tools.push(tool);
                }
            }
        }
        if catalog
            && let Some(tool) =
                definition("workflow_answer", &bot_id, |_used: Use| Box::pin(async { Err(Error::new("This turn is not a workflow step with output fields.")) }))
        {
            tools.push(tool);
        }
        // Panel refreshes and helper chats don't manage workflows.
        if run.as_ref().is_some_and(|run| run.panel_id.as_deref().is_some_and(|id| !id.is_empty())) || helper {
            return tools;
        }
        let this = self.workflows.clone();
        let make = |name: &'static str, run_it: fn(Arc<Workflows>, Use) -> bk_core::BoxFuture<Result<Value>>| {
            let this = this.clone();
            definition(name, &bot_id, move |used: Use| {
                let this = this.clone();
                Box::pin(async move {
                    check_turn(&used, name)?;
                    Ok(Answer::Json(run_it(this, used).await?))
                })
            })
        };
        let all: [Option<Tool>; 8] = [
            make("workflow_list", |this, used| Box::pin(async move { this.tool_list(&used) })),
            make("workflow_get", |this, used| Box::pin(async move { this.tool_get(&used) })),
            make("workflow_create", |this, used| Box::pin(async move { this.tool_create(&used).await })),
            make("workflow_update", |this, used| Box::pin(async move { this.tool_update(&used).await })),
            make("workflow_run", |this, used| Box::pin(async move { this.tool_run(&used) })),
            make("workflow_pause", |this, used| Box::pin(async move { this.tool_pause(&used) })),
            make("workflow_resume", |this, used| Box::pin(async move { this.tool_resume(&used) })),
            make("workflow_delete", |this, used| Box::pin(async move { this.tool_delete(&used) })),
        ];
        tools.extend(all.into_iter().flatten());
        tools
    }
}

/// The checks every tool but the readers make before it acts.
fn check_turn(used: &Use, name: &str) -> Result<()> {
    let ws = &used.ws;
    let turn = &used.turn;
    let acts_for_agent = turn.sender.agent().is_some() || ws.read().run(&turn.run_id).is_some_and(|run| acts_for_agent(&run.extra));
    if name != "workflow_list" && name != "workflow_get" && acts_for_agent {
        return Err(Error::new("External agents cannot modify or trigger workflows directly."));
    }
    if turn.state().stopped || ws.is_closing() {
        return Err(Error::new("This turn is no longer active"));
    }
    Ok(())
}

impl Workflows {
    /// Whether the workflow is one this turn's people may see, and an outside agent's grant reaches it.
    fn tool_may_see(&self, used: &Use, workflow: &Value) -> bool {
        let ws = &used.ws;
        let granted = {
            let state = ws.read();
            match state.chat(&used.turn.chat_id) {
                Some(chat) => ws.people(&state).grants(chat, &used.turn.sender).workflow(workflow),
                None => true,
            }
        };
        granted && self.reads_allowed(used, "workflow.read", workflow.text("id").unwrap_or_default(), workflow.text("projectId").filter(|id| !id.is_empty()))
    }

    /// `checkExternalReadTool`: a turn that is not an outside agent's may read; an outside agent's needs its grants.
    fn reads_allowed(&self, used: &Use, action: &str, resource: &str, project: Option<&str>) -> bool {
        let inbox = used.ws.read().run(&used.turn.run_id).is_some_and(|run| run.extra.get("inbox").is_some_and(bk_base::json::truthy));
        if !inbox {
            return true;
        }
        let around = self.around();
        if !around.external.enabled() {
            return false;
        }
        if !around.external.allows(&used.ws, &used.turn, action, resource) {
            return false;
        }
        project.is_none_or(|project| around.external.allows(&used.ws, &used.turn, "project.read", project))
    }

    fn tool_list(&self, used: &Use) -> Result<Value> {
        let ws = &used.ws;
        let (workflows, runs) = {
            let state = ws.read();
            (state.docs(Docs::Workflows).to_vec(), state.docs(Docs::WorkflowRuns).to_vec())
        };
        let mut out = Vec::new();
        for workflow in workflows.iter().filter(|workflow| self.tool_may_see(used, workflow)) {
            let latest = runs.iter().find(|run| run.at("workflowId") == workflow.at("id"));
            let triggers: Vec<Value> = workflow
                .list("nodes")
                .iter()
                .filter(|node| node.text("kind") == Some("trigger"))
                .map(|node| json!({"id": node.at("id"), "kind": node.at("triggerKind"), "label": node.at("label")}))
                .collect();
            let mut entry = Map::new();
            entry.put("id", workflow.at("id").clone());
            entry.put("name", workflow.at("name").clone());
            if let Some(description) = workflow.get("description") {
                entry.put("description", description.clone());
            }
            entry.put("enabled", workflow.at("enabled").clone());
            entry.put("triggers", Value::Array(triggers));
            entry.put("stepCount", workflow.list("nodes").len());
            entry.put(
                "latestRun",
                latest.map_or(
                    Value::Null,
                    |latest| json!({"id": latest.at("id"), "status": latest.at("status"), "startedAt": latest.at("startedAt"), "error": latest.at("error")}),
                ),
            );
            out.push(Value::Object(entry));
        }
        Ok(Value::Array(out))
    }

    fn tool_get(&self, used: &Use) -> Result<Value> {
        let id = used.args.text("id").unwrap_or_default();
        let item = self.get(id)?;
        if !self.tool_may_see(used, &item) {
            return Err(Error::new("Choose a workflow available to your role."));
        }
        let inbox = used.ws.read().run(&used.turn.run_id).is_some_and(|run| run.extra.get("inbox").is_some_and(bk_base::json::truthy));
        let runs = self.list_runs(Some(id), &json!(10))?;
        let (workflow, runs) = if inbox {
            let nodes: Vec<Value> =
                item.list("nodes").iter().map(|node| json!({"id": node.at("id"), "kind": node.at("kind"), "label": node.at("label")})).collect();
            let runs: Vec<Value> = runs.iter().map(|run| json!({"id": run.at("id"), "status": run.at("status"), "startedAt": run.at("startedAt")})).collect();
            (json!({"id": item.at("id"), "name": item.at("name"), "enabled": item.at("enabled"), "nodes": nodes}), Value::Array(runs))
        } else {
            (sanitize_workflow(&item), Value::Array(runs))
        };
        Ok(json!({"workflow": workflow, "fields": analyze_workflow_fields(&item), "runs": runs}))
    }

    async fn tool_create(self: &Arc<Self>, used: &Use) -> Result<Value> {
        let save = Save { strict_fields: true, by: "bot".into(), approved: None };
        let prepared = self.prepare_create(&used.args, &save)?;
        let approved = self.approve_credentials(used, None, &prepared.workflow, "Attach").await?;
        self.create(&used.args, &Save { approved, ..save }, Some(prepared))
    }

    async fn tool_update(self: &Arc<Self>, used: &Use) -> Result<Value> {
        let id = used.args.text("id").unwrap_or_default().to_owned();
        let mut patch = used.args.clone();
        patch.drop_field("id");
        let save = Save { strict_fields: true, by: "bot".into(), approved: None };
        let prepared = self.prepare_update(&id, &patch, &save)?;
        let approved = self.approve_credentials(used, Some(&prepared.current), &prepared.candidate, "Change").await?;
        self.update(&id, &patch, &Save { approved, ..save }, Some(prepared))
    }

    fn tool_run(self: &Arc<Self>, used: &Use) -> Result<Value> {
        let id = used.args.text("id").unwrap_or_default();
        let name = used.ws.read().bot(&used.turn.speaking()).map(|bot| bot.name.clone()).filter(|name| !name.is_empty());
        let manual =
            Manual { trigger_node_id: None, inputs: used.args.at("inputs").clone(), triggered_by: Some(Value::String(name.unwrap_or_else(|| "bot".into()))) };
        let created = self.run_manual(id, &manual, None)?;
        // The JavaScript tool reads the status before any step has had a turn, so a run with a step to do is running to it.
        let to_do = created
            .at("steps")
            .as_object()
            .is_some_and(|steps| steps.values().any(|step| step.text("kind") != Some("trigger") && step.text("status") != Some("skipped")));
        let status = if to_do { Value::String("running".into()) } else { created.at("status").clone() };
        Ok(json!({"runId": created.at("id"), "status": status}))
    }

    fn tool_pause(&self, used: &Use) -> Result<Value> {
        let shown = self.pause(used.args.text("id").unwrap_or_default())?;
        Ok(json!({"id": shown.at("id"), "name": shown.at("name"), "enabled": shown.at("enabled")}))
    }

    fn tool_resume(&self, used: &Use) -> Result<Value> {
        let shown = self.resume(used.args.text("id").unwrap_or_default(), None)?;
        Ok(json!({"id": shown.at("id"), "name": shown.at("name"), "enabled": shown.at("enabled")}))
    }

    fn tool_delete(&self, used: &Use) -> Result<Value> {
        let id = used.args.text("id").unwrap_or_default();
        self.remove(id)?;
        Ok(json!({"deleted": true, "id": id}))
    }

    /// A bot's change to credentialed steps: fills in each credential's real name and source, shows the owner a card, and gives
    /// the review key on a yes. It refuses in a turn nobody attends, and when anyone but the owner is in the chat.
    async fn approve_credentials(&self, used: &Use, before: Option<&Value>, after: &Value, verb: &str) -> Result<Option<String>> {
        let mut changes = credential_changes(before, after);
        if changes.is_empty() {
            return Ok(None);
        }
        let ws = &used.ws;
        let turn = &used.turn;
        let (run, helper, people, invited, bots) = {
            let state = ws.read();
            let run = state.run(&turn.run_id).cloned();
            let chat = state.chat(&turn.chat_id);
            let (people, invited) = match chat {
                Some(chat) => {
                    let all = ws.people(&state);
                    (all.turn(chat, &turn.sender).people, all.chat(&chat.id).invited)
                }
                None => (vec!["owner".to_owned()], Vec::new()),
            };
            (run, chat.is_some_and(|chat| chat.extra.get("helper").is_some_and(bk_base::json::truthy)), people, invited, state.bots().to_vec())
        };
        let attended = run.as_ref().is_none_or(|run| {
            run.extra.get("scheduleId").is_none_or(Value::is_null)
                && run.task_id.as_deref().is_none_or(str::is_empty)
                && run.panel_id.as_deref().is_none_or(str::is_empty)
                && run.workflow_run_id.as_deref().is_none_or(str::is_empty)
        });
        if !attended || helper {
            return Err(Error::new("Credentials on a workflow step can only be added or changed with the person there. Ask them in a chat."));
        }
        if people.iter().any(|person| person != "owner") || !invited.is_empty() {
            return Err(Error::new("Only the computer's owner can attach credentials to a workflow step, in a chat with nobody else in it."));
        }
        let around = self.around();
        for change in &mut changes {
            let kept: Vec<Value> = clean_workflow_credentials(change.before.as_ref().map_or(&Value::Null, |before| before.at("config").at("credentials")));
            let mut named: Vec<Value> = Vec::new();
            for credential in change.after.at("config").list("credentials").to_vec() {
                let id = js::string(credential.at("id"));
                if kept.iter().any(|known| known.at("id") == credential.at("id")) && credential.at("name") != credential.at("id") {
                    named.push(credential);
                    continue;
                }
                if !around.secrets.credentials_ready() {
                    return Err(Error::new("Saved credentials are not ready yet."));
                }
                let entry =
                    around.secrets.credential(&id).await.map_err(|error| Error::new(format!("Could not read credential \"{id}\": {}", error.message())))?;
                let Some(entry) = entry else {
                    return Err(Error::new(format!("No saved credential has the id \"{id}\". Call find_saved_credentials and pass an id it returns.")));
                };
                let text = |key: &str, fallback: &str, max: usize| {
                    let value = entry.at(key);
                    js::head(&if bk_base::json::truthy(value) { js::string(value) } else { fallback.to_owned() }, max).to_owned()
                };
                let mut out = credential.clone();
                out.put("name", text("name", &id, 120));
                out.put("source", text("source", "vault", 40));
                if bk_base::json::truthy(entry.at("kind")) {
                    out.put("kind", text("kind", "", 40));
                }
                named.push(out);
            }
            if let Some(config) = change.after.get_mut("config") {
                config.put("credentials", Value::Array(named));
            }
        }
        let key = credential_review_key(before, after, &changes);
        let mut view = Map::new();
        view.put("botId", turn.speaking());
        view.put("kind", "permission");
        // The step's whole prompt is in the detail: it is read in the app, never answered from a notification.
        view.put("review", true);
        view.put("title", format!("{verb} credentials on the workflow \"{}\"?", bk_plugins::shown::shown_text(&js::string(after.at("name")))));
        view.put("detail", credential_card_detail(&bots, before, after, &changes));
        let answer = ws
            .asks
            .approval(
                ws,
                bk_core::Asking {
                    chat: turn.chat_id.clone(),
                    bot: turn.speaking(),
                    turn: Some(turn.clone()),
                    view,
                    cancel: turn.cancel.clone(),
                    ..bk_core::Asking::default()
                },
            )
            .await;
        let over = {
            let state = turn.state();
            state.stopped || state.ended
        };
        if over || ws.is_closing() || !turn_live(ws, turn) {
            return Err(Error::new("This turn has ended."));
        }
        if answer.text("action") != Some("approve") {
            return Err(Error::new("The owner declined the credentials on this workflow. Nothing was saved."));
        }
        Ok(Some(key))
    }
}
