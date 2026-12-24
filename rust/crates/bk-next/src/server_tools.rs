//! The tools of a session's MCP servers for the `/` menu, and what the Botkins session adds to that menu
//! (`seenMcpTools` / `mcpTools` of `providers/opencode/index.mjs`, and `inventory` of
//! `providers/botkins/default/index.mjs`).
//!
//! The engine's server list names no tools. So the menu lists a connected server's own `tools/list`, which
//! only the workspace's MCP client can do (`Workspace::mcp_tools`), kept while the server's config stays
//! the same; and, when that cannot be listed, the tools the session's own steps have named.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use crate::session::Session;

/// A failed listing is tried again only after this long, so a slow server doesn't hold every menu.
const RETRY: Duration = Duration::from_secs(60);

/// What was made of listing one server.
pub(crate) struct Listing {
    /// The config it was listed with: another config is another server.
    key: String,
    failed: Option<Instant>,
    tools: Option<Vec<Value>>,
}

/// The tool calls a session has seen, by the engine's id for the call: the first name each had.
#[derive(Default)]
pub(crate) struct Seen {
    names: Vec<(String, String)>,
}

impl Seen {
    pub(crate) fn note(&mut self, id: &str, name: &str) {
        if !self.names.iter().any(|(seen, _)| seen == id) {
            self.names.push((id.to_owned(), name.to_owned()));
        }
    }
}

/// The listings of a session by server.
pub(crate) type Listings = HashMap<String, Listing>;

fn entry(tool: &Value) -> Option<Value> {
    let name = tool.get("name").filter(|name| bk_base::json::truthy(name))?;
    Some(json!({"name": name, "description": tool.get("description").filter(|text| !text.is_null()).cloned().unwrap_or_else(|| json!(""))}))
}

impl Session {
    /// Remembers a tool call's name (`tool.input.started`, `tool.called`).
    pub(crate) fn tool_seen(&self, kind: &str, data: &Value) {
        if !matches!(kind, "session.tool.input.started" | "session.tool.called") {
            return;
        }
        let (Some(id), Some(name)) = (data.get("id").and_then(Value::as_str), data.get("name").and_then(Value::as_str).filter(|name| !name.is_empty())) else {
            return;
        };
        self.lock().seen_tools.note(id, name);
    }

    /// One MCP server's tools this session knows: the ones its steps have named, by their own names.
    pub(crate) fn seen_mcp_tools(&self, server: &str) -> Vec<Value> {
        let mut state = self.lock();
        let names: Vec<String> = state.seen_tools.names.iter().map(|(_, name)| name.clone()).collect();
        let ctx = self.ctx(&mut state);
        let mut out: Vec<(String, Value)> = Vec::new();
        for name in names {
            let (tool, from) = state.live.tool_name(&ctx, &name);
            if from.as_deref() == Some(server) && !out.iter().any(|(seen, _)| *seen == tool) {
                out.push((tool.clone(), json!({"name": tool, "description": ""})));
            }
        }
        out.into_iter().map(|(_, tool)| tool).collect()
    }

    /// One MCP server's tools for the menu: its own listing, or what was seen when it can't be listed.
    pub(crate) async fn mcp_tools(&self, server: &str) -> Vec<Value> {
        let Some(config) = self.lock().mcp_resolved.get(server).cloned() else { return self.seen_mcp_tools(server) };
        let Ok(host) = self.host() else { return self.seen_mcp_tools(server) };
        let key = config.to_string();
        let fresh = |state: &crate::session::State| {
            state.mcp_listings.get(server).filter(|held| held.key == key && held.failed.is_none_or(|at| at.elapsed() <= RETRY)).map(|held| held.tools.clone())
        };
        let held = fresh(&self.lock());
        let tools = match held {
            Some(tools) => tools,
            None => {
                let listed = host.workspace.mcp_tools(&self.id, server, &config).await;
                let tools = listed.map(|tools| tools.iter().filter_map(entry).collect::<Vec<_>>());
                let failed = tools.is_none().then(Instant::now);
                self.lock().mcp_listings.insert(server.to_owned(), Listing { key, failed, tools: tools.clone() });
                tools
            }
        };
        tools.unwrap_or_else(|| self.seen_mcp_tools(server))
    }
}

/// The names (lower case) a menu's choices take: commands and skills, with their aliases. A tool takes none.
fn taken(choices: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for choice in choices {
        if choice.get("kind").and_then(Value::as_str) == Some("Tool") || choice.get("source").and_then(Value::as_str) == Some("Script") {
            continue;
        }
        let aliases = choice.get("aliases").and_then(Value::as_array).into_iter().flatten();
        for word in [choice.get("name"), choice.get("command")].into_iter().flatten().chain(aliases).filter_map(Value::as_str) {
            let name = word.strip_prefix('/').unwrap_or(word).to_lowercase();
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

/// What the Botkins session adds to the base menu: `/goal` and `/plan` for a person's chat, and the
/// commands of the installed plugins that no other command has taken.
pub fn botkins_menu(menu: &mut Value, spec: &bk_proto::session::Spec, plugins_allowed: bool) {
    let Some(choices) = menu.get_mut("choices").and_then(Value::as_array_mut) else { return };
    if !spec.sources_only && !spec.unattended {
        choices.retain(|item| !matches!(item.get("command").and_then(Value::as_str), Some("goal" | "plan")));
        choices.push(json!({"name": "goal", "command": "goal", "kind": "Command", "source": "Botkins", "description": "Start or manage a goal in this chat.", "hint": "[objective | pause | resume | stop]", "duringTurn": true}));
        choices.push(json!({"name": "plan", "command": "plan", "kind": "Command", "source": "Botkins", "description": "Draft a plan before making changes.", "hint": "[request | off]", "duringTurn": false}));
    }
    let commands = spec.plugin_commands.as_deref().unwrap_or_default();
    if spec.sources_only || commands.is_empty() || !plugins_allowed {
        return;
    }
    let mut names = taken(choices);
    // The desktop also answers this spelling of /model before sending.
    names.push("models".to_owned());
    for command in commands {
        let text = |key: &str| command.get(key).and_then(Value::as_str).unwrap_or_default();
        if names.iter().any(|name| name == text("key")) || (bk_base::json::truthy(command.get("manual").unwrap_or(&Value::Null)) && spec.unattended) {
            continue;
        }
        let mut choice = json!({"name": text("name"), "command": text("name"), "aliases": [], "kind": "Command", "source": "plugin", "description": text("description"), "duringTurn": false});
        if !text("hint").is_empty()
            && let Some(fields) = choice.as_object_mut()
        {
            fields.insert("hint".into(), json!(text("hint")));
        }
        choices.push(choice);
    }
}
