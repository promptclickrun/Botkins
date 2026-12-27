//! One conversation a program runs: `AcpSession` of `providers/acp/index.mjs`.

use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{Arc, Weak},
    time::Duration,
};

use async_trait::async_trait;
use bk_next::{
    agents::{
        AgentSession, Desk,
        desk::{self, Card, Teller},
    },
    ask_card::display_value,
    bridge::BridgeCall,
    failure::{Failure, Outcome, PROVIDER_EXIT, missing_conversation},
    skills::Support,
};
use bk_proto::session::{Opened, Send as SendParams, Sent, Spec, ToolAnswer, ToolCard};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::{
    agent::{Shared, bridge_key},
    client::{CLOSING, Connection, Hearer, SESSION, SETTING, cancelled, effort_option, live_of, offered},
};

/// Botkins' tools as the agent knows their server.
const BRIDGE: &str = "botkins";
/// How long a program has to end its turn after it was asked to, before it is ended itself.
const STOP_GRACE: Duration = Duration::from_secs(10);
/// From this release Antigravity shows its model only the tools of the servers it is told to load at
/// once: without this it wouldn't see Botkins' tools.
const EAGER_TOOLS_RELEASE: (u64, u64, u64) = (1, 5, 26);

/// The name Botkins gives a built-in kind of tool.
fn tool_name_of(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "read" => "read",
        "edit" | "delete" | "move" => "edit",
        "search" => "search",
        "execute" => "shell",
        "think" => "think",
        "fetch" => "web_fetch",
        "switch_mode" => "task_complete",
        _ => return None,
    })
}

/// The kind of card a built-in kind of tool gets. A call of one of these is never an MCP server's,
/// whatever its title says: for a shell call the title is the command line, which the model writes.
fn card_kind(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "execute" => "shell",
        "edit" | "delete" | "move" => "write",
        "read" | "search" => "read",
        "fetch" => "url",
        _ => return None,
    })
}

fn only_reads(kind: &str) -> bool {
    matches!(kind, "read" | "search" | "think")
}

/// The tool's own name, when a title names a tool of `server`.
fn of_server(server: &str, title: &str) -> Option<String> {
    let pattern = format!(r"(?i)^(?:mcp__)?{}(?:__|_|-|: ?|/|\.)(.+)$", regex::escape(server));
    let found = regex::Regex::new(&pattern).ok()?.captures(title)?.get(1)?.as_str().to_owned();
    Some(bk_base::js::trim(&found).to_owned())
}

/// A tool call as it is told: its name, the MCP server it is of, and whether it is one of Botkins' own.
struct Named {
    name: String,
    server: Option<String>,
    own: bool,
}

fn name_of(call: &Value, own: &HashSet<String>, servers: &[String]) -> Named {
    let kind = call.get("kind").and_then(Value::as_str).unwrap_or_default();
    let title = call.get("title").and_then(Value::as_str).unwrap_or_default();
    if card_kind(kind).is_none() {
        if let Some(name) = of_server(BRIDGE, title).filter(|name| own.contains(name)) {
            return Named { name, server: None, own: true };
        }
        for server in servers {
            if let Some(name) = of_server(server, title) {
                return Named { name, server: Some(server.clone()), own: false };
            }
        }
    }
    let first = title.split(|c: char| c.is_whitespace() || matches!(c, '(' | ':')).next().unwrap_or_default();
    let name = tool_name_of(kind).map_or_else(|| if first.is_empty() { "tool".to_owned() } else { first.to_owned() }, str::to_owned);
    Named { name, server: None, own: false }
}

/// The words in a list of content parts.
fn text_of(content: Option<&Value>) -> String {
    let parts: Vec<&Value> = match content {
        Some(Value::Array(parts)) => parts.iter().collect(),
        Some(part) if !part.is_null() => vec![part],
        _ => Vec::new(),
    };
    parts
        .into_iter()
        .filter_map(|part| {
            if let Some(text) = part.get("text").and_then(Value::as_str).or_else(|| part.pointer("/content/text").and_then(Value::as_str)) {
                return Some(text.to_owned());
            }
            (part.get("type").and_then(Value::as_str) == Some("diff")).then(|| {
                let text = |key: &str| part.get(key).and_then(Value::as_str).unwrap_or_default();
                format!("{}\n{}", text("path"), text("newText"))
            })
        })
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// A prompt's usage. The protocol counts input apart from the cache; an agent that passes on a count
/// that holds it reports a total smaller than the sum, and then the cached part is taken out.
fn usage_of(usage: &Value, model: Option<&Value>) -> Value {
    let count = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or_default();
    let (mut input, output) = (count("inputTokens"), count("outputTokens"));
    let (read, write, thought) = (count("cachedReadTokens"), count("cachedWriteTokens"), count("thoughtTokens"));
    if let Some(total) = usage.get("totalTokens").and_then(Value::as_u64)
        && read + write > 0
        && total < input + output + thought + read + write
    {
        input = input.saturating_sub(read + write);
    }
    let mut data = json!({"inputTokens": input, "outputTokens": output, "cacheReadTokens": read, "cacheWriteTokens": write});
    if let Some(model) = model {
        data["model"] = model.clone();
    }
    data
}

/// An MCP server as the protocol writes it, or none when the program can't connect to that kind.
fn server_of(name: &str, server: &Value, capabilities: &Value) -> Option<Value> {
    let pairs = |values: Option<&Value>| {
        values
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .map(|(name, value)| json!({"name": name, "value": value.as_str().map_or_else(|| value.to_string(), str::to_owned)}))
            .collect::<Vec<_>>()
    };
    if server.get("type").and_then(Value::as_str) == Some("stdio") {
        let args = server.get("args").cloned().filter(|args| !args.is_null()).unwrap_or_else(|| json!([]));
        return Some(json!({"name": name, "command": server.get("command"), "args": args, "env": pairs(server.get("env"))}));
    }
    let kind = if server.get("type").and_then(Value::as_str) == Some("sse") { "sse" } else { "http" };
    (capabilities.get(kind).and_then(Value::as_bool) == Some(true))
        .then(|| json!({"type": kind, "name": name, "url": server.get("url"), "headers": pairs(server.get("headers"))}))
}

fn release_of(text: &str) -> Option<(u64, u64, u64)> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let mut parts = text[start..].split(|c: char| !c.is_ascii_digit());
    let mut next = || parts.next().and_then(|part| part.parse().ok());
    Some((next()?, next()?, next()?))
}

/// A tool call of the turn that runs.
struct Call {
    id: String,
    name: String,
    reads: bool,
    done: bool,
}

struct Turn {
    teller: Teller,
    cancel: CancellationToken,
    text: Vec<String>,
    thinking: Option<String>,
    /// A tool ran since the last words: the next ones start a new paragraph.
    gap: bool,
    calls: Vec<Call>,
}

#[derive(Default)]
struct State {
    turn: Option<Turn>,
    stop_requested: bool,
    closed: bool,
    /// The program is telling an old conversation again: that is not this turn.
    replaying: bool,
    plan_mode: bool,
    plan: Vec<Value>,
    /// The conversation so far, for a program that lost it.
    lost: String,
    /// The names of the Botkins tools offered.
    own: HashSet<String>,
    bridged: bool,
}

#[derive(Clone)]
struct Started {
    connection: Arc<Connection>,
    /// The program's own id of the conversation.
    reference: String,
}

pub(crate) struct AcpSession {
    me: Weak<AcpSession>,
    shared: Arc<Shared>,
    desk: Desk,
    id: String,
    bridge_name: String,
    skills: Support,
    spec: Mutex<Spec>,
    started: tokio::sync::Mutex<Option<Started>>,
    state: Mutex<State>,
}

impl AcpSession {
    pub fn new(shared: Arc<Shared>, spec: Spec, desk: Desk) -> Arc<Self> {
        let id = spec.session_id.clone();
        let hash = desk::told(&id);
        let bridge_name = format!("{}-{}", shared.program.id, &hash[..16]);
        let skills = bk_next::skills::support(&spec);
        let state = State { plan_mode: spec.native_plan, ..State::default() };
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            shared,
            desk,
            id,
            bridge_name,
            skills,
            spec: Mutex::new(spec),
            started: tokio::sync::Mutex::default(),
            state: Mutex::new(state),
        })
    }

    fn model_of(&self, key: &str) -> Option<Value> {
        self.spec.lock().model.get(key).cloned()
    }

    fn servers_of(&self) -> Vec<String> {
        self.spec.lock().mcp_servers.keys().cloned().collect()
    }

    /// Makes sure the program holds this conversation: the one it had, else a new one.
    async fn start(&self) -> Outcome<Started> {
        let mut started = self.started.lock().await;
        if let Some(held) = started.as_ref() {
            if !held.connection.rpc.is_closed() && !held.connection.rpc.has_ended() {
                return Ok(held.clone());
            }
            *started = None;
        }
        let spec = self.spec.lock().clone();
        let shared = &self.shared;
        let (key, connection) = shared.connection(&self.desk, spec.bot_id.as_deref(), &spec.shell_home).await?;

        // A program that can't connect to an HTTP MCP server gets no Botkins tools (its status says so).
        let endpoint = connection.takes_http_tools().then(|| {
            let tools: Vec<ToolCard> = spec.tools.iter().chain(self.skills.tools.iter()).cloned().collect();
            self.state.lock().own = tools.iter().map(|tool| tool.name.clone()).collect();
            let key = (!spec.temporary).then(|| bridge_key(shared.program, &self.id));
            self.state.lock().bridged = true;
            self.desk.bridge.open(&self.bridge_name, tools, key.as_deref())
        });
        let capabilities = connection.capabilities.get("mcpCapabilities").cloned().unwrap_or(Value::Null);
        let mut servers: Vec<Value> = self
            .desk
            .mcp_servers(&self.id, &spec)
            .await
            .iter()
            .filter(|(name, _)| name.as_str() != BRIDGE)
            .filter_map(|(name, server)| server_of(name, server, &capabilities))
            .collect();
        if let Some(endpoint) = &endpoint {
            servers.push(json!({
                "type": "http", "name": BRIDGE, "url": endpoint.url,
                "headers": [{"name": "Authorization", "value": format!("Bearer {}", endpoint.secret)}],
            }));
        }
        let version = connection.agent_info.get("version").and_then(Value::as_str).and_then(release_of);
        let eager = shared.program.id == "antigravity" && endpoint.is_some() && version.is_some_and(|version| version >= EAGER_TOOLS_RELEASE);
        let params = |extra: Value| {
            let mut params = json!({"cwd": spec.folder, "mcpServers": servers});
            if let (Some(target), Value::Object(fields)) = (params.as_object_mut(), extra) {
                target.extend(fields);
                if eager {
                    target.insert("_meta".into(), json!({"antigravity": {"eagerMcpServers": [BRIDGE]}}));
                }
            }
            params
        };

        let agent_key = spec.shell_home.is_object().then(|| key.clone());
        let known = spec.established.then(|| shared.store.get(&self.id)).flatten();
        let held = known.as_ref().and_then(|record| {
            let same = record.get("agentKey").and_then(Value::as_str) == agent_key.as_deref();
            let reference = record.get("ref").and_then(Value::as_str).filter(|_| same)?;
            let live = connection.live.lock().contains_key(reference);
            (live || connection.capabilities.get("loadSession").and_then(Value::as_bool) == Some(true)).then(|| reference.to_owned())
        });
        let hearer: Weak<dyn Hearer> = self.me.clone();
        let mut reference = None;
        if let Some(held) = held {
            if connection.live.lock().contains_key(&held) {
                // The program still has it from an earlier turn: it goes on, with the servers it was given then.
                connection.listen(&held, hearer.clone());
                reference = Some(held);
            } else {
                // Loading tells the conversation again as updates; they are the past, not this turn.
                self.state.lock().replaying = true;
                connection.listen(&held, hearer.clone());
                let loaded = connection.call("session/load", params(json!({"sessionId": held})), SESSION).await;
                self.state.lock().replaying = false;
                match loaded {
                    Ok(opened) => {
                        connection.live.lock().insert(held.clone(), live_of(&opened));
                        reference = Some(held);
                    }
                    Err(error) if error.message.to_lowercase().contains("already loaded") => reference = Some(held),
                    Err(error) if missing_conversation(&error.message) || error.code == json!(-32002) => {
                        connection.forget(&held);
                        if !spec.temporary {
                            shared.store.delete(&self.id);
                        }
                    }
                    Err(error) => {
                        connection.forget(&held);
                        return Err(shared.failure(&error));
                    }
                }
            }
        }
        let reference = match reference {
            Some(reference) => reference,
            None => {
                let opened = connection.call("session/new", params(json!({})), SESSION).await.map_err(|error| shared.failure(&error))?;
                let reference = opened
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| Failure::new(format!("{} didn't start a conversation.", shared.program.name)))?
                    .to_owned();
                connection.live.lock().insert(reference.clone(), live_of(&opened));
                connection.listen(&reference, hearer);
                // A conversation the program doesn't hold goes on from Botkins' own messages.
                let lost = if spec.established && spec.has_replies { self.desk.earlier(&self.id).await } else { String::new() };
                self.state.lock().lost = lost;
                if !spec.temporary {
                    let mut record = json!({"ref": reference, "told": "", "botId": spec.bot_id});
                    if let Some(key) = &agent_key {
                        record["agentKey"] = json!(key);
                    }
                    shared.store.set(&self.id, record);
                }
                reference
            }
        };
        connection.live.lock().entry(reference.clone()).or_default();
        let held = Started { connection, reference };
        self.apply_model(&held).await?;
        *started = Some(held.clone());
        Ok(held)
    }

    /// Puts the session on the chat's model and thinking level, where the program lets a client choose.
    async fn apply_model(&self, started: &Started) -> Outcome<()> {
        let Started { connection, reference } = started;
        let live = connection.live.lock().get(reference).cloned().unwrap_or_default();
        let wanted = self.model_of("model");
        if let Some(wanted) = wanted.as_ref().and_then(Value::as_str).filter(|model| !model.is_empty() && *model != "default")
            && live.model.as_deref() != Some(wanted)
        {
            connection
                .call("session/set_model", json!({"sessionId": reference, "modelId": wanted}), SETTING)
                .await
                .map_err(|error| self.shared.failure(&error))?;
            if let Some(held) = connection.live.lock().get_mut(reference) {
                held.model = Some(wanted.to_owned());
            }
        }
        let effort = self.model_of("reasoningEffort");
        if let Some(effort) = effort.as_ref().and_then(Value::as_str).filter(|effort| !effort.is_empty())
            && let Some(option) = effort_option(&live.options)
            && option.get("currentValue").and_then(Value::as_str) != Some(effort)
            && offered(option).iter().any(|value| value == effort)
        {
            let id = option.get("id").and_then(Value::as_str).unwrap_or_default();
            let set = connection.call("session/set_config_option", json!({"sessionId": reference, "configId": id, "value": effort}), SETTING).await;
            if set.is_ok()
                && let Some(held) = connection.live.lock().get_mut(reference)
                && let Some(option) = held.options.iter_mut().find(|option| option.get("id").and_then(Value::as_str) == Some(id))
            {
                option["currentValue"] = json!(effort);
            }
        }
        Ok(())
    }

    /// Records a tool call the first time it is seen. True when it was told now.
    fn begin_call(&self, state: &mut State, update: &Value) -> bool {
        let Some(id) = update.get("toolCallId").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return false };
        let servers = self.servers_of();
        let named = name_of(update, &state.own, &servers);
        let Some(turn) = state.turn.as_mut() else { return false };
        if turn.calls.iter().any(|call| call.id == id) {
            return false;
        }
        let kind = update.get("kind").and_then(Value::as_str).unwrap_or_default();
        let title = update.get("title").and_then(Value::as_str).unwrap_or(&named.name);
        let arguments = update.get("rawInput").filter(|input| input.is_object() || input.is_array()).cloned().unwrap_or_else(|| json!({"description": title}));
        let mut data = json!({"toolCallId": id, "toolName": named.name, "arguments": arguments});
        if let Some(server) = &named.server {
            data["mcpServerName"] = json!(server);
            data["mcpToolName"] = json!(named.name);
        }
        turn.calls.push(Call { id: id.to_owned(), name: named.name, reads: only_reads(kind), done: false });
        turn.teller.tell("tool.execution_start", data);
        true
    }

    fn finish_call(&self, state: &mut State, id: &str, success: bool, output: &str) {
        let Some(turn) = state.turn.as_mut() else { return };
        let Some(call) = turn.calls.iter_mut().find(|call| call.id == id && !call.done) else { return };
        call.done = true;
        let mut data = json!({"toolCallId": id, "success": success});
        if !output.is_empty() {
            data["result"] = json!({"content": output});
        }
        if !success {
            data["error"] = json!({"message": if output.is_empty() { "Failed" } else { output }});
        }
        turn.teller.tell("tool.execution_complete", data);
    }

    /// A program that acts without asking: the call is put on record when it reports it.
    fn save_start(&self, turn: &Turn, call: &Call) {
        if call.reads {
            return;
        }
        let (desk, teller, cancel) = (self.desk.clone(), turn.teller.clone(), turn.cancel.clone());
        let (id, name) = (call.id.clone(), call.name.clone());
        tokio::spawn(async move {
            desk.on_record(teller.session(), teller.turn(), &id, &name, false, &cancel).await;
        });
    }

    fn update(&self, update: &Value) {
        let mut state = self.state.lock();
        if state.replaying {
            return;
        }
        let text = |key: &str| update.get(key).and_then(Value::as_str).unwrap_or_default();
        match text("sessionUpdate") {
            "agent_message_chunk" => {
                let Some(turn) = state.turn.as_mut() else { return };
                let Some(chunk) = update.pointer("/content/text").and_then(Value::as_str).filter(|chunk| !chunk.is_empty()) else { return };
                if turn.gap && !turn.text.is_empty() {
                    turn.text.push("\n\n".into());
                    turn.teller.tell("assistant.message_delta", json!({"deltaContent": "\n\n"}));
                }
                turn.gap = false;
                turn.text.push(chunk.to_owned());
                turn.teller.tell("assistant.message_delta", json!({"deltaContent": chunk}));
            }
            "agent_thought_chunk" => {
                let Some(turn) = state.turn.as_mut() else { return };
                let Some(chunk) = update.pointer("/content/text").and_then(Value::as_str).filter(|chunk| !chunk.is_empty()) else { return };
                let id = turn.thinking.get_or_insert_with(|| format!("thought-{}", bk_base::time::now_ms())).clone();
                turn.teller.tell("assistant.reasoning_delta", json!({"reasoningId": id, "deltaContent": chunk}));
            }
            "tool_call" => {
                if let Some(turn) = state.turn.as_mut() {
                    turn.thinking = None;
                    turn.gap = true;
                }
                if self.begin_call(&mut state, update)
                    && let Some(turn) = state.turn.as_ref()
                    && let Some(call) = turn.calls.last()
                {
                    self.save_start(turn, call);
                }
            }
            "tool_call_update" => {
                if self.begin_call(&mut state, update)
                    && let Some(turn) = state.turn.as_ref()
                    && let Some(call) = turn.calls.last()
                {
                    self.save_start(turn, call);
                }
                let status = text("status");
                if status != "completed" && status != "failed" {
                    return;
                }
                let mut output = text_of(update.get("content"));
                if output.is_empty() {
                    output = match update.get("rawOutput") {
                        Some(Value::String(said)) => said.clone(),
                        Some(said) if !said.is_null() => display_value(said, Some(12_000)),
                        _ => String::new(),
                    };
                }
                self.finish_call(&mut state, text("toolCallId"), status == "completed", &output);
            }
            "plan" => {
                state.plan = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(|(at, entry)| json!({"id": (at + 1).to_string(), "title": entry.get("content"), "status": entry.get("status")}))
                    .collect();
                if let Some(turn) = state.turn.as_ref() {
                    turn.teller.tell("session.todos_changed", json!({}));
                }
            }
            "usage_update" => {
                let Some(size) = update.get("size").and_then(Value::as_u64).filter(|size| *size > 0) else { return };
                if let Some(turn) = state.turn.as_ref() {
                    let used = update.get("used").and_then(Value::as_u64).unwrap_or_default();
                    turn.teller.tell("session.usage_info", json!({"currentTokens": used, "tokenLimit": size}));
                }
                // The model list has no numbers: the window a turn reports is kept for it.
                if let Some(model) = self.model_of("model").as_ref().and_then(Value::as_str) {
                    self.shared.limits.lock().note(model, &bk_base::json!({"contextWindow": size}));
                }
            }
            _ => {}
        }
    }

    /// `session/request_permission`: Botkins' rules and the person decide, and the answer picks one of
    /// the program's options.
    async fn decide(self: Arc<Self>, request: Value) -> Value {
        let options = request.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
        let pick =
            |kinds: &[&str]| kinds.iter().find_map(|kind| options.iter().find(|option| option.get("kind").and_then(Value::as_str) == Some(kind))).cloned();
        let selected = |option: Option<Value>| match option.and_then(|option| option.get("optionId").cloned()) {
            Some(id) => json!({"outcome": {"outcome": "selected", "optionId": id}}),
            None => cancelled(),
        };
        let allowed = selected(pick(&["allow_once", "allow_always"]).or_else(|| options.first().cloned()));
        let refused = selected(pick(&["reject_once", "reject_always"]));
        let call = request.get("toolCall").cloned().unwrap_or_else(|| json!({}));
        let call_id = call.get("toolCallId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned);
        let servers = self.servers_of();
        let (teller, cancel, named, told_now) = {
            let mut state = self.state.lock();
            let named = name_of(&call, &state.own, &servers);
            let Some((teller, cancel)) = state.turn.as_ref().map(|turn| (turn.teller.clone(), turn.cancel.clone())) else { return refused };
            if cancel.is_cancelled() {
                return cancelled();
            }
            // The start is told first, so that it is on record before the call acts.
            let told_now = !named.own && self.begin_call(&mut state, &call);
            (teller, cancel, named, told_now)
        };
        // One of Botkins' own tools asks for itself, and its call is put on record when it runs.
        if named.own {
            return allowed;
        }
        let kind = call.get("kind").and_then(Value::as_str).unwrap_or_default();
        let card_kind = if named.server.is_some() { "mcp" } else { card_kind(kind).unwrap_or("custom-tool") };
        let input = call.get("rawInput").filter(|input| !input.is_null());
        let preview = input
            .and_then(|input| ["command", "path", "url"].iter().find_map(|key| input.get(*key).filter(|value| !value.is_null())))
            .map(|value| value.as_str().map_or_else(|| value.to_string(), str::to_owned))
            .unwrap_or_else(|| {
                let said = text_of(call.get("content"));
                if said.is_empty() { display_value(input.unwrap_or(&json!({})), None) } else { said }
            });
        let label = if card_kind == "shell" {
            "Shell command".to_owned()
        } else if let Some(server) = &named.server {
            format!("{server} / {}", named.name)
        } else {
            call.pointer("/locations/0/path").and_then(Value::as_str).map_or_else(|| named.name.clone(), str::to_owned)
        };
        let title = call.get("title").and_then(Value::as_str).filter(|title| !title.is_empty()).unwrap_or("Allow this?");
        let detail = display_value(&call, None);
        let card = Card { kind: card_kind, tool: &named.name, title, label: &label, preview: &preview, detail: &detail, call_id: call_id.as_deref() };
        let (session, turn) = (teller.session().to_owned(), teller.turn().to_owned());
        let id = call_id.clone().unwrap_or_default();
        let yes = self.desk.allows(&session, &turn, &card.to_value(), &cancel).await
            && self.desk.on_record(&session, &turn, &id, &named.name, only_reads(kind), &cancel).await;
        if cancel.is_cancelled() {
            return cancelled();
        }
        if yes {
            return allowed;
        }
        if told_now {
            self.finish_call(&mut self.state.lock(), &id, false, "Not allowed.");
        }
        refused
    }

    /// The failure of a turn whose request failed.
    fn broken(&self, connection: &Connection, error: &bk_plans::rpc::RpcError) -> Failure {
        let program = self.shared.program;
        if !connection.rpc.is_closed() && !connection.rpc.has_ended() {
            return self.shared.failure(error);
        }
        let open = self.state.lock().turn.as_ref().and_then(|turn| turn.calls.iter().find(|call| !call.done && !call.reads).map(|call| call.name.clone()));
        let said = match open {
            Some(name) => format!(
                "{} stopped while it was running {name}. It may or may not have happened, so check before you ask again. {}",
                program.name, error.message
            ),
            None => format!("{} stopped: {}", program.name, error.message),
        };
        Failure::coded(PROVIDER_EXIT, said)
    }

    /// Asks for the reply and waits for it. A stop asks the program to end; one that doesn't is ended.
    async fn prompt(&self, started: &Started, prompt: Value, timeout: Duration, cancel: &CancellationToken) -> Result<Value, bk_plans::rpc::RpcError> {
        let Started { connection, reference } = started;
        let request = connection.call("session/prompt", json!({"sessionId": reference, "prompt": prompt}), timeout);
        tokio::pin!(request);
        let never = Duration::from_secs(365 * 24 * 60 * 60);
        let (mut stopping, mut ending, mut deadline) = (false, false, Instant::now() + never);
        // A program's process can end while something it started still holds its output open.
        let mut look = tokio::time::interval(Duration::from_millis(500));
        let mut gone = 0;
        loop {
            tokio::select! {
                result = &mut request => return result,
                _ = cancel.cancelled(), if !stopping => {
                    stopping = true;
                    deadline = Instant::now() + STOP_GRACE;
                    let _ = connection.rpc.notify("session/cancel", Some(json!({"sessionId": reference}))).await;
                }
                _ = tokio::time::sleep_until(deadline), if stopping => {
                    if ending {
                        return Err(bk_plans::rpc::RpcError::exit(format!("{} didn't stop.", self.shared.program.name)));
                    }
                    ending = true;
                    deadline = Instant::now() + Duration::from_secs(3);
                    connection.rpc.kill().await;
                }
                _ = look.tick() => {
                    if connection.rpc.has_ended() {
                        gone += 1;
                        if gone > 3 {
                            return Err(bk_plans::rpc::RpcError::exit("The model provider's process stopped."));
                        }
                    }
                }
            }
        }
    }

    async fn turn(&self, params: &SendParams, cancel: &CancellationToken) -> Outcome<Sent> {
        let started = tokio::select! {
            started = self.start() => started?,
            _ = cancel.cancelled() => return Ok(Sent::default()),
        };
        let spec = self.spec.lock().clone();
        let preamble = desk::preamble(&spec, &self.skills);
        let told = desk::told(&preamble);
        let fresh = spec.temporary
            || self.shared.store.get(&self.id).and_then(|record| record.get("told").and_then(Value::as_str).map(str::to_owned)) != Some(told.clone());
        let (plan, lost) = {
            let state = self.state.lock();
            // Stop was pressed while the program was still starting: the turn never begins.
            if state.stop_requested || state.closed {
                return Ok(Sent::default());
            }
            (state.plan_mode, state.lost.clone())
        };
        let said = params.message.get("prompt").and_then(Value::as_str).unwrap_or_default();
        let text = desk::first_words(fresh.then_some((preamble.as_str(), lost.as_str())), plan, said);
        let mut prompt = vec![json!({"type": "text", "text": text})];
        for attachment in params.message.get("attachments").and_then(Value::as_array).into_iter().flatten() {
            let text = |key: &str| attachment.get(key).and_then(Value::as_str).unwrap_or_default();
            prompt.push(json!({"type": "resource_link", "uri": format!("file://{}", text("path")), "name": text("name")}));
        }
        let teller = self.desk.teller(&self.id, &params.turn);
        teller.tell("user.message", json!({}));
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or_default());
        let answer = self.prompt(&started, Value::Array(prompt), timeout, cancel).await;
        let reply = self.state.lock().turn.as_ref().map(|turn| bk_base::js::trim(&turn.text.concat()).to_owned()).unwrap_or_default();
        let result = match answer {
            Ok(result) => result,
            Err(error) => {
                // Whatever went wrong, the program must not go on working on a turn nobody waits for.
                let _ = started.connection.rpc.notify("session/cancel", Some(json!({"sessionId": started.reference}))).await;
                if cancel.is_cancelled() {
                    return Ok(Sent { text: reply, stop_reason: None });
                }
                return Err(self.broken(&started.connection, &error));
            }
        };
        if !spec.temporary {
            self.shared.store.update(&self.id, |record| record["told"] = json!(told));
        }
        self.state.lock().lost.clear();
        if let Some(usage) = result.get("usage").filter(|usage| !usage.is_null()) {
            teller.tell("assistant.usage", usage_of(usage, self.model_of("model").as_ref()));
        }
        let stop = result.get("stopReason").and_then(Value::as_str);
        if !cancel.is_cancelled() && reply.is_empty() {
            let name = self.shared.program.name;
            if stop == Some("refusal") {
                return Err(Failure::new(format!("{name} declined to answer this.")));
            }
            if stop == Some("max_tokens") {
                return Err(Failure::new(format!("{name} ran out of room before it could answer.")));
            }
        }
        let wanted = spec.sources_only && params.message.get("includeStopReason").and_then(Value::as_bool) == Some(true);
        Ok(Sent { text: reply, stop_reason: stop.filter(|_| wanted).map(str::to_owned) })
    }

    fn end_turn(&self) {
        self.state.lock().turn = None;
    }
}

impl Hearer for AcpSession {
    fn updated(&self, update: &Value) {
        self.update(update);
    }

    fn permission(self: Arc<Self>, params: Value) -> Pin<Box<dyn Future<Output = Value> + Send>> {
        Box::pin(self.decide(params))
    }
}

/// Ends the turn when its send is over, however it is left.
struct Ends<'a>(&'a AcpSession);

impl Drop for Ends<'_> {
    fn drop(&mut self) {
        self.0.end_turn();
    }
}

#[async_trait]
impl AgentSession for AcpSession {
    fn id(&self) -> &str {
        &self.id
    }

    fn bridge_name(&self) -> &str {
        &self.bridge_name
    }

    fn opened(&self) -> Opened {
        Opened {
            native_history: false,
            resumed: false,
            harness: self.shared.program.id.to_owned(),
            model: Value::Object(self.spec.lock().model.clone()),
            added: desk::added(&self.skills),
        }
    }

    fn is_working(&self) -> bool {
        self.state.lock().turn.is_some()
    }

    async fn warm(&self) -> Outcome<()> {
        self.start().await.map(drop)
    }

    async fn send(&self, params: SendParams, cancel: CancellationToken) -> Outcome<Sent> {
        let cancel = cancel.child_token();
        {
            let mut state = self.state.lock();
            if state.turn.is_some() {
                return Err(Failure::new("This conversation is already working."));
            }
            state.stop_requested = false;
            let teller = self.desk.teller(&self.id, &params.turn);
            state.turn = Some(Turn { teller, cancel: cancel.clone(), text: Vec::new(), thinking: None, gap: false, calls: Vec::new() });
        }
        let _ends = Ends(self);
        self.turn(&params, &cancel).await
    }

    fn abort(&self) {
        let mut state = self.state.lock();
        state.stop_requested = true;
        if let Some(turn) = state.turn.as_ref() {
            turn.cancel.cancel();
        }
    }

    async fn close(&self, discard: bool) {
        self.abort();
        let (bridged, temporary) = {
            let mut state = self.state.lock();
            state.closed = true;
            (state.bridged, self.spec.lock().temporary)
        };
        if bridged {
            self.desk.bridge.close(&self.bridge_name);
        }
        let started = self.started.try_lock().ok().and_then(|started| started.clone());
        let Some(Started { connection, reference }) = started else { return };
        connection.forget(&reference);
        if discard && !temporary {
            self.shared.store.delete(&self.id);
            self.desk.bridge.forget(&bridge_key(self.shared.program, &self.id));
        }
        if discard || temporary {
            connection.live.lock().remove(&reference);
            let _ = connection.call("session/close", json!({"sessionId": reference}), CLOSING).await;
        }
    }

    async fn bridge_call(&self, call: BridgeCall, cancel: CancellationToken) -> ToolAnswer {
        let turn = self.state.lock().turn.as_ref().filter(|turn| !turn.cancel.is_cancelled()).map(|turn| (turn.teller.turn().to_owned(), turn.cancel.clone()));
        let Some((turn, turn_cancel)) = turn else {
            return ToolAnswer {
                content: vec![json!({"type": "text", "text": "This chat isn't working on a reply, so its tools can't be used now."})],
                is_error: true,
            };
        };
        self.desk.run_tool(&self.id, &turn, &self.skills, &call, &turn_cancel, cancel).await
    }

    async fn switch_model(&self, model: Map<String, Value>) -> Outcome<()> {
        self.spec.lock().model = model;
        let started = self.started.lock().await.clone();
        match started {
            Some(started) => self.apply_model(&started).await,
            None => Ok(()),
        }
    }

    async fn set_mode(&self, mode: &str) -> Outcome<bool> {
        self.state.lock().plan_mode = mode == "plan";
        Ok(true)
    }

    async fn inventory(&self, _tools: Option<Value>) -> Outcome<Value> {
        let spec = self.spec.lock().clone();
        Ok(desk::inventory(self.shared.program.name, &spec, &spec.mcp_servers, &self.skills))
    }

    fn todos(&self) -> Value {
        let state = self.state.lock();
        if state.plan.is_empty() { Value::Null } else { json!({"rows": state.plan, "dependencies": []}) }
    }
}
