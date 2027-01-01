//! What a job does after it was planned: ask the person, check again, run, and write down what
//! happened. Also the owner's remote control of the node. Follows `process`, `receiveControl` and
//! `processControl` of node-host.mjs.
//!
//! Every step that can take long first checks that the job was not stopped, the node is still on and
//! not paused, and the grant still stands, so a stop, a pause or a revoked grant takes effect at once.

use std::sync::{Arc, Weak, atomic::Ordering};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms, refuse};
use bk_channels::adapters::imessage::permission_waiting_detail;
use bk_computer::{
    Signal,
    node_display::{NodeJob, NodeRow, begin_node_view},
    tree::filter_computer_apps,
};
use bk_core::Asking;
use bk_teamwork::peers::Peer;
use tokio::sync::oneshot;

use crate::{
    approvals::{COMPUTER_OPERATIONS, FILE_OPERATIONS, LIST_FILES_OPERATION, SCREEN_OPERATIONS, describe_approval, safe_text},
    exec::{Binding, Output, evaluate_exec_policy, node_which, prepare_exec_request, run_bound_exec, verify_exec_binding},
    files::{inspect_write_target, node_delete, node_mkdir, node_move, node_read_file, node_search, node_stat, node_write_file},
    host::{Closing, KEY, NodeHost, Task, WEEK, WatchState, Watcher, active, digest, next_midnight},
    jobs::{LiveRow, SKEW, is_uuid, job_result},
    listing::{Limits, list_project_files},
    live::LiveHost,
    ports::{Actor, WatchSink},
    screen::{node_screen_capture, node_screen_info, node_screen_input},
};

/// What a grant is for.
struct GrantFor {
    scope: String,
    host_name: String,
    bot_id: String,
    bot_name: String,
    operation: String,
    resource_id: String,
    resource_name: String,
}

/// An iMessage watcher's way to tell what it saw.
struct Sink {
    watcher: Arc<Watcher>,
    host: Weak<NodeHost>,
    connection: String,
    node_name: String,
}

impl WatchSink for Sink {
    fn event(&self, event: Value) {
        let mut state = self.watcher.inner.lock();
        state.seq += 1;
        let seq = state.seq;
        state.buffer.push((seq, event));
        if state.buffer.len() > 500 {
            let extra = state.buffer.len() - 500;
            state.buffer.drain(..extra);
        }
    }

    fn permission_waiting(&self, detail: &str) {
        let mut state = self.watcher.inner.lock();
        state.waiting_for_permission = true;
        state.detail = if detail.is_empty() { permission_waiting_detail(&self.node_name) } else { detail.to_owned() };
    }

    fn watching(&self) {
        self.watcher.inner.lock().waiting_for_permission = false;
    }

    fn ended(&self) {
        if let Some(host) = self.host.upgrade() {
            let mut watchers = host.watchers.lock();
            if watchers.get(&self.connection).is_some_and(|held| Arc::ptr_eq(held, &self.watcher)) {
                watchers.remove(&self.connection);
            }
        }
    }
}

fn started_ms(started: i64) -> i64 {
    now_ms() - started
}

impl NodeHost {
    /// Whether node hosting may work now.
    pub(crate) fn available(&self) -> Result<()> {
        if self.consent.as_ref().is_some_and(|consent| !(consent.connected)()) {
            refuse!("Sharing ended.");
        }
        let data = self.data.lock();
        if !data.enabled {
            refuse!("Node host mode is not enabled on this computer.");
        }
        if data.paused {
            refuse!("This node host is paused.");
        }
        Ok(())
    }

    fn has_grant(&self, scope: &str) -> bool {
        self.data.lock().has_grant(scope, now_ms())
    }

    fn allow_all(&self) -> bool {
        self.ws.upgrade().is_some_and(|ws| self.allow_all_approvals(&ws.read()))
    }

    /// What this node is called when it speaks of itself.
    pub(crate) fn node_name(&self) -> String {
        let name = self.name();
        if !name.is_empty() {
            return name;
        }
        let computer = self.adapters.link.as_ref().map(|link| link.computer_name()).unwrap_or_default();
        if computer.is_empty() { "node".into() } else { computer }
    }

    /// Asks the owner here, in the node's own card, and waits for the answer.
    async fn ask_owner(&self, id: &str, task: &Arc<Task>, view: Map) -> String {
        let asking = Asking { chat: format!("node-job-{id}"), view, cancel: task.controller.clone(), ..Asking::default() };
        let Some(ws) = self.ws.upgrade() else { return "cancel".into() };
        let answer = ws.asks.always_ask(&ws, asking, "another computer asks, and the node's own settings are the rule for that").await;
        answer.text("action").unwrap_or("cancel").to_owned()
    }

    /// Waits until the computer that asked polls again, so an orphaned approval never runs a cancelled job.
    async fn wait_for_source(&self, task: &Arc<Task>) {
        let (sender, receiver) = oneshot::channel();
        *task.source_ready.lock() = Some(sender);
        task.wake();
        let Some(ws) = self.ws.upgrade() else { return };
        ws.mark(KEY);
        drop(ws);
        let _ = receiver.await;
    }

    /// Remembers what the owner allowed for today or always.
    fn store_grant(&self, grant: GrantFor, action: &str, until: Option<i64>, update_names: bool) {
        let now = now_ms();
        let mut data = self.data.lock();
        data.grants.retain(|held| held.at("until").is_null() || held.number("until").is_some_and(|until| until > now as f64));
        match data.grants.iter_mut().find(|held| held.text("scope") == Some(grant.scope.as_str())) {
            None => data.grants.push(json!({
                "id": bk_base::uuid(), "scope": grant.scope, "sourceHostName": grant.host_name, "sourceBotId": grant.bot_id, "sourceBotName": grant.bot_name,
                "operation": grant.operation, "resourceId": grant.resource_id, "resourceName": grant.resource_name,
                "until": until.map_or(Value::Null, |until| json!(until)), "createdAt": now,
            })),
            Some(existing) if action == "remember" => {
                existing.put("until", Value::Null);
                if update_names {
                    existing.put("resourceName", grant.resource_name);
                    existing.put("sourceBotName", grant.bot_name);
                    existing.put("sourceHostName", grant.host_name);
                }
            }
            Some(existing) => {
                if let (Some(held), Some(until)) = (existing.number("until"), until) {
                    existing.put("until", held.max(until as f64) as i64);
                }
            }
        }
    }

    /// Does one job from asking to the end, and leaves its row in the state it ended in.
    pub(crate) async fn process(self: Arc<Self>, key: String, task: Arc<Task>, peer: Peer) {
        let started = now_ms();
        if let Err(error) = self.run_job(&key, &task, &peer, started).await
            && !task.is_stopped()
        {
            let message = if error.message().is_empty() { "The node host could not complete this request." } else { error.message() };
            let message = js::head(message, 360).to_owned();
            self.edit(&key, |row| {
                row.put("status", "failed");
                row.put("error", message);
            });
            self.record_completion(&key, Closing { duration_ms: Some(started_ms(started)), ..Closing::default() });
        }
        task.wake();
        self.edit(&key, |row| {
            row.drop_field("output");
            let operation = row.text("operation").unwrap_or_default().to_owned();
            if COMPUTER_OPERATIONS.contains(&operation.as_str()) || SCREEN_OPERATIONS.contains(&operation.as_str()) {
                row.drop_field("params");
                if row.text("status") != Some("completed") {
                    row.drop_field("result");
                }
            }
            if active(row) {
                row.put("status", "cancelled");
            }
        });
        self.live.lock().remove(&key);
        self.save();
    }

    fn stopped(&self, task: &Task) -> bool {
        task.is_stopped() || self.closing()
    }

    async fn run_job(self: &Arc<Self>, key: &str, task: &Arc<Task>, peer: &Peer, started: i64) -> Result<()> {
        self.available()?;
        let Some(row) = self.snapshot(key) else { return Ok(()) };
        let (operation, scope, id) = (
            row.text("operation").unwrap_or_default().to_owned(),
            row.text("scope").unwrap_or_default().to_owned(),
            row.text("id").unwrap_or_default().to_owned(),
        );
        let params = row.at("params").clone();
        let node_label = {
            let name = self.name();
            if !name.is_empty() {
                name
            } else if !peer.target_name.is_empty() {
                peer.target_name.clone()
            } else {
                "this node".into()
            }
        };
        let resolve = |value: &Value| self.resolve_exec_cwd(value);
        // Local desktop sharing never inherits a general "allow all" preference.
        let mut auto = self.consent.is_none() && self.allow_all();
        // Ending a watch asks nothing: a channel that is removed must not leave one running until someone answers.
        if operation == "channel.imessage.watch" {
            let polling = self.consent.is_some()
                && params.text("action") == Some("poll")
                && self.watchers.lock().contains_key(params.text("connectionId").unwrap_or_default());
            if params.text("action") == Some("stop") || polling {
                auto = true;
            }
        }
        if operation == "system.run" {
            let prepared = prepare_exec_request(&params, Some(&resolve))?;
            let allowlist = Value::Array(self.data.lock().allowlist.clone());
            let mode = {
                let ws = self.workspace()?;
                let state = ws.read();
                self.effective_exec_mode(&state)
            };
            let decision = evaluate_exec_policy(&prepared, &mode, &allowlist, row.text("sourceBotId").unwrap_or_default());
            if decision.decision == "deny" {
                self.edit(key, |row| {
                    row.put("status", "denied");
                    row.put("error", decision.reason.clone());
                });
                self.record_completion(key, Closing { error: Some(decision.reason), ..Closing::default() });
                return Ok(());
            }
            auto = decision.decision == "allow";
        }

        let mut action: Option<String> = None;
        let mut until: Option<i64> = None;
        if !auto && !self.has_grant(&scope) {
            let copy = describe_approval(&row, &node_label);
            let mut view = Map::new();
            view.put("kind", "permission");
            view.put("dispatch", true);
            view.put("nodeJob", true);
            view.put("title", copy.title.clone());
            if let Some(preview) = copy.preview.clone().filter(|preview| !preview.is_empty()) {
                view.put("preview", preview);
            }
            view.put("detail", copy.detail.clone());
            view.put("sourceBotName", row.at("sourceBotName").clone());
            view.put("targetBotName", node_label.clone());
            view.put("sourceHostName", peer.name.clone());
            view.put("targetHostName", node_label.clone());
            view.put("operation", row.filled("grantOperation").unwrap_or(&operation).to_owned());
            view.put("resourceId", row.at("resourceId").clone());
            view.put("resourceName", row.at("resourceName").clone());
            view.put("label", copy.label.clone());
            let chosen = if self.consent.is_some() {
                // The remote chat (even with "allow all") cannot consent for this desktop.
                self.ask_here(task, &row, &view).await?
            } else if row.yes("askSource") {
                self.ask_source(key, task, &view).await
            } else {
                self.ask_owner(&id, task, view).await
            };
            if task.is_stopped() {
                return Ok(());
            }
            if chosen == "deny" || chosen == "cancel" {
                let status = if chosen == "deny" { "denied" } else { "cancelled" };
                self.edit(key, |row| row.put("status", status));
                // Said in words, so the channel stops asking and shows why.
                if chosen == "deny" && operation.starts_with("channel.imessage.") {
                    let error = format!("iMessage access was denied on {node_label}. Pause and resume the channel to ask again.");
                    self.edit(key, |row| row.put("error", error));
                }
                self.record_completion(key, Closing::default());
                return Ok(());
            }
            if chosen == "today" {
                until = Some(next_midnight());
            }
            action = Some(chosen);
            self.wait_for_source(task).await;
        }

        let revoked = |me: &Self| !auto && action.is_none() && (task.grants_cleared.load(Ordering::SeqCst) || !me.has_grant(&scope));
        if self.stopped(task) {
            return Ok(());
        }
        self.available()?;
        if revoked(self) {
            refuse!("The node host grant expired or was revoked.");
        }
        self.edit(key, |row| row.put("status", "working"));
        self.save();
        self.verify(peer).await?;
        if self.stopped(task) {
            return Ok(());
        }
        self.available()?;
        if revoked(self) {
            refuse!("The node host grant expired or was revoked.");
        }

        if !auto
            && !row.yes("noGrant")
            && !task.grants_cleared.load(Ordering::SeqCst)
            && (action.as_deref() == Some("remember") || (action.as_deref() == Some("today") && until.is_some_and(|until| until > now_ms())))
        {
            self.store_grant(
                GrantFor {
                    scope: scope.clone(),
                    host_name: peer.name.clone(),
                    bot_id: js::string(row.at("sourceBotId")),
                    bot_name: js::string(row.at("sourceBotName")),
                    operation: row.filled("grantOperation").unwrap_or(&operation).to_owned(),
                    resource_id: js::string(row.at("resourceId")),
                    resource_name: js::string(row.at("resourceName")),
                },
                action.as_deref().unwrap_or_default(),
                until,
                true,
            );
        }

        self.check_consent(&operation).await?;
        if self.stopped(task) {
            return Ok(());
        }
        let mut exit_code = None;
        let executing = self.execute(key, task, &row, &operation, &params, &resolve, auto, action.is_some(), &mut exit_code);
        let result = if self.consent.is_some() && operation != "channel.imessage.watch" {
            tokio::select! {
                biased;
                () = task.controller.cancelled() => return Ok(()),
                answer = executing => answer?,
            }
        } else {
            executing.await?
        };
        let Some(result) = result else { return Ok(()) };
        if self.stopped(task) {
            return Ok(());
        }
        self.edit(key, |row| {
            row.put("result", result);
            row.put("status", "completed");
        });
        self.record_completion(key, Closing { exit_code, duration_ms: Some(started_ms(started)), ..Closing::default() });
        Ok(())
    }

    /// Does the work of an operation. Nothing is given back when the job was stopped meanwhile.
    #[allow(clippy::too_many_arguments)]
    async fn execute(
        self: &Arc<Self>,
        key: &str,
        task: &Arc<Task>,
        row: &Value,
        operation: &str,
        params: &Value,
        resolve: &(dyn Fn(&Value) -> Result<String> + Sync),
        auto: bool,
        asked: bool,
        exit_code: &mut Option<Value>,
    ) -> Result<Option<Value>> {
        let scope = js::string(row.at("scope"));
        let (bot_id, bot_name) = (js::string(row.at("sourceBotId")), js::string(row.at("sourceBotName")));
        let resource_id = row.at("resourceId").clone();
        let ok = |value: Value| Ok(Some(value));
        if operation == LIST_FILES_OPERATION {
            let project = {
                let ws = self.workspace()?;
                let state = ws.read();
                self.shared_project_records(&state).into_iter().find(|item| item.text("id") == resource_id.as_str())
            };
            let Some(project) = project.filter(|project| truthy(project.at("folder"))) else {
                refuse!("That project folder is no longer shared by this node host.")
            };
            let (folder, path) = (project.at("folder").clone(), row.at("path").clone());
            let listing = tokio::task::spawn_blocking(move || list_project_files(&folder, &path, Limits::default()))
                .await
                .map_err(|_| Error::system("a listing ended without an answer"))??;
            if self.stopped(task) {
                return Ok(None);
            }
            let mut out = json!({"projectId": project.at("id"), "projectName": project.at("name")});
            merge(&mut out, listing);
            return ok(out);
        }
        if FILE_OPERATIONS.contains(&operation) {
            let (folders, whole) = {
                let ws = self.workspace()?;
                let state = ws.read();
                (self.shared_folders(&state), self.data.lock().whole_computer)
            };
            let scope_of = crate::files::resolve_file_scope(&resource_id, &folders, whole)?;
            let grant = js::string(row.at("grantOperation"));
            let params = params.clone();
            let operation = operation.to_owned();
            let done = tokio::task::spawn_blocking(move || -> Result<Value> {
                let outcome = match operation.as_str() {
                    "fs.write" => {
                        let (_, overwrite) = inspect_write_target(&scope_of, &js::string(params.at("path")))?;
                        if overwrite && grant != "fs.write.overwrite" {
                            refuse!("File appeared after approval; overwrite requires a separate overwrite grant.");
                        }
                        node_write_file(&scope_of, &params)?
                    }
                    "fs.move" => {
                        let (_, overwrite) = inspect_write_target(&scope_of, &js::string(params.at("to")))?;
                        if overwrite && grant != "fs.move.overwrite" {
                            refuse!("Destination appeared after approval; overwrite requires a separate overwrite grant.");
                        }
                        node_move(&scope_of, &params)?
                    }
                    "fs.read" => node_read_file(&scope_of, &params)?,
                    "fs.mkdir" => node_mkdir(&scope_of, &params)?,
                    "fs.delete" => node_delete(&scope_of, &params)?,
                    "fs.stat" => node_stat(&scope_of, &params)?,
                    _ => node_search(&scope_of, &params)?,
                };
                let mut out = json!({"resourceId": scope_of.resource_id, "resourceName": scope_of.resource_name});
                merge(&mut out, outcome);
                Ok(out)
            })
            .await
            .map_err(|_| Error::system("a file operation ended without an answer"))??;
            return ok(done);
        }
        match operation {
            "system.which" => ok(node_which(params.at("names"))?),
            "system.run" => {
                let fresh = prepare_exec_request(params, Some(resolve))?;
                let allowlist = Value::Array(self.data.lock().allowlist.clone());
                let mode = {
                    let ws = self.workspace()?;
                    let state = ws.read();
                    self.effective_exec_mode(&state)
                };
                let recheck = evaluate_exec_policy(&fresh, &mode, &allowlist, &bot_id);
                if recheck.decision == "deny" {
                    return Err(Error::new(recheck.reason));
                }
                let Some(binding) = Binding::from_json(row.at("execBinding")) else {
                    refuse!("Shell request changed after approval (binding mismatch); refusing to run.")
                };
                verify_exec_binding(&binding, Some(params), Some(resolve))?;
                let on_output: Arc<dyn Fn(Output) + Send + Sync> = {
                    let (me, key, task) = (self.clone(), key.to_owned(), task.clone());
                    Arc::new(move |chunk: Output| {
                        me.edit(&key, |row| row.put("output", chunk.to_json()));
                        task.wake();
                    })
                };
                let timeout = row.number("timeoutMs").map_or(crate::exec::DEFAULT_TIMEOUT_MS, |timeout| timeout as u64);
                let running = run_bound_exec(&binding, timeout, Some(on_output), Some(params), Some(resolve))?;
                let killer = running.killer();
                *task.kill.lock() = Some(killer.clone());
                if task.is_stopped() {
                    killer.kill("Cancelled.");
                }
                let result = running.finish().await?;
                if self.stopped(task) {
                    return Ok(None);
                }
                *exit_code = Some(result.at("exitCode").clone());
                self.edit(key, |row| row.drop_field("output"));
                ok(result)
            }
            "screen.info" => ok(node_screen_info(self.adapters.screen.as_ref()).await?),
            "screen.live" => {
                let Some(live) = self.adapters.live.clone() else { refuse!("Live control is unavailable on this node.") };
                let host = js::string(row.at("host"));
                *self.view_row.lock() = Some(LiveRow { id: js::string(row.at("id")), host: host.clone(), source_bot_id: bot_id.clone() });
                let hosting: Arc<dyn bk_computer::node_display::NodeHost> = Arc::new(LiveHost::new(self, live));
                let wanted = NodeRow { host, source_bot_id: bot_id.clone(), display: params.text("display").map(str::to_owned) };
                match begin_node_view(hosting, wanted, Signal::of(&task.controller)).await {
                    Ok((_, shown)) => ok(shown),
                    Err(error) => {
                        *self.view_row.lock() = None;
                        Err(error)
                    }
                }
            }
            "screen.input" if truthy(params.at("session")) => {
                let held = self.view_row.lock().clone();
                let view = self.view.lock().clone();
                let (Some(held), Some(view)) = (held, view) else { refuse!("The live display is closed.") };
                if Some(held.id.as_str()) != params.text("session") {
                    refuse!("The live display is closed.");
                }
                let job = NodeJob {
                    host: held.host,
                    source_bot_id: held.source_bot_id,
                    display: js::string(params.at("display")),
                    frame: js::string(params.at("frame")),
                    events: params.list("events").to_vec(),
                };
                let guard = {
                    let (me, task, scope) = (self.clone(), task.clone(), scope.clone());
                    move || -> Result<()> {
                        me.available()?;
                        if task.grants_cleared.load(Ordering::SeqCst) || (!me.allow_all() && !asked && !me.has_grant(&scope)) {
                            refuse!("Screen access changed.");
                        }
                        Ok(())
                    }
                };
                ok(view.send(&job, &Signal::of(&task.controller), &guard).await?)
            }
            "screen.capture" => {
                if self.view.lock().is_some() {
                    refuse!("A live session owns this display.");
                }
                ok(node_screen_capture(self.adapters.screen.as_ref(), params).await?)
            }
            "screen.input" => {
                if self.view.lock().is_some() {
                    refuse!("A live session owns this display.");
                }
                ok(node_screen_input(self.adapters.screen.as_ref(), self.adapters.injector.as_ref(), params).await?)
            }
            op if COMPUTER_OPERATIONS.contains(&op) => {
                let Some(computer) = self.computer_use() else { refuse!("Native computer use is off on this node.") };
                let actor = {
                    let (me, task, scope, held) = (self.clone(), task.clone(), scope.clone(), computer.clone());
                    Actor {
                        bot_id: bot_id.clone(),
                        bot_name: bot_name.clone(),
                        cancel: task.controller.clone(),
                        unasked: !asked,
                        check_active: Arc::new(move || {
                            if task.controller.is_cancelled() {
                                refuse!("This operation was aborted");
                            }
                            me.available()?;
                            let same = me.computer_use().is_some_and(|now| Arc::ptr_eq(&now, &held));
                            if me.closing() || !same || (!auto && !asked && (task.grants_cleared.load(Ordering::SeqCst) || !me.has_grant(&scope))) {
                                refuse!("Native computer access was revoked.");
                            }
                            Ok(())
                        }),
                    }
                };
                match op {
                    "computer.apps" => {
                        let found = computer.apps(params.clone(), actor).await?;
                        let counted = found.is_object() && found.at("omittedBackground").is_number() && found.at("totalCount").is_number();
                        ok(if counted { found } else { filter_computer_apps(&found, Some(params))? })
                    }
                    "computer.observe" => ok(computer.observe(params.clone(), actor).await?),
                    _ => {
                        let bound = task.bound.lock().take();
                        ok(computer.act(params.clone(), bound, actor).await?)
                    }
                }
            }
            "node.notify" => {
                if let Some(notifier) = self.adapters.notifier.clone() {
                    notifier.notify(&js::string(params.at("title")), &js::string(params.at("body"))).await?;
                } else if self.consent.is_some() && !self.workspace()?.host.notify(params.clone()) {
                    refuse!("Notifications are unavailable.");
                }
                ok(json!({"delivered": true, "title": params.at("title")}))
            }
            "channel.imessage.watch" => self.imessage_watch(params, asked).await.map(Some),
            "channel.imessage.send" => self.imessage_send(params).await.map(Some),
            "channel.imessage.presence" => self.imessage_presence(params).await.map(Some),
            _ => refuse!("Unsupported node operation."),
        }
    }

    fn imessage_allowed(&self) -> Result<Arc<dyn crate::ports::Messages>> {
        if self.data.lock().mode == "deny" {
            refuse!("Node exec policy denies iMessage channel operations.");
        }
        self.adapters.messages.clone().ok_or_else(|| Error::new("iMessage channel operations are only available on a Mac node host."))
    }

    async fn imessage_watch(self: &Arc<Self>, params: &Value, asked: bool) -> Result<Value> {
        let messages = self.imessage_allowed()?;
        let node_name = self.node_name();
        let connection = js::string(params.at("connectionId"));
        let cursor = params.at("cursor").as_u64().unwrap_or(0);
        if params.text("action") == Some("stop") {
            let existing = self.watchers.lock().remove(&connection);
            if let Some(handle) = existing.and_then(|watcher| watcher.handle.lock().take()) {
                handle.stop();
            }
            return Ok(json!({"running": false, "nodeName": node_name, "events": [], "cursor": cursor}));
        }
        let held = self.watchers.lock().get(&connection).cloned();
        let watcher = match held {
            Some(watcher) => watcher,
            None => {
                if self.consent.is_some() && !asked {
                    refuse!("Approve a new iMessage connection on this Mac.");
                }
                // The numbers go on from the clock, so a watch that started again counts past what the channel read before.
                let first = WatchState { seq: now_ms() as u64, ..WatchState::default() };
                let watcher = Arc::new(Watcher { inner: first.into(), handle: Default::default() });
                let sink =
                    Arc::new(Sink { watcher: watcher.clone(), host: Arc::downgrade(self), connection: connection.clone(), node_name: node_name.clone() });
                let handle = messages.start_watch(&connection, &node_name, sink).await?;
                *watcher.handle.lock() = Some(handle);
                let previous = self.watchers.lock().insert(connection.clone(), watcher.clone());
                if let Some(old) = previous.and_then(|watcher| watcher.handle.lock().take()) {
                    old.stop();
                }
                if self.consent.is_some() && self.available().is_err() {
                    self.stop_watchers();
                    refuse!("Sharing ended.");
                }
                watcher
            }
        };
        let status = messages.ensure_status().await;
        let mut state = watcher.inner.lock();
        // A channel whose computer started over asks from 0. It isn't given what it already has again.
        state.read = state.read.max(cursor.min(state.seq));
        let events: Vec<Value> = state.buffer.iter().filter(|(seq, _)| *seq > state.read).map(|(_, event)| event.clone()).collect();
        let mut out = json!({"running": true, "nodeName": node_name, "cursor": state.seq, "events": events, "imsg": status});
        if state.waiting_for_permission {
            out.put("waitingForPermission", true);
            out.put("detail", if state.detail.is_empty() { permission_waiting_detail(&node_name) } else { state.detail.clone() });
        }
        Ok(out)
    }

    async fn imessage_send(&self, params: &Value) -> Result<Value> {
        let messages = self.imessage_allowed()?;
        let node_name = self.node_name();
        let sent = messages.send(&js::string(params.at("chatId")), &js::string(params.at("text")), &node_name).await?;
        let mut out = json!({"nodeName": node_name});
        match sent.as_object() {
            Some(fields) => {
                for (name, value) in fields {
                    out.put(name, value.clone());
                }
            }
            None => out.put("ok", true),
        }
        if truthy(sent.at("waitingForPermission")) && !truthy(sent.at("detail")) {
            out.put("detail", permission_waiting_detail(&node_name));
        }
        Ok(out)
    }

    async fn imessage_presence(&self, params: &Value) -> Result<Value> {
        let messages = self.imessage_allowed()?;
        let status = messages.ensure_status().await;
        let done = messages.presence(&js::string(params.at("action")), &js::string(params.at("chatId")), status).await?;
        let mut out = json!({"nodeName": self.node_name()});
        merge(&mut out, done);
        Ok(out)
    }

    // ── the owner's control of the node ─────────────────────────────────────────────────────────

    /// Owner-only remote management of the node, over the owner's own computers. It uses the same
    /// approval and grant model as jobs, with a grant namespace of its own, so a job grant never grows
    /// into control.
    pub async fn receive_control(self: &Arc<Self>, peer: Peer, identity: &[String], operation: &str, payload: Value) -> Result<Value> {
        let id = match payload.at("id").as_str() {
            Some(id) if is_uuid(id) => id.to_owned(),
            _ => refuse!("Invalid remote node control request."),
        };
        let host = digest(&json!(identity));
        let key = format!("{host}:{id}");
        let mut found = self.snapshot(&key).filter(|row| row.text("kind") == Some("control"));
        if found.is_none() && operation == "control.cancel" {
            let now = now_ms();
            {
                let row = json!({"id": id, "host": host, "kind": "control", "createdAt": now + SKEW, "status": "cancelled"});
                self.data.lock().add_record(row, now);
            }
            self.save();
            found = self.snapshot(&key);
        }
        if operation == "control.submit" {
            if let Some(row) = &found
                && row.text("status") == Some("cancelled")
                && !truthy(row.at("fingerprint"))
            {
                return Ok(job_result(row));
            }
            let action = safe_text(payload.at("action"), 32);
            let project_id = safe_text(payload.at("projectId"), 160);
            let grant_id = safe_text(payload.at("grantId"), 160);
            let rename_to = safe_text(payload.at("name"), 80);
            let created = payload.at("createdAt").as_f64().filter(|at| at.fract() == 0.0 && at.abs() <= 9_007_199_254_740_991.0).map(|at| at as i64);
            let (true, Some(created)) = (["pause", "resume", "share", "unshare", "revoke", "rename", "disconnect"].contains(&action.as_str()), created) else {
                refuse!("Invalid remote node control payload.");
            };
            if (action == "share" || action == "unshare") && project_id.is_empty() {
                refuse!("Choose a project to share or unshare.");
            }
            if action == "rename" && rename_to.is_empty() {
                refuse!("Give the node host a name.");
            }
            let fingerprint = digest(&json!(["control", action, project_id, grant_id, rename_to, created]));
            if let Some(row) = &found
                && row.text("fingerprint") != Some(fingerprint.as_str())
            {
                refuse!("This request ID already identifies a different control action.");
            }
            if found.is_none() {
                if !self.data.lock().enabled {
                    refuse!("Node host mode is not enabled on this computer.");
                }
                let now = now_ms();
                if created < now - WEEK || created > now + SKEW {
                    refuse!("Control request timestamp is outside the retry window.");
                }
                let resource_id = [&project_id, &grant_id, &action].into_iter().find(|text| !text.is_empty()).cloned().unwrap_or_default();
                let project = if project_id.is_empty() {
                    None
                } else {
                    self.workspace()?.read().docs(bk_state::Docs::Projects).iter().find(|item| item.text("id") == Some(project_id.as_str())).cloned()
                };
                if action == "share" && !project.as_ref().is_some_and(|project| truthy(project.at("folder"))) {
                    refuse!("That project has no folder to share.");
                }
                let resource_name = match action.as_str() {
                    "share" | "unshare" => {
                        project.as_ref().map(|project| js::string(project.at("name"))).filter(|name| !name.is_empty()).unwrap_or_else(|| project_id.clone())
                    }
                    "rename" => rename_to.clone(),
                    "revoke" => {
                        if grant_id.is_empty() {
                            "all grants".into()
                        } else {
                            grant_id.clone()
                        }
                    }
                    _ => {
                        let name = self.name();
                        if name.is_empty() { "this node".into() } else { name }
                    }
                };
                // A namespace of its own: regular node-job grants never grow into remote node control.
                let mut parts = vec![json!("node-control")];
                parts.extend(identity.iter().map(|part| json!(part)));
                parts.extend([json!(action), json!(resource_id)]);
                let row = json!({
                    "id": id, "host": host, "kind": "control", "scope": digest(&Value::Array(parts)), "fingerprint": fingerprint,
                    "operation": format!("node.{action}"), "controlAction": action, "projectId": project_id, "grantId": grant_id, "renameTo": rename_to,
                    "resourceId": resource_id, "resourceName": resource_name, "sourceBotId": "owner-host", "sourceBotName": peer.name, "sourceHostName": peer.name,
                    "createdAt": created, "status": "pending",
                });
                {
                    self.data.lock().add_record(row, now);
                }
                self.save();
            }
        }
        let Some(row) = self.snapshot(&key) else { refuse!("Unknown remote node control request.") };
        if operation == "control.cancel" && active(&row) {
            self.cancel(&key, "Cancelled.");
        }
        let task = self.live.lock().get(&key).cloned();
        if matches!(operation, "control.poll" | "control.submit")
            && let Some(task) = &task
        {
            task.source_is_ready();
        }
        let row = self.snapshot(&key).unwrap_or(row);
        if row.text("status") == Some("pending") && !self.live.lock().contains_key(&key) {
            let task = Arc::new(Task::default());
            self.live.lock().insert(key.clone(), task.clone());
            let me = self.clone();
            let spawned = key.clone();
            tokio::spawn(async move { me.process_control(spawned, task, peer).await });
        }
        Ok(job_result(&self.snapshot(&key).unwrap_or(row)))
    }

    async fn process_control(self: Arc<Self>, key: String, task: Arc<Task>, peer: Peer) {
        if let Err(error) = self.run_control(&key, &task, &peer).await
            && !task.is_stopped()
        {
            let message = if error.message().is_empty() { "The node host could not complete this control request." } else { error.message() };
            let message = js::head(message, 360).to_owned();
            self.edit(&key, |row| {
                row.put("status", "failed");
                row.put("error", message);
            });
            self.record_completion(&key, Closing::default());
        }
        self.edit(&key, |row| {
            if active(row) {
                row.put("status", "cancelled");
            }
        });
        self.live.lock().remove(&key);
        self.save();
    }

    async fn run_control(self: &Arc<Self>, key: &str, task: &Arc<Task>, peer: &Peer) -> Result<()> {
        let enabled = || -> Result<()> {
            if !self.data.lock().enabled {
                refuse!("Node host mode is not enabled on this computer.");
            }
            Ok(())
        };
        enabled()?;
        let Some(row) = self.snapshot(key) else { return Ok(()) };
        let (scope, id, action) = (js::string(row.at("scope")), js::string(row.at("id")), js::string(row.at("controlAction")));
        let node_label = {
            let name = self.name();
            if !name.is_empty() {
                name
            } else if !peer.target_name.is_empty() {
                peer.target_name.clone()
            } else {
                "this node".into()
            }
        };
        let resource_name = js::string(row.at("resourceName"));
        let summary = match action.as_str() {
            "pause" => format!("pause node host {node_label}"),
            "resume" => format!("resume node host {node_label}"),
            "share" => format!("share project {resource_name} on {node_label}"),
            "unshare" => format!("stop sharing project {resource_name} on {node_label}"),
            "revoke" if truthy(row.at("grantId")) => format!("revoke grant {} on {node_label}", js::string(row.at("grantId"))),
            "revoke" => format!("revoke all node grants on {node_label}"),
            "rename" => format!("rename node host {node_label} to {}", js::string(row.at("renameTo"))),
            _ => format!("disconnect node host {node_label}"),
        };
        let allow_all = self.allow_all();
        let mut decision: Option<String> = None;
        let mut until: Option<i64> = None;
        if !allow_all && !self.has_grant(&scope) {
            let mut view = Map::new();
            view.put("kind", "permission");
            view.put("dispatch", true);
            view.put("nodeJob", true);
            view.put("title", format!("{} wants to {summary}", peer.name));
            view.put("detail", format!("Remote node control: {}\nFrom your host: {}", js::string(row.at("operation")), peer.name));
            view.put("sourceBotName", peer.name.clone());
            view.put("targetBotName", node_label.clone());
            view.put("sourceHostName", peer.name.clone());
            view.put("targetHostName", node_label.clone());
            view.put("operation", row.at("operation").clone());
            view.put("resourceId", row.at("resourceId").clone());
            view.put("resourceName", row.at("resourceName").clone());
            view.put("label", "Allow for today and Always allow apply only to this remote control action from this same-owner computer.");
            let chosen = self.ask_owner(&id, task, view).await;
            if task.is_stopped() {
                return Ok(());
            }
            if chosen == "deny" || chosen == "cancel" {
                let status = if chosen == "deny" { "denied" } else { "cancelled" };
                self.edit(key, |row| row.put("status", status));
                self.record_completion(key, Closing::default());
                return Ok(());
            }
            if chosen == "today" {
                until = Some(next_midnight());
            }
            decision = Some(chosen);
            self.wait_for_source(task).await;
        }
        let revoked = |me: &Self| !allow_all && decision.is_none() && (task.grants_cleared.load(Ordering::SeqCst) || !me.has_grant(&scope));
        if self.stopped(task) {
            return Ok(());
        }
        enabled()?;
        if revoked(self) {
            refuse!("The remote control grant expired or was revoked.");
        }
        self.edit(key, |row| row.put("status", "working"));
        self.save();
        self.verify(peer).await?;
        if self.stopped(task) {
            return Ok(());
        }
        if revoked(self) {
            refuse!("The remote control grant expired or was revoked.");
        }
        if !task.grants_cleared.load(Ordering::SeqCst)
            && (decision.as_deref() == Some("remember") || (decision.as_deref() == Some("today") && until.is_some_and(|until| until > now_ms())))
        {
            self.store_grant(
                GrantFor {
                    scope: scope.clone(),
                    host_name: peer.name.clone(),
                    bot_id: "owner-host".into(),
                    bot_name: peer.name.clone(),
                    operation: js::string(row.at("operation")),
                    resource_id: js::string(row.at("resourceId")),
                    resource_name: resource_name.clone(),
                },
                decision.as_deref().unwrap_or_default(),
                until,
                false,
            );
        }
        let view = match action.as_str() {
            "pause" => self.set_paused(true),
            "resume" => self.set_paused(false),
            "share" => self.share_project(&js::string(row.at("projectId")), true)?,
            "unshare" => self.share_project(&js::string(row.at("projectId")), false)?,
            "revoke" => self.revoke_grant(row.filled("grantId"))?,
            "rename" => self.rename(row.at("renameTo"))?,
            "disconnect" => self.disconnect(Some(key)),
            _ => refuse!("Unknown remote node control action."),
        };
        if self.stopped(task) {
            return Ok(());
        }
        self.edit(key, |row| {
            row.put("result", json!({"action": action, "nodeHost": view}));
            row.put("status", "completed");
        });
        self.record_completion(key, Closing::default());
        Ok(())
    }
}

/// Adds the fields of an object to another, after its own.
fn merge(into: &mut Value, from: Value) {
    if let (Some(into), Value::Object(from)) = (into.as_object_mut(), from) {
        for (name, value) in from {
            into.insert(name, value);
        }
    }
}
