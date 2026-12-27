//! Session management for the native Rust loop and external agent providers.
//! Native turns share the gateway client and build a fresh tool catalog per turn.
//! An explicitly injected engine fixture supports the older compatibility tests.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_ipc::BoxFuture;
use bk_proto::session::{Settings, ToolAnswer};
use serde_json::{Map, Value, json};
use tokio::{
    sync::watch,
    time::{Instant, sleep, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::{
    api::{self, ApiError, EngineApi, segment},
    bridge::{Bridge, BridgeCall, ToolHandler},
    config::{self, EngineDirs},
    failure::{Failure, Outcome},
    gateway::{Address, Connection, GatewayPort},
    install::EngineInstall,
    process::EngineProcess,
    records::SessionStore,
    registry::Registries,
    scrub::Scrubber,
    session::Session,
    stream::{EVENT_BYTES, EventCutter, Frame},
    wording::BRAND,
    workspace::Workspace,
};

/// How long the engine may take to load a model just written to its config.
const RELOAD: Duration = Duration::from_secs(10);
/// How long connecting a tool server may take: longer than the engine's own limit for one.
const CONNECT: Duration = Duration::from_secs(45);
/// How often the event stream is tried again before the waiting turns are told.
const STREAM_TRIES: u32 = 5;
/// How many sessions are kept warm between their turns.
pub const MAX_WARM: usize = 8;

/// Where the engine comes from: a program that is started, or one that is already there.
#[async_trait::async_trait]
pub trait Launcher: Send + Sync + 'static {
    async fn launch(&self, dirs: &EngineDirs) -> Outcome<EngineProcess>;
}

/// What a host is made of: the folders, the workspace, the gateway and the engine's source.
pub struct Options {
    /// Run gateway turns inside the Rust harness. In this mode no path may launch or download an engine.
    pub rust_loop: bool,
    /// `<data>/botkins-harness`.
    pub data_dir: PathBuf,
    pub workspace: Arc<dyn Workspace>,
    pub gateway: Arc<dyn GatewayPort>,
    pub install: Option<EngineInstall>,
    /// Starts the engine another way than as the pinned program.
    pub launcher: Option<Arc<dyn Launcher>>,
    /// How long a session stays warm: `(warm cache, no warm cache)`. One hour and fifteen minutes.
    pub warm_for: (Duration, Duration),
    /// How long the engine stays up with nothing open.
    pub idle: Duration,
    /// Where the gateway tells a billing notice: bound to the workspace when the host starts.
    pub billing: crate::workspace::Billing,
    /// The ledger of commands, when the workspace has one: the engine's shell takes a lease for each
    /// command it runs, and a session carries the token that ties its commands to it.
    pub compute: Option<Arc<bk_compute::Compute>>,
    /// True where the engine keeps its own shell, so a command is admitted by the tool's ask and ended by
    /// its receipt, with no process ownership implied. Windows only; a test may turn it on.
    pub native_admission: bool,
    /// The agents that run a conversation themselves.
    pub agents: crate::agents::Agents,
}

impl Options {
    /// The usual limits.
    pub fn new(data_dir: PathBuf, workspace: Arc<dyn Workspace>, gateway: Arc<dyn GatewayPort>, install: EngineInstall) -> Self {
        Self { install: Some(install), rust_loop: false, ..Self::native(data_dir, workspace, gateway) }
    }

    /// Production gateway sessions have no installer or external runtime.
    pub fn native(data_dir: PathBuf, workspace: Arc<dyn Workspace>, gateway: Arc<dyn GatewayPort>) -> Self {
        Self {
            data_dir,
            workspace,
            gateway,
            install: None,
            rust_loop: true,
            launcher: None,
            warm_for: (Duration::from_secs(3600), Duration::from_secs(15 * 60)),
            idle: Duration::from_secs(15 * 60),
            billing: crate::workspace::Billing::default(),
            compute: None,
            native_admission: cfg!(windows),
            agents: crate::agents::Agents::default(),
        }
    }
}

/// One run of the engine.
pub struct Server {
    process: EngineProcess,
    pub api: Arc<EngineApi>,
    pub generation: u64,
    /// The tool servers it was given, by folder and name.
    tools: Mutex<HashMap<(String, String), Value>>,
    stream: Mutex<Option<Follow>>,
    /// Coalesce project creation with focus without retaining a list of visited folders.
    last_folder: Mutex<Option<(String, Instant)>>,
    /// The commands that calls left running, by session and call. They can outlive the turn and its session.
    left: Mutex<HashMap<(String, String), Left>>,
}

/// A command of the engine's shell, and the folder it is asked for with.
#[derive(Clone)]
struct Left {
    shell: String,
    folder: String,
}

impl Server {
    /// The tool servers in a folder, by name.
    pub fn servers_in(&self, folder: &str) -> Vec<String> {
        lock(&self.tools).keys().filter(|(place, _)| place == folder).map(|(_, name)| name.clone()).collect()
    }

    pub fn pid(&self) -> Option<u32> {
        self.process.pid
    }
}

struct Follow {
    state: watch::Receiver<Stream>,
    stop: CancellationToken,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stream {
    Connecting,
    Connected,
    Lost,
}

#[derive(Default)]
struct Written {
    connections: BTreeMap<String, Connection>,
    text: Option<String>,
}

/// A launch hint, replaced by the first real session's settings.
#[derive(Clone, Copy)]
struct Initial<'a> {
    connections: &'a [Connection],
    compaction: Option<&'a Value>,
}

struct Activity {
    busy: usize,
    since: Instant,
}

/// Keeps the engine up while something is being done with it.
pub struct Busy(Arc<Host>);

impl Drop for Busy {
    fn drop(&mut self) {
        let mut activity = lock(&self.0.activity);
        activity.busy = activity.busy.saturating_sub(1);
        activity.since = Instant::now();
    }
}

/// The harness: the engine, the gateway's address, the bridge and every session.
pub struct Host {
    pub(crate) native_shells: crate::session::jobs::Jobs,
    pub(crate) rust_loop: Option<reqwest::Client>,
    pub workspace: Arc<dyn Workspace>,
    pub gateway: Arc<dyn GatewayPort>,
    pub registries: Arc<Registries>,
    pub bridge: Arc<Bridge>,
    /// The agents that run a conversation themselves, and their sessions.
    pub agents: crate::agents::Agents,
    pub store: SessionStore,
    pub dirs: EngineDirs,
    data_dir: PathBuf,
    install: Option<EngineInstall>,
    launcher: Option<Arc<dyn Launcher>>,
    options_warm: (Duration, Duration),
    idle: Duration,
    server: tokio::sync::Mutex<Option<Arc<Server>>>,
    running: Mutex<Option<Arc<Server>>>,
    config: tokio::sync::Mutex<Written>,
    settings: Mutex<Settings>,
    secrets: Mutex<Vec<String>>,
    secrets_version: AtomicU64,
    /// Every session of the harness by Botkins' id: open, or parked warm.
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// The sessions by the engine's own id, and a helper's parent by its id.
    attached: Mutex<HashMap<String, Arc<Session>>>,
    children: Mutex<HashMap<String, String>>,
    /// Engine sessions whose last turn was given up on before the engine said it had ended.
    unsettled: Mutex<HashSet<String>>,
    /// What each open chat has set for its compaction, the newest last.
    compactions: Mutex<Map<String, Value>>,
    activity: Mutex<Activity>,
    generations: AtomicU64,
    owners: AtomicU64,
    resyncing: AtomicBool,
    stopping: CancellationToken,
    /// True once the gateway was given the registries. The lock makes that one start, however many ask at once.
    starting_gateway: tokio::sync::Mutex<bool>,
    /// The relay that gives the engine a current token for servers whose sign-in renews.
    pub(crate) sign_in: crate::mcp_relay::SignIn,
    installing: AtomicBool,
    compute: Option<Arc<bk_compute::Compute>>,
    native_admission: bool,
    /// Replies to computer use's requests to the plans.
    pub(crate) inferences: crate::inference::Inferences,
}

/// Hands a tool call on the bridge to its session.
struct BridgeCalls(OnceLock<Weak<Host>>);

impl ToolHandler for BridgeCalls {
    fn call(&self, call: BridgeCall, cancel: CancellationToken) -> BoxFuture<ToolAnswer> {
        let host = self.0.get().and_then(Weak::upgrade);
        Box::pin(async move {
            let Some(host) = host else { return gone() };
            if let Some(session) = host.session_of_bridge(&call.endpoint) {
                return session.bridge_call(call, cancel).await;
            }
            match host.agents.of_bridge(&call.endpoint) {
                Some(session) => session.bridge_call(call, cancel).await,
                None => gone(),
            }
        })
    }
}

fn gone() -> ToolAnswer {
    ToolAnswer { content: vec![json!({"type": "text", "text": crate::bridge::GONE})], is_error: true }
}

impl Host {
    /// Starts the bridge and prepares the folders. The engine itself starts with the first turn.
    pub async fn new(options: Options) -> Outcome<Arc<Self>> {
        let base = config::engine_data_dir(&options.data_dir);
        let dirs = EngineDirs::new(&base);
        if !options.rust_loop {
            dirs.ensure().map_err(|error| Failure::new(format!("{BRAND} couldn't prepare its folders: {error}")))?;
        }
        options.billing.bind(options.workspace.clone());
        let calls = Arc::new(BridgeCalls(OnceLock::new()));
        let bridge = Bridge::start(calls.clone()).await.map_err(|error| Failure::new(format!("{BRAND} couldn't open its tool bridge: {error}")))?;
        let rust_loop = options
            .rust_loop
            .then(|| {
                // Only our own gateway may receive the per-run authorization header.
                reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|_| Failure::new("Could not prepare the local model connection."))
            })
            .transpose()?;
        let host = Arc::new(Self {
            rust_loop,
            workspace: options.workspace,
            gateway: options.gateway,
            registries: Arc::new(Registries::default()),
            bridge: Arc::new(bridge),
            agents: options.agents,
            store: SessionStore::open(Some(base.join("sessions.json"))),
            dirs,
            data_dir: options.data_dir,
            install: options.install,
            launcher: options.launcher,
            options_warm: options.warm_for,
            idle: options.idle,
            server: tokio::sync::Mutex::new(None),
            running: Mutex::new(None),
            config: tokio::sync::Mutex::new(Written::default()),
            settings: Mutex::new(Settings::default()),
            secrets: Mutex::new(Vec::new()),
            secrets_version: AtomicU64::new(0),
            native_shells: Default::default(),
            sessions: Mutex::new(HashMap::new()),
            attached: Mutex::new(HashMap::new()),
            children: Mutex::new(HashMap::new()),
            unsettled: Mutex::new(HashSet::new()),
            compactions: Mutex::new(Map::new()),
            activity: Mutex::new(Activity { busy: 0, since: Instant::now() }),
            generations: AtomicU64::new(0),
            owners: AtomicU64::new(0),
            resyncing: AtomicBool::new(false),
            stopping: CancellationToken::new(),
            inferences: Default::default(),
            starting_gateway: tokio::sync::Mutex::new(false),
            sign_in: crate::mcp_relay::SignIn::default(),
            installing: AtomicBool::new(false),
            native_admission: options.compute.is_some() && options.native_admission,
            compute: options.compute,
        });
        let _ = calls.0.set(Arc::downgrade(&host));
        Ok(host)
    }

    /// The ledger of commands, when the workspace has one.
    pub fn compute(&self) -> Option<&Arc<bk_compute::Compute>> {
        self.compute.as_ref()
    }

    /// Whether the engine's own shell is admitted through the ask for a shell command (`nativeAdmission`).
    pub fn native_admission(&self) -> bool {
        self.native_admission
    }

    pub fn busy(self: &Arc<Self>) -> Busy {
        lock(&self.activity).busy += 1;
        Busy(self.clone())
    }

    /// A number no other session of this run has: an entry in a registry names its owner by it.
    pub fn next_owner(&self) -> u64 {
        self.owners.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn settings(&self) -> Settings {
        lock(&self.settings).clone()
    }

    /// New settings. True when the cache warming changed, which the engine's config holds.
    pub async fn set_settings(self: &Arc<Self>, settings: Settings) {
        if self.note_settings(settings) {
            let _ = self.write_config(None).await;
        }
    }

    /// Takes the settings at once. True when a running engine has to read them from its config.
    pub(crate) fn note_settings(&self, settings: Settings) -> bool {
        let mut held = lock(&self.settings);
        let changed = held.cache_warming != settings.cache_warming;
        *held = settings;
        drop(held);
        changed && self.running().is_some()
    }

    /// Texts that must never come out of a session.
    pub fn set_secrets(&self, texts: Vec<String>) {
        *lock(&self.secrets) = texts;
        self.secrets_version.fetch_add(1, Ordering::SeqCst);
    }

    pub fn secrets_version(&self) -> u64 {
        self.secrets_version.load(Ordering::SeqCst)
    }

    /// Every secret the host knows: the workspace's, the gateway's and the bridge's.
    pub fn secrets(&self) -> Vec<String> {
        let mut all = lock(&self.secrets).clone();
        all.extend(self.run_secrets());
        all
    }

    /// The keys made for this run: the gateway's and the bridge's.
    pub fn run_secrets(&self) -> Vec<String> {
        let mut all: Vec<String> = self.gateway.address().into_iter().map(|address| address.secret).collect();
        all.extend(self.bridge.secrets());
        all
    }

    pub fn scrubber(&self, own: &[String]) -> Scrubber {
        let mut all = self.secrets();
        all.extend(own.iter().cloned());
        Scrubber::new(&all)
    }

    pub fn warm_for(&self, warm_cache: bool) -> Duration {
        if warm_cache { self.options_warm.0 } else { self.options_warm.1 }
    }

    // ── The engine ──────────────────────────────────────────────────────────────────────────────

    /// What the harness is: whether a turn could start now without a download.
    pub async fn status(&self) -> bk_proto::session::Status {
        let (busy, warm) = {
            let sessions = lock(&self.sessions);
            (
                sessions.values().filter(|session| session.is_working()).count() + self.agents.busy(),
                sessions.values().filter(|session| session.is_parked()).count(),
            )
        };
        let Some(install) = self.install.as_ref().filter(|_| self.rust_loop.is_none()) else {
            return bk_proto::session::Status { ready: true, version: Some("rust".into()), message: None, download: None, busy, warm };
        };
        let ready = install.available().await;
        let message = if self.installing.load(Ordering::SeqCst) {
            Some(format!("Installing {BRAND} engine…"))
        } else if ready || install.can_download() {
            None
        } else {
            install.locate().await.err().map(|failure| failure.message)
        };
        bk_proto::session::Status {
            ready: ready || install.can_download(),
            version: Some(crate::install::VERSION.to_owned()),
            message,
            download: None,
            busy,
            warm,
        }
    }

    /// The running engine, started if it isn't running.
    pub async fn server(self: &Arc<Self>) -> Outcome<Arc<Server>> {
        self.server_for(None).await
    }

    /// Supply the first session's models before launch. If another caller started the engine
    /// first, the session still checks for a changed config through ensure_model.
    pub(crate) async fn server_for(self: &Arc<Self>, first: Option<&[Connection]>) -> Outcome<Arc<Server>> {
        self.start(first.map(|connections| Initial { connections, compaction: None }), true)
            .await?
            .ok_or_else(|| Failure::new("The Botkins harness engine isn't installed yet."))
    }

    async fn start(self: &Arc<Self>, first: Option<Initial<'_>>, get: bool) -> Outcome<Option<Arc<Server>>> {
        if self.rust_loop.is_some() {
            return Err(Failure::new("This operation requires the OpenCode engine, which is disabled in native Rust mode."));
        }
        let install = self.install.as_ref().ok_or_else(|| Failure::new("No external engine configured."))?;
        let mut slot = self.server.lock().await;
        if let Some(server) = slot.as_ref().filter(|server| !server.process.has_exited()) {
            return Ok(Some(server.clone()));
        }
        let stopping = || Failure::new(format!("{BRAND} is stopping."));
        if self.is_stopping() {
            return Err(stopping());
        }
        // Probe under the launch lock so a focus event racing startup cannot run --version twice.
        let installed = if get {
            None
        } else {
            let found = tokio::select! {
                biased;
                () = self.stopping.cancelled() => return Err(stopping()),
                found = install.find_installed() => found,
            };
            let Some(found) = found else { return Ok(None) };
            Some(found.file)
        };
        let process = match &self.launcher {
            Some(launcher) => {
                self.configure(None, first).await?;
                launcher.launch(&self.dirs).await?
            }
            None => {
                // The first time it is downloaded, which can take minutes: who stops doesn't wait for that.
                let binary = match installed {
                    Some(file) => file,
                    None => tokio::select! {
                        biased;
                        () = self.stopping.cancelled() => return Err(stopping()),
                        found = self.locate_engine() => found?,
                    },
                };
                self.configure(None, first).await?;
                EngineProcess::start_with(&binary, &self.dirs, self.compute.as_ref()).await?
            }
        };
        let generation = self.generations.fetch_add(1, Ordering::SeqCst) + 1;
        let server = Arc::new(Server {
            api: process.api.clone(),
            process,
            generation,
            tools: Mutex::default(),
            stream: Mutex::default(),
            last_folder: Mutex::default(),
            left: Mutex::default(),
        });
        tracing::info!(pid = server.process.pid, generation, "the engine is running");
        *slot = Some(server.clone());
        *lock(&self.running) = Some(server.clone());
        lock(&self.activity).since = Instant::now();
        tokio::spawn(watch_server(Arc::downgrade(self), server.clone()));
        Ok(Some(server))
    }

    async fn locate_engine(self: &Arc<Self>) -> Outcome<PathBuf> {
        let install = self.install.as_ref().ok_or_else(|| Failure::new("No external engine configured."))?;
        // A probe starts a process. Use the verified result for this launch, never across restarts.
        if let Some(found) = install.find_installed().await {
            return Ok(found.file);
        }
        let installing = install.can_download();
        if installing {
            self.installing.store(true, Ordering::SeqCst);
            for session in self.working_sessions() {
                session.intent("Installing the Botkins harness engine…");
            }
        }
        let found = install.locate().await;
        if installing {
            self.installing.store(false, Ordering::SeqCst);
            self.workspace.changed("status");
        }
        found.map(|found| found.file)
    }

    /// The running engine, or `None`. Unlike [`server`](Self::server), it starts nothing.
    pub fn running(&self) -> Option<Arc<Server>> {
        lock(&self.running).clone().filter(|server| !server.process.has_exited())
    }

    // ── The engine's config ─────────────────────────────────────────────────────────────────────

    /// Where the gateway listens. The gateway is given the registries (result filters, trusted prompts, timings) once, on
    /// the first ask, however many ask at the same time and even if `plans.models` bound it earlier.
    pub(crate) async fn gateway_address(&self) -> Outcome<Address> {
        let mut attached = self.starting_gateway.lock().await;
        if *attached && let Some(address) = self.gateway.address() {
            return Ok(address);
        }
        let address = self.gateway.start(self.registries.clone()).await?;
        *attached = true;
        Ok(address)
    }

    /// Adds connections to what the engine is given (its models are the union of every open
    /// session's) and writes the config if it changed. True when it did.
    pub async fn write_config(&self, more: Option<&[Connection]>) -> Outcome<bool> {
        if self.rust_loop.is_some() {
            return Ok(false);
        }
        self.configure(more, None).await
    }

    async fn configure(&self, more: Option<&[Connection]>, initial: Option<Initial<'_>>) -> Outcome<bool> {
        let mut written = self.config.lock().await;
        for connection in more.into_iter().flatten() {
            match written.connections.get_mut(&connection.name) {
                Some(known) => {
                    for model in &connection.models {
                        match known.models.iter_mut().find(|have| have.id == model.id) {
                            // A list read later can say more.
                            Some(have) => have.max_prompt = have.max_prompt.or(model.max_prompt),
                            None => known.models.push(model.clone()),
                        }
                    }
                    if known.wire.is_none() {
                        known.wire = connection.wire;
                    }
                }
                None => {
                    written.connections.insert(connection.name.clone(), connection.clone());
                }
            }
        }
        let Address { base_url, secret } = self.gateway_address().await?;
        // A speculative startup catalog may be stale. Render it for this launch only. The
        // session's authoritative facts must win, even when the model has the same id.
        let mut list: Vec<Connection> = written.connections.values().cloned().collect();
        if let Some(initial) = initial {
            list.extend(initial.connections.iter().filter(|c| !written.connections.contains_key(&c.name)).cloned());
            list.sort_by(|a, b| a.name.cmp(&b.name));
        }
        let (providers, _) = config::engine_providers(&base_url, &secret, &list);
        let compaction = lock(&self.compactions).values().next_back().or_else(|| initial.and_then(|hint| hint.compaction)).map(config::engine_compaction);
        let text = serde_json::to_string_pretty(&config::engine_config(&providers, compaction.as_ref(), lock(&self.settings).cache_warming))
            .map_err(|error| Failure::new(error.to_string()))?;
        if written.text.as_deref() == Some(&text) {
            return Ok(false);
        }
        config::write_engine_config(&self.dirs, &text).map_err(|error| Failure::new(format!("{BRAND} couldn't write its settings: {error}")))?;
        written.text = Some(text);
        Ok(true)
    }

    pub fn set_compaction(&self, session: &str, compaction: Option<Value>) {
        let mut held = lock(&self.compactions);
        held.shift_remove(session);
        if let Some(compaction) = compaction.filter(Value::is_object) {
            held.insert(session.to_owned(), compaction);
        }
    }

    /// Makes sure the engine knows these connections and the model before a session names it. A
    /// running engine reads a changed config by itself, within a second.
    pub async fn ensure_model(&self, server: &Server, folder: &str, connections: &[Connection], connection: &str, model: &str) -> Outcome<()> {
        if !self.write_config(Some(connections)).await? {
            return Ok(());
        }
        let deadline = Instant::now() + RELOAD;
        while Instant::now() < deadline && !server.process.has_exited() {
            match server.api.get("/api/model", Some(folder), Duration::from_secs(5)).await {
                Ok(answer) => {
                    let listed = api::data(answer);
                    let known = listed.as_array().into_iter().flatten().any(|entry| {
                        let id = entry.get("modelID").or_else(|| entry.get("id")).and_then(Value::as_str);
                        entry.get("providerID").and_then(Value::as_str) == Some(connection) && id == Some(model)
                    });
                    if known {
                        return Ok(());
                    }
                }
                // An engine with no model list can't be asked.
                Err(error) if error.is_missing() => return Ok(()),
                Err(_) => {}
            }
            sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }

    // ── Sessions ────────────────────────────────────────────────────────────────────────────────

    pub fn session(&self, id: &str) -> Option<Arc<Session>> {
        lock(&self.sessions).get(id).cloned()
    }

    pub fn keep(&self, session: &Arc<Session>) {
        lock(&self.sessions).insert(session.id.clone(), session.clone());
    }

    /// Lets a session go from memory, if it is still the one that is kept.
    pub fn forget(&self, session: &Arc<Session>) {
        let mut sessions = lock(&self.sessions);
        if sessions.get(&session.id).is_some_and(|kept| Arc::ptr_eq(kept, session)) {
            sessions.remove(&session.id);
        }
    }

    pub fn all_sessions(&self) -> Vec<Arc<Session>> {
        lock(&self.sessions).values().cloned().collect()
    }

    fn working_sessions(&self) -> Vec<Arc<Session>> {
        self.all_sessions().into_iter().filter(|session| session.is_sending()).collect()
    }

    fn session_of_bridge(&self, bridge: &str) -> Option<Arc<Session>> {
        lock(&self.sessions).values().find(|session| session.bridge == bridge).cloned()
    }

    /// The engine's events for this engine session go to the session from now on.
    pub fn attach(&self, engine_id: &str, session: &Arc<Session>) {
        lock(&self.attached).insert(engine_id.to_owned(), session.clone());
    }

    pub fn detach(&self, engine_id: &str, owner: u64) {
        let mut attached = lock(&self.attached);
        if attached.get(engine_id).is_some_and(|session| session.owner == owner) {
            attached.remove(engine_id);
        }
        drop(attached);
        if self.registries.sessions.delete(engine_id, Some(owner)) {
            self.gateway.unregistered(engine_id);
        }
    }

    pub fn mark_unsettled(&self, engine_id: &str) {
        lock(&self.unsettled).insert(engine_id.to_owned());
    }

    /// Waits out a turn that was given up on earlier, so its last events are not taken for the next turn's.
    pub async fn settle(&self, server: &Server, engine_id: &str) {
        if lock(&self.unsettled).remove(engine_id) {
            let path = format!("/api/experimental/session/{}/wait", segment(engine_id));
            let _ = server.api.post(&path, None, None, Duration::from_secs(20)).await;
        }
    }

    // ── Tool servers ────────────────────────────────────────────────────────────────────────────

    /// Gives the engine a tool server in a folder, connected. Nothing is sent when it has the same one.
    pub async fn put_tools(&self, server: &Server, folder: &str, name: &str, config: Value, wait: Duration) -> Result<(), ApiError> {
        let key = (folder.to_owned(), name.to_owned());
        if lock(&server.tools).get(&key) == Some(&config) {
            return Ok(());
        }
        // Added switched off and connected by a call of its own, so the failure of one is its own.
        let mut added = config.clone();
        added["disabled"] = json!(true);
        let path = format!("/api/experimental/mcp/{}", segment(name));
        server.api.put(&path, &json!({"config": added}), Some(folder)).await?;
        server.api.post(&format!("{path}/connect"), None, Some(folder), wait.min(CONNECT)).await?;
        lock(&server.tools).insert(key, config);
        Ok(())
    }

    pub async fn remove_tools(&self, server: &Server, folder: &str, name: &str) {
        if lock(&server.tools).remove(&(folder.to_owned(), name.to_owned())).is_some() {
            let _ = server.api.delete(&format!("/api/experimental/mcp/{}", segment(name)), Some(folder)).await;
        }
    }

    // ── The event stream ────────────────────────────────────────────────────────────────────────

    /// Follows the engine's event stream, and returns once it is connected, so a turn's first
    /// events are not missed.
    pub async fn listen(self: &Arc<Self>, server: &Arc<Server>) -> Outcome<()> {
        let mut state = {
            let mut stream = lock(&server.stream);
            match stream.as_ref() {
                Some(follow) if *follow.state.borrow() != Stream::Lost => follow.state.clone(),
                _ => {
                    let (sender, state) = watch::channel(Stream::Connecting);
                    let stop = CancellationToken::new();
                    tokio::spawn(follow(Arc::downgrade(self), server.clone(), sender, stop.clone()));
                    *stream = Some(Follow { state: state.clone(), stop });
                    state
                }
            }
        };
        match state.wait_for(|state| *state != Stream::Connecting).await.map(|state| *state) {
            Ok(Stream::Connected) => Ok(()),
            _ => Err(Failure::new(lost_connection())),
        }
    }

    /// A session's turn is over: with no other turn running there is nothing to follow.
    pub fn turn_ended(&self) {
        if let Some(server) = self.running() {
            let mut stream = lock(&server.stream);
            if !self.all_sessions().iter().any(|session| session.is_sending())
                && let Some(follow) = stream.take()
            {
                follow.stop.cancel();
            }
        }
    }

    // ── Commands in the background ──────────────────────────────────────────────────────────────

    /// A call of this session ended, and its command goes on.
    pub(crate) fn note_left(&self, session: &str, call: String, shell: String, folder: String) {
        if let Some(server) = self.running() {
            lock(&server.left).insert((session.to_owned(), call), Left { shell, folder });
        }
    }

    /// How one of them does (`call::JOBS`). The engine keeps the end of a command, so a turn that is over misses nothing.
    async fn job(&self, server: &Server, session: &str, call: &str) -> Value {
        let key = (session.to_owned(), call.to_owned());
        let Some(left) = lock(&server.left).get(&key).cloned() else { return Value::Null };
        let path = format!("/api/shell/{}", segment(&left.shell));
        let said = match server.api.get(&path, Some(&left.folder), crate::api::CALL).await {
            Ok(answer) => crate::api::data(answer),
            Err(error) if error.is_missing() => {
                lock(&server.left).remove(&key);
                return json!({"gone": true});
            }
            // It didn't say, which is no end.
            Err(_) => return json!({"running": true}),
        };
        if said.get("status").and_then(Value::as_str).is_none_or(|status| status == "running") {
            return json!({"running": true});
        }
        lock(&server.left).remove(&key);
        let mut ended = json!({});
        for (name, from) in [("exit", said.get("exit")), ("signal", said.get("signal")), ("at", said.pointer("/time/completed"))] {
            if let Some(value) = from.filter(|value| !value.is_null()) {
                ended[name] = value.clone();
            }
        }
        ended
    }

    pub(crate) async fn jobs(&self, asked: &[Value]) -> Value {
        if self.rust_loop.is_some() {
            return self.native_shells.statuses(asked);
        }
        let Some(server) = self.running() else { return Value::Array(vec![Value::Null; asked.len()]) };
        let text = |job: &Value, name: &str| job.get(name).and_then(Value::as_str).unwrap_or_default().to_owned();
        let asked: Vec<(String, String)> = asked.iter().map(|job| (text(job, "sessionId"), text(job, "id"))).collect();
        Value::Array(futures_util::future::join_all(asked.iter().map(|(session, call)| self.job(&server, session, call))).await)
    }

    pub(crate) async fn stop_job(&self, session: &str, call: &str) -> bool {
        if self.rust_loop.is_some() {
            return self.native_shells.stop(session, call).await;
        }
        let Some(server) = self.running() else { return false };
        let Some(left) = lock(&server.left).get(&(session.to_owned(), call.to_owned())).cloned() else { return false };
        server.api.delete(&format!("/api/shell/{}", segment(&left.shell)), Some(&left.folder)).await.is_ok()
    }

    /// Whether a command that a call left running still does. The engine isn't idle then: it would take the command with it.
    async fn has_jobs(&self, server: &Server) -> bool {
        let left: Vec<(String, String)> = lock(&server.left).keys().cloned().collect();
        let known = futures_util::future::join_all(left.iter().map(|(session, call)| self.job(server, session, call))).await;
        known.iter().any(|job| job.get("running").is_some())
    }

    async fn dispatch(self: &Arc<Self>, event: Value) {
        let Some(kind) = event.get("type").and_then(Value::as_str) else { return };
        let Some(data) = event.get("data").filter(|data| data.is_object()) else { return };
        let Some(id) = data.get("sessionID").or_else(|| data.pointer("/form/sessionID")).and_then(Value::as_str) else { return };
        if kind == "session.created"
            && let Some(parent) = data.get("parentID").and_then(Value::as_str)
        {
            lock(&self.children).insert(id.to_owned(), parent.to_owned());
        }
        let (owner, child) = {
            let attached = lock(&self.attached);
            match attached.get(id) {
                Some(session) => (Some(session.clone()), false),
                None => {
                    let parent = lock(&self.children).get(id).cloned();
                    (parent.and_then(|parent| attached.get(&parent).cloned()), true)
                }
            }
        };
        if let Some(session) = owner {
            session.received(kind, data, child).await;
        }
    }

    /// Looks at the running turns after events went by unread, one round at a time.
    fn resync(self: &Arc<Self>) {
        if self.resyncing.swap(true, Ordering::SeqCst) {
            return;
        }
        let host = self.clone();
        tokio::spawn(async move {
            for session in host.working_sessions() {
                session.resync().await;
            }
            host.resyncing.store(false, Ordering::SeqCst);
        });
    }

    fn fail_turns(&self, failure: &Failure) {
        for session in self.all_sessions() {
            session.fail(failure.clone());
        }
    }

    /// One run of the engine is over. Its turns can't go on, and nothing it held is left: a chat
    /// that is used again is opened from what the engine saved.
    fn server_ended(&self, server: &Arc<Server>) {
        {
            let mut running = lock(&self.running);
            if running.as_ref().is_some_and(|now| Arc::ptr_eq(now, server)) {
                *running = None;
            }
        }
        if let Some(follow) = lock(&server.stream).take() {
            follow.stop.cancel();
        }
        self.sign_in.close();
        for session in self.all_sessions() {
            if session.generation().is_some_and(|generation| generation <= server.generation) {
                session.engine_ended(Failure::engine_gone(BRAND));
            }
        }
        lock(&self.attached).clear();
        lock(&self.children).clear();
        lock(&self.unsettled).clear();
        config::remove_engine_config(&self.dirs);
        if let Ok(mut written) = self.config.try_lock() {
            written.text = None;
        }
        self.workspace.changed("status");
    }

    /// Ends the engine and the bridge, and every session. The engine is this harness's own child.
    pub async fn shutdown(&self) {
        self.stopping.cancel();
        for session in self.all_sessions() {
            session.abort();
        }
        self.native_shells.shutdown().await;
        self.agents.stop().await;
        let server = self.server.lock().await.take();
        if let Some(server) = server {
            server.process.stop().await;
            self.server_ended(&server);
        }
        self.bridge.shutdown().await;
        self.gateway.shutdown().await;
    }

    pub async fn engine_is_installed(&self) -> bool {
        match self.install.as_ref().filter(|_| self.rust_loop.is_none()) {
            None => true,
            Some(install) => install.find_installed().await.is_some(),
        }
    }

    /// Warm-up never downloads the engine just because someone looked at a chat.
    pub async fn warm(self: &Arc<Self>, get: bool) -> Outcome<()> {
        self.warm_selected(get, None, None).await
    }

    pub(crate) async fn warm_selected(self: &Arc<Self>, get: bool, model: Option<&Map<String, Value>>, compaction: Option<&Value>) -> Outcome<()> {
        if self.rust_loop.is_some() {
            return self.gateway_address().await.map(|_| ());
        }
        if self.running().is_some() {
            return Ok(());
        }
        let first = match model {
            Some(model) => self.gateway.cached_connections(model).await,
            None => Vec::new(),
        };
        self.start(Some(Initial { connections: &first, compaction }), get).await?;
        Ok(())
    }

    /// Ask only for location metadata. The engine keeps its own per-directory services,
    /// while credentials, tool bridges, permissions and prompts stay with the actual session.
    pub(crate) async fn warm_folder(&self, folder: &str) {
        let Some(server) = self.running() else { return };
        if !std::path::Path::new(folder).is_absolute() || !server.servers_in(folder).is_empty() {
            return;
        }
        {
            let mut last = lock(&server.last_folder);
            if last.as_ref().is_some_and(|(path, at)| path == folder && at.elapsed() < Duration::from_secs(60)) {
                return;
            }
            *last = Some((folder.to_owned(), Instant::now()));
        }
        let _ = server.api.get("/api/location", Some(folder), Duration::from_secs(5)).await;
    }

    /// Whether an idle session's cache is kept warm.
    pub fn cache_warming(&self) -> bool {
        lock(&self.settings).cache_warming
    }

    /// The tool servers other sessions put in a folder.
    pub fn folder_servers(&self, server: &Server, folder: &str) -> Vec<String> {
        server.servers_in(folder)
    }

    /// What an agent that runs a conversation itself gets from this harness.
    pub(crate) fn desk(&self) -> crate::agents::Desk {
        crate::agents::Desk { workspace: self.workspace.clone(), bridge: self.bridge.clone(), data_dir: self.data_dir.clone(), compute: self.compute.clone() }
    }

    /// Notes how far the engine's session has heard, when an agent of its own takes the conversation over from it: what is said from
    /// then on is told to it when it answers again.
    pub(crate) async fn note_heard(&self, id: &str) {
        let known = self.store.get(id).is_some_and(|record| record.get(crate::session::HEARD).is_some());
        if known || self.store.reference(id).is_none_or(|reference| reference.is_empty()) {
            return;
        }
        let Ok(messages) = self.workspace.history(id).await else { return };
        let heard = crate::session::heard(&messages);
        self.store.update(id, |record| {
            if let Some(record) = record.as_object_mut() {
                record.insert(crate::session::HEARD.into(), json!(heard));
            }
        });
    }

    /// The engine's session has heard everything.
    pub(crate) fn forget_heard(&self, id: &str) {
        if self.store.get(id).is_none_or(|record| record.get(crate::session::HEARD).is_none()) {
            return;
        }
        self.store.update(id, |record| {
            if let Some(record) = record.as_object_mut() {
                record.shift_remove(crate::session::HEARD);
            }
        });
    }

    /// Lets go of a session of the engine, because an agent of its own answers in the chat from now on.
    pub(crate) async fn leave(&self, id: &str) -> Outcome<()> {
        let Some(session) = self.session(id) else { return Ok(()) };
        if session.is_working() {
            return Err(Failure::new("This conversation is already working."));
        }
        session.dispose().await;
        Ok(())
    }

    /// The session a new `session.open` binds to: a parked one that can take the spec, or a new one.
    pub async fn open(self: &Arc<Self>, mut spec: bk_proto::session::Spec) -> Outcome<Arc<Session>> {
        // For a parked session too: the workspace names the plan, and the engine knows only its connections.
        crate::session::resolve_connection(self, &mut spec.model).await?;
        let existing = self.session(&spec.session_id);
        let generation = self.running().map(|server| server.generation);
        let session = match existing {
            Some(found) => {
                if found.is_working() {
                    return Err(Failure::new("This conversation is already working."));
                }
                // Reopening and idle eviction must never claim the same parked session.
                let work = found.work.lock().await;
                if found.can_reuse(&spec, generation) {
                    found.reopen(spec);
                    found.look_up_added().await;
                    drop(work);
                    return Ok(found);
                }
                // The session that held the conversation lets go of it; its engine session stays with the engine.
                found.dispose().await;
                Arc::new(Session::new(&spec.session_id, Arc::downgrade(self), self.next_owner(), self.workspace.clone()))
            }
            None => Arc::new(Session::new(&spec.session_id, Arc::downgrade(self), self.next_owner(), self.workspace.clone())),
        };
        session.open(spec).await?;
        session.look_up_added().await;
        Ok(session)
    }

    async fn expire(session: Arc<Session>, parked_at: Instant) {
        let _work = session.work.lock().await;
        if session.lock().parked == Some(parked_at) {
            tracing::debug!(session = %session.id, "a warm session went idle");
            session.dispose().await;
        }
    }

    /// A session was closed and waits for the next turn. The ones that have waited longest go when
    /// there are more than [`MAX_WARM`], and each goes after its time (an hour with the cache warm, else a quarter).
    pub fn park(self: &Arc<Self>, session: &Arc<Session>) {
        let mut over = Vec::new();
        {
            let sessions = lock(&self.sessions);
            let mut parked: Vec<_> =
                sessions.values().filter(|other| !Arc::ptr_eq(other, session)).filter_map(|other| other.lock().parked.map(|at| (other.clone(), at))).collect();
            parked.sort_by_key(|(_, at)| *at);
            while parked.len() >= MAX_WARM {
                over.push(parked.remove(0));
            }
        }
        for (old, at) in over {
            tokio::spawn(Self::expire(old, at));
        }
        let after = self.warm_for(self.cache_warming());
        let weak = Arc::downgrade(session);
        let parked_at = session.last_used();
        tokio::spawn(async move {
            sleep(after).await;
            if let Some(session) = weak.upgrade() {
                Self::expire(session, parked_at).await;
            }
        });
        self.workspace.changed("status");
    }

    /// Lets go of warm sessions: an idle one now, one in a turn when that ends (with `busy`).
    pub async fn release(self: &Arc<Self>, only: Option<&str>, busy: bool) {
        let sessions: Vec<Arc<Session>> = self.all_sessions().into_iter().filter(|session| only.is_none_or(|id| session.id == id)).collect();
        for session in sessions {
            if session.is_working() || session.is_sending() {
                if busy {
                    session.set_release_after_turn();
                }
                continue;
            }
            session.dispose().await;
        }
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.is_cancelled()
    }

    pub fn registered(&self, engine_id: &str, entry: &crate::registry::SessionEntry, connection: &str) {
        self.registries.sessions.set(engine_id, entry.clone());
        self.gateway.registered(engine_id, entry, connection);
    }
}

/// Follows one run of the engine to its end, and ends it when nothing has used it for a while.
async fn watch_server(host: Weak<Host>, server: Arc<Server>) {
    loop {
        let wake = match host.upgrade() {
            Some(host) => lock(&host.activity).since + host.idle,
            None => return,
        };
        tokio::select! {
            _ = server.process.wait_exit() => break,
            _ = tokio::time::sleep_until(wake.max(Instant::now() + Duration::from_millis(10))) => {}
        }
        let Some(host) = host.upgrade() else { return };
        let mut slot = host.server.lock().await;
        let idle = {
            let activity = lock(&host.activity);
            activity.busy == 0 && activity.since.elapsed() >= host.idle
        } && host.all_sessions().is_empty()
            && !host.has_jobs(&server).await;
        if idle {
            tracing::info!("stopping the idle engine; it starts again when a chat needs it");
            server.process.stop().await;
            *slot = None;
            host.server_ended(&server);
            return;
        }
        drop(slot);
        // Work is going on: look again after a full spell.
        tokio::select! {
            _ = server.process.wait_exit() => break,
            _ = sleep(host.idle.min(Duration::from_secs(60))) => {}
        }
    }
    if let Some(host) = host.upgrade() {
        host.server_ended(&server);
    }
}

async fn follow(host: Weak<Host>, server: Arc<Server>, state: watch::Sender<Stream>, stop: CancellationToken) {
    let mut failures = 0;
    loop {
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = read_stream(&host, &server, &state, &mut failures) => {}
        }
        if stop.is_cancelled() || server.process.has_exited() {
            state.send_replace(Stream::Lost);
            return;
        }
        // The stream dropped while replies are being written: it is followed again, a few times.
        // Without it no reply can be read, so then the waiting turns are told.
        failures += 1;
        state.send_replace(Stream::Connecting);
        if failures > STREAM_TRIES {
            state.send_replace(Stream::Lost);
            if let Some(host) = host.upgrade() {
                host.fail_turns(&Failure::coded(crate::failure::PROVIDER_EXIT, lost_connection()));
            }
            return;
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = sleep(Duration::from_millis(500) * failures) => {}
        }
    }
}

async fn read_stream(host: &Weak<Host>, server: &Server, state: &watch::Sender<Stream>, failures: &mut u32) {
    let Ok(mut response) = server.api.events().await else { return };
    let mut cutter = EventCutter::new(EVENT_BYTES);
    let mut frames = Vec::new();
    // The engine greets a listener at once. From its first word on, nothing is missed.
    if let Ok(Ok(Some(chunk))) = timeout(Duration::from_secs(2), response.chunk()).await {
        cutter.push(&chunk, &mut frames);
    }
    state.send_replace(Stream::Connected);
    if std::mem::take(failures) > 0
        && let Some(host) = host.upgrade()
    {
        // Turns that ended meanwhile are finished from what the engine stored.
        host.resync();
    }
    loop {
        for frame in frames.drain(..) {
            let Some(host) = host.upgrade() else { return };
            match frame {
                Frame::Data(data) => match serde_json::from_slice(&data) {
                    Ok(event) => {
                        // A workspace that reads slowly slows the engine's events: they wait here, not in memory.
                        host.workspace.ready().await;
                        host.dispatch(event).await
                    }
                    Err(error) => tracing::debug!(%error, "an engine event could not be read"),
                },
                Frame::Oversized => {
                    tracing::warn!("skipped an engine event larger than 8 MiB");
                    host.resync();
                }
            }
        }
        match response.chunk().await {
            Ok(Some(chunk)) => cutter.push(&chunk, &mut frames),
            _ => return,
        }
    }
}

fn lost_connection() -> String {
    format!("Botkins lost its connection to {BRAND}. Send the message again.")
}

/// `Map` of a JSON object value, empty for anything else.
pub fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
