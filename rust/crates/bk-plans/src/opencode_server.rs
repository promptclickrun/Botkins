//! The person's own OpenCode server: finding the program, starting it on a local port with a password
//! of its own, its HTTP client, its model services (connect, finish, cancel, disconnect), its models and
//! status, and stopping it when nothing uses it. Follows `providers/opencode/index.mjs` (`client`,
//! `OpenCodeProvider.start/stop/touch/idleCheck/status/services/connectService/finishService/
//! cancelService/disconnectService/models/version` and the kept listing).
//!
//! This module needs no workspace, so the harness process uses it as well: the relay that answers a
//! harness's requests with an OpenCode model (`bk_gateway::opencode::OpenCodeRelay`) asks [`Server::api`]
//! for the client and holds the server up with [`Server::hold`] while a turn runs. OpenCode has no
//! account of its own to sign in to: it holds the person's model services, so a "sign-in" is a service.
//!
//! The server keeps running while a [`Hold`] or a request is out, and stops after `server_idle` with
//! none (a server that is still loading a folder ignores the polite request, so it is killed after
//! two seconds). It starts again on the next use.
//!
//! Left out: sessions, the event stream and MCP servers (the turn is the relay's), and the compute
//! environment of a remote host.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, time::now_ms};
use bk_models::model_details;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::Child,
    sync::oneshot,
};

use crate::{
    cli::{cli_launch, launched, version_of},
    files::{read_json, write_atomic},
    resolver::ProviderCli,
    updates::Channel,
};

/// How long a request that is slow by nature (a listing) waits.
const SLOW: Duration = Duration::from_millis(180_000);
/// The model services shown first, in this order, when no one asked for one.
const FEATURED: [&str; 12] =
    ["opencode", "opencode-go", "openai", "anthropic", "google", "github-copilot", "xai", "openrouter", "groq", "mistral", "deepseek", "ollama-cloud"];
/// How long the server stays up with nothing using it.
pub const SERVER_IDLE_MS: u64 = 10 * 60 * 1000;
/// How long a kept listing answers for a stopped server.
pub const LISTING_FRESH_MS: i64 = 6 * 60 * 60 * 1000;
/// An unchanged listing is rewritten at most this often.
const LISTING_REWRITE_MS: i64 = 60 * 60 * 1000;
const LISTING_FILE: &str = "listing.json";
/// How long the server has to say it is listening.
const START_LIMIT: Duration = Duration::from_secs(30);

/// How OpenCode is found and kept.
pub struct Settings {
    /// Where the server's own folder (`server/`) and the kept listing live.
    pub data_dir: PathBuf,
    /// How often a sign-in that is waiting for the browser is asked about.
    pub poll: Duration,
    /// How long the server stays up with nothing using it; zero keeps it up until it is switched off.
    pub server_idle: Duration,
    /// How long a kept listing answers for a stopped server.
    pub listing_fresh_ms: i64,
    /// For tests: a server that is already running, as `(url, password)`.
    pub connect: Option<(String, String)>,
    /// The instructions of OpenCode's own `build` agent, set in the child server's configuration
    /// (the bot's private instructions still go to its session alone).
    pub system_prompt: Option<String>,
}

impl Settings {
    /// The usual settings for a data folder.
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            poll: Duration::from_millis(1500),
            server_idle: Duration::from_millis(SERVER_IDLE_MS),
            listing_fresh_ms: LISTING_FRESH_MS,
            connect: None,
            system_prompt: None,
        }
    }
}

/// Why a request to the server failed.
#[derive(Clone, Debug)]
pub struct ApiError {
    pub message: String,
    pub status: Option<u16>,
    pub tag: Option<String>,
}

impl From<ApiError> for Error {
    fn from(error: ApiError) -> Self {
        Error::new(error.message)
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

fn api_error(message: impl Into<String>) -> ApiError {
    ApiError { message: message.into(), status: None, tag: None }
}

/// A small client for the OpenCode server's HTTP API. `directory` is sent the way the API reads it.
pub struct Api {
    base: String,
    authorization: String,
    http: reqwest::Client,
    server: Weak<Inner>,
}

impl Api {
    fn new(base: &str, password: &str, server: Weak<Inner>) -> Result<Self> {
        // The server is on this computer: no proxy sits between.
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|error| Error::new(error.to_string()))?;
        let authorization = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}")));
        Ok(Self { base: base.to_owned(), authorization, http, server })
    }

    /// The server's address.
    pub fn base(&self) -> &str {
        &self.base
    }

    /// The `authorization` header every request carries. It is a secret: never log it.
    pub fn authorization(&self) -> &str {
        &self.authorization
    }

    /// The HTTP client, for a stream the caller reads itself.
    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        directory: Option<&str>,
        limit: Duration,
    ) -> std::result::Result<Value, ApiError> {
        let counted = self.server.upgrade().map(|server| Counted::new(&server));
        let mut url = url::Url::parse(&format!("{}{}", self.base, path)).map_err(|error| api_error(error.to_string()))?;
        if let Some(directory) = directory.filter(|directory| !directory.is_empty()) {
            url.query_pairs_mut().append_pair("location[directory]", directory);
        }
        let mut request = self.http.request(method, url).header("authorization", &self.authorization).timeout(limit);
        if let Some(body) = body {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        let response = request.send().await.map_err(|error| {
            if error.is_timeout() { api_error("OpenCode took too long to answer.") } else { api_error(format!("OpenCode couldn't be reached ({error}).")) }
        })?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        drop(counted);
        let data = if text.is_empty() { Value::Null } else { serde_json::from_str::<Value>(&text).unwrap_or(Value::Null) };
        if !status.is_success() {
            return Err(ApiError {
                message: data.filled("message").map_or_else(|| format!("OpenCode answered {}.", status.as_u16()), str::to_owned),
                status: Some(status.as_u16()),
                tag: data.text("_tag").map(str::to_owned),
            });
        }
        Ok(data)
    }

    /// A read. A server that has just started answers "not ready yet" while a folder's plugins load;
    /// reads wait for it.
    pub async fn get(&self, path: &str, directory: Option<&str>, limit: Option<Duration>) -> std::result::Result<Value, ApiError> {
        let limit = limit.unwrap_or(Duration::from_secs(60));
        let deadline = Instant::now() + limit;
        let mut wait = Duration::from_millis(1000);
        loop {
            let left = deadline.saturating_duration_since(Instant::now()).max(Duration::from_secs(5));
            match self.call(reqwest::Method::GET, path, None, directory, left).await {
                Ok(value) => return Ok(value),
                Err(error) => {
                    let starting = error.status == Some(503)
                        || error.tag.as_deref() == Some("ServiceUnavailableError")
                        || error.message.to_lowercase().contains("did not finish activating");
                    if !starting || Instant::now() + wait > deadline {
                        return Err(error);
                    }
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(8));
                }
            }
        }
    }

    pub async fn post(&self, path: &str, body: Option<&Value>, directory: Option<&str>, limit: Option<Duration>) -> std::result::Result<Value, ApiError> {
        self.call(reqwest::Method::POST, path, body, directory, limit.unwrap_or(Duration::from_secs(60))).await
    }

    pub async fn put(&self, path: &str, body: &Value, directory: Option<&str>) -> std::result::Result<Value, ApiError> {
        self.call(reqwest::Method::PUT, path, Some(body), directory, Duration::from_secs(60)).await
    }

    pub async fn patch(&self, path: &str, body: &Value, directory: Option<&str>) -> std::result::Result<Value, ApiError> {
        self.call(reqwest::Method::PATCH, path, Some(body), directory, Duration::from_secs(60)).await
    }

    pub async fn delete(&self, path: &str, directory: Option<&str>) -> std::result::Result<Value, ApiError> {
        self.call(reqwest::Method::DELETE, path, None, directory, Duration::from_secs(60)).await
    }
}

/// A request that is out: the idle stop doesn't cut it off, and the idle countdown starts again when it ends.
struct Counted(Arc<Inner>);

impl Counted {
    fn new(server: &Arc<Inner>) -> Self {
        server.inflight.fetch_add(1, Ordering::SeqCst);
        Self(server.clone())
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        self.0.inflight.fetch_sub(1, Ordering::SeqCst);
        self.0.touch();
    }
}

/// Keeps the server up while it is held (a turn is running on it).
pub struct Hold(Arc<Inner>);

impl Drop for Hold {
    fn drop(&mut self) {
        self.0.holds.fetch_sub(1, Ordering::SeqCst);
        self.0.touch();
    }
}

struct Running {
    api: Arc<Api>,
    child: Option<Child>,
    /// The program the server was started from.
    binary: Option<String>,
}

struct Inner {
    cli: Arc<ProviderCli>,
    settings: Settings,
    running: tokio::sync::Mutex<Option<Running>>,
    /// The server is up (or starting): read without waiting for a start.
    up: AtomicBool,
    inflight: AtomicUsize,
    holds: AtomicUsize,
    attempts: Mutex<HashMap<String, Arc<AtomicBool>>>,
    touched: Mutex<Instant>,
    listing: Mutex<Option<Option<Value>>>,
    limits: Mutex<HashMap<String, i64>>,
}

impl Inner {
    fn touch(&self) {
        *self.touched.lock() = Instant::now();
    }
}

/// The person's own OpenCode server, started on first use.
#[derive(Clone)]
pub struct Server(Arc<Inner>);

/// How a plan sees OpenCode's install: where it comes from.
pub fn install_channel() -> Channel {
    Channel::GithubRelease { repo: "anomalyco/opencode".to_owned() }
}

impl Server {
    /// A server for OpenCode as `cli` finds it.
    pub fn new(cli: Arc<ProviderCli>, settings: Settings) -> Self {
        Self(Arc::new(Inner {
            cli,
            settings,
            running: tokio::sync::Mutex::new(None),
            up: AtomicBool::new(false),
            inflight: AtomicUsize::new(0),
            holds: AtomicUsize::new(0),
            attempts: Mutex::default(),
            touched: Mutex::new(Instant::now()),
            listing: Mutex::new(None),
            limits: Mutex::default(),
        }))
    }

    /// Whether a server is up, or being started.
    pub fn is_running(&self) -> bool {
        self.0.up.load(Ordering::SeqCst)
    }

    /// Keeps the server up until the guard is dropped.
    pub fn hold(&self) -> Hold {
        self.0.holds.fetch_add(1, Ordering::SeqCst);
        self.0.touch();
        Hold(self.0.clone())
    }

    /// Whether a sign-in of a service is waiting for the browser.
    pub fn is_busy(&self) -> bool {
        !self.0.attempts.lock().is_empty()
    }

    /// The program that runs the server, where it was found, or none when OpenCode isn't on this computer.
    pub async fn locate(&self) -> Result<Option<String>> {
        self.0.cli.locate().await
    }

    /// The prompt limit OpenCode listed for a model (`provider/model`), when it listed one.
    pub fn limit_of(&self, model: &str) -> Option<i64> {
        self.0.limits.lock().get(model).copied()
    }

    /// The client of the running server. The server starts on first use and again after it stops.
    pub async fn api(&self) -> Result<Arc<Api>> {
        let mut running = self.0.running.lock().await;
        if let Some(live) = running.as_mut() {
            let gone = match live.child.as_mut() {
                Some(child) => child.try_wait().ok().flatten().is_some(),
                None => false,
            };
            if !gone {
                self.0.touch();
                return Ok(live.api.clone());
            }
            *running = None;
            self.0.up.store(false, Ordering::SeqCst);
        }
        let started = self.start().await?;
        let api = started.api.clone();
        *running = Some(started);
        self.0.up.store(true, Ordering::SeqCst);
        self.0.touch();
        self.watch_idle();
        Ok(api)
    }

    /// The program the running server was started from (an updated program waits for the server to stop).
    pub async fn running_binary(&self) -> Option<String> {
        self.0.running.lock().await.as_ref().and_then(|live| live.binary.clone())
    }

    /// The client when the server is running, else none. Unlike [`Server::api`], it starts nothing.
    pub async fn api_if_running(&self) -> Option<Arc<Api>> {
        if !self.is_running() {
            return None;
        }
        let running = self.0.running.lock().await;
        self.0.touch();
        running.as_ref().map(|live| live.api.clone())
    }

    async fn start(&self) -> Result<Running> {
        let settings = &self.0.settings;
        if let Some((url, password)) = &settings.connect {
            return Ok(Running { api: Arc::new(Api::new(url, password, Arc::downgrade(&self.0))?), child: None, binary: None });
        }
        let Some(file) = self.0.cli.locate().await? else { return Err(Error::new(missing_message())) };
        let port = free_port()?;
        let password = format!("{}{}", bk_base::uuid().replace('-', ""), bk_base::uuid().replace('-', ""));
        // The server's own folder is an empty one: OpenCode loads the folder it starts in as a project,
        // and each session names the folder it really works in.
        let home = settings.data_dir.join("server");
        std::fs::create_dir_all(&home).map_err(|error| Error::new(error.to_string()))?;
        let mut env = self.0.cli.environment(&[("OPENCODE_SERVER_PASSWORD", Some(password.as_str()))]).await;
        if let Some(prompt) = &settings.system_prompt
            && let Some(content) = system_config(env.get("OPENCODE_CONFIG_CONTENT").map(String::as_str), prompt)
        {
            env.insert("OPENCODE_CONFIG_CONTENT".to_owned(), content);
        }
        let args = vec!["serve".to_owned(), "--hostname".to_owned(), "127.0.0.1".to_owned(), "--port".to_owned(), port.to_string()];
        let mut command = launched(&cli_launch(&file, &args, &env, bk_core::platform()).map_err(Error::new)?);
        command.env_clear().envs(&env).current_dir(&home).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| Error::new(format!("OpenCode couldn't start: {error}")))?;
        let (told, listening) = oneshot::channel::<std::result::Result<(), String>>();
        let told = Arc::new(Mutex::new(Some(told)));
        let output = Arc::new(Mutex::new(String::new()));
        for pipe in [child.stdout.take().map(Pipe::Out), child.stderr.take().map(Pipe::Err)].into_iter().flatten() {
            let (told, output) = (told.clone(), output.clone());
            tokio::spawn(async move {
                match pipe {
                    Pipe::Out(pipe) => read_output(pipe, told, output).await,
                    Pipe::Err(pipe) => read_output(pipe, told, output).await,
                }
            });
        }
        let outcome = tokio::time::timeout(START_LIMIT, async {
            tokio::select! {
                told = listening => told.unwrap_or(Err(String::new())),
                status = child.wait() => {
                    let last = output.lock().trim().lines().last().unwrap_or("").to_owned();
                    Err(format!("OpenCode stopped while starting ({}). {last}", status.ok().and_then(|status| status.code()).map_or("null".to_owned(), |code| code.to_string())))
                }
            }
        })
        .await;
        match outcome {
            Ok(Ok(())) => {}
            Ok(Err(message)) => {
                let _ = child.start_kill();
                return Err(Error::new(message));
            }
            Err(_) => {
                let _ = child.start_kill();
                return Err(Error::new("OpenCode took too long to start."));
            }
        }
        Ok(Running {
            api: Arc::new(Api::new(&format!("http://127.0.0.1:{port}"), &password, Arc::downgrade(&self.0))?),
            child: Some(child),
            binary: Some(file),
        })
    }

    /// Stops a server nothing has used for `server_idle`: no hold, request in flight or sign-in.
    fn watch_idle(&self) {
        let idle = self.0.settings.server_idle;
        if idle.is_zero() {
            return;
        }
        let server = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                let Some(inner) = server.upgrade() else { return };
                if !inner.up.load(Ordering::SeqCst) {
                    return;
                }
                let waited = inner.touched.lock().elapsed();
                let busy = inner.inflight.load(Ordering::SeqCst) > 0 || inner.holds.load(Ordering::SeqCst) > 0 || !inner.attempts.lock().is_empty();
                if busy {
                    inner.touch();
                } else if waited >= idle {
                    tracing::info!("OpenCode: stopping its idle server; it starts again when a chat or a refresh needs it.");
                    Server(inner).stop().await;
                    return;
                }
                let left = if busy { idle } else { idle.saturating_sub(waited).max(Duration::from_millis(50)) };
                drop(inner);
                tokio::time::sleep(left).await;
            }
        });
    }

    /// Switched off or changed: the server is let go; the next use starts it again.
    pub async fn stop(&self) {
        let live = self.0.running.lock().await.take();
        self.0.up.store(false, Ordering::SeqCst);
        if let Some(Running { child: Some(mut child), .. }) = live {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            let _ = child.start_kill();
            // A server that is still loading a folder ignores the polite request.
            if tokio::time::timeout(Duration::from_secs(2), child.wait()).await.is_err() {
                let _ = child.kill().await;
            }
        }
    }

    // The account. OpenCode has no account of its own to sign in to; it holds the person's model services.

    /// `{ installed, connected, signIn: "services", signOut, plan?, message?, version? }`.
    pub async fn status(&self) -> Result<Value> {
        if self.0.settings.connect.is_none() && self.locate().await?.is_none() {
            return Ok(json!({
                "installed": false,
                "connected": false,
                "signIn": "services",
                "signOut": false,
                "message": "Install OpenCode to use the model services you connect to it.",
                "install": { "url": "https://opencode.ai", "command": "curl -fsSL https://opencode.ai/install | bash" },
            }));
        }
        if let Some(kept) = self.remembered("status").await {
            return Ok(kept);
        }
        let api = self.api().await?;
        let (version, integrations, models) = tokio::join!(self.version(), api.get("/api/integration", None, Some(SLOW)), self.models());
        let integrations = integrations?;
        let models = models?;
        let connected: Vec<&str> =
            integrations.list("data").iter().filter(|service| !service.list("connections").is_empty()).filter_map(|service| service.text("name")).collect();
        let mut status = Map::new();
        status.put("installed", true);
        status.put("version", version_of(&version.unwrap_or_default()));
        // OpenCode's own free models need no sign-in, so it is usable as soon as it lists a model.
        status.put("connected", !models.is_empty());
        status.put("signIn", "services");
        status.put("signOut", false);
        let plan = if !connected.is_empty() {
            let shown = connected.iter().take(3).copied().collect::<Vec<_>>().join(", ");
            Some(if connected.len() > 3 { format!("{shown} and {} more", connected.len() - 3) } else { shown })
        } else if !models.is_empty() {
            Some("Free models".to_owned())
        } else {
            None
        };
        if let Some(plan) = plan {
            status.put("plan", plan);
        }
        if models.is_empty() {
            status.put("message", "Connect a model service to use OpenCode.");
        }
        let status = Value::Object(status);
        self.keep("status", &status).await;
        Ok(status)
    }

    /// An explicit refresh asks OpenCode again, starting its server when it is stopped.
    pub fn refresh_models(&self) {
        *self.0.listing.lock() = Some(None);
        let _ = std::fs::remove_file(self.listing_file());
    }

    /// The model services OpenCode can connect: `[{ id, name, connected, via?, methods }]`. A method is
    /// `{ type: "key", label }` for an API key or `{ type: "oauth", id, label }` for a sign-in page.
    pub async fn services(&self, query: &str) -> Result<Value> {
        let api = self.api().await?;
        let listed = api.get("/api/integration", None, Some(SLOW)).await?;
        let text = bk_base::js::trim(query).to_lowercase();
        let mut found: Vec<Value> = Vec::new();
        for service in listed.list("data") {
            let connected = !service.list("connections").is_empty();
            let methods: Vec<Value> = service
                .list("methods")
                .iter()
                .filter(|method| matches!(method.text("type"), Some("key" | "oauth")))
                .map(|method| {
                    let kind = method.text("type").unwrap_or_default();
                    let mut out = Map::new();
                    out.put("type", kind);
                    if let Some(id) = method.filled("id") {
                        out.put("id", id);
                    }
                    out.put("label", method.filled("label").unwrap_or(if kind == "key" { "API key" } else { "Sign in" }));
                    Value::Object(out)
                })
                .collect();
            let (id, name) = (service.text("id").unwrap_or_default(), service.text("name").unwrap_or_default());
            if methods.is_empty() && !connected {
                continue;
            }
            if !text.is_empty() && !name.to_lowercase().contains(&text) && !id.contains(&text) {
                continue;
            }
            let mut out = Map::new();
            out.put("id", id);
            out.put("name", name);
            out.put("connected", connected);
            if connected {
                // A service found in the computer's environment is connected outside OpenCode and can't be removed here.
                out.put(
                    "via",
                    if service.list("connections").iter().any(|connection| connection.text("type") != Some("env")) { "opencode" } else { "environment" },
                );
            }
            out.put("methods", methods);
            found.push(Value::Object(out));
        }
        let rank = |service: &Value| {
            if service.truthy("connected") { 0 } else { FEATURED.iter().position(|featured| Some(*featured) == service.text("id")).map_or(1000, |at| 1 + at) }
        };
        found.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| locale_compare(a.text("name").unwrap_or(""), b.text("name").unwrap_or(""))));
        found.truncate(if text.is_empty() { 24 } else { 60 });
        Ok(Value::Array(found))
    }

    /// Connects a model service. With `key` it stores an API key. With `method` it starts that
    /// sign-in: `open` shows the page in the browser, and the call resolves `{ done: true }` when
    /// OpenCode says it finished, or `{ code: { attempt, instructions } }` when the page gives the
    /// person a code to bring back (then [`Server::finish_service`]).
    pub async fn connect_service(&self, service: &str, key: Option<&str>, method: Option<&str>, open: Option<&crate::provider::Open>) -> Result<Value> {
        let api = self.api().await?;
        let path = format!("/api/integration/{}/connect", bk_base::js::encode_component(service));
        if let Some(key) = key {
            if bk_base::js::trim(key).is_empty() || bk_base::js::len(key) > 4000 {
                return Err(Error::new("Enter the API key."));
            }
            api.post(&format!("{path}/key"), Some(&json!({ "key": bk_base::js::trim(key) })), None, None).await?;
            return Ok(json!({ "done": true }));
        }
        let info = api.get(&format!("/api/integration/{}", bk_base::js::encode_component(service)), None, None).await?;
        let info = info.at("data");
        let chosen =
            info.list("methods").iter().find(|candidate| candidate.text("type") == Some("oauth") && method.is_some() && candidate.text("id") == method);
        let Some(chosen) = chosen else { return Err(Error::new("This sign-in is no longer offered. Look the service up again.")) };
        // A sign-in that asks a question first gets its usual answer (the public service, the default server).
        let mut answer = Map::new();
        for field in chosen.list("form").iter().filter(|field| field.list("when").is_empty()) {
            let value = if field.at("default").is_null() {
                field.list("options").first().map(|option| option.at("value").clone()).unwrap_or(Value::Null)
            } else {
                field.at("default").clone()
            };
            if let (Some(name), false) = (field.text("key"), value.is_null()) {
                answer.put(name, value);
            }
        }
        let mut body = Map::new();
        body.put("methodID", chosen.at("id").clone());
        if !answer.is_empty() {
            body.put("answer", Value::Object(answer));
        }
        let attempt = api.post(&format!("{path}/oauth"), Some(&Value::Object(body)), None, None).await?;
        let attempt = attempt.at("data");
        let url = attempt.text("url").unwrap_or_default();
        if !url.get(..8).is_some_and(|start| start.eq_ignore_ascii_case("https://")) {
            return Err(Error::new("OpenCode offered a sign-in page that isn't secure."));
        }
        let Some(open) = open else { return Err(Error::new("This sign-in needs a browser on this computer.")) };
        open(url.to_owned()).await?;
        let attempt_id = attempt.text("attemptID").unwrap_or_default().to_owned();
        if attempt.text("mode") == Some("code") {
            return Ok(
                json!({ "code": { "attempt": attempt_id, "instructions": attempt.filled("instructions").unwrap_or("Paste the code the page shows.") } }),
            );
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        self.0.attempts.lock().insert(service.to_owned(), cancelled.clone());
        let outcome = async {
            loop {
                tokio::time::sleep(self.0.settings.poll).await;
                if cancelled.load(Ordering::SeqCst) {
                    let _ = api.delete(&format!("{path}/oauth/{attempt_id}"), None).await;
                    return Err(Error::new("Sign-in cancelled."));
                }
                let status = api.get(&format!("{path}/oauth/{attempt_id}"), None, None).await?;
                let status = status.at("data");
                match status.text("status") {
                    Some("complete") => {
                        let mut done = Map::new();
                        done.put("done", true);
                        if let Some(instructions) = attempt.filled("instructions") {
                            done.put("instructions", instructions);
                        }
                        return Ok(Value::Object(done));
                    }
                    Some("failed") => return Err(Error::new(status.filled("message").unwrap_or("Sign-in didn't finish."))),
                    Some("expired") => return Err(Error::new("The sign-in page expired. Try again.")),
                    _ => {}
                }
            }
        }
        .await;
        self.0.attempts.lock().remove(service);
        outcome
    }

    /// Finishes a sign-in whose page gave the person a code.
    pub async fn finish_service(&self, service: &str, attempt: &str, code: &Value) -> Result<Value> {
        let Some(code) = code.as_str().filter(|code| !bk_base::js::trim(code).is_empty()) else { return Err(Error::new("Paste the code the page shows.")) };
        let api = self.api().await?;
        let path = format!("/api/integration/{}/connect/oauth/{}/complete", bk_base::js::encode_component(service), bk_base::js::encode_component(attempt));
        api.post(&path, Some(&json!({ "code": bk_base::js::trim(code) })), None, None).await?;
        Ok(json!({ "done": true }))
    }

    /// Ends the sign-in of a service that is waiting for the browser.
    pub fn cancel_service(&self, service: &str) {
        if let Some(state) = self.0.attempts.lock().get(service) {
            state.store(true, Ordering::SeqCst);
        }
    }

    /// Removes what OpenCode stored for a service: its key or its sign-in.
    pub async fn disconnect_service(&self, service: &str) -> Result<()> {
        let api = self.api().await?;
        let listed = api.get("/api/credential", None, None).await?;
        let mine: Vec<&Value> = listed.list("data").iter().filter(|credential| credential.text("integrationID") == Some(service)).collect();
        if mine.is_empty() {
            return Err(Error::new("This service is connected outside OpenCode (in the computer's environment), so it can't be removed here."));
        }
        for credential in mine {
            api.delete(&format!("/api/credential/{}", bk_base::js::encode_component(credential.text("id").unwrap_or_default())), None).await?;
        }
        Ok(())
    }

    /// The models of every connected service (`provider/model`), grouped by service.
    pub async fn models(&self) -> Result<Vec<Value>> {
        if let Some(kept) = self.remembered("models").await {
            return Ok(kept.as_array().cloned().unwrap_or_default());
        }
        let api = self.api().await?;
        let (models, providers, preferred) =
            tokio::join!(api.get("/api/model", None, Some(SLOW)), api.get("/api/provider", None, Some(SLOW)), api.get("/api/model/default", None, Some(SLOW)));
        let (models, providers) = (models?, providers?);
        let preferred = preferred.ok().map(|reply| reply.at("data").clone()).filter(|preferred| !preferred.is_null());
        let names: HashMap<&str, &str> = providers.list("data").iter().filter_map(|provider| Some((provider.text("id")?, provider.text("name")?))).collect();
        let mut list: Vec<(String, String, Value)> = Vec::new();
        for model in models.list("data") {
            let capabilities = model.at("capabilities");
            // Chat needs a model that writes text and can call tools; image, audio and embedding models are left out.
            let usable = model.at("enabled") != &Value::Bool(false)
                && model.text("status") != Some("deprecated")
                && capabilities.truthy("tools")
                && capabilities.list("output").iter().any(|kind| kind.as_str() == Some("text"));
            if !usable {
                continue;
            }
            let (provider_id, id) = (model.text("providerID").unwrap_or_default(), model.text("id").unwrap_or_default());
            let mut raw = Map::new();
            raw.put("contextWindow", model.at("limit").at("context").clone());
            raw.put("maxPrompt", model.at("limit").at("input").clone());
            raw.put("maxOutput", model.at("limit").at("output").clone());
            if let Some(input) = capabilities.at("input").as_array() {
                raw.put("vision", input.iter().any(|kind| kind.as_str() == Some("image")));
            }
            raw.put("tools", capabilities.at("tools").clone());
            let details = model_details(&Value::Object(raw));
            if let Some(limit) = details.at("maxPrompt").as_i64().or_else(|| details.at("contextWindow").as_i64()).filter(|limit| *limit != 0) {
                self.0.limits.lock().insert(format!("{provider_id}/{id}"), limit);
            }
            let group = names.get(provider_id).copied().unwrap_or(provider_id).to_owned();
            let name = model.filled("name").unwrap_or(id).to_owned();
            let mut out = Map::new();
            out.put("id", format!("{provider_id}/{id}"));
            out.put("name", name.as_str());
            out.put("provider", "opencode");
            out.put("group", group.as_str());
            out.put(
                "efforts",
                model
                    .list("variants")
                    .iter()
                    .filter_map(|variant| variant.filled("id"))
                    .filter(|variant| *variant != "default")
                    .map(Value::from)
                    .collect::<Vec<_>>(),
            );
            out.extend(details);
            if preferred.as_ref().is_some_and(|preferred| preferred.text("id") == Some(id) && preferred.text("providerID") == Some(provider_id)) {
                out.put("recommended", true);
            }
            out.put("available", true);
            list.push((group, name, Value::Object(out)));
        }
        list.sort_by(|a, b| locale_compare(&a.0, &b.0).then_with(|| locale_compare(&a.1, &b.1)));
        let list: Vec<Value> = list.into_iter().map(|(_, _, model)| model).collect();
        self.keep("models", &Value::Array(list.clone())).await;
        Ok(list)
    }

    /// "OpenCode 1.2.3", or "OpenCode" when it isn't installed.
    pub async fn version(&self) -> Result<String> {
        if self.0.settings.connect.is_some() {
            let info = self.api().await?.get("/api/info", None, None).await?;
            return Ok(format!("OpenCode {}", info.text("version").unwrap_or("")));
        }
        let Some(file) = self.locate().await? else { return Ok("OpenCode".to_owned()) };
        let env = self.0.cli.environment(&[]).await;
        let ran = crate::cli::run(&file, &["--version".to_owned()], &crate::cli::RunOptions { env: Some(env), ..Default::default() }).await;
        Ok(format!("OpenCode {}", version_of(&ran.map(|ran| ran.stdout).unwrap_or_default())))
    }

    // The kept listing: what OpenCode last said, for when its server is stopped.

    fn listing_file(&self) -> PathBuf {
        self.0.settings.data_dir.join(LISTING_FILE)
    }

    fn read_listing(&self) -> Option<Value> {
        let mut cache = self.0.listing.lock();
        if cache.is_none() {
            *cache = Some(read_json(&self.listing_file()).filter(Value::is_object));
        }
        cache.clone().flatten()
    }

    /// What identifies the program the listing came from (its path, size and time), so an updated or
    /// moved OpenCode is listed again. None when it isn't there.
    async fn binary_mark(&self) -> Option<String> {
        if self.0.settings.connect.is_some() {
            return Some("connect".to_owned());
        }
        let file = self.locate().await.ok().flatten()?;
        let info = std::fs::metadata(&file).ok()?;
        let modified = info.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
        Some(format!("{file}:{}:{modified}", info.len()))
    }

    /// The kept `status` or `models` while the server is stopped, so the catalog's refreshes don't
    /// start it again. None when the server is running (it answers itself), when there is no idle
    /// stop, or when the listing is too old or came from another OpenCode program.
    async fn remembered(&self, part: &str) -> Option<Value> {
        if self.0.settings.server_idle.is_zero() || self.is_running() {
            return None;
        }
        let listing = self.read_listing()?;
        let entry = listing.at(part);
        let age = now_ms() - entry.at("time").as_i64().unwrap_or(0);
        if entry.is_null() || entry.at("value").is_null() || age < 0 || age > self.0.settings.listing_fresh_ms {
            return None;
        }
        if listing.text("binary").map(str::to_owned) != self.binary_mark().await {
            return None;
        }
        let value = entry.at("value").clone();
        if part == "models" {
            for model in value.as_array().into_iter().flatten() {
                if let (Some(id), Some(limit)) =
                    (model.text("id"), model.at("maxPrompt").as_i64().or_else(|| model.at("contextWindow").as_i64()).filter(|limit| *limit != 0))
                {
                    self.0.limits.lock().insert(id.to_owned(), limit);
                }
            }
        }
        Some(value)
    }

    /// Keeps what OpenCode just said for when its server is stopped. Never fails.
    async fn keep(&self, part: &str, value: &Value) {
        if self.0.settings.server_idle.is_zero() {
            return;
        }
        let binary = self.binary_mark().await;
        let now = now_ms();
        let previous = self.read_listing();
        let same = previous.as_ref().is_some_and(|previous| previous.text("binary").map(str::to_owned) == binary);
        let before = if same { previous.as_ref().map(|previous| previous.at(part).clone()).filter(|before| !before.is_null()) } else { None };
        let mut next = if same { previous.and_then(|previous| previous.as_object().cloned()).unwrap_or_default() } else { Map::new() };
        next.put("binary", binary.map_or(Value::Null, Value::from));
        let mut entry = Map::new();
        entry.put("time", now);
        entry.put("value", value.clone());
        let unchanged = before.as_ref().is_some_and(|before| before.at("value") == value);
        let written = before.as_ref().map(|before| before.at("written").as_i64().or_else(|| before.at("time").as_i64()).unwrap_or(0));
        // Unchanged and written lately: the file keeps its older time, which at most means an earlier relist after a restart.
        let rewrite = !unchanged || now - written.unwrap_or(0) > LISTING_REWRITE_MS;
        entry.put("written", if rewrite { now } else { written.unwrap_or(now) });
        next.put(part, Value::Object(entry));
        let next = Value::Object(next);
        *self.0.listing.lock() = Some(Some(next.clone()));
        if rewrite {
            if let Some(dir) = self.listing_file().parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(error) = write_atomic(&self.listing_file(), format!("{next}\n").as_bytes()) {
                tracing::warn!("OpenCode listing: {error}");
            }
        }
    }
}

/// What the person reads when the program isn't on this computer.
pub fn missing_message() -> &'static str {
    "OpenCode isn't installed. Install it from https://opencode.ai and try again."
}

enum Pipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

/// Where the server's start-up is told how it went: once, to whoever waits for it.
type Told = Arc<Mutex<Option<oneshot::Sender<std::result::Result<(), String>>>>>;

/// Reads the server's output until it says it is listening. Keeps the last 4000 characters.
async fn read_output<R: AsyncRead + Unpin>(pipe: R, told: Told, output: Arc<Mutex<String>>) {
    let mut lines = BufReader::new(pipe).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let mut kept = output.lock();
        kept.push_str(&line);
        kept.push('\n');
        let excess = kept.len().saturating_sub(4000);
        if excess > 0 {
            let cut = (excess..=kept.len()).find(|at| kept.is_char_boundary(*at)).unwrap_or(kept.len());
            kept.drain(..cut);
        }
        if kept.to_lowercase().contains("listening on http")
            && let Some(told) = told.lock().take()
        {
            let _ = told.send(Ok(()));
        }
    }
}

/// A port nothing listens on.
fn free_port() -> Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|error| Error::new(error.to_string()))?;
    listener.local_addr().map(|address| address.port()).map_err(|error| Error::new(error.to_string()))
}

/// The environment's `OPENCODE_CONFIG_CONTENT` with the `build` agent's instructions set, or none
/// when what is there isn't a configuration this can add to (OpenCode handles non-JSON itself).
fn system_config(current: Option<&str>, prompt: &str) -> Option<String> {
    let mut config: Value = match current.filter(|current| !current.is_empty()) {
        Some(current) => serde_json::from_str(current).ok()?,
        None => json!({}),
    };
    let object = config.as_object_mut()?;
    let agents = match object.get("agents") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(Value::Object(agents)) => Value::Object(agents.clone()),
        Some(_) => return None,
    };
    let mut agents = agents;
    let mut build = agents.at("build").as_object().cloned().unwrap_or_default();
    build.put("system", prompt);
    agents.put("build", Value::Object(build));
    object.put("agents", agents);
    Some(config.to_string())
}

/// A rough `localeCompare`: case-insensitive first, then the text itself.
pub(crate) fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

/// Whether the file is where OpenCode keeps its folder (for tests): the server's own folder.
pub fn server_folder(data_dir: &Path) -> PathBuf {
    data_dir.join("server")
}
