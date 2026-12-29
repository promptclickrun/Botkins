//! What every agent's session does with the harness, whichever program runs the conversation: telling
//! the chat what happens, asking for permission, running Botkins' own tools and putting the first words
//! of a message together. The ACP agents use it, and so does any other agent.
//!
//! The events, the cards and the tool calls have the names and fields of the engine's sessions, since
//! the workspace reads them the same way.

use std::sync::Arc;

use bk_proto::session::{Added, Spec, Told, ToolAnswer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{
    agents::Desk,
    bridge::BridgeCall,
    inventory::{ServerView, build_inventory},
    session::{PLAN_LINE, earlier_conversation},
    skills::Support,
    workspace::Workspace,
};

/// Tells the workspace of one turn of a session.
#[derive(Clone)]
pub struct Teller {
    workspace: Arc<dyn Workspace>,
    session: String,
    turn: String,
}

impl Teller {
    pub fn session(&self) -> &str {
        &self.session
    }

    pub fn turn(&self) -> &str {
        &self.turn
    }

    /// Something happened: `assistant.message_delta`, `tool.execution_start` and the like.
    pub fn tell(&self, kind: &str, data: Value) {
        self.tell_from(kind, data, None);
    }

    /// Something a helper of the agent did.
    pub fn tell_from(&self, kind: &str, data: Value, agent: Option<&str>) {
        self.workspace.event(Told {
            session_id: self.session.clone(),
            turn: self.turn.clone(),
            kind: kind.to_owned(),
            data,
            id: None,
            agent_id: agent.map(str::to_owned),
        });
    }
}

/// What a permission card says.
pub struct Card<'a> {
    /// "shell", "write", "read", "url", "mcp" or "custom-tool".
    pub kind: &'a str,
    pub tool: &'a str,
    pub title: &'a str,
    pub label: &'a str,
    pub preview: &'a str,
    pub detail: &'a str,
    /// The agent's id for the call, so that the chat knows which step waits.
    pub call_id: Option<&'a str>,
}

impl Card<'_> {
    pub fn to_value(&self) -> Value {
        let remember = (!self.preview.is_empty() && self.kind != "custom-tool").then(|| json!(["this exact request", self.kind, self.preview]));
        let mut card = json!({
            "kind": self.kind,
            "toolName": self.tool,
            "title": self.title,
            "label": self.label,
            "preview": self.preview,
            "detail": self.detail,
            "remember": remember,
            "readOnly": self.kind == "read",
            "sandboxEscape": false,
            "managed": false,
        });
        if let Some(call) = self.call_id {
            card["toolCallId"] = json!(call);
        }
        card
    }
}

/// What goes ahead of the first message of a conversation, and again when it changes. The list of skills stays the one
/// the conversation began with: the workspace tells what changed in it.
pub fn preamble(spec: &Spec, skills: &Support) -> String {
    format!("{}{}{}", spec.instructions, spec.added.as_ref().map_or(&skills.instructions, |added| &added.skills), spec.context)
}

/// What the harness adds to an agent's instructions now.
pub fn added(skills: &Support) -> Option<Added> {
    Some(Added { skills: skills.instructions.clone(), ..Added::default() })
}

/// What says which preamble a session was given.
pub fn told(preamble: &str) -> String {
    hex::encode(Sha256::digest(preamble.as_bytes()))
}

/// The text of a message. `ahead` is the preamble and what was said before, when the agent has to hear
/// them with this one.
pub fn first_words(ahead: Option<(&str, &str)>, plan: bool, prompt: &str) -> String {
    let mut text = String::new();
    if let Some((preamble, earlier)) = ahead
        && (!preamble.is_empty() || !earlier.is_empty())
    {
        let parts: Vec<&str> = [bk_base::js::trim(preamble), earlier].into_iter().filter(|part| !part.is_empty()).collect();
        text.push_str("<instructions>\n");
        text.push_str(&parts.join("\n\n"));
        text.push_str("\n</instructions>\n\n");
    }
    if plan {
        text.push_str(PLAN_LINE);
    }
    text.push_str(prompt);
    text
}

/// What the `/` menu and the chat's details show of an agent's session.
pub fn inventory(name: &str, spec: &Spec, servers: &Map<String, Value>, skills: &Support) -> Value {
    let servers: Vec<ServerView> = servers.keys().map(|name| ServerView { name: name.clone(), status: "not started".to_owned(), tools: Vec::new() }).collect();
    build_inventory(name, &spec.tools, &servers, &crate::skills::choices(&skills.list), false)
}

fn failed(text: &str) -> ToolAnswer {
    ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error: true }
}

impl Desk {
    pub fn teller(&self, session: &str, turn: &str) -> Teller {
        Teller { workspace: self.workspace.clone(), session: session.to_owned(), turn: turn.to_owned() }
    }

    /// Asks the workspace, which has the one rule about cards: with approvals on "all" it says yes
    /// without asking. Anything but a yes is a no.
    pub async fn allows(&self, session: &str, turn: &str, card: &Value, cancel: &CancellationToken) -> bool {
        let answer = self.workspace.permission(session, turn, card, cancel).await;
        answer.ok().and_then(|answer| answer.get("allow").and_then(Value::as_bool)) == Some(true)
    }

    /// Whether a call can act now: the workspace has its start, or it only reads. It is asked before a
    /// permission is answered with yes, so that a call that changes something is never one that the
    /// chat doesn't know of after a crash.
    pub async fn on_record(&self, session: &str, turn: &str, call_id: &str, name: &str, read_only: bool, cancel: &CancellationToken) -> bool {
        if read_only {
            return true;
        }
        // The event that told the start has to reach the workspace before this question does.
        self.workspace.fence().await;
        self.workspace.started(session, turn, call_id, name, cancel).await.is_ok()
    }

    /// The conversation as it was, for an agent that lost it.
    pub async fn earlier(&self, session: &str) -> String {
        self.workspace.history(session).await.map(|history| earlier_conversation(&history)).unwrap_or_default()
    }

    /// The spec's MCP servers, with the token a sign-in gives now in a server that has none. An agent's
    /// program calls them itself, so they are given to it when its session opens.
    pub async fn mcp_servers(&self, session: &str, spec: &Spec) -> Map<String, Value> {
        let mut out = Map::new();
        for (name, server) in &spec.mcp_servers {
            let mut server = server.clone();
            let stdio = server.get("type").and_then(Value::as_str) == Some("stdio");
            let signed =
                server.get("headers").and_then(Value::as_object).is_some_and(|headers| headers.keys().any(|key| key.eq_ignore_ascii_case("authorization")));
            if !stdio && server.get("oauthId").is_none() && !signed {
                let request = json!({"server": name, "url": server.get("url"), "reason": "initial"});
                if let Ok(token) = self.workspace.mcp_auth(session, &request).await
                    && let Some(access) = token.get("accessToken").and_then(Value::as_str)
                {
                    let kind = token.get("tokenType").and_then(Value::as_str).filter(|kind| !kind.is_empty()).unwrap_or("Bearer");
                    if !server.get("headers").is_some_and(Value::is_object) {
                        server["headers"] = json!({});
                    }
                    server["headers"]["Authorization"] = json!(format!("{kind} {access}"));
                }
            }
            out.insert(name.clone(), server);
        }
        out
    }

    /// Runs a Botkins tool the agent called on the bridge. `turn_cancel` ends with the turn, which
    /// ends the call.
    pub async fn run_tool(
        &self,
        session: &str,
        turn: &str,
        skills: &Support,
        call: &BridgeCall,
        turn_cancel: &CancellationToken,
        cancel: CancellationToken,
    ) -> ToolAnswer {
        if call.tool == "skill_read" && !skills.tools.is_empty() {
            return match crate::skills::read(&skills.list, call.input.get("name").unwrap_or(&Value::Null)) {
                Ok(text) => ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error: false },
                Err(message) => failed(&message),
            };
        }
        let stop = cancel.child_token();
        let work = async {
            // The call was never told under this id: its start can't be waited for by name.
            self.workspace.started(session, turn, "", &call.tool, &stop).await?;
            self.workspace.tool(session, Some(turn), &call.call_id, &call.tool, &call.input, &stop, None).await
        };
        tokio::pin!(work);
        let result = tokio::select! {
            result = &mut work => result,
            _ = turn_cancel.cancelled() => {
                stop.cancel();
                work.await
            }
        };
        match result {
            Ok(answer) => answer,
            Err(error) if error.message.is_empty() => failed(if stop.is_cancelled() { "The tool call was cancelled." } else { "The tool failed." }),
            Err(error) => failed(&error.message),
        }
    }
}
