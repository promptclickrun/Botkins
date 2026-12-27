//! The loopback model gateway.
//!
//! The engine knows only a per-run loopback secret, and every model request it makes comes here.
//! The gateway makes the request Botkins' own (the session's prompt, only the tools Botkins offers,
//! one stable name for Botkins' tools), adds the person's plan or API-key credential at the network
//! boundary, and streams the upstream reply back without buffering a successful response.

mod answer;
/// Anthropic's split of an answer's cache writes, and a keep-alive request's usage.
pub mod cache_writes;
/// The ChatGPT plan: sign-in file, request planning, renewal and the output fix.
pub mod chatgpt;
/// Each session's fitting state and the files that keep it.
pub mod context;
/// GitHub Copilot: headers, URLs, request bodies and the borrowed-header relay.
pub mod copilot;
/// Fits a request: older images left out, and nothing else.
pub mod fit;
/// The start of a compacted conversation, and the request for its summary.
pub mod history;
mod http_client;
/// The most images one model request carries.
pub mod images;
/// The key providers: settings, connections and model lists.
pub mod keyed;
/// The one stable tool name the model sees, and the engine's own names in the answer.
pub mod names;
/// An OpenCode model as the model behind another harness.
pub mod opencode;
/// A refusal a plan gives, with the status and error type to answer it with.
pub mod plan_error;
/// Which connection, address, API and model list a selection gets.
pub mod plans;
/// Reading and setting a request's system text, in each of the three formats.
pub mod request_prompt;
/// The check of tool results before the model reads them.
pub mod results;
/// Changes the gateway makes to a request's own fields.
pub mod rewrite;
/// Putting a session's own prompt in place of the engine's text.
pub mod scrub;
/// What the gateway asks of the program around it.
pub mod seams;
mod server;
/// The Botkins sessions the gateway serves, by the engine's session id.
pub mod sessions;
mod sse;
mod text;
/// Per-session turn-timing hooks.
pub mod timing;
/// The size of the tool schemas and the context a request carries.
pub mod tool_schema;
mod transform;

use std::{
    collections::{BTreeMap, HashMap},
    net::Ipv4Addr,
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::Duration,
};

use axum::{Router, serve::ListenerExt};
use bk_base::{Json, Value, json};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    task::JoinHandle,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

pub use cache_writes::{CacheWriteSplit, WarmUsage};
pub use chatgpt::{CodexCli, CodexFuture};
pub use context::BotkinsContexts;
pub use copilot::{Borrow, CopilotApi, CopilotLending, CopilotRelay, LendError, Lent};
pub use http_client::{HttpBody, HttpClient, HttpFuture, HttpRequest, HttpResponse, Redirects};
pub use names::{STABLE_BRIDGE, is_bridge_name};
pub use opencode::OpenCodeRelay;
pub use plan_error::PlanError;
pub use results::{ResultFilter, ResultFilters};
pub use scrub::TrustedPrompts;
pub use seams::{ClaudeAnswer, ClaudePlan, ClaudeRequest, Credentials, NoPricing, Pricing, SpeedRecord, StaticCredentials};
pub use server::Once;
pub use sessions::{BotkinsSessions, Hold, PROMPT_PLACEHOLDER, SESSION_HEADER, SessionRoute, WarmReport};
pub use timing::{BotkinsTimings, Timing, TimingHook};
pub use transform::Transform;

use http_client::shared_default;
use server::Shared;

const COPILOT_LIST_WAIT: Duration = Duration::from_secs(8);
const COPILOT_AUTO_WAIT: Duration = Duration::from_secs(45);

/// How long `shutdown` waits for a reply that is still streaming.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);
/// How long a model list is kept.
const MODELS_TTL: Duration = Duration::from_secs(10 * 60);
/// Codex starts, signs in and asks its service for the list.
const CODEX_TIMEOUT: Duration = Duration::from_secs(15);
/// Why a gateway call failed.
#[derive(Debug, thiserror::Error)]
pub enum GatewayError {
    #[error("{0}")]
    Message(String),
    /// The connection has no sign-in or key. The text tells a person what to do.
    #[error("{0}")]
    NotSignedIn(String),
    /// The request can't be sent as it is.
    #[error("{0}")]
    Invalid(String),
    #[error("The request was cancelled.")]
    Cancelled,
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// What a gateway is started with.
#[derive(Clone, Debug, Default)]
pub struct GatewayOptions {
    /// Where Codex keeps its sign-in (`CODEX_HOME`). Default `~/.codex`.
    pub codex_home: Option<std::path::PathBuf>,
    /// Keys of keyed connections by id (`openrouter`, `openai-api`), added to what the environment gives
    /// (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`).
    pub keys: BTreeMap<String, KeyedConfig>,
    /// Botkins' version, for a request's own name (`user-agent`).
    pub version: String,
    /// Where the key providers' settings are kept (`<dir>/<id>.json`). Without it they are kept in memory only.
    pub keyed_dir: Option<std::path::PathBuf>,
    /// Where each Botkins session's context state is kept (`<dir>/<bridge>.json`). Without it nothing is written.
    pub contexts_dir: Option<std::path::PathBuf>,
}

/// A key provider's key and, when it is not the usual one, its address.
#[derive(Clone, Debug)]
pub struct KeyedConfig {
    pub api_key: String,
    pub base_url: Option<String>,
}

/// Which wire format a connection speaks to the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireApi {
    /// OpenAI Responses API (`…/responses`), as the ChatGPT plan speaks.
    Responses,
    /// OpenAI Chat Completions (`…/chat/completions`).
    ChatCompletions,
    /// Anthropic Messages (`…/v1/messages`).
    AnthropicMessages,
}

/// One model a connection offers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub context_window: Option<u64>,
    /// The most one prompt may hold, where the provider says less than the window.
    pub max_prompt: Option<u64>,
    pub max_output: Option<u64>,
    /// Thinking levels, lowest first; empty when the model takes none.
    pub efforts: Vec<String>,
    /// The level the provider starts a chat on, when it is one of `efforts`.
    pub default_effort: Option<String>,
    pub vision: bool,
    pub tools: bool,
    /// The model the provider lists first: the one to offer a new bot.
    pub recommended: bool,
}

/// A way to reach models: the ChatGPT plan, a key at OpenRouter, …
#[derive(Clone, Debug)]
pub struct Connection {
    /// `chatgpt`, `openrouter`, `openai-api`, …: the name the engine config and a chat's model use.
    pub id: String,
    pub name: String,
    pub wire: WireApi,
    pub signed_in: bool,
    pub models: Vec<ModelEntry>,
    /// A sentence for a person when `signed_in` is false ("Sign in with `codex login`.").
    pub note: Option<String>,
}

/// A request made without an engine: titles.
#[derive(Clone, Debug)]
pub struct DirectRequest {
    pub connection: String,
    pub model: String,
    pub effort: Option<String>,
    pub system: String,
    pub messages: Vec<DirectMessage>,
}

/// One turn of a direct request.
#[derive(Clone, Debug)]
pub struct DirectMessage {
    /// `user` or `assistant`.
    pub role: String,
    pub text: String,
}

/// What a direct completion reports as it goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirectEvent {
    Text(String),
    Reasoning(String),
    Usage {
        input: u64,
        output: u64,
        cache_read: u64,
        cache_write: u64,
    },
    /// The reply is complete.
    Done,
}

/// A connection's model list, as it was last read.
#[derive(Default)]
struct CachedModels {
    /// When it was last read well, if it ever was.
    at: Option<Instant>,
    models: Vec<ModelEntry>,
    /// The last read failed.
    failed: bool,
    /// The read under way, shared by all who need the list. Its sender is dropped when it is over.
    reading: Option<watch::Receiver<()>>,
}

/// The loopback gateway.
pub struct Gateway {
    shared: Arc<Shared>,
    server: Mutex<Option<JoinHandle<std::io::Result<()>>>>,
    models: Arc<Mutex<HashMap<String, CachedModels>>>,
}

/// Keys from the options and the environment (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`).
fn hydrate(mut options: GatewayOptions) -> GatewayOptions {
    for (id, variable) in [("openrouter", "OPENROUTER_API_KEY"), ("openai-api", "OPENAI_API_KEY")] {
        if options.keys.get(id).is_none_or(|config| config.api_key.is_empty())
            && let Some(key) = std::env::var(variable).ok().filter(|key| !key.is_empty())
        {
            options.keys.entry(id.into()).or_insert(KeyedConfig { api_key: String::new(), base_url: None }).api_key = key;
        }
    }
    if let Some(config) = options.keys.get_mut("openai-api")
        && config.base_url.is_none()
    {
        config.base_url = std::env::var("OPENAI_BASE_URL").ok().filter(|base| !base.is_empty());
    }
    options
}

impl Gateway {
    /// Binds `127.0.0.1:0`, makes a random per-run secret, and starts serving.
    pub async fn start(options: GatewayOptions) -> Result<Gateway, GatewayError> {
        Self::start_with(options, shared_default()?, None).await
    }

    /// Starts with an alternate network boundary and, when given, another Codex. Intended for
    /// deterministic tests and embedders.
    pub async fn start_with(options: GatewayOptions, http: Arc<dyn HttpClient>, codex: Option<Arc<dyn CodexCli>>) -> Result<Gateway, GatewayError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        // On a reused connection the engine may delay its ACK for the response headers.
        // Send small streaming events immediately instead of waiting for that ACK.
        let listener = listener.tap_io(|socket| {
            if let Err(error) = socket.set_nodelay(true) {
                tracing::debug!(%error, "could not enable TCP_NODELAY on gateway loopback socket");
            }
        });
        let shutdown = CancellationToken::new();
        let options = hydrate(options);
        let codex = codex.unwrap_or_else(|| Arc::new(chatgpt::InstalledCodex { home: options.codex_home.clone(), version: options.version.clone() }));
        let settings = keyed::KeyedSettings::new(options.keyed_dir.as_deref());
        // A key and address given in the options stand for the settings a person would have made.
        if let Some(config) = options.keys.get("openai-api").filter(|config| !config.api_key.is_empty()) {
            let base = config.base_url.clone().unwrap_or_else(|| "https://api.openai.com/v1".into());
            if settings.config("openai-api").text("baseUrl").is_none() {
                let _ = settings.configure("openai-api", &json!({"baseUrl": base}));
            }
        }
        let credentials: Arc<dyn Credentials> = Arc::new(StaticCredentials::new(options.keys.clone()));
        let shared = Arc::new(Shared {
            http,
            codex,
            renewed: tokio::sync::Mutex::new(None),
            credentials: RwLock::new(credentials),
            pricing: RwLock::new(Arc::new(NoPricing)),
            claude: RwLock::new(None),
            opencode: RwLock::new(None),
            trusted: RwLock::new(TrustedPrompts::default()),
            filters: ResultFilters::default(),
            timings: BotkinsTimings::default(),
            contexts: BotkinsContexts::new(64, options.contexts_dir.as_deref()),
            sessions: BotkinsSessions::default(),
            keyed: keyed::KeyedModels::new(settings),
            log: RwLock::new(Arc::new(|line| tracing::warn!("{line}"))),
            secret: random_secret(24),
            address,
            shutdown: shutdown.clone(),
            options,
        });
        // One handler for every path and method, so each request passes the same checks in the same order.
        let app = Router::new().fallback(server::handle).with_state(shared.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).with_graceful_shutdown(shutdown.cancelled_owned()).await });
        Ok(Gateway { shared, server: Mutex::new(Some(server)), models: Arc::default() })
    }

    /// `http://127.0.0.1:<port>`
    pub fn base_url(&self) -> String {
        format!("http://{}", self.shared.address)
    }

    /// The secret the engine presents as `Authorization: Bearer` (or `x-api-key`).
    pub fn secret(&self) -> String {
        self.shared.secret.clone()
    }

    /// Tells the gateway how to answer an engine session's model requests. A request that names no
    /// registered session is refused.
    pub fn register_session(&self, engine_session: &str, route: SessionRoute) {
        self.shared.sessions.set(engine_session, route);
    }

    /// Stops answering an engine session's requests.
    pub fn unregister_session(&self, engine_session: &str) {
        self.shared.sessions.delete(engine_session, None);
    }

    /// The sessions the gateway serves.
    pub fn sessions(&self) -> &BotkinsSessions {
        &self.shared.sessions
    }

    /// The system prompts the gateway trusts (a request's own system text must be one of them).
    pub fn trusted_prompts(&self) -> std::sync::RwLockWriteGuard<'_, TrustedPrompts> {
        self.shared.trusted.write().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Each session's check of the tool results the model is about to read.
    pub fn result_filters(&self) -> &ResultFilters {
        &self.shared.filters
    }

    /// Each session's timing hook and cache retention.
    pub fn timings(&self) -> &BotkinsTimings {
        &self.shared.timings
    }

    /// Each session's image and tool-output state.
    pub fn contexts(&self) -> &BotkinsContexts {
        &self.shared.contexts
    }

    /// The key providers' settings and model lists.
    pub fn keyed(&self) -> &keyed::KeyedModels {
        &self.shared.keyed
    }

    /// Holds a session's response back, when one is open to steering: the interrupt is acknowledged
    /// before any tool call of that response reaches the engine.
    pub fn hold_generation(&self, engine_session: &str) -> Option<Hold> {
        self.generation(engine_session)?.hold()
    }

    /// Capture before posting a steer. A later hold checks that this exact generation is still current.
    pub fn generation(&self, engine_session: &str) -> Option<Arc<sessions::Generation>> {
        self.shared.sessions.get(engine_session)?.current()
    }

    /// Gives the gateway the keys and sign-ins of the program around it.
    pub fn set_credentials(&self, credentials: Arc<dyn Credentials>) {
        *self.shared.credentials.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = credentials;
        self.shared.keyed.refresh();
    }

    /// Gives the gateway the prices of the speeds.
    pub fn set_pricing(&self, pricing: Arc<dyn Pricing>) {
        *self.shared.pricing.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = pricing;
    }

    /// Gives the gateway the Claude plan.
    pub fn set_claude(&self, claude: Option<Arc<dyn ClaudePlan>>) {
        *self.shared.claude.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = claude;
    }

    /// Gives the gateway OpenCode.
    pub fn set_opencode(&self, relay: Option<Arc<dyn OpenCodeRelay>>) {
        *self.shared.opencode.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = relay;
    }

    /// Where the gateway writes what went wrong on this computer (never a key or a prompt).
    pub fn set_log(&self, log: Arc<dyn Fn(&str) + Send + Sync>) {
        *self.shared.log.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = log;
    }

    fn claude(&self) -> Option<Arc<dyn ClaudePlan>> {
        self.shared.claude.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// Starts what a Claude model needs to answer at once, when a chat on it is opened.
    pub async fn warm(&self, model: &str) {
        if let Some(claude) = self.claude() {
            claude.warm(model).await;
        }
    }

    /// Updates a Claude session's tool policy.
    pub fn set_claude_session_policy(&self, session: &str, policy: Value) {
        if let Some(claude) = self.claude() {
            claude.set_session_policy(session, policy);
        }
    }

    /// Clears a Claude session's tool state when a chat restarts or is deleted.
    pub fn clear_claude_session(&self, session: &str) {
        if let Some(claude) = self.claude() {
            claude.clear_session(session);
        }
    }

    /// Subscribes to the tool-schema size of each Claude request as it goes out.
    pub fn on_claude_request(&self, listener: seams::RequestListener) -> Option<seams::Off> {
        self.claude().map(|claude| claude.on_request(listener))
    }

    /// Subscribes to a Claude session's sent-tool metrics.
    pub fn on_claude_tool_usage(&self, listener: seams::UsageListener) -> Option<seams::Off> {
        self.claude().map(|claude| claude.on_tool_usage(listener))
    }

    /// Which connections exist and whether each can answer now.
    pub async fn connections(&self) -> Vec<Connection> {
        self.read_connections(None).await
    }

    /// The connections as a chat that opens on `model` of connection `own` reads them: a model list
    /// that has aged is given as it was last said and read again behind the chat.
    pub async fn connections_opening(&self, own: &str, model: &str) -> Vec<Connection> {
        self.read_connections(Some((own, model))).await
    }

    async fn read_connections(&self, opening: Option<(&str, &str)>) -> Vec<Connection> {
        let shared = &self.shared;
        let home = chatgpt::codex_home(shared.options.codex_home.as_deref());
        // A sign-in that has run out is still a sign-in: Codex renews it when a request needs it.
        let sign_in = chatgpt::sign_in(&home);
        let chatgpt_models = match (&sign_in, chatgpt::read_models(&home)) {
            (Err(_), _) => Vec::new(),
            // Codex writes its list down when it has run once: until then it is asked.
            (Ok(_), written) if written.is_empty() => self.codex_models(opening).await,
            (Ok(_), written) => written,
        };
        let credentials = shared.credentials();
        let mut connections = vec![Connection {
            id: "chatgpt".into(),
            name: "ChatGPT".into(),
            wire: WireApi::Responses,
            signed_in: sign_in.is_ok(),
            models: chatgpt_models,
            note: sign_in.err().map(|error| error.message),
        }];
        let unavailable = |id: &str, name: &str, wire: WireApi, there: bool, note: &str| Connection {
            id: id.into(),
            name: name.into(),
            wire,
            signed_in: there,
            models: Vec::new(),
            note: (!there).then(|| note.to_owned()),
        };
        connections.push(unavailable("claude", "Claude", WireApi::AnthropicMessages, self.claude().is_some(), "Claude isn't set up on this computer."));
        connections.push(unavailable(
            "copilot",
            "GitHub Copilot",
            WireApi::Responses,
            credentials.copilot().is_some(),
            "GitHub Copilot isn't set up on this computer. Sign in to it in Settings › Model providers.",
        ));
        let opencode = shared.opencode.read().unwrap_or_else(|poisoned| poisoned.into_inner()).is_some();
        connections.push(unavailable(
            "opencode",
            "OpenCode",
            WireApi::ChatCompletions,
            opencode,
            "OpenCode isn't set up on this computer. Install it and connect a model service in Settings › Model providers.",
        ));
        for spec in keyed::KEYED.iter() {
            let config = shared.keyed.settings.config(spec.id);
            let key = credentials.key(spec.id).await;
            let missing = keyed::needs(spec.id, &config, key.is_some());
            let models = if missing.is_none() { self.keyed_models(spec.id, key.as_deref(), opening).await } else { Vec::new() };
            let wire = if config.text("api") == Some("responses") { WireApi::Responses } else { WireApi::ChatCompletions };
            connections.push(Connection {
                id: spec.id.into(),
                name: config.filled("name").unwrap_or(spec.name).into(),
                wire,
                signed_in: missing.is_none(),
                models,
                note: missing.map(str::to_owned),
            });
        }
        connections
    }

    /// One request of computer use to a plan ("codex", "claude", "copilot" or "opencode"), sent
    /// once. The plan's sign-in stays here.
    pub async fn once(&self, plan: &str, api: &str, body: Value, cancel: &CancellationToken) -> Result<Once, GatewayError> {
        server::once(&self.shared, plan, api, body, cancel).await.map_err(|failure| match failure {
            plan_error::Failure::Cancelled => GatewayError::Cancelled,
            plan_error::Failure::Plan(error) => GatewayError::Message(error.message),
            plan_error::Failure::Other(message) => GatewayError::Message(message),
        })
    }

    /// The API a Copilot model is asked through: what GitHub lists for it, else what its name says.
    /// None when Copilot isn't set up.
    pub async fn copilot_api(&self, model: &str) -> Option<CopilotApi> {
        let relay = self.shared.credentials().copilot()?;
        // The list is not waited for long; without it the model's name decides.
        // Nothing else says what "Auto" is, so that is waited for.
        let wait = if model == plans::COPILOT_AUTO { COPILOT_AUTO_WAIT } else { COPILOT_LIST_WAIT };
        let listed = tokio::time::timeout(wait, relay.endpoints(Some(model.to_owned()))).await.unwrap_or_default();
        Some(listed.get(model).copied().unwrap_or_else(|| copilot::copilot_api(model, &[])))
    }

    /// One streamed completion with no engine.
    pub async fn complete(&self, request: DirectRequest, cancel: CancellationToken) -> Result<mpsc::Receiver<Result<DirectEvent, GatewayError>>, GatewayError> {
        let shared = &self.shared;
        let (response, wire) = match request.connection.as_str() {
            "chatgpt" => {
                let home = chatgpt::codex_home(shared.options.codex_home.as_deref());
                let turn = chatgpt::Turn {
                    http: &*shared.http,
                    codex: &*shared.codex,
                    renewed: &shared.renewed,
                    home: &home,
                    version: &shared.options.version,
                    url: chatgpt::CHATGPT_URL,
                };
                let sent = turn.send(&direct_responses_body(&request), None, &cancel).await.map_err(failure)?;
                if !(200..300).contains(&sent.response.status) {
                    return Err(upstream_error(sent.response, &[], &cancel).await);
                }
                (sent.response, WireApi::Responses)
            }
            id @ ("openrouter" | "openai-api" | "foundry") => {
                let name = keyed::spec(id).map_or("", |spec| spec.name);
                let config = shared.keyed.settings.config(id);
                let key = shared.credentials().key(id).await;
                let Some(connection) = keyed::connection(id, &config, key.as_deref()) else {
                    return Err(GatewayError::NotSignedIn(
                        keyed::needs(id, &config, key.is_some()).map_or_else(|| format!("{name} needs an API key."), str::to_owned),
                    ));
                };
                let url = format!("{}/chat/completions", connection.base_url);
                let mut http = HttpRequest::post(url, bk_base::js::stringify(&direct_chat_body(&request)).into_bytes());
                http.redirects = http_client::Redirects::Refuse;
                http.headers.insert("content-type".into(), "application/json".into());
                http.headers.insert("accept".into(), "text/event-stream".into());
                http.headers.extend(connection.headers.iter().cloned());
                let response = shared.http.send(http, cancel.child_token()).await?;
                if !(200..300).contains(&response.status) {
                    return Err(upstream_error(response, &connection.secrets, &cancel).await);
                }
                (response, WireApi::ChatCompletions)
            }
            _ => return Err(GatewayError::Message("That model connection is not available.".into())),
        };
        let (sender, receiver) = mpsc::channel(64);
        tokio::spawn(sse::translate(response.body, wire, cancel, sender));
        Ok(receiver)
    }

    /// Stops serving and writes what waits to be written. A reply still streaming does not hold it up for long.
    pub async fn shutdown(&self) {
        self.shared.shutdown.cancel();
        self.shared.contexts.flush_all();
        let handle = self.server.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
        if let Some(mut handle) = handle {
            // A reply still streaming to the engine must not keep the host from stopping.
            if tokio::time::timeout(SHUTDOWN_WAIT, &mut handle).await.is_err() {
                handle.abort();
            }
        }
    }

    async fn keyed_models(&self, id: &str, key: Option<&str>, opening: Option<(&str, &str)>) -> Vec<ModelEntry> {
        let fetch = || {
            let (shared, id, key) = (self.shared.clone(), id.to_owned(), key.map(str::to_owned));
            async move {
                let models = shared.keyed.models(&id, &*shared.http, key.as_deref()).await;
                models.map(|models| models.iter().map(keyed::KeyedModel::entry).collect()).map_err(|error| GatewayError::Message(error.message().to_owned()))
            }
        };
        self.listed(id, Duration::from_secs(8), opening, fetch).await
    }

    async fn codex_models(&self, opening: Option<(&str, &str)>) -> Vec<ModelEntry> {
        let shared = self.shared.clone();
        self.listed("chatgpt", CODEX_TIMEOUT, opening, move || shared.codex.models()).await
    }

    /// A connection's model list, kept for a while. One that can't be read now is the last one that
    /// could. For a chat that is `opening` (its connection and model) the last answer is given at once
    /// while the list is read again behind it, except when it is the chat's own connection's and that
    /// answer failed or lacks the model: a first answer, and that one, are waited for.
    async fn listed<F>(&self, id: &str, limit: Duration, opening: Option<(&str, &str)>, fetch: impl Fn() -> F) -> Vec<ModelEntry>
    where
        F: std::future::Future<Output = Result<Vec<ModelEntry>, GatewayError>> + Send + 'static,
    {
        loop {
            let mut over = {
                let mut cache = self.models.lock().unwrap_or_else(PoisonError::into_inner);
                let entry = cache.entry(id.to_owned()).or_default();
                if entry.at.is_some_and(|at| at.elapsed() < MODELS_TTL) {
                    return entry.models.clone();
                }
                // A read whose sender is gone is over, however it ended.
                let reading = entry.reading.take().filter(|reading| reading.has_changed().is_ok()).unwrap_or_else(|| self.read(id, limit, fetch()));
                entry.reading = Some(reading.clone());
                let answered = entry.at.is_some() || entry.failed;
                if answered && opening.is_some_and(|(own, model)| id != own || (!entry.failed && entry.models.iter().any(|each| each.id == model))) {
                    return entry.models.clone();
                }
                reading
            };
            // Nothing is ever sent: this waits for the read to be over.
            let _ = over.changed().await;
            let cache = self.models.lock().unwrap_or_else(PoisonError::into_inner);
            // One that was let go of while it was read is read again.
            if let Some(entry) = cache.get(id).filter(|entry| entry.at.is_some() || entry.failed) {
                return entry.models.clone();
            }
        }
    }

    /// Lets go of a connection's model list: its sign-in or its service is another one now.
    pub fn forget_models(&self, id: &str) {
        // What Copilot lent signs as the account of before.
        if id == "copilot"
            && let Some(relay) = self.shared.credentials().copilot()
        {
            relay.forget();
        }
        self.models.lock().unwrap_or_else(PoisonError::into_inner).remove(id);
    }

    /// Reads a connection's model list on its own, so it is finished even when nobody waits for it.
    fn read(
        &self,
        id: &str,
        limit: Duration,
        fetch: impl std::future::Future<Output = Result<Vec<ModelEntry>, GatewayError>> + Send + 'static,
    ) -> watch::Receiver<()> {
        let (done, over) = watch::channel(());
        let (cache, id, own) = (self.models.clone(), id.to_owned(), over.clone());
        tokio::spawn(async move {
            let answer = tokio::time::timeout(limit, fetch).await;
            let mut cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
            let entry = cache.entry(id).or_default();
            // It was asked before the sign-in changed: another read says what is so now.
            if !entry.reading.as_ref().is_some_and(|reading| reading.same_channel(&own)) {
                return;
            }
            match answer {
                Ok(Ok(models)) => *entry = CachedModels { at: Some(Instant::now()), models, ..CachedModels::default() },
                _ => (entry.failed, entry.reading) = (true, None),
            }
            drop(done);
        });
        over
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.shared.shutdown.cancel();
    }
}

/// A failure of a ChatGPT request as the direct path tells it.
fn failure(error: plan_error::Failure) -> GatewayError {
    match error {
        plan_error::Failure::Plan(error) if error.status == 401 => GatewayError::NotSignedIn(error.message),
        plan_error::Failure::Plan(error) => GatewayError::Message(error.message),
        plan_error::Failure::Other(message) => GatewayError::Message(message),
        plan_error::Failure::Cancelled => GatewayError::Cancelled,
    }
}

async fn upstream_error(response: HttpResponse, secrets: &[String], cancel: &CancellationToken) -> GatewayError {
    let status = response.status;
    let bytes = http_client::collect_bytes(response.body, cancel, 1024 * 1024).await.unwrap_or_default();
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        text = text.replace(secret.as_str(), "[key]");
    }
    let text = text.trim();
    if text.is_empty() {
        GatewayError::Message(format!("The model service answered HTTP {status}."))
    } else {
        GatewayError::Message(format!("The model service answered HTTP {status}: {text}"))
    }
}

fn direct_responses_body(request: &DirectRequest) -> Value {
    let input = request.messages.iter().map(|message| json!({"role": message.role, "content": message.text})).collect::<Vec<_>>();
    let mut body = json!({"model": request.model, "instructions": request.system, "input": input, "stream": true, "store": false});
    if let Some(effort) = &request.effort {
        body["reasoning"] = json!({"effort": effort});
    }
    body
}

fn direct_chat_body(request: &DirectRequest) -> Value {
    let mut messages = vec![json!({"role": "system", "content": request.system})];
    messages.extend(request.messages.iter().map(|message| json!({"role": message.role, "content": message.text})));
    let mut body = json!({"model": request.model, "messages": messages, "stream": true, "stream_options": {"include_usage": true}});
    if let Some(effort) = &request.effort {
        body["reasoning_effort"] = Value::String(effort.clone());
    }
    body
}

/// A random per-run secret.
fn random_secret(bytes: usize) -> String {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut raw = vec![0u8; bytes];
    // Without randomness the gateway has no secret worth having: it must not start.
    getrandom::fill(&mut raw).expect("the system gives random bytes");
    URL_SAFE_NO_PAD.encode(raw)
}
