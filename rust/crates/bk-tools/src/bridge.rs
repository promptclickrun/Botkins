//! The three tools that find and run the others when a turn's tools are found on demand:
//! `tool_search`, `tool_get` and `tool_call`.
//!
//! `tool_call` never passes a check a tool would have if it were offered directly: the policy
//! decision must be "always" or "deferred", and the tool must be one of this turn's own, which the
//! features built with their own guards (read-only in routines and tasks, owner-only, the cuts of
//! panels, helpers, members and channels).
//!
//! Follows desktop/desktop/tool-defer.mjs (`createDeferralBridge`). The Claude gateway's own search
//! tool is left out: Botkins' harness sends tools under its own names and finds them through these.

use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{Answer, Item, Stage, Tool, Turn, Use, Workspace};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    decide::{Task, listing_policies, policy_for},
    prepare::{decide, with_scene},
    scope::{is_tool_verified_read_only, raw_mcp_operation_name},
    search::{
        BRIDGE_TOOL_NAMES, MAX_BATCH_CALLS, MAX_PARALLEL_READS, MAX_SEARCH_RESULTS, family_filter, full_tool_definition, matches_family_filter,
        mcp_unavailable, search_deferred_tools,
    },
    services::InnerEvents,
    tools::{Reads, Tools},
    view::view,
};

/// The key of `Tool::about` that marks a tool that asks the person and can be prepared, so that
/// several can ask on one card: `"question"`, or the key of the connector it writes through.
pub const INTERACTION_SCOPE: &str = "interactionScope";

/// Whether a tool is verified to only read, so that adjacent reads of a batch run together. A
/// dispatcher can mix reads and writes even when its outer tool says it only reads.
pub fn parallel_read_tool(tool: &Value) -> bool {
    let name = tool.text("name").unwrap_or_default();
    !tool.is_null()
        && name != "tool_call"
        && is_tool_verified_read_only(Some(name), Some(tool), None)
        && raw_mcp_operation_name(Some(name), Some(tool)).to_uppercase() != "COMPOSIO_MULTI_EXECUTE_TOOL"
}

/// Keep the built-in read registry for existing deferred batches. A
/// contradictory declaration, a proxy or an approval takes precedence.
pub(crate) fn independent_read(tool: &Tool) -> bool {
    let local = |family: &str| !matches!(family, "mcp" | "composio") && !crate::families::is_mcp_server_family(family);
    tool.read_only != Some(false)
        && tool.skip_permission
        && !tool.staged()
        && !tool.about.has("mcpServer")
        && !tool.about.has(INTERACTION_SCOPE)
        && !tool.name.contains("__")
        && tool.family.is_none_or(local)
        && tool.about.text("family").is_none_or(local)
        && tool.about.at("sourceMeta").at("readOnly") != false
        && tool.about.at("annotations").at("readOnlyHint") != false
        && !BRIDGE_TOOL_NAMES.contains(&tool.name.as_str())
        && !matches!(tool.name.as_str(), "execute" | "ask_person" | "ask_teammate" | "subagent_run" | "update_plan")
        && parallel_read_tool(&view(tool))
}

struct Bridge {
    ws: Arc<Workspace>,
    tools: Arc<Tools>,
    turn: Arc<Turn>,
    bot: String,
    turn_map: HashMap<String, Tool>,
    deferred: Vec<Value>,
    events: Option<Arc<dyn InnerEvents>>,
}

struct Auth {
    tool: Tool,
    name: String,
}

fn answer_value(answer: Answer) -> Value {
    match answer {
        Answer::Text(text) => Value::String(text),
        Answer::Json(value) | Answer::Whole(value) => value,
    }
}

fn is_plain_object(value: &Value) -> bool {
    value.is_null() || value.is_object()
}

impl Bridge {
    /// A harness may show a name with a prefix. An exact match always wins.
    fn offered_name(&self, name: &str) -> String {
        let raw = js::trim(name);
        if !self.turn_map.contains_key(raw) {
            for prefix in ["mcp__botkins__", "mcp__botkins_", "botkins-"] {
                if let Some(bare) = raw.strip_prefix(prefix).filter(|bare| !bare.is_empty() && self.turn_map.contains_key(*bare)) {
                    return bare.to_owned();
                }
            }
        }
        raw.to_owned()
    }

    fn authorize(&self, name: &str) -> Result<Auth> {
        let tool_name = self.offered_name(name);
        if tool_name.is_empty() {
            return Err(Error::new("Tool name is required."));
        }
        if BRIDGE_TOOL_NAMES.contains(&tool_name.as_str()) {
            return Err(Error::new(format!("{tool_name} cannot be invoked recursively through tool_call.")));
        }
        let candidate = self.turn_map.get(&tool_name);
        let tool_view = candidate.map(view);
        let family = tool_view.as_ref().and_then(|tool| tool.text("family").map(str::to_owned));
        let decision = {
            let state = self.ws.read();
            decide(&self.tools, &self.ws, &state, &self.turn, &self.bot, &tool_name, tool_view.as_ref(), family.as_deref(), None)
        };
        if decision != "always" && decision != "deferred" {
            return Err(Error::new(format!("Tool \"{tool_name}\" is not allowed in this turn ({decision}).")));
        }
        let Some(tool) = candidate else { return Err(Error::new(format!("Tool \"{tool_name}\" is not available in this turn."))) };
        Ok(Auth { tool: tool.clone(), name: tool_name })
    }

    fn check_active(&self, cancel: &CancellationToken) -> Result<()> {
        if cancel.is_cancelled() {
            return Err(Error::new("This operation was aborted"));
        }
        if self.turn.state().stopped {
            return Err(Error::new("Stopped by the user."));
        }
        Ok(())
    }

    /// Whether the turn still works: it is the chat's, or a worker's that was not stopped.
    fn turn_live(&self) -> bool {
        if self.ws.active.is(&self.turn) {
            return true;
        }
        let state = self.turn.state();
        let child = self.turn.child_id.as_deref().is_some_and(|id| self.ws.children().is_live(id));
        child && !state.stopped && !state.ended
    }

    fn emit(&self, event: Value) {
        if let Some(events) = &self.events {
            events.event(&self.ws, &self.turn, event);
        }
    }

    async fn invoke_one(self: &Arc<Self>, name: &str, args: &Value, cancel: &CancellationToken, prepared: Option<Prepared>) -> Result<Answer> {
        self.check_active(cancel)?;
        bk_core::Instruction::check_active().await?;
        if !is_plain_object(args) {
            return Err(Error::new(format!("Arguments for \"{name}\" must be a JSON object.")));
        }
        let auth = self.authorize(name)?;
        let inner_args = if args.is_null() { json!({}) } else { args.clone() };
        let call_id = format!("tc_{}", &bk_base::uuid().replace('-', "")[..12]);
        self.emit(json!({
            "type": "tool.execution_start",
            "data": {"toolCallId": call_id, "toolName": auth.name, "arguments": inner_args, "via": "tool_call"},
        }));
        let done = match bk_core::Instruction::check_active().await {
            Err(error) => Err(error),
            Ok(()) => match prepared {
                Some(prepared) => (prepared.finish)(prepared.decision).await,
                None => {
                    auth.tool
                        .run(Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: call_id.clone(), args: inner_args, cancel: cancel.clone() })
                        .await
                }
            },
        };
        match done {
            Ok(answer) => {
                self.emit(json!({
                    "type": "tool.execution_complete",
                    "data": {"toolCallId": call_id, "toolName": auth.name, "success": true, "result": {"content": answer_value(answer.clone())}, "via": "tool_call"},
                }));
                Ok(answer)
            }
            Err(error) => {
                self.emit(json!({
                    "type": "tool.execution_complete",
                    "data": {"toolCallId": call_id, "toolName": auth.name, "success": false, "error": {"message": error.message()}, "via": "tool_call"},
                }));
                Err(error)
            }
        }
    }

    /// Asks the person for several writes at once, when they are independent and the tools can say
    /// what they would ask before they do it. Gives nothing for the calls that do not qualify.
    async fn prepare_stage(
        self: &Arc<Self>,
        calls: &[Value],
        cancel: &CancellationToken,
        stage_id: Option<String>,
        restoring: Option<&Value>,
    ) -> Result<Vec<Prepared>> {
        let delegate = self.turn.child_id.is_some()
            && restoring.is_none()
            && matches!(self.ws.teammates().request_worker(&self.ws, &self.ws.read(), &self.turn), Ok(Some(_)));
        let allowed = self.turn.sender.author.is_none()
            && (delegate
                || (self.turn.child_id.is_none() && self.turn.with_chat(&self.ws, |chat| !chat.extra.truthy("helper") && !chat.extra.truthy("channel"))));
        if !allowed {
            return Ok(Vec::new());
        }
        let mut scopes: Vec<String> = Vec::new();
        let mut entries: Vec<(Tool, Value, String)> = Vec::new();
        for call in calls {
            let name = self.offered_name(call.text("name").unwrap_or_default());
            let Some(tool) = self.turn_map.get(&name) else { break };
            let args = call.at("args");
            let args = if args.is_null() { json!({}) } else { args.clone() };
            let Some(scope) = tool.about.get(INTERACTION_SCOPE).and_then(Value::as_str).filter(|scope| !scope.is_empty()) else { break };
            if (delegate && scope != "question") || scopes.iter().any(|seen| seen == scope) || !args.is_object() {
                break;
            }
            if scope == "question" && bk_talk::ask::private_question(&bk_talk::ask::question_view(&args)) {
                break;
            }
            if scope != "question" {
                scopes.push(scope.to_owned());
            }
            entries.push((tool.clone(), args, scope.to_owned()));
        }
        if restoring.is_some() && entries.len() != calls.len() {
            return Err(Error::new("The saved tools are unavailable."));
        }
        if entries.len() < 2 {
            return Ok(Vec::new());
        }
        let names: Vec<String> = entries.iter().map(|(tool, ..)| tool.name.clone()).collect();
        let check = {
            let me = self.clone();
            let cancel = cancel.clone();
            Arc::new(move || -> Result<()> {
                me.check_active(&cancel)?;
                if !me.turn_live() || me.turn.state().ended || me.ws.is_closing() {
                    return Err(Error::new("This turn has ended."));
                }
                for name in &names {
                    if me.authorize(name).is_err() {
                        return Err(Error::new("This tool is no longer available. Request the group again."));
                    }
                }
                Ok(())
            })
        };
        check()?;
        let mut prepared = Vec::new();
        for (tool, args, _) in &entries {
            let used = Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: String::new(), args: args.clone(), cancel: cancel.clone() };
            let Some(work) = tool.prepare(used) else { return Err(Error::new(format!("Tool \"{}\" cannot be prepared.", tool.name))) };
            prepared.push(work.await?);
        }
        let validators: Vec<_> = prepared.iter().filter_map(|item| item.validate.clone()).collect();
        let validate: Arc<dyn Fn() -> Result<()> + Send + Sync> = {
            let check = check.clone();
            Arc::new(move || {
                check()?;
                validators.iter().try_for_each(|validate| validate())
            })
        };
        validate()?;
        let identities: Vec<Value> =
            entries.iter().zip(&prepared).map(|((_, _, scope), item)| json!([scope, item.binding.clone().unwrap_or(Value::Null)])).collect();
        if let Some(restoring) = restoring
            && js::stringify(&Value::Array(identities.clone())) != js::stringify(restoring.at("identities"))
        {
            return Err(Error::new("The connectors changed."));
        }
        let batch = (entries.len() == calls.len()).then(|| json!({"calls": calls, "identities": identities}));
        let items: Vec<Item> = prepared.iter().map(|item| Item { permission: item.permission, request: item.request.clone() }).collect();
        let decisions =
            self.ws.asks.stage(&self.ws, &self.turn, items, Stage { id: stage_id, cancel: cancel.clone(), validate: Some(validate.clone()), batch }).await?;
        validate()?;
        Ok(prepared.into_iter().zip(decisions).map(|(item, decision)| Prepared { finish: item.finish, decision }).collect())
    }

    async fn invoke_batch(
        self: &Arc<Self>,
        calls: Vec<Value>,
        cancel: &CancellationToken,
        tool_call_id: Option<&str>,
        restoring: Option<Value>,
    ) -> Result<Value> {
        if calls
            .iter()
            .any(|call| self.offered_name(call.text("name").unwrap_or_default()) == "render_widget" && bk_base::json::truthy(call.at("args").at("layout")))
        {
            return Err(Error::new("Review a widget with a single tool_call, not a batch, so its images reach you."));
        }
        let calls = Arc::new(calls);
        let results: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(vec![Value::Null; calls.len()]));
        let mut next = 0;
        while next < calls.len() {
            let start = next;
            let stage_id =
                restoring.as_ref().and_then(|saved| saved.text("stageId").map(str::to_owned)).or_else(|| tool_call_id.map(|id| format!("{id}:{start}")));
            let instruction = bk_core::Instruction::active();
            let parent = crate::operations::parent();
            let prepared = if instruction.as_ref().is_some_and(bk_core::Instruction::changed) {
                Vec::new()
            } else {
                self.prepare_stage(&calls[start..], cancel, stage_id, restoring.as_ref()).await?
            };
            if restoring.is_some() && prepared.len() != calls.len() {
                return Err(Error::new("Cannot safely restore this stage."));
            }
            // Each write or unknown tool runs alone, after all earlier reads finish.
            let mut end = next + 1;
            if !prepared.is_empty() {
                end = start + prepared.len();
            } else if self.parallel_read(&calls[next]) {
                while end < calls.len() && self.parallel_read(&calls[end]) {
                    end += 1;
                }
            }
            let workers = if prepared.is_empty() { (end - next).min(MAX_PARALLEL_READS) } else { 1 };
            let cursor = Arc::new(AtomicUsize::new(next));
            let prepared: Arc<Mutex<Vec<Option<Prepared>>>> = Arc::new(Mutex::new(prepared.into_iter().map(Some).collect()));
            // Dropping a batch must cancel its workers too. Dropping separate JoinHandles
            // would leave the remaining calls detached after their owner went away.
            let mut running = tokio::task::JoinSet::new();
            for _ in 0..workers {
                let (me, calls, results, cursor, prepared, cancel) =
                    (self.clone(), calls.clone(), results.clone(), cursor.clone(), prepared.clone(), cancel.clone());
                running.spawn(bk_core::Instruction::run(
                    instruction.clone(),
                    crate::operations::within(parent, async move {
                        loop {
                            let at = cursor.fetch_add(1, Ordering::SeqCst);
                            if at >= end {
                                break;
                            }
                            let entry = &calls[at];
                            let name = entry.text("name").map(js::trim).unwrap_or_default().to_owned();
                            let staged = prepared.lock().get_mut(at - start).and_then(Option::take);
                            let outcome = match me.invoke_one(&name, entry.at("args"), &cancel, staged).await {
                                Ok(result) => json!({"name": name, "ok": true, "result": answer_value(result)}),
                                Err(error) => {
                                    me.check_active(&cancel)?;
                                    json!({"name": name, "ok": false, "error": error.message()})
                                }
                            };
                            results.lock()[at] = outcome;
                        }
                        Ok::<(), Error>(())
                    }),
                ));
            }
            while let Some(worker) = running.join_next().await {
                worker.map_err(|_| Error::system("a tool call ended without an answer"))??;
            }
            next = end;
        }
        let results = results.lock().clone();
        Ok(json!({"results": results}))
    }

    fn parallel_read(&self, entry: &Value) -> bool {
        self.turn_map
            .get(&self.offered_name(entry.text("name").unwrap_or_default()))
            .is_some_and(|tool| if bk_base::experiments::enabled("parallel-reads") { independent_read(tool) } else { parallel_read_tool(&view(tool)) })
    }

    // A host or bot setting may have changed since this turn was opened.
    // Recheck once per search, before ranking or revealing any descriptions.
    // Keep the original turn as the ceiling and borrow its catalog on the
    // common path where no tool has been revoked.
    fn searchable(&self) -> Cow<'_, [Value]> {
        let state = self.ws.snapshot();
        let task = Task::of(&self.turn);
        with_scene(&self.ws, &state, &self.turn, &task, |scene| {
            let reads = Reads { data: self.tools.data(), state: &state };
            let listing = listing_policies(scene, &reads, &self.bot);
            let family = |name: &str| Some(self.tools.tool_family_for(name, None));
            let allowed = |tool: &Value| {
                let name = tool.text("name").unwrap_or_default();
                matches!(policy_for(scene, &reads, &self.bot, name, Some(tool), tool.text("family"), Some(&listing), &family), "always" | "deferred")
            };
            if self.deferred.iter().all(allowed) {
                Cow::Borrowed(self.deferred.as_slice())
            } else {
                Cow::Owned(self.deferred.iter().filter(|tool| allowed(tool)).cloned().collect())
            }
        })
    }

    fn search_counts(&self, results: Vec<Value>, family: &Value, all: &[Value]) -> Value {
        let fam = family_filter(family);
        let unavailable = match &fam {
            Some(fam) => {
                let status = self.ws.get::<dyn crate::services::McpApps>().map(|apps| apps.search_status(&self.ws, &self.turn, &self.bot));
                mcp_unavailable(&Value::String(fam.clone()), &Value::Array(status.unwrap_or_default()), all)
            }
            None => Vec::new(),
        };
        let mut out = json!({
            "results": results,
            "total_deferred": all.len(),
            "family_total": if fam.is_some() { all.iter().filter(|tool| matches_family_filter(tool, fam.as_deref())).count() } else { all.len() },
        });
        if !unavailable.is_empty() {
            out["unavailable"] = Value::Array(unavailable);
        }
        out
    }
}

struct Prepared {
    finish: Arc<dyn Fn(Value) -> bk_core::BoxFuture<Result<Answer>> + Send + Sync>,
    decision: Value,
}

/// The `tool_search`, `tool_get` and `tool_call` tools of one turn. `turn_tools` are the tools the
/// turn may use at all, `deferred` those among them that are found on demand.
pub fn bridge_tools(ws: &Arc<Workspace>, tools: &Arc<Tools>, turn: &Arc<Turn>, bot: &str, turn_tools: &[Tool], deferred: &[Tool]) -> Vec<Tool> {
    let events = ws.get::<dyn InnerEvents>();
    if let Some(events) = &events {
        events.managed(turn);
    }
    let turn_map: HashMap<String, Tool> = turn_tools
        .iter()
        .filter(|tool| !tool.name.is_empty() && !BRIDGE_TOOL_NAMES.contains(&tool.name.as_str()))
        .map(|tool| (tool.name.clone(), tool.clone()))
        .collect();
    let deferred_views: Vec<Value> = deferred.iter().filter(|tool| !tool.name.is_empty() && turn_map.contains_key(&tool.name)).map(view).collect();
    let bridge = Arc::new(Bridge { ws: ws.clone(), tools: tools.clone(), turn: turn.clone(), bot: bot.to_owned(), turn_map, deferred: deferred_views, events });

    let search = {
        let bridge = bridge.clone();
        Tool::new(
            "tool_search",
            "Search deferred tools this bot can use in this turn. Returns up to 8 matches with each tool's name, family, and one-line description. Call tool_get(name) to inspect parameters or tool_call(name, args) to run a tool.",
            json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Keywords describing what you need (or '*' with a family to list that family)."},
                    "family": {"type": "string", "description": "Optional tool family filter (e.g. routines, workflows, phone, panels)."},
                },
                "required": ["query"],
            }),
            move |used: Use| {
                let bridge = bridge.clone();
                async move {
                    let usage = bridge.tools.tool_usage(&bridge.bot);
                    let query = if used.args.at("query").is_null() { String::new() } else { js::string(used.args.at("query")) };
                    let family = used.args.at("family");
                    let index: &dyn crate::search::CatalogIndex = bridge.tools.data();
                    bridge.check_active(&used.cancel)?;
                    let visible = bridge.searchable();
                    let mut results = search_deferred_tools(Some(index), &visible, &usage, &query, family, Some(MAX_SEARCH_RESULTS as f64));
                    if bk_base::experiments::enabled("rich-search") {
                        crate::guidance::enrich(&mut results, &visible);
                    }
                    Ok(Answer::Json(bridge.search_counts(results, family, &visible)))
                }
            },
        )
        .family("core")
        .about("shortDescription", "Search deferred tools available in this turn by keyword or family.")
    };

    let search = if bk_base::experiments::enabled("rich-search") {
        search.about(
            "outputSchema",
            json!({"type":"object","required":["results"],"properties":{
                "results":{"type":"array","items":{"type":"object","required":["name","description"],"properties":{
                    "name":{"type":"string"},"description":{"type":"string"},"family":{"type":"string"},"definition":{"type":"object"}
                }}}
            }}),
        )
    } else {
        search
    };
    let get = {
        let bridge = bridge.clone();
        Tool::new(
            "tool_get",
            "Return the full description, parameter schema, and input examples for a tool available in this turn.",
            json!({
                "type": "object",
                "properties": {"name": {"type": "string", "description": "Exact tool name from tool_search or your active tools."}},
                "required": ["name"],
            }),
            move |used: Use| {
                let bridge = bridge.clone();
                async move {
                    let name = if used.args.at("name").is_null() { String::new() } else { js::string(used.args.at("name")) };
                    let auth = bridge.authorize(&name)?;
                    Ok(Answer::Json(full_tool_definition(&view(&auth.tool))))
                }
            },
        )
        .family("core")
        .about("shortDescription", "Read the full definition, parameter schema, and examples of a tool.")
    };

    let call = {
        let bridge = bridge.clone();
        Tool::new(
            "tool_call",
            "Run a deferred tool available in this turn with the same permission and turn-kind checks as a direct call. Pass { name, args } for one call, or { calls: [{ name, args }, ...] } for a batch of up to 10 calls.",
            json!({
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "Tool name to invoke (for a single call)."},
                    "args": {"type": "object", "description": "Arguments object for the tool (for a single call)."},
                    "calls": {
                        "type": "array",
                        "maxItems": MAX_BATCH_CALLS,
                        "description": "Group independent reads together. Adjacent verified reads run in parallel. Other calls run alone in order. Results stay in request order.",
                        "items": {
                            "type": "object",
                            "properties": {"name": {"type": "string"}, "args": {"type": "object"}},
                            "required": ["name"],
                        },
                    },
                },
            }),
            move |used: Use| {
                let bridge = bridge.clone();
                async move {
                    if let Some(calls) = used.args.at("calls").as_array() {
                        if calls.is_empty() {
                            return Err(Error::new("calls must contain at least one tool call."));
                        }
                        if calls.len() > MAX_BATCH_CALLS {
                            return Err(Error::new(format!("At most {MAX_BATCH_CALLS} tool calls are allowed in one batch.")));
                        }
                        let result = bridge.invoke_batch(calls.clone(), &used.cancel, Some(&used.call_id).filter(|id| !id.is_empty()).map(String::as_str), None).await?;
                        return Ok(Answer::Json(result));
                    }
                    let Some(name) = used.args.text("name").filter(|name| !name.is_empty()) else {
                        return Err(Error::new("Provide either { name, args } or { calls: [{ name, args }] }."));
                    };
                    bridge.invoke_one(name, used.args.at("args"), &used.cancel, None).await
                }
            },
        )
        .family("core")
        .about("shortDescription", "Run one deferred tool (name + args) or a batch of up to 10 calls.")
    };

    if turn.recovering {
        let bridge = bridge.clone();
        turn.state().restore = Some(Arc::new(move |saved: Value| {
            let bridge = bridge.clone();
            Box::pin(async move {
                let calls = saved.list("calls").to_vec();
                bridge.invoke_batch(calls, &bridge.turn.cancel.clone(), None, Some(saved)).await
            })
        }));
    }
    let call = if bk_base::experiments::enabled("operations") {
        let shown = view(&call);
        crate::operations::observe(call, &shown)
    } else {
        call
    };
    vec![search, get, call]
}
