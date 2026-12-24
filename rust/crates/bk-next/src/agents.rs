//! Agents that run a conversation themselves: a provider's own program, which keeps its sign-in, its
//! models and its sessions, and calls the services it is signed in to. Grok, Kiro, Antigravity and fx
//! work this way, and Codex does for a sign-in that the gateway can't use.
//!
//! They are model providers inside the one Botkins harness, not harnesses a person chooses between:
//! which agent answers follows from the model of the chat, and from nothing else. [`crate::serve`]
//! answers the same calls for an agent's session as for one of the engine, with the same events.

pub mod desk;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use bk_proto::session::{Opened, Send as SendParams, Sent, Spec, ToolAnswer};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::{
    bridge::{Bridge, BridgeCall},
    failure::{Failure, Outcome},
    session::Message,
    workspace::Workspace,
};

/// How long the list of plans waits for an agent to say whether it answers, as the list of models does.
const LIST_WAIT: Duration = Duration::from_secs(15);

/// What an agent's session gets from the harness.
#[derive(Clone)]
pub struct Desk {
    /// Where events, permissions, questions and Botkins' own tools go.
    pub workspace: Arc<dyn Workspace>,
    /// Botkins' tools as an MCP server. A session opens its endpoint under its own bridge name, and the
    /// calls on it come back through [`AgentSession::bridge_call`].
    pub bridge: Arc<Bridge>,
    /// `<data>/botkins-harness`: an agent keeps its files in a folder of its own beside it.
    pub data_dir: PathBuf,
    /// The computer's work queue, when this host supervises commands: a program's own shell finds the
    /// developer tools through it.
    pub compute: Option<Arc<bk_compute::Compute>>,
}

/// A provider's program that runs its own conversations.
#[async_trait]
pub trait Agent: Send + Sync + 'static {
    /// The provider it is of (`grok`).
    fn id(&self) -> &str;

    /// Whether this agent answers for a model as the chat has it: `{ model, provider, source?, … }`.
    /// Asked each time a chat opens, so a new sign-in counts from the next message.
    async fn runs(&self, model: &Map<String, Value>) -> bool;

    /// Opens a session, or picks up the one that `spec.session_id` had. The harness holds it until it is closed.
    async fn open(&self, spec: Spec, desk: Desk) -> Outcome<Arc<dyn AgentSession>>;

    /// Forgets what is kept of a session. One that isn't known is fine, and it never starts the program.
    async fn delete(&self, id: &str);

    /// Copies a conversation into a new session. None when the agent can't, or has no such session.
    async fn fork(&self, _id: &str, _to_event: Option<&str>) -> Outcome<Option<String>> {
        Ok(None)
    }

    /// Its provider's models, when it answers for that provider now and Botkins' own list can't say them.
    async fn models(&self) -> Option<Vec<Value>> {
        None
    }

    /// The workspace changed its provider's sign-in or settings.
    fn changed(&self) {}

    /// Whether the workspace keeps its sessions apart from the engine's, under its own name. It then tells each side what
    /// that one hasn't heard; else the harness does ([`crate::host::Host::note_heard`]).
    fn kept_apart(&self) -> bool {
        false
    }

    /// Ends every program of this agent.
    async fn stop(&self);
}

impl std::fmt::Debug for dyn Agent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Agent({})", self.id())
    }
}

/// One conversation of an agent. The calls are those of [`crate::session::Session`].
#[async_trait]
pub trait AgentSession: Send + Sync + 'static {
    fn id(&self) -> &str;
    /// The name of its endpoint at the bridge.
    fn bridge_name(&self) -> &str;
    fn opened(&self) -> Opened;
    fn is_working(&self) -> bool;
    /// Gets ready for a message that is likely to come.
    async fn warm(&self) -> Outcome<()> {
        Ok(())
    }
    /// Runs one turn to its end. Dropping `cancel`'s caller doesn't end it: `cancel` does.
    async fn send(&self, params: SendParams, cancel: CancellationToken) -> Outcome<Sent>;
    /// Adds a message to the turn that runs. False: it has to wait for the next turn.
    async fn steer(&self, _message: Message) -> Outcome<bool> {
        Ok(false)
    }
    fn abort(&self);
    /// The turn's use of the session is over. With `discard` nothing of it is kept.
    async fn close(&self, discard: bool);
    /// The agent called a Botkins tool.
    async fn bridge_call(&self, call: BridgeCall, cancel: CancellationToken) -> ToolAnswer;
    async fn compact(&self) -> Outcome<()> {
        Err(Failure::new("This model provider doesn't support compacting a conversation."))
    }
    async fn switch_model(&self, model: Map<String, Value>) -> Outcome<()>;
    /// "plan", "interactive" or "autopilot". False when it can't change now.
    async fn set_mode(&self, _mode: &str) -> Outcome<bool> {
        Ok(false)
    }
    async fn side_question(&self, _question: &str) -> Outcome<String> {
        Err(Failure::new("This model provider doesn't support side questions."))
    }
    async fn inventory(&self, tools: Option<Value>) -> Outcome<Value>;
    fn todos(&self) -> Value {
        Value::Null
    }
    fn current_model(&self) -> Value {
        Value::Null
    }
    fn can_stop(&self, _id: &str) -> bool {
        false
    }
    async fn stop_helper(&self, _id: &str) -> Outcome<()> {
        Err(Failure::new("This model provider doesn't support stopping a helper."))
    }
    async fn cancel_tool(&self, _id: &str, _reason: &str) -> bool {
        false
    }
}

/// The open sessions, each with the agent that runs it.
type Open = HashMap<String, (Arc<dyn Agent>, Arc<dyn AgentSession>)>;

/// The agents there are, and their sessions that are open.
#[derive(Default)]
pub struct Agents {
    list: Vec<Arc<dyn Agent>>,
    sessions: Mutex<Open>,
}

impl Agents {
    pub fn new(list: Vec<Arc<dyn Agent>>) -> Self {
        Self { list, sessions: Mutex::default() }
    }

    fn open_ones(&self) -> std::sync::MutexGuard<'_, Open> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The agent that answers for this model, if one does.
    pub async fn of(&self, model: &Map<String, Value>) -> Option<Arc<dyn Agent>> {
        for agent in &self.list {
            if agent.runs(model).await {
                return Some(agent.clone());
            }
        }
        None
    }

    /// The harness's list of models, with an agent's own in place of what it says for that provider.
    pub async fn listed(&self, mut listed: Value) -> Value {
        for agent in &self.list {
            let Some(mut models) = agent.models().await else { continue };
            let Some(others) = listed.as_array_mut() else { continue };
            others.retain(|model| model["provider"] != agent.id());
            models.append(others);
            // One model is the one to start with.
            let recommended = models.iter().any(|model| model["available"] == true && model["recommended"] == true);
            if !recommended && let Some(first) = models.iter_mut().find(|model| model["available"] == true) {
                first["recommended"] = Value::Bool(true);
            }
            *others = models;
        }
        listed
    }

    /// The plans as the harness lists them: one that an agent answers for is connected.
    pub async fn connected(&self, mut plans: Value) -> Value {
        for plan in plans.as_array_mut().into_iter().flatten() {
            let Some(id) = plan["id"].as_str().map(str::to_owned) else { continue };
            let Some(agent) = self.list.iter().find(|agent| agent.id() == id) else { continue };
            let model = Map::from_iter([("provider".to_owned(), Value::from(id))]);
            if plan["connected"] != true && tokio::time::timeout(LIST_WAIT, agent.runs(&model)).await.unwrap_or(false) {
                plan["connected"] = Value::Bool(true);
                plan["description"] = Value::from(format!("Use models from {}.", plan["name"].as_str().unwrap_or_default()));
                if let Some(plan) = plan.as_object_mut() {
                    plan.remove("message");
                }
            }
        }
        plans
    }

    pub fn changed(&self, providers: &[String]) {
        for agent in self.list.iter().filter(|agent| providers.is_empty() || providers.iter().any(|id| id == agent.id())) {
            agent.changed();
        }
    }

    pub fn session(&self, id: &str) -> Option<Arc<dyn AgentSession>> {
        self.open_ones().get(id).map(|(_, session)| session.clone())
    }

    /// Whether `model` is answered by who has this session now: the same agent, or the engine for a session no agent has.
    pub async fn keeps(&self, id: &str, model: &Map<String, Value>) -> bool {
        let has = self.open_ones().get(id).map(|(agent, _)| agent.clone());
        match (has, self.of(model).await) {
            (Some(has), Some(wanted)) => Arc::ptr_eq(&has, &wanted),
            (None, None) => true,
            _ => false,
        }
    }

    pub fn of_bridge(&self, name: &str) -> Option<Arc<dyn AgentSession>> {
        self.open_ones().values().find(|(_, session)| session.bridge_name() == name).map(|(_, session)| session.clone())
    }

    /// How many work now.
    pub fn busy(&self) -> usize {
        self.open_ones().values().filter(|(_, session)| session.is_working()).count()
    }

    /// Opens a session with an agent. One of the same id that is still open is let go of first, unless it works.
    pub async fn open(&self, agent: &Arc<dyn Agent>, spec: Spec, desk: Desk) -> Outcome<Opened> {
        let id = spec.session_id.clone();
        self.leave(&id).await?;
        let session = agent.open(spec, desk).await?;
        let opened = session.opened();
        self.open_ones().insert(id, (agent.clone(), session));
        Ok(opened)
    }

    /// Lets go of a session that is open, because another one takes its place.
    pub async fn leave(&self, id: &str) -> Outcome<()> {
        let Some(session) = self.session(id) else { return Ok(()) };
        if session.is_working() {
            return Err(Failure::new("This conversation is already working."));
        }
        self.close(id, false).await;
        Ok(())
    }

    pub async fn close(&self, id: &str, discard: bool) {
        // The entry goes before the wait, so that a call that comes meanwhile finds no session that ends.
        let session = self.open_ones().remove(id);
        if let Some((_, session)) = session {
            session.close(discard).await;
        }
    }

    /// Forgets a session with every agent: which one had it isn't known once it is closed.
    pub async fn delete(&self, id: &str) {
        self.close(id, true).await;
        for agent in &self.list {
            agent.delete(id).await;
        }
    }

    pub async fn fork(&self, id: &str, to_event: Option<&str>) -> Outcome<Option<String>> {
        for agent in &self.list {
            if let Some(copy) = agent.fork(id, to_event).await? {
                return Ok(Some(copy));
            }
        }
        Ok(None)
    }

    /// Ends every session and every program.
    pub async fn stop(&self) {
        let sessions: Vec<_> = self.open_ones().drain().map(|(_, (_, session))| session).collect();
        for session in &sessions {
            session.abort();
        }
        for agent in &self.list {
            agent.stop().await;
        }
    }
}
