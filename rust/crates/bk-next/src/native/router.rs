//! Dispatch only calls present in this turn's catalog. A provider name or a guessed
//! session prefix never confers authority. Mutations are fenced before execution.
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};

use bk_proto::session::{Spec, ToolCard};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::{files, shell};
use crate::{
    ask_card::{display_value, hook_ask_card},
    bridge::input_schema,
    failure::{Failure, Outcome},
    host::Host,
    rules::{Effect, NATIVE_READ_TOOLS},
    session::Session,
    turn::content_text,
};

/// How the answer to a call that failed begins.
pub(super) const FAILED: &str = "Tool failed: ";

#[derive(Clone)]
enum Handler {
    Shell,
    File(Option<Arc<super::projection::History>>),
    Workspace(String, Option<Arc<Program>>),
    Mcp(Arc<super::mcp::Tool>),
    /// Nothing runs. The model is told why and can go on.
    Refused(String),
}

#[derive(Default)]
pub(super) struct Router {
    pub(super) schemas: Vec<Value>,
    servers: Vec<super::mcp::Server>,
    handlers: HashMap<String, Handler>,
}

pub(super) struct Call {
    pub(super) provider_id: String,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) args: Value,
    /// The preceding text of this sample belongs to the first outer call that actually starts.
    pub(super) phase: Option<&'static str>,
    handler: Handler,
    after: Option<CancellationToken>,
}

/// Private dispatch table for a single turn. The interpreter has no authority of
/// its own. Each nested call goes through the same admission, hooks, audit and
/// cancellation path as a normal native call.
pub(crate) struct Program {
    pub(crate) tools: Vec<crate::codemode::ToolDef>,
    handlers: HashMap<String, (String, Handler)>,
    external: std::sync::atomic::AtomicBool,
    /// What the last program came to, for the next one of this turn. It goes with the turn.
    previous: std::sync::Mutex<Option<Previous>>,
}

struct Previous {
    revision: u64,
    stored: std::time::Instant,
    value: Arc<str>,
}

impl Program {
    /// A reduction is a turn-local convenience only. Expiration does not
    /// interrupt the turn or make the underlying operation safe to repeat.
    pub(crate) fn recall(&self, revision: u64) -> Arc<str> {
        let mut saved = crate::host::lock(&self.previous);
        if let Some(previous) = saved.as_ref()
            && previous.revision == revision
            && previous.stored.elapsed() < std::time::Duration::from_secs(300)
        {
            return previous.value.clone();
        }
        *saved = None;
        Arc::default()
    }

    pub(crate) fn remember(&self, revision: u64, value: String) {
        *crate::host::lock(&self.previous) = Some(Previous { revision, stored: std::time::Instant::now(), value: value.into() });
    }

    pub(crate) fn revoke(&self) {
        *crate::host::lock(&self.previous) = None;
    }

    /// Workspace and MCP grants can change independently of the folder. Never
    /// sign a reduction containing their results for local history replay.
    pub(crate) fn external_call(&self) {
        self.external.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub(crate) fn parallel(&self, name: &str, admission: Option<(&Session, &Spec)>) -> bool {
        let Some((real, Handler::File(_))) = self.handlers.get(name) else { return false };
        NATIVE_READ_TOOLS.contains(&real.as_str())
            && admission.is_none_or(|(session, spec)| {
                let planning = session.lock().plan_mode;
                spec.plugin_hooks.is_empty() && !spec.sources_only && !planning && session.base_effect(spec, real) == Effect::Allow
            })
    }

    pub(crate) async fn invoke(
        &self,
        session: &Arc<Session>,
        host: &Arc<Host>,
        spec: &Spec,
        turn: &str,
        request: (String, Value),
        stop: &CancellationToken,
    ) -> Result<String, String> {
        let (key, args) = request;
        let (name, handler) = self.handlers.get(&key).ok_or("Unknown program tool.")?;
        let id = if matches!(handler, Handler::Shell) && args["background"] == true {
            format!("job_bk_{}", bk_base::uuid())
        } else {
            format!("cm_{}", bk_base::uuid())
        };
        if matches!(handler, Handler::Mcp(_)) || args["background"] == true || name == "read" && args.get("snapshot").is_some() {
            self.external_call();
        }
        let call = Call { provider_id: id.clone(), id, name: name.clone(), handler: handler.clone(), args, phase: None, after: None };
        call.run(session, host, spec, turn, stop, true).await
    }
}

fn available(spec: &Spec, plan: bool, name: &str) -> bool {
    !spec.sources_only && (!plan || NATIVE_READ_TOOLS.contains(&name)) && spec.profile_tools.as_ref().is_none_or(|tools| tools.iter().any(|tool| tool == name))
}

impl Router {
    fn add(&mut self, schema: Value, handler: Handler) -> Outcome<()> {
        let Some(name) = schema["name"].as_str().filter(|s| !s.is_empty()) else {
            return Err(Failure::new("A tool is missing its name."));
        };
        if self.handlers.insert(name.to_owned(), handler).is_some() {
            return Err(Failure::new("Two tools have the same name."));
        }
        self.schemas.push(schema);
        Ok(())
    }

    pub(super) fn new(session: &Session, spec: &Spec) -> Outcome<Self> {
        let plan = session.lock().plan_mode;
        Self::catalog(spec, plan, &session.bridge, session.bridge_tools(spec, plan))
    }

    /// Only the immutable built-in definitions are shared. Every turn takes
    /// its own policy snapshot, bridge names, tool cards and dispatch table.
    pub(super) fn catalog(spec: &Spec, plan: bool, bridge: &str, tools: Vec<ToolCard>) -> Outcome<Self> {
        let local = super::local_schemas();
        let capacity = local.len() + tools.len();
        let mut router = Self { schemas: Vec::with_capacity(capacity), handlers: HashMap::with_capacity(capacity), servers: Vec::new() };
        for schema in local {
            if available(spec, plan, schema["name"].as_str().unwrap_or_default()) {
                let handler = if schema["name"] == "shell" { Handler::Shell } else { Handler::File(None) };
                router.add(schema.clone(), handler)?;
            }
        }
        for tool in tools {
            // Move the normalized parameter tree into the request. json! would
            // serialize that tree back into a second owned Value.
            let mut schema = Map::with_capacity(5);
            schema.insert("type".into(), "function".into());
            schema.insert("name".into(), format!("{bridge}_{}", tool.name).into());
            schema.insert("parameters".into(), input_schema(&tool));
            schema.insert("description".into(), tool.description.into());
            schema.insert("strict".into(), false.into());
            router.add(Value::Object(schema), Handler::Workspace(tool.name, None))?;
        }
        Ok(router)
    }

    pub(super) fn project_history(&mut self, session: &Session, spec: &Spec, input: &[Value], prompt: &str, access: Option<&str>) {
        let Some(Handler::File(views)) = self.handlers.get_mut("read") else { return };
        let Some(schema) = self.schemas.iter_mut().find(|s| s["name"] == "read") else { return };
        let revision = {
            let state = session.lock();
            if state.plan_mode {
                return;
            }
            let Some(turn) = state.live.turn.as_ref() else { return };
            turn.steers.revision
        };
        if let Some(history) = super::projection::History::prepare(spec, input, prompt, access, revision) {
            *views = Some(Arc::new(history));
            schema["parameters"]["properties"]["snapshot"] = json!({"type":"string",
                "description":"Optional handle from an earlier filtered read. With that same filePath only, show the saved result, never the current file."});
        }
    }

    pub(super) fn projected(&self, session: &Session, body: &Value) -> Option<Value> {
        let Handler::File(Some(history)) = self.handlers.get("read")? else { return None };
        let revision = session.lock().live.turn.as_ref()?.steers.revision;
        history.project(body, revision)
    }

    pub(super) async fn discover(&mut self, session: &Arc<Session>, spec: &Spec, scope: Option<(&str, &str)>, cancel: &CancellationToken) -> Outcome<usize> {
        let servers = session.native_servers(spec, scope, cancel).await;
        let hits = servers.iter().filter(|s| s.cached).count();
        self.apply_servers(session, spec, &servers)?;
        if scope.is_some() {
            self.servers = servers
        }
        Ok(hits)
    }

    pub(super) async fn refresh(&mut self, session: &Session, spec: &Spec, cancel: &CancellationToken) -> Outcome<bool> {
        let mut changed = false;
        for server in &mut self.servers {
            changed |= server.refresh(session, cancel).await?;
        }
        if !changed {
            return Ok(false);
        }
        let mut next = Self::new(session, spec)?;
        next.apply_servers(session, spec, &self.servers)?;
        if crate::codemode_enabled(spec, session.lock().plan_mode) {
            next.enforce_code_mode(&session.bridge)?;
        }
        next.servers = std::mem::take(&mut self.servers);
        *self = next;
        Ok(true)
    }

    fn apply_servers(&mut self, session: &Session, spec: &Spec, servers: &[super::mcp::Server]) -> Outcome<()> {
        for server in servers {
            for card in server.tools.iter() {
                let Some(raw) = card["name"].as_str().filter(|name| !name.is_empty() && !name.chars().any(char::is_control)) else { continue };
                let name = format!("{}_{}", server.name, raw.replace(|c: char| !c.is_ascii_alphanumeric() && c != '-', "_"));
                if !available(spec, session.lock().plan_mode, &name) || session.base_effect(spec, &name) == Effect::Deny {
                    continue;
                }
                // Never display or ask for one server and run another.
                let owner = spec.mcp_servers.keys().filter(|k| name.starts_with(&format!("{k}_"))).max_by_key(|s| s.len());
                if owner != Some(&server.name) || name.starts_with(&format!("{}_", session.bridge)) {
                    continue;
                }
                let parameters = if card["inputSchema"].is_object() { crate::bridge::typed_schema(&card["inputSchema"]) } else { json!({"type":"object"}) };
                let schema = json!({"type":"function","name":name,"parameters":parameters,"strict":false,
                    "description":session.scrub(card["description"].as_str().unwrap_or_default())});
                self.add(schema, Handler::Mcp(server.bind(raw.to_owned())))?;
            }
        }
        Ok(())
    }

    /// The file and shell tools stay beside `execute`: one of them alone costs less than a program
    /// around it, and its text needs no quoting inside JavaScript. A program reaches them too.
    /// Everything else is behind `execute`. Filtering only the wire definitions would still allow
    /// a stale or fabricated direct call to run, so the handlers go as well.
    pub(super) fn enforce_code_mode(&mut self, bridge: &str) -> Outcome<()> {
        let entry = format!("{bridge}_execute");
        let missing = || Failure::new("Code Mode requires the execute tool.");
        if !matches!(self.handlers.get(&entry), Some(Handler::Workspace(tool,None)) if tool == "execute") {
            return Err(missing());
        }
        let mut program = Program { tools: Vec::new(), handlers: HashMap::new(), external: false.into(), previous: Default::default() };
        let mut execute = None;
        let mut direct = Vec::new();
        for mut schema in std::mem::take(&mut self.schemas) {
            let name = schema["name"].as_str().ok_or_else(missing)?.to_owned();
            if name == entry {
                execute = Some(schema);
                continue;
            }
            let handler = self.handlers.get(&name).ok_or_else(missing)?.clone();
            // The session's existing program dispatcher owns the workspace namespace.
            if matches!(handler, Handler::Workspace(..)) {
                continue;
            }
            let mut key = name.clone();
            if key.starts_with("botkins_") {
                // An MCP server named botkins cannot shadow a workspace tool.
                while key.starts_with("botkins_") || self.handlers.contains_key(&key) || program.handlers.contains_key(&key) {
                    key.insert_str(0, "mcp_");
                }
            }
            let description = schema["description"].as_str().unwrap_or_default().to_owned();
            let local = matches!(handler, Handler::Shell | Handler::File(_));
            program.tools.push(crate::codemode::ToolDef {
                // The built-in file tools return a string. A server's input
                // schema alone says nothing about its output.
                output: (bk_base::experiments::enabled("rich-search") && matches!(handler, Handler::File(_))).then(|| json!({"type":"string"})),
                name: key.clone(),
                description: description.clone(),
                input: if local { schema["parameters"].clone() } else { schema["parameters"].take() },
            });
            program.handlers.insert(key, (name, handler.clone()));
            if local {
                schema["description"] = json!(format!("{description} For one call alone. Use execute for two or more calls."));
                direct.push((schema, handler));
            }
        }
        self.handlers.clear();
        let mut execute = execute.ok_or_else(missing)?;
        let when = if direct.is_empty() {
            "Run a JavaScript program body in Code Mode."
        } else {
            "Run a JavaScript program body in Code Mode. Use it whenever you are about to make two or more tool calls, to filter a large result, and for every tool that is not offered directly."
        };
        execute["description"] = json!(format!(
            "{when} Use search('keyword').items for exact signatures, await tools.NAME({{...}}), and return only the needed values. `previous` holds the whole return value of your last program in this turn. No imports, network, timers or direct file access. Up to 32 calls including search and 16 KiB output."
        ));
        for (schema, handler) in direct {
            self.add(schema, handler)?;
        }
        self.add(execute, Handler::Workspace("execute".into(), Some(Arc::new(program))))
    }

    pub(super) fn local_reduction(&self, name: &str) -> bool {
        matches!(self.handlers.get(name), Some(Handler::Workspace(_,Some(program))) if !program.external.load(std::sync::atomic::Ordering::Relaxed))
    }

    #[cfg(test)]
    pub(super) fn program_left_the_folder(&self) {
        for handler in self.handlers.values() {
            if let Handler::Workspace(_, Some(program)) = handler {
                program.external_call();
            }
        }
    }

    pub(super) fn program_name(&self) -> Option<&str> {
        self.handlers.iter().find_map(|(name, handler)| matches!(handler, Handler::Workspace(tool,_) if tool == "execute").then_some(name.as_str()))
    }

    pub(super) fn local_allowed(&self, name: &str) -> bool {
        matches!(self.handlers.get(name), Some(Handler::Shell | Handler::File(_)))
    }

    /// Why a tool isn't there, with the names that are: a wrong name is most often a near miss.
    fn absent(&self, name: &str) -> String {
        let shown = bk_base::js::head(name, 80);
        if self.handlers.values().any(|handler| matches!(handler, Handler::Workspace(_, Some(_)))) {
            return format!("{shown} can't be called directly. Call execute and use tools.NAME inside its program.");
        }
        let mut names: Vec<&str> = self.handlers.keys().map(String::as_str).collect();
        names.sort_unstable();
        // A long catalog costs more than it helps. The model has the definitions anyway.
        let list = if names.is_empty() || names.len() > 40 { String::new() } else { format!(" Available: {}.", names.join(", ")) };
        format!("There is no tool named {shown} in this turn.{list}")
    }

    /// Validate the entire batch before starting any of it. A duplicate on a
    /// later sampling step must never run a command or commit an edit twice.
    /// A wrong name or unreadable arguments refuse that one call.
    pub(super) fn calls(&self, items: &mut [Value], seen: &mut HashSet<String>) -> Outcome<Vec<Call>> {
        let invalid = || Failure::new("The model returned an invalid tool call.");
        items
            .iter_mut()
            .filter(|v| v["type"] == "function_call")
            .map(|item| {
                // The filter cache delimits keys with NUL. Control characters
                // must never become part of an event, approval or cache key.
                let id = item["call_id"]
                    .as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 1024
                            && !s.starts_with("job_bk_")
                            && !s.starts_with(super::HISTORY_CALL_PREFIX)
                            && !s.chars().any(char::is_control)
                    })
                    .ok_or_else(invalid)?
                    .to_owned();
                let name = item["name"].as_str().ok_or_else(invalid)?.to_owned();
                if !seen.insert(id.clone()) {
                    return Err(invalid());
                }
                let args = item["arguments"].as_str().and_then(|text| serde_json::from_str(text).ok()).filter(Value::is_object);
                let handler = match (self.handlers.get(&name), &args) {
                    (Some(handler), Some(_)) => handler.clone(),
                    (Some(_), None) => Handler::Refused(format!("The arguments of {name} were not a JSON object, so it did not run.")),
                    (None, _) => Handler::Refused(self.absent(&name)),
                };
                let args = args.unwrap_or_else(|| {
                    // The conversation goes back to a provider that may read the arguments again.
                    item["arguments"] = json!("{}");
                    json!({})
                });
                let job = matches!(handler, Handler::Shell) && args["background"] == true;
                Ok(Call {
                    id: if job { format!("job_bk_{}", bk_base::uuid()) } else { id.clone() },
                    provider_id: id,
                    name,
                    args,
                    phase: None,
                    handler,
                    after: None,
                })
            })
            .collect()
    }
}

impl Call {
    pub(super) fn discovery(&self) -> bool {
        // The provider sees the bridge prefix. Group by the actual handler
        // so an unrelated server using a similar name is never miscounted.
        matches!(&self.handler, Handler::Workspace(tool,None) if matches!(tool.as_str(),"tool_search"|"tool_get"))
    }
    pub(super) fn dispatcher(&self) -> Option<&str> {
        match &self.handler {
            Handler::Workspace(tool, None) if tool == "tool_call" => Some(tool),
            Handler::Workspace(tool, Some(_)) if tool == "execute" => Some(tool),
            _ => None,
        }
    }

    pub(super) fn file_read(&self) -> bool {
        matches!(self.handler, Handler::File(_)) && NATIVE_READ_TOOLS.contains(&self.name.as_str())
    }

    pub(super) fn independent(&self, session: &Session, spec: &Spec) -> bool {
        if !spec.plugin_hooks.is_empty() || spec.sources_only || session.lock().plan_mode {
            return false;
        }
        match &self.handler {
            Handler::File(_) => NATIVE_READ_TOOLS.contains(&self.name.as_str()) && session.base_effect(spec, &self.name) == Effect::Allow,
            Handler::Workspace(name, None) => crate::codemode::independent(spec, name, &self.args),
            _ => false,
        }
    }
    /// Only independent decisions may wait together. Commands still run
    /// in model order, with a fresh workspace check at the point of use.
    pub(super) fn can_review_together(&self) -> bool {
        matches!(self.handler, Handler::Shell) && self.args["background"] != true
    }

    pub(super) async fn review_batch(
        batch: &mut [Self],
        session: &Arc<Session>,
        host: &Arc<Host>,
        spec: &Spec,
        turn: &str,
        cancel: &CancellationToken,
    ) -> Vec<String> {
        let mut previous = None;
        let mut pending = Vec::with_capacity(batch.len());
        for call in batch {
            let done = CancellationToken::new();
            call.after = previous.replace(done.clone());
            pending.push(async move {
                let _finished = done.drop_guard();
                call.execute(session, host, spec, turn, cancel).await
            });
        }
        futures_util::future::join_all(pending).await
    }

    pub(super) fn refused(&self) -> bool {
        matches!(self.handler, Handler::Refused(_))
    }

    fn hook_name(&self) -> String {
        match &self.handler {
            Handler::Mcp(tool) => format!("{}-{}", tool.server, self.name.strip_prefix(&format!("{}_", tool.server)).unwrap_or(&tool.raw)),
            _ => self.name.clone(),
        }
    }

    pub(super) async fn execute(&self, session: &Arc<Session>, host: &Arc<Host>, spec: &Spec, turn: &str, cancel: &CancellationToken) -> String {
        self.run(session, host, spec, turn, cancel, false).await.unwrap_or_else(|error| error)
    }

    async fn run(&self, session: &Arc<Session>, host: &Arc<Host>, spec: &Spec, turn: &str, cancel: &CancellationToken, nested: bool) -> Result<String, String> {
        if session.has_update() {
            let output = format!("{FAILED}{}", super::admission::CHANGED);
            session.lock().filtered.insert(format!("{}\0{output}", self.provider_id), output.clone());
            return Err(output);
        }
        if let Handler::Refused(why) = &self.handler {
            tracing::info!(tool = %bk_base::js::head(&self.name, 80), "a model's call was refused");
            let output = format!("{FAILED}{why}");
            session.lock().filtered.insert(format!("{}\0{output}", self.provider_id), output.clone());
            return Err(output);
        }
        let mut start = json!({"id":self.id,"name":self.name,"input":self.args});
        if nested {
            start["via"] = json!("execute");
        } else if let Some(phase) = self.phase {
            start["phase"] = json!(phase);
        }
        session.received("session.tool.called", &start, false).await;
        host.workspace.fence().await;
        let stop = cancel.child_token();
        session.lock().running.insert(self.id.clone(), stop.clone());
        let result = if stop.is_cancelled() {
            Err(Failure::new("The call was cancelled."))
        } else if let Handler::Workspace(tool, program) = &self.handler {
            match session.hooked_tool(host, spec, turn, &self.id, tool, &self.args, &stop, program.clone()).await {
                Ok(answer) => {
                    let text = content_text(Some(&Value::Array(answer.content)));
                    if answer.is_error { Err(Failure::new(text)) } else { Ok(text) }
                }
                Err(message) => Err(Failure::new(message)),
            }
        } else {
            self.local(session, host, spec, turn, &stop).await
        };
        session.lock().running.remove(&self.id);
        let failed = result.is_err();
        let output = match result {
            Ok(text) => {
                let text = session.native_result(&self.id, &self.name, &self.args, text).await;
                let mut event = json!({"id":self.id,"content":[{"type":"text","text":text}]});
                if matches!(self.handler, Handler::Shell) && host.native_shells.pending(session, turn, &self.id) {
                    event["metadata"] = json!({"status":"running","shellID":self.id});
                } else if !nested && matches!(self.handler, Handler::Shell | Handler::File(_)) {
                    // A program's intermediate output is not its public result.
                    super::recovery::record(session, spec, turn, &self.id, &self.name, &self.args, &text);
                }
                session.received("session.tool.success", &event, false).await;
                text
            }
            Err(error) => {
                let message = if matches!(self.handler, Handler::Workspace(..)) || session.stopped_or(&stop) {
                    session.scrub(&error.message)
                } else {
                    session.post_tool_use(&self.hook_name(), &self.args, &error.message, true, &self.id).await
                };
                session.received("session.tool.failed", &json!({"id":self.id,"error":{"message":message}}), false).await;
                format!("{FAILED}{message}")
            }
        };
        // On failure, and for a background call with a job-specific id, the
        // next request must reuse the exact result without running hooks twice.
        if failed || self.id != self.provider_id {
            session.lock().filtered.insert(format!("{}\0{output}", self.provider_id), output.clone());
        }
        if failed { Err(output) } else { Ok(output) }
    }

    async fn local(&self, session: &Arc<Session>, host: &Arc<Host>, spec: &Spec, turn: &str, stop: &CancellationToken) -> Outcome<String> {
        let pending = session.pending_action(&self.id, stop);
        let denied = || Failure::new(if session.has_update() { super::admission::CHANGED } else { "The tool was not allowed." });
        if pending.cancel.is_cancelled() {
            return Err(denied());
        }
        let name = self.name.as_str();
        let writes = files::changes(name);
        let action = if writes { "edit" } else { name };
        let effect = session.base_effect(spec, action);
        if !available(spec, session.lock().plan_mode, name) || effect == Effect::Deny {
            return Err(denied());
        }
        let hook = self.hook_name();
        let pre = session.pre_tool_use(spec, &hook, &self.args, &self.id).await;
        if let Some(reason) = pre.deny {
            return Err(Failure::new(reason));
        }
        if pre.input != self.args {
            return Err(Failure::new("A plugin changed the call. The original arguments were not executed."));
        }
        // Rebind and compare a cached schema before displaying an approval.
        if let Handler::Mcp(tool) = &self.handler {
            tool.prepare(session, &pending.cancel).await?;
        }
        let read = NATIVE_READ_TOOLS.contains(&name);
        // Even an earlier "all" grant must be checked against the current chat,
        // channel, membership and approval policy. Do this for reads as well.
        {
            let mut card = if pre.ask {
                hook_ask_card(name, &self.args, pre.reason.as_deref(), &hook)
            } else if let Handler::Mcp(tool) = &self.handler {
                json!({"kind":"mcp","toolName":tool.raw,"mcpServer":tool.server,
                    "label":format!("{} / {}",tool.server,tool.raw),"title":"Allow this MCP tool?",
                    "preview":display_value(&self.args,None),"readOnly":false,
                    "sandboxEscape":false,"managed":false,"remember":null})
            } else {
                let (kind, title) = if writes {
                    ("write", "Change this file?")
                } else if read {
                    ("read", "Read these files?")
                } else {
                    ("shell", "Run this command?")
                };
                let preview = self.args["command"].as_str().map(str::to_owned).unwrap_or_else(|| display_value(&self.args, None));
                let preview = if name == "shell" && self.args["background"] == true { format!("Run in the background\n{preview}") } else { preview };
                json!({"kind":kind,"toolName":name,"label":name,"preview":session.scrub(&preview),"title":title,
                    "readOnly":read,"sandboxEscape":false,"managed":false,"remember":null})
            };
            card["toolCallId"] = json!(self.id);
            let card = {
                let mut state = session.lock();
                crate::scrub::scrub_details(&session.ctx(&mut state).scrubber, &card)
            };
            if !host.desk().allows(&session.id, turn, &card, &pending.cancel).await {
                return Err(denied());
            }
        }
        if let Some(earlier) = &self.after {
            tokio::select! {
                () = earlier.cancelled() => {},
                () = pending.cancel.cancelled() => return Err(denied()),
            }
        }
        if !host.desk().on_record(&session.id, turn, &self.id, name, read, &pending.cancel).await
            || session.stopped_or(stop)
            || !available(spec, session.lock().plan_mode, name)
        {
            return Err(denied());
        }
        if let Handler::Mcp(tool) = &self.handler {
            tool.prepare(session, &pending.cancel).await?;
        }
        if let Handler::File(Some(history)) = &self.handler
            && self.args.get("snapshot").is_some()
        {
            session.workspace.validate_native(&session.id, Some(&history.access), &pending.cancel).await?;
            let revision = pending.dispatch().map_err(Failure::new)?;
            return history.expand(&self.args, revision);
        }
        pending.dispatch().map_err(Failure::new)?;
        match self.handler {
            Handler::Shell => shell::run(spec, host, session, &self.id, &self.args, stop.clone()).await,
            Handler::File(_) => files::run(session, Path::new(&spec.folder), name, &self.args, stop).await,
            Handler::Mcp(ref tool) => tool.run(session, &self.args, stop).await,
            Handler::Workspace(..) | Handler::Refused(_) => Err(denied()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(router: &Router) -> Vec<&str> {
        router.schemas.iter().map(|tool| tool["name"].as_str().unwrap()).collect()
    }

    #[test]
    fn shared_definitions_keep_order_but_never_share_permissions_or_edits() {
        let local = super::super::local_schemas();
        assert!(std::ptr::eq(local, super::super::local_schemas()));
        let mut open = Router::catalog(&Spec::default(), false, "open", Vec::new()).unwrap();
        let expected = vec!["read", "list", "glob", "grep", "edit", "write", "shell"];
        assert_eq!(names(&open), expected);
        for name in expected {
            assert!(open.local_allowed(name));
        }
        for tool in &open.schemas {
            assert_eq!(tool["strict"], false);
            assert_eq!(tool["parameters"]["additionalProperties"], false);
            assert!(!tool["description"].as_str().unwrap().is_empty());
        }
        let mut sent = std::mem::take(&mut open.schemas);
        sent[0]["name"] = json!("changed");
        assert!(open.local_allowed("shell"));
        assert!(!open.local_allowed("changed"));
        let limited = Spec { profile_tools: Some(vec!["shell".into()]), ..Default::default() };
        let next = Router::catalog(&limited, false, "next", Vec::new()).unwrap();
        assert_eq!(names(&next), ["shell"]);
        assert!(!next.local_allowed("read"));
        assert!(!Router::catalog(&limited, true, "next", Vec::new()).unwrap().local_allowed("shell"));
        let sources = Spec { sources_only: true, ..Default::default() };
        assert!(Router::catalog(&sources, false, "next", Vec::new()).unwrap().schemas.is_empty());
        assert_eq!(Router::catalog(&Spec::default(), false, "again", Vec::new()).unwrap().schemas, local);
    }

    #[test]
    fn code_mode_keeps_the_file_and_shell_tools_beside_execute_and_nothing_else() {
        let cards = || vec![crate::codemode::tool_card(), ToolCard { name: "wiki_search".into(), description: "Search".into(), ..Default::default() }];
        let sealed = |spec: &Spec| {
            let mut router = Router::catalog(spec, false, "one", cards()).unwrap();
            router.enforce_code_mode("one").unwrap();
            router
        };
        let open = sealed(&Spec::default());
        assert_eq!(names(&open), ["read", "list", "glob", "grep", "edit", "write", "shell", "one_execute"]);
        assert!(!open.handlers.contains_key("one_wiki_search"));
        let Some(Handler::Workspace(_, Some(program))) = open.handlers.get("one_execute") else { panic!("no program") };
        for schema in &open.schemas[..7] {
            let name = schema["name"].as_str().unwrap();
            assert!(open.local_allowed(name) && program.handlers.contains_key(name), "{name}");
            assert!(schema["description"].as_str().unwrap().ends_with("Use execute for two or more calls."));
            // A program's own list of tools has no need of that advice.
            let listed = program.tools.iter().find(|tool| tool.name == name).unwrap();
            assert!(!listed.description.contains("execute") && listed.input == schema["parameters"], "{name}");
        }
        assert!(open.schemas[7]["description"].as_str().unwrap().contains("two or more tool calls"));
        // Permissions decide what is offered, as without Code Mode.
        let one = sealed(&Spec { profile_tools: Some(vec!["read".into()]), ..Default::default() });
        assert_eq!(names(&one), ["read", "one_execute"]);
        let none = sealed(&Spec { profile_tools: Some(Vec::new()), ..Default::default() });
        assert_eq!(names(&none), ["one_execute"]);
        assert!(!none.schemas[0]["description"].as_str().unwrap().contains("offered directly"));
        // The same permissions give the same bytes, or the prompt cache starts over.
        assert_eq!(sealed(&Spec::default()).schemas, open.schemas);
    }

    #[test]
    fn bridge_keeps_discovery_and_typed_schemas_scoped_to_the_current_turn() {
        let spec = Spec { profile_tools: Some(Vec::new()), ..Default::default() };
        let cards: Vec<_> = ["tool_search", "tool_get", "tool_call", "shell"]
            .into_iter()
            .map(|name| ToolCard { name: name.into(), description: format!("Find {name}"), ..Default::default() })
            .collect();
        let mut next = cards.clone();
        next[0].description = "Find new tools".into();
        next[0].parameters = json!({"type":"object","properties":{"source":{"enum":["a","b"]}}});
        let first = Router::catalog(&spec, false, "one", cards).unwrap();
        let second = Router::catalog(&spec, false, "two", next).unwrap();
        assert_eq!(names(&first), ["one_tool_search", "one_tool_get", "one_tool_call", "one_shell"]);
        assert_eq!(first.schemas[0]["parameters"], json!({"type":"object","properties":{}}));
        assert_eq!(second.schemas[0]["description"], "Find new tools");
        assert_eq!(second.schemas[0]["parameters"]["properties"]["source"]["type"], "string");
        assert!(!first.local_allowed("one_shell"));
        assert!(!second.local_allowed("shell"));
        let search = json!({"type":"function_call","name":"one_tool_search","call_id":"find","arguments":"{}"});
        assert!(!first.calls(&mut [search.clone()], &mut HashSet::new()).unwrap()[0].refused());
        assert!(second.calls(&mut [search], &mut HashSet::new()).unwrap()[0].refused());
    }

    #[test]
    fn validate_calls_before_execution_and_reject_replays() {
        let mut router = Router::default();
        router.add(shell::schema(), Handler::Shell).unwrap();
        let call = json!({"type":"function_call","name":"shell","call_id":"first","arguments":"{}"});
        let mut seen = HashSet::new();
        assert!(router.calls(&mut [call.clone(), call.clone()], &mut seen).is_err());
        assert!(router.calls(&mut [call.clone()], &mut seen).is_err());
        for id in ["x\0y", "x\ny", "job_bk_running", "call_bk_history_one", &"a".repeat(1025)] {
            let mut bad = call.clone();
            bad["call_id"] = json!(id);
            assert!(router.calls(&mut [call.clone(), bad], &mut HashSet::new()).is_err());
        }
    }

    #[test]
    fn a_wrong_name_or_unreadable_arguments_refuse_only_that_call() {
        let mut router = Router::default();
        router.add(shell::schema(), Handler::Shell).unwrap();
        let call = |id: &str, name: &str, args: &str| json!({"type":"function_call","name":name,"call_id":id,"arguments":args});
        let mut items =
            [call("a", "ask_teammate", "{}"), call("b", "shell", r#"{"command":"ls"}"#), call("c", "shell", "{\"command\":"), call("d", "shell", "[]")];
        let calls = router.calls(&mut items, &mut HashSet::new()).unwrap();
        assert_eq!(calls.iter().map(Call::refused).collect::<Vec<_>>(), [true, false, true, true]);
        let why = |at: usize| if let Handler::Refused(why) = &calls[at].handler { why.as_str() } else { "" };
        assert_eq!(why(0), "There is no tool named ask_teammate in this turn. Available: shell.");
        assert!(why(2).contains("not a JSON object"));
        // What goes back to the provider can be read again.
        assert_eq!((&items[1]["arguments"], &items[2]["arguments"]), (&json!(r#"{"command":"ls"}"#), &json!("{}")));
        // The same id again is still a broken reply, whatever the call.
        assert!(router.calls(&mut [call("a", "nothing", "{}"), call("a", "nothing", "{}")], &mut HashSet::new()).is_err());
    }

    #[test]
    fn plan_and_restricted_contexts_cannot_write_or_run_commands() {
        let mut spec = Spec::default();
        for name in ["shell", "edit", "write"] {
            assert!(!available(&spec, true, name));
        }
        spec.profile_tools = Some(vec!["read".to_owned()]);
        assert!(!available(&spec, false, "shell"));
        assert!(available(&spec, true, "read"));
        spec.sources_only = true;
        assert!(!available(&spec, false, "read"));
    }
}
