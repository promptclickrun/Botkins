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

#[derive(Clone)]
enum Handler {
    Shell,
    File,
    Workspace(String),
    Mcp(Arc<super::mcp::Tool>),
}

#[derive(Default)]
pub(super) struct Router {
    pub(super) schemas: Vec<Value>,
    handlers: HashMap<String, Handler>,
}

pub(super) struct Call {
    pub(super) provider_id: String,
    id: String,
    name: String,
    args: Value,
    handler: Handler,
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
        let mut router = Self { schemas: Vec::with_capacity(capacity), handlers: HashMap::with_capacity(capacity) };
        for schema in local {
            if available(spec, plan, schema["name"].as_str().unwrap_or_default()) {
                let handler = if schema["name"] == "shell" { Handler::Shell } else { Handler::File };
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
            router.add(Value::Object(schema), Handler::Workspace(tool.name))?;
        }
        Ok(router)
    }

    pub(super) async fn discover(&mut self, session: &Arc<Session>, spec: &Spec, cancel: &CancellationToken) -> Outcome<()> {
        for server in session.native_servers(spec, cancel).await {
            for card in &server.tools {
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

    pub(super) fn local_allowed(&self, name: &str) -> bool {
        matches!(self.handlers.get(name), Some(Handler::Shell | Handler::File))
    }

    /// Validate the entire batch before starting any of it. A duplicate on a
    /// later sampling step must never run a command or commit an edit twice.
    pub(super) fn calls(&self, items: &[Value], seen: &mut HashSet<String>) -> Outcome<Vec<Call>> {
        let invalid = || Failure::new("The model returned an invalid tool call.");
        items
            .iter()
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
                    .ok_or_else(invalid)?;
                let name = item["name"].as_str().ok_or_else(invalid)?;
                let handler = self.handlers.get(name).ok_or_else(|| Failure::new("The model called a tool unavailable in this conversation."))?;
                let args: Value = serde_json::from_str(item["arguments"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
                if !args.is_object() || !seen.insert(id.to_owned()) {
                    return Err(invalid());
                }
                let job = matches!(handler, Handler::Shell) && args["background"] == true;
                Ok(Call {
                    provider_id: id.to_owned(),
                    id: if job { format!("job_bk_{}", bk_base::uuid()) } else { id.to_owned() },
                    name: name.to_owned(),
                    args,
                    handler: handler.clone(),
                })
            })
            .collect()
    }
}

impl Call {
    fn hook_name(&self) -> String {
        match &self.handler {
            Handler::Mcp(tool) => format!("{}-{}", tool.server, self.name.strip_prefix(&format!("{}_", tool.server)).unwrap_or(&tool.raw)),
            _ => self.name.clone(),
        }
    }

    pub(super) async fn execute(&self, session: &Arc<Session>, host: &Arc<Host>, spec: &Spec, turn: &str, cancel: &CancellationToken) -> String {
        let start = json!({"id":self.id,"name":self.name,"input":self.args});
        session.received("session.tool.called", &start, false).await;
        host.workspace.fence().await;
        let stop = cancel.child_token();
        session.lock().running.insert(self.id.clone(), stop.clone());
        let result = if stop.is_cancelled() {
            Err(Failure::new("The call was cancelled."))
        } else if let Handler::Workspace(tool) = &self.handler {
            match session.hooked_tool(host, spec, turn, &self.id, tool, &self.args, &stop).await {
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
                if matches!(self.handler, Handler::Shell) && self.args["background"] == true {
                    event["metadata"] = json!({"status":"running","shellID":self.id});
                }
                session.received("session.tool.success", &event, false).await;
                text
            }
            Err(error) => {
                let message = if matches!(self.handler, Handler::Workspace(_)) || session.stopped_or(&stop) {
                    session.scrub(&error.message)
                } else {
                    session.post_tool_use(&self.hook_name(), &self.args, &error.message, true, &self.id).await
                };
                session.received("session.tool.failed", &json!({"id":self.id,"error":{"message":message}}), false).await;
                format!("Tool failed: {message}")
            }
        };
        // On failure, and for a background call with a job-specific id, the
        // next request must reuse the exact result without running hooks twice.
        if failed || self.id != self.provider_id {
            session.lock().filtered.insert(format!("{}\0{output}", self.provider_id), output.clone());
        }
        output
    }

    async fn local(&self, session: &Arc<Session>, host: &Arc<Host>, spec: &Spec, turn: &str, stop: &CancellationToken) -> Outcome<String> {
        let denied = || Failure::new("The tool was not allowed.");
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
            if !host.desk().allows(&session.id, turn, &card, stop).await {
                return Err(denied());
            }
        }
        if !host.desk().on_record(&session.id, turn, &self.id, name, read, stop).await
            || session.stopped_or(stop)
            || !available(spec, session.lock().plan_mode, name)
        {
            return Err(denied());
        }
        match self.handler {
            Handler::Shell => shell::run(spec, host, session, &self.id, &self.args, stop.clone()).await,
            Handler::File => files::run(session, Path::new(&spec.folder), name, &self.args, stop).await,
            Handler::Mcp(ref tool) => tool.run(session, &self.args, stop).await,
            Handler::Workspace(_) => Err(denied()),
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
        assert!(first.calls(std::slice::from_ref(&search), &mut HashSet::new()).is_ok());
        assert!(second.calls(&[search], &mut HashSet::new()).is_err());
    }

    #[test]
    fn validate_calls_before_execution_and_reject_replays() {
        let mut router = Router::default();
        router.add(shell::schema(), Handler::Shell).unwrap();
        let call = json!({"type":"function_call","name":"shell","call_id":"first","arguments":"{}"});
        let mut seen = HashSet::new();
        assert!(router.calls(&[call.clone(), call.clone()], &mut seen).is_err());
        assert!(router.calls(&[call.clone()], &mut seen).is_err());
        for id in ["x\0y", "x\ny", "job_bk_running", "call_bk_history_one", &"a".repeat(1025)] {
            let mut bad = call.clone();
            bad["call_id"] = json!(id);
            assert!(router.calls(&[call.clone(), bad], &mut HashSet::new()).is_err());
        }
        let mut bad = call;
        bad["name"] = json!("botkins_unlisted");
        assert!(router.calls(&[bad], &mut HashSet::new()).is_err());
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
