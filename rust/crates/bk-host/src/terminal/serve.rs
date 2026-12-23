//! The headless host: what `botkins serve` does in the workspace's process. Follows
//! `terminal/serve.mjs`: the settings and the log first, then the workspace, the phone link as the
//! settings say, the control socket, and the same order back down.

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Result, Value, json};
use bk_care::updates::Updater;
use bk_control::{
    Control,
    config::{load_config, read, save_config, with_setting},
    logs::{Log, Sinks},
    paths::{Paths, Settings, terminal_paths},
};
use bk_core::{Headless, Host};
use bk_credentials::keystore::{KeyStore, OpenOptions, SystemSecurity, open_key_store};
use bk_linkhost::host::LinkEvent;
use bk_rt::RoleContext;
use bk_service::serve::{LinkLine, STOP_WAIT, key_source, link_settings, own_config_file, ready_lines, starting_line};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::{EnvFilter, fmt::MakeWriter};

use super::{Hosted, Kind, REASON, note_stop, updates::HeadlessUpdates};
use crate::{
    assemble::{AppParts, Assembly, LinkSetting},
    workspace_role::{self, WorkspaceRole},
};

/// How long the start waits for the process at the network's edge, which phones are listened for by.
const EDGE_WAIT: Duration = Duration::from_secs(10);

/// What the supervisor says of this start.
pub struct Options {
    /// A trial keeps its keys in files of its own folder, is not announced and uses no relay.
    pub trial: bool,
    /// A key source that was named for this start, or "auto".
    pub key_source: String,
    pub incomplete: bool,
}

/// The settings of the running service, and what follows when they change.
pub struct Service {
    paths: Paths,
    log: Arc<Log>,
    keys: OnceLock<Value>,
    config: Mutex<Value>,
    assembly: OnceLock<Weak<Assembly>>,
    control: OnceLock<Weak<Control>>,
    stop: CancellationToken,
    /// The port that was last said to be listened on.
    said_port: Mutex<Option<u64>>,
}

fn text(config: &Value, key: &str) -> String {
    read(config, key).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn flag(config: &Value, key: &str) -> bool {
    read(config, key) == Some(&json!(true))
}

fn number(config: &Value, key: &str) -> u64 {
    read(config, key).and_then(Value::as_u64).unwrap_or(0)
}

fn list(config: &Value, key: &str) -> Vec<String> {
    read(config, key).and_then(Value::as_array).into_iter().flatten().filter_map(|item| item.as_str().map(str::to_owned)).collect()
}

impl Service {
    pub(super) fn config(&self) -> Value {
        self.config.lock().clone()
    }

    pub(super) fn keys(&self) -> Option<Value> {
        self.keys.get().cloned()
    }

    pub(super) fn log(&self) -> Arc<Log> {
        self.log.clone()
    }

    /// Something a command line or a dashboard shows changed outside the workspace.
    pub(super) fn changed(&self) {
        if let Some(control) = self.control.get().and_then(Weak::upgrade) {
            control.changed();
        }
    }

    pub(super) fn stop(&self, reason: &str) {
        note_stop(reason);
        self.stop.cancel();
    }

    fn save(&self, next: &Value) -> Result<Value> {
        let saved = save_config(&self.paths.config, next).map_err(|unusable| Error::new(unusable.message))?;
        *self.config.lock() = saved.clone();
        Ok(saved)
    }

    /// Saves one setting that was changed from a phone, when it says something new.
    fn keep(&self, key: &str, value: Value) -> Result<()> {
        let config = self.config();
        if read(&config, key) != Some(&value) {
            self.save(&with_setting(&config, key, value)?)?;
        }
        Ok(())
    }

    /// Saves a whole config and makes the running host agree with it.
    pub(super) async fn set_config(&self, next: Value) -> Result<()> {
        let before = self.config();
        let saved = self.save(&next)?;
        self.agree(&before, &saved).await;
        Ok(())
    }

    /// Switches one setting on or off for whoever asked the running host (a phone). It is saved when
    /// this returns; what runs agrees with it soon after.
    pub(super) fn choose(self: &Arc<Self>, key: &'static str, on: bool) {
        let before = self.config();
        match with_setting(&before, key, json!(on)).and_then(|next| self.save(&next)) {
            Ok(saved) => {
                let this = self.clone();
                tokio::spawn(async move { this.agree(&before, &saved).await });
            }
            Err(error) => self.log.error(&format!("{key}: {}", error.message())),
        }
    }

    /// Makes the running host agree with a config that was just saved.
    async fn agree(&self, before: &Value, saved: &Value) {
        let Some(assembly) = self.assembly.get().and_then(Weak::upgrade) else { return };
        // `telemetry.enabled: false` stops usage and diagnostics now: what waits is dropped.
        assembly.care.telemetry.recheck();
        self.apply(&assembly, saved).await;
        // Preview builds turned on or off (here, by `botkins config`, or from a phone): look again now.
        if flag(before, "updates.preview") != flag(saved, "updates.preview")
            && let Some(updates) = &assembly.care.updates
        {
            updates.look_again();
        }
        assembly.linked.profile.config_saved(flag(before, "link.enabled"), flag(saved, "link.enabled"));
        self.changed();
    }

    /// Makes the running link agree with the settings. What only a start picks up is left for the next one.
    async fn apply(&self, assembly: &Assembly, config: &Value) {
        self.log.set_level(&text(config, "logs.level"));
        if let Some(updates) = assembly.care.updates.clone() {
            if flag(config, "updates.auto") {
                // Switched on while a newer release is already known: install now; otherwise check.
                updates.auto_install();
                if updates.state().get("status") != Some(&json!("available")) {
                    tokio::spawn(async move {
                        let _ = updates.check().await;
                    });
                }
            } else {
                updates.stop_auto();
            }
        }
        let host = &assembly.linked.host;
        if host.store.read(|data| data.locked.is_some()) {
            return self.log.error("The phone link's key can't be opened with this host key, so phone access stays off. Run `botkins doctor`.");
        }
        let name = text(config, "name");
        if !name.is_empty()
            && host.store.read(|data| data.name != name)
            && let Err(error) = host.set_name(&json!(name))
        {
            self.log.error(&format!("Phone link: {}", error.message()));
        }
        let (url, relay) = (text(config, "relay.url"), flag(config, "relay.enabled"));
        if (host.relay_url() != url || host.store.read(|data| data.relay.enabled) != relay)
            && let Err(error) = host.set_relay(Some(relay), Some(&json!(url)))
        {
            self.log.error(&format!("Phone link: {}", error.message()));
        }
        let wanted = flag(config, "link.enabled");
        let status = host.status();
        if status.get("enabled") == Some(&json!(wanted)) && (!wanted || status.get("listening") == Some(&json!(true))) {
            return self.say_listening(&status);
        }
        if wanted {
            // The process at the network's edge is another one, and may still be on its way.
            let mut arrivals = assembly.linked.edge().arrivals();
            let _ = tokio::time::timeout(EDGE_WAIT, arrivals.wait_for(Option::is_some)).await;
        }
        if let Err(error) = host.set_enabled(wanted).await {
            let more = if error.code() == Some("EADDRINUSE") {
                format!(" Something else is using port {}. Choose another with `botkins config set link.port`.", number(config, "link.port"))
            } else {
                String::new()
            };
            self.log.error(&format!("Phone link: {}{more}", error.message()));
        }
        self.say_listening(&host.status());
    }

    /// The line of a listener that opened, once for each.
    fn say_listening(&self, status: &Value) {
        let port = status.get("port").and_then(Value::as_u64).filter(|_| status.get("listening") == Some(&json!(true)));
        let before = std::mem::replace(&mut *self.said_port.lock(), port);
        if let Some(port) = port.filter(|_| before != port) {
            self.log.info(&format!("link listening on {port}"));
        }
    }

    /// What a phone changes about this host is kept in the config, or the next start would undo it.
    fn follow(self: &Arc<Self>, assembly: &Arc<Assembly>) {
        let (service, linked) = (Arc::downgrade(self), Arc::downgrade(&assembly.linked));
        assembly.linked.host.on_event(Arc::new(move |event| {
            let Some(service) = service.upgrade() else { return };
            match event {
                LinkEvent::Renamed(name) => {
                    if let Err(error) = service.keep("name", json!(name)) {
                        service.log.error(&format!("Host rename: {}", error.message()));
                    }
                    if let Some(linked) = linked.upgrade()
                        && linked.profile.manager.token().is_some()
                    {
                        let (manager, log) = (linked.profile.manager.clone(), service.log());
                        tokio::spawn(async move {
                            if let Err(error) = manager.bind_after_event().await {
                                log.error(&format!("Profile bind: {}", error.message()));
                            }
                        });
                    }
                    service.changed();
                }
                LinkEvent::RelaySetting(enabled) => {
                    if let Err(error) = service.keep("relay.enabled", json!(enabled)) {
                        service.log.error(&format!("Relay setting: {}", error.message()));
                    }
                }
                _ => {}
            }
        }));
    }
}

/// The host around the workspace: no window, and a log where the app would put up a box.
struct Machine {
    headless: Headless,
    /// "Packaged" is what makes the workspace look for a new release by itself now and then.
    packaged: bool,
    log: Arc<Log>,
}

impl Host for Machine {
    fn packaged(&self) -> bool {
        self.packaged
    }
    fn info(&self) -> Value {
        self.headless.info()
    }
    fn display(&self) -> Value {
        self.headless.display()
    }
    fn show_error(&self, title: &str, text: &str) {
        self.log.info(&format!("{title}: {text}"));
    }
}

/// What the features say by `tracing` goes into the host's log, as the app's console does.
#[derive(Clone)]
struct IntoLog(Arc<Log>);

struct Said {
    log: Arc<Log>,
    level: &'static str,
    text: Vec<u8>,
}

impl std::io::Write for Said {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.text.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Drop for Said {
    fn drop(&mut self) {
        self.log.write(self.level, &String::from_utf8_lossy(&self.text));
    }
}

impl<'a> MakeWriter<'a> for IntoLog {
    type Writer = Said;

    fn make_writer(&'a self) -> Said {
        Said { log: self.0.clone(), level: "info", text: Vec::new() }
    }

    fn make_writer_for(&'a self, meta: &tracing::Metadata<'_>) -> Said {
        let level = match *meta.level() {
            tracing::Level::ERROR | tracing::Level::WARN => "error",
            tracing::Level::INFO => "info",
            _ => "debug",
        };
        let mut said = self.make_writer();
        said.level = level;
        said
    }
}

fn log_into(log: &Arc<Log>) {
    let filter = EnvFilter::try_from_env("BOTKINS_LOG").unwrap_or_else(|_| EnvFilter::new("warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(IntoLog(log.clone()))
        .without_time()
        .with_level(false)
        .with_target(false)
        .with_ansi(false)
        .log_internal_errors(false)
        .try_init();
}

/// The port as the link takes it. One that is out of range is left to the link to choose.
fn port(wanted: u64) -> Option<u16> {
    u16::try_from(wanted).ok().filter(|port| *port > 0)
}

/// Runs the headless host until `stop` ends. Everything is saved when it returns. An error is a
/// host that could not start, which it has said.
pub async fn run(ctx: RoleContext, options: Options, stop: CancellationToken) -> Result<()> {
    bk_state::end_on_a_half_change();
    let version = env!("BOTKINS_VERSION").to_owned();
    // The process that started this one says which socket it is.
    let socket = std::env::var("BOTKINS_SOCKET").ok();
    let paths = terminal_paths(&Settings::from_environment(Some(ctx.paths.root.to_string_lossy().into_owned()), socket));
    for folder in [&paths.root, &paths.run_dir] {
        bk_control::control::own_folder(folder)?;
    }
    // A config file written by hand is made the service's own to read, like everything else here.
    own_config_file(&paths.config);
    let config = load_config(&paths.config).map_err(|unusable| Error::new(unusable.message))?;
    let quiet = std::env::var("BOTKINS_QUIET").is_ok_and(|value| value == "1");
    let out: Option<bk_control::logs::Out> = (!quiet).then(|| {
        Box::new(|line: &str| {
            use std::io::Write as _;
            // Nobody may be reading any more, which must not end the host.
            let _ = std::io::stdout().write_all(line.as_bytes());
        }) as bk_control::logs::Out
    });
    let lines = usize::try_from(number(&config, "logs.lines")).unwrap_or(usize::MAX);
    let log = Log::new(Sinks { file: Some(paths.log_file.clone()), out }, lines, &text(&config, "logs.level"));
    log_into(&log);
    let started = serve(ctx, options, stop, paths, config, log.clone(), version).await;
    if let Err(error) = &started {
        log.error(&format!("Botkins could not start: {}", error.message()));
    }
    started
}

async fn serve(ctx: RoleContext, options: Options, stop: CancellationToken, paths: Paths, config: Value, log: Arc<Log>, version: String) -> Result<()> {
    let Options { trial, key_source: named, incomplete } = options;
    log.info(&starting_line(&version, &paths.root));
    let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
    let service = Arc::new(Service {
        paths: paths.clone(),
        log: log.clone(),
        keys: OnceLock::new(),
        config: Mutex::new(config.clone()),
        assembly: OnceLock::new(),
        control: OnceLock::new(),
        stop: stop.clone(),
        said_port: Mutex::new(None),
    });
    // A trial keeps its keys in files in its own folder, as the desktop app's does.
    let source = if named == "auto" { key_source(&env, &text(&config, "secrets.source")) } else { named };
    let keys: Option<Arc<dyn KeyStore>> = if trial || source == "none" {
        None
    } else {
        let mut open = OpenOptions::new(&paths.data_dir);
        open.source = source;
        open.key_file = Some(text(&config, "secrets.keyFile")).filter(|file| !file.is_empty()).map(PathBuf::from);
        let store = open_key_store(&open, &SystemSecurity).await?;
        let _ = service.keys.set(json!({"source": store.source, "where": store.location}));
        Some(Arc::new(store))
    };
    let (wanted_port, addresses) = link_settings(&env, number(&config, "link.port"), &list(&config, "link.addresses"));
    let link = LinkSetting {
        port: port(wanted_port),
        bind: env.get("BOTKINS_LINK_BIND").cloned(),
        own_relay: flag(&config, "relay.own"),
        relay: None,
        addresses,
        announce: Some(!trial && flag(&config, "link.announce")),
    };
    let updates = HeadlessUpdates::new(&service, &version, paths.root.clone(), paths.data_dir.clone());
    let settings = Arc::downgrade(&service);
    let app = AppParts {
        updater: Some(updates.clone() as Arc<dyn Updater>),
        power: None,
        // The config's `telemetry.enabled: false` keeps usage and diagnostics off for good.
        telemetry_config: Some(Arc::new(move || settings.upgrade().map(|service| flag(&service.config(), "telemetry.enabled")))),
    };
    let host = Arc::new(Machine { headless: Headless { version: version.clone() }, packaged: !trial && flag(&config, "updates.check"), log: log.clone() });
    let role = WorkspaceRole { host, version, keys, incomplete, trial, link, app };
    let running = workspace_role::start(ctx, role, stop.clone()).await?;
    let assembly = running.assembly.clone();
    let _ = service.assembly.set(Arc::downgrade(&assembly));
    if let Some(state) = &assembly.care.updates {
        updates.bind(state);
    }
    let hosted = Hosted::new(assembly.clone(), Kind::Service(service.clone()), log.clone(), Some(paths.clone()));
    // The owner can rename this host, or switch the relay, from another device.
    // Offline changes of the config are applied before any socket is open with a stale choice.
    service.apply(&assembly, &config).await;
    service.follow(&assembly);
    let control = bk_control::install(&assembly.ws, bk_control::Options::new(hosted.clone()));
    hosted.set_control(&control);
    let _ = service.control.set(Arc::downgrade(&control));
    let listening = match control.listen(&paths.socket).await {
        Ok(listening) => listening,
        Err(error) => {
            control.stop();
            let _ = running.stop().await;
            return Err(error);
        }
    };
    let status = assembly.linked.host.status();
    let line = LinkLine {
        listening: status.get("listening") == Some(&json!(true)),
        port: status.get("port").and_then(Value::as_u64).unwrap_or(0),
        relay_enabled: status.get("relay").and_then(|relay| relay.get("enabled")) == Some(&json!(true)),
        devices: status.get("devices").and_then(Value::as_array).map_or(0, Vec::len),
    };
    for said in ready_lines(&paths.socket, &line) {
        log.info(&said);
    }
    if let Err(error) = assembly.inbox.listen_from_env(&assembly.ws, trial).await {
        log.error(&format!("External Inbox unavailable: {error}"));
    }
    stop.cancelled().await;
    log.info(&format!("Botkins is stopping ({}).", REASON.get().map_or("stopping", String::as_str)));
    // The socket first, so nothing new comes in, then the workspace.
    listening.close().await;
    control.stop();
    hosted.close().await;
    updates.stop();
    assembly.linked.fleet.stop_all();
    drop((hosted, assembly));
    // A provider that doesn't answer must not hold the service past its service manager's patience.
    match tokio::time::timeout(STOP_WAIT, tokio::spawn(running.stop())).await {
        Ok(Ok(Err(error))) => log.error(&format!("The workspace could not be saved: {}", error.message())),
        Ok(Err(error)) => log.error(&format!("The workspace could not be saved: {error}")),
        Ok(Ok(Ok(()))) | Err(_) => {}
    }
    log.info("Stopped.");
    Ok(())
}
