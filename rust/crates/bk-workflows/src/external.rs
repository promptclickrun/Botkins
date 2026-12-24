//! Agent steps that an outside agent does, and what keeps them going: the dispatch, the replies, the grants that are checked
//! again, and the recovery after a restart.
//!
//! Follows `executeExternalAgentNode`, `recoverExternal`, `recheckExternalAccess`, `syncExternalWorkflowStep` and
//! `failExternalWorkflowStep` of desktop/desktop/workflows.mjs. The inbox itself is behind `collab::ExternalWork`.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Value, js, json, now_ms};
use bk_core::Workspace;
use bk_state::Docs;

use crate::{
    collab::{
        MAX_EXTERNAL_HOPS, Outgoing, RelayRequest, advance_lineage, external_by_ref, format_external_prompt, is_terminal_external_state, normalize_lineage,
        strip_leading_mention,
    },
    credentials::clean_workflow_credentials,
    engine::Workflows,
    exec::{Outcome, Stepped},
    fields::is_valid_field_name,
    structured::{Checked, declared_fields, extract_json_object, join, output_key, scrub_value, validate_structured_fields},
};

/// How often the steps at outside agents are looked at while any is open.
const RECOVERY_EVERY: Duration = Duration::from_secs(5);

fn failure(message: impl Into<String>) -> crate::collab::Failure {
    crate::collab::Failure { message: message.into(), code: None, uncertain: None }
}

fn attempt_id() -> String {
    js::head(&bk_base::uuid(), 12).to_owned()
}

impl Workflows {
    /// Sends an Agent step to an outside agent, over its scoped inbox. The step then waits, durably.
    pub(crate) async fn execute_external_agent_node(
        self: &Arc<Self>,
        workflow: &Value,
        run_id: &str,
        node: &Value,
        step_prompt: &str,
        base_prompt: &str,
    ) -> Stepped {
        let ws = self.ws()?;
        let around = self.around();
        let config = node.at("config");
        let label = js::string(node.at("label"));
        if !clean_workflow_credentials(config.at("credentials")).is_empty() || config.at("allowExternalCredentials").as_bool() == Some(true) {
            return Err(failure(format!("Step \"{label}\" runs on an external agent and cannot attach saved credentials.")));
        }
        let run = self.read_run(&ws, run_id).ok_or_else(|| failure("Workflow run not found."))?;
        let lineage = normalize_lineage(run.at("lineage"));
        if lineage.at("depth").as_u64().unwrap_or(0) as usize >= MAX_EXTERNAL_HOPS {
            return Err(failure("Stopped workflow step: maximum external agent handoff depth reached."));
        }
        let principal_id = config.at("actor").text("id").unwrap_or_default().to_owned();
        let explicit = if config.truthy("botId") || config.truthy("botName") { Some(self.resolve_bot_for_node(&ws, node)?.id) } else { None };
        let project_id = workflow.text("projectId").filter(|id| !id.is_empty()).map(str::to_owned);
        let preferred: Vec<String> = project_id
            .as_deref()
            .and_then(|id| {
                ws.read().doc(Docs::Projects, id).and_then(|project| project.at("coordinator").text("botId").filter(|bot| !bot.is_empty()).map(str::to_owned))
            })
            .into_iter()
            .collect();
        let workflow_id = workflow.text("id").unwrap_or_default().to_owned();
        let access = around
            .external
            .resolve_relay(
                &ws,
                &RelayRequest {
                    principal_id: principal_id.clone(),
                    explicit_bot_id: explicit,
                    preferred_bot_ids: preferred,
                    project_id: project_id.clone(),
                    workflow_id: workflow_id.clone(),
                },
            )
            .map_err(failure)?;
        let node_id = node.text("id").unwrap_or_default();
        let started = run.at("steps").at(node_id).at("startedAt").clone();
        let bot = crate::exec::BotRef { id: access.bot_id.clone(), name: access.bot_name.clone() };
        let gate = self.gate_agent_step(workflow, run_id, node, &bot, step_prompt).await;
        if !self.step_is_live(&ws, run_id, node_id, &started) {
            return Ok(Outcome::Done(crate::exec::Done::default()));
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
        // The grants are looked at again after the gate waited, before anything is sent.
        let access = around.external.check_access(&ws, &principal_id, &bot.id, project_id.as_deref(), &workflow_id).map_err(failure)?;
        let fields = declared_fields(config);
        let key = output_key(config, "agent_reply");
        let name = workflow.text("name").unwrap_or_default();
        let schema_note = if fields.is_empty() {
            format!("\n\nReply starting with @{} with your result for workflow \"{name}\" (step \"{label}\").", bot.name)
        } else {
            let lines: Vec<String> = fields
                .iter()
                .map(|field| {
                    let kind = if bk_base::json::truthy(field.at("type")) { js::string(field.at("type")) } else { "string".to_owned() };
                    let choices = match field.at("choices") {
                        Value::Array(items) if !items.is_empty() => format!(", choices: {}", join(items, " | ")),
                        _ => String::new(),
                    };
                    let description =
                        if bk_base::json::truthy(field.at("description")) { format!(": {}", js::string(field.at("description"))) } else { String::new() };
                    format!("- {} ({kind}{choices}){description}", js::string(field.at("name")))
                })
                .collect();
            format!(
                "\n\n[Workflow structured output]\nReply starting with @{} followed by a single JSON object containing these fields:\n{}",
                bot.name,
                lines.join("\n")
            )
        };
        let prompt = format_external_prompt(&access.principal_name, &format!("{base_prompt}{schema_note}"));
        let chat_id = around.external.ensure_chat(&ws, &bot.id, &format!("Workflow · {}", js::head(name, 60)), project_id.as_deref(), &workflow_id)?;
        let attempt = attempt_id();
        let turn_id = format!("ext-wf:{run_id}:{node_id}:{attempt}");
        let receipt = around.external.send(
            &ws,
            Outgoing {
                principal_id: principal_id.clone(),
                bot_id: bot.id.clone(),
                chat_id: chat_id.clone(),
                turn_id: turn_id.clone(),
                text: prompt.clone(),
                idempotency_key: format!("wf:{run_id}:{node_id}:1:{attempt}"),
                ..Outgoing::default()
            },
        )?;
        let dispatch = json!({
            "principalId": principal_id,
            "botId": bot.id,
            "requestId": receipt.request_id,
            "conversationId": receipt.conversation_id,
            "threadId": receipt.thread_id,
            "chatId": chat_id,
            "turnId": turn_id,
            "attempt": 1,
            "outputKey": key,
            "outputFields": fields,
            "startedAt": now_ms(),
            "lastEventId": null,
            "lastReplyText": "",
            "settled": false,
            "settledEventId": null,
            "settledRequestIds": [],
        });
        let next = advance_lineage(run.at("lineage"), Some(&workflow_id), None, Some(&external_by_ref(&principal_id)));
        self.edit_run(&ws, run_id, |run| {
            if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)) {
                step.put("externalDispatch", dispatch);
            }
            run.put("lineage", next);
        });
        around.external.append_message(
            &ws,
            &chat_id,
            json!({"role": "user", "text": prompt, "meta": {"workflowRunId": run_id, "workflowNodeId": node_id, "externalRequestId": receipt.request_id}}),
        );
        self.ensure_external_watchers();
        Ok(Outcome::WaitingExternal {
            summary: Some(format!("Waiting for {}…", access.principal_name)),
            chat_id: Some(chat_id),
            attribution: Some(access.attribution),
        })
    }

    /// Whether any run has a step that went to an outside agent.
    pub fn has_external_runs(&self) -> bool {
        let Ok(ws) = self.ws() else { return false };
        let state = ws.read();
        state
            .docs(Docs::WorkflowRuns)
            .iter()
            .any(|run| run.at("steps").as_object().is_some_and(|steps| steps.values().any(|step| bk_base::json::truthy(step.at("externalDispatch")))))
    }

    /// Whether a running run waits for an outside agent's answer.
    fn has_open_external(&self) -> bool {
        let Ok(ws) = self.ws() else { return false };
        let state = ws.read();
        state.docs(Docs::WorkflowRuns).iter().any(|run| {
            run.text("status") == Some("running")
                && run
                    .at("steps")
                    .as_object()
                    .is_some_and(|steps| steps.values().any(|step| step.at("externalDispatch").is_object() && !step.at("externalDispatch").truthy("settled")))
        })
    }

    /// Listens for what the Inbox changes from now on, and looks at the steps at outside agents from time to time while
    /// any is open, and not at all when none is.
    pub(crate) fn ensure_external_watchers(self: &Arc<Self>) {
        let Ok(ws) = self.ws() else { return };
        if !self.around().external.enabled() || ws.closing().is_cancelled() {
            return;
        }
        let mut timers = self.timers.lock();
        if timers.watch.is_none() {
            let (this, runtime) = (Arc::downgrade(self), tokio::runtime::Handle::current());
            timers.watch = self.around().external.watch(Arc::new(move |access| {
                let this = this.clone();
                // Told from inside the Inbox's own work: looked at once that is done.
                runtime.spawn(async move {
                    let Some(this) = this.upgrade() else { return };
                    if !access {
                        return this.recover_external();
                    }
                    // A look under way began before the change: what was taken away is asked again after it.
                    while !this.recheck_external_access() {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                });
            }));
        }
        if timers.external.as_ref().is_some_and(|handle| !handle.is_finished()) {
            return;
        }
        let this = Arc::downgrade(self);
        timers.external = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(RECOVERY_EVERY).await;
                let Some(this) = this.upgrade() else { return };
                this.recover_external();
                if !this.has_open_external() {
                    return;
                }
            }
        }));
    }

    /// Fails a step that an outside agent had, and the run with it.
    pub(crate) fn fail_external_workflow_step(&self, run_id: &str, node_id: &str, reason: &str) {
        let Ok(ws) = self.ws() else { return };
        let around = self.around();
        let reason = if reason.is_empty() { "External agent step failed." } else { reason };
        let message = around.secrets.scrub_recent(reason);
        let ended = self.edit_run(&ws, run_id, |run| {
            let now = now_ms();
            let label = {
                let step = run.at("steps").at(node_id);
                if bk_base::json::truthy(step.at("label")) { js::string(step.at("label")) } else { node_id.to_owned() }
            };
            let step = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id))?;
            if step.at("externalDispatch").is_object() {
                step.put_in("externalDispatch", "settled", true);
            }
            step.put("status", "failed");
            step.put("finishedAt", now);
            step.put("error", message.clone());
            run.put("status", "failed");
            run.put("error", format!("{label}: {message}"));
            run.put("finishedAt", now);
            Some(run.clone())
        });
        if let Some(Some(ended)) = ended {
            around.github.run_settled(&ws, &ended);
        }
    }

    /// Fails the running steps at outside agents whose live grants went away, and cancels their work. `false` when a
    /// look at those steps is under way, so this one has yet to happen.
    pub fn recheck_external_access(self: &Arc<Self>) -> bool {
        let Ok(ws) = self.ws() else { return true };
        let around = self.around();
        if ws.closing().is_cancelled() || !around.external.enabled() {
            return true;
        }
        if !self.looking.try_begin() {
            return false;
        }
        let runs: Vec<Value> = ws.read().docs(Docs::WorkflowRuns).iter().filter(|run| run.text("status") == Some("running")).cloned().collect();
        for run in runs {
            let workflow = self.read_workflow(&ws, run.text("workflowId").unwrap_or_default());
            let project = workflow.as_ref().and_then(|workflow| workflow.text("projectId")).filter(|id| !id.is_empty()).map(str::to_owned);
            for (node_id, step) in run.at("steps").as_object().into_iter().flatten() {
                let dispatch = step.at("externalDispatch");
                if !dispatch.is_object() || dispatch.truthy("settled") || step.text("status") != Some("running") {
                    continue;
                }
                let checked = around.external.check_access(
                    &ws,
                    dispatch.text("principalId").unwrap_or_default(),
                    dispatch.text("botId").unwrap_or_default(),
                    project.as_deref(),
                    run.text("workflowId").unwrap_or_default(),
                );
                if let Err(reason) = checked {
                    around.external.cancel(&ws, dispatch);
                    self.fail_external_workflow_step(run.text("id").unwrap_or_default(), node_id, &format!("External agent access revoked: {reason}"));
                    break;
                }
            }
        }
        while self.looking.again() {
            self.look_at_external(&ws);
        }
        true
    }

    /// Recovers and reconciles every step at an outside agent from what the inbox kept.
    pub fn recover_external(self: &Arc<Self>) {
        let Ok(ws) = self.ws() else { return };
        if ws.closing().is_cancelled() || !self.around().external.enabled() || !self.has_external_runs() || !self.looking.begin() {
            return;
        }
        loop {
            self.look_at_external(&ws);
            if !self.looking.again() {
                break;
            }
        }
        if self.has_open_external() {
            self.ensure_external_watchers();
        }
    }

    fn look_at_external(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let around = self.around();
        let mut settled: Vec<String> = Vec::new();
        let mut open: Vec<(String, String)> = Vec::new();
        {
            let state = ws.read();
            for run in state.docs(Docs::WorkflowRuns) {
                for (node_id, step) in run.at("steps").as_object().into_iter().flatten() {
                    let dispatch = step.at("externalDispatch");
                    if !dispatch.is_object() {
                        continue;
                    }
                    if dispatch.truthy("settled") {
                        if let Some(id) = dispatch.text("requestId").filter(|id| !id.is_empty())
                            && !settled.iter().any(|known| known == id)
                        {
                            settled.push(id.to_owned());
                        }
                    } else {
                        open.push((run.text("id").unwrap_or_default().to_owned(), node_id.clone()));
                    }
                    for previous in dispatch.list("settledRequestIds") {
                        if let Some(id) = previous.as_str().filter(|id| !id.is_empty())
                            && !settled.iter().any(|known| known == id)
                        {
                            settled.push(id.to_owned());
                        }
                    }
                }
            }
        }
        if !settled.is_empty() {
            around.external.ack_settled(ws, &settled);
        }
        for (run_id, node_id) in &open {
            self.sync_external_workflow_step(run_id, node_id);
        }
    }

    /// Takes in what an outside agent said about one step, and ends or goes on with the step.
    fn sync_external_workflow_step(self: &Arc<Self>, run_id: &str, node_id: &str) {
        let Ok(ws) = self.ws() else { return };
        let around = self.around();
        let Some(run) = self.read_run(&ws, run_id) else { return };
        let step = run.at("steps").at(node_id).clone();
        let mut dispatch = step.at("externalDispatch").clone();
        if !dispatch.is_object() || dispatch.truthy("settled") {
            return;
        }
        if run.text("status") != Some("running") || step.text("status") != Some("running") {
            around.external.cancel(&ws, &dispatch);
            self.edit_step(&ws, run_id, node_id, |step| step.put_in("externalDispatch", "settled", true));
            return;
        }
        let Some(workflow) = self.read_workflow(&ws, run.text("workflowId").unwrap_or_default()) else {
            around.external.cancel(&ws, &dispatch);
            self.fail_external_workflow_step(run_id, node_id, "Workflow was deleted.");
            return;
        };
        let updates = around.external.collect_updates(&ws, &dispatch);
        // Every live grant is looked at before any reply is taken in.
        let project = workflow.text("projectId").filter(|id| !id.is_empty());
        let checked = around.external.check_access(
            &ws,
            dispatch.text("principalId").unwrap_or_default(),
            dispatch.text("botId").unwrap_or_default(),
            project,
            workflow.text("id").unwrap_or_default(),
        );
        let access = match (&updates.revoked_error, checked) {
            (None, Ok(access)) => access,
            (revoked, checked) => {
                let reason = match (&checked, revoked) {
                    (Ok(_), Some(error)) => error.clone(),
                    (Err(reason), _) => reason.clone(),
                    (Ok(_), None) => String::new(),
                };
                around.external.cancel(&ws, &dispatch);
                self.fail_external_workflow_step(run_id, node_id, &format!("External agent access revoked: {reason}"));
                around.external.ack_pending(&ws, &updates.pending_items);
                return;
            }
        };
        if updates.events.is_empty() {
            return;
        }
        let scrub = |text: &str| around.secrets.scrub_recent(&around.secrets.scrub_output(text));
        let message = |role: &str, text: &str, event: &Value, request_id: &Value| {
            let mut meta = json!({"workflowRunId": run_id, "workflowNodeId": node_id, "externalRequestId": request_id});
            if role == "assistant" {
                meta.put("externalEventId", event.at("eventId").clone());
            }
            let mut message = json!({"role": role, "text": text});
            if role == "assistant" {
                message.put("from", access.attribution.clone());
            }
            message.put("meta", meta);
            message
        };
        let chat_id = dispatch.text("chatId").unwrap_or_default().to_owned();
        let mut dirty = false;
        let mut summary: Option<String> = None;
        let mut terminal: Option<(Value, String)> = None;
        for event in &updates.events {
            if !bk_base::json::truthy(event) || (bk_base::json::truthy(event.at("eventId")) && event.at("eventId") == dispatch.at("lastEventId")) {
                continue;
            }
            if event.at("sender").text("kind") == Some("external") && event.at("sender").at("id") != dispatch.at("principalId") {
                continue;
            }
            if !event.at("eventId").is_null() {
                dispatch.put("lastEventId", event.at("eventId").clone());
            }
            dirty = true;
            let text = event.at("message").at("text");
            let raw = if bk_base::json::truthy(text) { strip_leading_mention(&scrub(&js::string(text)), &access.bot_name) } else { String::new() };
            if event.text("type") == Some("progress") && !raw.is_empty() {
                summary = Some(js::head(&raw, 240).to_owned());
            } else if event.text("type") == Some("reply") && !raw.is_empty() {
                dispatch.put("lastReplyText", raw.clone());
                around.external.append_message(&ws, &chat_id, message("assistant", &raw, event, dispatch.at("requestId")));
            }
            if is_terminal_external_state(event.text("state").unwrap_or_default()) {
                terminal = Some((event.clone(), raw));
                break;
            }
        }
        let keep = |dispatch: &Value, summary: &Option<String>| {
            self.edit_step(&ws, run_id, node_id, |step| {
                step.put("externalDispatch", dispatch.clone());
                if let Some(summary) = summary {
                    step.put("summary", summary.clone());
                }
            });
        };
        let Some((event, text)) = terminal else {
            if dirty {
                keep(&dispatch, &summary);
            }
            around.external.ack_pending(&ws, &updates.pending_items);
            return;
        };
        if dirty {
            keep(&dispatch, &summary);
        }
        let last_reply = if dispatch.truthy("lastReplyText") { js::string(dispatch.at("lastReplyText")) } else { String::new() };
        let final_reply = if text.is_empty() { last_reply } else { text.clone() };
        if !text.is_empty() {
            around.external.append_message(&ws, &chat_id, message("assistant", &text, &event, dispatch.at("requestId")));
        }
        let settle = |dispatch: &mut Value| {
            dispatch.put("settled", true);
            dispatch.put("settledEventId", event.at("eventId").clone());
        };
        let state = event.text("state").unwrap_or_default();
        if state != "completed" {
            settle(&mut dispatch);
            keep(&dispatch, &None);
            let reason = if final_reply.is_empty() { format!("External agent {} {state} this step.", access.principal_name) } else { final_reply };
            self.fail_external_workflow_step(run_id, node_id, &reason);
            around.external.ack_pending(&ws, &updates.pending_items);
            return;
        }
        let fields: Vec<Value> = dispatch.list("outputFields").to_vec();
        let key_valid = is_valid_field_name(dispatch.at("outputKey"));
        let key = if key_valid { dispatch.text("outputKey").unwrap_or_default().to_owned() } else { "agent_reply".to_owned() };
        let (outputs, summary) = if fields.is_empty() {
            (json!({ key.as_str(): final_reply }), js::head(&final_reply, 240).to_owned())
        } else {
            let check = validate_structured_fields(extract_json_object(&Value::String(final_reply.clone())).as_ref(), &fields);
            let cleaned = match check {
                Checked::Fields(cleaned) => cleaned,
                Checked::Problem(problem) => {
                    if dispatch.at("attempt").as_i64().unwrap_or(1) < 2 {
                        // One more round in the same thread, with the grants looked at just now.
                        let names = fields.iter().map(|field| js::string(field.at("name"))).collect::<Vec<_>>().join(", ");
                        let correction = format_external_prompt(
                            &access.principal_name,
                            &format!(
                                "Your previous response did not provide valid structured workflow fields ({problem}). Reply starting with @{} followed ONLY by a valid JSON object containing: {names}.",
                                access.bot_name
                            ),
                        );
                        let previous = dispatch.at("requestId").clone();
                        let sent = around.external.send(
                            &ws,
                            Outgoing {
                                principal_id: dispatch.text("principalId").unwrap_or_default().to_owned(),
                                bot_id: dispatch.text("botId").unwrap_or_default().to_owned(),
                                chat_id: chat_id.clone(),
                                turn_id: dispatch.text("turnId").unwrap_or_default().to_owned(),
                                text: correction.clone(),
                                idempotency_key: format!("wf:{run_id}:{node_id}:2:{}", attempt_id()),
                                conversation_id: Some(dispatch.at("conversationId").clone()),
                                thread_id: Some(dispatch.at("threadId").clone()),
                            },
                        );
                        match sent {
                            Ok(receipt) => {
                                let mut settled = dispatch.list("settledRequestIds").to_vec();
                                settled.push(previous);
                                dispatch.put("settledRequestIds", Value::Array(settled));
                                dispatch.put("requestId", receipt.request_id.clone());
                                dispatch.put("attempt", 2);
                                dispatch.put("lastEventId", Value::Null);
                                dispatch.put("lastReplyText", "");
                                keep(&dispatch, &Some(format!("Requested structured output retry from {}…", access.principal_name)));
                                around.external.append_message(&ws, &chat_id, message("user", &correction, &event, &Value::String(receipt.request_id)));
                            }
                            Err(error) => {
                                settle(&mut dispatch);
                                keep(&dispatch, &None);
                                let reason = if error.message().is_empty() {
                                    format!("External step did not return valid output fields ({problem}).")
                                } else {
                                    error.message().to_owned()
                                };
                                self.fail_external_workflow_step(run_id, node_id, &reason);
                            }
                        }
                        around.external.ack_pending(&ws, &updates.pending_items);
                        return;
                    }
                    settle(&mut dispatch);
                    keep(&dispatch, &None);
                    self.fail_external_workflow_step(run_id, node_id, &format!("External agent step did not return valid output fields ({problem})."));
                    around.external.ack_pending(&ws, &updates.pending_items);
                    return;
                }
            };
            let mut outputs = scrub_value(&Value::Object(cleaned), &scrub);
            if key_valid && !outputs.has(&key) {
                outputs.put(&key, final_reply.clone());
            }
            let shown = js::head(&scrub(&js::stringify(&outputs)), 240).to_owned();
            (outputs, shown)
        };
        settle(&mut dispatch);
        self.edit_run(&ws, run_id, |run| {
            if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)) {
                step.put("externalDispatch", dispatch.clone());
                step.put("status", "completed");
                step.put("finishedAt", now_ms());
                step.put("summary", summary.clone());
                step.put("outputs", outputs.clone());
                step.put("attribution", access.attribution.clone());
                step.put("chatId", chat_id.clone());
            }
            if let Some(context) = run.get_mut("context") {
                for (name, value) in outputs.as_object().into_iter().flatten() {
                    context.put(name, value.clone());
                }
            }
            run.put("hasExternalInput", true);
        });
        around.external.ack_pending(&ws, &updates.pending_items);
        self.launch_execution(run_id, false);
    }
}

/// Puts a value into an object field of a value.
trait PutIn {
    fn put_in(&mut self, key: &str, field: &str, value: impl Into<Value>);
}

impl PutIn for Value {
    fn put_in(&mut self, key: &str, field: &str, value: impl Into<Value>) {
        if let Some(inner) = self.get_mut(key) {
            inner.put(field, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Weak,
        atomic::{AtomicUsize, Ordering},
    };

    use bk_base::Result;
    use bk_core::{Headless, Opening};
    use parking_lot::Mutex;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::collab::{ExternalAccess, ExternalWork, Updates};

    /// An agent that is heard from while its step is being looked at: the Inbox says so in the middle of the first look, and
    /// only the second one finds the reply.
    #[derive(Default)]
    struct Midway {
        workflows: Mutex<Weak<Workflows>>,
        looks: AtomicUsize,
    }

    impl ExternalWork for Midway {
        fn enabled(&self) -> bool {
            true
        }

        fn check_access(&self, _: &Arc<Workspace>, _: &str, _: &str, _: Option<&str>, _: &str) -> std::result::Result<ExternalAccess, String> {
            Ok(ExternalAccess { bot_id: "pip".into(), bot_name: "Pip".into(), principal_name: "Scout".into(), attribution: Value::Null })
        }

        fn collect_updates(&self, _: &Arc<Workspace>, _: &Value) -> Updates {
            if self.looks.fetch_add(1, Ordering::SeqCst) > 0 {
                let event = json!({"eventId": "e1", "type": "reply", "state": "failed", "message": {"text": "I can't."}});
                return Updates { events: vec![event], ..Updates::default() };
            }
            let workflows = self.workflows.lock().upgrade().expect("the workflows");
            std::thread::scope(|scope| scope.spawn(|| workflows.recover_external()).join()).expect("the Inbox was heard");
            Updates::default()
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_reply_that_comes_during_a_look_is_taken_in_by_one_more() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })?;
        let workflows = Workflows::new(&ws);
        let agent = Arc::new(Midway::default());
        *agent.workflows.lock() = Arc::downgrade(&workflows);
        workflows.around.write().external = agent.clone();
        {
            let mut state = ws.write();
            state.docs_mut(Docs::Workflows).push(json!({"id": "w1", "name": "Totals", "nodes": [{"id": "ask", "kind": "agent"}], "edges": []}));
            let dispatch = json!({"principalId": "a1", "botId": "pip", "requestId": "r1", "chatId": "c1", "settled": false});
            let steps = json!({"ask": {"nodeId": "ask", "kind": "agent", "label": "Ask Scout", "status": "running", "externalDispatch": dispatch}});
            state.docs_mut(Docs::WorkflowRuns).push(json!({"id": "run1", "workflowId": "w1", "status": "running", "steps": steps}));
        }
        workflows.recover_external();
        let run = workflows.read_run(&ws, "run1").expect("the run");
        assert_eq!(run.text("status"), Some("failed"), "{run}");
        assert_eq!(agent.looks.load(Ordering::SeqCst), 2);
        Ok(())
    }
}
