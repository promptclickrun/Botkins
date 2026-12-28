//! The gateway of `bk_gateway` as the harness's [`GatewayPort`].

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex as StdMutex, PoisonError, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use bk_base::Json;
use bk_gateway::{
    Gateway, GatewayOptions, SessionRoute, WarmReport,
    keyed::{KEYED_IDS, model_api},
    plans,
    sessions::Callback,
};
use bk_ipc::BoxFuture;
use bk_proto::session::Settings;
use futures_util::StreamExt as _;
use serde_json::{Map, Value, json};
use tokio::{
    sync::{Mutex, watch},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    gateway::{Address, Connection, GatewayPort, Inferred, ModelFacts, Wire},
    keys::Keys,
    registry::{Covers, HistoryAsk, HistoryHook, Registries, ResultCall, SessionEntry},
    workspace::Billing,
};

/// The tier a provider names for a model's fast mode (`"fast"` → `"priority"`), from the catalog last given.
pub type Tier = Arc<dyn Fn(&str, &str, &str) -> Option<String> + Send + Sync>;
/// Tells the workspace a billing notice, in order with the events.
pub type TellBilling = Arc<dyn Fn(Value) + Send + Sync>;
/// What the host sets on the gateway before anything can use it.
pub type SetupFn = Arc<dyn for<'a> Fn(Setup<'a>) + Send + Sync>;
/// The models of a connection the gateway doesn't list itself (Claude, Copilot, OpenCode), as catalog
/// entries. Given whether the person asked for a fresh look.
pub type ModelSource = Arc<dyn Fn(bool) -> BoxFuture<Vec<Value>> + Send + Sync>;

/// What `setup` is given: the gateway, to set the credentials, pricing and the Claude, Copilot and
/// OpenCode seams on, and what those need from the harness.
pub struct Setup<'a> {
    pub gateway: &'a Gateway,
    /// The keys the person gave. They change while the gateway runs: read them when asked.
    pub keys: Keys,
    pub tier: Tier,
    pub tell_billing: TellBilling,
}

enum Catalog {
    NameOnly,
    Cached,
    Opening,
}

/// How the reads of a source's models went.
#[derive(Default)]
struct SourceList {
    /// When the last one ended.
    read: Option<Instant>,
    /// It gave nothing.
    failed: bool,
    /// The read under way for a chat that opened. Its sender is dropped when it is over.
    reading: Option<watch::Receiver<()>>,
}

/// The gateway of `bk_gateway`, started on first use.
pub struct Plans {
    options: GatewayOptions,
    setup: Option<SetupFn>,
    keys: Keys,
    billing: Billing,
    sources: BTreeMap<String, ModelSource>,
    http: Option<Arc<dyn bk_gateway::HttpClient>>,
    codex: Option<Arc<dyn bk_gateway::CodexCli>>,
    /// The models last listed, for the tier of a fast mode.
    catalog: Arc<RwLock<Vec<Value>>>,
    /// How old each source's part of it is, by connection.
    lists: Arc<StdMutex<HashMap<String, SourceList>>>,
    registries: StdMutex<Option<Arc<Registries>>>,
    /// The bridge of each engine session registered, to take its result filter away again.
    bridges: StdMutex<HashMap<String, String>>,
    lifecycle: Mutex<()>,
    running: StdMutex<Option<Arc<Gateway>>>,
}

impl Plans {
    pub fn new(options: GatewayOptions) -> Self {
        Self {
            options,
            setup: None,
            keys: Keys::default(),
            billing: Billing::default(),
            sources: BTreeMap::new(),
            http: None,
            codex: None,
            catalog: Arc::new(RwLock::new(Vec::new())),
            lists: Arc::default(),
            registries: StdMutex::new(None),
            bridges: StdMutex::new(HashMap::new()),
            lifecycle: Mutex::new(()),
            running: StdMutex::new(None),
        }
    }

    /// A gateway that `setup` sets up before the first request. `keys` and `billing` are the ones the
    /// host is given (`Options::keys`, `Options::billing`), so what the workspace tells reaches `setup`.
    pub fn with_setup(options: GatewayOptions, keys: Keys, billing: Billing, setup: SetupFn) -> Self {
        Self { setup: Some(setup), keys, billing, ..Self::new(options) }
    }

    /// Lists a connection's models from `source` when the gateway lists none (`claude`, `copilot`, `opencode`).
    pub fn with_models(mut self, connection: &str, source: ModelSource) -> Self {
        self.sources.insert(connection.to_owned(), source);
        self
    }

    /// Sends the gateway's requests to the model services through `http` rather than the network itself: for tests.
    pub fn with_http(mut self, http: Arc<dyn bk_gateway::HttpClient>) -> Self {
        self.http = Some(http);
        self
    }

    /// Uses `codex` for the ChatGPT plan's sign-in renewal and model list rather than the installed
    /// `codex` program: for tests, so none ever starts the real one.
    pub fn with_codex(mut self, codex: Arc<dyn bk_gateway::CodexCli>) -> Self {
        self.codex = Some(codex);
        self
    }

    async fn gateway(&self) -> Outcome<Arc<Gateway>> {
        if let Some(gateway) = self.running() {
            return Ok(gateway);
        }
        let _starting = self.lifecycle.lock().await;
        if let Some(gateway) = self.running() {
            return Ok(gateway);
        }
        let started = match (&self.http, &self.codex) {
            (None, None) => Gateway::start(self.options.clone()).await,
            (http, codex) => {
                let http = match http {
                    Some(http) => http.clone(),
                    None => Arc::new(NetworkHttp::new().map_err(|error| Failure::new(error.to_string()))?),
                };
                Gateway::start_with(self.options.clone(), http, codex.clone()).await
            }
        };
        let gateway = Arc::new(started.map_err(|error| Failure::new(error.to_string()))?);
        // Only the fixed compaction instruction is shared. Normal prompts are taken from the
        // owning session's route, never trusted as a prefix for another chat.
        gateway.trusted_prompts().set("next#compaction", crate::config::COMPACTION_SYSTEM);
        // Nothing can use the gateway before this returns: the lock is held, and the address isn't known.
        if let Some(setup) = &self.setup {
            let (catalog, billing) = (self.catalog.clone(), self.billing.clone());
            let tier: Tier = Arc::new(move |provider, model, speed| {
                let catalog = catalog.read().unwrap_or_else(|poisoned| poisoned.into_inner());
                let found = catalog.iter().find(|entry| entry["provider"] == provider && entry["id"] == model)?;
                found.pointer(&format!("/fastModes/{speed}")).and_then(Value::as_str).map(str::to_owned)
            });
            let tell_billing: TellBilling = Arc::new(move |notice| billing.tell(&notice));
            setup(Setup { gateway: &gateway, keys: self.keys.clone(), tier, tell_billing });
        }
        *self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(gateway.clone());
        Ok(gateway)
    }

    /// How a model is reached: the name of the connection it is on, and every connection that its
    /// provider has. Only an opening chat may ask for an updated list.
    async fn reach(&self, selection: &Map<String, Value>, list: Catalog) -> Outcome<(String, Vec<Connection>)> {
        let gateway = self.gateway().await?;
        let (owner, model) = (owner_of(selection), selection.get("model").and_then(Value::as_str).unwrap_or_default());
        // A key provider's models each speak the API that its settings say.
        let settings = KEYED_IDS.contains(&owner).then(|| gateway.keyed().settings.config(owner));
        let mut catalog = match list {
            Catalog::NameOnly => Vec::new(),
            Catalog::Opening => self.entries(&gateway, owner, model).await,
            Catalog::Cached => {
                // Copilot's API selection can itself ask its runtime. Only a real chat does that.
                if owner == plans::HOST {
                    return Ok(Default::default());
                }
                let mut entries: Vec<_> = self
                    .catalog
                    .read()
                    .unwrap_or_else(PoisonError::into_inner)
                    .iter()
                    .filter(|m| m.text("provider") == Some(owner) && m.yes("available"))
                    .cloned()
                    .collect();
                let selected = |entry: &Value| entry.text("id") == Some(model);
                if !entries.iter().any(selected)
                    && let Some(config) = &settings
                {
                    // The model picker may never have been opened on a headless host.
                    entries = bk_gateway::keyed::configured_chat_models(config).iter().map(|m| catalog_entry(owner, owner, true, &m.entry())).collect();
                }
                if !entries.iter().any(selected) {
                    return Ok(Default::default());
                }
                entries
            }
        };
        let api_of = |config: &Value, id: &str| model_api(config, config.list("models").iter().find(|entry| entry.text("id") == Some(id))).to_owned();
        if let Some(config) = &settings {
            for entry in &mut catalog {
                entry["api"] = json!(api_of(config, entry.text("id").unwrap_or_default()));
            }
        }
        let owner_api = settings.as_ref().map(|config| api_of(config, model));
        let keyed: Vec<(String, String)> = settings.iter().map(|config| (owner.to_owned(), config.filled("name").unwrap_or_default().to_owned())).collect();
        let mut apis = HashMap::new();
        if owner == plans::HOST
            && let Some(api) = gateway.copilot_api(model).await
        {
            apis.insert(model.to_owned(), api);
        }
        let session = plans::session(&plans::SessionInput {
            // The addresses are the paths at the gateway then.
            base: "",
            secret: "",
            selection: &Value::Object(selection.clone()),
            owner,
            owner_api: owner_api.as_deref(),
            route: plans::BOTKINS,
            session_id: selection.get("sessionId").and_then(Value::as_str),
            catalog: &catalog,
            keyed: &keyed,
            copilot: true,
            apis: &apis,
            alias: &|_| None,
        })
        .map_err(|error| Failure::new(error.message()))?;
        let connections = session.at("inference").list("providers").iter().map(connection).collect();
        Ok((session.at("model").text("source").unwrap_or_default().to_owned(), connections))
    }

    /// The models of a provider, for a chat that opens on `model`. A plan whose list isn't known yet
    /// is asked for it, for a moment. A list that has aged is read again behind the chat, which opens
    /// on the last one, unless that failed or lacks its model.
    async fn entries(&self, gateway: &Gateway, owner: &str, model: &str) -> Vec<Value> {
        let id = if owner == "codex" { "chatgpt" } else { owner };
        let Some(source) = self.sources.get(id) else {
            return gateway.connections_opening(id, model).await.iter().filter(|connection| connection.id == id).flat_map(entries_of).collect();
        };
        let known = || {
            let catalog = self.catalog.read().unwrap_or_else(PoisonError::into_inner);
            catalog.iter().filter(|entry| entry.text("provider") == Some(owner)).cloned().collect::<Vec<_>>()
        };
        let patience = Instant::now() + LIST_WAIT;
        loop {
            let listed = known();
            let mut over = {
                let mut lists = self.lists.lock().unwrap_or_else(PoisonError::into_inner);
                let list = lists.entry(id.to_owned()).or_default();
                if !listed.is_empty() && list.read.is_some_and(|read| read.elapsed() < SOURCE_FRESH) {
                    return listed;
                }
                let reading = list.reading.take().filter(|reading| reading.has_changed().is_ok());
                let reading = reading.unwrap_or_else(|| self.read_source(id, owner, source.clone()));
                list.reading = Some(reading.clone());
                if !list.failed && listed.iter().any(|entry| entry.text("id") == Some(model)) {
                    return listed;
                }
                reading
            };
            // Nothing is ever sent: this waits for the read to be over. One that was let go of while it
            // was read is read again.
            let in_time = tokio::time::timeout_at(patience, over.changed()).await.is_ok();
            if !in_time || self.lists.lock().unwrap_or_else(PoisonError::into_inner).get(id).is_some_and(|list| list.read.is_some()) {
                return known();
            }
        }
    }

    /// Asks a source for its models on its own, so the answer is kept even when nobody waits for it.
    fn read_source(&self, id: &str, owner: &str, source: ModelSource) -> watch::Receiver<()> {
        let (done, over) = watch::channel(());
        let (catalog, lists, id, owner, own) = (self.catalog.clone(), self.lists.clone(), id.to_owned(), owner.to_owned(), over.clone());
        tokio::spawn(async move {
            let mut asked = source(false).await;
            // It was asked before the plan changed: another read says what is so now.
            let mut lists = lists.lock().unwrap_or_else(PoisonError::into_inner);
            if !lists.get(&id).and_then(|list| list.reading.as_ref()).is_some_and(|reading| reading.same_channel(&own)) {
                return;
            }
            for entry in &mut asked {
                entry["provider"] = json!(owner);
            }
            let failed = asked.is_empty();
            // A source that couldn't be read says nothing: what it last said is kept.
            if !failed {
                let mut catalog = catalog.write().unwrap_or_else(PoisonError::into_inner);
                catalog.retain(|entry| entry.text("provider") != Some(owner.as_str()));
                catalog.append(&mut asked);
            }
            lists.insert(id, SourceList { read: Some(Instant::now()), failed, reading: None });
            drop(done);
        });
        over
    }

    fn running(&self) -> Option<Arc<Gateway>> {
        // A concurrent catalog read must not make session registration or filtering silently fail.
        self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn registries(&self) -> Option<Arc<Registries>> {
        self.registries.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }
}

/// The gateway's network, for a gateway that is given another Codex but no network of its own: the
/// services are reached as the gateway itself reaches them.
struct NetworkHttp {
    follow: reqwest::Client,
    refuse: reqwest::Client,
}

impl NetworkHttp {
    fn new() -> Result<Self, reqwest::Error> {
        // Only reaching the service has a time limit: a model that is still thinking is not an error.
        let client = |redirects: reqwest::redirect::Policy| bk_trust::client().connect_timeout(std::time::Duration::from_secs(10)).redirect(redirects).build();
        Ok(Self { follow: client(reqwest::redirect::Policy::default())?, refuse: client(reqwest::redirect::Policy::none())? })
    }
}

impl bk_gateway::HttpClient for NetworkHttp {
    fn send(&self, request: bk_gateway::HttpRequest, cancel: tokio_util::sync::CancellationToken) -> bk_gateway::HttpFuture {
        use bk_gateway::{GatewayError, HttpResponse, Redirects};
        use futures_util::StreamExt;
        let refusing = request.redirects == Redirects::Refuse;
        let client = if refusing { self.refuse.clone() } else { self.follow.clone() };
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|error| GatewayError::Invalid(error.to_string()))?;
            let mut call = client.request(method, &request.url).body(request.body);
            for (name, value) in &request.headers {
                call = call.header(name, value);
            }
            let response = tokio::select! {
                response = call.send() => response.map_err(|error| GatewayError::Message(error.to_string()))?,
                () = cancel.cancelled() => return Err(GatewayError::Cancelled),
            };
            if refusing && response.status().is_redirection() {
                return Err(GatewayError::Message("The service sent the request somewhere else.".into()));
            }
            let status = response.status().as_u16();
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let body = Box::pin(response.bytes_stream().map(|chunk| chunk.map_err(|error| GatewayError::Message(error.to_string()))));
            Ok(HttpResponse { status, headers, body })
        })
    }
}

/// What a keep-alive used, as the workspace is told it (`session.cacheWarm`).
fn warm_usage(report: &WarmReport) -> Value {
    let mut usage = json!({
        "readTokens": report.usage.read_tokens,
        "writeTokens": report.usage.write_tokens,
        "write1hTokens": report.usage.write_1h_tokens,
        "inputTokens": report.usage.input_tokens,
        "at": report.at,
    });
    if let Some(model) = &report.model {
        usage["model"] = json!(model);
    }
    usage
}

/// The gateway's result filter for a bridge: the session's own, found when a result comes.
fn result_filter(registries: Arc<Registries>, bridge: String) -> bk_gateway::ResultFilter {
    Arc::new(move |result: bk_gateway::results::ToolResult| {
        let filter = registries.filter(&bridge);
        Box::pin(async move {
            let filter = filter?;
            let id = result.id.as_ref().map(|id| id.as_str().map_or_else(|| id.to_string(), str::to_owned));
            let call = result.call.map(|held| (held.name, held.input));
            filter(ResultCall { id, text: result.text, last: result.is_last, call }).await.ok()
        })
    })
}

/// The gateway's question about a conversation's start, put to its session.
fn history_hook(hook: HistoryHook) -> Arc<bk_gateway::history::HistoryHook> {
    use bk_gateway::history::{Covers as Reach, HistoryAnswer as Answered, HistoryAsk as Asked};
    Arc::new(move |asked: Asked| {
        let covers = asked.covers.map(|reach| match reach {
            Reach::Call(id) => Covers::Call(id),
            Reach::Text(text) => Covers::Text(text),
        });
        let answer = hook(HistoryAsk { checkpoint: asked.checkpoint, summary: asked.summary, covers, bytes: asked.bytes, reply: asked.reply });
        Box::pin(async move {
            let said = answer.await;
            Answered { checkpoint: said.checkpoint, summary: said.summary, prompt: said.prompt }
        })
    })
}

/// How long a chat waits for the models of its plan before it opens with the one it was given.
const LIST_WAIT: Duration = Duration::from_secs(8);
/// How old a source's models may be before a chat that opens has them read again.
const SOURCE_FRESH: Duration = Duration::from_secs(60);

/// The provider that a choice's model belongs to. A choice from before may name its connection only.
fn owner_of(choice: &Map<String, Value>) -> &str {
    let text = |key: &str| choice.get(key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
    let named = text("provider").or_else(|| text("source")).unwrap_or(plans::HOST);
    match named.strip_prefix("botkins-").unwrap_or(named) {
        "chatgpt" => "codex",
        "copilot-claude" | "copilot-chat" => plans::HOST,
        plain => plain.strip_suffix("-responses").unwrap_or(plain),
    }
}

/// A connection as `bk_gateway::plans::session` gives it.
fn connection(provider: &Value) -> Connection {
    let config = provider.at("config");
    let models = config.list("models").iter().map(|model| ModelFacts {
        id: model.text("id").unwrap_or_default().to_owned(),
        name: model.filled("name").map(str::to_owned),
        reasoning: model.yes("reasoning"),
        input: model.texts("input").into_iter().map(str::to_owned).collect(),
        max_tokens: model.at("maxTokens").as_u64(),
        context_window: model.at("contextWindow").as_u64(),
        max_prompt: model.at("maxPrompt").as_u64(),
    });
    Connection {
        name: provider.text("name").unwrap_or_default().to_owned(),
        display: config.filled("name").map(str::to_owned),
        wire: match config.text("api") {
            Some("openai-responses") => Some(Wire::Responses),
            Some("openai-completions") => Some(Wire::ChatCompletions),
            Some("anthropic-messages") => Some(Wire::AnthropicMessages),
            _ => None,
        },
        path: config.text("baseUrl").unwrap_or_default().to_owned(),
        models: models.collect(),
    }
}

/// The models that the gateway lists of a connection itself, as catalog entries.
fn entries_of(connection: &bk_gateway::Connection) -> Vec<Value> {
    connection.models.iter().map(|model| catalog_entry(&connection.id, &connection.name, connection.signed_in, model)).collect()
}

fn catalog_entry(source: &str, name: &str, available: bool, model: &bk_gateway::ModelEntry) -> Value {
    let (provider, provider_name) = provider_identity(source, name);
    let mut entry = json!({
        "id": model.id, "name": model.name, "efforts": model.efforts, "available": available,
        "provider": provider, "providerName": provider_name, "source": source,
        "vision": model.vision, "tools": model.tools
    });
    for (key, value) in [
        ("defaultEffort", model.default_effort.clone().map(Value::from)),
        ("contextWindow", model.context_window.map(Value::from)),
        ("maxPrompt", model.max_prompt.map(Value::from)),
        ("maxOutput", model.max_output.map(Value::from)),
    ] {
        if let Some(value) = value {
            entry[key] = value;
        }
    }
    if model.recommended {
        entry["recommended"] = Value::Bool(true);
    }
    entry
}

fn provider_identity<'a>(id: &'a str, fallback: &'a str) -> (&'a str, &'a str) {
    match id {
        "chatgpt" | "codex" => ("codex", "ChatGPT"),
        "claude" => ("claude", "Claude"),
        "copilot" => ("copilot", "GitHub Copilot"),
        "opencode" => ("opencode", "OpenCode"),
        "openrouter" => ("openrouter", "OpenRouter"),
        "openai-api" => ("openai-api", "OpenAI API"),
        "foundry" => ("foundry", "Azure AI Foundry"),
        _ => (id, fallback),
    }
}

#[async_trait]
impl GatewayPort for Plans {
    async fn start(&self, registries: Arc<Registries>) -> Outcome<Address> {
        *self.registries.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(registries);
        self.gateway().await?;
        self.address().ok_or_else(|| Failure::new("The Botkins gateway didn't start."))
    }

    fn address(&self) -> Option<Address> {
        self.running().map(|gateway| Address { base_url: gateway.base_url(), secret: gateway.secret() })
    }

    async fn connection_of(&self, model: &Map<String, Value>) -> Outcome<Option<String>> {
        self.reach(model, Catalog::NameOnly).await.map(|(source, _)| Some(source))
    }

    async fn cached_connections(&self, selection: &Map<String, Value>) -> Vec<Connection> {
        self.reach(selection, Catalog::Cached).await.map(|(_, found)| found).unwrap_or_default()
    }

    async fn connections(&self, selection: &Map<String, Value>) -> Outcome<Vec<Connection>> {
        let (_, connections) = self.reach(selection, Catalog::Opening).await?;
        // A session on a Claude plan's model is opening: Claude Code is started now, so that it has
        // finished starting when the first message comes.
        if owner_of(selection) == "claude"
            && let Some(model) = selection.get("model").and_then(Value::as_str).map(str::to_owned)
            && let Some(gateway) = self.running()
        {
            tokio::spawn(async move { gateway.warm(&model).await });
        }
        Ok(connections)
    }

    fn claude_policy(&self, session_id: &str, policy: Option<&Value>) {
        if let (Some(gateway), Some(policy)) = (self.running(), policy) {
            gateway.set_claude_session_policy(session_id, policy.clone());
        }
    }

    fn clear_session(&self, session_id: &str) {
        if let Some(gateway) = self.running() {
            gateway.clear_claude_session(session_id);
        }
    }

    fn registered(&self, engine_id: &str, entry: &SessionEntry, connection: &str) {
        let Some(gateway) = self.running() else { return };
        let (can_warm, on_warm) = (entry.can_warm.clone(), entry.on_warm.clone());
        gateway.register_session(
            engine_id,
            SessionRoute {
                connection: connection.to_owned(),
                prompt: entry.prompt.clone(),
                compaction_prompt: Some(entry.compaction_prompt.clone()).filter(|prompt| !prompt.is_empty()),
                bridge: Some(entry.bridge.clone()),
                plan_tools: entry.allowed_plan_tools.clone(),
                denied_tools: entry.denied_native_tools.clone().unwrap_or_default(),
                max_output_tokens: entry.max_output_tokens,
                routes: entry.routes.clone(),
                code_mode: entry.code_mode,
                output_schema: entry.output_schema.clone(),
                owner: Some(entry.owner),
                can_warm: Some(Callback(Arc::new(move || can_warm()))),
                history: entry.history.clone().map(|hook| Callback(history_hook(hook))),
                on_warm: on_warm.map(|tell| Callback(Arc::new(move |report: WarmReport| tell(warm_usage(&report))) as Arc<dyn Fn(WarmReport) + Send + Sync>)),
            },
        );
        // The filter is looked up when a result comes, so a session that sets or changes it later is
        // still the one asked. A session with none has its results withheld, never passed on unchecked.
        if let Some(registries) = self.registries() {
            let bridge = entry.bridge.clone();
            if let Some(retention) = registries.retention(&bridge) {
                gateway.timings().set_retention(&bridge, &retention);
            }
            if let Some(hook) = registries.timing(&bridge) {
                use bk_gateway::Timing;
                gateway.timings().set(
                    &bridge,
                    Arc::new(move |event| match event {
                        Timing::Request(at) => hook("request", json!(at)),
                        Timing::Response(at) => hook("response", json!(at)),
                        Timing::ContextBreakdown(value) => hook("contextBreakdown", value),
                        Timing::ToolSchema(value) => hook("toolSchema", value),
                        Timing::Answers(model) => hook("answers", json!(model)),
                        Timing::CacheWrites(split) => hook("cacheWrites", json!({"cacheWrite1h":split.cache_write_1h,"cacheWrite5m":split.cache_write_5m})),
                    }),
                );
            }
            gateway.result_filters().set(&bridge, result_filter(registries, bridge.clone()));
            self.bridges.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(engine_id.to_owned(), bridge);
        }
    }

    fn unregistered(&self, engine_id: &str) {
        if let Some(gateway) = self.running() {
            gateway.unregister_session(engine_id);
            if let Some(bridge) = self.bridges.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(engine_id) {
                gateway.result_filters().delete(&bridge, None);
                gateway.timings().delete(&bridge, None);
                gateway.timings().delete_retention(&bridge);
            }
        }
    }

    fn context(&self, bridge: &str, settings: Value) {
        if let Some(gateway) = self.running() {
            gateway.contexts().set(bridge, settings);
        }
    }

    fn delete_context(&self, bridge: &str) {
        if let Some(gateway) = self.running() {
            gateway.contexts().delete(bridge);
        }
    }

    fn kept(&self, bridge: &str) -> Option<Value> {
        let state = self.running()?.contexts().state(bridge)?;
        state.lock().unwrap_or_else(PoisonError::into_inner).kept.clone()
    }

    fn note_kept(&self, bridge: &str, kept: Value, now: bool) {
        let Some(gateway) = self.running() else { return };
        if let Some(state) = gateway.contexts().state(bridge) {
            state.lock().unwrap_or_else(PoisonError::into_inner).kept = Some(kept);
            gateway.contexts().keep(bridge, now);
        }
    }

    fn meter_line(&self, bridge: &str, id: &str, line: Option<String>) -> Option<String> {
        let gateway = self.running()?;
        let make = || line.clone();
        gateway.contexts().meter_line(bridge, id, line.as_ref().map(|_| &make as &dyn Fn() -> Option<String>))
    }

    fn generation(&self, engine_id: &str) -> Option<crate::gateway::Generation> {
        let generation = self.running()?.generation(engine_id)?;
        Some(Box::new(move || {
            let hold = generation.hold()?;
            Some(Box::new(move |interrupted| hold.release(interrupted)))
        }))
    }

    async fn models(&self, _computer_use: bool, refresh: bool, settings: Settings) -> Outcome<Value> {
        let gateway = self.gateway().await?;
        if refresh {
            gateway.keyed().refresh();
        }
        let mut models = Vec::new();
        // Merely registering the OpenCode relay does not opt the person into running
        // its server. The workspace also refreshes this catalog in the background.
        let opencode = settings.enabled.iter().any(|id| id == "opencode") && !settings.disabled.iter().any(|id| id == "opencode");
        for connection in gateway.connections().await {
            if connection.id == "opencode" && !opencode {
                continue;
            }
            let (provider, provider_name) = provider_identity(&connection.id, &connection.name);
            if connection.models.is_empty()
                && connection.signed_in
                && let Some(source) = self.sources.get(&connection.id)
            {
                let asked = source(refresh).await;
                {
                    let mut lists = self.lists.lock().unwrap_or_else(PoisonError::into_inner);
                    let list = lists.entry(connection.id.clone()).or_default();
                    (list.read, list.failed) = (Some(Instant::now()), asked.is_empty());
                }
                for mut entry in asked {
                    for (key, value) in
                        [("provider", json!(provider)), ("providerName", json!(provider_name)), ("source", json!(connection.id)), ("available", json!(true))]
                    {
                        if entry.get(key).is_none() {
                            entry[key] = value;
                        }
                    }
                    models.push(entry);
                }
                continue;
            }
            models.extend(entries_of(&connection));
        }
        // One model is the one to start with, whatever its provider says of its others.
        let recommended = models.iter().any(|model| model["available"] == true && model["recommended"] == true);
        if !recommended && let Some(first) = models.iter_mut().find(|model| model["available"] == true) {
            first["recommended"] = Value::Bool(true);
        }
        *self.catalog.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = models.clone();
        Ok(Value::Array(models))
    }

    async fn infer(&self, plan: &str, api: &str, body: Value, cancel: CancellationToken) -> Outcome<Inferred> {
        let gateway = self.gateway().await?;
        let reply = gateway.once(plan, api, body, &cancel).await.map_err(|error| Failure::new(error.to_string()))?;
        Ok(Inferred {
            status: reply.status,
            content_type: reply.content_type,
            body: Box::pin(reply.body.map(|piece| piece.map_err(|_| Failure::new("The model's answer ended early.")))),
        })
    }

    async fn copilot_api(&self, model: &str) -> Outcome<String> {
        let api = match self.gateway().await?.copilot_api(model).await {
            Some(bk_gateway::CopilotApi::Messages) => "messages",
            Some(bk_gateway::CopilotApi::Responses) => "responses",
            Some(bk_gateway::CopilotApi::Completions) => "completions",
            None => return Err(Failure::new("GitHub Copilot isn't set up on this computer.")),
        };
        Ok(api.to_owned())
    }

    fn forget_models(&self, providers: &[String]) {
        for provider in providers {
            let id = if provider == "codex" { "chatgpt" } else { provider };
            // What was listed stays for the tiers of its fast modes. As a failed read it opens no chat.
            let forgotten = SourceList { failed: true, ..SourceList::default() };
            self.lists.lock().unwrap_or_else(PoisonError::into_inner).insert(id.to_owned(), forgotten);
            if let Some(gateway) = self.running() {
                gateway.forget_models(id);
            }
        }
    }

    async fn plans(&self, refresh: bool) -> Outcome<Value> {
        let gateway = self.gateway().await?;
        if refresh {
            gateway.keyed().refresh();
        }
        let mut out = Vec::new();
        for (index, connection) in gateway.connections().await.iter().enumerate() {
            let (id, name) = provider_identity(&connection.id, &connection.name);
            let description = connection
                .note
                .clone()
                .unwrap_or_else(|| if connection.signed_in { format!("Use models from {name}.") } else { format!("{name} is not signed in.") });
            let mut entry = json!({
                "id": id, "name": name, "description": description, "enabled": true, "default": index == 0, "installed": true,
                "connected": connection.signed_in, "signIn": null, "signOut": false
            });
            if let Some(note) = &connection.note {
                entry["message"] = Value::String(note.clone());
            }
            out.push(entry);
        }
        Ok(Value::Array(out))
    }

    async fn shutdown(&self) {
        let _stopping = self.lifecycle.lock().await;
        let gateway = self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
        if let Some(gateway) = gateway {
            gateway.shutdown().await;
        }
        self.bridges.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn meter_replay_survives_gateway_restart_but_never_leaves_a_temporary_chat_on_disk() {
        let root = tempfile::tempdir().unwrap();
        let make = || {
            Plans::new(GatewayOptions { codex_home: Some(root.path().join("codex")), contexts_dir: Some(root.path().join("contexts")), ..Default::default() })
        };
        let first = make();
        first.start(Arc::new(Registries::default())).await.unwrap();
        {
            let gateway = first.running().unwrap();
            let trusted = gateway.trusted_prompts();
            assert!(trusted.has(crate::config::COMPACTION_SYSTEM));
            assert_eq!(trusted.len(), 1);
        }
        for (id, temporary) in [("stable", false), ("temporary", true)] {
            first.context(id, json!({"temporary":temporary}));
            assert_eq!(first.meter_line(id, "read", Some("original".into())).as_deref(), Some("original"));
            assert_eq!(first.meter_line(id, "read", Some("later".into())).as_deref(), Some("original"));
        }
        first.shutdown().await;
        assert!(first.address().is_none());
        let next = make();
        next.start(Arc::new(Registries::default())).await.unwrap();
        assert_eq!(next.meter_line("stable", "read", None).as_deref(), Some("original"));
        assert_eq!(next.meter_line("temporary", "read", None), None);
        assert_eq!(next.meter_line("other", "read", None), None);
        next.delete_context("stable");
        assert_eq!(next.meter_line("stable", "read", None), None);
        next.shutdown().await;
    }
}
