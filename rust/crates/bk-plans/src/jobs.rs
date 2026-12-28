//! Version checks and wait-for-idle updates for the providers that are command-line tools. Follows
//! the class `ProviderCliUpdates` in `desktop/desktop/providers/cli-updates.mjs`; the parts that
//! decide things without asking anything are in [`crate::updates`].
//!
//! Key invariants:
//! - The installed version is read from the exact binary Botkins starts, never from an unrelated
//!   copy earlier on `PATH`.
//! - The newest version comes from the provider's declared channel, or from the npm package the
//!   binary in use belongs to. Checks are kept 12 hours (in `provider-cli-updates.json`) and stay
//!   quiet when offline.
//! - An update installs for the copy actually in use, never replaces a tool while a turn or
//!   background work runs ("Updating when idle..."), restarts the provider, confirms the version of
//!   the newly started binary and refreshes its models at once.

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::watch;

use crate::{
    cli::{Find, RunOptions, find_binary, run},
    files::{private_dir, read_json, write_atomic},
    provider::{CliInfo, Provider},
    registry::Providers,
    updates::{
        CLI_UPDATE_FRESH_MS, Channel, Copy, Disk, Fetch, INSTALL_TIMEOUT, Install, UpdatePlan, build_update_plan, detect_binary_copy, fetch_latest_version,
        npm_package_from_command, plain_update_error,
    },
    versions::{compare_cli_versions, parse_version},
};

/// The answer to a change of runtime channel: the JavaScript host installs newer runtimes, this one doesn't.
fn refused_channel(provider: &dyn Provider) -> Error {
    if provider.has_runtime() {
        return Error::new("Botkins can't install Copilot runtimes on this computer yet. The one it ships updates with Botkins.");
    }
    Error::new("Choose a supported runtime channel: stable or prerelease.")
}

/// What was learned of one provider's tool.
pub struct Inspected {
    pub info: CliInfo,
    pub copy: Copy,
    pub installed_version: String,
    pub channel: Option<Channel>,
    pub plan: UpdatePlan,
}

/// A newest version, and when it was looked up.
#[derive(Clone, Debug, Default)]
struct Latest {
    version: String,
    checked_at: Option<i64>,
}

/// What a host does once a tool is updated: asks for the provider's models again and answers with the catalog.
pub type AfterUpdate = Arc<dyn Fn(&str) -> BoxFuture<Result<Vec<Value>>> + Send + Sync>;

/// What a host does around an update.
pub struct Hooks {
    /// Something other than the provider is busy with it (a turn, a sign-in).
    pub busy: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    /// The provider's models are asked for again; the catalog is what came back.
    pub after_update: AfterUpdate,
    /// A snapshot changed.
    pub changed: Arc<dyn Fn() + Send + Sync>,
}

impl Default for Hooks {
    fn default() -> Self {
        Self { busy: Arc::new(|_| false), after_update: Arc::new(|_| Box::pin(async { Ok(Vec::new()) })), changed: Arc::new(|| {}) }
    }
}

struct Job {
    state: String,
    message: Option<String>,
    error: Option<String>,
    done: watch::Receiver<Option<std::result::Result<Value, String>>>,
}

/// How a manager is timed and where it keeps what it learned.
pub struct Settings {
    pub data_dir: Option<PathBuf>,
    pub fresh_ms: i64,
    pub idle_poll: Duration,
}

impl Settings {
    pub fn new(data_dir: Option<PathBuf>) -> Self {
        Self { data_dir, fresh_ms: CLI_UPDATE_FRESH_MS, idle_poll: Duration::from_millis(400) }
    }
}

/// Checks and updates the command-line tools of the providers.
pub struct ProviderCliUpdates {
    providers: Arc<Providers>,
    web: Arc<dyn Fetch>,
    hooks: Hooks,
    settings: Settings,
    cache: Mutex<HashMap<String, Latest>>,
    by_provider: Mutex<HashMap<String, Map>>,
    jobs: Mutex<HashMap<String, Job>>,
    checks: Mutex<HashMap<String, u64>>,
    next_check: Mutex<u64>,
    checking: Mutex<Option<watch::Receiver<bool>>>,
    stopped: tokio_util::sync::CancellationToken,
}

fn file_of(settings: &Settings) -> Option<PathBuf> {
    settings.data_dir.as_ref().map(|dir| dir.join("provider-cli-updates.json"))
}

fn declared_package(info: &CliInfo) -> String {
    info.install
        .npm_package
        .clone()
        .filter(|package| !package.is_empty())
        .or_else(|| info.install.command.as_deref().map(npm_package_from_command).filter(|package| !package.is_empty()))
        .or_else(|| match &info.install.channel {
            Some(Channel::Npm { package, .. }) => Some(package.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

impl ProviderCliUpdates {
    pub fn new(providers: Arc<Providers>, web: Arc<dyn Fetch>, hooks: Hooks, settings: Settings) -> Arc<Self> {
        let mut cache = HashMap::new();
        if let Some(saved) = file_of(&settings).and_then(|file| read_json(&file)).and_then(|saved| saved.as_object().cloned()) {
            for (key, entry) in saved {
                if let (Some(version), Some(at)) = (entry.text("latestVersion"), entry.number("checkedAt")) {
                    cache.insert(key, Latest { version: version.to_owned(), checked_at: Some(at as i64) });
                }
            }
        }
        Arc::new(Self {
            providers,
            web,
            hooks,
            settings,
            cache: Mutex::new(cache),
            by_provider: Mutex::new(HashMap::new()),
            jobs: Mutex::new(HashMap::new()),
            checks: Mutex::new(HashMap::new()),
            next_check: Mutex::new(0),
            checking: Mutex::new(None),
            stopped: tokio_util::sync::CancellationToken::new(),
        })
    }

    fn save_cache(&self) {
        let Some(file) = file_of(&self.settings) else { return };
        let mut data = Map::new();
        for (key, entry) in self.cache.lock().iter() {
            data.put(key, json!({ "latestVersion": entry.version, "checkedAt": entry.checked_at }));
        }
        // Best effort: what was learned is looked up again when it can't be kept.
        if let Some(dir) = file.parent() {
            let _ = private_dir(dir);
        }
        let _ = write_atomic(&file, format!("{}\n", js::stringify_indented(&Value::Object(data), 2)).as_bytes());
    }

    /// Ends the waits for an idle provider (the host is stopping).
    pub fn stop(&self) {
        self.stopped.cancel();
    }

    /// Whether an update of this provider is running or waiting.
    pub fn has_job(&self, id: &str) -> bool {
        self.jobs.lock().contains_key(id)
    }

    /// Forgets what was checked for a provider.
    pub fn forget(&self, id: &str) {
        self.by_provider.lock().remove(id);
    }

    /// Where the copy and the version of a provider's tool come from, read from the binary started.
    pub async fn inspect(&self, provider: &Arc<dyn Provider>) -> Result<Option<Inspected>> {
        let Some(info) = provider.cli_info() else { return Ok(None) };
        let resolver = provider.cli();
        let binary = match &resolver {
            Some(resolver) => resolver.locate().await?,
            None => None,
        };
        let selected = resolver.as_ref().and_then(|resolver| resolver.selected());
        let bundled = info.bundled || selected.as_ref().is_some_and(|selected| Some(&selected.path) == binary.as_ref() && selected.bundled);
        let declared = declared_package(&info);
        let copy = detect_binary_copy(binary.as_deref(), bundled, &declared, &Disk);
        let mut installed = String::new();
        if installed.is_empty()
            && let Some(selected) = selected.as_ref().filter(|selected| Some(&selected.path) == binary.as_ref())
        {
            installed = parse_version(&selected.version);
        }
        if installed.is_empty() {
            installed = parse_version(&provider.tool_version(copy.binary_path.as_deref()).await.unwrap_or_default());
        }
        if installed.is_empty()
            && let Some(file) = &copy.binary_path
        {
            let args = if info.version_args.is_empty() { vec!["--version".to_owned()] } else { info.version_args.clone() };
            let env = match &resolver {
                Some(resolver) => resolver.environment(&[]).await,
                None => crate::cli::cli_env(&crate::cli::Machine::current(), &[]).await,
            };
            let options = RunOptions { timeout: Duration::from_secs(10), env: Some(env), ..RunOptions::default() };
            if let Ok(answer) = run(file, &args, &options).await {
                installed = parse_version(if answer.stdout.is_empty() { &answer.stderr } else { &answer.stdout });
            }
        }
        if installed.is_empty() {
            installed = copy.package_version.clone();
        }
        // The provider's declared channel, else the npm package of the binary in use.
        let channel = info.install.channel.clone().or_else(|| copy.npm_package.clone().map(|package| Channel::Npm { package, registry: None }));
        let plan = build_update_plan(&copy, Some(&info.install));
        Ok(Some(Inspected { info, copy, installed_version: installed, channel, plan }))
    }

    async fn resolve_latest(&self, channel: Option<&Channel>, force: bool) -> Latest {
        let Some(channel) = channel else { return Latest::default() };
        let key = channel.key();
        let cached = self.cache.lock().get(&key).cloned();
        if !force
            && let Some(cached) = &cached
            && now_ms() - cached.checked_at.unwrap_or(0) < self.settings.fresh_ms
        {
            return cached.clone();
        }
        if let Some(fresh) = fetch_latest_version(channel, self.web.as_ref()).await.filter(|fresh| !fresh.is_empty()) {
            let entry = Latest { version: fresh, checked_at: Some(now_ms()) };
            self.cache.lock().insert(key, entry.clone());
            self.save_cache();
            return entry;
        }
        // Offline: the last known version is kept.
        cached.unwrap_or_default()
    }

    /// Checks one provider and updates its snapshot. None for a provider with no tool of its own.
    pub async fn check_one(&self, id: &str, force: bool) -> Result<Option<Value>> {
        let Ok(provider) = self.providers.require(id).cloned() else { return Ok(None) };
        if provider.harness() {
            return Ok(None);
        }
        let check = {
            let mut next = self.next_check.lock();
            *next += 1;
            self.checks.lock().insert(id.to_owned(), *next);
            *next
        };
        let Some(inspected) = self.inspect(&provider).await? else { return Ok(None) };
        let Inspected { copy, installed_version, plan, channel, .. } = inspected;
        // Not installed at all: no update check applies yet.
        if copy.binary_path.is_none() && installed_version.is_empty() && copy.binary_source != "bundled" {
            self.by_provider.lock().remove(id);
            return Ok(None);
        }
        let latest = self.resolve_latest(channel.as_ref(), force).await;
        if self.checks.lock().get(id) != Some(&check) {
            return Ok(self.snapshot(id));
        }
        let update_available = compare_cli_versions(&installed_version, &latest.version).update_available;
        let previous = self.by_provider.lock().get(id).cloned();
        let active = self.jobs.lock().get(id).map(|job| (job.state.clone(), job.message.clone(), job.error.clone()));
        let kept_error = previous.as_ref().is_some_and(|previous| previous.text("state") == Some("error")) && !force;
        let mut next = Map::new();
        if !installed_version.is_empty() {
            next.put("installedVersion", installed_version.as_str());
        }
        if !latest.version.is_empty() {
            next.put("latestVersion", latest.version.as_str());
        }
        next.put("updateAvailable", update_available);
        if let Some(path) = &copy.binary_path {
            next.put("binaryPath", path.as_str());
        }
        if let Some(real) = copy.real_path.as_ref().filter(|real| Some(*real) != copy.binary_path.as_ref()) {
            next.put("realPath", real.as_str());
        }
        next.put("binarySource", copy.binary_source);
        next.put("canUpdate", plan.can_update());
        if let Some(runtime) = provider.runtime().await {
            next.put("runtime", runtime);
            next.put("sdkUpdateAvailable", update_available);
        }
        if let Some(at) = latest.checked_at.filter(|at| *at != 0) {
            next.put("checkedAt", at);
        }
        next.put(
            "state",
            match &active {
                Some((state, _, _)) => state.as_str(),
                None if kept_error => "error",
                None => "idle",
            },
        );
        if let Some((_, Some(message), _)) = &active {
            next.put("message", message.as_str());
        } else if kept_error && let Some(message) = previous.as_ref().and_then(|previous| previous.filled("message")) {
            next.put("message", message);
        }
        if let Some((_, _, Some(error))) = &active {
            next.put("error", error.as_str());
        } else if kept_error && let Some(error) = previous.as_ref().and_then(|previous| previous.filled("error")) {
            next.put("error", error);
        }
        if let Some(updated) = previous.as_ref().and_then(|previous| previous.at("updatedAt").as_i64()).filter(|updated| *updated != 0) {
            next.put("updatedAt", updated);
        }
        let changed = previous.as_ref().is_none_or(|previous| {
            ["installedVersion", "latestVersion", "updateAvailable", "binaryPath", "canUpdate", "state", "runtime"]
                .iter()
                .any(|key| previous.get(*key) != next.get(*key))
        });
        self.by_provider.lock().insert(id.to_owned(), next.clone());
        if changed {
            (self.hooks.changed)();
        }
        Ok(Some(Value::Object(next)))
    }

    /// Checks every provider that has a tool of its own. Quiet offline. Calls without `force`
    /// join a check that is running.
    pub async fn check_all(self: &Arc<Self>, force: bool) -> Vec<Value> {
        if !force {
            let running = self.checking.lock().clone();
            if let Some(mut running) = running {
                let _ = running.wait_for(|done| *done).await;
                return self.summary(None);
            }
        }
        let (done, watching) = watch::channel(false);
        *self.checking.lock() = Some(watching);
        // An update scan must not run opt-in commands (including OpenCode's
        // version and serve --help probes) or look for a disabled runtime.
        let wanted: Vec<Arc<dyn Provider>> = self
            .providers
            .list()
            .iter()
            .filter(|provider| provider.cli_info().is_some())
            .filter(|provider| (provider.default_enabled() && !provider.has_runtime()) || self.providers.is_enabled(provider.as_ref()))
            .cloned()
            .collect();
        crate::join::all(wanted.iter().map(|provider| async move { self.check_one(provider.id(), force).await }).collect()).await;
        *self.checking.lock() = None;
        let _ = done.send(true);
        self.summary(None)
    }

    /// What was last found for a provider, or none.
    pub fn snapshot(&self, id: &str) -> Option<Value> {
        let mut entry = self.by_provider.lock().get(id).cloned()?;
        // A check can finish before the first use settles on another runtime.
        if let Some(active) = self.providers.require(id).ok().and_then(|provider| provider.running_runtime()) {
            match active {
                Some(runtime) => {
                    entry.put("runtime", runtime);
                    let offered = entry.at("updateAvailable").clone();
                    if !entry.has("sdkUpdateAvailable") {
                        entry.put("sdkUpdateAvailable", offered);
                    }
                }
                None => {
                    entry.drop_field("runtime");
                    entry.drop_field("sdkUpdateAvailable");
                }
            }
        }
        Some(Value::Object(entry))
    }

    /// The providers with an update to offer or a job running, for the Settings badges and notices.
    /// `settings` are the workspace's, for who has them in hand.
    pub fn summary(&self, settings: Option<&Value>) -> Vec<Value> {
        let mut out = Vec::new();
        for provider in self.providers.list() {
            let on = settings.map_or_else(|| self.providers.is_enabled(provider.as_ref()), |settings| Providers::enabled_in(settings, provider.as_ref()));
            if !on {
                continue;
            }
            let Some(entry) = self.snapshot(provider.id()) else { continue };
            let offered = entry.yes("updateAvailable") && (entry.text("binarySource") != Some("bundled") || entry.yes("canUpdate"));
            let working = entry.text("state").is_some_and(|state| state != "idle");
            if !offered && !working {
                continue;
            }
            let mut row = Map::new();
            row.put("id", provider.id());
            row.put("name", provider.name());
            for key in ["installedVersion", "latestVersion"] {
                if let Some(version) = entry.filled(key) {
                    row.put(key, version);
                }
            }
            row.put("updateAvailable", entry.at("updateAvailable").clone());
            row.put("canUpdate", entry.at("canUpdate").clone());
            row.put("state", entry.text("state").unwrap_or("idle"));
            for key in ["message", "error"] {
                if let Some(text) = entry.filled(key) {
                    row.put(key, text);
                }
            }
            out.push(Value::Object(row));
        }
        out
    }

    /// What an update would do, without running anything (for a confirmation).
    pub async fn plan(&self, id: &str, channel: Option<&str>) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        if provider.harness() {
            return Err(Error::new("Unknown model provider"));
        }
        let Some(inspected) = self.inspect(&provider).await? else { return Err(Error::new(format!("{} doesn't use a separate CLI tool.", provider.name()))) };
        if inspected.copy.binary_path.is_none() && inspected.installed_version.is_empty() && inspected.copy.binary_source != "bundled" {
            return Err(Error::new(format!("{} isn't installed on this computer.", provider.name())));
        }
        if channel.is_some() {
            return Err(refused_channel(provider.as_ref()));
        }
        let latest = self.resolve_latest(inspected.channel.as_ref(), true).await;
        let available = compare_cli_versions(&inspected.installed_version, &latest.version).update_available;
        let mut out = Map::new();
        out.put("id", provider.id());
        out.put("name", provider.name());
        out.put("installedVersion", if inspected.installed_version.is_empty() { Value::Null } else { inspected.installed_version.clone().into() });
        out.put("latestVersion", if latest.version.is_empty() { Value::Null } else { latest.version.clone().into() });
        out.put("updateAvailable", available);
        out.put("binaryPath", inspected.copy.binary_path.clone().map_or(Value::Null, Value::String));
        out.put("binarySource", inspected.copy.binary_source);
        out.put("canUpdate", inspected.plan.can_update());
        out.put("command", inspected.plan.command().map_or(Value::Null, Value::String));
        if let Some(reason) = inspected.plan.reason() {
            out.put("reason", reason);
        }
        Ok(Value::Object(out))
    }

    fn set_job_state(&self, id: &str, patch: Map) {
        let mut by = self.by_provider.lock();
        let mut next = by.get(id).cloned().unwrap_or_else(|| {
            let mut fresh = Map::new();
            fresh.put("updateAvailable", false);
            fresh.put("canUpdate", true);
            fresh.put("binarySource", "unknown");
            fresh
        });
        for (key, value) in patch.iter() {
            next.insert(key.clone(), value.clone());
        }
        if !patch.truthy("message") {
            next.drop_field("message");
        }
        if !patch.truthy("error") {
            next.drop_field("error");
        }
        by.insert(id.to_owned(), next.clone());
        drop(by);
        if let Some(job) = self.jobs.lock().get_mut(id) {
            job.state = next.text("state").unwrap_or("idle").to_owned();
            job.message = next.filled("message").map(str::to_owned);
            job.error = next.filled("error").map(str::to_owned);
        }
        (self.hooks.changed)();
    }

    fn provider_busy(&self, provider: &dyn Provider) -> bool {
        (self.hooks.busy)(provider.id()) || provider.is_busy()
    }

    async fn await_idle(&self, provider: &dyn Provider) -> Result<()> {
        loop {
            if self.stopped.is_cancelled() {
                return Err(Error::new("Botkins stopped before the update could run."));
            }
            if !self.provider_busy(provider) {
                return Ok(());
            }
            tokio::select! {
                _ = tokio::time::sleep(self.settings.idle_poll) => {}
                _ = self.stopped.cancelled() => {}
            }
        }
    }

    async fn execute(&self, plan: &UpdatePlan, provider: &Arc<dyn Provider>, before: &(dyn Fn() -> BoxFuture<Result<()>> + Send + Sync)) -> Result<()> {
        let machine = provider.cli().map(|cli| cli.machine().clone()).unwrap_or_else(crate::cli::Machine::current);
        let mut env = match provider.cli() {
            Some(cli) => cli.environment(&[]).await,
            None => crate::cli::cli_env(&machine, &[]).await,
        };
        let detail = |answer: &crate::cli::Ran, what: &str| {
            let text = js::trim(if answer.stderr.is_empty() { &answer.stdout } else { &answer.stderr }).to_owned();
            let lines: Vec<&str> = text.split('\n').collect();
            let last = lines[lines.len().saturating_sub(4)..].join(" ");
            if last.is_empty() { format!("{what} exited with code {}", answer.code.map_or_else(|| "null".to_owned(), |code| code.to_string())) } else { last }
        };
        let spoken = |error: crate::cli::RunError, file: &str| if error.code == "ETIMEDOUT" { error.message } else { format!("spawn {file} {}", error.code) };
        let (file, args, what, name): (String, Vec<String>, &str, &str) = match plan {
            UpdatePlan::Npm { prefix, package } => {
                // Drop NPM_CONFIG_PREFIX so --prefix targets the exact copy in use.
                env.remove("NPM_CONFIG_PREFIX");
                env.remove("npm_config_prefix");
                let found = find_binary("npm", &machine, &Find { override_path: None, folders: None }).await;
                (
                    found.unwrap_or_else(|| if machine.windows() { "npm.cmd".into() } else { "npm".into() }),
                    vec!["install".into(), "-g".into(), "--prefix".into(), prefix.clone(), format!("{package}@latest")],
                    "npm",
                    "npm",
                )
            }
            UpdatePlan::Homebrew { formula } => {
                let found = find_binary("brew", &machine, &Find { override_path: None, folders: None }).await;
                (found.unwrap_or_else(|| "brew".into()), vec!["upgrade".into(), formula.clone()], "brew", "brew")
            }
            UpdatePlan::SelfUpdate { file, args } => (file.clone(), args.clone(), "update", ""),
            UpdatePlan::Cannot { reason } => {
                return Err(Error::new(if reason.is_empty() { format!("{} can't be updated automatically.", provider.name()) } else { reason.clone() }));
            }
        };
        before().await?;
        let options = RunOptions { timeout: INSTALL_TIMEOUT, env: Some(env), platform: machine.platform.clone(), ..RunOptions::default() };
        let answer = run(&file, &args, &options).await.map_err(|error| Error::new(spoken(error, &file)))?;
        if answer.code != Some(0) {
            let label = if name.is_empty() { format!("{} update", provider.name()) } else { what.to_owned() };
            return Err(Error::new(detail(&answer, &label)));
        }
        Ok(())
    }

    /// Starts (or joins) a wait-for-idle update. With `wait` false the answer is the live state
    /// (`waiting-for-idle` or `updating`) so a window never blocks; with `wait` true it ends with
    /// the result of the update, or its error.
    pub async fn update(self: &Arc<Self>, id: &str, wait: bool, channel: Option<&str>) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        if provider.harness() {
            return Err(Error::new("Unknown model provider"));
        }
        let busy_job = self.jobs.lock().contains_key(provider.id());
        // Inspection yields while probing the binary. Another client may claim the job in that gap.
        let inspected = if busy_job { None } else { self.inspect(&provider).await? };
        if provider.cli().is_some_and(|cli| cli.changing()) {
            return Err(Error::new("Wait for the command change to finish."));
        }
        let existing = self.jobs.lock().get(provider.id()).map(|job| (job.state.clone(), job.message.clone(), job.done.clone()));
        if let Some((state, message, mut done)) = existing {
            if channel.is_some() {
                return Err(Error::new("A different runtime update is already in progress."));
            }
            if wait {
                let finished = done.wait_for(|answer| answer.is_some()).await.map_err(|_| Error::new("The update was dropped."))?.clone();
                return finished.unwrap_or(Err("The update was dropped.".to_owned())).map_err(Error::new);
            }
            let mut out = Map::new();
            out.put("id", provider.id());
            out.put("name", provider.name());
            out.put("state", state);
            if let Some(message) = message {
                out.put("message", message);
            }
            return Ok(Value::Object(out));
        }
        let Some(inspected) = inspected else { return Err(Error::new(format!("{} doesn't use a separate CLI tool.", provider.name()))) };
        if channel.is_some() {
            return Err(refused_channel(provider.as_ref()));
        }
        if inspected.copy.binary_path.is_none() && inspected.installed_version.is_empty() && inspected.copy.binary_source != "bundled" {
            return Err(Error::new(format!("{} isn't installed on this computer.", provider.name())));
        }
        if !inspected.plan.can_update() {
            return Err(Error::new(
                inspected.plan.reason().map(str::to_owned).unwrap_or_else(|| format!("{} can't be updated automatically.", provider.name())),
            ));
        }
        let previous_version = (!inspected.installed_version.is_empty()).then(|| inspected.installed_version.clone());
        let cached_latest = self.by_provider.lock().get(provider.id()).and_then(|entry| entry.filled("latestVersion").map(str::to_owned)).unwrap_or_default();
        let busy_now = self.provider_busy(provider.as_ref());
        let initial_state = if busy_now { "waiting-for-idle" } else { "updating" };
        let initial_message = if busy_now { "Updating when idle...".to_owned() } else { format!("Updating {}...", provider.name()) };
        let (finish, done) = watch::channel(None);
        self.jobs
            .lock()
            .insert(provider.id().to_owned(), Job { state: initial_state.to_owned(), message: Some(initial_message.clone()), error: None, done: done.clone() });
        let mut patch = Map::new();
        if let Some(version) = &previous_version {
            patch.put("installedVersion", version.as_str());
        }
        if !cached_latest.is_empty() {
            patch.put("latestVersion", cached_latest.as_str());
        }
        if let Some(path) = &inspected.copy.binary_path {
            patch.put("binaryPath", path.as_str());
        }
        patch.put("binarySource", inspected.copy.binary_source);
        patch.put("canUpdate", true);
        patch.put("state", initial_state);
        patch.put("message", initial_message.as_str());
        self.set_job_state(provider.id(), patch);
        let me = self.clone();
        let running = provider.clone();
        tokio::spawn(async move {
            let outcome = me.run_job(&running, inspected, previous_version).await;
            let id = running.id().to_owned();
            match &outcome {
                Ok(_) => {}
                Err(error) => {
                    let mut patch = Map::new();
                    patch.put("state", "error");
                    patch.put("error", error.as_str());
                    me.set_job_state(&id, patch);
                }
            }
            me.jobs.lock().remove(&id);
            let _ = finish.send(Some(outcome));
        });
        if wait {
            let mut done = done;
            let finished = done.wait_for(|answer| answer.is_some()).await.map_err(|_| Error::new("The update was dropped."))?.clone();
            return finished.unwrap_or(Err("The update was dropped.".to_owned())).map_err(Error::new);
        }
        let mut out = Map::new();
        out.put("id", provider.id());
        out.put("name", provider.name());
        out.put("state", initial_state);
        out.put("message", initial_message);
        Ok(Value::Object(out))
    }

    async fn run_job(
        self: &Arc<Self>,
        provider: &Arc<dyn Provider>,
        inspected: Inspected,
        previous_version: Option<String>,
    ) -> std::result::Result<Value, String> {
        let id = provider.id().to_owned();
        let name = provider.name();
        let cached_latest = self.by_provider.lock().get(&id).and_then(|entry| entry.filled("latestVersion").map(str::to_owned)).unwrap_or_default();
        let wait_if_busy = || async {
            if self.stopped.is_cancelled() {
                return Err(Error::new("Botkins stopped before the update could run."));
            }
            if self.provider_busy(provider.as_ref()) {
                let mut patch = Map::new();
                patch.put("state", "waiting-for-idle");
                patch.put("message", "Updating when idle...");
                self.set_job_state(&id, patch);
                self.await_idle(provider.as_ref()).await?;
            }
            Ok::<(), Error>(())
        };
        let failed = |error: Error| error.message().to_owned();
        wait_if_busy().await.map_err(failed)?;
        let current = self.inspect(provider).await.map_err(failed)?.unwrap_or(inspected);
        let latest = self.resolve_latest(current.channel.as_ref(), false).await;
        let latest_before = if latest.version.is_empty() { cached_latest } else { latest.version.clone() };
        // Re-check idle after the look-ups so a newly started turn is never disturbed.
        wait_if_busy().await.map_err(failed)?;
        let binary = current.copy.binary_path.clone();
        let real = current.copy.real_path.clone();
        let guard_provider = provider.clone();
        let guard_me = self.clone();
        let before: Box<dyn Fn() -> BoxFuture<Result<()>> + Send + Sync> = Box::new(move || {
            let provider = guard_provider.clone();
            let me = guard_me.clone();
            let binary = binary.clone();
            let real = real.clone();
            Box::pin(async move {
                if me.stopped.is_cancelled() {
                    return Err(Error::new("Update cancelled: workspace is shutting down"));
                }
                if let Some(cli) = provider.cli() {
                    let scan = cli.scan(true).await?;
                    let selected = scan
                        .selected
                        .as_ref()
                        .filter(|selected| !selected.bundled && Some(&selected.path) == binary.as_ref() && Some(&selected.real_path) == real.as_ref());
                    if selected.is_none() {
                        return Err(Error::new("The selected command changed. Check it again before updating."));
                    }
                    if me.provider_busy(provider.as_ref()) {
                        return Err(Error::new("The provider is busy again. Retry the update when it is idle."));
                    }
                }
                Ok(())
            })
        });
        if !current.plan.can_update() || current.plan.command() != build_update_plan(&current.copy, Some(&current.info.install)).command() {
            return Err("The update changed. Check it again.".to_owned());
        }
        let mut patch = Map::new();
        patch.put("state", "updating");
        patch.put("message", format!("Updating {name}..."));
        self.set_job_state(&id, patch);
        let target = match &current.plan {
            UpdatePlan::Npm { prefix, .. } => prefix.clone(),
            _ => current.copy.binary_path.clone().unwrap_or_default(),
        };
        if let Err(error) = self.execute(&current.plan, provider, before.as_ref()).await {
            return Err(plain_update_error(&name, &target, error.message()));
        }
        // Re-check idle right before restarting so a turn that began during the install finishes first.
        wait_if_busy().await.map_err(failed)?;
        let mut patch = Map::new();
        patch.put("state", "restarting");
        patch.put("message", format!("Restarting {name}..."));
        self.set_job_state(&id, patch);
        provider.stop().await;
        if let Some(cli) = provider.cli() {
            let scan = cli.scan(true).await.map_err(failed)?;
            if scan.selected.as_ref().is_none_or(|selected| Some(&selected.path) != current.copy.binary_path.as_ref() || selected.bundled) {
                return Err(format!("Could not start the updated copy of {name}. Check the selected path."));
            }
        }
        self.providers.invalidate(Some(&id));
        // Ask again so long-lived servers start on the newly installed binary.
        let status_after = provider.status().await.ok();
        let verified = self.inspect(provider).await.map_err(failed)?;
        let after_version = {
            let reported = parse_version(status_after.as_ref().and_then(|status| status.text("version")).unwrap_or(""));
            if reported.is_empty() { verified.as_ref().map(|verified| verified.installed_version.clone()).unwrap_or_default() } else { reported }
        };
        let after_path = verified.as_ref().and_then(|verified| verified.copy.binary_path.clone()).or_else(|| current.copy.binary_path.clone());
        let after_source = verified.as_ref().map_or(current.copy.binary_source, |verified| verified.copy.binary_source);
        // Another, older copy on PATH can hide the newly installed one: say so plainly.
        if !latest_before.is_empty() && !after_version.is_empty() && compare_cli_versions(&after_version, &latest_before).update_available {
            let from = after_path.as_ref().map(|path| format!(" from {path}")).unwrap_or_default();
            return Err(format!(
                "Updated {name}, but Botkins is still running {after_version}{from} (latest is {latest_before}). Check for duplicate copies on PATH."
            ));
        }
        // Refresh the models of this provider so new ones appear everywhere at once.
        let (mut models_refreshed, mut model_count) = (false, 0);
        match (self.hooks.after_update)(&id).await {
            Ok(catalog) => {
                models_refreshed = true;
                model_count = catalog.iter().filter(|model| model.text("provider") == Some(id.as_str()) && !model.yes("virtual")).count();
            }
            Err(error) => tracing::warn!("{name} post-update model refresh: {}", error.message()),
        }
        let latest_final = latest_before.clone();
        let compare_final = compare_cli_versions(&after_version, &latest_final);
        self.checks.lock().remove(&id);
        let mut patch = Map::new();
        if !after_version.is_empty() {
            patch.put("installedVersion", after_version.as_str());
        }
        if !latest_final.is_empty() {
            patch.put("latestVersion", latest_final.as_str());
        }
        patch.put("updateAvailable", compare_final.update_available);
        if let Some(path) = &after_path {
            patch.put("binaryPath", path.as_str());
        }
        patch.put("binarySource", after_source);
        patch.put("canUpdate", verified.as_ref().is_none_or(|verified| verified.plan.can_update()));
        patch.put("checkedAt", now_ms());
        patch.put("updatedAt", now_ms());
        patch.put("state", "idle");
        self.set_job_state(&id, patch);
        let mut out = Map::new();
        out.put("id", id.as_str());
        out.put("name", name.as_str());
        out.put("previousVersion", previous_version.map_or(Value::Null, Value::String));
        out.put("version", if after_version.is_empty() { Value::Null } else { after_version.into() });
        out.put("binaryPath", after_path.map_or(Value::Null, Value::String));
        out.put("binarySource", after_source);
        out.put("modelsRefreshed", models_refreshed);
        out.put("modelCount", model_count);
        Ok(Value::Object(out))
    }
}

/// The installation a provider declares for its tool, for the callers that only need that.
pub fn install_of(info: &CliInfo) -> &Install {
    &info.install
}
