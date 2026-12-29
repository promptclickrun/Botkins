//! The servers Botkins runs itself: their connections, tool lists, failures and calls.
//!
//! Follows the part of `class McpApps` in `desktop/desktop/mcp-apps.mjs` that a turn depends on (`upstreamFor`,
//! `token`, `commitGuard`, `fetchList`, `relist`, `connected`, `send`, `call`, `forget`, `sweep`, `prepare`,
//! `firstList`, `warm`, `searchStatus`, `invoke`). The views, cards and Himalaya/Composio rules of that class
//! belong to other parts: [`Hooks`] asks for them. Connections open when something needs them and close after
//! `IDLE_MS` unused; the one timer that watches for that runs only while a connection is open.

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::Workspace;
use bk_secure::himalaya::{himalaya_send_account, is_himalaya_server};
use bk_tools::{
    background::{composio_server, is_composio_endpoint, is_mcp_server_allowed_in_background},
    families::mcp_server_family_id,
    mcp_catalog::{Ident, McpCatalog, proxy_name, unavailable_reason},
};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use crate::{
    client::{Auth, Program, Target},
    hooks::Hooks,
    integrations::{Integrations, Linked},
    names::{CallError, Fault, Named, Said, call_error_message, clip, failure_of, safe_to_repeat, server_key, unknown_tool, unknown_tool_result},
    oauth::{self, Target as OAuthTarget},
    spans::{Span, SpanWriter},
    upstream::{Alive, Made, Tracking, Upstream, always_alive},
};

/// Waits and limits, as `mcp-apps.mjs` has them.
pub const CONNECT_GAP_MS: u64 = 1000;
pub const FAST_FAIL_MS: i64 = 5000;
pub const FIRST_LIST_MS: u64 = 10_000;
pub const IDLE_MS: i64 = 15 * 60_000;
const VERIFY_MS: u64 = crate::upstream::OPEN_MS;
const HANDED_TOKENS: usize = 32;
const SWEEP_MS: u64 = 60_000;

/// A server as a turn holds it: the person's stored one, or a plugin's.
#[derive(Clone)]
pub struct Server {
    pub id: String,
    pub name: String,
    /// The stored row, or the plugin's server as a row (`type`, `command`, `url`, …).
    pub row: Value,
    /// A plugin's configuration as a session would get it, with its secrets read.
    pub direct: Option<Value>,
    /// A plugin's sign-in: the header value for a request.
    pub auth: Option<Auth>,
    /// The tokens a plugin's sign-in has saved.
    pub saved_tokens: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
    /// The token taken with a plugin's configuration, before the turn waited.
    pub token: Option<String>,
}

impl Server {
    /// A stored server.
    pub fn stored(row: &Value) -> Self {
        Self { id: js::string(row.at("id")), name: js::string(row.at("name")), row: row.clone(), direct: None, auth: None, saved_tokens: None, token: None }
    }

    /// What its settings are: the plugin's configuration, or the stored row.
    pub fn settings(&self) -> &Value {
        self.direct.as_ref().unwrap_or(&self.row)
    }

    /// The plugin a server of `plugin-mcp:<id>:<name>` comes from.
    pub fn plugin(&self) -> Option<String> {
        plugin_of(&self.id)
    }

    pub fn is_stdio(&self) -> bool {
        self.row.text("type") == Some("stdio")
    }
}

/// The plugin id of a `plugin-mcp:<id>:…` server id.
pub fn plugin_of(id: &str) -> Option<String> {
    let rest = id.strip_prefix("plugin-mcp:")?;
    let (plugin, _) = rest.split_once(':')?;
    (!plugin.is_empty()).then(|| plugin.to_owned())
}

/// Whether a stored server is the computer's own Composio server, or one at Composio's address: the only ones a standing
/// grant counts for (`isTrustedComposioGrantServer`).
pub fn trusted_composio(servers: &[Value], id: &str) -> bool {
    if id.starts_with("plugin-mcp:") {
        return false;
    }
    let Some(current) = servers.iter().find(|item| item.text("id") == Some(id) && item.yes("enabled")) else { return false };
    composio_server(servers).is_some_and(|found| std::ptr::eq(found, current)) || is_composio_endpoint(current)
}

/// How the catalog knows a server.
#[derive(Clone, Debug)]
pub struct Identity {
    pub id: String,
    pub key: String,
    pub name: String,
    pub family: String,
}

impl Identity {
    pub fn ident(&self) -> Ident<'_> {
        Ident { id: &self.id, key: &self.key, name: &self.name, family: &self.family }
    }
}

/// Whether work that began earlier may still act: Botkins is not stopping and the server is as it was.
#[derive(Clone)]
pub struct Commit {
    hub: Weak<Hub>,
    server: Server,
    id: String,
    token: String,
    seq: u64,
    ordered: bool,
}

impl Commit {
    /// A commit that always holds (tests and work that has no server).
    pub fn open() -> Self {
        Self { hub: Weak::new(), server: Server::stored(&Value::Null), id: String::new(), token: String::new(), seq: 0, ordered: false }
    }

    /// Whether the work may write now. `write` false only asks: a list that began before a newer one writes nothing, but isn't a failure.
    pub fn ok(&self, write: bool) -> bool {
        let Some(hub) = self.hub.upgrade() else { return self.token.is_empty() };
        if hub.closing.load(Ordering::SeqCst) || self.token == "removed" || hub.token(&self.server) != self.token {
            return false;
        }
        if !self.ordered {
            return true;
        }
        let mut core = hub.core.lock();
        let last = core.last_list_seq.get(&self.id).copied().unwrap_or(0);
        if !write {
            return last <= self.seq;
        }
        if last > self.seq {
            return false;
        }
        core.last_list_seq.insert(self.id.clone(), self.seq);
        true
    }
}

type Listed = Result<Arc<Vec<Value>>, Fault>;
type Slot = Shared<BoxFuture<'static, Listed>>;
type Relist = Shared<BoxFuture<'static, Option<Arc<Vec<Value>>>>>;

struct Known {
    key: String,
    views: bool,
    tasks: bool,
}

struct Failure {
    key: String,
    at: i64,
    error: Fault,
}

#[derive(Default)]
struct Core {
    upstreams: HashMap<String, Arc<Upstream>>,
    connect_failures: HashMap<String, Failure>,
    listing: HashMap<String, (u64, Slot)>,
    relisting: HashMap<String, Relist>,
    looking: HashMap<String, JoinHandle<()>>,
    generations: HashMap<String, u64>,
    auth_generation: u64,
    list_seq: u64,
    last_list_seq: HashMap<String, u64>,
    handed_tokens: HashMap<String, Vec<String>>,
    tests: Vec<(Arc<Upstream>, String)>,
    pending: Vec<JoinHandle<()>>,
    known: HashMap<String, Known>,
    sweeping: bool,
}

/// Makes the connection to a server (tests give a stand-in).
pub type Connect = Arc<dyn Fn(&Server) -> Arc<Upstream> + Send + Sync>;

/// How a hub is made.
pub struct Setup {
    pub ws: Arc<Workspace>,
    pub integrations: Arc<Integrations>,
    pub hooks: Arc<dyn Hooks>,
    pub connect: Option<Connect>,
    pub first_list_ms: u64,
    pub connect_gap_ms: u64,
}

impl Setup {
    pub fn new(ws: Arc<Workspace>, integrations: Arc<Integrations>, hooks: Arc<dyn Hooks>) -> Self {
        Self { ws, integrations, hooks, connect: None, first_list_ms: FIRST_LIST_MS, connect_gap_ms: CONNECT_GAP_MS }
    }
}

/// The MCP servers Botkins runs.
pub struct Hub {
    pub ws: Arc<Workspace>,
    pub integrations: Arc<Integrations>,
    pub hooks: Arc<dyn Hooks>,
    pub catalog: McpCatalog,
    spans: SpanWriter,
    connect: Option<Connect>,
    first_list_ms: u64,
    connect_gap_ms: u64,
    me: Weak<Hub>,
    pub(crate) closing: AtomicBool,
    /// The tasks servers took on: checked with each sweep.
    pub(crate) tasks: OnceLock<Weak<crate::tasks::McpTasks>>,
    stopped: tokio_util::sync::CancellationToken,
    next_slot: AtomicU64,
    pub(crate) catalog_generation: AtomicU64,
    core: Mutex<Core>,
    file: std::path::PathBuf,
}

/// The environment of a team member's own program.
pub fn person_env(ws: &Workspace, person: &str) -> Vec<(String, String)> {
    match bk_secure::home::person_home(ws.dir(), person) {
        Ok(Some(home)) => home.env.into_iter().map(|(key, value)| (key.to_owned(), value)).collect(),
        _ => Vec::new(),
    }
}

fn random() -> f64 {
    f64::from(u32::from_le_bytes(bk_base::random_bytes::<4>())) / 4_294_967_296.0
}

/// The view a tool declares.
pub fn view_of(tool: &Value) -> Option<String> {
    let uri = tool.at("_meta").at("ui").text("resourceUri").or_else(|| tool.at("_meta").text("ui/resourceUri"))?;
    (uri.starts_with("ui://") && js::len(uri) <= 2048).then(|| uri.to_owned())
}

/// Who may call a tool: whether the model may.
pub fn model_may(tool: &Value) -> bool {
    visible_to(tool, "model")
}

fn visible_to(tool: &Value, who: &str) -> bool {
    let list: Vec<&str> =
        tool.at("_meta").at("ui").list("visibility").iter().filter_map(Value::as_str).filter(|item| matches!(*item, "model" | "app")).collect();
    list.is_empty() || list.contains(&who)
}

fn same_hints(a: &Value, b: &Value) -> bool {
    let hints = |tool: &Value| {
        [tool.at("annotations").yes("readOnlyHint"), tool.at("annotations").yes("destructiveHint"), tool.at("annotations").yes("idempotentHint")]
    };
    hints(a) == hints(b)
}

fn stopping(server: &Server) -> Fault {
    Fault::Plain(format!("{} was disconnected: Botkins is stopping.", server.name))
}

impl Hub {
    pub fn new(setup: Setup) -> Arc<Self> {
        let Setup { ws, integrations, hooks, connect, first_list_ms, connect_gap_ms } = setup;
        let dir = ws.dir().to_path_buf();
        let catalog = McpCatalog::new(Some(ws.store().clone()), proxy_name);
        catalog.load();
        let known = read_known(&dir.join("mcp-apps.json"));
        let hub = Arc::new_cyclic(|me| Self {
            ws: ws.clone(),
            integrations,
            hooks,
            catalog,
            spans: SpanWriter::new(Some(dir.join("spans"))),
            connect,
            first_list_ms,
            connect_gap_ms,
            me: me.clone(),
            closing: AtomicBool::new(false),
            tasks: OnceLock::new(),
            stopped: tokio_util::sync::CancellationToken::new(),
            next_slot: AtomicU64::new(1),
            catalog_generation: AtomicU64::new(1),
            core: Mutex::new(Core { known, ..Core::default() }),
            file: dir.join("mcp-apps.json"),
        });
        hub.prune();
        hub
    }

    fn strong(&self) -> Arc<Self> {
        self.me.upgrade().expect("a Hub is only used through its Arc")
    }

    fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    // ── what a server is ────────────────────────────────────────────────────────────────────────

    pub fn identity(&self, server: &Server) -> Identity {
        let servers = self.integrations.servers();
        let composio = server.direct.is_none() && composio_server(&servers).is_some_and(|found| found.text("id") == Some(server.id.as_str()));
        Identity {
            id: if composio { "composio".to_owned() } else { server.id.clone() },
            key: server_key(server.settings()),
            name: server.name.clone(),
            family: if composio { "composio".to_owned() } else { mcp_server_family_id(&server.name) },
        }
    }

    /// Whether a server is still configured, so a list that finishes after its removal writes no rows.
    pub fn configured(&self, server: &Server) -> bool {
        if server.direct.is_some() {
            return server.plugin().is_none_or(|plugin| self.hooks.plugin_present(&plugin));
        }
        self.integrations.servers().iter().any(|item| item.text("id") == Some(server.id.as_str()))
    }

    fn generation(&self, id: &str) -> String {
        let core = self.core.lock();
        let own = core.generations.get(id).copied().unwrap_or(0);
        let plugin = plugin_of(id).map_or(0, |plugin| core.generations.get(&format!("plugin:{plugin}")).copied().unwrap_or(0));
        format!("{own}:{plugin}")
    }

    /// The one generation token of a server: its removal generation, the sign-in generation and the fingerprint of
    /// its settings as saved now. Every connection, list, catalog write and call compares a token taken when its
    /// work began with this.
    pub fn token(&self, server: &Server) -> String {
        if !self.configured(server) {
            return "removed".to_owned();
        }
        let now = self.identity(server);
        let settings = match (&server.direct, server.plugin()) {
            (Some(_), Some(plugin)) => self.hooks.plugin_print(&plugin),
            (Some(_), None) => String::new(),
            _ => now.key.clone(),
        };
        let auth = self.core.lock().auth_generation;
        format!("{}|{}|{}", self.generation(&now.id), auth, settings)
    }

    /// A guard for work that begins now. `ordered` lists also keep their start order.
    pub fn commit_guard(&self, server: &Server, ordered: bool) -> Commit {
        let token = server.token.clone().unwrap_or_else(|| self.token(server));
        // Asked of the state, so before the lock.
        let id = self.identity(server).id;
        let mut core = self.core.lock();
        let seq = if ordered {
            core.list_seq += 1;
            core.list_seq
        } else {
            0
        };
        Commit { hub: self.me.clone(), server: server.clone(), id, token, seq, ordered }
    }

    fn stale_config(&self, server: &Server) -> bool {
        server.token.as_ref().is_some_and(|token| *token != self.token(server))
    }

    // ── connections ─────────────────────────────────────────────────────────────────────────────

    fn keep_tokens(&self, server: &Server, auth: Auth) -> Auth {
        let me = self.me.clone();
        let id = server.id.clone();
        Arc::new(move |reason| {
            let inner = auth(reason);
            let me = me.clone();
            let id = id.clone();
            Box::pin(async move {
                let token = inner.await;
                if let (Some(token), Some(hub)) = (token.as_ref().filter(|token| !token.is_empty()), me.upgrade()) {
                    let raw = bearer_of(token).unwrap_or(token).to_owned();
                    let mut core = hub.core.lock();
                    let held = core.handed_tokens.entry(id).or_default();
                    held.retain(|item| *item != raw);
                    held.push(raw);
                    let over = held.len().saturating_sub(HANDED_TOKENS);
                    held.drain(..over);
                }
                token
            })
        })
    }

    fn target_of(&self, server: &Server) -> Target {
        let config = server.settings();
        let kind = server.row.text("type").unwrap_or(if config.text("command").is_some() { "stdio" } else { "http" });
        if kind == "stdio" {
            let mut env: Vec<(String, String)> = Vec::new();
            let mut push = |key: String, value: String| {
                env.retain(|(name, _)| *name != key);
                env.push((key, value));
            };
            if server.direct.is_none() {
                if let Some(person) = server.row.text("person").filter(|person| !person.is_empty()) {
                    for (key, value) in person_env(&self.ws, person) {
                        push(key, value);
                    }
                }
                for (key, value) in self.integrations.open(config.at("env")) {
                    push(key, js::string(&value));
                }
            } else {
                for (key, value) in config.at("env").as_object().into_iter().flatten() {
                    push(key.clone(), js::string(value));
                }
            }
            let cwd = if server.direct.is_some() { config.text("workingDirectory").or_else(|| config.text("cwd")) } else { config.text("cwd") };
            Target::Stdio(Program {
                command: js::string(config.at("command")),
                args: config.list("args").iter().map(js::string).collect(),
                env,
                cwd: cwd.filter(|cwd| !cwd.is_empty() && Path::new(cwd).exists()).map(Into::into),
                path: self.hooks.search_path(),
            })
        } else {
            let headers: Vec<(String, String)> = if server.direct.is_some() {
                config.at("headers").as_object().into_iter().flatten().map(|(key, value)| (key.clone(), js::string(value))).collect()
            } else {
                self.integrations.open(config.at("headers")).into_iter().map(|(key, value)| (key, js::string(&value))).collect()
            };
            let url = js::string(config.at("url"));
            if kind == "sse" { Target::Sse { url, headers } } else { Target::Http { url, headers } }
        }
    }

    fn upstream_for(&self, server: &Server) -> Arc<Upstream> {
        if let Some(connect) = &self.connect {
            return connect(server);
        }
        let auth = match (&server.auth, server.direct.is_none() && bk_base::json::truthy(server.row.at("oauth"))) {
            (Some(auth), _) => Some(self.keep_tokens(server, auth.clone())),
            (None, true) => {
                let integrations = self.integrations.clone();
                let row = server.row.clone();
                let auth: Auth = Arc::new(move |reason| {
                    let integrations = integrations.clone();
                    let row = row.clone();
                    Box::pin(async move {
                        let how = oauth::TokenRequest { reason: Some(reason.to_owned()), client: integrations.client(&row), rejected_access_token: None };
                        match integrations.oauth.token(&OAuthTarget::of(&row), &how).await {
                            Ok(Some(token)) => {
                                Some(format!("{} {}", if token.token_type.is_empty() { "Bearer" } else { &token.token_type }, token.access_token))
                            }
                            _ => None,
                        }
                    })
                });
                Some(self.keep_tokens(server, auth))
            }
            (None, false) => None,
        };
        let made = Upstream::new(Made {
            id: server.id.clone(),
            name: server.name.clone(),
            key: server_key(server.settings()),
            target: self.target_of(server),
            version: self.ws.version().to_owned(),
            auth,
            // A program is looked for where the person's shell would find it: an app opened from Finder has a short PATH.
            search: Some(Arc::new(|| Box::pin(async { Some(bk_rt::env::search_path().await) }))),
        });
        if is_himalaya_server(&server.row)
            && let Some(account) = himalaya_send_account(self.ws.dir(), &server.row)
        {
            let _ = made.mail_account.set(account.key);
        }
        made
    }

    /// The connection to a server, made again when its settings changed or it was closed.
    pub fn upstream(&self, server: &Server) -> Result<Arc<Upstream>, Fault> {
        if self.is_closing() {
            return Err(stopping(server));
        }
        // A server that was removed (or whose plugin was uninstalled) is never opened again.
        if !self.configured(server) {
            return Err(Fault::Plain(format!("{} was removed, so it wasn't connected.", server.name)));
        }
        if self.stale_config(server) {
            return Err(Fault::Plain(format!("{} changed since this turn began, so it wasn't connected. Send the message again.", server.name)));
        }
        let key = server_key(server.settings());
        let held = self.core.lock().upstreams.get(&server.id).cloned();
        if let Some(held) = held {
            if held.key == key && !held.closed() {
                return Ok(held);
            }
            self.retire(&held);
        }
        let made = self.upstream_for(server);
        // tools/list_changed lists the server again and replaces its catalog rows.
        let (me, server_copy, current) = (self.me.clone(), server.clone(), Arc::downgrade(&made));
        made.on_list_changed(Arc::new(move || {
            let (Some(hub), Some(made)) = (me.upgrade(), current.upgrade()) else { return };
            if hub.is_closing() || !hub.core.lock().upstreams.get(&server_copy.id).is_some_and(|held| Arc::ptr_eq(held, &made)) {
                return;
            }
            let server = server_copy.clone();
            tokio::spawn(async move {
                let _ = hub.relist(&server).await;
            });
        }));
        self.core.lock().upstreams.insert(server.id.clone(), made.clone());
        self.ensure_sweep();
        Ok(made)
    }

    /// Every connection Hub lets go of is closed here.
    pub fn retire(&self, upstream: &Arc<Upstream>) {
        let upstream = upstream.clone();
        let task = tokio::spawn(async move { upstream.close().await });
        let mut core = self.core.lock();
        core.pending.retain(|task| !task.is_finished());
        core.pending.push(task);
    }

    /// Whether the idle timer runs: only while a connection is open.
    pub fn timer_running(&self) -> bool {
        self.core.lock().sweeping
    }

    /// The servers whose connection is open now.
    pub fn open_count(&self) -> usize {
        self.core.lock().upstreams.values().filter(|up| up.link().is_some()).count()
    }

    // ── lists ───────────────────────────────────────────────────────────────────────────────────

    /// The server's own secrets, whatever their length: its headers, environment values, and its sign-in's tokens.
    pub fn server_secrets(&self, server: &Server) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut add = |value: &str| {
            if value.trim().is_empty() {
                return;
            }
            if !out.iter().any(|item| item == value) {
                out.push(value.to_owned());
            }
            if let Some(token) = bearer_of(value)
                && !out.iter().any(|item| item == token)
            {
                out.push(token.to_owned());
            }
        };
        for token in self.core.lock().handed_tokens.get(&server.id).into_iter().flatten() {
            add(token);
        }
        if server.direct.is_none()
            && bk_base::json::truthy(server.row.at("oauth"))
            && let Some(saved) = self.integrations.oauth.read(&OAuthTarget::of(&server.row))
        {
            for key in ["accessToken", "refreshToken"] {
                if let Some(token) = saved.text(key) {
                    add(token);
                }
            }
        }
        if let Some(saved) = &server.saved_tokens {
            for token in saved() {
                add(&token);
            }
        }
        let (env, headers): (Map, Map) = match &server.direct {
            Some(direct) => (direct.at("env").as_object().cloned().unwrap_or_default(), direct.at("headers").as_object().cloned().unwrap_or_default()),
            None => (self.integrations.open(server.row.at("env")), self.integrations.open(server.row.at("headers"))),
        };
        for value in headers.values().chain(env.values()) {
            if let Some(text) = value.as_str() {
                add(text);
            }
        }
        out
    }

    /// Text with this computer's secrets and the server's own (short ones too) taken out.
    pub fn scrub_for(&self, server: Option<&Server>) -> impl Fn(&str) -> String + Send + Sync + use<> {
        let own = server.map(|server| self.server_secrets(server)).unwrap_or_default();
        let ws = self.ws.clone();
        move |text: &str| {
            let general = ws.scrub(text);
            if own.is_empty() {
                return general;
            }
            // Longest first, so a secret that holds a shorter one goes whole. Its JSON and URL forms too.
            let mut forms: Vec<String> = Vec::new();
            for secret in &own {
                let json = js::stringify(&Value::String(secret.clone()));
                for form in [
                    secret.clone(),
                    json[1..json.len() - 1].to_owned(),
                    url::form_urlencoded::byte_serialize(secret.as_bytes()).collect::<String>().replace('+', "%20"),
                ] {
                    if !forms.contains(&form) {
                        forms.push(form);
                    }
                }
            }
            forms.sort_by_key(|form| std::cmp::Reverse(js::len(form)));
            forms.iter().fold(general, |text, secret| text.split(secret.as_str()).collect::<Vec<_>>().join("•••"))
        }
    }

    /// What a server says of its tools, with any of this computer's secrets taken out before it is stored.
    pub fn clean_tools(&self, tools: &[Value], server: &Server) -> Value {
        let scrub = self.scrub_for(Some(server));
        fn clean(value: &Value, scrub: &dyn Fn(&str) -> String, depth: usize) -> Value {
            match value {
                Value::String(text) => Value::String(scrub(text)),
                Value::Array(items) if depth <= 32 => Value::Array(items.iter().map(|item| clean(item, scrub, depth + 1)).collect()),
                Value::Object(map) if depth <= 32 => Value::Object(map.iter().map(|(key, inner)| (key.clone(), clean(inner, scrub, depth + 1))).collect()),
                other => other.clone(),
            }
        }
        Value::Array(
            tools
                .iter()
                .map(|tool| {
                    if !tool.is_object() {
                        return tool.clone();
                    }
                    // Only string values are redacted: keys and the tool's name stay.
                    let mut cleaned = clean(tool, &scrub, 0);
                    cleaned.put("name", tool.at("name").clone());
                    cleaned
                })
                .collect(),
        )
    }

    /// One log line and the server's state (which backs off background work) for a failed connect, list or call.
    pub fn note_failure(&self, server: &Server, error: &Fault, code: Option<&str>) {
        let scrub = self.scrub_for(Some(server));
        let (found, reason) = failure_of(error, &scrub);
        let ident = self.identity(server);
        let code = code.unwrap_or(&found);
        self.catalog.failed(&ident.id, &ident.key, code, &reason, now_ms(), random());
        tracing::warn!("mcp: {} {} {}", server.name, code, reason);
    }

    /// Whether background work waits for this server's backoff. Never a turn's tools.
    pub fn backing_off(&self, server: &Server) -> bool {
        let ident = self.identity(server);
        self.catalog.backing_off(&ident.id, &ident.key, now_ms())
    }

    /// Lists a server's tools and, when the list succeeds, replaces its catalog rows. Concurrent callers for the same
    /// server and settings share one pass. A failed list changes no row: it is logged and kept in the server's state.
    pub fn fetch_list(&self, server: &Server, upstream: Option<Arc<Upstream>>, fresh: bool) -> Slot {
        let failed = |fault: Fault| async move { Err(fault) }.boxed().shared();
        if self.is_closing() {
            return failed(stopping(server));
        }
        let ident = self.identity(server);
        let slot = format!("{} {}", ident.id, ident.key);
        if let Some((_, held)) = self.core.lock().listing.get(&slot) {
            return held.clone();
        }
        let up = match upstream {
            Some(up) => up,
            None => match self.upstream(server) {
                Ok(up) => up,
                Err(error) => return failed(error),
            },
        };
        // A refresh (age, settings, list_changed) asks the server again rather than taking the connection's copy.
        if fresh {
            up.forget_list();
        }
        let cached = up.list();
        let commit = self.commit_guard(server, true);
        let (hub, server) = (self.strong(), server.clone());
        let mine = self.next_slot.fetch_add(1, Ordering::SeqCst);
        let key = slot.clone();
        let task = tokio::spawn(async move {
            let outcome = up.tools(&always_alive()).await;
            let result = match outcome {
                Ok(tools) => {
                    hub.ensure_sweep();
                    // The connection's own copy, already in the catalog, is not a new list: it takes no turn in the order.
                    let from_cache = cached.as_ref().is_some_and(|cached| Arc::ptr_eq(cached, &tools))
                        && hub.catalog.has(&ident.id)
                        && !hub.catalog.stale(&ident.id, &ident.key);
                    if !from_cache && commit.ok(true) {
                        hub.catalog.replace(&ident.ident(), &hub.clean_tools(&tools, &server), now_ms());
                    }
                    Ok(tools)
                }
                Err(error) => {
                    if commit.ok(false) {
                        hub.note_failure(&server, &error, None);
                    }
                    Err(error.logged())
                }
            };
            let mut core = hub.core.lock();
            if core.listing.get(&key).is_some_and(|(number, _)| *number == mine) {
                core.listing.remove(&key);
            }
            result
        });
        let shared: Slot = async move { task.await.unwrap_or_else(|_| Err(Fault::Plain("The listing stopped.".into()))) }.boxed().shared();
        self.core.lock().listing.insert(slot, (mine, shared.clone()));
        shared
    }

    /// tools/list_changed: one re-list per server. A list already in flight may predate the change, so the re-list
    /// follows it; notifications that arrive meanwhile share that one re-list.
    pub fn relist(&self, server: &Server) -> Relist {
        if self.is_closing() {
            return async { None }.boxed().shared();
        }
        let ident = self.identity(server);
        let slot = format!("{} {}", ident.id, ident.key);
        if let Some(queued) = self.core.lock().relisting.get(&slot) {
            return queued.clone();
        }
        let held = self.core.lock().listing.get(&slot).map(|(_, held)| held.clone());
        let commit = self.commit_guard(server, false);
        let (hub, server) = (self.strong(), server.clone());
        let key = slot.clone();
        let task = tokio::spawn(async move {
            if let Some(held) = held {
                let _ = held.await;
            }
            hub.core.lock().relisting.remove(&key);
            // Removed (or its plugin reinstalled, or Botkins stopping) while it waited: nothing is listed for it.
            if !commit.ok(true) {
                return None;
            }
            hub.fetch_list(&server, None, true).await.ok()
        });
        let shared: Relist = async move { task.await.ok().flatten() }.boxed().shared();
        self.core.lock().relisting.insert(slot, shared.clone());
        shared
    }

    /// A list Botkins made elsewhere (Settings' Test): into the catalog, if the server is still as it was when the list began.
    pub fn listed(&self, server: &Server, tools: &[Value], commit: &Commit) {
        if commit.ok(true) {
            self.catalog.replace(&self.identity(server).ident(), &self.clean_tools(tools, server), now_ms());
        }
    }

    /// Settings added or edited a server: its list starts now, in the background. A remote server only: a program on
    /// this computer starts only when it is tested or used.
    pub fn refresh(&self, server: &Server) {
        self.catalog_generation.fetch_add(1, Ordering::AcqRel);
        if self.is_closing() || !server.row.yes("enabled") || server.is_stdio() {
            return;
        }
        let list = self.fetch_list(server, None, true);
        tokio::spawn(async move {
            let _ = list.await;
        });
    }

    /// A list in the background, unless one runs or the server backs off: never waited on by a turn.
    pub fn background(&self, server: &Server) {
        if self.is_closing() {
            return;
        }
        let ident = self.identity(server);
        if self.core.lock().listing.contains_key(&format!("{} {}", ident.id, ident.key)) || self.backing_off(server) {
            return;
        }
        let list = self.fetch_list(server, None, true);
        tokio::spawn(async move {
            let _ = list.await;
        });
    }

    // ── calls ───────────────────────────────────────────────────────────────────────────────────

    /// The connection a model's call runs on, open. A connect gets `OPEN_MS`; a failed one waits `connect_gap` and
    /// tries once more, so 2 attempts (1 while the server backs off), then `mcp_unreachable`. Within `FAST_FAIL_MS`
    /// of a connect that failed so, a call fails at once with that error. A refused sign-in is `mcp_auth` at once.
    pub async fn connected(&self, server: &Server, alive: &Alive) -> Result<Arc<Upstream>, Fault> {
        let ident = self.identity(server);
        if let Some(last) = self.core.lock().connect_failures.get(&ident.id).filter(|last| last.key == ident.key && now_ms() - last.at < FAST_FAIL_MS) {
            return Err(last.error.clone());
        }
        let attempts = if self.backing_off(server) { 1 } else { 2 };
        let started = now_ms();
        let mut failure = Fault::Plain(String::new());
        for attempt in 1..=attempts {
            alive()?;
            let upstream = self.upstream(server)?;
            match upstream.open(alive).await {
                Ok(_) => {
                    self.ensure_sweep();
                    alive()?;
                    return Ok(upstream);
                }
                Err(error) => {
                    // Retired while it connected (removed, settings changed, Botkins stopping): not the server's failure.
                    if upstream.closed() || self.is_closing() {
                        return Err(error);
                    }
                    failure = error;
                    if failure_of(&failure, &|text| text.to_owned()).0 == "mcp_auth" {
                        break;
                    }
                    if attempt < attempts {
                        tokio::time::sleep(Duration::from_millis(self.connect_gap_ms)).await;
                    }
                }
            }
        }
        let scrub = self.scrub_for(Some(server));
        let (code, reason) = failure_of(&failure, &scrub);
        let auth = code == "mcp_auth";
        let tries = if auth { 1 } else { attempts };
        let code = if auth { "mcp_auth" } else { "mcp_unreachable" };
        let message = call_error_message(
            code,
            &Named { id: &server.id, name: &server.name },
            &Said {
                reason: &reason,
                attempts: tries,
                seconds: ((now_ms() - started) as f64 / 1000.0).round() as u64,
                composio: ident.id == "composio",
                ..Said::default()
            },
        );
        let error = Fault::Call(CallError::new(code, &server.name, message, &reason, false));
        self.core.lock().connect_failures.insert(ident.id.clone(), Failure { key: ident.key.clone(), at: now_ms(), error: error.clone() });
        if self.commit_guard(server, false).ok(true) {
            self.note_failure(server, &error, None);
        }
        Err(error.logged())
    }

    /// Sends one tools/call on the server's connection, connecting first. When the server proved it never got the
    /// call, it reconnects once and sends it again. When the call may have gone out, it is sent again only for a
    /// tool that is safe to repeat; otherwise the result is `mcp_outcome_unknown`. Before a second send, the call
    /// passes the same checks as the first again (`recheck`).
    pub async fn send(
        &self,
        server: &Server,
        tool: &Value,
        args: &Value,
        alive: &Alive,
        commit: &Commit,
        tracking: Option<&Arc<dyn Tracking>>,
    ) -> Result<Value, Fault> {
        let started = now_ms();
        let name = js::string(tool.at("name"));
        let mut sent = 0;
        loop {
            let upstream = self.connected(server, alive).await?;
            if sent > 0 {
                self.recheck(server, tool, &upstream, alive, commit).await?;
            }
            alive()?;
            match upstream.call(&name, args, alive, None, tracking.map(|tracking| &**tracking)).await {
                Ok(result) => {
                    alive()?;
                    return Ok(result);
                }
                Err(error) => {
                    if let Some(tracking) = tracking.filter(|tracking| tracking.sent()) {
                        if rejected_before_task(&error) {
                            tracking.discard();
                        } else {
                            tracking.unknown();
                            return Err(Fault::Call(CallError::new(
                                "mcp_outcome_unknown",
                                &server.name,
                                "No confirmed task receipt. Check the server before retrying.".into(),
                                "",
                                false,
                            )));
                        }
                    }
                    let drop = match &error {
                        Fault::Client(error) => error.drop,
                        _ => None,
                    };
                    let again = sent == 0
                        && match drop {
                            Some(crate::client::Drop::Unsent) => true,
                            Some(crate::client::Drop::Uncertain) => safe_to_repeat(tool) && !crate::dispatch::changing(),
                            _ => false,
                        };
                    if again {
                        sent += 1;
                        continue;
                    }
                    return Err(self.call_failure(server, tool, error, started));
                }
            }
        }
    }

    /// Before a call is sent again on a new connection: the guard once more, and the new connection's list still has
    /// the tool with the hints it was checked under.
    async fn recheck(&self, server: &Server, tool: &Value, upstream: &Arc<Upstream>, alive: &Alive, commit: &Commit) -> Result<(), Fault> {
        let name = js::string(tool.at("name"));
        let changed = || Fault::Plain(format!("{} changed while this call waited, so {name} wasn't run. Search for it again.", server.name));
        alive()?;
        if !commit.ok(true) {
            return Err(changed());
        }
        let live = self.fetch_list(server, Some(upstream.clone()), true).await?;
        alive()?;
        if !commit.ok(true) || !self.core.lock().upstreams.get(&server.id).is_some_and(|held| Arc::ptr_eq(held, upstream)) {
            return Err(changed());
        }
        let now = live.iter().find(|item| item.text("name") == Some(name.as_str()));
        let Some(now) = now.filter(|now| model_may(now) || visible_to(now, "app")) else {
            let ident = self.identity(server);
            let message = call_error_message(
                "mcp_tool_missing",
                &Named { id: &server.id, name: &server.name },
                &Said { tool: &name, composio: ident.id == "composio", ..Said::default() },
            );
            return Err(Fault::Call(CallError::new("mcp_tool_missing", &server.name, message, "not in its tool list", false)));
        };
        if !same_hints(now, tool) {
            return Err(Fault::Plain(format!("{} changed {name} while this call waited, so it wasn't sent again. Try it again.", server.name)));
        }
        Ok(())
    }

    /// The failure for a failed call.
    pub fn call_failure(&self, server: &Server, tool: &Value, error: Fault, started: i64) -> Fault {
        if matches!(error, Fault::Call(_)) {
            return error;
        }
        let ident = self.identity(server);
        let scrub = self.scrub_for(Some(server));
        let (kind, reason) = failure_of(&error, &scrub);
        let seconds = ((now_ms() - started) as f64 / 1000.0).round() as u64;
        let drop = match &error {
            Fault::Client(error) => error.drop,
            _ => None,
        };
        let timeout = matches!(&error, Fault::Client(error) if error.kind == crate::client::Kind::Timeout);
        let code = match drop {
            Some(crate::client::Drop::Uncertain) => "mcp_outcome_unknown",
            Some(crate::client::Drop::Unsent | crate::client::Drop::Refused) => "mcp_unreachable",
            None if kind == "mcp_auth" => "mcp_auth",
            None if timeout => "mcp_timeout",
            None if unknown_tool(&error) => "mcp_tool_missing",
            None => "mcp_protocol",
        };
        // A call that timed out may have run: only one that is safe to repeat may simply be tried again.
        let unsafe_call = !safe_to_repeat(tool) || crate::dispatch::changing();
        let name = js::string(tool.at("name"));
        let message = call_error_message(
            code,
            &Named { id: &server.id, name: &server.name },
            &Said { reason: &reason, tool: &name, attempts: 2, seconds, composio: ident.id == "composio", unsafe_call },
        );
        let mut failure = CallError::new(code, &server.name, message, &reason, code == "mcp_unreachable" || (code == "mcp_timeout" && !unsafe_call));
        failure.logged = error.is_logged();
        Fault::Call(failure)
    }

    /// A failed call or check: logged once, into the server's state. A tool the server no longer has refreshes the
    /// server's catalog first.
    pub async fn call_failed(&self, server: &Server, tool: &Value, error: Fault, commit: &Commit) -> Fault {
        let Fault::Call(call) = &error else { return error };
        if call.code == "mcp_tool_missing" {
            // `relist` waits for a list already in flight (it may predate the drop) and then fetches a fresh one.
            let live = self.relist(server).await;
            // No fresh list: the row the server disowned goes anyway, so it isn't offered again.
            if live.is_none() && commit.ok(true) {
                let ident = self.identity(server);
                self.catalog.drop_tool(&ident.id, &ident.key, tool.text("name").unwrap_or(""));
            }
        }
        if !error.is_logged() && commit.ok(true) {
            self.note_failure(server, &error, None);
        }
        error.logged()
    }

    /// Every call of a server's tool: connects on demand, sends it with the retry rules of `send`, and turns a failure
    /// into a [`CallError`] that is logged, stored and put on the span. A success sets the server's last-ok time and
    /// resets its failures.
    // One argument per thing the JS call is given; a struct would only rename them.
    #[allow(clippy::too_many_arguments)]
    pub async fn call(
        &self,
        server: &Server,
        tool: &Value,
        args: &Value,
        turn: Option<&str>,
        alive: &Alive,
        commit: &Commit,
        tracking: Option<&Arc<dyn Tracking>>,
    ) -> Result<Value, Fault> {
        let name = js::string(tool.at("name"));
        let start = now_ms();
        let clock = std::time::Instant::now();
        let finish = |ok: bool, error: Option<&str>, used: Option<&Arc<Upstream>>| {
            self.spans.record(Span {
                turn,
                server: &server.name,
                tool: &name,
                start: Some(start),
                client_ms: clock.elapsed().as_secs_f64() * 1000.0,
                server_ms: used.and_then(|up| up.server_time(&name)),
                ok,
                error,
            });
        };
        let result = self.send(server, tool, args, alive, commit, tracking).await;
        let used = self.core.lock().upstreams.get(&server.id).cloned();
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                let code = if let Fault::Call(call) = &error { call.code.clone() } else { "failed".to_owned() };
                finish(false, Some(&code), used.as_ref());
                return Err(self.call_failed(server, tool, error, commit).await);
            }
        };
        alive()?;
        // The server answered that it doesn't know the tool: its list is refreshed and the call fails as a tool it dropped.
        if unknown_tool_result(&result, &name) {
            finish(false, Some("mcp_tool_missing"), used.as_ref());
            let ident = self.identity(server);
            let message = call_error_message(
                "mcp_tool_missing",
                &Named { id: &server.id, name: &server.name },
                &Said { tool: &name, composio: ident.id == "composio", ..Said::default() },
            );
            let missing = Fault::Call(CallError::new("mcp_tool_missing", &server.name, message, "the server says it has no such tool", false));
            return Err(self.call_failed(server, tool, missing, commit).await);
        }
        finish(!result.yes("isError"), None, used.as_ref());
        if commit.ok(true) {
            let ident = self.identity(server);
            self.catalog.ok(&ident.id, &ident.key, now_ms());
            self.core.lock().connect_failures.remove(&ident.id);
        }
        Ok(result)
    }

    /// A connection for Settings' Test, owned like any other: removing the server or stopping Botkins closes it.
    pub fn test_connection(&self, server: &Server) -> Result<Arc<Upstream>, Fault> {
        if self.is_closing() {
            return Err(stopping(server));
        }
        let made = self.upstream_for(server);
        self.core.lock().tests.push((made.clone(), server.id.clone()));
        Ok(made)
    }

    /// Lets go of a test connection.
    pub fn release_test(&self, upstream: &Arc<Upstream>) {
        self.core.lock().tests.retain(|(held, _)| !Arc::ptr_eq(held, upstream));
        self.retire(upstream);
    }

    /// Closes Settings' Test connections: all, or one server's.
    pub fn close_tests(&self, only: Option<&dyn Fn(&str) -> bool>) {
        let gone: Vec<Arc<Upstream>> = {
            let mut core = self.core.lock();
            let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut core.tests).into_iter().partition(|(_, id)| only.is_none_or(|fits| fits(id)));
            core.tests = kept;
            gone.into_iter().map(|(up, _)| up).collect()
        };
        for up in gone {
            self.retire(&up);
        }
    }

    // ── state of servers ────────────────────────────────────────────────────────────────────────

    /// A server was removed from the list: its rows and state go.
    pub fn forget(&self, server: &Server) {
        self.catalog_generation.fetch_add(1, Ordering::AcqRel);
        let ident = self.identity(server);
        let ids: Vec<String> = if ident.id == server.id { vec![ident.id.clone()] } else { vec![ident.id.clone(), server.id.clone()] };
        let held = {
            let mut core = self.core.lock();
            core.handed_tokens.remove(&server.id);
            for id in &ids {
                *core.generations.entry(id.clone()).or_insert(0) += 1;
                core.connect_failures.remove(id);
            }
            core.listing.retain(|slot, _| !ids.iter().any(|id| slot.starts_with(&format!("{id} "))));
            core.relisting.retain(|slot, _| !ids.iter().any(|id| slot.starts_with(&format!("{id} "))));
            core.upstreams.remove(&server.id)
        };
        for id in &ids {
            self.catalog.remove(id);
        }
        if let Some(held) = held {
            self.retire(&held);
        }
        let id = server.id.clone();
        self.close_tests(Some(&move |tested: &str| tested == id));
    }

    /// A plugin's servers: their guards fail, their lists in flight go, their connections close.
    pub fn drop_plugin(&self, plugin: &str) {
        self.catalog_generation.fetch_add(1, Ordering::AcqRel);
        let prefix = format!("plugin-mcp:{plugin}:");
        let gone: Vec<Arc<Upstream>> = {
            let mut core = self.core.lock();
            *core.generations.entry(format!("plugin:{plugin}")).or_insert(0) += 1;
            core.listing.retain(|slot, _| !slot.starts_with(&prefix));
            core.relisting.retain(|slot, _| !slot.starts_with(&prefix));
            core.connect_failures.retain(|id, _| !id.starts_with(&prefix));
            let ids: Vec<String> = core.upstreams.keys().filter(|id| id.starts_with(&prefix)).cloned().collect();
            ids.into_iter().filter_map(|id| core.upstreams.remove(&id)).collect()
        };
        for up in &gone {
            self.retire(up);
        }
        self.close_tests(Some(&|id: &str| id.starts_with(&prefix)));
    }

    /// A plugin was uninstalled: the rows of all its servers go.
    pub fn forget_plugin(&self, plugin: &str) {
        self.drop_plugin(plugin);
        self.catalog.remove_prefix(&format!("plugin-mcp:{plugin}:"));
    }

    /// A sign-in changed: every connection and every list in flight was made with the old one, so they go, and calls
    /// that started before it stop (commit guards compare this generation). The catalog's rows stay visible.
    pub fn auth_changed(&self, plugin: Option<&str>) {
        self.catalog_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(plugin) = plugin {
            return self.drop_plugin(plugin);
        }
        let gone: Vec<Arc<Upstream>> = {
            let mut core = self.core.lock();
            core.auth_generation += 1;
            core.listing.clear();
            core.relisting.clear();
            core.connect_failures.clear();
            core.upstreams.drain().map(|(_, up)| up).collect()
        };
        for up in &gone {
            self.retire(up);
        }
        self.close_tests(None);
    }

    /// Rows of integration servers that no longer exist (removed while an older version ran) go at start.
    pub fn prune(&self) {
        let live: Vec<String> = self.integrations.servers().iter().map(|server| self.identity(&Server::stored(server)).id).collect();
        for id in self.catalog.ids() {
            if !id.starts_with("plugin-mcp:") && !live.contains(&id) {
                self.catalog.remove(&id);
            }
        }
    }

    /// A server's tools from the catalog (its last good list, connected or not), or nothing when it was never listed.
    pub fn known_tools(&self, server: &Server) -> Option<Vec<Value>> {
        (!server.id.is_empty()).then(|| self.catalog.tools_for(&self.identity(server).id)).flatten()
    }

    // ── the sweep ───────────────────────────────────────────────────────────────────────────────

    /// Starts the one timer that closes connections nobody has used for `IDLE_MS`, when it isn't running. It sleeps
    /// until the soonest time something could be idle, and ends when no connection is open.
    fn ensure_sweep(&self) {
        {
            let mut core = self.core.lock();
            if core.sweeping {
                return;
            }
            core.sweeping = true;
        }
        let hub = self.strong();
        tokio::spawn(async move {
            loop {
                let wait = {
                    let core = hub.core.lock();
                    let soonest = core.upstreams.values().filter(|up| up.link().is_some()).map(|up| up.used() + IDLE_MS).min();
                    // One that is kept past its time (a task runs on it) is looked at again with the slow round.
                    soonest.map(|at| if at <= now_ms() { SWEEP_MS } else { ((at - now_ms()).max(1000) as u64).min(SWEEP_MS) })
                };
                let Some(wait) = wait else {
                    let mut core = hub.core.lock();
                    // A connection opened while the decision was made keeps the timer.
                    if core.upstreams.values().any(|up| up.link().is_some()) {
                        continue;
                    }
                    core.sweeping = false;
                    return;
                };
                tokio::select! {
                    () = hub.ws.closing().cancelled() => { hub.core.lock().sweeping = false; return }
                    () = hub.stopped.cancelled() => { hub.core.lock().sweeping = false; return }
                    () = tokio::time::sleep(Duration::from_millis(wait)) => {}
                }
                hub.sweep(now_ms());
            }
        });
    }

    /// A connection nobody used for `IDLE_MS` is closed (its program stopped, its HTTP session ended), and only the
    /// connection: its Upstream stays, cold, and the next call connects again. A server that is gone, off or has other
    /// settings is retired.
    pub fn sweep(&self, now: i64) {
        let tasks = self.tasks.get().and_then(Weak::upgrade);
        let busy = tasks.map(|tasks| {
            tasks.recheck();
            tasks.busy_servers()
        });
        let servers: HashMap<String, Value> =
            self.integrations.servers().into_iter().filter_map(|server| server.text("id").map(str::to_owned).map(|id| (id, server))).collect();
        let mut retire: Vec<(String, Arc<Upstream>)> = Vec::new();
        let mut idle: Vec<Arc<Upstream>> = Vec::new();
        {
            let core = self.core.lock();
            for (id, up) in &core.upstreams {
                let plugin = id.starts_with("plugin-mcp:");
                let gone = if plugin {
                    plugin_of(id).is_some_and(|plugin| !self.hooks.plugin_present(&plugin))
                } else {
                    servers.get(id).is_none_or(|server| !server.yes("enabled") || up.key != server_key(server))
                };
                if gone {
                    retire.push((id.clone(), up.clone()));
                } else if now - up.used() > IDLE_MS && up.busy() == 0 && up.link().is_some() && !busy.as_ref().is_some_and(|busy| busy.contains(id)) {
                    idle.push(up.clone());
                }
            }
        }
        for (id, up) in retire {
            {
                let mut core = self.core.lock();
                if core.upstreams.get(&id).is_some_and(|held| Arc::ptr_eq(held, &up)) {
                    core.upstreams.remove(&id);
                }
            }
            self.retire(&up);
        }
        for up in idle {
            if let Some(link) = up.link() {
                let task = tokio::spawn(async move { up.disconnect(&link, true).await });
                let mut core = self.core.lock();
                core.pending.retain(|task| !task.is_finished());
                core.pending.push(task);
            }
        }
    }

    /// Stops for good: no new connection or list starts after this, lists in flight write nothing when they end, and
    /// every connection closes. Settles once they have, or after 5 s at most.
    pub async fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.stopped.cancel();
        self.spans.flush();
        let gone: Vec<Arc<Upstream>> = {
            let mut core = self.core.lock();
            core.listing.clear();
            core.relisting.clear();
            core.upstreams.drain().map(|(_, up)| up).collect()
        };
        for up in &gone {
            self.retire(up);
        }
        self.close_tests(None);
        self.idle(Duration::from_secs(5)).await;
    }

    /// Closes every connection, as the idle sweep would; the catalog and later calls are untouched.
    pub fn disconnect(&self) {
        self.catalog_generation.fetch_add(1, Ordering::AcqRel);
        let gone: Vec<Arc<Upstream>> = self.core.lock().upstreams.drain().map(|(_, up)| up).collect();
        for up in &gone {
            self.retire(up);
        }
    }

    /// Settles when the connections let go of have closed, or after `ms` at most.
    pub async fn idle(&self, ms: Duration) {
        let tasks: Vec<JoinHandle<()>> = std::mem::take(&mut self.core.lock().pending);
        let _ = tokio::time::timeout(ms, async {
            for task in tasks {
                let _ = task.await;
            }
        })
        .await;
    }

    // ── discovery and the turn's servers ────────────────────────────────────────────────────────

    /// Whether Botkins should own a server's calls: managed apps, views or durable tasks.
    pub fn wanted(&self, server: &Server) -> bool {
        if self.hooks.wanted(&server.row) {
            return true;
        }
        let core = self.core.lock();
        core.known.get(&server.id).is_some_and(|known| known.key == server_key(server.settings()) && (known.views || known.tasks))
    }

    fn remember(&self, server: &Server, views: bool, key: String, tasks: bool) {
        if self.is_closing() {
            return;
        }
        let snapshot = {
            let mut core = self.core.lock();
            core.known.insert(server.id.clone(), Known { key, views, tasks });
            Value::Object(core.known.iter().map(|(id, known)| (id.clone(), json!({"key": known.key, "views": known.views, "tasks": known.tasks}))).collect())
        };
        // Discovery runs again on the next start when this can't be written.
        let _ = std::fs::create_dir_all(self.ws.dir()).and_then(|()| std::fs::write(&self.file, js::stringify(&snapshot)));
    }

    /// Looks at a server's tools in the background, once per settings, and keeps whether it has views.
    pub fn discover(&self, server: &Server) {
        if self.is_closing() {
            return;
        }
        let settings = server_key(server.settings());
        let key = format!("{} {}", server.id, settings);
        {
            let core = self.core.lock();
            if core.known.get(&server.id).is_some_and(|known| known.key == settings) || core.looking.contains_key(&key) {
                return;
            }
        }
        if self.backing_off(server) {
            return;
        }
        // Taken before it connects: what it finds is kept only for the settings (and sign-in) it looked with.
        let commit = self.commit_guard(server, false);
        let (hub, server, slot) = (self.strong(), server.clone(), key.clone());
        let task = tokio::spawn(async move {
            let found = async {
                let upstream = hub.upstream(&server)?;
                let tools = hub.fetch_list(&server, Some(upstream.clone()), false).await.inspect_err(|_| hub.drop_upstream(&server, &upstream))?;
                Ok::<_, Fault>((upstream, tools))
            }
            .await;
            match found {
                Ok((upstream, tools)) => {
                    let views = tools.iter().any(|tool| view_of(tool).is_some());
                    if !commit.ok(true) {
                        return;
                    }
                    let tasks = upstream.link().is_some_and(|link| link.accepts_tasks());
                    hub.remember(&server, views, settings, tasks);
                    if !views && !tasks && !upstream.used_for_reads.load(Ordering::SeqCst) {
                        hub.drop_upstream(&server, &upstream);
                    }
                }
                Err(_) => {
                    // A server that can't be reached is looked at again a while later, not at every turn.
                }
            }
            hub.core.lock().looking.remove(&slot);
        });
        self.core.lock().looking.insert(key, task);
    }

    fn drop_upstream(&self, server: &Server, upstream: &Arc<Upstream>) {
        {
            let mut core = self.core.lock();
            if core.upstreams.get(&server.id).is_some_and(|held| Arc::ptr_eq(held, upstream)) {
                core.upstreams.remove(&server.id);
            }
        }
        self.retire(upstream);
    }

    /// The servers Botkins runs for this bot's turn instead of the harness: name → (server, tools). With `route_all`
    /// (deferred tool loading), every allowed server is routed through Botkins. The tools come from the catalog, never
    /// from a connection: a cold or idle-closed server is served at once. Only a server with no rows yet (first
    /// contact) is waited on, for at most `first_list_ms`.
    pub async fn prepare(&self, bot: &str, how: Prepare<'_>) -> indexmap::IndexMap<String, (Server, Arc<Vec<Value>>)> {
        let off: Vec<String> = self
            .ws
            .read()
            .bot(bot)
            .and_then(|bot| bot.extra.get("mcpOff").cloned())
            .map(|list| list.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        let own: Vec<Value> = if how.stored { self.integrations.servers_of(how.person) } else { Vec::new() };
        let mut candidates: Vec<Server> =
            own.iter().filter(|server| server.yes("enabled") && !off.iter().any(|id| server.text("id") == Some(id.as_str()))).map(Server::stored).collect();
        let mut names: Vec<String> = candidates.iter().map(|server| server.name.clone()).collect();
        for mut extra in how.extra.iter().cloned() {
            if extra.name.is_empty() || names.contains(&extra.name) {
                continue;
            }
            names.push(extra.name.clone());
            // A plugin's server carries the token taken with its config; one built without it takes it now.
            if extra.direct.is_some() && extra.token.is_none() {
                extra.token = Some(self.token(&extra));
            }
            candidates.push(extra);
        }
        let servers: Vec<Server> = candidates.into_iter().filter(|server| how.allow.is_none_or(|allow| allow(server))).collect();
        let mut routed: indexmap::IndexMap<String, (Server, Arc<Vec<Value>>)> = indexmap::IndexMap::new();
        let mut firsts: Vec<(Server, Slot, Commit)> = Vec::new();
        for server in servers {
            // A personal account's process and sign-in cannot be handed to a warm native MCP session: Botkins must own
            // the call so the live audience is checked immediately before I/O.
            let personal = server.direct.is_none() && server.row.text("person").is_some_and(|person| !person.is_empty());
            if !how.route_all && !personal && !how.must_route.is_some_and(|must| must(&server)) && !self.wanted(&server) {
                self.discover(&server);
                continue;
            }
            let ident = self.identity(&server);
            if let Some(stored) = self.catalog.tools_for(&ident.id) {
                routed.insert(server.name.clone(), (server.clone(), Arc::new(stored)));
                // Settings changed, or the list is over a day old: listed again in the background, never waited on.
                if self.catalog.stale(&ident.id, &ident.key) || self.catalog.old(&ident.id, now_ms()) {
                    self.background(&server);
                }
                continue;
            }
            if let Some(first) = self.first_list(&server) {
                let commit = self.commit_guard(&server, false);
                firsts.push((server, first, commit));
            }
        }
        if !firsts.is_empty() {
            let all = futures_util::future::join_all(firsts.iter().map(|(_, first, _)| first.clone()));
            let _ = tokio::time::timeout(Duration::from_millis(self.first_list_ms), all).await;
            for (server, first, commit) in firsts {
                if first.clone().now_or_never().is_none() {
                    // Still listing: it goes on in the background and fills the catalog for the next turn.
                    if commit.ok(true) {
                        let error = Fault::Plain(format!("no tool list within {}s of first contact", (self.first_list_ms as f64 / 1000.0).round()));
                        self.note_failure(&server, &error, Some("mcp_timeout"));
                    }
                    continue;
                }
                if let Some(list) = self.catalog.tools_for(&self.identity(&server).id) {
                    routed.insert(server.name.clone(), (server, Arc::new(list)));
                }
            }
        }
        routed
    }

    /// The first list of a server with no catalog rows, or nothing while it backs off after a failed or timed-out
    /// first list (it has no rows, so no tool is hidden). Settles to the tools, or an error (logged by `fetch_list`).
    pub fn first_list(&self, server: &Server) -> Option<Slot> {
        if self.is_closing() {
            return None;
        }
        let ident = self.identity(server);
        let state = self.catalog.state(&ident.id);
        let had_failed = state
            .as_ref()
            .is_some_and(|state| state.last_error_at.is_some_and(|at| at != 0) && state.fail_key.as_deref().unwrap_or(&state.server_key) == ident.key);
        if self.backing_off(server) {
            return None;
        }
        if had_failed {
            // The last attempt failed or never finished: it is dropped and a fresh connection tries.
            let stale = {
                let mut core = self.core.lock();
                core.listing.remove(&format!("{} {}", ident.id, ident.key));
                match core.upstreams.get(&server.id) {
                    Some(stale) if stale.list().is_none() => core.upstreams.remove(&server.id),
                    _ => None,
                }
            };
            if let Some(stale) = stale {
                self.retire(&stale);
            }
        }
        // A server whose plugin changed (or that was removed) while routing waited is left out of this turn, not the turn failed.
        let upstream = match self.upstream(server) {
            Ok(upstream) => upstream,
            Err(error) => {
                tracing::warn!("mcp: {} left out of this turn: {}", server.name, failure_of(&error, &|text| text.to_owned()).1);
                return None;
            }
        };
        upstream.used_for_reads.store(true, Ordering::SeqCst);
        let list = self.fetch_list(server, Some(upstream.clone()), false);
        let (hub, server) = (self.strong(), server.clone());
        Some(
            async move {
                match list.await {
                    Ok(tools) => {
                        if hub.core.lock().upstreams.get(&server.id).is_some_and(|held| Arc::ptr_eq(held, &upstream)) {
                            upstream.touch();
                        }
                        Ok(tools)
                    }
                    Err(error) => {
                        hub.drop_upstream(&server, &upstream);
                        Err(error)
                    }
                }
            }
            .boxed()
            .shared(),
        )
    }

    /// Lists, in the background, the servers Botkins runs whose catalog rows are missing, listed under other settings or
    /// over a day old: at launch. Only an optimization: a turn never depends on it.
    pub fn warm(&self, route_all: bool) {
        for row in self.integrations.servers() {
            if !row.yes("enabled") {
                continue;
            }
            let server = Server::stored(&row);
            if !route_all && !self.wanted(&server) {
                self.discover(&server);
                continue;
            }
            let ident = self.identity(&server);
            if !self.catalog.has(&ident.id) || self.catalog.stale(&ident.id, &ident.key) || self.catalog.old(&ident.id, now_ms()) {
                self.background(&server);
            }
        }
    }

    /// Each MCP server of the person, with why it would have no tools in a turn: `[{ name, family, reason }]`.
    /// A `tool_search` that names a server's family and finds none of its tools reports this. Reads memory only.
    pub fn search_status(&self, bot: &str, person: &str, may_use_mcp: bool) -> Vec<Value> {
        if !may_use_mcp {
            return Vec::new();
        }
        let off: Vec<String> = self
            .ws
            .read()
            .bot(bot)
            .and_then(|bot| bot.extra.get("mcpOff").cloned())
            .map(|list| list.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        self.integrations
            .servers_of(person)
            .iter()
            .map(|row| {
                let server = Server::stored(row);
                let ident = self.identity(&server);
                let policy_off = self.hooks.setting(&self.ws, bot, &server.name).as_deref() == Some("off");
                let tools = self.catalog.tools_for(&ident.id);
                let reason =
                    unavailable_reason(tools.as_deref(), self.catalog.state(&ident.id).as_ref(), row.yes("enabled"), off.contains(&server.id) || policy_off);
                json!({ "name": server.name, "family": ident.family, "reason": reason })
            })
            .collect()
    }

    /// Whether a server's tools may run in a background turn.
    pub fn allowed_in_background(&self, server: &Server) -> bool {
        is_mcp_server_allowed_in_background(&server.row)
    }

    /// Why a tool may not run for this bot now (a reason), or "" when it may. Asked before connecting and after every wait.
    pub fn blocked(&self, asked: &crate::hooks::Asked, background: bool, server: &Server, tool: &Value) -> String {
        let current = if server.direct.is_some() {
            if let Some(plugin) = server.plugin()
                && (!self.hooks.plugin_present(&plugin) || !self.hooks.plugin_on_for(&plugin, asked.bot))
            {
                return "is no longer on for this bot".to_owned();
            }
            if background && !self.allowed_in_background(server) {
                return "is denied for background sync".to_owned();
            }
            None
        } else {
            let Some(current) =
                self.integrations.servers().into_iter().find(|item| item.text("id") == Some(server.id.as_str())).filter(|current| current.yes("enabled"))
            else {
                return "is switched off".to_owned();
            };
            let person = self.hooks.account_person(asked.ws, asked.turn);
            if !self.integrations.usable_by(&server.id, &person) {
                return "isn't an account this chat uses".to_owned();
            }
            let off = self
                .ws
                .read()
                .bot(asked.bot)
                .and_then(|bot| bot.extra.get("mcpOff").cloned())
                .is_some_and(|list| list.as_array().into_iter().flatten().any(|id| id.as_str() == Some(server.id.as_str())));
            if off {
                return "is off for this bot".to_owned();
            }
            if background && !is_mcp_server_allowed_in_background(&current) {
                return "is denied for background sync".to_owned();
            }
            Some(current)
        };
        let _ = current;
        if self.hooks.setting(&self.ws, asked.bot, &server.name).as_deref() == Some("off") {
            return "is set to Off".to_owned();
        }
        self.hooks.blocked(asked, &server.row, tool)
    }

    /// The tool list of the connection that will run the call, and that connection: a cold connection lists first, and a
    /// change the server announced is waited for, all within `VERIFY_MS`.
    pub async fn verified_list(&self, server: &Server, tool: &str, alive: &Alive, commit: &Commit) -> Result<(Arc<Upstream>, Arc<Vec<Value>>), Fault> {
        let ident = self.identity(server);
        let slot = format!("{} {}", ident.id, ident.key);
        let started = now_ms();
        let mut deadline: Option<i64> = None;
        let seconds = || ((now_ms() - started) as f64 / 1000.0).round() as u64;
        let timed_out = |reason: &str| {
            let message =
                call_error_message("mcp_timeout", &Named { id: &server.id, name: &server.name }, &Said { tool, seconds: seconds(), ..Said::default() });
            Fault::Call(CallError::new("mcp_timeout", &server.name, message, reason, false))
        };
        loop {
            // Before anything connects (and again after each wait): still allowed, still configured as it was.
            alive()?;
            if !commit.ok(true) {
                return Err(Fault::Plain(format!("{} changed while this call waited, so {tool} wasn't run. Search for it again.", server.name)));
            }
            let upstream = self.connected(server, alive).await?;
            let deadline = *deadline.get_or_insert(now_ms() + VERIFY_MS as i64);
            let queued = self.core.lock().relisting.get(&slot).cloned();
            if queued.is_none()
                && let Some(list) = upstream.list()
            {
                return Ok((upstream, list));
            }
            let left = deadline - now_ms();
            if left <= 0 {
                return Err(timed_out(&format!("no tool list within {}s", VERIFY_MS / 1000)));
            }
            let waited = async {
                match queued {
                    Some(queued) => queued.await.ok_or_else(|| Fault::Plain(String::new())),
                    None => self.fetch_list(server, Some(upstream.clone()), false).await,
                }
            };
            let got = match tokio::time::timeout(Duration::from_millis(left as u64), waited).await {
                Err(_) => return Err(timed_out(&format!("no tool list within {}s", VERIFY_MS / 1000))),
                Ok(Ok(got)) => got,
                // The list failed (logged by fetch_list): the call fails with the list's reason.
                Ok(Err(error)) => {
                    if matches!(error, Fault::Call(_)) || !error.is_logged() {
                        return Err(error);
                    }
                    let scrub = self.scrub_for(Some(server));
                    let (code, reason) = failure_of(&error, &scrub);
                    let message = call_error_message(
                        &code,
                        &Named { id: &server.id, name: &server.name },
                        &Said { reason: &reason, tool, attempts: 1, seconds: seconds(), composio: ident.id == "composio", ..Said::default() },
                    );
                    let mut failure = CallError::new(&code, &server.name, message, &reason, code != "mcp_auth");
                    failure.logged = true;
                    return Err(Fault::Call(failure));
                }
            };
            // A list that ended with no change announced since, on the connection that will run the call.
            let current = self.core.lock().upstreams.get(&server.id).is_some_and(|held| Arc::ptr_eq(held, &upstream));
            let announced = self.core.lock().relisting.contains_key(&slot);
            if !announced && current && upstream.list().is_none_or(|held| Arc::ptr_eq(&held, &got)) {
                return Ok((upstream, got));
            }
        }
    }

    /// Whether the connection is the hub's current one for the server, and its list is `live`: nothing changed while the person was asked.
    pub fn is_current(&self, server: &Server, upstream: &Arc<Upstream>, live: &Arc<Vec<Value>>) -> bool {
        let ident = self.identity(server);
        let core = self.core.lock();
        !upstream.closed()
            && core.upstreams.get(&server.id).is_some_and(|held| Arc::ptr_eq(held, upstream))
            && upstream.list().is_some_and(|list| Arc::ptr_eq(&list, live))
            && !core.relisting.contains_key(&format!("{} {}", ident.id, ident.key))
    }

    /// The connection the hub holds for a server, if there is one.
    pub fn held(&self, server: &Server) -> Option<Arc<Upstream>> {
        self.core.lock().upstreams.get(&server.id).cloned()
    }
}

/// How `prepare` picks servers.
#[derive(Default)]
pub struct Prepare<'a> {
    pub route_all: bool,
    pub allow: Option<&'a (dyn Fn(&Server) -> bool + Send + Sync)>,
    pub must_route: Option<&'a (dyn Fn(&Server) -> bool + Send + Sync)>,
    pub extra: Vec<Server>,
    pub person: &'a str,
    pub stored: bool,
}

impl<'a> Prepare<'a> {
    pub fn new(person: &'a str) -> Self {
        Self { person, stored: true, ..Self::default() }
    }
}

/// Whether the server proved it made no task of a call that failed (`rejectedBeforeTask`).
fn rejected_before_task(error: &Fault) -> bool {
    let Fault::Client(error) = error else { return false };
    if let Some(drop) = error.drop {
        return matches!(drop, crate::client::Drop::Unsent | crate::client::Drop::Refused);
    }
    if error.status.is_some_and(|status| [400, 401, 403, 405, 413, 415, 422, 429].contains(&status)) {
        return true;
    }
    let said = error.message.to_lowercase();
    if said.contains("output schema") || said.contains("validate structured content") {
        return false;
    }
    error.rpc_code.is_some_and(|code| [-32700, -32600, -32601, -32602, -32021, -32022, -32042, 401, 403].contains(&code))
}

impl Linked for Hub {
    fn changed(&self) {
        // A server that is off or has other settings is retired at once, not at the next idle check.
        self.sweep(now_ms());
    }

    fn release_sessions(&self) {
        self.auth_changed(None);
    }

    fn forget(&self, server: &Value) {
        Hub::forget(self, &Server::stored(server));
    }
}

fn bearer_of(value: &str) -> Option<&str> {
    let trimmed = js::trim(value);
    let (scheme, rest) = trimmed.split_once(|c: char| c.is_whitespace())?;
    let rest = js::trim(rest);
    (["bearer", "basic", "token"].contains(&scheme.to_lowercase().as_str()) && !rest.is_empty() && !rest.contains(char::is_whitespace)).then_some(rest)
}

fn read_known(path: &Path) -> HashMap<String, Known> {
    let Ok(text) = std::fs::read_to_string(path) else { return HashMap::new() };
    let Ok(value) = serde_json::from_str::<Value>(&text) else { return HashMap::new() };
    value
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, entry)| (id.clone(), Known { key: js::string(entry.at("key")), views: entry.yes("views"), tasks: entry.yes("tasks") }))
        .collect()
}

/// Cuts a tool's description for the model: 2000 characters.
pub fn describe(tool: &Value, server: &str) -> String {
    let text = [tool.text("description"), tool.text("title"), tool.text("name")].into_iter().flatten().find(|text| !text.is_empty()).unwrap_or("");
    format!("{} ({server})", clip(text, 2000))
}
