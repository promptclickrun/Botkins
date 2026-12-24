//! What `botkins serve` does around the workspace, as functions the host's start can call.
//! Follows `desktop/desktop/terminal/serve.mjs`.
//!
//! The JavaScript service built the workspace itself, in one function. In the Rust host the program is
//! several processes (`bk-host`: `main`, `supervisor`, `workspace_role`), and the workspace is started
//! by them. What is left of `serve.mjs` is what goes around it, and it is here:
//!
//! ```text
//! before it starts    own_config_file, providers_env, key_source, link_settings,
//!                     starting_line                                   (the first things serve did)
//! when it is up       apply (the running link agrees with the settings), ready_lines,
//!                     reach (crate::reach::prepare_reach), the watchdog (crate::watchdog)
//! when it stops       Stopper::stop (the socket first, then the workspace, at most 8 s)
//! ```
//!
//! The data folders are made by `bk_control::control::own_folder`; the settings are read and written
//! by `bk_control::config`; the control socket is `bk_control::socket`. None of that is repeated here.

use std::{
    collections::BTreeMap,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    sync::Arc,
    time::Duration,
};

use regex::Regex;
use tokio::sync::OnceCell;

use crate::{install::BoxFuture, watchdog};

/// A config file written by hand is made the service's own to read, like everything else here:
/// group and others lose any access it gave them. A file that isn't there is no reason to fail:
/// every setting is at its default.
pub fn own_config_file(file: &Path) {
    if std::fs::metadata(file).is_ok_and(|meta| meta.mode() & 0o077 != 0) {
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
}

/// `BOTKINS_PROVIDERS` for the workspace, from `providers.only` of the settings, when it names any.
pub fn providers_env(only: &[String], env: &mut BTreeMap<String, String>) {
    if !only.is_empty() {
        env.insert("BOTKINS_PROVIDERS".into(), only.join(","));
    }
}

/// Where the host key comes from. The service file may say (`BOTKINS_KEY_SOURCE`): that wins over the setting.
pub fn key_source(env: &BTreeMap<String, String>, setting: &str) -> String {
    env.get("BOTKINS_KEY_SOURCE").filter(|source| !source.is_empty()).cloned().unwrap_or_else(|| setting.to_owned())
}

/// The phone link's settings for this start: its port and the more addresses it names.
///
/// For a container, whose own address no phone can reach: `BOTKINS_PAIR_ADDRESS` adds the server's
/// address for this start, and `BOTKINS_LINK_PORT` sets the port, which has to be the one the
/// container publishes (a phone uses the link's own port at every address).
pub fn link_settings(env: &BTreeMap<String, String>, port: u64, addresses: &[String]) -> (u64, Vec<String>) {
    let port = env
        .get("BOTKINS_LINK_PORT")
        .filter(|text| text.len() <= 5 && !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|text| text.parse().ok())
        .unwrap_or(port);
    let mut hosts: Vec<String> = addresses.to_vec();
    if let Some(address) = env.get("BOTKINS_PAIR_ADDRESS").filter(|address| !address.is_empty()) {
        let cut = Regex::new(r":[0-9]+$").map_or_else(|_| address.clone(), |tail| tail.replace(address, "").into_owned());
        hosts.push(cut);
    }
    (port, hosts)
}

/// Whether the workspace is to keep the stacks of a stall: in the packaged service, unless the person said.
pub fn stall_stacks(managed: bool, env: &BTreeMap<String, String>) -> bool {
    managed && !env.contains_key("BOTKINS_STALL_STACKS")
}

/// Whether the watchdog runs: in the packaged service only, and not when `BOTKINS_HOST_WATCHDOG` is 0.
pub fn watchdog_wanted(trial: bool, env: &BTreeMap<String, String>) -> bool {
    !trial && watchdog::managed_here(env) && env.get("BOTKINS_HOST_WATCHDOG").is_none_or(|value| value != "0")
}

/// Whether a bot's shell gets the `botkins` command and `BOTKINS_SOCKET`. It changes the environment,
/// so a trial run (the tests, which share one process) leaves it off unless it asks.
pub fn reach_wanted(trial: bool, asked: Option<bool>) -> bool {
    asked.unwrap_or(!trial)
}

/// The first line of the log.
pub fn starting_line(version: &str, root: &Path) -> String {
    format!("Botkins {version} terminal host starting. Data folder: {}", root.display())
}

/// How the phone link stands, for the lines said when the service is ready.
#[derive(Clone, Debug)]
pub struct LinkLine {
    pub listening: bool,
    pub port: u64,
    pub relay_enabled: bool,
    pub devices: usize,
}

/// The lines said once everything listens: where the control socket is and how the phone link
/// stands, and how to pair a phone when none is.
pub fn ready_lines(socket: &Path, link: &LinkLine) -> Vec<String> {
    let relay = if link.relay_enabled { ", relay on" } else { "" };
    let tail = if link.listening { format!(". Phone link on port {}{relay}.", link.port) } else { ". Phone access is off.".to_owned() };
    let mut lines = vec![format!("Ready. Control socket: {}{tail}", socket.display())];
    if link.devices == 0 && link.listening {
        lines.push("No phone is paired yet. Run `botkins pair` to show a pairing code.".to_owned());
    }
    lines
}

// ── Making the running link agree with the settings ────────────────────────────────────────────

/// What a running phone link is asked.
pub trait LinkControl: Send + Sync {
    /// The link's key can't be opened with this host key.
    fn locked(&self) -> bool;
    fn name(&self) -> String;
    fn set_name(&self, name: &str);
    fn relay_url(&self) -> String;
    fn relay_enabled(&self) -> bool;
    fn set_relay(&self, enabled: bool, url: &str);
    fn enabled(&self) -> bool;
    fn listening(&self) -> bool;
    /// Switches the link on or off. Fails with the words, and whether the port was already in use.
    fn set_enabled(&self, on: bool) -> BoxFuture<'_, Result<(), LinkFailure>>;
    /// Tells the network the link is there (or not).
    fn announce(&self);
}

/// Why the link would not switch.
#[derive(Clone, Debug)]
pub struct LinkFailure {
    pub message: String,
    /// `EADDRINUSE`.
    pub address_in_use: bool,
}

/// The update service, as the settings reach it.
pub trait UpdatesControl: Send + Sync {
    fn auto_install(&self);
    /// Is a newer release known already?
    fn available(&self) -> bool;
    /// Looks for one now. Not waited for.
    fn check(&self);
    fn stop_auto(&self);
}

/// The settings `apply` reads.
#[derive(Clone, Debug)]
pub struct Settings {
    pub log_level: String,
    pub updates_auto: bool,
    pub name: String,
    pub relay_url: String,
    pub relay_enabled: bool,
    pub link_enabled: bool,
    pub link_port: u64,
}

/// Makes the running link agree with the settings. What only a start picks up is left for the next one.
pub async fn apply(settings: &Settings, link: &dyn LinkControl, updates: Option<&dyn UpdatesControl>, set_level: &dyn Fn(&str), log_error: &dyn Fn(&str)) {
    set_level(&settings.log_level);
    // Switched on while a newer release is already known: install now; otherwise check immediately.
    match updates {
        Some(updates) if settings.updates_auto => {
            updates.auto_install();
            if !updates.available() {
                updates.check();
            }
        }
        Some(updates) => updates.stop_auto(),
        None => {}
    }
    if link.locked() {
        return log_error("The phone link's key can't be opened with this host key, so phone access stays off. Run `botkins doctor`.");
    }
    if !settings.name.is_empty() && link.name() != settings.name {
        link.set_name(&settings.name);
    }
    if link.relay_url() != settings.relay_url || link.relay_enabled() != settings.relay_enabled {
        link.set_relay(settings.relay_enabled, &settings.relay_url);
    }
    if link.enabled() != settings.link_enabled || (settings.link_enabled && !link.listening()) {
        match link.set_enabled(settings.link_enabled).await {
            Ok(()) => link.announce(),
            Err(error) => {
                let more = if error.address_in_use {
                    format!(" Something else is using port {}. Choose another with `botkins config set link.port`.", settings.link_port)
                } else {
                    String::new()
                };
                log_error(&format!("Phone link: {}{more}", error.message));
            }
        }
    }
}

// ── Stopping ───────────────────────────────────────────────────────────────────────────────────

/// The steps of a stop, each as the host does it.
pub trait Stopping: Send + Sync {
    fn log(&self, line: &str);
    fn stop_watchdog(&self);
    /// Closes the control socket, so nothing new comes in.
    fn close_socket(&self) -> BoxFuture<'_, ()>;
    fn close_sign_ins(&self) -> BoxFuture<'_, ()>;
    fn stop_remote(&self);
    /// Stops the workspace.
    fn stop_runtime(&self) -> BoxFuture<'_, ()>;
    fn restore_console(&self);
}

/// How long the workspace has to stop: a provider that doesn't answer must not hold the service past
/// its service manager's patience.
pub const STOP_WAIT: Duration = Duration::from_secs(8);

/// Stops for good, once: the socket first, so nothing new comes in, then the workspace. A second
/// call waits for the first.
pub struct Stopper {
    steps: Arc<dyn Stopping>,
    once: OnceCell<()>,
    wait: Duration,
}

impl Stopper {
    pub fn new(steps: Arc<dyn Stopping>) -> Self {
        Self { steps, once: OnceCell::new(), wait: STOP_WAIT }
    }

    /// With a shorter wait for the workspace (a test).
    pub fn with_wait(mut self, wait: Duration) -> Self {
        self.wait = wait;
        self
    }

    pub async fn stop(&self, reason: &str) {
        self.once
            .get_or_init(|| async {
                let steps = &self.steps;
                steps.stop_watchdog();
                steps.log(&format!("Botkins is stopping ({reason})."));
                steps.close_socket().await;
                steps.close_sign_ins().await;
                steps.stop_remote();
                let _ = tokio::time::timeout(self.wait, steps.stop_runtime()).await;
                steps.log("Stopped.");
                steps.restore_console();
            })
            .await;
    }
}
