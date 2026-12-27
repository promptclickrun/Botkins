//! What the other computers ask of this node: a request arrives, is checked, planned and made a job row
//! that waits for the person. Follows `planOperation` and `receive` of node-host.mjs.
//!
//! A job is named by the computer that asks and the id it chose. Asking twice with the same id and the
//! same request gives the same job; asking with another request gives a refusal; a cancel that arrives
//! before the request leaves a row that makes the request a no-op.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms, refuse, uuid};
use bk_computer::tree::normalize_apps_args;
use bk_teamwork::peers::Peer;
use futures_util::FutureExt;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[cfg(test)]
mod tests;

use crate::{
    approvals::{COMPUTER_OPERATIONS, FILE_OPERATIONS, IMESSAGE_OPERATIONS, LIST_FILES_OPERATION, SCREEN_OPERATIONS, safe_text, valid_name},
    exec::{evaluate_exec_policy, prepare_exec_request},
    files::{Scope, inspect_write_target, resolve_file_scope},
    host::{Closing, NodeHost, Planning, Task, WEEK, active, digest, record_audit, row_key},
    jspath,
    listing::normalize_relative_path,
    ports::Bound,
};

/// The operations a job may ask for (`NODE_OPERATIONS` of node-host.mjs).
pub const JOB_OPERATIONS: [&str; 22] = [
    "project.list_files",
    "fs.read",
    "fs.write",
    "fs.mkdir",
    "fs.move",
    "fs.delete",
    "fs.stat",
    "fs.search",
    "system.run",
    "system.which",
    "screen.info",
    "screen.capture",
    "screen.live",
    "screen.input",
    "computer.apps",
    "computer.observe",
    "computer.act",
    "computer.step",
    "node.notify",
    "channel.imessage.watch",
    "channel.imessage.send",
    "channel.imessage.presence",
];
pub const SYSTEM_RESOURCE: &str = "@system";
pub const SCREEN_RESOURCE: &str = "@screen";
pub const COMPUTER_RESOURCE: &str = "@computer-use";
pub const NOTIFY_RESOURCE: &str = "@notify";
pub const IMESSAGE_RESOURCE: &str = "@imessage";
/// How far ahead of this clock another computer's clock may be.
pub const SKEW: i64 = 300_000;
/// How long a status request waits for something to change at most.
pub const STATUS_WAIT_MS: i64 = 2500;

/// What was decided about a request before it became a job.
pub struct Planned {
    pub grant_operation: String,
    pub resource_id: String,
    pub resource_name: String,
    pub resource_folder: Option<String>,
    pub path: Option<String>,
    pub params: Value,
    pub exec_binding: Option<Value>,
    pub exec_decision: Option<String>,
    pub timeout_ms: Option<u64>,
    pub no_grant: bool,
    pub scope: String,
    /// What the native computer tied the request to.
    pub bound: Option<Bound>,
}

/// What a request says of itself.
pub struct Request {
    pub source_bot_id: String,
    pub source_bot_name: String,
    pub operation: String,
    pub resource_id: String,
    pub path: String,
    pub params: Option<Value>,
}

/// Whether the text is an id of the form 8-4-4-4-12 hex digits.
pub fn is_uuid(text: &str) -> bool {
    let groups: Vec<&str> = text.split('-').collect();
    groups.len() == 5 && [8, 4, 4, 4, 12].iter().zip(&groups).all(|(size, group)| group.len() == *size && group.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// What a request is answered with while a job goes on.
pub fn job_result(row: &Value) -> Value {
    let mut out = Map::new();
    out.insert("status".into(), row.at("status").clone());
    if row.text("status") == Some("pending") && truthy(row.at("ask")) {
        out.insert("ask".into(), row.at("ask").clone());
    }
    if row.text("status") == Some("working") && truthy(row.at("output")) {
        out.insert("output".into(), row.at("output").clone());
    }
    if row.text("status") == Some("completed") && truthy(row.at("result")) {
        out.insert("result".into(), row.at("result").clone());
    }
    if truthy(row.at("error")) {
        out.insert("error".into(), row.at("error").clone());
    }
    Value::Object(out)
}

/// The type of the first event of a list.
fn first_type(events: &Value) -> Option<&str> {
    events.as_array().and_then(|list| list.first()).and_then(|event| event.text("type"))
}

fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

/// `String(value ?? "")`.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn object_or_empty(params: Option<&Value>) -> Value {
    params.filter(|params| params.is_object()).cloned().unwrap_or_else(|| json!({}))
}

fn digest_of(parts: &[Value]) -> String {
    digest(&Value::Array(parts.to_vec()))
}

/// The scope of a grant: the computer, its bot, the operation and the resource, and what makes it single use.
fn scope_of(prefix: &str, identity: &[String], bot: Option<&str>, tail: &[Value]) -> String {
    let mut parts: Vec<Value> = vec![json!(prefix)];
    parts.extend(identity.iter().map(|part| json!(part)));
    if let Some(bot) = bot {
        parts.push(json!(bot));
    }
    parts.extend(tail.iter().cloned());
    digest_of(&parts)
}

impl NodeHost {
    /// The computer that asked, as the five values its grants and rows are named by.
    pub fn identity(peer: &Peer) -> Result<Vec<String>> {
        let identity = vec![peer.profile_id.clone(), peer.server_id.clone(), peer.server_key.clone(), peer.target_id.clone(), peer.target_key.clone()];
        if identity.iter().any(String::is_empty) {
            refuse!("Missing host identity.");
        }
        Ok(identity)
    }

    /// Checks again that the computer is still one of the owner's, with the keys it had.
    pub async fn verify(&self, peer: &Peer) -> Result<()> {
        let hosts = self.peers.hosts(true).await?;
        let pin = bk_teamwork::peers::pin_for(&peer.profile_id, (&peer.target_id, &peer.target_key), (&peer.server_id, &peer.server_key));
        if hosts.iter().any(|host| host.server_id == peer.server_id && host.pin.as_deref() == Some(pin.as_str())) {
            Ok(())
        } else {
            refuse!("These computers must both belong to the same Botkins profile.")
        }
    }

    /// A copy of a job's row.
    pub(crate) fn snapshot(&self, key: &str) -> Option<Value> {
        self.data.lock().records.iter().find(|row| row_key(row) == key).cloned()
    }

    /// Changes a job's row.
    pub(crate) fn edit<T>(&self, key: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        self.data.lock().records.iter_mut().find(|row| row_key(row) == key).map(change)
    }

    /// A worker must not change the outcome if cancellation won the row while it was running.
    pub(crate) fn edit_active(&self, key: &str, change: impl FnOnce(&mut Value)) -> bool {
        self.edit(key, |row| {
            if !active(row) {
                return false;
            }
            change(row);
            true
        })
        .unwrap_or(false)
    }

    /// Hold the row until the worker is visible to cancel. Only the winner takes the binding.
    fn claim(&self, key: &str) -> Option<Arc<Task>> {
        let data = self.data.lock();
        let row = data.records.iter().find(|row| row_key(row) == key)?;
        if row.text("status") != Some("pending") {
            return None;
        }
        let mut live = self.live.lock();
        let std::collections::hash_map::Entry::Vacant(slot) = live.entry(key.to_owned()) else { return None };
        let task = Arc::new(Task { bound: self.take_bound(key).into(), ..Task::default() });
        slot.insert(task.clone());
        Some(task)
    }

    fn mode_now(&self) -> Result<String> {
        Ok(self.effective_exec_mode(&self.workspace()?.read()))
    }

    fn folders_and_whole(&self) -> Result<(Vec<crate::files::SharedFolder>, bool)> {
        let folders = {
            let ws = self.workspace()?;
            let state = ws.read();
            self.shared_folders(&state)
        };
        Ok((folders, self.data.lock().whole_computer))
    }

    fn file_scope(&self, project: &Value) -> Result<Scope> {
        let (folders, whole) = self.folders_and_whole()?;
        resolve_file_scope(project, &folders, whole)
    }

    /// Writes down a request that was denied before it became a job.
    fn audit_denied(&self, mut row: Value, error: &str) {
        {
            let mut data = self.data.lock();
            record_audit(&mut data.audit, &mut row, Closing { status: Some("denied".into()), error: Some(error.to_owned()), ..Closing::default() });
        }
        self.save();
    }

    /// Checks a request and decides what it needs: the grant scope, the cleaned arguments and what
    /// it is tied to.
    pub async fn plan_operation(self: &Arc<Self>, identity: &[String], peer: &Peer, request: &Request, cancel: &CancellationToken) -> Result<Planned> {
        let (bot, operation) = (request.source_bot_id.as_str(), request.operation.as_str());
        let resource = json!(request.resource_id);
        let plain = |grant: &str, id: &str, name: &str, params: Value, scope_tail: &[Value]| Planned {
            grant_operation: grant.to_owned(),
            resource_id: id.to_owned(),
            resource_name: name.to_owned(),
            resource_folder: None,
            path: None,
            params,
            exec_binding: None,
            exec_decision: None,
            timeout_ms: None,
            no_grant: false,
            scope: scope_of("node-job", identity, Some(bot), scope_tail),
            bound: None,
        };
        if !JOB_OPERATIONS.contains(&operation) {
            refuse!("This node host does not support that operation.");
        }
        if operation == LIST_FILES_OPERATION {
            if !valid_name(&resource) {
                refuse!("Invalid node job payload.");
            }
            let project = {
                let ws = self.workspace()?;
                let state = ws.read();
                self.shared_project_records(&state).into_iter().find(|item| item.text("id") == Some(request.resource_id.as_str()))
            };
            let Some(project) = project else { refuse!("That project folder is not shared by this node host.") };
            let path = normalize_relative_path(&json!(request.path))?;
            let id = project.text("id").unwrap_or_default().to_owned();
            let mut planned =
                plain(LIST_FILES_OPERATION, &id, &js::string(project.at("name")), json!({"path": path}), &[json!(LIST_FILES_OPERATION), json!(id)]);
            planned.scope = scope_of("node-job", identity, Some(bot), &[json!(LIST_FILES_OPERATION), json!(id)]);
            planned.resource_folder = Some(js::string(project.at("folder")));
            planned.path = Some(path);
            return Ok(planned);
        }

        if FILE_OPERATIONS.contains(&operation) {
            let params = object_or_empty(request.params.as_ref());
            let project = if request.resource_id.is_empty() { params.at("project").clone() } else { resource.clone() };
            let scope = self.file_scope(&project)?;
            let mut grant = operation.to_owned();
            match operation {
                "fs.write" => {
                    let (_, overwrite) = inspect_write_target(&scope, &text_of(params.at("path")))?;
                    if overwrite {
                        if params.at("overwrite") != &Value::Bool(true) {
                            refuse!("File already exists. Pass overwrite: true to replace it.");
                        }
                        grant = "fs.write.overwrite".into();
                    }
                }
                "fs.move" => {
                    inspect_write_target(&scope, &text_of(params.at("from")))?;
                    let (_, overwrite) = inspect_write_target(&scope, &text_of(params.at("to")))?;
                    if overwrite {
                        if params.at("overwrite") != &Value::Bool(true) {
                            refuse!("Destination already exists. Pass overwrite: true to replace it.");
                        }
                        grant = "fs.move.overwrite".into();
                    }
                }
                _ => {
                    let allow_missing = matches!(operation, "fs.mkdir" | "fs.stat");
                    let target = if operation == "fs.search" {
                        if params.at("path").is_null() && scope.whole_computer { jspath::home() } else { text_of(params.at("path")) }
                    } else {
                        text_of(params.at("path"))
                    };
                    inspect_write_target(&scope, &target)?;
                    if !allow_missing && operation != "fs.search" && js::trim(&target).is_empty() && scope.whole_computer {
                        refuse!("Provide an absolute path for whole-computer file access.");
                    }
                }
            }
            let mut planned = plain(&grant, &scope.resource_id, &scope.resource_name, params, &[json!(grant), json!(scope.resource_id)]);
            planned.scope = scope_of("node-job", identity, Some(bot), &[json!(grant), json!(scope.resource_id)]);
            return Ok(planned);
        }

        match operation {
            "system.which" => {
                let params = object_or_empty(request.params.as_ref());
                if params.at("names").as_array().is_none_or(Vec::is_empty) {
                    refuse!("Provide at least one command name for system.which.");
                }
                Ok(plain("system.which", SYSTEM_RESOURCE, "System commands", params, &[json!("system.which"), json!(SYSTEM_RESOURCE)]))
            }
            "system.run" => {
                let params = object_or_empty(request.params.as_ref());
                let resolve = |value: &Value| self.resolve_exec_cwd(value);
                let prepared = prepare_exec_request(&params, Some(&resolve))?;
                let allowlist = Value::Array(self.data.lock().allowlist.clone());
                let decision = evaluate_exec_policy(&prepared, &self.mode_now()?, &allowlist, bot);
                if decision.decision == "deny" {
                    self.audit_denied(
                        json!({
                            "id": uuid(), "operation": "system.run", "sourceHostName": peer.name, "sourceBotId": bot, "sourceBotName": request.source_bot_name,
                            "resourceId": SYSTEM_RESOURCE, "resourceName": prepared.binding.resolved_executable, "params": params, "execBinding": prepared.binding.to_json(),
                        }),
                        &decision.reason,
                    );
                    return Err(Error::new(decision.reason));
                }
                let binding = &prepared.binding;
                let mut planned = plain(
                    "system.run",
                    &binding.binding_hash[..16.min(binding.binding_hash.len())],
                    js::head(&binding.argv.join(" "), 120),
                    params,
                    &[json!("system.run"), json!(binding.binding_hash)],
                );
                planned.exec_binding = Some(binding.to_json());
                planned.exec_decision = Some(decision.decision.to_owned());
                planned.timeout_ms = Some(prepared.timeout_ms);
                Ok(planned)
            }
            op if SCREEN_OPERATIONS.contains(&op) => self.plan_screen(identity, request, op, cancel).await,
            op if COMPUTER_OPERATIONS.contains(&op) => self.plan_computer(identity, request, op, cancel).await,
            "node.notify" => {
                let params = object_or_empty(request.params.as_ref());
                if !valid_name(params.at("title")) {
                    refuse!("Notification title is required.");
                }
                let body = if params.at("body").is_null() { json!("") } else { params.at("body").clone() };
                Ok(plain(
                    "node.notify",
                    NOTIFY_RESOURCE,
                    "Notifications",
                    json!({"title": safe_text(params.at("title"), 120), "body": safe_text(&body, 400)}),
                    &[json!("node.notify"), json!(NOTIFY_RESOURCE)],
                ))
            }
            op if IMESSAGE_OPERATIONS.contains(&op) => self.plan_imessage(identity, peer, request, op),
            _ => refuse!("This node host does not support that operation."),
        }
    }

    async fn plan_screen(self: &Arc<Self>, identity: &[String], request: &Request, operation: &str, _cancel: &CancellationToken) -> Result<Planned> {
        if self.adapters.screen.is_none() {
            refuse!("Screen control is not available on this node.");
        }
        let params = object_or_empty(request.params.as_ref());
        let live = operation == "screen.live";
        let has_view = self.view.lock().is_some();
        if live && (!truthy(self.workspace()?.read().settings().at("computerUse")) || has_view) {
            refuse!("Live control is unavailable on this node.");
        }
        if live && !params.at("display").is_null() && !valid_name(params.at("display")) {
            refuse!("Choose a display on this node.");
        }
        let bot = request.source_bot_id.as_str();
        let session = params.at("session");
        if operation == "screen.input" && !session.is_null() {
            let host = digest(&json!(identity));
            let held = self.view_row.lock().clone();
            let events = params.at("events");
            let event_type = first_type(events).unwrap_or_default();
            let changed = || -> bool {
                let Some(held) = &held else { return true };
                let display = self.view.lock().as_ref().and_then(|view| view.display());
                held.id.as_str() != session.as_str().unwrap_or("\0")
                    || held.host != host
                    || held.source_bot_id != bot
                    || params.at("display").as_str() != display.as_deref()
                    || !params.at("frame").as_str().is_some_and(is_uuid)
                    || events.as_array().map(Vec::len) != Some(1)
                    || !["move", "click", "doubleClick", "rightClick", "text", "key", "scroll"].contains(&event_type)
                    || bk_computer::events::clean_events(events, false).map_or(true, |(cleaned, _)| cleaned.len() != 1)
            };
            if changed() {
                refuse!("The live display changed.");
            }
        } else if !live && has_view && operation != "screen.info" {
            refuse!("A live session owns this display.");
        }
        let typed = operation == "screen.input" && truthy(session) && matches!(first_type(params.at("events")), Some("text" | "key"));
        let one_off = live || typed;
        let mut tail = vec![json!(operation), json!(SCREEN_RESOURCE)];
        if one_off {
            tail.push(json!(uuid()));
        } else if truthy(session) {
            tail.push(json!("live"));
            tail.push(params.at("display").clone());
        }
        let shown = if live {
            let mut only = Map::new();
            if !params.at("display").is_null() {
                only.insert("display".into(), params.at("display").clone());
            }
            Value::Object(only)
        } else {
            params
        };
        Ok(Planned {
            grant_operation: operation.to_owned(),
            resource_id: SCREEN_RESOURCE.into(),
            resource_name: "Screen".into(),
            resource_folder: None,
            path: None,
            params: shown,
            exec_binding: None,
            exec_decision: None,
            timeout_ms: None,
            no_grant: one_off,
            scope: scope_of("node-job", identity, Some(bot), &tail),
            bound: None,
        })
    }

    async fn plan_computer(self: &Arc<Self>, identity: &[String], request: &Request, operation: &str, cancel: &CancellationToken) -> Result<Planned> {
        let Some(computer) = self.computer_use() else { refuse!("Native computer use is off on this node. Turn it on in Settings › Bot access.") };
        let given = object_or_empty(request.params.as_ref());
        let mut params = if operation == "computer.apps" { normalize_apps_args(Some(&given))? } else { given };
        let mut bound = None;
        if operation == "computer.act" || operation == "computer.step" {
            if !computer.can_preflight() {
                refuse!("This node cannot verify native input.");
            }
            let (checked, held) = computer.preflight_act(params, cancel.clone(), operation == "computer.step").await?;
            params = checked;
            bound = held;
        }
        let typed = operation == "computer.act" && ["type_text", "set_value", "hotkey", "press_key"].contains(&params.text("action").unwrap_or_default());
        let one_off = operation == "computer.step" || typed;
        let mut tail = vec![json!(operation), json!(COMPUTER_RESOURCE)];
        if one_off {
            tail.push(json!("one-off"));
            tail.push(json!(uuid()));
        }
        Ok(Planned {
            grant_operation: operation.to_owned(),
            resource_id: COMPUTER_RESOURCE.into(),
            resource_name: "Computer use".into(),
            resource_folder: None,
            path: None,
            params,
            exec_binding: None,
            exec_decision: None,
            timeout_ms: None,
            no_grant: one_off,
            scope: scope_of("node-job", identity, Some(&request.source_bot_id), &tail),
            bound,
        })
    }

    fn plan_imessage(&self, identity: &[String], peer: &Peer, request: &Request, operation: &str) -> Result<Planned> {
        let params = object_or_empty(request.params.as_ref());
        let (bot, bot_name) = (request.source_bot_id.as_str(), request.source_bot_name.as_str());
        if self.data.lock().mode == "deny" {
            let reason = "Node exec policy denies iMessage channel operations.";
            self.audit_denied(
                json!({
                    "sourceHostName": if peer.name.is_empty() { "Other computer" } else { peer.name.as_str() }, "sourceBotId": bot, "sourceBotName": bot_name,
                    "operation": operation, "resourceId": IMESSAGE_RESOURCE, "resourceName": "iMessage channel", "params": params,
                }),
                reason,
            );
            return Err(Error::new(reason));
        }
        if !self.adapters.messages.as_ref().is_some_and(|messages| messages.available()) {
            refuse!("iMessage channel operations are only available on a Mac node host.");
        }
        let planned = |params: Value| Planned {
            grant_operation: operation.to_owned(),
            resource_id: IMESSAGE_RESOURCE.into(),
            resource_name: "iMessage channel".into(),
            resource_folder: None,
            path: None,
            params,
            exec_binding: None,
            exec_decision: None,
            timeout_ms: None,
            no_grant: false,
            scope: scope_of("node-job", identity, Some(bot), &[json!(operation), json!(IMESSAGE_RESOURCE)]),
            bound: None,
        };
        let or_default = |key: &str, fallback: &str| {
            let given = params.at(key);
            if truthy(given) { given.clone() } else { json!(fallback) }
        };
        match operation {
            "channel.imessage.watch" => {
                let action = params.text("action").filter(|action| ["start", "poll", "stop"].contains(action)).unwrap_or("poll");
                let connection = safe_text(&or_default("connectionId", "default"), 80);
                let connection = if connection.is_empty() { "default".to_owned() } else { connection };
                let cursor = {
                    let number = js::to_number(params.at("cursor"));
                    if number.is_finite() { number.floor().max(0.0) } else { 0.0 }
                };
                Ok(planned(json!({"action": action, "connectionId": connection, "cursor": cursor as i64})))
            }
            "channel.imessage.presence" => {
                let Some(action) = params.text("action").filter(|action| ["typing", "typing_stop", "read"].contains(action)) else {
                    refuse!("iMessage presence needs typing, typing_stop or read.");
                };
                let chat = js::trim(&text_of(params.at("chatId"))).to_owned();
                if chat.is_empty() || chat.len() > 12 || !chat.bytes().all(|byte| byte.is_ascii_digit()) {
                    refuse!("iMessage presence needs a chat number.");
                }
                Ok(planned(json!({"connectionId": safe_text(&or_default("connectionId", ""), 80), "chatId": chat, "action": action})))
            }
            _ => {
                let chat = safe_text(&json!(text_of(params.at("chatId"))), 120);
                if chat.is_empty() {
                    refuse!("iMessage send requires chatId.");
                }
                let text = params.text("text").map(|text| js::head(text, 4000).to_owned()).unwrap_or_default();
                if js::trim(&text).is_empty() {
                    refuse!("iMessage send requires text.");
                }
                Ok(planned(json!({"connectionId": safe_text(&or_default("connectionId", ""), 80), "chatId": chat, "text": text})))
            }
        }
    }

    /// Answers what another computer sent to the node: the capabilities, a job or the control of the node.
    pub async fn receive(self: &Arc<Self>, peer: Peer, operation: &str, payload: Value) -> Result<Value> {
        if self.closing() {
            refuse!("The destination is closing.");
        }
        let identity = Self::identity(&peer)?;
        match operation {
            "capabilities" => {
                let (enabled, mode) = {
                    let data = self.data.lock();
                    (data.enabled, data.mode.clone())
                };
                if enabled
                    && mode != "deny"
                    && let Some(messages) = self.adapters.messages.clone()
                {
                    messages.ensure_status().await;
                }
                if enabled && let Some(simulators) = self.adapters.simulators.clone().filter(|simulators| simulators.enabled()) {
                    let _ = simulators.probe_environment().await;
                }
                return Ok(self.capabilities());
            }
            "simulator.rpc" => {
                {
                    let data = self.data.lock();
                    if !data.enabled {
                        refuse!("Node host mode is not enabled on this computer.");
                    }
                    if data.paused {
                        refuse!("This node host is paused.");
                    }
                }
                let Some(simulators) = self.adapters.simulators.clone().filter(|simulators| simulators.enabled()) else {
                    refuse!("Device simulators are off on this node host. Enable them in Settings › Bot access.");
                };
                if ["boot", "shutdown", "input"].contains(&text_of(payload.at("action")).as_str()) {
                    self.verify(&peer).await?;
                }
                return simulators.handle_node_rpc(payload).await;
            }
            "control.status" => return Ok(self.view_now()),
            op if op.starts_with("migrate.") => {
                return match self.adapters.conversions.clone() {
                    Some(conversions) => conversions.receive_migration(&peer, op, payload).await,
                    None => refuse!("This node host does not support that operation."),
                };
            }
            "control.submit" | "control.poll" | "control.cancel" => return self.receive_control(peer, &identity, operation, payload).await,
            _ => {}
        }
        let id = match payload.at("id").as_str() {
            Some(id) if is_uuid(id) && ["job.submit", "job.status", "job.cancel", "job.answer"].contains(&operation) => id.to_owned(),
            _ => refuse!("Invalid node job request."),
        };
        let host = digest(&json!(identity));
        let key = format!("{host}:{id}");
        let found = self.snapshot(&key);

        if found.is_none() && operation == "job.cancel" {
            if let Some(planning) = self.plans.lock().get(&key) {
                planning.controller.cancel();
            }
            let now = now_ms();
            {
                self.data.lock().add_record(json!({"id": id, "host": host, "createdAt": now + SKEW, "status": "cancelled"}), now);
            }
            self.save();
        }

        if operation == "job.submit" {
            if let Some(row) = self.snapshot(&key)
                && row.text("status") == Some("cancelled")
                && !truthy(row.at("fingerprint"))
            {
                return Ok(job_result(&row));
            }
            let request = Self::read_request(&payload)?;
            let created = safe_integer(payload.at("createdAt")).ok_or_else(|| Error::new("Invalid node job payload."))?;
            let fingerprint = digest(&json!([
                request.source_bot_id,
                request.source_bot_name,
                request.operation,
                request.resource_id,
                request.path,
                request.params.clone().unwrap_or(Value::Null),
                created
            ]));
            if let Some(row) = self.snapshot(&key)
                && row.text("fingerprint") != Some(fingerprint.as_str())
            {
                refuse!("This request ID already identifies a different job.");
            }
            if self.snapshot(&key).is_none() {
                {
                    let data = self.data.lock();
                    if !data.enabled {
                        refuse!("Node host mode is not enabled on this computer.");
                    }
                    if data.paused {
                        refuse!("This node host is paused.");
                    }
                }
                let now = now_ms();
                if created < now - WEEK || created > now + SKEW {
                    refuse!("Job timestamp is outside the retry window.");
                }
                // A second submit or a stop can arrive while the driver resolves a field. Both join one
                // plan, and the replay guard is read again before the job is published.
                let planning = {
                    let mut plans = self.plans.lock();
                    match plans.get(&key) {
                        Some(held) if held.fingerprint != fingerprint => refuse!("This request ID already identifies a different job."),
                        Some(held) => held.clone(),
                        None => {
                            let controller = CancellationToken::new();
                            let me = self.clone();
                            let (identity, peer, request, cancel) = (identity.clone(), peer.clone(), request, controller.clone());
                            let future = async move { me.plan_operation(&identity, &peer, &request, &cancel).await.map(Arc::new) }.boxed().shared();
                            let held = Arc::new(Planning { controller, fingerprint: fingerprint.clone(), future });
                            if COMPUTER_OPERATIONS.contains(&payload.text("operation").unwrap_or_default())
                                || SCREEN_OPERATIONS.contains(&payload.text("operation").unwrap_or_default())
                            {
                                plans.insert(key.clone(), held.clone());
                            }
                            held
                        }
                    }
                };
                let planned = planning.future.clone().await;
                {
                    let mut plans = self.plans.lock();
                    if plans.get(&key).is_some_and(|held| Arc::ptr_eq(held, &planning)) {
                        plans.remove(&key);
                    }
                }
                let planned = planned?;
                if let Some(prior) = self.snapshot(&key) {
                    if truthy(prior.at("fingerprint")) && prior.text("fingerprint") != Some(fingerprint.as_str()) {
                        refuse!("This request ID already identifies a different job.");
                    }
                    return Ok(job_result(&prior));
                }
                if planning.controller.is_cancelled() {
                    refuse!("This operation was aborted");
                }
                let row = Self::new_row(&id, &host, &fingerprint, &payload, &planned, &peer, created);
                {
                    self.data.lock().add_record(row, now);
                }
                if let Some(bound) = planned.bound.clone() {
                    self.keep_bound(&key, bound);
                }
                self.save();
            }
        }

        let Some(row) = self.snapshot(&key) else { refuse!("Unknown node job request.") };
        if operation == "job.status" && payload.at("liveFrame") == &Value::Bool(true) {
            let view = self.view.lock().clone();
            let mine = self.view_row.lock().as_ref().is_some_and(|held| held.id == id && held.host == host);
            if row.text("operation") != Some("screen.live") || row.text("status") != Some("completed") || !mine || view.is_none() {
                refuse!("The live display is closed.");
            }
            self.verify(&peer).await?;
            let view = match self.view.lock().clone() {
                Some(view) if self.view_row.lock().as_ref().is_some_and(|held| held.id == id && held.host == host) => view,
                _ => refuse!("The live display is closed."),
            };
            return view.read(payload.text("previous")).await;
        }
        if operation == "job.cancel" && self.view_row.lock().as_ref().is_some_and(|held| held.id == id && held.host == host) {
            let view = self.view.lock().clone();
            if let Some(view) = view {
                view.close().await;
            }
        }
        // The job goes on only when the reply is made: it says how the job stood when it was answered.
        let go_on = if operation == "job.answer" { Some(self.answer_source(&key, &payload)?) } else { None };
        if operation == "job.cancel" {
            self.cancel(&key, "Cancelled by caller.");
        }
        if matches!(operation, "job.status" | "job.submit") {
            let task = self.live.lock().get(&key).cloned();
            if let Some(task) = task {
                task.source_is_ready();
            } else if row.text("status") == Some("pending") {
                #[cfg(test)]
                tests::before_claim().await;
                if let Some(task) = self.claim(&key) {
                    run_until_it_waits(Box::pin(self.clone().process(key.clone(), task, peer))).await;
                }
            }
        }
        let waiting = self.live.lock().get(&key).cloned();
        let answer = self.answer_status(&key, operation, &payload, waiting).await;
        if let Some((job, action)) = go_on {
            let _ = job.send(action);
        }
        Ok(answer)
    }

    /// What a status request is told: when nothing changed it waits a moment for something to.
    async fn answer_status(&self, key: &str, operation: &str, payload: &Value, waiting: Option<Arc<Task>>) -> Value {
        let current = self.snapshot(key).unwrap_or(Value::Null);
        if let Some(task) = &waiting {
            let unchanged = task.sent_output.lock().as_ref() == current.get("output");
            let wait = payload.at("waitMs").as_f64().filter(|wait| wait.fract() == 0.0 && *wait >= 1.0);
            if operation == "job.status"
                && active(&current)
                && !truthy(current.at("ask"))
                && unchanged
                && let Some(wait) = wait
            {
                wait_for_job_change(task, wait as i64).await;
            }
            let current = self.snapshot(key).unwrap_or(Value::Null);
            *task.sent_output.lock() = current.get("output").cloned();
            return self.told(key, &current);
        }
        self.told(key, &current)
    }

    /// What the computer that asked is answered. That it has read a result is noted: it isn't needed for long after that.
    fn told(&self, key: &str, row: &Value) -> Value {
        if row.text("status") == Some("completed") && row.has("result") && !row.has("readAt") {
            self.edit(key, |row| row.put("readAt", now_ms()));
        }
        job_result(row)
    }

    fn read_request(payload: &Value) -> Result<Request> {
        let invalid = || Error::new("Invalid node job payload.");
        let (bot, name, operation) = (payload.at("sourceBotId"), payload.at("sourceBotName"), payload.at("operation"));
        if ![bot, name, operation].iter().all(|value| valid_name(value)) {
            return Err(invalid());
        }
        let resource = if payload.has("resourceId") { payload.at("resourceId") } else { &json!("") };
        let path = if payload.has("path") { payload.at("path") } else { &json!("") };
        let (Some(resource), Some(path)) = (resource.as_str(), path.as_str()) else { return Err(invalid()) };
        if js::len(path) > 1024 {
            return Err(invalid());
        }
        let params = if payload.has("params") {
            match payload.at("params") {
                params if params.is_object() => Some(params.clone()),
                _ => return Err(invalid()),
            }
        } else {
            None
        };
        if safe_integer(payload.at("createdAt")).is_none() {
            return Err(invalid());
        }
        Ok(Request {
            source_bot_id: js::string(bot),
            source_bot_name: js::string(name),
            operation: js::string(operation),
            resource_id: resource.to_owned(),
            path: path.to_owned(),
            params,
        })
    }

    fn new_row(id: &str, host: &str, fingerprint: &str, payload: &Value, planned: &Planned, peer: &Peer, created: i64) -> Value {
        let mut row = Map::new();
        row.insert("id".into(), json!(id));
        row.insert("host".into(), json!(host));
        row.insert("scope".into(), json!(planned.scope));
        row.insert("fingerprint".into(), json!(fingerprint));
        row.insert("operation".into(), payload.at("operation").clone());
        row.insert("grantOperation".into(), json!(planned.grant_operation));
        row.insert("resourceId".into(), json!(planned.resource_id));
        row.insert("resourceName".into(), json!(planned.resource_name));
        if let Some(folder) = planned.resource_folder.as_ref().filter(|folder| !folder.is_empty()) {
            row.insert("resourceFolder".into(), json!(folder));
        }
        if let Some(path) = &planned.path {
            row.insert("path".into(), json!(path));
        }
        row.insert("params".into(), planned.params.clone());
        if let Some(binding) = &planned.exec_binding {
            row.insert("execBinding".into(), binding.clone());
        }
        if let Some(decision) = &planned.exec_decision {
            row.insert("execDecision".into(), json!(decision));
        }
        if let Some(timeout) = planned.timeout_ms.filter(|timeout| *timeout > 0) {
            row.insert("timeoutMs".into(), json!(timeout));
        }
        if planned.no_grant {
            row.insert("noGrant".into(), json!(true));
        }
        row.insert("sourceBotId".into(), payload.at("sourceBotId").clone());
        row.insert("sourceBotName".into(), payload.at("sourceBotName").clone());
        row.insert("sourceHostName".into(), json!(peer.name));
        // The asking computer shows the approval in the chat the owner is in (it says so by sending
        // relayApproval). An older one doesn't, and the approval shows on this node as before.
        if payload.at("relayApproval") == &Value::Bool(true) {
            row.insert("askSource".into(), json!(true));
        }
        row.insert("createdAt".into(), json!(created));
        row.insert("status".into(), json!("pending"));
        Value::Object(row)
    }

    /// Keeps what the native computer tied a request to until its job starts.
    fn keep_bound(&self, key: &str, bound: Bound) {
        self.bounds.lock().insert(key.to_owned(), bound);
    }

    fn take_bound(&self, key: &str) -> Option<Bound> {
        self.bounds.lock().remove(key)
    }

    /// The owner's answer to an approval that was handed to the computer that asked (`job.answer`):
    /// the job that waits for it, and what it is to be told.
    fn answer_source(&self, key: &str, payload: &Value) -> Result<(oneshot::Sender<String>, String)> {
        let task = self.live.lock().get(key).cloned();
        let ask = self.snapshot(key).map(|row| row.at("ask").clone()).unwrap_or(Value::Null);
        let waiting = task.as_ref().is_some_and(|task| task.answer.lock().is_some());
        if !waiting || !truthy(&ask) || payload.at("askId") != ask.at("id") {
            refuse!("This approval has already closed.");
        }
        let action = payload.text("action").filter(|action| ["approve", "today", "remember", "deny"].contains(action));
        let Some(action) = action else { refuse!("Unknown approval response") };
        let Some(answer) = task.and_then(|task| task.answer.lock().take()) else { refuse!("This approval has already closed.") };
        self.edit(key, |row| row.drop_field("ask"));
        self.save();
        Ok((answer, action.to_owned()))
    }

    /// Hands an approval to the computer whose bot asked, so the owner answers it where they are and
    /// not on this node. The node still decides: the answer comes back through `job.answer` for this
    /// exact ask, and grants, policy and the exec binding are kept and checked here.
    pub(crate) async fn ask_source(&self, key: &str, task: &Arc<Task>, view: &Map) -> String {
        let (sender, receiver) = oneshot::channel();
        *task.answer.lock() = Some(sender);
        let mut ask = Map::new();
        ask.insert("id".into(), json!(uuid()));
        for name in ["title", "preview", "detail", "label", "operation", "resourceName", "targetHostName"] {
            if let Some(value) = view.get(name).filter(|value| name != "preview" || truthy(value)) {
                ask.insert(name.into(), value.clone());
            }
        }
        if !self.edit_active(key, |row| row.put("ask", Value::Object(ask))) {
            return "cancel".into();
        }
        task.wake();
        self.save();
        receiver.await.unwrap_or_else(|_| "cancel".into())
    }
}

/// Lets a job go as far as it can without waiting, so the answer to the request that started it already
/// shows the approval it asked for, and then leaves the rest to a task of its own.
async fn run_until_it_waits(mut job: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>) {
    let polled = std::future::poll_fn(|cx| std::task::Poll::Ready(job.as_mut().poll(cx))).await;
    if polled.is_pending() {
        tokio::spawn(job);
    }
}

/// Holds a status request until something about the job changes or the wait runs out. Only one request waits on a job.
pub async fn wait_for_job_change(task: &Arc<Task>, wait_ms: i64) {
    if wait_ms < 1 {
        return;
    }
    let receiver = {
        let mut wake = task.wake.lock();
        if wake.is_some() {
            return;
        }
        let (sender, receiver) = oneshot::channel();
        *wake = Some(sender);
        receiver
    };
    let _ = tokio::time::timeout(Duration::from_millis(wait_ms.min(STATUS_WAIT_MS) as u64), receiver).await;
    task.wake.lock().take();
}

/// The live display, as the job that opened it names it.
#[derive(Clone)]
pub struct LiveRow {
    pub id: String,
    pub host: String,
    pub source_bot_id: String,
}
