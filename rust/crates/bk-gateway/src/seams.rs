//! What the gateway asks of the program around it: keys and sign-ins, the Claude plan, and the
//! price of a speed. Each is a trait the caller implements, so the gateway holds no secret of its own.

use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

use bk_base::{Json, Value, js};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{HttpBody, KeyedConfig, copilot::CopilotLending, plan_error::PlanError, text::hex};

/// A future the caller can hold without naming its type.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// Keys and sign-ins. The gateway asks for one for the one request that needs it, puts it in the
/// request's headers and keeps it nowhere: it is never logged, stored or returned.
pub trait Credentials: Send + Sync {
    /// The key of a key provider (`openrouter`, `foundry`, `openai-api`), or none when there is none.
    fn key(&self, provider: &str) -> BoxFuture<Option<String>>;

    /// The Copilot relay, when the person has GitHub Copilot.
    fn copilot(&self) -> Option<Arc<dyn CopilotLending>> {
        None
    }

    /// A plan or provider turned a request's credential down (`status` 401 or 403), so a holder that
    /// caches one can renew it.
    fn refused(&self, _plan: &str, _status: u16) {}
}

/// Keys given up front: `GatewayOptions.keys`, then the environment (`OPENROUTER_API_KEY`,
/// `OPENAI_API_KEY`).
pub struct StaticCredentials {
    keys: BTreeMap<String, KeyedConfig>,
}

impl StaticCredentials {
    /// Credentials made of these keys.
    pub fn new(keys: BTreeMap<String, KeyedConfig>) -> Self {
        Self { keys }
    }
}

impl Credentials for StaticCredentials {
    fn key(&self, provider: &str) -> BoxFuture<Option<String>> {
        let key = self.keys.get(provider).map(|config| config.api_key.clone()).filter(|key| !key.is_empty());
        Box::pin(async move { key })
    }
}

/// What a request was billed at.
#[derive(Clone, Debug, PartialEq)]
pub struct SpeedRecord {
    /// `codex` or `claude`.
    pub provider: String,
    pub model: Value,
    pub session: Option<String>,
    /// The speed (`fast`, `ultrafast`), or none for standard.
    pub speed: Option<String>,
    /// The model Anthropic says it served, when it differs from the one named.
    pub resolved: Option<String>,
}

/// Prices by speed. All of it is optional: the defaults know no speed and keep no record.
pub trait Pricing: Send + Sync {
    /// The service tier a speed means for a model (`priority` for Codex's fast, …), or none.
    fn speed_tier(&self, _provider: &str, _model: &Value, _speed: &str) -> BoxFuture<Option<String>> {
        Box::pin(async { None })
    }

    /// A request was sent at this speed.
    fn record(&self, _record: SpeedRecord) {}

    /// Whether a key provider's server is on this computer or its network (it costs nothing per token).
    fn provider_local(&self, _provider: &str, _local: bool) {}
}

/// The default: no tiers, no record.
pub struct NoPricing;

impl Pricing for NoPricing {}

/// A request to the Claude plan: Anthropic's Messages format.
pub struct ClaudeRequest {
    /// The request as the harness sent it (after the gateway made it Botkins' own).
    pub body: Value,
    /// The headers the harness sent that Anthropic's own client sends (`anthropic-version`, `anthropic-beta`).
    pub headers: BTreeMap<String, String>,
    /// The session a `/claude/s/<session>/…` route names.
    pub session: Option<String>,
    /// Whether the request is for the plan's fast mode.
    pub fast: bool,
    /// `1h` when the session keeps its prompt cache longer.
    pub cache_ttl: Option<&'static str>,
    /// Told the request's context breakdown when the plan has made it (`contextBreakdown` timing).
    pub on_breakdown: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    /// Told the size of the tools in the request Claude Code sends, once it is sent (null: it has none).
    pub on_schema: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    /// The client hung up: the work behind the request ends.
    pub cancel: CancellationToken,
}

/// The Claude plan's answer: a status, headers and the body as it comes (an event stream for a
/// request that streams).
pub struct ClaudeAnswer {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: HttpBody,
}

/// Takes a listener away again.
pub type Off = Box<dyn FnOnce() + Send>;

/// Told a session's tool-schema size as each request goes out: `(session, { tools, chars, tokens } | null)`.
pub type RequestListener = Arc<dyn Fn(&str, Option<&Value>) + Send + Sync>;

/// Told a session's sent-tool metrics.
pub type UsageListener = Arc<dyn Fn(&str, &Value) + Send + Sync>;

/// The Claude plan (the `bk-claude` crate): Claude Code runs the person's plan behind it.
pub trait ClaudePlan: Send + Sync {
    /// Answers one Messages request. A refusal before the reply began is a [`PlanError`]; one after
    /// it ends the stream in an error the gateway writes in Anthropic's own shape.
    fn messages(&self, request: ClaudeRequest) -> BoxFuture<Result<ClaudeAnswer, PlanError>>;

    /// Starts what a model needs to answer at once, when a chat on it is opened.
    fn warm(&self, model: &str) -> BoxFuture<()>;

    /// Sets a session's tool policy (always, deferred, disabled tools, usage).
    fn set_session_policy(&self, session: &str, policy: Value);

    /// Forgets a session's tool state (the chat restarted or was deleted).
    fn clear_session(&self, session: &str);

    /// Subscribes to the tool-schema size of each request as it goes out: `(session, { tools, chars, tokens } | null)`.
    fn on_request(&self, listener: RequestListener) -> Off;

    /// Subscribes to a session's sent-tool metrics.
    fn on_tool_usage(&self, listener: UsageListener) -> Off;
}

/// One id per conversation, so Claude Code names the same scratch folder in every request of it and
/// the start of the request stays the same from run to run (which is what lets it be cached).
pub fn session_id_for(system: &str, first: Option<&Value>) -> String {
    let pair = Value::Array(vec![system.into(), first.cloned().unwrap_or(Value::Null)]);
    let digest = hex(&Sha256::digest(js::stringify(&pair).as_bytes()));
    format!("{}-{}-4{}-8{}-{}", &digest[0..8], &digest[8..12], &digest[13..16], &digest[17..20], &digest[20..32])
}

/// The model and speed Anthropic says it used, read from the events of a reply as they pass; told
/// to `record` when a message stops.
#[derive(Default)]
pub struct ServedNote {
    served: Option<(Value, Value)>,
}

impl ServedNote {
    /// One event: `Some((model, speed))` when a message stopped.
    pub fn note(&mut self, event: &Value) -> Option<(Value, Value)> {
        match event.text("type") {
            Some("message_start") if event.at("message").is_object() => {
                let message = event.at("message");
                self.served = Some((message.at("model").clone(), message.at("usage").at("speed").clone()));
                None
            }
            Some("message_delta") => {
                if let Some((_, speed)) = self.served.as_mut()
                    && bk_base::json::truthy(event.at("usage").at("speed"))
                {
                    *speed = event.at("usage").at("speed").clone();
                }
                None
            }
            Some("message_stop") => self.served.take(),
            _ => None,
        }
    }
}
