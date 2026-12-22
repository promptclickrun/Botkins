//! Workflows: saving them, starting runs, and answering what starts them.
//!
//! Follows the `Workflows` class of desktop/desktop/workflows.mjs: its lists, create and update,
//! webhook secrets, pause and resume, the local webhook route, the triggers (schedule, task, routine,
//! chat, geofence, channel), and the run's life cycle (start, retry, answer an approval, cancel).
//! What a run does step by step is in `exec.rs`.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    task::{Context, Wake, Waker},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Event, Workspace};
use bk_state::{Doc, Docs, State};
use parking_lot::{Mutex, RwLock};
use tokio::{sync::oneshot, task::JoinHandle};

/// How many times a run that only gives way for a turn is looked at before it is handed to a task.
const MICROTURNS: usize = 512;

/// Gives way for one turn and goes on: it wakes itself, which a run that is looked at in `launch_execution` sees.
pub(crate) fn give_way() -> impl std::future::Future<Output = ()> {
    let mut gave = false;
    std::future::poll_fn(move |cx| {
        if gave {
            return std::task::Poll::Ready(());
        }
        gave = true;
        cx.waker().wake_by_ref();
        std::task::Poll::Pending
    })
}

/// A waker that says it was woken: a step that yields wakes itself, one that waits for something doesn't.
struct SelfWake(AtomicBool);

impl Wake for SelfWake {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::SeqCst);
    }
    fn wake_by_ref(self: &Arc<Self>) {
        self.0.store(true, Ordering::SeqCst);
    }
}

use crate::{
    collab::{Around, advance_lineage, check_workflow_trigger_cycle, external_by_ref, normalize_lineage},
    credentials::require_credential_approval,
    fields::{WEBHOOK_AUTH_MODES, is_valid_field_name, lookup_field},
    graph::{Cx, PreparedCreate, PreparedUpdate, next_updated_at, prepare_create, prepare_update, sanitize_workflow},
    parts::format_local_parts,
    port::{export_workflow, parse_imported_workflow},
    webhook,
};

/// The most runs that are kept.
pub const MAX_RUNS: usize = 200;
/// The statuses of a run that is not over.
pub const ACTIVE: [&str; 2] = ["running", "waiting_approval"];

/// How a workflow is saved.
#[derive(Clone, Debug)]
pub struct Save {
    /// Reject missing, ambiguous and partial `{{field}}` references (the bot tools do).
    pub strict_fields: bool,
    /// Who changes it: "owner", "member", "bot" or "import". Only the owner may name a vault entry, attach credentials or send to channels.
    pub by: String,
    /// The key of the credential change the owner approved, for a bot's change.
    pub approved: Option<String>,
}

impl Default for Save {
    fn default() -> Self {
        Self { strict_fields: false, by: "owner".into(), approved: None }
    }
}

impl Save {
    pub fn by(by: &str) -> Self {
        Self { by: by.into(), ..Self::default() }
    }
}

/// What a manual run is given.
#[derive(Clone, Debug, Default)]
pub struct Manual {
    pub trigger_node_id: Option<String>,
    pub inputs: Value,
    /// Who started it, as the run shows: "person" when nothing is said.
    pub triggered_by: Option<Value>,
}

impl Manual {
    /// From the options object of the call: `{ triggerNodeId, inputs, triggeredBy }`.
    pub fn from_options(options: &Value) -> Self {
        Self {
            trigger_node_id: options.text("triggerNodeId").filter(|id| !id.is_empty()).map(str::to_owned),
            inputs: options.at("inputs").clone(),
            triggered_by: options.get("triggeredBy").cloned(),
        }
    }
}

/// How a run starts.
#[derive(Clone, Debug, Default)]
pub struct Start {
    pub manual: bool,
    pub replay: bool,
    /// The member that started it.
    pub team_member: Option<String>,
    pub lineage: Option<Value>,
    pub has_external_input: bool,
}

/// A request to the local webhook route.
#[derive(Clone, Debug, Default)]
pub struct WebhookRequest {
    /// The method, as it came (`POST`).
    pub method: Option<String>,
    /// Header names to values. A list of values stands for its first.
    pub headers: Value,
    pub raw_body: Vec<u8>,
    pub now: Option<i64>,
}

/// What the local webhook route answers.
#[derive(Clone, Debug)]
pub struct WebhookResponse {
    pub status: u16,
    pub body: Value,
}

fn reply(status: u16, body: Value) -> WebhookResponse {
    WebhookResponse { status, body }
}

/// What a turn that a step waits for gave.
#[derive(Clone, Debug)]
pub struct TurnDone {
    pub reply: String,
    pub structured: Option<Value>,
    pub chat_id: String,
    pub run_id: String,
}

/// A step that waits for the turn it started.
pub(crate) struct Waiter {
    pub done: oneshot::Sender<std::result::Result<TurnDone, Error>>,
    pub structured: Option<Value>,
}

/// The workflows of a workspace.
pub struct Workflows {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) me: Weak<Workflows>,
    pub(crate) around: RwLock<Around>,
    /// Turn run id → the step that waits for it.
    pub(crate) waiting: Mutex<HashMap<String, Waiter>>,
    /// The runs that are being executed.
    pub(crate) executing: Mutex<HashSet<String>>,
    /// The look at outside agents' steps that is under way.
    pub(crate) looking: Look,
    /// The timer of the soonest schedule, and the one that looks at outside agents' steps while any is open.
    pub(crate) timers: Mutex<Timers>,
}

/// One look at a time, and one more after it when it was asked for meanwhile: what happened during a look may have come too
/// late for it.
#[derive(Default)]
pub(crate) struct Look(AtomicU8);

impl Look {
    /// Whether whoever asks looks now. Otherwise the look under way is done once more.
    pub fn begin(&self) -> bool {
        self.0.fetch_update(Ordering::AcqRel, Ordering::Acquire, |now| Some(if now == 0 { 1 } else { 2 })) == Ok(0)
    }

    /// The same, without asking for one more.
    pub fn try_begin(&self) -> bool {
        self.0.compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }

    /// Ends a look. Whether another was asked for: it is then for whoever ended this one, and still under way.
    pub fn again(&self) -> bool {
        self.0.fetch_sub(1, Ordering::AcqRel) == 2
    }
}

#[derive(Default)]
pub(crate) struct Timers {
    pub schedule: Option<JoinHandle<()>>,
    pub external: Option<JoinHandle<()>>,
    /// What tells of the Inbox's changes, from the first step that waits at an outside agent.
    pub watch: Option<Box<dyn Send + Sync>>,
}

impl Workflows {
    pub(crate) fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            ws: Arc::downgrade(ws),
            me: me.clone(),
            around: RwLock::new(Around::default()),
            waiting: Mutex::new(HashMap::new()),
            executing: Mutex::new(HashSet::new()),
            looking: Look::default(),
            timers: Mutex::new(Timers::default()),
        })
    }

    /// The workspace, or the refusal of a host that is going down.
    pub(crate) fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// What workflows ask of the rest of the host.
    pub fn around(&self) -> Around {
        self.around.read().clone()
    }

    // ── reading ─────────────────────────────────────────────────────────────────────────────────

    /// Every workflow, without the references to vault entries.
    pub fn list(&self) -> Result<Vec<Value>> {
        let ws = self.ws()?;
        let state = ws.read();
        Ok(state.docs(Docs::Workflows).iter().map(sanitize_workflow).collect())
    }

    /// Runs, newest first, of one workflow or of all.
    pub fn list_runs(&self, workflow_id: Option<&str>, limit: &Value) -> Result<Vec<Value>> {
        let ws = self.ws()?;
        let state = ws.read();
        Ok(runs_of(&state, workflow_id, limit))
    }

    pub fn get(&self, id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let state = ws.read();
        find_workflow(&state, id).cloned()
    }

    pub fn get_run(&self, id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let state = ws.read();
        find_run(&state, id).cloned()
    }

    pub(crate) fn read_run(&self, ws: &Workspace, id: &str) -> Option<Value> {
        ws.read().doc(Docs::WorkflowRuns, id).cloned()
    }

    pub(crate) fn read_workflow(&self, ws: &Workspace, id: &str) -> Option<Value> {
        ws.read().doc(Docs::Workflows, id).cloned()
    }

    /// Changes a run, when it is there.
    pub(crate) fn edit_run<T>(&self, ws: &Workspace, id: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        let mut state = ws.write();
        state.doc_mut(Docs::WorkflowRuns, id).map(change)
    }

    /// Changes a step of a run, when both are there.
    pub(crate) fn edit_step<T>(&self, ws: &Workspace, run_id: &str, node_id: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        self.edit_run(ws, run_id, |run| run.get_mut("steps").and_then(|steps| steps.get_mut(node_id)).map(change)).flatten()
    }

    /// Whether the workflow has a run that is not over.
    pub fn has_open_run(&self, workflow_id: &str) -> Result<bool> {
        let ws = self.ws()?;
        let state = ws.read();
        Ok(open_run(&state, workflow_id))
    }

    // ── saving ──────────────────────────────────────────────────────────────────────────────────

    /// The workflow `create` would save, and its webhook secrets, without saving anything.
    pub fn prepare_create(&self, data: &Value, save: &Save) -> Result<PreparedCreate> {
        let ws = self.ws()?;
        let around = self.around();
        let state = ws.read();
        prepare_create(&Cx { state: &state, around: &around, now: now_ms() }, data, save.strict_fields, &save.by)
    }

    /// Creates a workflow. A bot's workflow with credentials is saved only with `approved`, the key of the change the owner
    /// approved. `prepared` is what `prepare_create` gave for the card the owner saw.
    pub fn create(&self, data: &Value, save: &Save, prepared: Option<PreparedCreate>) -> Result<Value> {
        let ws = self.ws()?;
        let prepared = match prepared {
            Some(prepared) => prepared,
            None => self.prepare_create(data, save)?,
        };
        let PreparedCreate { mut workflow, secrets } = prepared;
        if save.by == "bot" {
            require_credential_approval(None, &workflow, save.approved.as_deref())?;
        }
        self.apply_pending_secrets(&ws, &mut workflow, &secrets)?;
        self.ensure_webhook_secrets(&ws, &mut workflow);
        let shown = sanitize_workflow(&workflow);
        ws.write().docs_mut(Docs::Workflows).insert(0, workflow);
        self.around().github.repos_changed();
        self.rearm();
        Ok(shown)
    }

    /// The workflow `update` would save, without changing anything.
    pub fn prepare_update(&self, id: &str, patch: &Value, save: &Save) -> Result<PreparedUpdate> {
        let ws = self.ws()?;
        let around = self.around();
        let state = ws.read();
        prepare_update(&Cx { state: &state, around: &around, now: now_ms() }, id, patch, save.strict_fields, &save.by)
    }

    /// Changes a workflow's name, description, nodes, edges, scope or enabled state. A bot's change to a credentialed step
    /// is saved only with `approved`, the key the owner approved.
    pub fn update(&self, id: &str, patch: &Value, save: &Save, prepared: Option<PreparedUpdate>) -> Result<Value> {
        let ws = self.ws()?;
        let waited = prepared.is_some();
        let prepared = match prepared {
            Some(prepared) => prepared,
            None => self.prepare_update(id, patch, save)?,
        };
        let PreparedUpdate { current, mut candidate, secrets, based_on } = prepared;
        if waited {
            let now = self.get(id)?;
            if now.at("updatedAt") != &based_on {
                refuse!("The workflow changed while the change waited for approval. Read it again with workflow_get and propose the change again.");
            }
        }
        if save.by == "bot" {
            require_credential_approval(Some(&current), &candidate, save.approved.as_deref())?;
        }
        self.apply_pending_secrets(&ws, &mut candidate, &secrets)?;
        let shown = {
            let mut state = ws.write();
            let Some(workflow) = state.doc_mut(Docs::Workflows, id) else { refuse!("Workflow not found.") };
            for key in ["name", "description", "nodes", "edges"] {
                workflow.put(key, candidate.at(key).clone());
            }
            for key in ["projectId", "mode", "stages"] {
                match candidate.get(key) {
                    Some(value) => workflow.put(key, value.clone()),
                    None => workflow.drop_field(key),
                }
            }
            workflow.put("updatedAt", candidate.at("updatedAt").clone());
            self.ensure_webhook_secrets(&ws, workflow);
            if patch.at("enabled").as_bool() == Some(false) && workflow.truthy("enabled") {
                workflow.put("enabled", false);
                workflow.put("pausedAt", now_ms());
            } else if patch.at("enabled").as_bool() == Some(true) && !workflow.truthy("enabled") {
                apply_resume(workflow, now_ms())?;
            }
            sanitize_workflow(workflow)
        };
        self.around().github.repos_changed();
        self.rearm();
        Ok(shown)
    }

    /// Keeps the secrets a person typed for webhook triggers in the vault.
    fn apply_pending_secrets(&self, ws: &Workspace, workflow: &mut Value, secrets: &[(String, String)]) -> Result<()> {
        if secrets.is_empty() {
            return Ok(());
        }
        if ws.vault().is_locked() {
            return Err(webhook::vault_unavailable());
        }
        let name = workflow.text("name").unwrap_or_default().to_owned();
        let id = workflow.text("id").unwrap_or_default().to_owned();
        for (node_id, secret) in secrets {
            let Some(node) = workflow
                .get_mut("nodes")
                .and_then(Value::as_array_mut)
                .and_then(|nodes| nodes.iter_mut().find(|node| is_webhook(node) && node.text("id") == Some(node_id.as_str())))
            else {
                continue;
            };
            let config = node.object_mut_or("config");
            if let Some(old) = config.text("secretRef").filter(|old| !old.is_empty()).map(str::to_owned) {
                ws.vault().remove(&old);
            }
            let reference = keep_secret(ws, secret, &name, &id)?;
            config.put("secretRef", reference);
            config.put("hasSecret", true);
        }
        Ok(())
    }

    /// Gives every webhook trigger that is signed a secret, when the vault is open.
    fn ensure_webhook_secrets(&self, ws: &Workspace, workflow: &mut Value) {
        if ws.vault().is_locked() {
            return;
        }
        let name = workflow.text("name").unwrap_or_default().to_owned();
        let id = workflow.text("id").unwrap_or_default().to_owned();
        let Some(nodes) = workflow.get_mut("nodes").and_then(Value::as_array_mut) else { return };
        for node in nodes {
            if !is_webhook(node) {
                continue;
            }
            let config = node.at("config");
            if config.text("authMode") == Some("none") || config.truthy("secretRef") {
                continue;
            }
            let mode = config.text("authMode").filter(|mode| !mode.is_empty()).unwrap_or("standard").to_owned();
            if let Ok(reference) = keep_secret(ws, &webhook::generate_secret(&mode), &name, &id) {
                let config = node.object_mut_or("config");
                config.put("secretRef", reference);
                config.put("hasSecret", true);
            }
        }
    }

    /// Sets how a webhook trigger is signed (`standard`, `none` or `legacy`) without touching the other steps.
    pub fn set_webhook_auth_mode(&self, workflow_id: &str, node_id: &str, auth_mode: &str) -> Result<Value> {
        if !WEBHOOK_AUTH_MODES.contains(&auth_mode) {
            refuse!("Webhook authMode must be one of: {}.", WEBHOOK_AUTH_MODES.join(", "));
        }
        let ws = self.ws()?;
        let answer = {
            let mut state = ws.write();
            let Some(workflow) = state.doc_mut(Docs::Workflows, workflow_id) else { refuse!("Workflow not found.") };
            let Some(node) = webhook_node_mut(workflow, node_id) else { refuse!("Webhook trigger node not found.") };
            let config = node.object_mut_or("config");
            if !config.truthy("routeId") {
                config.put("routeId", random_route());
            }
            config.put("authMode", auth_mode);
            let (route, mode) = (config.at("routeId").clone(), config.at("authMode").clone());
            self.ensure_webhook_secrets(&ws, workflow);
            let next = next_updated_at(workflow, now_ms());
            workflow.put("updatedAt", next);
            let node = webhook_node_mut(workflow, node_id).map(|node| node.at("config").truthy("secretRef")).unwrap_or(false);
            json!({"ok": true, "workflowId": workflow.at("id"), "name": workflow.at("name"), "nodeId": node_id, "routeId": route, "authMode": mode, "hasSecret": node})
        };
        Ok(answer)
    }

    /// Keeps a secret a person or a provider gave for a webhook trigger, without echoing it back.
    pub fn set_webhook_secret(&self, workflow_id: &str, node_id: &str, secret: &Value) -> Result<Value> {
        let ws = self.ws()?;
        let mut state = ws.write();
        let Some(workflow) = state.doc_mut(Docs::Workflows, workflow_id) else { refuse!("Workflow not found.") };
        if webhook_node_mut(workflow, node_id).is_none() {
            refuse!("Webhook trigger node not found.");
        }
        if ws.vault().is_locked() {
            return Err(webhook::vault_unavailable());
        }
        let cleaned = webhook::validate_secret_input(secret)?;
        let (name, id) = (workflow.text("name").unwrap_or_default().to_owned(), workflow.text("id").unwrap_or_default().to_owned());
        let route = {
            let node = webhook_node_mut(workflow, node_id).ok_or_else(|| Error::new("Webhook trigger node not found."))?;
            let config = node.object_mut_or("config");
            if let Some(old) = config.text("secretRef").filter(|old| !old.is_empty()).map(str::to_owned) {
                ws.vault().remove(&old);
            }
            if !config.truthy("routeId") {
                config.put("routeId", random_route());
            }
            let reference = keep_secret(&ws, &cleaned, &name, &id)?;
            config.put("secretRef", reference);
            config.put("hasSecret", true);
            config.at("routeId").clone()
        };
        let next = next_updated_at(workflow, now_ms());
        workflow.put("updatedAt", next);
        Ok(json!({"ok": true, "routeId": route, "hasSecret": true}))
    }

    /// Makes a new secret for a webhook trigger and gives it once, for the person to copy.
    pub fn rotate_webhook_secret(&self, workflow_id: &str, node_id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let mut state = ws.write();
        let Some(workflow) = state.doc_mut(Docs::Workflows, workflow_id) else { refuse!("Workflow not found.") };
        let Some(auth) =
            webhook_node_mut(workflow, node_id).map(|node| node.at("config").text("authMode").filter(|mode| !mode.is_empty()).unwrap_or("standard").to_owned())
        else {
            refuse!("Webhook trigger node not found.")
        };
        if ws.vault().is_locked() {
            return Err(webhook::vault_unavailable());
        }
        let secret = webhook::generate_secret(&auth);
        let (name, id) = (workflow.text("name").unwrap_or_default().to_owned(), workflow.text("id").unwrap_or_default().to_owned());
        let route = {
            let node = webhook_node_mut(workflow, node_id).ok_or_else(|| Error::new("Webhook trigger node not found."))?;
            let config = node.object_mut_or("config");
            if let Some(old) = config.text("secretRef").filter(|old| !old.is_empty()).map(str::to_owned) {
                ws.vault().remove(&old);
            }
            if !config.truthy("routeId") {
                config.put("routeId", random_route());
            }
            let reference = keep_secret(&ws, &secret, &name, &id)?;
            config.put("secretRef", reference);
            config.put("hasSecret", true);
            config.at("routeId").clone()
        };
        let next = next_updated_at(workflow, now_ms());
        workflow.put("updatedAt", next);
        Ok(json!({"routeId": route, "secret": secret}))
    }

    /// Stops the event and schedule triggers of a workflow. Manual runs still work.
    pub fn pause(&self, id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let shown = {
            let mut state = ws.write();
            let Some(workflow) = state.doc_mut(Docs::Workflows, id) else { refuse!("Workflow not found.") };
            let now = now_ms();
            workflow.put("enabled", false);
            workflow.put("pausedAt", now);
            let next = next_updated_at(workflow, now);
            workflow.put("updatedAt", next);
            sanitize_workflow(workflow)
        };
        self.around().github.repos_changed();
        self.rearm();
        Ok(shown)
    }

    /// Resumes a paused workflow. Schedule triggers move past now, so missed runs are skipped.
    pub fn resume(&self, id: &str, now: Option<i64>) -> Result<Value> {
        let ws = self.ws()?;
        let shown = {
            let mut state = ws.write();
            let Some(workflow) = state.doc_mut(Docs::Workflows, id) else { refuse!("Workflow not found.") };
            apply_resume(workflow, now.unwrap_or_else(now_ms))?;
            sanitize_workflow(workflow)
        };
        self.around().github.repos_changed();
        self.rearm();
        Ok(shown)
    }

    /// Deletes a workflow and the webhook secrets it kept in the vault.
    pub fn remove(&self, id: &str) -> Result<bool> {
        let ws = self.ws()?;
        {
            let mut state = ws.write();
            let workflow = find_workflow(&state, id)?.clone();
            let mut routes: Vec<String> = Vec::new();
            for node in workflow.list("nodes") {
                if is_webhook(node)
                    && let Some(route) = node.at("config").text("routeId").filter(|route| !route.is_empty())
                {
                    routes.push(format!("{route}:"));
                }
                if !ws.vault().is_locked()
                    && let Some(reference) = node.at("config").text("secretRef").filter(|reference| !reference.is_empty())
                {
                    ws.vault().remove(reference);
                }
            }
            if !routes.is_empty()
                && let Some(seen) = state.key_mut("workflowWebhookSeen").as_object_mut()
            {
                seen.retain(|key, _| !routes.iter().any(|prefix| key.starts_with(prefix.as_str())));
            }
            state.docs_mut(Docs::Workflows).retain(|workflow| workflow.text("id") != Some(id));
        }
        self.around().github.repos_changed();
        self.rearm();
        Ok(true)
    }

    /// A workflow as a portable file: agents by name, no secrets.
    pub fn export_json(&self, id: &str, app_version: &str) -> Result<Value> {
        let ws = self.ws()?;
        let state = ws.read();
        let workflow = find_workflow(&state, id)?;
        export_workflow(workflow, state.bots(), app_version)
    }

    /// Imports a portable workflow. It starts paused.
    pub fn import_json(&self, raw: &Value, agent_map: &Value) -> Result<Value> {
        let ws = self.ws()?;
        let imported = {
            let state = ws.read();
            parse_imported_workflow(raw, state.bots(), agent_map)?
        };
        let created = self.create(&imported.draft, &Save::by("import"), None)?;
        Ok(json!({"workflow": created, "unresolvedAgents": imported.unresolved_agents}))
    }

    // ── runs ────────────────────────────────────────────────────────────────────────────────────

    /// Starts a workflow by hand. It works when the workflow is paused, too.
    pub fn run_manual(self: &Arc<Self>, workflow_id: &str, manual: &Manual, team_member: Option<&str>) -> Result<Value> {
        self.run_manual_checked(workflow_id, manual, team_member, |_| Ok(()))
    }

    /// Check the exact workflow snapshot being started. A reviewed action must not
    /// fall through to a different trigger after a concurrent edit.
    pub fn run_manual_checked(
        self: &Arc<Self>,
        workflow_id: &str,
        manual: &Manual,
        team_member: Option<&str>,
        check: impl FnOnce(&Value) -> Result<()>,
    ) -> Result<Value> {
        let ws = self.ws()?;
        let (workflow, trigger, payload) = {
            let state = ws.read();
            let workflow = find_workflow(&state, workflow_id)?.clone();
            check(&workflow)?;
            let nodes = workflow.list("nodes");
            let trigger = manual
                .trigger_node_id
                .as_deref()
                .and_then(|id| nodes.iter().find(|node| node.text("id") == Some(id) && node.text("kind") == Some("trigger")))
                .or_else(|| nodes.iter().find(|node| node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("manual")))
                .or_else(|| nodes.iter().find(|node| node.text("kind") == Some("trigger")))
                .cloned();
            let Some(trigger) = trigger else { refuse!("Workflow has no trigger node.") };
            let provided = manual.inputs.as_object().cloned().unwrap_or_default();
            let mut extra = Map::new();
            for spec in trigger.at("config").list("inputs") {
                let Some(name) = spec.at("name").as_str().filter(|name| !name.is_empty()) else { continue };
                let value = provided.get(name);
                if value.is_none_or(|value| value.is_null() || value.as_str() == Some("")) && spec.truthy("required") {
                    refuse!("Missing required input \"{name}\".");
                }
                if let Some(value) = value.filter(|value| !value.is_null()) {
                    extra.insert(name.to_owned(), value.clone());
                }
            }
            let now = now_ms();
            let payload = if trigger.text("triggerKind") == Some("schedule") {
                format_local_parts(now, trigger.at("config").text("timezone"))
            } else {
                let mut payload = Map::new();
                payload.insert("run_time".into(), bk_base::time::iso(now).into());
                payload.insert("triggered_by".into(), manual.triggered_by.clone().unwrap_or_else(|| "person".into()));
                for (key, value) in provided {
                    payload.insert(key, value);
                }
                for (key, value) in extra {
                    payload.insert(key, value);
                }
                Value::Object(payload)
            };
            (workflow, trigger, payload)
        };
        self.start_run(&workflow, &trigger, &payload, Start { manual: true, team_member: team_member.map(str::to_owned), ..Start::default() })
    }

    /// Makes the record of a run and begins to execute the graph.
    pub fn start_run(self: &Arc<Self>, workflow: &Value, trigger: &Value, payload: &Value, start: Start) -> Result<Value> {
        let ws = self.ws()?;
        let now = now_ms();
        let trigger_id = trigger.text("id").unwrap_or_default();
        let mut steps = Map::new();
        for node in workflow.list("nodes") {
            let id = node.text("id").unwrap_or_default().to_owned();
            let mut step = Map::new();
            step.put("nodeId", node.at("id").clone());
            step.put("kind", node.at("kind").clone());
            step.put("label", node.at("label").clone());
            if id == trigger_id {
                step.put("status", "completed");
                step.put("startedAt", now);
                step.put("finishedAt", now);
                step.put("outputs", payload.clone());
            } else {
                step.put("status", "pending");
            }
            steps.insert(id, Value::Object(step));
        }
        let mut run = Map::new();
        run.put("id", bk_base::uuid());
        run.put("workflowId", workflow.at("id").clone());
        run.put("workflowName", workflow.at("name").clone());
        run.put("triggerNodeId", trigger.at("id").clone());
        run.put("triggerKind", trigger.at("triggerKind").clone());
        run.put("manual", start.manual);
        if start.replay {
            run.put("replay", true);
        }
        if let Some(member) = start.team_member.as_deref().filter(|member| !member.is_empty()) {
            run.put("teamMemberId", member);
        }
        if let Some(lineage) = start.lineage.as_ref().filter(|lineage| bk_base::json::truthy(lineage)) {
            run.put("lineage", normalize_lineage(lineage));
        }
        if start.has_external_input {
            run.put("hasExternalInput", true);
        }
        run.put("status", "running");
        run.put("startedAt", now);
        run.put("finishedAt", Value::Null);
        run.put("error", Value::Null);
        run.put("pendingApproval", Value::Null);
        run.put("context", payload.clone());
        run.put("steps", Value::Object(steps));
        let run = Value::Object(run);
        let id = run.text("id").unwrap_or_default().to_owned();
        {
            let mut state = ws.write();
            let runs = state.docs_mut(Docs::WorkflowRuns);
            runs.insert(0, run);
            runs.truncate(MAX_RUNS);
        }
        Ok(self.launch_execution(&id, true).unwrap_or(Value::Null))
    }

    /// Runs the part of a run that needs no waiting before this returns, like JavaScript's first turn of an async function,
    /// and goes on in the background. Gives the run as it stands then, when `wanted`: the task that goes on may already be
    /// changing it, so a caller that answers with the run takes it here.
    pub(crate) fn launch_execution(self: &Arc<Self>, run_id: &str, wanted: bool) -> Option<Value> {
        let snapshot = || wanted.then(|| self.ws().ok().and_then(|ws| self.read_run(&ws, run_id))).flatten();
        if !self.executing.lock().insert(run_id.to_owned()) {
            return snapshot();
        }
        let this = self.clone();
        let id = run_id.to_owned();
        let mut future = Box::pin(async move {
            this.execute_run(&id).await;
            this.executing.lock().remove(&id);
        });
        // A first look. A step that only gives way for a turn (JavaScript's `await` of a value) wakes itself and is
        // looked at again, as the microtasks all finish before JavaScript answers. A run that waits for something
        // else is taken over by a task, which looks again at once.
        let woken = Arc::new(SelfWake(AtomicBool::new(false)));
        let waker = Waker::from(woken.clone());
        let mut cx = Context::from_waker(&waker);
        let mut waiting = true;
        for _ in 0..MICROTURNS {
            woken.0.store(false, Ordering::SeqCst);
            if future.as_mut().poll(&mut cx).is_ready() {
                waiting = false;
                break;
            }
            if !woken.0.load(Ordering::SeqCst) {
                break;
            }
        }
        let seen = snapshot();
        if waiting {
            tokio::spawn(future);
        }
        seen
    }

    /// Tries a failed, rejected or cancelled run again from a step (its first failed one), with the workflow's current settings
    /// and the outputs of the steps that finished.
    pub fn retry_run(self: &Arc<Self>, run_id: &str, from_node: Option<&str>, allow_uncertain_retry: bool, team_member: Option<&str>) -> Result<Value> {
        let ws = self.ws()?;
        {
            let mut state = ws.write();
            let run = find_run(&state, run_id)?;
            if ACTIVE.contains(&run.text("status").unwrap_or_default()) {
                refuse!("This run is already active.");
            }
            let workflow = find_workflow(&state, run.text("workflowId").unwrap_or_default())?.clone();
            let steps: Vec<&Value> = run.at("steps").as_object().map(|steps| steps.values().collect()).unwrap_or_default();
            let target = from_node
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .or_else(|| steps.iter().find(|step| step.text("status") == Some("failed")).and_then(|step| step.text("nodeId")).map(str::to_owned))
                .or_else(|| steps.iter().find(|step| step.text("status") == Some("rejected")).and_then(|step| step.text("nodeId")).map(str::to_owned));
            let Some(target) = target else { refuse!("No failed step found to retry.") };
            if !workflow.list("nodes").iter().any(|node| node.text("id") == Some(target.as_str())) {
                refuse!("That step no longer exists in the workflow.");
            }
            // The target and everything downstream of it in the current graph.
            let mut outgoing: HashMap<&str, Vec<&str>> = workflow.list("nodes").iter().filter_map(|node| node.text("id")).map(|id| (id, Vec::new())).collect();
            for edge in workflow.list("edges") {
                if let (Some(from), Some(to)) = (edge.text("from"), edge.text("to"))
                    && let Some(list) = outgoing.get_mut(from)
                {
                    list.push(to);
                }
            }
            let mut reset: Vec<String> = vec![target.clone()];
            let mut queue: std::collections::VecDeque<String> = reset.iter().cloned().collect();
            while let Some(current) = queue.pop_front() {
                for next in outgoing.get(current.as_str()).cloned().unwrap_or_default() {
                    if !reset.iter().any(|known| known == next) {
                        reset.push(next.to_owned());
                        queue.push_back(next.to_owned());
                    }
                }
            }
            let nodes: Vec<Value> = workflow.list("nodes").to_vec();
            let run = state.doc_mut(Docs::WorkflowRuns, run_id).ok_or_else(|| Error::new("Workflow run not found."))?;
            {
                let steps = run.object_mut_or("steps").fields();
                for node in &nodes {
                    let id = node.text("id").unwrap_or_default();
                    if !steps.contains_key(id) || reset.iter().any(|known| known == id) {
                        steps.insert(id.to_owned(), json!({"nodeId": node.at("id"), "kind": node.at("kind"), "label": node.at("label"), "status": "pending"}));
                    } else if let Some(step) = steps.get_mut(id) {
                        step.put("label", node.at("label").clone());
                    }
                }
            }
            // The context is rebuilt from the steps that finished, so what failed steps left behind doesn't stay.
            let mut finished: Vec<&Value> = run
                .at("steps")
                .as_object()
                .map(|steps| steps.values().filter(|step| step.text("status") == Some("completed") && step.at("outputs").is_object()).collect())
                .unwrap_or_default();
            finished.sort_by(|a, b| a.at("finishedAt").as_f64().unwrap_or(0.0).total_cmp(&b.at("finishedAt").as_f64().unwrap_or(0.0)));
            let mut rebuilt = Map::new();
            for step in finished {
                for (key, value) in step.at("outputs").as_object().into_iter().flatten() {
                    rebuilt.insert(key.clone(), value.clone());
                }
            }
            run.put("context", Value::Object(rebuilt));
            run.put("status", "running");
            run.put("finishedAt", Value::Null);
            run.put("error", Value::Null);
            run.put("errorCode", Value::Null);
            run.put("githubUncertain", Value::Null);
            run.put("pendingApproval", Value::Null);
            run.put("retriedAt", now_ms());
            match team_member.filter(|member| !member.is_empty()) {
                Some(member) => run.put("teamMemberId", member),
                None => run.drop_field("teamMemberId"),
            }
            let pass = run.at("retryPass").as_f64().filter(|pass| !pass.is_nan()).unwrap_or(0.0);
            run.put("retryPass", bk_base::json::number(pass + 1.0));
            run.put("allowUncertainRetry", allow_uncertain_retry);
        }
        self.launch_execution(run_id, true).ok_or_else(|| Error::new("Workflow run not found."))
    }

    /// Answers a waiting approval step ("approved" or "rejected") and goes on with the run.
    pub fn respond_approval(self: &Arc<Self>, run_id: &str, node_id: Option<&str>, decision: &Value, note: &Value, delegate: Option<&str>) -> Result<Value> {
        let ws = self.ws()?;
        let go_on = {
            let mut state = ws.write();
            let run = find_run(&state, run_id)?;
            if run.text("status") != Some("waiting_approval") {
                refuse!("This run is not waiting for approval.");
            }
            let target = node_id
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .or_else(|| run.at("pendingApproval").text("nodeId").map(str::to_owned))
                .unwrap_or_default();
            let waiting = run.at("steps").object(&target).is_some() && run.at("steps").at(&target).text("status") == Some("waiting_approval");
            if !waiting {
                refuse!("That step is not waiting for approval.");
            }
            let norm = if bk_base::json::truthy(decision) { js::string(decision) } else { String::new() }.to_lowercase();
            if norm != "approved" && norm != "rejected" {
                refuse!("Decision must be 'approved' or 'rejected'.");
            }
            let workflow = find_workflow(&state, run.text("workflowId").unwrap_or_default())?.clone();
            let node = workflow.list("nodes").iter().find(|node| node.text("id") == Some(target.as_str())).cloned();
            let now = now_ms();
            let note_text = if note.is_null() { String::new() } else { js::string(note) };
            let mut outputs = Map::new();
            outputs.put("approval_decision", norm.clone());
            if let Some(field) =
                node.as_ref().map(|node| node.at("config").at("noteField")).filter(|field| bk_base::json::truthy(field) && is_valid_field_name(field))
            {
                outputs.put(&js::string(field), note_text.clone());
            }
            let rejected_edges =
                workflow.list("edges").iter().any(|edge| edge.text("from") == Some(target.as_str()) && edge.text("branch") == Some("rejected"));
            let run = state.doc_mut(Docs::WorkflowRuns, run_id).ok_or_else(|| Error::new("Workflow run not found."))?;
            if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(&target)) {
                step.put("status", "completed");
                step.put("branch", norm.clone());
                step.put("decision", norm.clone());
                if let Some(delegate) = delegate.filter(|delegate| !delegate.is_empty()) {
                    step.put("decidedByBotId", delegate);
                }
                step.put("note", js::head(&note_text, 1000));
                step.put("outputs", Value::Object(outputs.clone()));
                step.put("finishedAt", now);
            }
            if let Some(context) = run.get_mut("context") {
                for (key, value) in outputs {
                    context.put(&key, value);
                }
            }
            run.put("pendingApproval", Value::Null);
            if norm == "rejected" && !rejected_edges {
                if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(&target)) {
                    step.put("status", "rejected");
                }
                run.put("status", "cancelled");
                run.put("finishedAt", now);
                let error = if bk_base::json::truthy(note) {
                    format!("Rejected: {}", js::string(note))
                } else if delegate.is_some_and(|delegate| !delegate.is_empty()) {
                    "Rejected by project agent.".to_owned()
                } else {
                    "Rejected by person.".to_owned()
                };
                run.put("error", error);
                skip_untaken_pending(&workflow, run, now);
                false
            } else {
                run.put("status", "running");
                true
            }
        };
        let run = self.read_run(&ws, run_id).ok_or_else(|| Error::new("Workflow run not found."))?;
        if go_on {
            return Ok(self.launch_execution(run_id, true).unwrap_or(run));
        }
        self.around().github.run_settled(&ws, &run);
        Ok(self.read_run(&ws, run_id).unwrap_or(run))
    }

    /// Cancels a run that is not over.
    pub fn cancel_run(self: &Arc<Self>, run_id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let mut cancelled: Vec<Value> = Vec::new();
        let ended = {
            let mut state = ws.write();
            let run = state.doc_mut(Docs::WorkflowRuns, run_id).ok_or_else(|| Error::new("Workflow run not found."))?;
            if !ACTIVE.contains(&run.text("status").unwrap_or_default()) {
                return Ok(run.clone());
            }
            let now = now_ms();
            run.put("status", "cancelled");
            run.put("finishedAt", now);
            run.put("pendingApproval", Value::Null);
            if let Some(steps) = run.get_mut("steps").and_then(Value::as_object_mut) {
                for step in steps.values_mut() {
                    if step.at("externalDispatch").is_object() && !step.at("externalDispatch").truthy("settled") {
                        cancelled.push(step.at("externalDispatch").clone());
                        step.object_mut_or("externalDispatch").put("settled", true);
                    }
                    if matches!(step.text("status"), Some("running" | "waiting_approval")) {
                        step.put("status", "skipped");
                        step.put("finishedAt", now);
                    }
                }
            }
            run.clone()
        };
        let around = self.around();
        for dispatch in &cancelled {
            around.external.cancel(&ws, dispatch);
        }
        around.github.run_settled(&ws, &ended);
        Ok(ended)
    }

    // ── the local webhook route ─────────────────────────────────────────────────────────────────

    /// Answers `POST /botkins/v1/webhooks/:routeId`: at most 64 KB, one auth mode for each trigger (`standard`, `none` or
    /// `legacy`), a delivery id counts for 24 hours, and the fields the trigger declares are read from the body.
    pub fn handle_webhook(self: &Arc<Self>, route_id: &str, request: &WebhookRequest) -> Result<WebhookResponse> {
        let ws = self.ws()?;
        let body = &request.raw_body;
        if body.len() > webhook::MAX_WEBHOOK_BYTES {
            return Ok(reply(413, json!({"error": "Payload too large (max 64 KB)."})));
        }
        let (workflow, node) = {
            let state = ws.read();
            let found = state.docs(Docs::Workflows).iter().find_map(|workflow| {
                workflow
                    .list("nodes")
                    .iter()
                    .find(|node| is_webhook(node) && node.at("config").text("routeId") == Some(route_id))
                    .map(|node| (workflow.clone(), node.clone()))
            });
            match found {
                Some(found) => found,
                None => return Ok(reply(404, json!({"error": "Webhook route not found."}))),
            }
        };
        if !workflow.truthy("enabled") {
            return Ok(reply(409, json!({"error": "Workflow is paused."})));
        }
        let mut headers = Map::new();
        for (name, value) in request.headers.as_object().into_iter().flatten() {
            let text = match value {
                Value::Array(items) => items.first().map(js::string).unwrap_or_else(|| "undefined".into()),
                Value::Null => String::new(),
                other => js::string(other),
            };
            headers.insert(name.to_lowercase(), Value::String(text));
        }
        let config = node.at("config");
        let auth_mode = config.text("authMode").filter(|mode| WEBHOOK_AUTH_MODES.contains(mode)).unwrap_or("legacy");
        let now = request.now.unwrap_or_else(now_ms);
        let mut delivery = js::trim(headers.text("webhook-id").unwrap_or_default()).to_owned();
        if auth_mode == "standard" || auth_mode == "legacy" {
            let secret = config
                .text("secretRef")
                .filter(|reference| !reference.is_empty())
                .and_then(|reference| ws.vault().get(reference))
                .filter(|secret| !secret.is_empty());
            let Some(secret) = secret else { return Ok(reply(401, json!({"error": "Webhook secret is not configured."}))) };
            if auth_mode == "standard" {
                match webhook::verify_standard(&headers, body, &secret, now) {
                    Ok(id) => delivery = id,
                    Err(error) => return Ok(reply(401, json!({"error": error}))),
                }
            } else if !webhook::legacy_authorized(&headers, body, &secret) {
                return Ok(reply(401, json!({"error": "Unauthorized webhook secret."})));
            }
        }
        // A delivery id that was seen in the last 24 hours is dropped, once the signature held.
        if !delivery.is_empty() {
            let key = format!("{route_id}:{}", js::head(&delivery, 200));
            let mut state = ws.write();
            let seen = state.key_mut("workflowWebhookSeen");
            if !seen.is_object() {
                *seen = Value::Object(Map::new());
            }
            let seen = seen.fields();
            webhook::prune_seen(seen, now);
            if seen.get(&key).and_then(Value::as_f64).is_some_and(|at| (now as f64) - at < webhook::IDEMPOTENCY_TTL_MS as f64) {
                return Ok(reply(200, json!({"ok": true, "duplicate": true, "webhookId": delivery})));
            }
            seen.insert(key, Value::from(now));
            webhook::prune_seen(seen, now);
        }
        let raw_text = String::from_utf8_lossy(body).into_owned();
        let parsed: Option<Value> =
            if js::trim(&raw_text).is_empty() { None } else { serde_json::from_str::<Value>(&raw_text).ok().filter(|value| !value.is_null()) };
        let resolved_id = if !delivery.is_empty() {
            delivery.clone()
        } else {
            parsed.as_ref().and_then(|parsed| parsed.text("id")).map(js::trim).filter(|id| !id.is_empty()).map(str::to_owned).unwrap_or_default()
        };
        let event_type = parsed.as_ref().and_then(webhook::event_type);
        let mut payload = Map::new();
        payload.put("body", raw_text.clone());
        payload.put("payload", parsed.as_ref().map_or_else(|| raw_text.clone(), |parsed| js::stringify_indented(parsed, 2)));
        payload.put("method", request.method.clone().unwrap_or_else(|| "POST".into()).to_uppercase());
        payload.put("received_at", bk_base::time::iso(now));
        if !resolved_id.is_empty() {
            payload.put("webhook_id", resolved_id);
        }
        if let Some(event_type) = event_type {
            payload.put("event_type", event_type);
        }
        if let Some(parsed) = parsed.as_ref().filter(|parsed| parsed.is_object() || parsed.is_array()) {
            for spec in config.list("fields") {
                let (name, path) = match spec.as_str() {
                    Some(text) => (js::trim(text).to_owned(), js::trim(text).to_owned()),
                    None => {
                        let path = if bk_base::json::truthy(spec.at("path")) { js::string(spec.at("path")) } else { js::string(spec.at("name")) };
                        (if bk_base::json::truthy(spec.at("name")) { js::string(spec.at("name")) } else { String::new() }, path)
                    }
                };
                if name.is_empty() {
                    continue;
                }
                if let Some(found) = lookup_field(parsed, &path) {
                    payload.insert(name, found.into_owned());
                }
            }
        }
        let run = self.start_run(&workflow, &node, &Value::Object(payload), Start::default())?;
        Ok(reply(202, json!({"ok": true, "runId": run.at("id"), "workflowId": workflow.at("id")})))
    }

    // ── what starts a run ───────────────────────────────────────────────────────────────────────

    /// Starts the workflows whose trigger the task event matches. `kind` is "created" or "status_changed".
    pub fn on_task_event(self: &Arc<Self>, kind: &str, about: &Value) {
        let Ok(ws) = self.ws() else { return };
        let task = about.at("task");
        if !task.is_object() {
            return;
        }
        let (from, to) = (about.at("from"), about.at("to"));
        let around = self.around();
        let mut starts: Vec<(Value, Value, Value, Value, bool)> = Vec::new();
        {
            let state = ws.read();
            let bot = task.text("botId").and_then(|id| state.bot(id));
            let external = (task.at("assignee").text("kind") == Some("external")).then(|| task.at("assignee"));
            let bot_name = bot
                .map(|bot| bot.name.clone())
                .unwrap_or_else(|| external.and_then(|actor| actor.text("id")).and_then(|id| around.external.actor_name(&state, id)).unwrap_or_default());
            let has_external_input = task.truthy("externalAttribution") || external.is_some();
            for workflow in state.docs(Docs::Workflows) {
                if !workflow.truthy("enabled") {
                    continue;
                }
                for node in workflow.list("nodes") {
                    if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("task") {
                        continue;
                    }
                    let config = node.at("config");
                    let wanted = config.at("event");
                    let wanted = if bk_base::json::truthy(wanted) { js::string(wanted) } else { "status_changed".to_owned() };
                    if wanted != "any" && wanted != kind {
                        continue;
                    }
                    if config.truthy("taskId") && config.at("taskId") != task.at("id") {
                        continue;
                    }
                    if workflow.truthy("projectId") && workflow.at("projectId") != task.at("projectId") {
                        continue;
                    }
                    if config.truthy("titleContains") && !title_of(task).to_lowercase().contains(&js::string(config.at("titleContains")).to_lowercase()) {
                        continue;
                    }
                    if config.truthy("botId") && config.at("botId") != task.at("botId") {
                        continue;
                    }
                    if !config.truthy("botId") && config.truthy("botName") && bot_name.to_lowercase() != js::string(config.at("botName")).to_lowercase() {
                        continue;
                    }
                    if config.at("actor").text("kind") == Some("external") && external.is_none_or(|actor| actor.at("id") != config.at("actor").at("id")) {
                        continue;
                    }
                    let from_list = status_list(config.at("fromStatus"));
                    if !from_list.is_empty() && !from_list.contains(&if from.is_null() { String::new() } else { js::string(from).to_lowercase() }) {
                        continue;
                    }
                    let shown_to = if !to.is_null() {
                        to.clone()
                    } else if !task.at("status").is_null() {
                        task.at("status").clone()
                    } else {
                        Value::String(String::new())
                    };
                    let to_list = status_list(config.at("toStatus"));
                    if !to_list.is_empty() && !to_list.contains(&js::string(&shown_to).to_lowercase()) {
                        continue;
                    }
                    // Task and workflow can't feed each other round and round.
                    if check_workflow_trigger_cycle(workflow.text("id").unwrap_or_default(), task).is_err() {
                        continue;
                    }
                    let lineage = advance_lineage(
                        task.at("externalLineage"),
                        workflow.text("id"),
                        task.text("id"),
                        external.and_then(|actor| actor.text("id")).map(external_by_ref).as_deref(),
                    );
                    let or_empty = |value: &Value| if value.is_null() { Value::String(String::new()) } else { value.clone() };
                    let stage = around.tasks.stage_name(&state, task).unwrap_or_default();
                    let payload = json!({
                        "id": task.at("id"),
                        "title": if bk_base::json::truthy(task.at("title")) { task.at("title").clone() } else { Value::String(String::new()) },
                        "bot": bot_name,
                        "from": or_empty(from),
                        "to": shown_to,
                        "result": or_empty(task.at("result")),
                        "problem": or_empty(task.at("problem")),
                        "priority": if task.at("priority").is_null() { Value::String("normal".into()) } else { task.at("priority").clone() },
                        "projectId": or_empty(task.at("projectId")),
                        "stage": stage,
                    });
                    starts.push((workflow.clone(), node.clone(), payload, lineage, has_external_input));
                }
            }
        }
        for (workflow, node, payload, lineage, external) in starts {
            let _ = self.start_run(&workflow, &node, &payload, Start { lineage: Some(lineage), has_external_input: external, ..Start::default() });
        }
    }

    /// A turn is over: a step that waits for it goes on, and routines that finished start the workflows that watch them.
    pub fn on_turn_finished(self: &Arc<Self>, chat_id: &str, run_id: &str) {
        let Ok(ws) = self.ws() else { return };
        let (chat_value, run_value, reply_text, bot_name) = {
            let state = ws.read();
            let Some(chat) = state.chat(chat_id) else { return };
            let Some(run) = state.run(run_id) else { return };
            let mut run_value = Value::Object(Doc::to_map(run));
            run_value["chatId"] = Value::String(chat_id.to_owned());
            (
                Value::Object(Doc::to_map(chat)),
                run_value,
                extract_turn_reply(chat, run_id),
                state.bot(&chat.bot_id).map(|bot| bot.name.clone()).unwrap_or_default(),
            )
        };
        // 1. A step that waits for this turn.
        let waiter = self.waiting.lock().remove(run_id);
        if let Some(waiter) = waiter {
            let status = run_value.text("status").unwrap_or_default();
            let ending = run_value.text("ending").unwrap_or_default();
            let outcome = if status == "Stopped" || ending == "stopped" {
                Err(Error::new("Agent step was stopped."))
            } else if status == "Needs you" || ending == "failed" {
                Err(Error::new(run_value.text("detail").filter(|detail| !detail.is_empty()).unwrap_or("Agent step failed.")))
            } else {
                Ok(TurnDone { reply: reply_text.clone(), structured: waiter.structured.clone(), chat_id: chat_id.to_owned(), run_id: run_id.to_owned() })
            };
            let _ = waiter.done.send(outcome);
            return;
        }
        // 2. A routine finished: the workflows that watch it start.
        if run_value.at("scheduleId").is_null() {
            return;
        }
        let schedule = chat_value.list("schedules").iter().find(|entry| entry.at("id") == run_value.at("scheduleId") && entry.truthy("routine")).cloned();
        let Some(schedule) = schedule else { return };
        let silent = run_value.truthy("silent") || run_value.truthy("noOutput") || run_value.at("script").truthy("empty");
        let result = if silent { String::new() } else { reply_text.clone() };
        let failed = run_value.text("ending") == Some("failed") || run_value.text("status") == Some("Needs you");
        let status = if failed {
            "failed"
        } else if run_value.text("ending") == Some("stopped") {
            "stopped"
        } else {
            "done"
        };
        let mut starts: Vec<(Value, Value, Value)> = Vec::new();
        {
            let state = ws.read();
            for workflow in state.docs(Docs::Workflows) {
                if !workflow.truthy("enabled") {
                    continue;
                }
                for node in workflow.list("nodes") {
                    if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("routine") {
                        continue;
                    }
                    let config = node.at("config");
                    if config.truthy("routineChatId") && config.at("routineChatId") != chat_value.at("id") {
                        continue;
                    }
                    if config.truthy("routineName")
                        && !js::string(chat_value.at("title")).to_lowercase().contains(&js::string(config.at("routineName")).to_lowercase())
                    {
                        continue;
                    }
                    if config.truthy("botId") && config.at("botId") != chat_value.at("botId") {
                        continue;
                    }
                    if config.truthy("onlyOnStatus") && config.text("onlyOnStatus") != Some("any") && config.text("onlyOnStatus") != Some(status) {
                        continue;
                    }
                    let finished = run_value.at("finished").as_i64().filter(|finished| *finished != 0).unwrap_or_else(now_ms);
                    let payload = json!({
                        "routine_id": chat_value.at("id"),
                        "routine_name": if bk_base::json::truthy(chat_value.at("title")) { chat_value.at("title").clone() } else { Value::String("Routine".into()) },
                        "bot": bot_name,
                        "status": status,
                        "result": result,
                        "run_id": run_value.at("id"),
                        "finished_at": bk_base::time::iso(finished),
                    });
                    starts.push((workflow.clone(), node.clone(), payload));
                }
            }
        }
        let input = schedule.truthy("scriptInput");
        for (workflow, node, payload) in starts {
            let _ = self.start_run(&workflow, &node, &payload, Start { has_external_input: input, ..Start::default() });
        }
    }

    /// A person wrote to a bot: the workflows with a chat trigger that matches start.
    pub fn on_chat_message(self: &Arc<Self>, chat_id: &str, bot_id: &str, text: &str, sender: &str, time: i64) {
        let Ok(ws) = self.ws() else { return };
        if text.is_empty() {
            return;
        }
        let mut starts: Vec<(Value, Value, Value)> = Vec::new();
        {
            let state = ws.read();
            let Some(chat) = state.chat(chat_id) else { return };
            let bot_name = state.bot(bot_id).map(|bot| bot.name.clone()).unwrap_or_default();
            let low = text.to_lowercase();
            for workflow in state.docs(Docs::Workflows) {
                if !workflow.truthy("enabled") {
                    continue;
                }
                for node in workflow.list("nodes") {
                    if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("chat") {
                        continue;
                    }
                    let config = node.at("config");
                    if config.truthy("chatId") && config.text("chatId") != Some(chat.id.as_str()) {
                        continue;
                    }
                    if config.truthy("botId") && config.text("botId") != Some(chat.bot_id.as_str()) {
                        continue;
                    }
                    if config.truthy("mentionOnly") {
                        let target = if config.truthy("botId") {
                            config.text("botId").and_then(|id| state.bot(id)).map(|bot| bot.name.clone()).unwrap_or_else(|| bot_name.clone())
                        } else {
                            bot_name.clone()
                        };
                        if target.is_empty() || !low.contains(&format!("@{}", target.to_lowercase())) {
                            continue;
                        }
                    }
                    if config.truthy("textContains") && !low.contains(&js::string(config.at("textContains")).to_lowercase()) {
                        continue;
                    }
                    let payload = json!({
                        "chat_id": chat.id,
                        "chat_title": chat.title.clone().unwrap_or_default(),
                        "bot": bot_name,
                        "sender": if sender.is_empty() { "owner" } else { sender },
                        "text": text,
                        "time": bk_base::time::iso(if time != 0 { time } else { now_ms() }),
                    });
                    starts.push((workflow.clone(), node.clone(), payload));
                }
            }
        }
        for (workflow, node, payload) in starts {
            let _ = self.start_run(&workflow, &node, &payload, Start::default());
        }
    }

    /// An owner's geofence transition (`label`, `event`, `at`; never coordinates). The runs that started.
    pub fn on_geofence(self: &Arc<Self>, label: &Value, event: &Value, at: &Value) -> Vec<Value> {
        let Ok(ws) = self.ws() else { return Vec::new() };
        if !bk_base::json::truthy(label) || !matches!(event.as_str(), Some("enter" | "exit")) {
            return Vec::new();
        }
        let iso = bk_base::time::iso(at.as_f64().filter(|at| at.is_finite()).map_or_else(now_ms, |at| at as i64));
        let mut started = Vec::new();
        let workflows: Vec<Value> = ws.read().docs(Docs::Workflows).to_vec();
        for workflow in workflows {
            if !workflow.truthy("enabled") {
                continue;
            }
            // Open runs coalesce, so events that come fast or again cannot pile runs up.
            let open = {
                let state = ws.read();
                state
                    .docs(Docs::WorkflowRuns)
                    .iter()
                    .any(|run| run.at("workflowId") == workflow.at("id") && matches!(run.text("status"), Some("running" | "waiting")))
            };
            if open {
                continue;
            }
            for node in workflow.list("nodes") {
                if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("geofence") {
                    continue;
                }
                let config = node.at("config");
                let place = if config.at("label").is_null() { config.at("place") } else { config.at("label") };
                if !bk_routines::geofence::label_matches(place, label) || !bk_routines::geofence::event_matches(config.at("event"), event) {
                    continue;
                }
                let payload = json!({"label": js::string(label), "event": event, "at": iso});
                if let Ok(run) = self.start_run(&workflow, node, &payload, Start::default())
                    && let Some(id) = run.text("id")
                {
                    started.push(json!({"workflowId": workflow.at("id"), "runId": id}));
                }
                break;
            }
        }
        started
    }

    /// A message came in through a channel (Slack, Telegram, Discord, iMessage): the matching channel triggers start.
    pub fn on_channel_message(self: &Arc<Self>, message: &Value) {
        let Ok(ws) = self.ws() else { return };
        let (channel, connection) = (message.at("channel"), message.at("connection"));
        if !bk_base::json::truthy(channel) || !bk_base::json::truthy(connection) {
            return;
        }
        let text = if message.at("text").is_null() { String::new() } else { js::string(message.at("text")) };
        let low = text.to_lowercase();
        let (conversation, sender) = (message.at("conversation"), message.at("sender"));
        let (direct, mentions) = (message.truthy("isDirect"), message.truthy("mentionsBot"));
        let mut starts: Vec<(Value, Value, Value)> = Vec::new();
        {
            let state = ws.read();
            for workflow in state.docs(Docs::Workflows) {
                if !workflow.truthy("enabled") {
                    continue;
                }
                for node in workflow.list("nodes") {
                    if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("channel") {
                        continue;
                    }
                    let config = node.at("config");
                    if config.truthy("channel") && js::string(config.at("channel")).to_lowercase() != js::string(channel).to_lowercase() {
                        continue;
                    }
                    if config.truthy("connection") && config.at("connection") != connection {
                        continue;
                    }
                    if config.truthy("conversation") && config.at("conversation") != conversation {
                        continue;
                    }
                    if config.truthy("sender") && config.at("sender") != sender {
                        continue;
                    }
                    // `directOnly` and `mentionOnly` are what the window saved before it used the trigger's own field names.
                    let wanted = match config.get("isDirect") {
                        Some(value) if !value.is_null() => value.as_bool(),
                        _ => (config.at("directOnly").as_bool() == Some(true)).then_some(true),
                    };
                    if wanted == Some(true) && !direct || wanted == Some(false) && direct {
                        continue;
                    }
                    if (config.at("mentionsBot").as_bool() == Some(true) || config.at("mentionOnly").as_bool() == Some(true)) && !mentions {
                        continue;
                    }
                    if config.truthy("textContains") && !low.contains(&js::string(config.at("textContains")).to_lowercase()) {
                        continue;
                    }
                    let shown = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
                    let payload = json!({
                        "channel": js::string(channel),
                        "connection": js::string(connection),
                        "conversation": shown(conversation),
                        "sender": shown(sender),
                        "text": text,
                        "isDirect": direct,
                        "mentionsBot": mentions,
                    });
                    starts.push((workflow.clone(), node.clone(), payload));
                }
            }
        }
        for (workflow, node, payload) in starts {
            let _ = self.start_run(&workflow, &node, &payload, Start::default());
        }
    }

    /// Listens to what starts runs: finished turns, chat messages and task events.
    pub(crate) fn listen(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let this = Arc::downgrade(self);
        ws.events.on(move |_, event| {
            let Some(this) = this.upgrade() else { return };
            match event {
                Event::Turn { chat, run } => this.on_turn_finished(chat, run),
                Event::ChatMessage { chat, bot, text, sender, time } => this.on_chat_message(chat, bot, text, sender, *time),
                Event::Told { name: "task.created", about } => this.on_task_event("created", about),
                Event::Told { name: "task.status", about } => this.on_task_event("status_changed", about),
                _ => {}
            }
        });
    }
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

pub(crate) fn is_webhook(node: &Value) -> bool {
    node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("webhook")
}

fn webhook_node_mut<'a>(workflow: &'a mut Value, node_id: &str) -> Option<&'a mut Value> {
    workflow.get_mut("nodes").and_then(Value::as_array_mut).and_then(|nodes| nodes.iter_mut().find(|node| node.text("id") == Some(node_id) && is_webhook(node)))
}

fn random_route() -> String {
    bk_base::random_bytes::<16>().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Keeps a webhook secret in the vault and gives its reference (`vault:` and the id).
fn keep_secret(ws: &Workspace, secret: &str, workflow_name: &str, workflow_id: &str) -> Result<String> {
    let id = bk_base::uuid();
    let mut about = Map::new();
    about.put("label", format!("Webhook · {workflow_name}"));
    about.put("kind", "workflow-webhook");
    about.put("owner", format!("workflow:{workflow_id}"));
    ws.vault().put(&id, secret, about)?;
    Ok(format!("vault:{id}"))
}

/// A trait for a value the trigger code reads as an object: makes it one when it isn't.
trait ObjectOr {
    fn object_mut_or(&mut self, key: &str) -> &mut Value;
}

impl ObjectOr for Value {
    fn object_mut_or(&mut self, key: &str) -> &mut Value {
        let map = self.fields();
        let held = map.entry(key.to_owned()).or_insert_with(|| Value::Object(Map::new()));
        if !held.is_object() {
            *held = Value::Object(Map::new());
        }
        held
    }
}

pub(crate) fn find_workflow<'a>(state: &'a State, id: &str) -> Result<&'a Value> {
    state.doc(Docs::Workflows, id).ok_or_else(|| Error::new("Workflow not found."))
}

pub(crate) fn find_run<'a>(state: &'a State, id: &str) -> Result<&'a Value> {
    state.doc(Docs::WorkflowRuns, id).ok_or_else(|| Error::new("Workflow run not found."))
}

pub(crate) fn open_run(state: &State, workflow_id: &str) -> bool {
    state.docs(Docs::WorkflowRuns).iter().any(|run| run.text("workflowId") == Some(workflow_id) && ACTIVE.contains(&run.text("status").unwrap_or_default()))
}

/// Runs, newest first. The limit is 1 to 200 and 50 when it is not a number.
pub(crate) fn runs_of(state: &State, workflow_id: Option<&str>, limit: &Value) -> Vec<Value> {
    let number = if limit.is_null() { 50.0 } else { js::to_number(limit) };
    let number = if number.is_nan() || number == 0.0 { 50.0 } else { number };
    let count = number.clamp(1.0, 200.0) as usize;
    state.docs(Docs::WorkflowRuns).iter().filter(|run| workflow_id.is_none_or(|id| run.text("workflowId") == Some(id))).take(count).cloned().collect()
}

/// Turns a workflow back on. Schedule triggers move past now so what was missed while it was paused is skipped.
pub(crate) fn apply_resume(workflow: &mut Value, now: i64) -> Result<()> {
    workflow.put("enabled", true);
    workflow.put("pausedAt", Value::Null);
    let next = next_updated_at(workflow, now);
    workflow.put("updatedAt", next);
    if let Some(nodes) = workflow.get_mut("nodes").and_then(Value::as_array_mut) {
        for node in nodes {
            if node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("schedule") && node.at("config").truthy("cron") {
                let zone = match node.at("config").at("timezone") {
                    zone if bk_base::json::truthy(zone) => zone.clone(),
                    _ => Value::from(bk_routines::cadence::local_zone()),
                };
                let at = bk_routines::cron::next_time(node.at("config").at("cron"), &zone, now)?;
                node.object_mut_or("config").put("nextAt", at);
            }
        }
    }
    Ok(())
}

/// Steps no branch reached are skipped when a run ends.
pub(crate) fn skip_untaken_pending(workflow: &Value, run: &mut Value, now: i64) {
    for node in workflow.list("nodes") {
        let Some(id) = node.text("id") else { continue };
        if let Some(step) = run.get_mut("steps").and_then(|steps| steps.get_mut(id))
            && step.text("status") == Some("pending")
        {
            step.put("status", "skipped");
            step.put("finishedAt", now);
        }
    }
}

fn title_of(task: &Value) -> String {
    if bk_base::json::truthy(task.at("title")) { js::string(task.at("title")) } else { String::new() }
}

fn status_list(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items.iter().map(|item| js::trim(&js::string(item)).to_lowercase()).filter(|item| !item.is_empty()).collect(),
        Value::String(text) if !js::trim(text).is_empty() => {
            text.split(',').map(|item| js::trim(item).to_lowercase()).filter(|item| !item.is_empty()).collect()
        }
        _ => Vec::new(),
    }
}

/// The last reply of a turn: the newest assistant message of the run with text.
fn extract_turn_reply(chat: &bk_state::Chat, run_id: &str) -> String {
    for message in chat.messages.iter().rev() {
        if message.role == "assistant"
            && message.run_id.as_deref().is_none_or(|id| id.is_empty() || id == run_id)
            && let Some(text) = message.text.as_deref().filter(|text| !js::trim(text).is_empty())
        {
            return js::trim(text).to_owned();
        }
    }
    String::new()
}
