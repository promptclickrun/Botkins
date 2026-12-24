//! What a run does, step by step: which steps are ready, the condition and approval steps, the agent and model steps.
//!
//! Follows `stepScheduling`, `executeRun`, `executeNode`, `executeAgentNode`, `executeModelNode` and the model choice of
//! desktop/desktop/workflows.mjs, and `automationReply` of automation-model.mjs. Output steps are in `output.rs`, steps that
//! go to an outside agent are in `external.rs`.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Ask, BoxFuture, Workspace};
use bk_state::{Chat, Docs};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{
    collab::{Around, Failure},
    credentials::clean_workflow_credentials,
    engine::{TurnDone, Waiter, Workflows},
    fields::{
        Reader, WORKFLOW_EXTERNAL_TRIGGER_KINDS, evaluate_condition, frame_external_prompt, is_valid_field_name, lookup_field, parse_template_tokens,
        resolve_template,
    },
    graph::sanitize_workflow,
    structured::{Checked, declared_fields, extract_json_object, join, output_key, scrub_value, validate_structured_fields},
};

/// How sure the Decision model must be that a step needs nothing before the step is skipped.
const GATE_SKIP: f64 = 0.85;
/// What a Model step is told it is.
const MODEL_INSTRUCTIONS: &str =
    "You are a concise, precise step inside an automated workflow. Follow the prompt exactly and return only the requested output.";

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Failure { message: error.message().to_owned(), code: error.code().map(str::to_owned), uncertain: None }
    }
}

fn failure(message: impl Into<String>) -> Failure {
    Failure { message: message.into(), code: None, uncertain: None }
}

/// What a step that went well leaves.
#[derive(Clone, Debug, Default)]
pub(crate) struct Done {
    pub branch: Option<String>,
    pub summary: Option<String>,
    pub outputs: Option<Value>,
    pub chat_id: Option<String>,
    pub channel_notifications: Option<Vec<Value>>,
    pub credential_uses: Vec<Value>,
}

/// How a step ended, as far as the run loop cares.
pub(crate) enum Outcome {
    Done(Done),
    /// An outside agent has the step.
    WaitingExternal {
        summary: Option<String>,
        chat_id: Option<String>,
        attribution: Option<Value>,
    },
    WaitingApproval(String),
    /// A decision gate skipped the step.
    Skipped {
        summary: String,
        gate: Value,
    },
}

pub(crate) type Stepped = std::result::Result<Outcome, Failure>;

/// A bot as a step needs it.
#[derive(Clone, Debug)]
pub(crate) struct BotRef {
    pub id: String,
    pub name: String,
}

/// The steps that can start now and those no branch will reach.
pub(crate) struct Scheduled {
    pub ready: Vec<Value>,
    pub newly_skipped: Vec<String>,
}

/// Computes which pending nodes can run now and which are permanently unreachable (skipped).
pub(crate) fn step_scheduling(workflow: &Value, run: &Value) -> Scheduled {
    let mut incoming: HashMap<&str, Vec<&Value>> = workflow.list("nodes").iter().filter_map(|node| node.text("id")).map(|id| (id, Vec::new())).collect();
    for edge in workflow.list("edges") {
        if let Some(list) = edge.text("to").and_then(|to| incoming.get_mut(to)) {
            list.push(edge);
        }
    }
    #[derive(PartialEq)]
    enum Edge {
        Dead,
        Waiting,
        Active,
    }
    let status = |edge: &Value| {
        let Some(source) = edge.text("from").and_then(|from| run.at("steps").object(from)).map(|_| run.at("steps").at(edge.text("from").unwrap_or_default()))
        else {
            return Edge::Dead;
        };
        match source.text("status") {
            Some("skipped" | "failed" | "rejected") => return Edge::Dead,
            Some("completed") => {}
            _ => return Edge::Waiting,
        }
        let branch = edge.at("branch");
        let chosen = |fallback: &'static str| source.text("branch").filter(|branch| !branch.is_empty()).unwrap_or(fallback);
        match source.text("kind") {
            Some("condition") => {
                let chosen = chosen("no");
                if branch.as_str() == Some(chosen) || (branch.as_str() == Some("default") && chosen == "yes") { Edge::Active } else { Edge::Dead }
            }
            Some("approval") => {
                let chosen = chosen("approved");
                if branch.as_str() == Some(chosen) || (branch.as_str() == Some("default") && chosen == "approved") { Edge::Active } else { Edge::Dead }
            }
            _ => Edge::Active,
        }
    };
    let mut ready = Vec::new();
    let mut newly_skipped = Vec::new();
    for node in workflow.list("nodes") {
        let Some(id) = node.text("id") else { continue };
        let Some(step) = run.at("steps").object(id).map(|_| run.at("steps").at(id)) else { continue };
        if step.text("status") != Some("pending") {
            continue;
        }
        // The other trigger nodes of the workflow, which didn't fire this run, are skipped.
        if node.text("kind") == Some("trigger") {
            newly_skipped.push(id.to_owned());
            continue;
        }
        let edges = incoming.get(id).map(Vec::as_slice).unwrap_or_default();
        if edges.is_empty() {
            newly_skipped.push(id.to_owned());
            continue;
        }
        let states: Vec<Edge> = edges.iter().map(|edge| status(edge)).collect();
        if states.iter().all(|state| *state == Edge::Dead) {
            newly_skipped.push(id.to_owned());
        } else if states.iter().all(|state| *state != Edge::Waiting) && states.contains(&Edge::Active) {
            ready.push(node.clone());
        }
    }
    Scheduled { ready, newly_skipped }
}

/// Whether the run is an outside event's, which a model reads with care.
fn external_run(run: &Value) -> bool {
    let kind = run.text("triggerKind").unwrap_or_default();
    (WORKFLOW_EXTERNAL_TRIGGER_KINDS.contains(&kind) && !run.truthy("manual")) || run.at("hasExternalInput").as_bool() == Some(true)
}

/// A value as a template: its text when it is a text, nothing when it is not set.
fn template_text(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::string(value) } else { String::new() }
}

/// What the structured fields of a step are told to the agent.
fn field_lines(fields: &[Value], choices_label: &str) -> String {
    fields
        .iter()
        .map(|field| {
            let kind = if bk_base::json::truthy(field.at("type")) { js::string(field.at("type")) } else { "string".to_owned() };
            let choices = if has_choices(field) { format!("{choices_label}{}", join(field.list("choices"), " | ")) } else { String::new() };
            let description = if bk_base::json::truthy(field.at("description")) { format!(": {}", js::string(field.at("description"))) } else { String::new() };
            format!("- {} ({kind}{choices}){description}", js::string(field.at("name")))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn has_choices(field: &Value) -> bool {
    match field.at("choices") {
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => !text.is_empty(),
        _ => false,
    }
}

/// How a credential is shown to the agent.
fn credentials_note(credentials: &[Value]) -> String {
    if credentials.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = credentials
        .iter()
        .map(|credential| {
            let mut line = format!("- id: {} | name: {}", js::string(credential.at("id")), js::string(credential.at("name")));
            if bk_base::json::truthy(credential.at("kind")) {
                line.push_str(&format!(" | kind: {}", js::string(credential.at("kind"))));
            }
            line.push_str(&format!(" | source: {}", js::string(credential.at("source"))));
            if let Some(destinations) = credential.at("destinations").as_array() {
                let joined = join(destinations, ", ");
                line.push_str(&format!(" | only for: {}", if joined.is_empty() { "(none)" } else { &joined }));
            }
            line
        })
        .collect();
    format!(
        "\n\n[Authorized credentials for this step]\nThe owner attached these saved credentials for this step. Call `use_credential` (or `find_saved_credentials`) using whichever HTTPS destination, browser tab, or app the instructions above specify:\n{}",
        lines.join("\n")
    )
}

/// The uses of credentials by a step, as they are kept on it: oldest first.
pub(crate) fn credential_uses(around: &Around, run_id: &str, node_id: &str) -> Vec<Value> {
    let mut audit = around.secrets.credential_audit(run_id, node_id);
    audit.reverse();
    audit
        .iter()
        .map(|entry| {
            let or = |key: &str, fallback: &Value| if bk_base::json::truthy(entry.at(key)) { entry.at(key).clone() } else { fallback.clone() };
            let empty = Value::String(String::new());
            let mut out = Map::new();
            out.put("id", entry.at("id").clone());
            out.put("at", entry.at("at").clone());
            out.put("credentialId", entry.at("credentialId").clone());
            out.put("credentialName", or("credentialName", entry.at("credentialId")));
            out.put("source", or("source", &Value::String("vault".into())));
            out.put("destination", or("destination", &empty));
            out.put("operation", or("operation", &empty));
            out.put("operationLabel", or("operationLabel", &or("operation", &empty)));
            out.put("outcome", or("outcome", &empty));
            if bk_base::json::truthy(entry.at("grantLevel")) {
                out.put("grantLevel", entry.at("grantLevel").clone());
            }
            if bk_base::json::truthy(entry.at("reason")) {
                out.put("reason", entry.at("reason").clone());
            }
            Value::Object(out)
        })
        .collect()
}

impl Workflows {
    /// The step's text with a secret that was typed in recently taken out.
    pub(crate) fn scrub(&self, text: &str) -> String {
        self.around().secrets.scrub_recent(text)
    }

    /// Main loop of a run: starts the steps that are ready, in order, until the run waits, fails or is over.
    pub(crate) async fn execute_run(self: &Arc<Self>, run_id: &str) {
        let Ok(ws) = self.ws() else { return };
        let Some(first) = self.read_run(&ws, run_id) else { return };
        let mut workflow = match self.read_workflow(&ws, first.text("workflowId").unwrap_or_default()) {
            Some(workflow) => workflow,
            None => {
                self.edit_run(&ws, run_id, |run| {
                    run.put("status", "failed");
                    run.put("error", "Workflow was deleted.");
                    run.put("finishedAt", now_ms());
                });
                return;
            }
        };
        loop {
            let (run, fresh) = {
                let state = ws.read();
                let Some(run) = state.doc(Docs::WorkflowRuns, run_id) else { return };
                if run.text("status") != Some("running") {
                    return;
                }
                (run.clone(), state.doc(Docs::Workflows, run.text("workflowId").unwrap_or_default()).cloned())
            };
            // The workflow may have been edited while the run goes.
            if let Some(fresh) = fresh {
                workflow = fresh;
            }
            let Scheduled { ready, newly_skipped } = step_scheduling(&workflow, &run);
            if !newly_skipped.is_empty() {
                let now = now_ms();
                self.edit_run(&ws, run_id, |run| {
                    for id in &newly_skipped {
                        if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(id)) {
                            step.put("status", "skipped");
                            step.put("finishedAt", now);
                        }
                    }
                });
                continue;
            }
            if ready.is_empty() {
                let steps: Vec<&Value> = run.at("steps").as_object().map(|steps| steps.values().collect()).unwrap_or_default();
                // A step that an outside agent has keeps the run waiting, durably.
                if steps.iter().any(|step| {
                    step.text("status") == Some("running") && step.at("externalDispatch").is_object() && !step.at("externalDispatch").truthy("settled")
                }) {
                    return;
                }
                if steps.iter().any(|step| step.text("status") == Some("waiting_approval")) {
                    self.edit_run(&ws, run_id, |run| run.put("status", "waiting_approval"));
                    return;
                }
                let failed = steps.iter().find(|step| step.text("status") == Some("failed")).map(|step| (*step).clone());
                let ended = self.edit_run(&ws, run_id, |run| {
                    run.put("status", if failed.is_some() { "failed" } else { "completed" });
                    if let Some(failed) = &failed
                        && !run.truthy("error")
                    {
                        let error = if bk_base::json::truthy(failed.at("error")) { failed.at("error").clone() } else { Value::String("Step failed.".into()) };
                        run.put("error", error);
                    }
                    run.put("finishedAt", now_ms());
                    run.clone()
                });
                if let Some(ended) = ended {
                    self.around().github.run_settled(&ws, &ended);
                }
                return;
            }
            // Ready steps go one after the other, in a fixed order, so the shared context and the live window stay sound.
            for node in ready {
                let node_id = node.text("id").unwrap_or_default().to_owned();
                let go = self
                    .edit_run(&ws, run_id, |run| {
                        if run.text("status") != Some("running") {
                            return false;
                        }
                        if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(&node_id)) {
                            step.put("status", "running");
                            step.put("startedAt", now_ms());
                            step.put("finishedAt", Value::Null);
                            step.put("error", Value::Null);
                            step.put("errorCode", Value::Null);
                            step.put("githubUncertain", Value::Null);
                        }
                        true
                    })
                    .unwrap_or(false);
                if !go {
                    break;
                }
                let outcome = self.execute_node(&workflow, run_id, &node).await;
                // JavaScript goes on a turn later, however fast the step was.
                crate::engine::give_way().await;
                match outcome {
                    Ok(outcome) => {
                        if !self.apply_outcome(&ws, &workflow, run_id, &node, outcome) {
                            return;
                        }
                    }
                    Err(error) => {
                        self.fail_step(&ws, run_id, &node, error);
                        return;
                    }
                }
            }
        }
    }

    /// Writes what a step gave into the run. False when the run is not to go on now.
    fn apply_outcome(self: &Arc<Self>, ws: &Arc<Workspace>, workflow: &Value, run_id: &str, node: &Value, outcome: Outcome) -> bool {
        let node_id = node.text("id").unwrap_or_default();
        let Some(status) = ws.read().doc(Docs::WorkflowRuns, run_id).map(|run| run.text("status").unwrap_or_default().to_owned()) else { return false };
        if status != "running" {
            return false;
        }
        match outcome {
            Outcome::WaitingExternal { summary, chat_id, attribution } => {
                self.edit_step(ws, run_id, node_id, |step| {
                    if let Some(summary) = summary.filter(|summary| !summary.is_empty()) {
                        step.put("summary", summary);
                    }
                    if let Some(chat_id) = chat_id.filter(|chat| !chat.is_empty()) {
                        step.put("chatId", chat_id);
                    }
                    if let Some(attribution) = attribution.filter(bk_base::json::truthy) {
                        step.put("attribution", attribution);
                    }
                });
                false
            }
            Outcome::WaitingApproval(message) => {
                let run = self.edit_run(ws, run_id, |run| {
                    if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)) {
                        step.put("status", "waiting_approval");
                        step.put("summary", message.clone());
                    }
                    run.put("status", "waiting_approval");
                    run.put("pendingApproval", json!({"nodeId": node.at("id"), "label": node.at("label"), "message": message, "requestedAt": now_ms()}));
                    run.clone()
                });
                if let Some(run) = run {
                    ws.tell(bk_core::Event::Told {
                        name: "workflow.approval",
                        about: json!({"workflow": sanitize_workflow(workflow), "run": run, "node": node, "message": message}),
                    });
                }
                false
            }
            Outcome::Skipped { summary, gate } => {
                // The steps that only a skipped step leads to are skipped with it.
                self.edit_step(ws, run_id, node_id, |step| {
                    step.put("status", "skipped");
                    step.put("finishedAt", now_ms());
                    if !summary.is_empty() {
                        step.put("summary", summary);
                    }
                    if bk_base::json::truthy(&gate) {
                        step.put("gate", gate);
                    }
                });
                true
            }
            Outcome::Done(done) => {
                self.edit_run(ws, run_id, |run| {
                    if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)) {
                        step.put("status", "completed");
                        step.put("finishedAt", now_ms());
                        if let Some(branch) = done.branch.as_deref().filter(|branch| !branch.is_empty()) {
                            step.put("branch", branch);
                        }
                        if let Some(summary) = done.summary.as_deref().filter(|summary| !summary.is_empty()) {
                            step.put("summary", summary);
                        }
                        if let Some(outputs) = done.outputs.as_ref().filter(|outputs| outputs.is_object()) {
                            step.put("outputs", outputs.clone());
                        }
                        if let Some(chat_id) = done.chat_id.as_deref().filter(|chat| !chat.is_empty()) {
                            step.put("chatId", chat_id);
                        }
                        if let Some(notifications) = &done.channel_notifications {
                            step.put("channelNotifications", Value::Array(notifications.clone()));
                        }
                        if !done.credential_uses.is_empty() {
                            step.put("credentialUses", Value::Array(done.credential_uses.clone()));
                        }
                    }
                    if let (Some(outputs), Some(context)) = (done.outputs.as_ref().and_then(Value::as_object), run.get_mut("context")) {
                        if !context.is_object() {
                            *context = Value::Object(Map::new());
                        }
                        for (key, value) in outputs {
                            context.put(key, value.clone());
                        }
                    }
                });
                true
            }
        }
    }

    /// A step threw: the step and the run fail.
    fn fail_step(self: &Arc<Self>, ws: &Arc<Workspace>, run_id: &str, node: &Value, error: Failure) {
        let node_id = node.text("id").unwrap_or_default();
        let around = self.around();
        let message = around.secrets.scrub_recent(&error.message);
        let uses = credential_uses(&around, run_id, node_id);
        let uncertain = error.uncertain.as_ref().filter(|uncertain| uncertain.is_object()).map(|uncertain| {
            let text = |key: &str, fallback: &str| if bk_base::json::truthy(uncertain.at(key)) { js::string(uncertain.at(key)) } else { fallback.to_owned() };
            json!({
                "nodeId": node.at("id"),
                "stepLabel": node.at("label"),
                "action": text("action", "comment"),
                "repository": text("repository", ""),
                "number": uncertain.at("number").as_i64().filter(|_| uncertain.at("number").is_i64() || uncertain.at("number").as_f64().is_some_and(|number| number.fract() == 0.0)),
                "pullRequest": uncertain.at("pullRequest").as_bool(),
                "url": uncertain.at("url").as_str(),
            })
        });
        let code = error.code.clone().filter(|code| !code.is_empty());
        let label = js::string(node.at("label"));
        let ended = self.edit_run(ws, run_id, |run| {
            let now = now_ms();
            let certain = uncertain.as_ref().filter(|_| code.as_deref() == Some("githubUncertain"));
            if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)) {
                step.put("status", "failed");
                step.put("finishedAt", now);
                step.put("error", message.clone());
                if !uses.is_empty() {
                    step.put("credentialUses", Value::Array(uses.clone()));
                }
                step.put("errorCode", code.clone().map_or(Value::Null, Value::String));
                if let Some(uncertain) = certain {
                    step.put("githubUncertain", uncertain.clone());
                }
            }
            run.put("status", "failed");
            run.put("error", format!("{label}: {message}"));
            run.put("errorCode", code.clone().map_or(Value::Null, Value::String));
            if let Some(uncertain) = certain {
                run.put("githubUncertain", uncertain.clone());
            }
            run.put("finishedAt", now);
            run.clone()
        });
        if let Some(ended) = ended {
            around.github.run_settled(ws, &ended);
        }
    }

    async fn execute_node(self: &Arc<Self>, workflow: &Value, run_id: &str, node: &Value) -> Stepped {
        let ws = self.ws()?;
        let Some(run) = self.read_run(&ws, run_id) else { return Err(failure("Workflow run not found.")) };
        match node.text("kind").unwrap_or_default() {
            "condition" => {
                let result = evaluate_condition(node.at("config"), run.at("context"));
                Ok(Outcome::Done(Done { branch: Some(if result.matched { "yes" } else { "no" }.into()), summary: Some(result.detail), ..Done::default() }))
            }
            "approval" => {
                let configured = node.at("config").at("message");
                let template = if bk_base::json::truthy(configured) {
                    js::string(configured)
                } else {
                    format!("Approve step \"{}\" in workflow \"{}\"?", js::string(node.at("label")), js::string(workflow.at("name")))
                };
                let message = resolve_template(&template, run.at("context"), false, Reader::Person)?;
                Ok(Outcome::WaitingApproval(message))
            }
            "agent" => self.execute_agent_node(workflow, run_id, node).await,
            "model" => self.execute_model_node(run_id, node).await,
            "output" => self.execute_output_node(workflow, run_id, node).await,
            other => Err(failure(format!("Unsupported step kind \"{other}\"."))),
        }
    }

    /// The bot a step is for: the one it names, the one of that name, or the primary bot.
    pub(crate) fn resolve_bot_for_node(&self, ws: &Workspace, node: &Value) -> Result<BotRef> {
        let state = ws.read();
        let config = node.at("config");
        let by_name = |name: &Value| {
            let name = js::string(name).to_lowercase();
            state.bots().iter().find(|bot| bot.name.to_lowercase() == name).map(|bot| BotRef { id: bot.id.clone(), name: bot.name.clone() })
        };
        if config.truthy("botId") {
            if let Some(bot) = state.bots().iter().find(|bot| config.at("botId").as_str() == Some(bot.id.as_str())) {
                return Ok(BotRef { id: bot.id.clone(), name: bot.name.clone() });
            }
            if config.truthy("botName")
                && let Some(found) = by_name(config.at("botName"))
            {
                return Ok(found);
            }
            let shown = if config.truthy("botName") { config.at("botName") } else { config.at("botId") };
            return Err(Error::new(format!("Bot \"{}\" is no longer available.", js::string(shown))));
        }
        if config.truthy("botName") {
            return by_name(config.at("botName")).ok_or_else(|| Error::new(format!("Bot \"{}\" was not found.", js::string(config.at("botName")))));
        }
        let primary = state.bots().iter().find(|bot| bot.extra.get("primary").is_some_and(bk_base::json::truthy)).or_else(|| state.bots().first());
        primary.map(|bot| BotRef { id: bot.id.clone(), name: bot.name.clone() }).ok_or_else(|| Error::new("No bot available to run this step."))
    }

    /// Whether a pending approval step lies downstream of the step. A model's skip never goes over a human's approval.
    fn skip_would_bypass_approval(&self, workflow: &Value, run: &Value, start: &str) -> bool {
        let mut outgoing: HashMap<&str, Vec<&str>> = HashMap::new();
        for edge in workflow.list("edges") {
            if let (Some(from), Some(to)) = (edge.text("from"), edge.text("to")) {
                outgoing.entry(from).or_default().push(to);
            }
        }
        let mut seen: HashSet<&str> = HashSet::from([start]);
        let mut queue: VecDeque<&str> = VecDeque::from([start]);
        while let Some(current) = queue.pop_front() {
            for next in outgoing.get(current).into_iter().flatten() {
                if !seen.insert(next) {
                    continue;
                }
                let Some(node) = workflow.list("nodes").iter().find(|node| node.text("id") == Some(next)) else { continue };
                if node.text("kind") == Some("approval") && run.at("steps").at(next).text("status") == Some("pending") {
                    return true;
                }
                queue.push_back(next);
            }
        }
        false
    }

    /// Only the fields the prompt names, never the rest of the run's context (raw webhook bodies, approval notes).
    fn selected_gate_inputs(&self, node: &Value, context: &Value) -> Value {
        let prompt = node.at("config").at("prompt").as_str().unwrap_or_default();
        let mut inputs = Map::new();
        for token in parse_template_tokens(prompt) {
            if let Some(found) = lookup_field(context, &token.name) {
                inputs.insert(token.name.clone(), found.into_owned());
            }
        }
        Value::Object(inputs)
    }

    /// An agent step's decision gate: with `config.gate` and a Decision model set, asks whether the step needs to run.
    /// Gives `{ skipped, needs, model, latencyMs }`, or nothing when there is no gate or the gate failed.
    pub(crate) async fn gate_agent_step(self: &Arc<Self>, workflow: &Value, run_id: &str, node: &Value, bot: &BotRef, prompt: &str) -> Option<Value> {
        let ws = self.ws().ok()?;
        let around = self.around();
        let gate = node.at("config").at("gate");
        let model = ws.read().settings().at("decisionModel").clone();
        if !bk_base::json::truthy(gate) || !bk_base::json::truthy(model.at("model")) || !around.decisions.can_ask() {
            return None;
        }
        let node_id = node.text("id").unwrap_or_default();
        let run = self.read_run(&ws, run_id)?;
        if self.skip_would_bypass_approval(workflow, &run, node_id) {
            return None;
        }
        let started = run.at("steps").at(node_id).at("startedAt").clone();
        let inputs = self.selected_gate_inputs(node, run.at("context"));
        let state = bk_models::decisions::gate_state(workflow.at("name"), node.at("label"), &Value::String(prompt.to_owned()), &inputs);
        let about = json!({"kind": "workflow", "botId": bot.id, "workflowId": workflow.at("id"), "nodeId": node_id});
        let verdict = around.decisions.ask(&ws, &model, state, bk_models::decisions::gate_questions(gate.at("question")), about).await.ok()?;
        // A run that was cancelled, or a step attempt that is over, drops the verdict.
        let now = self.read_run(&ws, run_id)?;
        let step = now.at("steps").at(node_id);
        if now.text("status") != Some("running") || step.text("status") != Some("running") || step.at("startedAt") != &started {
            return None;
        }
        let skipped = 1.0 - verdict.needs >= GATE_SKIP;
        if skipped
            && let Some(call_id) = verdict.call_id.as_deref().filter(|id| !id.is_empty())
            && let Some(avoided) = around.decisions.avoided_turn(&ws, &bot.id, workflow.text("id").unwrap_or_default(), node_id)
        {
            around.decisions.mark_avoided(&ws, call_id, avoided);
        }
        Some(json!({"skipped": skipped, "needs": js::round(verdict.needs * 1000.0) / 1000.0, "model": model.at("model"), "latencyMs": verdict.latency_ms}))
    }

    /// Whether the step attempt that began at `started` still goes on in a run that is running.
    pub(crate) fn step_is_live(&self, ws: &Workspace, run_id: &str, node_id: &str, started: &Value) -> bool {
        let Some(run) = self.read_run(ws, run_id) else { return false };
        let step = run.at("steps").at(node_id);
        run.text("status") == Some("running") && step.text("status") == Some("running") && step.at("startedAt") == started
    }

    /// Runs an Agent step by handing the prompt to a bot in a chat of its own, or to an outside agent.
    async fn execute_agent_node(self: &Arc<Self>, workflow: &Value, run_id: &str, node: &Value) -> Stepped {
        let ws = self.ws()?;
        let run = self.read_run(&ws, run_id).ok_or_else(|| failure("Workflow run not found."))?;
        let config = node.at("config");
        let is_external = external_run(&run);
        let reader = if is_external { Reader::Model } else { Reader::Person };
        let step_prompt = resolve_template(&template_text(config.at("prompt")), run.at("context"), false, reader)?;
        if js::trim(&step_prompt).is_empty() {
            return Err(failure("Agent step prompt is empty."));
        }
        let base_prompt = frame_external_prompt(&step_prompt, &run);
        if crate::collab::is_external_actor(config.at("actor")) {
            return self.execute_external_agent_node(workflow, run_id, node, &step_prompt, &base_prompt).await;
        }
        let bot = self.resolve_bot_for_node(&ws, node)?;
        let node_id = node.text("id").unwrap_or_default();
        let started = run.at("steps").at(node_id).at("startedAt").clone();
        let gate = self.gate_agent_step(workflow, run_id, node, &bot, &step_prompt).await;
        // A run that was cancelled while the gate decided never starts a chat or an agent turn.
        if !self.step_is_live(&ws, run_id, node_id, &started) {
            return Ok(Outcome::Done(Done::default()));
        }
        if let Some(gate) = &gate {
            if gate.at("skipped").as_bool() == Some(true) {
                let percent = js::round(gate.at("needs").as_f64().unwrap_or(0.0) * 100.0);
                return Ok(Outcome::Skipped {
                    summary: format!("Skipped by the decision gate ({}% needed).", js::string(&bk_base::json::number(percent))),
                    gate: gate.clone(),
                });
            }
            self.edit_step(&ws, run_id, node_id, |step| step.put("gate", gate.clone()));
        }
        let credentials = clean_workflow_credentials(config.at("credentials"));
        if !credentials.is_empty() && is_external && config.at("allowExternalCredentials").as_bool() != Some(true) {
            let origin = if run.truthy("hasExternalInput") { "external agent input".to_owned() } else { js::string(run.at("triggerKind")) };
            return Err(failure(format!(
                "Step \"{}\" has attached credentials on an externally triggered workflow ({origin}) without allowExternalCredentials enabled.",
                js::string(node.at("label"))
            )));
        }
        let note = credentials_note(&credentials);
        let fields = declared_fields(config);
        let key = output_key(config, "agent_reply");
        let schema_note = if fields.is_empty() {
            String::new()
        } else {
            format!(
                "\n\n[Workflow structured output]\nCall the workflow_answer tool with these fields (or reply with a single JSON object containing them):\n{}",
                field_lines(&fields, ", choices: ")
            )
        };
        let name = workflow.text("name").unwrap_or_default();
        let chat_id = {
            let mut state = ws.write();
            if state.bot(&bot.id).is_none() {
                return Err(failure("Bot not found."));
            }
            let now = now_ms();
            let chat = Chat {
                id: bk_base::uuid(),
                bot_id: bot.id.clone(),
                title: Some(format!("Workflow · {}", js::head(name, 60))),
                time: now,
                created_at: Some(now),
                established: Some(false),
                workflow_id: workflow.text("id").map(str::to_owned),
                ..Chat::default()
            };
            let id = chat.id.clone();
            state.add_chat(chat);
            id
        };
        // A quiet step keeps its chat for the record, and tells nobody when its turn goes well. A turn that fails still tells.
        let quiet = config.at("quiet").as_bool() == Some(true);
        let attempt = |prompt: String| {
            let this = self.clone();
            let (ws, run, node, workflow, chat_id, credentials) =
                (ws.clone(), run.clone(), node.clone(), workflow.clone(), chat_id.clone(), credentials.clone());
            async move {
                let mut options = Map::new();
                options.put("workflowRunId", run.at("id").clone());
                if let Some(member) = run.text("teamMemberId").filter(|member| !member.is_empty()) {
                    options.put("also", json!([member]));
                }
                options.put("workflowNodeId", node.at("id").clone());
                options.put("workflowName", workflow.at("name").clone());
                options.put("workflowNodeLabel", node.at("label").clone());
                if quiet {
                    options.put("notify", false);
                    options.put("workflowQuiet", true);
                }
                if !credentials.is_empty() {
                    options.put("workflowCredentials", Value::Array(credentials.clone()));
                }
                options.put(
                    "title",
                    format!(
                        "Workflow · {} · {}",
                        js::head(workflow.text("name").unwrap_or_default(), 60),
                        js::head(node.text("label").unwrap_or_default(), 40)
                    ),
                );
                this.run_one_attempt(&ws, &chat_id, &run, &node, &prompt, options).await
            }
        };
        let mut done = attempt(format!("{base_prompt}{note}{schema_note}")).await?;
        let scrubbed = self.scrub(&done.reply);
        let uses = credential_uses(&self.around(), run_id, node_id);
        if fields.is_empty() {
            return Ok(Outcome::Done(Done {
                chat_id: Some(chat_id),
                summary: Some(js::head(&scrubbed, 240).to_owned()),
                outputs: Some(json!({ key.as_str(): scrubbed })),
                credential_uses: uses,
                ..Done::default()
            }));
        }
        let scrub = |text: &str| self.scrub(text);
        let parse = |done: &TurnDone, reply: &str| match &done.structured {
            Some(answer) => Some(scrub_value(answer, &scrub)),
            None => extract_json_object(&Value::String(reply.to_owned())),
        };
        let mut reply = scrubbed;
        let mut check = validate_structured_fields(parse(&done, &reply).as_ref(), &fields);
        if let Checked::Problem(problem) = &check {
            // One more try, with a short correction.
            let names = fields.iter().map(|field| js::string(field.at("name"))).collect::<Vec<_>>().join(", ");
            let correction = format!(
                "Your previous response did not provide valid structured workflow fields ({problem}). Call workflow_answer or reply ONLY with a valid JSON object containing: {names}."
            );
            done = attempt(correction).await?;
            reply = self.scrub(&done.reply);
            check = validate_structured_fields(parse(&done, &reply).as_ref(), &fields);
            if let Checked::Problem(problem) = &check {
                return Err(failure(format!("Agent step did not return valid output fields ({problem}).")));
            }
        }
        let Checked::Fields(cleaned) = check else { return Err(failure("Agent step did not return valid output fields.")) };
        let mut outputs = scrub_value(&Value::Object(cleaned), &scrub);
        if is_valid_field_name(config.at("outputKey"))
            && outputs.at(config.text("outputKey").unwrap_or_default()).is_null()
            && !outputs.has(config.text("outputKey").unwrap_or_default())
        {
            outputs.put(config.text("outputKey").unwrap_or_default(), reply.clone());
        }
        let summary = js::head(&scrub(&js::stringify(&outputs)), 240).to_owned();
        Ok(Outcome::Done(Done {
            chat_id: Some(chat_id),
            summary: Some(summary),
            outputs: Some(outputs),
            credential_uses: credential_uses(&self.around(), run_id, node_id),
            ..Done::default()
        }))
    }

    /// Sends a prompt to the step's chat and waits for the turn it starts.
    async fn run_one_attempt(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        chat_id: &str,
        run: &Value,
        node: &Value,
        prompt: &str,
        options: Map,
    ) -> std::result::Result<TurnDone, Failure> {
        let sent = ws.engine().send(ws, chat_id, prompt, options)?;
        let (run_id, node_id) = (run.text("id").unwrap_or_default(), node.text("id").unwrap_or_default());
        let (turn_id, finished) = {
            let state = ws.read();
            let turn = state.runs().iter().find(|turn| {
                turn.chat_id == chat_id
                    && turn.workflow_run_id.as_deref() == Some(run_id)
                    && turn.extra.get("workflowNodeId").and_then(Value::as_str) == Some(node_id)
            });
            match turn {
                Some(turn) => (turn.id.clone(), turn.finished.is_some_and(|finished| finished != 0)),
                None => return Err(failure("Could not start agent turn.")),
            }
        };
        let (done, mut receiver) = oneshot::channel();
        self.waiting.lock().insert(turn_id.clone(), Waiter { done, structured: None });
        // A turn that already finished (a scripted engine) goes on at once.
        if finished {
            self.on_turn_finished(chat_id, &turn_id);
        }
        let over = sent.finished();
        tokio::pin!(over);
        let mut watching = true;
        loop {
            tokio::select! {
                answer = &mut receiver => {
                    return match answer {
                        Ok(answer) => answer.map_err(Failure::from),
                        Err(_) => Err(failure("Agent step was stopped.")),
                    };
                }
                result = &mut over, if watching => {
                    watching = false;
                    if let Err(error) = result
                        && self.waiting.lock().remove(&turn_id).is_some() {
                            return Err(error.into());
                        }
                }
            }
        }
    }

    /// Runs a Model step: one question to a model, with no tools and, when the step declares fields, a JSON answer.
    async fn execute_model_node(self: &Arc<Self>, run_id: &str, node: &Value) -> Stepped {
        let ws = self.ws()?;
        let run = self.read_run(&ws, run_id).ok_or_else(|| failure("Workflow run not found."))?;
        let config = node.at("config");
        let reader = if external_run(&run) { Reader::Model } else { Reader::Person };
        let step_prompt = resolve_template(&template_text(config.at("prompt")), run.at("context"), false, reader)?;
        if js::trim(&step_prompt).is_empty() {
            return Err(failure("Model step prompt is empty."));
        }
        let prompt = frame_external_prompt(&step_prompt, &run);
        let fields = declared_fields(config);
        let key = output_key(config, "model_reply");
        let instruction = if fields.is_empty() {
            String::new()
        } else {
            let lines: Vec<String> = fields
                .iter()
                .map(|field| {
                    let kind = if bk_base::json::truthy(field.at("type")) { js::string(field.at("type")) } else { "string".to_owned() };
                    let choices = if has_choices(field) { format!(" (one of: {})", join(field.list("choices"), ", ")) } else { String::new() };
                    let description =
                        if bk_base::json::truthy(field.at("description")) { format!(" — {}", js::string(field.at("description"))) } else { String::new() };
                    format!("- \"{}\": {kind}{choices}{description}", js::string(field.at("name")))
                })
                .collect();
            format!("\n\nRespond ONLY with a valid JSON object (no markdown fences, no extra prose) matching these fields:\n{}", lines.join("\n"))
        };
        let model = config.at("model").clone();
        let mut text = self.run_one_shot_model(&format!("{prompt}{instruction}"), &model, run_id).await?;
        if fields.is_empty() {
            return Ok(Outcome::Done(Done { summary: Some(js::head(&text, 240).to_owned()), outputs: Some(json!({ key.as_str(): text })), ..Done::default() }));
        }
        let mut check = validate_structured_fields(extract_json_object(&Value::String(text.clone())).as_ref(), &fields);
        if let Checked::Problem(problem) = &check {
            text = self
                .run_one_shot_model(
                    &format!("{prompt}{instruction}\n\nYour previous reply was invalid ({problem}). Reply ONLY with a strict JSON object."),
                    &model,
                    run_id,
                )
                .await?;
            check = validate_structured_fields(extract_json_object(&Value::String(text.clone())).as_ref(), &fields);
            if let Checked::Problem(problem) = &check {
                return Err(failure(format!("Model step did not return valid JSON fields ({problem}).")));
            }
        }
        let Checked::Fields(cleaned) = check else { return Err(failure("Model step did not return valid JSON fields.")) };
        let mut outputs = Value::Object(cleaned.clone());
        let wanted = config.text("outputKey").unwrap_or_default();
        if is_valid_field_name(config.at("outputKey")) && !outputs.has(wanted) {
            outputs.put(wanted, text.clone());
        }
        Ok(Outcome::Done(Done { summary: Some(js::head(&js::stringify(&Value::Object(cleaned)), 240).to_owned()), outputs: Some(outputs), ..Done::default() }))
    }

    /// One question to a model in a session of its own, in the auxiliary lane, with no tools.
    pub(crate) async fn run_one_shot_model(self: &Arc<Self>, prompt: &str, requested: &Value, run_id: &str) -> Result<String> {
        let ws = self.ws()?;
        let cancel = CancellationToken::new();
        let this = self.clone();
        let (prompt, requested, run_id) = (prompt.to_owned(), requested.clone(), run_id.to_owned());
        let job_ws = ws.clone();
        ws.work
            .auxiliary(&cancel, async move {
                let stopped = this.read_run(&job_ws, &run_id).is_none_or(|run| run.text("status") != Some("running"));
                if stopped {
                    return Err(Error::new("The workflow run stopped."));
                }
                this.model_reply(&job_ws, &prompt, &requested).await
            })
            .await
    }

    async fn model_reply(&self, ws: &Arc<Workspace>, prompt: &str, requested: &Value) -> Result<String> {
        let choice = self.resolve_model_selection(ws, requested).await?;
        let Some(choice) = choice.filter(|choice| bk_base::json::truthy(choice.at("model"))) else {
            return Err(Error::new("No model configured for this Model step."));
        };
        let folder = ws.dir().join("files").join("workflows");
        std::fs::create_dir_all(&folder).map_err(|error| Error::system(error.to_string()))?;
        let reply = ws
            .engine()
            .ask(
                ws,
                Ask {
                    purpose: "wf-model",
                    model: choice,
                    instructions: MODEL_INSTRUCTIONS.to_owned(),
                    prompt: prompt.to_owned(),
                    folder: Some(folder),
                    timeout: Some(Duration::from_millis(120_000)),
                    cancel: CancellationToken::new(),
                    ..Ask::default()
                },
            )
            .await?;
        Ok(js::trim(&reply.text).to_owned())
    }

    /// Makes the model a step names (an id, `provider/id`, or a selection object) into the selection a session opens with.
    pub async fn resolve_model_selection(&self, ws: &Arc<Workspace>, requested: &Value) -> Result<Option<Value>> {
        let around = self.around();
        let (settings, fallback_model) = {
            let state = ws.read();
            let settings = state.settings().clone();
            let primary = state.bots().iter().find(|bot| bot.extra.get("primary").is_some_and(bk_base::json::truthy)).or_else(|| state.bots().first());
            let model = primary.and_then(|bot| bot.extra.get("model")).cloned().unwrap_or(Value::Null);
            (settings, model)
        };
        let first = |values: &[&Value]| values.iter().find(|value| bk_base::json::truthy(value)).map(|value| (*value).clone()).unwrap_or(Value::Null);
        let mut raw = first(&[requested, settings.at("routineModel"), &fallback_model, settings.at("model")]);
        // A Botkins Router choice runs on a pool model.
        if raw.at("provider").as_str() == Some("botkins-router") || matches!(raw.as_str(), Some("router" | "botkins-router/router")) {
            let choice = if raw.is_string() { json!({"provider": "botkins-router", "model": "router"}) } else { raw.clone() };
            raw = ws.router().resolve(&ws.read(), &choice, None).unwrap_or(Value::Null);
        }
        if !bk_base::json::truthy(&raw) {
            return Ok(None);
        }
        let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
        // Matched against real models only: "router" by name was settled above and is never handed to a provider.
        let entries: Vec<&Value> = catalog.iter().filter(|model| model.at("provider").as_str() != Some("botkins-router")).collect();
        let available: Vec<&Value> = entries.iter().copied().filter(|model| model.is_object() && model.at("available").as_bool() != Some(false)).collect();
        let pools: Vec<&Vec<&Value>> = if available.is_empty() { vec![&entries] } else { vec![&available, &entries] };
        let default_provider = around.models.default_provider().or_else(|| {
            [settings.at("routineModel").at("provider"), fallback_model.at("provider"), settings.at("model").at("provider")]
                .iter()
                .find(|value| !value.is_null())
                .map(|value| js::string(value))
        });
        let ctx = Selection { pools, default_provider, has_provider: &|id| around.models.has_provider(id) };
        let fallback = first(&[settings.at("routineModel"), &fallback_model, settings.at("model")]);
        let mut raw = raw;
        // A choice with no model falls back once to the settings' own.
        for _ in 0..3 {
            match ctx.pick(&raw) {
                Pick::Done(found) => return Ok(found),
                Pick::Fallback if bk_base::json::truthy(&fallback) && fallback != raw => raw = fallback.clone(),
                Pick::Fallback => return Ok(None),
            }
        }
        Ok(None)
    }
}

enum Pick {
    Done(Option<Value>),
    /// The choice names no model: the settings' choice is looked at instead.
    Fallback,
}

struct Selection<'a> {
    pools: Vec<&'a Vec<&'a Value>>,
    default_provider: Option<String>,
    has_provider: &'a dyn Fn(&str) -> bool,
}

impl Selection<'_> {
    fn pick_by_id(&self, pool: &[&Value], id: &str) -> Option<Value> {
        let matches: Vec<&&Value> = pool.iter().filter(|model| model.at("id").as_str().is_some_and(|found| found.to_lowercase() == id)).collect();
        if matches.is_empty() {
            return None;
        }
        if let Some(provider) = &self.default_provider
            && let Some(preferred) = matches.iter().find(|model| model.at("provider").as_str() == Some(provider.as_str()))
        {
            return Some((***preferred).clone());
        }
        Some((**matches[0]).clone())
    }

    fn selection(model: &Value, extra: &Map) -> Value {
        let mut out = Map::new();
        out.put("model", model.at("id").clone());
        for key in ["provider", "source"] {
            if bk_base::json::truthy(model.at(key)) {
                out.put(key, model.at(key).clone());
            }
        }
        for key in ["reasoningEffort", "fastMode"] {
            if let Some(value) = extra.get(key) {
                out.put(key, value.clone());
            }
        }
        Value::Object(out)
    }

    fn pick(&self, raw: &Value) -> Pick {
        if raw.is_object() || raw.is_array() {
            let model_id = raw.at("model").as_str().map(js::trim).unwrap_or_default().to_owned();
            if model_id.is_empty() {
                return Pick::Fallback;
            }
            let provider = raw.at("provider").as_str().map(js::trim).unwrap_or_default().to_owned();
            let mut extra = Map::new();
            for key in ["reasoningEffort", "fastMode"] {
                if bk_base::json::truthy(raw.at(key)) {
                    extra.insert(key.to_owned(), raw.at(key).clone());
                }
            }
            let lower = model_id.to_lowercase();
            if !provider.is_empty() {
                for pool in &self.pools {
                    let hit = pool.iter().find(|model| {
                        model.at("provider").as_str() == Some(provider.as_str())
                            && model.at("id").as_str().is_some_and(|id| id.to_lowercase() == lower)
                            && (!raw.truthy("source") || model.at("source") == raw.at("source"))
                    });
                    if let Some(hit) = hit {
                        return Pick::Done(Some(Self::selection(hit, &extra)));
                    }
                }
                let mut out = Map::new();
                out.put("model", model_id);
                out.put("provider", provider);
                if raw.truthy("source") {
                    out.put("source", raw.at("source").clone());
                }
                for (key, value) in extra {
                    out.put(&key, value);
                }
                return Pick::Done(Some(Value::Object(out)));
            }
            for pool in &self.pools {
                if let Some(hit) = self.pick_by_id(pool, &lower) {
                    return Pick::Done(Some(Self::selection(&hit, &extra)));
                }
            }
            let mut out = Map::new();
            out.put("model", model_id);
            if raw.truthy("source") {
                out.put("source", raw.at("source").clone());
            }
            for (key, value) in extra {
                out.put(&key, value);
            }
            return Pick::Done(Some(Value::Object(out)));
        }
        let Some(text) = raw.as_str() else { return Pick::Done(None) };
        let trimmed = js::trim(text);
        if trimmed.is_empty() {
            return Pick::Fallback;
        }
        let lower = trimmed.to_lowercase();
        let extra = Map::new();
        for pool in &self.pools {
            let by = |key: &str| {
                pool.iter().find(|model| {
                    bk_base::json::truthy(model.at(key)) && format!("{}/{}", js::string(model.at(key)), js::string(model.at("id"))).to_lowercase() == lower
                })
            };
            let hit = by("provider")
                .map(|model| (*model).clone())
                .or_else(|| by("source").map(|model| (*model).clone()))
                .or_else(|| self.pick_by_id(pool, &lower))
                .or_else(|| pool.iter().find(|model| model.at("name").as_str().is_some_and(|name| name.to_lowercase() == lower)).map(|model| (*model).clone()));
            if let Some(hit) = hit {
                return Pick::Done(Some(Self::selection(&hit, &extra)));
            }
        }
        let units: Vec<u16> = trimmed.encode_utf16().collect();
        if let Some(slash) = units.iter().position(|unit| *unit == b'/' as u16).filter(|slash| *slash > 0 && *slash < units.len() - 1) {
            let (prefix, rest) = (String::from_utf16_lossy(&units[..slash]), String::from_utf16_lossy(&units[slash + 1..]));
            if (self.has_provider)(&prefix) {
                return Pick::Done(Some(json!({"provider": prefix, "model": rest})));
            }
        }
        Pick::Done(Some(json!({"model": trimmed})))
    }
}

/// A model question that a step in another crate may ask: the same one-shot session, bound to a run.
pub(crate) fn model_asker(workflows: &Arc<Workflows>, model: Value, run_id: String) -> crate::collab::AskModel {
    let workflows = workflows.clone();
    Arc::new(move |prompt: String| -> BoxFuture<Result<String>> {
        let (workflows, model, run_id) = (workflows.clone(), model.clone(), run_id.clone());
        Box::pin(async move { workflows.run_one_shot_model(&prompt, &model, &run_id).await })
    })
}
