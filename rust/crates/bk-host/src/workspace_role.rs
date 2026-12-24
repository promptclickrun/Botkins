//! The workspace process: the state, the turns, and everything a bot is and may do.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_care::{
    moved::{self, DataCopy},
    updates::Updater,
};
use bk_core::{Call, Caller, Host, OWNER};
use bk_credentials::keystore::KeyStore;
use bk_gate::{edge::FromEdge, gate::Gate};
use bk_ipc::{BoxFuture, Handler, Incoming, Peer, RpcError, reply};
use bk_proto::{role::Role, shell::APP_CHANGED};
use bk_rt::RoleContext;
use bk_state::Doc;
use serde_json::value::RawValue;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{
    assemble::{AppParts, Assembly, LinkSetting, Setting, assemble},
    harness_link::{self, FromHarness},
    hub::{self, Hub, Serves},
    shell::{self, AppUpdater, Desktop, ForShell, Shell, ShellKeys, Wakes},
};

/// How the workspace is run.
#[derive(Clone)]
pub struct WorkspaceRole {
    pub host: Arc<dyn Host>,
    pub version: String,
    pub keys: Option<Arc<dyn KeyStore>>,
    /// Starts although features are missing. For tests of the ones that are there.
    pub incomplete: bool,
    /// The data folder was named by hand.
    pub trial: bool,
    pub link: LinkSetting,
    pub app: AppParts,
}

/// A workspace that isn't open yet, and already answers on the hub's socket. The desktop app comes
/// here first, because it has the keys to the data.
pub struct Opening {
    hub: Arc<Hub>,
    listening: tokio::task::JoinHandle<()>,
    closing: CancellationToken,
}

impl Opening {
    /// Starts to answer. Who says hello before the workspace is open waits.
    pub fn new(ctx: &RoleContext, version: &str) -> Result<Self> {
        ctx.paths.ensure()?;
        let thread = hub::thread()?;
        let listener = {
            let _there = thread.enter();
            bk_rt::hub::listen(&bk_rt::hub::address(&ctx.paths, &ctx.boot))?
        };
        let closing = CancellationToken::new();
        let hub = Hub::new(&ctx.boot, version, &ctx.paths.data_dir());
        let listening = thread.spawn(hub.clone().listen(listener, closing.clone()));
        Ok(Self { hub, listening, closing })
    }

    pub fn hub(&self) -> &Arc<Hub> {
        &self.hub
    }

    /// Opens the workspace. Nothing of the person's data is touched when it can't run.
    pub async fn open(self, ctx: &RoleContext, role: WorkspaceRole, stop: CancellationToken) -> Result<Running> {
        let Self { hub, listening, closing } = self;
        let WorkspaceRole { host, version, keys, incomplete, trial, link, app } = role;
        // Before anything opens the data: what a release with the JavaScript host left is kept as it is.
        let data = ctx.paths.data_dir();
        let copy = {
            let (data, config, version) = (data.clone(), ctx.paths.root.join("config.json"), version.clone());
            tokio::task::spawn_blocking(move || moved::begin(&data, &[config], &version)).await.unwrap_or_default()
        };
        let assembly = Arc::new(assemble(&data, Setting { host, version, keys, trial, link, app, closing: closing.clone() })?);
        let missing = assembly.ws.missing_features();
        if !missing.is_empty() {
            if !incomplete {
                return Err(Error::system(format!("this host was built without: {}", missing.join(", "))));
            }
            tracing::warn!("running without: {}", missing.join(", "));
        }
        hub.serve(Role::Harness, Arc::new(ForHarness(assembly.clone())));
        // A command line hears how the workspace is from now on. What it asks the workspace to do waits, and so does a phone,
        // until the turns that a restart cut off go on: a message that came first would take its chat from such a turn, and
        // the turn would stay at work for ever.
        hub.serve(Role::Cli, Arc::new(ForCommands { assembly: assembly.clone(), stop, started: Instant::now(), opened: hub.opened() }));
        assembly.configure();
        assembly.start().await;
        moved::opened(&data);
        hub.serve(Role::Link, Arc::new(ForEdge(assembly.linked.gate.clone())));
        hub.open();
        // The rest of the copy is written beside a workspace that runs.
        let copying = copy.map(Copying::start);
        Ok(Running { assembly, hub, listening, closing, copying })
    }

    /// Lets go of who came, without having opened anything.
    async fn give_up(self) {
        self.closing.cancel();
        let _ = self.listening.await;
        self.hub.close();
    }
}

/// Runs the workspace until `stop` ends. It answers on the hub's socket when this has begun, and
/// everything is saved when it returns.
pub async fn run(ctx: RoleContext, role: WorkspaceRole, stop: CancellationToken) -> Result<()> {
    bk_state::end_on_a_half_change();
    let running = start(ctx, role.clone(), stop.clone()).await?;
    running.until(role.trial, stop, None).await
}

/// Runs the workspace for the desktop app: once that is there, with its window, its keys and its
/// pictures of the screen. `live` is a workspace of the person's own, not a trial.
pub async fn run_for_shell(ctx: RoleContext, role: WorkspaceRole, stop: CancellationToken) -> Result<()> {
    bk_state::end_on_a_half_change();
    let opening = Opening::new(&ctx, &role.version)?;
    let shell = Shell::new();
    opening.hub().serve(Role::Shell, Arc::new(ForShell(shell.clone(), stop.clone())));
    let told = tokio::select! {
        told = shell.arrival() => told,
        () = stop.cancelled() => {
            opening.give_up().await;
            return Ok(());
        }
    };
    let trial = role.trial;
    // Without the system's key store the keys are in files beside what they open, as in an app that is
    // being developed.
    let keys = told.guarded.then(|| Arc::new(ShellKeys::new(&shell)) as Arc<dyn KeyStore>);
    let updater = Some(AppUpdater::of(&shell) as Arc<dyn Updater>);
    let app = AppParts { updater, power: Some(Arc::new(Wakes(shell.clone()))), ..Default::default() };
    let role = WorkspaceRole { host: Arc::new(Desktop(shell.clone())), keys, app, ..role };
    let running = match opening.open(&ctx, role, stop.clone()).await {
        Ok(running) => running,
        Err(error) => {
            shell.failed(error.shown());
            // The app hears why before this process ends.
            tokio::time::sleep(Duration::from_millis(300)).await;
            return Err(error);
        }
    };
    let (care, assembly) = (Arc::downgrade(&running.assembly.care), Arc::downgrade(&running.assembly));
    shell.on_measured(move |name, fields| {
        if let Some(care) = care.upgrade() {
            care.telemetry.record(name, fields, None);
        }
    });
    shell.on_wake(move || {
        if let Some(assembly) = assembly.upgrade() {
            assembly.woke();
        }
    });
    if let Some(pictures) = shell::capture(&shell) {
        running.assembly.linked.set_pictures(pictures);
    }
    tell_of_apps(&shell, &running.assembly);
    let windows: Arc<dyn shell::Windows> = running.assembly.windows.clone();
    shell.opened(&running.assembly.ws, &windows);
    // The socket of the `botkins` command, which closes first when the host stops. It never keeps the app from starting.
    let control = if trial { None } else { crate::terminal::open_in_app(&running.assembly, &ctx.paths.root).await };
    running.until(trial, stop, control).await
}

/// The window an app of a bot is open in hears when the bot changes it, and when it is gone.
fn tell_of_apps(shell: &Arc<Shell>, assembly: &Assembly) {
    let (tells, ws, cards) = (Arc::downgrade(shell), Arc::downgrade(&assembly.ws), Arc::downgrade(&assembly.cards));
    assembly.cards.apps.on_change(move |app, html, data| {
        let (Some(shell), Some(ws), Some(cards), Some(id)) = (tells.upgrade(), ws.upgrade(), cards.upgrade(), app.text("id").map(str::to_owned)) else {
            return;
        };
        if html {
            shell.tell(APP_CHANGED, json!({"id": id, "html": true}));
        } else if data {
            // Who changed it still has the state.
            tokio::spawn(async move {
                let data = cards.apps.data(&ws.read(), &id).unwrap_or_default();
                shell.tell(APP_CHANGED, json!({"id": id, "data": data}));
            });
        }
    });
    let tells = Arc::downgrade(shell);
    assembly.cards.apps.on_remove(move |ids| {
        if let Some(shell) = tells.upgrade() {
            shell.tell(APP_CHANGED, json!({"closed": ids}));
        }
    });
}

/// The copy of the data of the release before this host, on a thread of its own.
struct Copying {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Copying {
    fn start(copy: DataCopy) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let told = stop.clone();
        let thread = std::thread::Builder::new().name("data-copy".into()).spawn(move || copy.save(&told));
        Self { stop, thread: thread.inspect_err(|error| tracing::warn!("the copy of the data did not start: {error}")).ok() }
    }

    /// Ends it. It looks after every few megabytes, so this is over in a moment, and the next start makes the copy.
    async fn end(self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread {
            let _ = tokio::time::timeout(Duration::from_secs(3), tokio::task::spawn_blocking(move || thread.join())).await;
        }
    }
}

/// A workspace that runs.
pub struct Running {
    pub assembly: Arc<Assembly>,
    pub hub: Arc<Hub>,
    listening: tokio::task::JoinHandle<()>,
    closing: CancellationToken,
    copying: Option<Copying>,
}

/// Opens the workspace and listens. Nothing of the person's data is touched when it can't run.
pub async fn start(ctx: RoleContext, role: WorkspaceRole, stop: CancellationToken) -> Result<Running> {
    Opening::new(&ctx, &role.version)?.open(&ctx, role, stop).await
}

impl Running {
    async fn until(self, trial: bool, stop: CancellationToken, control: Option<bk_control::start::AppControl>) -> Result<()> {
        // The way in for other programs of this computer is open only when a port is named for it.
        if let Err(error) = self.assembly.inbox.listen_from_env(&self.assembly.ws, trial).await {
            tracing::error!("External Inbox unavailable: {error}");
        }
        stop.cancelled().await;
        if let Some(control) = control {
            control.close().await;
        }
        self.stop().await
    }

    /// Ends the turns and the features, saves, and lets the other processes go.
    pub async fn stop(self) -> Result<()> {
        self.closing.cancel();
        if let Some(copying) = self.copying {
            copying.end().await;
        }
        let _ = self.listening.await;
        let saved = self.assembly.stop().await;
        self.hub.close();
        saved
    }
}

/// The harness process.
struct ForHarness(Arc<Assembly>);

impl Serves for ForHarness {
    fn handler(&self, _number: u64) -> Arc<dyn Handler> {
        let copilot = self.0.plans.copilot();
        Arc::new(FromHarness::new(Arc::downgrade(&self.0.ws), Arc::downgrade(&self.0.engine), self.0.care.disk.clone(), self.0.harness.clone(), copilot))
    }

    fn arrived(&self, peer: Peer, number: u64) -> BoxFuture<()> {
        let serves = harness_link::Serves {
            ws: Arc::downgrade(&self.0.ws),
            plans: self.0.plans.clone(),
            scrubbing: self.0.scrubbing.clone(),
            link: self.0.harness.clone(),
        };
        Box::pin(serves.serve(peer, number))
    }
}

/// The process at the network's edge.
struct ForEdge(Arc<Gate>);

impl Serves for ForEdge {
    fn handler(&self, number: u64) -> Arc<dyn Handler> {
        Arc::new(FromEdge::new(&self.0, number))
    }

    fn arrived(&self, peer: Peer, number: u64) -> BoxFuture<()> {
        let edge = self.0.edge.clone();
        Box::pin(async move { edge.serve(peer, number).await })
    }
}

/// Makes a call of the apps: `{ method, args }`. The answer is what the call answers.
pub const CALL: &str = "ctl.call";
/// The names of every call that is answered.
pub const METHODS: &str = "ctl.methods";
/// A snapshot for the local command line only. Never registered as a client method.
pub const SHOW: &str = "ctl.show";

/// A command line of the person's, on this computer.
struct ForCommands {
    assembly: Arc<Assembly>,
    stop: CancellationToken,
    started: Instant,
    opened: watch::Receiver<bool>,
}

impl Serves for ForCommands {
    fn handler(&self, _number: u64) -> Arc<dyn Handler> {
        Arc::new(Commands { assembly: self.assembly.clone(), stop: self.stop.clone(), started: self.started, opened: self.opened.clone() })
    }

    fn arrived(&self, _peer: Peer, _number: u64) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

struct Commands {
    assembly: Arc<Assembly>,
    stop: CancellationToken,
    started: Instant,
    opened: watch::Receiver<bool>,
}

impl Handler for Commands {
    fn request(&self, asked: Incoming, cancel: CancellationToken) -> BoxFuture<std::result::Result<Box<RawValue>, RpcError>> {
        let (assembly, stop, started, mut opened) = (self.assembly.clone(), self.stop.clone(), self.started, self.opened.clone());
        Box::pin(async move {
            let given: Value = asked.parse()?;
            match asked.method.as_str() {
                CALL => {
                    if opened.wait_for(|opened| *opened).await.is_err() {
                        return Err(RpcError::coded("CLOSED", "Botkins is closing."));
                    }
                    let args = given.at("args").as_array().cloned().unwrap_or_default().into();
                    let caller = Caller { person: OWNER.into(), device: None };
                    let call = Call { ws: assembly.ws.clone(), method: given.text("method").unwrap_or_default().into(), args, caller, cancel };
                    match assembly.ws.call(call).await {
                        Ok(value) => reply(&value),
                        Err(error) => {
                            if error.is_system() {
                                tracing::warn!("{}: {}", given.text("method").unwrap_or_default(), error.message());
                            }
                            Err(RpcError { message: error.shown().into(), code: error.code().map(str::to_owned), data: None })
                        }
                    }
                }
                METHODS => {
                    let shown: Vec<&str> = assembly.ws.registry().shown().iter().map(|field| field.name).collect();
                    reply(&json!({"methods": assembly.ws.registry().methods(), "shown": shown, "missing": assembly.ws.missing_features()}))
                }
                SHOW => {
                    let ws = &assembly.ws;
                    let names = given.texts("names");
                    let mut view = Map::new();
                    {
                        let state = ws.read();
                        for field in ws.registry().shown() {
                            if names.is_empty() || names.contains(&field.name) {
                                view.insert(field.name.into(), (field.make)(ws, &state));
                            }
                        }
                        if let Some(id) = given.text("chat") {
                            let chat = state.chat(id).ok_or_else(|| RpcError::coded("NO_CHAT", "This chat is no longer here."))?;
                            let count = given.at("last").as_u64().unwrap_or(20).min(100) as usize;
                            let tail = chat.messages.since(chat.messages.len().saturating_sub(count));
                            let messages = tail.map(|message| Value::Object(message.to_map())).collect();
                            let run = ws.active.get(id).and_then(|turn| state.run(&turn.run_id));
                            view.insert("chat".into(), Value::Object(assembly.engine.chat_shown(ws, &state, chat)));
                            view.insert("messages".into(), Value::Array(messages));
                            view.insert("run".into(), run.map_or(Value::Null, |run| assembly.engine.run_shown(ws, run)));
                        }
                    }
                    reply(&view)
                }
                bk_proto::ctl::STATUS => {
                    let state = assembly.ws.read();
                    let mut status = Map::new();
                    status.insert("version".into(), assembly.ws.version().into());
                    status.insert("dataDir".into(), assembly.ws.dir().to_string_lossy().into());
                    status.insert("uptimeMs".into(), (started.elapsed().as_millis() as u64).into());
                    status.insert("harness".into(), assembly.harness.is_connected().into());
                    status.insert("bots".into(), state.bots().len().into());
                    status.insert("chats".into(), state.chats().len().into());
                    status.insert("working".into(), assembly.ws.active.all().len().into());
                    if let Some(most) = bk_base::os::most_files() {
                        status.insert("fileLimit".into(), most.into());
                    }
                    reply(&status)
                }
                // Two parts that wait for each other, for a test: this never lets go of the state.
                #[cfg(debug_assertions)]
                "debug.stick" => {
                    let _held = assembly.ws.write();
                    loop {
                        std::thread::park();
                    }
                }
                bk_proto::ctl::SHUTDOWN => {
                    crate::terminal::note_stop(given.text("reason").unwrap_or_default());
                    stop.cancel();
                    reply(&true)
                }
                other => Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown command: {other}"))),
            }
        })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}
