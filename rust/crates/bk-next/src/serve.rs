//! The harness as a process role: it serves the contract of `bk_proto::session` on a `bk_ipc::Peer`.
//!
//! [`dispatch`] answers one call on a [`Host`], so tests and other hosts drive the harness without
//! a process. [`run`] connects to the workspace's hub, starts the host with a [`PeerWorkspace`] and
//! serves until the workspace goes away.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_ipc::{BoxFuture, Handler, Incoming, RpcError, reply};
use bk_proto::{
    role::{HOST_STOPPING, Role},
    session::{Settings, Spec, call},
};
use bk_rt::RoleContext;
use serde::Deserialize;
use serde_json::{Map, Value, json, value::RawValue};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{
    api::CALL,
    failure::{Failure, Outcome},
    gateway::GatewayPort,
    host::{Host, Options},
    install::{EngineInstall, VERSION},
    keys::Keys,
    session::{Message, session_path},
    wording::botkins_wording,
    workspace::{Billing, PeerWorkspace},
};

/// How a run of the role is set.
#[derive(Clone, Debug)]
pub struct RunOptions {
    /// How long the role waits for the workspace's hub to be there.
    pub connect_patience: Duration,
    /// Whether the engine is downloaded when it isn't on this computer.
    pub download_engine: bool,
    /// The keys the workspace tells (`harness.keys`). Give the same to the gateway's setup.
    pub keys: Keys,
    /// Where the gateway's billing notices go. Give the same to the gateway's setup.
    pub billing: Billing,
    /// Open the workspace's lease ledger for command admission in an assembled harness.
    pub supervise_commands: bool,
    /// The agents that run a conversation themselves.
    pub agents: Vec<Arc<dyn crate::agents::Agent>>,
    /// Asks the workspace. Give the same to what needs it and is put together before the link is there.
    pub asks: Asks,
}

/// Requests to the workspace over the link the role holds.
#[derive(Clone)]
pub struct Asks(Arc<watch::Sender<Option<bk_ipc::Peer>>>);

impl Default for Asks {
    fn default() -> Self {
        Self(Arc::new(watch::channel(None).0))
    }
}

impl std::fmt::Debug for Asks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Asks").finish_non_exhaustive()
    }
}

impl Asks {
    /// The link is there: what waited for it is asked now.
    pub fn connected(&self, peer: bk_ipc::Peer) {
        self.0.send_replace(Some(peer));
    }

    /// Asks the workspace and waits for its answer, after waiting for the link when it isn't there yet.
    pub async fn ask(&self, method: &str, params: &Value) -> Result<Value, bk_ipc::RpcError> {
        let mut there = self.0.subscribe();
        let peer = there.wait_for(Option::is_some).await.ok().and_then(|peer| peer.clone());
        match peer {
            Some(peer) => peer.request(method, params).await,
            None => Err(bk_ipc::RpcError::disconnected()),
        }
    }
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            connect_patience: Duration::from_secs(30),
            download_engine: false,
            keys: Keys::default(),
            billing: Billing::default(),
            supervise_commands: false,
            agents: Vec::new(),
            asks: Asks::default(),
        }
    }
}

/// Runs the harness role until the workspace goes away or `stop` is cancelled. The engine and the
/// gateway are stopped first. A workspace that said the host is stopping, or a `stop`, is a clean
/// end; one that just went away is an error, and the supervisor starts this role again.
pub async fn run(ctx: RoleContext, options: RunOptions, gateway: Arc<dyn GatewayPort>, stop: CancellationToken) -> Outcome<()> {
    run_with_launcher(ctx, options, gateway, stop, None).await
}

/// The same hub protocol and lifecycle with an optional already-running engine.
pub async fn run_with_launcher(
    ctx: RoleContext,
    options: RunOptions,
    gateway: Arc<dyn GatewayPort>,
    stop: CancellationToken,
    launcher: Option<Arc<dyn crate::host::Launcher>>,
) -> Outcome<()> {
    ctx.paths.ensure().map_err(|error| Failure::new(format!("Could not prepare the Botkins harness folders: {error}")))?;
    let stopping = Arc::new(AtomicBool::new(false));
    let coming = Arc::new(Coming::default());
    let handler = Served { coming: coming.clone(), stopping: stopping.clone(), keys: options.keys.clone() };
    let socket = bk_rt::hub::address(&ctx.paths, &ctx.boot);
    let (peer, _) = tokio::select! {
        biased;
        _ = stop.cancelled() => return Ok(()),
        result = bk_rt::hub::connect_with_patience(&socket, Role::Harness, &ctx.boot, handler, options.connect_patience) =>
            result.map_err(|error| Failure::new(error.message))?,
    };
    bk_rt::look::while_waiting(&peer);
    options.asks.connected(peer.clone());
    // Also close on an installation/startup error. The handler holds the host, whose workspace
    // in turn holds a peer. Dropping this local handle alone cannot end that connection.
    struct Connected(bk_ipc::Peer);
    impl Drop for Connected {
        fn drop(&mut self) {
            self.0.close();
        }
    }
    let _connected = Connected(peer.clone());
    let data_dir = ctx.paths.engine_dir();
    let workspace = PeerWorkspace::new(peer.clone());
    // Only an explicitly injected integration-test launcher can select the
    // old engine. A production role never constructs its download client.
    let mut host_options = if let Some(launcher) = launcher {
        let base = crate::config::engine_data_dir(&data_dir);
        let install = EngineInstall::new(crate::config::EngineDirs::new(&base).bin())?.downloading(options.download_engine);
        let mut legacy = Options::new(data_dir, workspace, gateway, install);
        legacy.launcher = Some(launcher);
        legacy
    } else {
        Options::native(data_dir, workspace, gateway)
    };
    host_options.billing = options.billing.clone();
    host_options.agents = crate::agents::Agents::new(options.agents);
    let compute = options
        .supervise_commands
        .then(|| bk_compute::Compute::open(ctx.paths.data_dir(), Default::default()))
        .transpose()
        .map_err(|error| Failure::new(error.to_string()))?;
    host_options.compute = compute.clone();
    host_options.native_admission = cfg!(windows);
    let started = Host::new(host_options).await?;
    coming.arrive(started.clone()).await;
    let stopped = tokio::select! {
        _ = peer.closed() => stopping.load(Ordering::SeqCst),
        _ = stop.cancelled() => true,
    };
    peer.close();
    started.shutdown().await;
    if let Some(compute) = compute {
        compute.close();
    }
    if stopped {
        return Ok(());
    }
    Err(Failure::new("The Botkins workspace connection ended."))
}

/// How long the host's first calls wait for what the workspace tells it. It comes with the connection, so that is a moment.
const TOLD: Duration = Duration::from_secs(2);

/// The host, which is made after the connection, and what the workspace tells it.
///
/// The workspace speaks as soon as the harness is connected: which texts must never come out of a session (often none), and
/// the settings of every session. What comes before the host is there is kept for it, and a call waits until the host is
/// there and has been told both. When they don't come, the calls go on without them: they apply once they are here.
#[derive(Default)]
pub struct Coming {
    /// The host, once it takes calls.
    ready: watch::Sender<Option<Arc<Host>>>,
    held: tokio::sync::Mutex<Held>,
}

#[derive(Default)]
struct Held {
    host: Option<Arc<Host>>,
    /// Told before the host was there.
    kept: Vec<(String, Value)>,
    texts: bool,
    settings: bool,
}

impl Coming {
    /// The host is there: it is told what was kept.
    pub async fn arrive(self: &Arc<Self>, host: Arc<Host>) {
        let mut held = self.held.lock().await;
        for (method, params) in std::mem::take(&mut held.kept) {
            hear(&host, &method, params);
        }
        held.host = Some(host.clone());
        self.look(&held);
        if self.ready.borrow().is_none() {
            let coming = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(TOLD).await;
                if coming.ready.send_if_modified(|ready| ready.is_none() && ready.replace(host).is_none()) {
                    tracing::warn!("the workspace has not said yet what to hide: the harness goes on, and hides it once it knows");
                }
            });
        }
    }

    fn look(&self, held: &Held) {
        if held.texts && held.settings && self.ready.borrow().is_none() {
            self.ready.send_replace(held.host.clone());
        }
    }

    /// Takes in what the workspace tells. It is with the host, or kept for it, when this returns.
    async fn tell(&self, method: &str, params: Value) {
        let mut held = self.held.lock().await;
        held.texts |= method == call::SECRETS;
        held.settings |= method == call::SETTINGS;
        match held.host.clone() {
            Some(host) => hear(&host, method, params),
            None => {
                // Only the newest settings and texts count; which plans changed adds up.
                if method != call::PLANS_CHANGED {
                    held.kept.retain(|(kept, _)| kept != method);
                }
                held.kept.push((method.to_owned(), params));
            }
        }
        self.look(&held);
    }

    async fn there(&self) -> Option<Arc<Host>> {
        self.held.lock().await.host.clone()
    }

    /// The host, for a call. One that is given up, or whose connection ends, doesn't wait any longer.
    async fn wait(&self, cancel: &CancellationToken) -> Result<Arc<Host>, RpcError> {
        let mut later = self.ready.subscribe();
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(RpcError::cancelled()),
            held = later.wait_for(Option::is_some) => held.ok().and_then(|held| held.clone()).ok_or_else(RpcError::cancelled),
        }
    }
}

/// Takes in what the workspace tells the harness.
async fn take_in(coming: &Coming, keys: &Keys, method: &str, params: Value) {
    if method == call::KEYS {
        // Kept before the host is there, so a key told early is not lost. The plans and their
        // models are asked for anew: a key may have turned a provider on or off.
        keys.replace(&params);
        if let Some(host) = coming.there().await {
            host.workspace.changed("plans");
        }
        return;
    }
    coming.tell(method, params).await;
}

/// What the workspace tells a host.
fn hear(host: &Arc<Host>, method: &str, params: Value) {
    match method {
        call::SETTINGS => {
            if let Ok(settings) = serde_json::from_value::<Settings>(params)
                && host.note_settings(settings)
            {
                // The host has them. The engine's config can wait for an engine that is starting, and nobody waits for that.
                let host = host.clone();
                tokio::spawn(async move { host.write_config(None).await });
            }
        }
        call::SECRETS => host.set_secrets(strings(params.get("texts"))),
        call::PLANS_CHANGED => {
            let providers = strings(params.get("providers"));
            host.gateway.forget_models(&providers);
            host.agents.changed(&providers);
        }
        _ => {}
    }
}

/// The handler of the contract for a host that is made later, for a connection that is made first.
/// `keys` holds what the workspace tells (`harness.keys`), also before the host is there.
pub fn served(coming: Arc<Coming>, keys: Keys) -> impl Handler {
    Served { coming, stopping: Arc::new(AtomicBool::new(false)), keys }
}

#[derive(Clone)]
struct Served {
    coming: Arc<Coming>,
    /// The workspace said that the host is stopping: the end of its connection is no crash.
    stopping: Arc<AtomicBool>,
    keys: Keys,
}

impl Handler for Served {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        if call.method == HOST_STOPPING {
            self.stopping.store(true, Ordering::SeqCst);
            return Box::pin(async { reply(&true) });
        }
        let (coming, keys) = (self.coming.clone(), self.keys.clone());
        Box::pin(async move {
            let params: Value = serde_json::from_str(call.params.get()).unwrap_or(Value::Null);
            // The answer says that it arrived. It never waits for the host.
            if matches!(call.method.as_str(), call::SECRETS | call::SETTINGS | call::KEYS) {
                take_in(&coming, &keys, &call.method, params).await;
                return reply(&true);
            }
            let host = coming.wait(&cancel).await?;
            match dispatch(&host, &call.method, params, cancel.clone()).await {
                Ok(value) => reply(&value),
                Err(_) if cancel.is_cancelled() => Err(RpcError::cancelled()),
                Err(failure) => Err(failure.into()),
            }
        })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let coming = self.coming.clone();
        let keys = self.keys.clone();
        Box::pin(async move {
            let params: Value = serde_json::from_str(event.params.get()).unwrap_or(Value::Null);
            take_in(&coming, &keys, &event.method, params).await;
        })
    }
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Ids {
    session_id: String,
    discard: bool,
    busy: bool,
    to_event_id: Option<String>,
    ids: Vec<String>,
    id: String,
    reason: String,
    question: String,
    mode: String,
    message: Map<String, Value>,
    model: Map<String, Value>,
    computer_use: bool,
    refresh: bool,
}

/// Answers one call of the contract on a host. A call that ends a step of a turn (`session.send`, the
/// compaction, a side question, a model switch, a steer) is answered only after every tell made before
/// its answer has gone to the connection, so its answer never overtakes a tool result or the usage.
pub async fn dispatch(host: &Arc<Host>, method: &str, params: Value, cancel: CancellationToken) -> Outcome<Value> {
    let answer = answer(host, method, params, cancel).await;
    if matches!(method, call::SEND | call::COMPACT | call::SIDE_QUESTION | call::SWITCH_MODEL | call::STEER) {
        host.workspace.fence().await;
    }
    answer
}

async fn answer(host: &Arc<Host>, method: &str, params: Value, cancel: CancellationToken) -> Outcome<Value> {
    let ids: Ids = serde_json::from_value(params.clone()).unwrap_or_default();
    if let Some(answer) = agent_answer(host, method, &params, &ids, &cancel).await {
        return answer;
    }
    let known = |id: &str| host.session(id).ok_or_else(|| Failure::new("This conversation isn't open."));
    match method {
        call::WARM => {
            let (host, get) = (host.clone(), params["get"] == json!(true));
            // A failure is in the status, and a chat that needs the engine tries again.
            tokio::spawn(async move {
                if let Some(model) = params["model"].as_object()
                    && host.agents.of(model).await.is_some()
                {
                    return;
                }
                if host.warm_selected(get, params["model"].as_object(), params.get("compaction")).await.is_ok()
                    && let Some(folder) = params["folder"].as_str()
                {
                    host.warm_folder(folder).await;
                }
            });
            Ok(json!(true))
        }
        call::STATUS => Ok(serde_json::to_value(host.status().await).unwrap_or(Value::Null)),
        call::SETTINGS => {
            host.set_settings(serde_json::from_value(params).unwrap_or_default()).await;
            Ok(Value::Null)
        }
        call::SECRETS => {
            host.set_secrets(strings(params.get("texts")));
            Ok(Value::Null)
        }
        call::VERSION if host.rust_loop.is_some() => Ok(json!("Botkins harness (Rust)")),
        call::VERSION => Ok(json!(format!("Botkins harness {VERSION}"))),
        call::MODELS => Ok(host.agents.listed(host.gateway.models(ids.computer_use, ids.refresh, host.settings()).await?).await),
        call::PLANS => Ok(host.agents.connected(host.gateway.plans(ids.refresh).await?).await),
        call::INFERENCE_OPEN => host.inferences.open(&*host.gateway, &params, cancel).await,
        call::INFERENCE_READ => host.inferences.read(&ids.id, cancel).await,
        call::INFERENCE_CLOSE => {
            host.inferences.close(&ids.id);
            Ok(Value::Null)
        }
        call::INFERENCE_API => Ok(json!({"api": host.gateway.copilot_api(params["model"].as_str().unwrap_or_default()).await?})),
        call::OPEN => {
            let spec: Spec = serde_json::from_value(params.get("spec").cloned().unwrap_or(Value::Null))
                .map_err(|error| Failure::new(format!("Invalid session: {error}")))?;
            let session = host.open(spec).await?;
            Ok(serde_json::to_value(session.opened()).unwrap_or(Value::Null))
        }
        call::GET_READY => {
            known(&ids.session_id)?.warm().await?;
            Ok(Value::Null)
        }
        call::SEND => {
            let send: bk_proto::session::Send = serde_json::from_value(params).map_err(|error| Failure::new(format!("Invalid message: {error}")))?;
            let session = known(&send.session_id)?;
            let sent = session.send(send, cancel).await?;
            Ok(serde_json::to_value(sent).unwrap_or(Value::Null))
        }
        call::STEER => {
            let Some(session) = host.session(&ids.session_id) else { return Ok(json!(false)) };
            Ok(json!(session.steer_for(Message::from_map(&ids.message), params["turn"].as_str()).await?))
        }
        call::ABORT => {
            if let Some(session) = host.session(&ids.session_id) {
                session.abort();
            }
            Ok(Value::Null)
        }
        call::CLOSE => {
            if let Some(session) = host.session(&ids.session_id) {
                session.close(ids.discard).await;
            } else if ids.discard && host.rust_loop.is_some() {
                host.native_shells.cancel_session(&ids.session_id).await;
            }
            Ok(Value::Null)
        }
        call::DELETE => {
            host.delete_session(&ids.session_id).await;
            Ok(Value::Null)
        }
        call::RELEASE => {
            host.release((!ids.session_id.is_empty()).then_some(ids.session_id.as_str()), ids.busy).await;
            Ok(Value::Null)
        }
        call::FORK => Ok(host.fork_session(&ids.session_id, ids.to_event_id.as_deref()).await?.map_or(Value::Null, Value::String)),
        call::COMPACT => {
            let session = known(&ids.session_id)?;
            match params.get("summary").and_then(Value::as_str) {
                Some(summary) => session.compact_with_cancel(summary, &cancel).await?,
                None => session.compact_cancel(&cancel).await?,
            }
            Ok(Value::Null)
        }
        call::SWITCH_MODEL => {
            known(&ids.session_id)?.switch_model(ids.model).await?;
            Ok(Value::Null)
        }
        call::SET_MODE => Ok(json!(known(&ids.session_id)?.set_mode(&ids.mode).await?)),
        call::SIDE_QUESTION => Ok(json!(known(&ids.session_id)?.side_question_cancel(&ids.question, &cancel).await?)),
        call::INVENTORY => known(&ids.session_id)?.inventory(params.get("tools").cloned()).await,
        call::TODOS => Ok(host.session(&ids.session_id).map_or(Value::Null, |session| session.todos())),
        call::CURRENT_MODEL => Ok(host.session(&ids.session_id).map_or(Value::Null, |session| session.current_model())),
        call::CAN_STOP => {
            let session = host.session(&ids.session_id);
            Ok(json!(ids.ids.iter().filter(|id| session.as_ref().is_some_and(|session| session.can_stop(id))).collect::<Vec<_>>()))
        }
        call::STOP_HELPER => {
            known(&ids.session_id)?.stop_helper(&ids.id).await?;
            Ok(Value::Null)
        }
        call::JOBS => Ok(host.jobs(params.get("jobs").and_then(Value::as_array).map_or(&[], Vec::as_slice)).await),
        call::STOP_JOB => Ok(json!(host.stop_job(&ids.session_id, &ids.id).await)),
        call::CANCEL_TOOL => match host.session(&ids.session_id) {
            Some(session) => Ok(json!(session.cancel_tool(&ids.id, &ids.reason).await)),
            None => Ok(json!(false)),
        },
        call::CLEAR_GOAL => {
            host.clear_goal(&ids.session_id).await?;
            Ok(Value::Null)
        }
        other => Err(Failure::new(botkins_wording(&format!("Unknown harness method: {other}")))),
    }
}

/// What an agent that runs a conversation itself answers. None when the call is about a session of the engine.
async fn agent_answer(host: &Arc<Host>, method: &str, params: &Value, ids: &Ids, cancel: &CancellationToken) -> Option<Outcome<Value>> {
    if method == call::OPEN {
        let spec: Spec = serde_json::from_value(params.get("spec").cloned().unwrap_or(Value::Null)).ok()?;
        let Some(agent) = host.agents.of(&spec.model).await else {
            // The chat may have had an agent until now.
            return host.agents.leave(&spec.session_id).await.err().map(Err);
        };
        let open = async {
            host.leave(&spec.session_id).await?;
            if !agent.kept_apart() {
                host.note_heard(&spec.session_id).await;
            }
            let opened = host.agents.open(&agent, spec, host.desk()).await?;
            Ok(serde_json::to_value(opened).unwrap_or(Value::Null))
        };
        return Some(open.await);
    }
    if method == call::FORK {
        return match host.agents.fork(&ids.session_id, ids.to_event_id.as_deref()).await {
            Ok(None) => None,
            copy => Some(copy.map(|copy| json!(copy))),
        };
    }
    if method == call::DELETE {
        host.agents.delete(&ids.session_id).await;
        return None;
    }
    // A model that another side answers: the chat keeps the choice, and its next message opens there.
    if method == call::SWITCH_MODEL && !host.agents.keeps(&ids.session_id, &ids.model).await {
        return Some(Ok(Value::Null));
    }
    let session = host.agents.session(&ids.session_id)?;
    let nothing = |done: Outcome<()>| done.map(|()| Value::Null);
    Some(match method {
        call::GET_READY => nothing(session.warm().await),
        call::SEND => match serde_json::from_value(params.clone()) {
            Ok(send) => session.send(send, cancel.clone()).await.map(|sent| serde_json::to_value(sent).unwrap_or(Value::Null)),
            Err(error) => Err(Failure::new(format!("Invalid message: {error}"))),
        },
        call::STEER => session.steer(Message::from_map(&ids.message)).await.map(|taken| json!(taken)),
        call::ABORT => {
            session.abort();
            Ok(Value::Null)
        }
        call::CLOSE => {
            host.agents.close(&ids.session_id, ids.discard).await;
            Ok(Value::Null)
        }
        // An agent of its own writes its summaries itself.
        call::COMPACT if params.get("summary").is_some() => Err(Failure::new("This model provider can't take a summary.")),
        call::COMPACT => nothing(session.compact().await),
        call::SWITCH_MODEL => nothing(session.switch_model(ids.model.clone()).await),
        call::SET_MODE => session.set_mode(&ids.mode).await.map(|set| json!(set)),
        call::SIDE_QUESTION => session.side_question(&ids.question).await.map(|answer| json!(answer)),
        call::INVENTORY => session.inventory(params.get("tools").cloned()).await,
        call::TODOS => Ok(session.todos()),
        call::CURRENT_MODEL => Ok(session.current_model()),
        call::CAN_STOP => Ok(json!(ids.ids.iter().filter(|id| session.can_stop(id)).collect::<Vec<_>>())),
        call::STOP_HELPER => nothing(session.stop_helper(&ids.id).await),
        call::CANCEL_TOOL => Ok(json!(session.cancel_tool(&ids.id, &ids.reason).await)),
        // The rest isn't about one session, or an agent has nothing like it.
        _ => return None,
    })
}

impl Host {
    /// Forgets a session and its data. A session that isn't known is fine.
    pub async fn delete_session(self: &Arc<Self>, id: &str) {
        if let Some(session) = self.session(id) {
            session.delete().await;
        }
        if self.rust_loop.is_some() {
            self.native_shells.cancel_session(id).await;
            self.bridge.forget(id);
            self.store.delete(id);
            self.gateway.delete_context(&crate::session::Session::bridge_name(id));
            return;
        }
        let Some(reference) = self.store.reference(id) else { return };
        self.bridge.forget(id);
        self.store.delete(id);
        if let Ok(server) = self.server().await {
            self.gateway.delete_context(&crate::session::Session::bridge_name(id));
            let _ = server.api.delete(&session_path(&reference), None).await;
        }
    }

    /// Copies a conversation into a new session. `to_event` is the message the copy stops before.
    pub async fn fork_session(self: &Arc<Self>, id: &str, to_event: Option<&str>) -> Outcome<Option<String>> {
        // Native forks take their history from the workspace copy. A fresh
        // session must never inherit a reference to the source engine.
        if self.rust_loop.is_some() {
            return Ok(None);
        }
        let Some(record) = self.store.get(id) else { return Ok(None) };
        let Some(reference) = record.get("ref").and_then(Value::as_str).filter(|reference| !reference.is_empty()) else { return Ok(None) };
        let server = self.server().await?;
        let mut body = json!({});
        if let Some(event) = to_event.filter(|event| !event.is_empty()) {
            body["before"] = json!(event);
        }
        let answer = server.api.post(&format!("{}/fork", session_path(reference)), Some(&body), None, CALL).await?;
        let copy = bk_base::uuid();
        let mut forked = json!({"ref": crate::api::data(answer).get("id")});
        if record.get("memberHome").and_then(Value::as_bool) == Some(true) {
            forked["memberHome"] = json!(true);
        }
        self.store.set(&copy, forked);
        Ok(Some(copy))
    }

    /// Forgets the goal of a session.
    pub async fn clear_goal(self: &Arc<Self>, id: &str) -> Outcome<()> {
        // The workspace owns the native goal revision and cancels its turn.
        if self.rust_loop.is_some() {
            return Ok(());
        }
        let Some(reference) = self.store.reference(id) else { return Ok(()) };
        let server = self.server().await?;
        match server.api.get(&session_path(&reference), None, CALL).await {
            Ok(answer) => {
                let folder = crate::api::data(answer).pointer("/location/directory").and_then(Value::as_str).map(str::to_owned);
                let goal = server.api.post("/api/rpc/opencode.goal/get", Some(&json!({"input": {"sessionID": reference}})), folder.as_deref(), CALL).await?;
                if goal.get("output").is_none_or(Value::is_null) {
                    return Ok(());
                }
                server.api.post(&format!("{}/command", session_path(&reference)), Some(&json!({"name": "goal", "text": "clear"})), None, CALL).await?;
                Ok(())
            }
            Err(error) if error.is_missing() => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}
