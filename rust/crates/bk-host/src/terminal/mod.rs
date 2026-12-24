//! The host as the control socket of the `botkins` command line reads it (`bk_control::Terminal`),
//! for the desktop app and for `botkins serve`. Each part answers from the feature that keeps it,
//! so the command line and the window say the same.

mod agents;
#[cfg(unix)]
pub mod launch;
#[cfg(windows)]
#[path = "launch_windows.rs"]
pub mod launch;
mod link;
mod rules;
#[cfg(unix)]
pub mod serve;
mod signins;
#[cfg(unix)]
mod updates;

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Result, Value, json, now_ms};
use bk_control::{
    AgentFiles, Control, PhoneLink, Profile, RemoteHosts, Schedules, Scripting, SignIns, TaskBoard, Terminal, Updates,
    logs::Log,
    paths::{Paths, Settings, terminal_paths},
};
use bk_core::{BoxFuture, Workspace};

use crate::assemble::Assembly;

/// How long a check that a bot's shell finds the command takes at most.
const REACH_WAIT: Duration = Duration::from_secs(20);

/// Why the host is stopping: a signal's name, or what asked. The first reason stands.
static REASON: OnceLock<String> = OnceLock::new();

/// Notes why the host stops, for the log's last lines.
pub fn note_stop(reason: &str) {
    if !reason.is_empty() {
        let _ = REASON.set(reason.to_owned());
    }
}

/// What is under the control socket: the app's window, or `botkins serve` with its config file.
/// There is no `serve` on Windows.
pub(crate) enum Kind {
    App,
    #[cfg(unix)]
    Service(Arc<serve::Service>),
}

/// The running host, for the calls of the control socket.
pub struct Hosted {
    assembly: Arc<Assembly>,
    kind: Kind,
    log: Arc<Log>,
    paths: Option<Paths>,
    started: i64,
    signins: Arc<signins::Sessions>,
    /// The socket's calls, told when something outside the workspace changed.
    control: OnceLock<Weak<Control>>,
}

impl Hosted {
    fn new(assembly: Arc<Assembly>, kind: Kind, log: Arc<Log>, paths: Option<Paths>) -> Arc<Self> {
        let signins = signins::Sessions::new(&assembly);
        Arc::new(Self { assembly, kind, log, paths, started: now_ms(), signins, control: OnceLock::new() })
    }

    /// Ends every sign-in (the host is stopping).
    #[cfg(unix)]
    async fn close(&self) {
        self.signins.close().await;
    }

    fn set_control(&self, control: &Arc<Control>) {
        let _ = self.control.set(Arc::downgrade(control));
    }

    fn ws(&self) -> &Arc<Workspace> {
        &self.assembly.ws
    }
}

/// The desktop app's control socket, once the workspace is open. It never keeps the app from starting.
pub async fn open_in_app(assembly: &Arc<Assembly>, root: &Path) -> Option<bk_control::start::AppControl> {
    let file = root.join("logs").join("botkins.log");
    let log = Log::new(bk_control::logs::Sinks { file: Some(file), out: Some(Box::new(|line| eprint!("{line}"))) }, 1000, "info");
    let paths = terminal_paths(&Settings::from_environment(Some(root.to_string_lossy().into_owned()), None));
    let hosted = Hosted::new(assembly.clone(), Kind::App, log, Some(paths));
    let started = bk_control::start::start_app_control(&assembly.ws, hosted.clone(), root, &|line| eprintln!("{line}")).await;
    if let Some(started) = &started {
        hosted.set_control(&started.control);
    }
    started
}

impl Terminal for Hosted {
    fn version(&self) -> String {
        self.ws().version().to_owned()
    }

    fn started(&self) -> i64 {
        self.started
    }

    fn paths(&self) -> Option<Paths> {
        self.paths.clone()
    }

    fn data_dir(&self) -> Option<PathBuf> {
        Some(self.ws().dir().to_owned())
    }

    fn in_app(&self) -> bool {
        matches!(self.kind, Kind::App)
    }

    fn log(&self) -> Arc<Log> {
        self.log.clone()
    }

    fn config(&self) -> Result<Value> {
        match &self.kind {
            #[cfg(unix)]
            Kind::Service(service) => Ok(service.config()),
            Kind::App => Ok(bk_control::config::defaults()),
        }
    }

    fn set_config(&self, config: Value) -> BoxFuture<Result<()>> {
        // Only the service writes a config file, and Windows has no service.
        #[cfg(not(unix))]
        let _ = config;
        match &self.kind {
            #[cfg(unix)]
            Kind::Service(service) => {
                let service = service.clone();
                let changed = self.control.get().cloned();
                Box::pin(async move {
                    service.set_config(config).await?;
                    if let Some(control) = changed.and_then(|control| control.upgrade()) {
                        control.changed();
                    }
                    Ok(())
                })
            }
            Kind::App => Box::pin(async { Err(Error::coded("UNSUPPORTED", "The desktop app has no config file.")) }),
        }
    }

    fn keys(&self) -> Option<Value> {
        match &self.kind {
            #[cfg(unix)]
            Kind::Service(service) => service.keys(),
            Kind::App => self.ws().host.packaged().then(|| json!({"source": "keychain", "where": "system keychain"})),
        }
    }

    fn stop(&self, reason: &str) {
        match &self.kind {
            #[cfg(unix)]
            Kind::Service(service) => service.stop(reason),
            // The app's host is stopped by the app, not by a command.
            Kind::App => {
                let _ = reason;
            }
        }
    }

    fn changed(&self) {
        if let Some(control) = self.control.get().and_then(Weak::upgrade) {
            control.changed();
        }
    }

    fn link(&self) -> Arc<dyn PhoneLink> {
        Arc::new(link::Phones(self.assembly.clone()))
    }

    fn signins(&self) -> Arc<dyn SignIns> {
        self.signins.clone()
    }

    fn parse_tools(&self, text: &str) -> Result<Vec<Value>> {
        let text = Value::String(text.to_owned());
        let parsed = bk_mcp::servers::parse_servers(&text, None, &mut |_, _, value, _, _| Ok(value.to_owned()))?;
        Ok(parsed.into_iter().map(|one| Value::Object(one.server)).collect())
    }

    fn schedules(&self) -> Option<Arc<dyn Schedules>> {
        Some(Arc::new(rules::Rules(self.assembly.clone())))
    }

    fn scripts(&self) -> Arc<dyn Scripting> {
        Arc::new(rules::Scripts(self.assembly.clone()))
    }

    fn agent_files(&self) -> Arc<dyn AgentFiles> {
        Arc::new(agents::Files(self.assembly.clone()))
    }

    fn updates(&self) -> Option<Arc<dyn Updates>> {
        let updates = self.assembly.care.updates.clone()?;
        Some(Arc::new(link::AppUpdate(updates)))
    }

    fn remote(&self) -> Option<Arc<dyn RemoteHosts>> {
        Some(Arc::new(link::Computers(self.assembly.linked.fleet.clone())))
    }

    fn task_board(&self) -> Option<Arc<dyn TaskBoard>> {
        Some(Arc::new(bk_control::Board(self.assembly.board.tasks.clone())))
    }

    fn profile(&self) -> Option<Arc<dyn Profile>> {
        Some(Arc::new(link::Account(self.assembly.linked.profile.manager.clone())))
    }

    fn reach(&self) -> bk_core::BoxFuture<Value> {
        Box::pin(async {
            let env: BTreeMap<String, String> = std::env::vars().collect();
            bk_service::reach::check_reach(&env, std::process::id(), REACH_WAIT).await.to_value()
        })
    }

    fn script_text(&self, name: &str) -> Option<String> {
        rules::script_text(&self.assembly, name)
    }

    fn vault(&self) -> Value {
        let vault = self.assembly.secure.vault.0.lock();
        let mut shown = bk_base::Map::new();
        shown.insert("locked".into(), json!(vault.locked()));
        if let Some(reason) = vault.reason() {
            shown.insert("reason".into(), json!(reason.as_str()));
        }
        shown.insert("entries".into(), json!(vault.list().len()));
        Value::Object(shown)
    }

    fn node_host(&self) -> Value {
        self.assembly.node.view_now()
    }

    fn shared_projects(&self) -> Vec<String> {
        let state = self.ws().read();
        let shared = state.key("nodeHost").get("sharedProjects").and_then(Value::as_array);
        shared.into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect()
    }

    fn normalize_hook(&self, input: &Value, before: &bk_base::Map) -> Result<bk_base::Map> {
        bk_plugins::hooks::normalize_hook(input, before)
    }

    fn compaction(&self, chat: &str) -> Option<Value> {
        self.assembly.engine.compactions_shown().get(chat).cloned()
    }

    fn health(&self) -> Option<Value> {
        Some(self.assembly.care.health(self.ws()))
    }

    fn disk_problems(&self) -> Option<Value> {
        Some(Value::Array(self.assembly.care.disk.problems()))
    }
}
