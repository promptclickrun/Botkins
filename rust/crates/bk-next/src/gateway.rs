//! What the harness needs of the loopback gateway to the person's model plans.
//!
//! The gateway is another crate, extended by someone else at the same time, so the harness
//! depends only on this small trait. [`Plans`] is the implementation for `bk_gateway` as it is
//! now, which serves the ChatGPT plan (in `plans`, with the `gateway` feature on).

use std::sync::Arc;

use async_trait::async_trait;
use bk_proto::session::Settings;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    registry::{Registries, SessionEntry},
};

/// How a connection speaks to the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wire {
    /// OpenAI Responses (`openai-responses`).
    Responses,
    /// OpenAI Chat Completions (`openai-completions`).
    ChatCompletions,
    /// Anthropic Messages (`anthropic-messages`).
    AnthropicMessages,
}

/// One model of a connection, as the engine's config lists it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelFacts {
    pub id: String,
    pub name: Option<String>,
    /// What it takes as input: "text", "image".
    pub input: Vec<String>,
    pub reasoning: bool,
    pub max_tokens: Option<u64>,
    pub context_window: Option<u64>,
    /// The most one prompt may hold, where the provider says less than the window.
    pub max_prompt: Option<u64>,
}

impl ModelFacts {
    /// What a chat can fill: the window, or the most a prompt may hold when that is less.
    pub fn room(&self) -> Option<u64> {
        [self.context_window, self.max_prompt].into_iter().flatten().filter(|tokens| *tokens > 0).min()
    }
}

/// One way to reach models for a selection (`session.inference.providers` of the JavaScript host).
#[derive(Clone, Debug, PartialEq)]
pub struct Connection {
    /// The name the engine's config and a chat's model use (`chatgpt`, `claude`, ...).
    pub name: String,
    pub display: Option<String>,
    /// `None` when the engine can't speak this connection's API.
    pub wire: Option<Wire>,
    /// The session's own path at the gateway for it (`/claude/s/<chat>`), for the registry's routes.
    pub path: String,
    pub models: Vec<ModelFacts>,
}

/// Where the gateway listens and what the engine must say to it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Address {
    pub base_url: String,
    pub secret: String,
}

pub type ReleaseGeneration = Box<dyn FnOnce(bool) + Send>;
/// Try to hold the response which was in flight when the person added a message.
pub type Generation = Box<dyn FnOnce() -> Option<ReleaseGeneration> + Send>;

/// The gateway, as the harness uses it.
#[async_trait]
pub trait GatewayPort: Send + Sync + 'static {
    /// Starts the gateway if it isn't running, and answers where it listens. `registries` is what
    /// it reads: the session entries, the result filters and the timing hooks.
    async fn start(&self, registries: Arc<Registries>) -> Outcome<Address>;
    /// Where the running gateway listens, without starting it.
    fn address(&self) -> Option<Address>;
    /// The name of the connection that a model is on, or nothing when this gateway doesn't tell them apart.
    async fn connection_of(&self, _model: &Map<String, Value>) -> Outcome<Option<String>> {
        Ok(None)
    }
    /// For startup only. Never fetch models, warm a plan or infer missing capabilities.
    async fn cached_connections(&self, _selection: &Map<String, Value>) -> Vec<Connection> {
        Vec::new()
    }
    /// The connections that serve one model selection (`{ model, provider, source, fastMode? }`).
    async fn connections(&self, selection: &Map<String, Value>) -> Outcome<Vec<Connection>>;
    /// How the gateway loads tools for a Claude plan in one session (`gateway.setClaudeSessionPolicy`).
    fn claude_policy(&self, session_id: &str, policy: Option<&Value>);
    /// Forgets what the gateway keeps of one session (`gateway.clearSession`).
    fn clear_session(&self, session_id: &str);
    /// A session's entry was set or changed. A gateway that reads the registries needs no call.
    fn registered(&self, _engine_id: &str, _entry: &SessionEntry, _connection: &str) {}
    fn unregistered(&self, _engine_id: &str) {}
    /// Per-chat context and the first meter line sent with a tool result. A repeated result
    /// keeps exactly that line even on a later turn when the meter is switched off.
    fn context(&self, _bridge: &str, _settings: Value) {}
    fn delete_context(&self, _bridge: &str) {}
    /// What the session noted of its compactions. Kept with the chat's context: written now, or soon.
    fn kept(&self, _bridge: &str) -> Option<Value> {
        None
    }
    fn note_kept(&self, _bridge: &str, _kept: Value, _now: bool) {}
    fn meter_line(&self, _bridge: &str, _id: &str, line: Option<String>) -> Option<String> {
        line
    }
    /// Captures the current request. Only after admission do we try to hold its next tool call
    /// until the interrupt is acknowledged. A replacement request cannot be held by this handle.
    fn generation(&self, _engine_id: &str) -> Option<Generation> {
        None
    }
    /// `plans.models`: every model of the plans that are on and connected.
    async fn models(&self, computer_use: bool, refresh: bool, settings: Settings) -> Outcome<Value>;
    /// `plans.status`: how each plan does.
    async fn plans(&self, refresh: bool) -> Outcome<Value>;
    /// These providers were signed in or out: a chat waits for their models anew.
    fn forget_models(&self, _providers: &[String]) {}
    /// One request of computer use to a plan: sent once, with no session. An error's words are not
    /// part of the reply.
    async fn infer(&self, _plan: &str, _api: &str, _body: Value, _cancel: CancellationToken) -> Outcome<Inferred> {
        Err(Failure::new("Computer use can't ask a plan through this gateway."))
    }
    /// The API a Copilot model is asked through.
    async fn copilot_api(&self, _model: &str) -> Outcome<String> {
        Err(Failure::new("GitHub Copilot isn't set up on this computer."))
    }
    async fn shutdown(&self);
}

/// A reply to [`GatewayPort::infer`]: its status, what the service says it is, and its bytes as they
/// come.
pub struct Inferred {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: InferredBody,
}

pub type InferredBody = std::pin::Pin<Box<dyn futures_util::Stream<Item = Outcome<bytes::Bytes>> + std::marker::Send>>;

/// A gateway for tests: it answers an address and the connections it was given.
pub struct Scripted {
    pub address: Address,
    pub connections: std::sync::Mutex<Vec<Connection>>,
    /// Which connection a model of a provider is on, where that isn't the provider's own name.
    pub named: std::sync::Mutex<std::collections::HashMap<String, String>>,
    pub log: std::sync::Mutex<Vec<String>>,
    /// Whether a request is on its way to a model, so a message that is added can end it.
    pub asking: std::sync::atomic::AtomicBool,
}

impl Scripted {
    pub fn new(address: Address, connections: Vec<Connection>) -> Self {
        Self {
            address,
            connections: std::sync::Mutex::new(connections),
            named: std::sync::Mutex::default(),
            log: std::sync::Mutex::new(Vec::new()),
            asking: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub fn calls(&self) -> Vec<String> {
        self.log.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn note(&self, line: String) {
        self.log.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(line);
    }
}

#[async_trait]
impl GatewayPort for Scripted {
    async fn start(&self, _registries: Arc<Registries>) -> Outcome<Address> {
        self.note("start".into());
        Ok(self.address.clone())
    }

    fn address(&self) -> Option<Address> {
        Some(self.address.clone())
    }

    async fn connection_of(&self, model: &Map<String, Value>) -> Outcome<Option<String>> {
        let provider = model.get("provider").and_then(Value::as_str).unwrap_or_default();
        Ok(self.named.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(provider).cloned())
    }

    async fn connections(&self, _selection: &Map<String, Value>) -> Outcome<Vec<Connection>> {
        Ok(self.connections.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone())
    }

    fn generation(&self, _engine_id: &str) -> Option<Generation> {
        self.asking.load(std::sync::atomic::Ordering::SeqCst).then(|| -> Generation { Box::new(|| Some(Box::new(|_| {}))) })
    }

    fn claude_policy(&self, session_id: &str, policy: Option<&Value>) {
        self.note(format!("claude-policy {session_id} {}", policy.map_or_else(|| "none".to_owned(), Value::to_string)));
    }

    fn clear_session(&self, session_id: &str) {
        self.note(format!("clear {session_id}"));
    }

    async fn models(&self, _computer_use: bool, _refresh: bool, _settings: Settings) -> Outcome<Value> {
        Ok(json!([]))
    }

    async fn plans(&self, _refresh: bool) -> Outcome<Value> {
        Ok(json!([]))
    }

    async fn shutdown(&self) {
        self.note("shutdown".into());
    }
}
