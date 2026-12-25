//! The app's connection to Proton Pass (`mobile/link-host/proton-setup.mjs`): install the tool,
//! sign in with Proton in the person's browser, share some vaults with the app, and read from them.
//!
//! Signing in makes a private session in a folder of its own, never the person's own session. Once
//! the person has chosen what to share, the app makes an *agent* of its own on the Proton account
//! with read-only access to just those vaults, keeps the agent's token in the saved credentials,
//! signs the person's session out, and reads only as the agent from then on. Disconnecting deletes
//! the agent.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use bk_base::{Json, Map, Value, js, json, json::truthy};
use regex::Regex;
use tokio::{sync::oneshot, sync::watch};
use tokio_util::sync::CancellationToken;

use super::{
    install::{Fetch, InstallerOptions, PROTON_GUIDE, ProtonInstaller},
    login::{LoginOptions, PASS_OUTPUT, Receive, browser_login},
};
use crate::{
    encoding::b64,
    managers::Context,
    secret::Secret,
    tools::{Failure, Gate, ToolOptions, parse_json, run_tool, tool_env},
    util::{put, put_some, text},
};

pub use super::login::proton_page;

pub const PROTON_SETUP: &str = "proton-pass-setup-v1";
/// The calls a phone makes, in the order of [`ACTIONS`].
pub const PROTON_CALLS: [&str; 7] = [
    "protonPassInstallPlan",
    "protonPassInstall",
    "protonPassSignInStart",
    "protonPassSignInRead",
    "protonPassSignInInput",
    "protonPassSignInCancel",
    "protonPassDisconnect",
];
/// What each of [`PROTON_CALLS`] does.
pub const ACTIONS: [&str; 7] = ["plan", "install", "start", "read", "input", "cancel", "disconnect"];

const NAME: &str = "Proton Pass";
const DAY: i64 = 86_400_000;
const YEAR: i64 = 365 * DAY;
const LEASE: i64 = 2 * 3_600_000;
const AUDIT_REASON: &str = "Reading a Proton Pass field linked in Botkins";
const UNSHARED: &str = "Not shared with Botkins. Share more vaults to use this credential.";
const EXPIRED: &str = "Proton Pass access has expired. Sign in again.";
const SIGN_IN: &str = "Sign in with Proton to link credentials.";
const CANCELED: &str = "Proton Pass setup was canceled.";
const FAILED: &str = "Something went wrong with Proton Pass. Try again.";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn key() -> String {
    b64(&bk_base::random_bytes::<32>())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn regex(pattern: &'static str, cell: &'static std::sync::OnceLock<Regex>) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("a fixed pattern"))
}

/// `id(value)`: `/^[\w.@=+~-]{1,200}$/` and no leading hyphen.
fn is_id(value: &str) -> bool {
    (1..=200).contains(&js::len(value))
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '=' | '+' | '~' | '-'))
        && !value.starts_with('-')
}

fn setup_error(code: &str, message: &str) -> Failure {
    Failure::coded(code, message)
}

/// What went wrong, as a sentence with a code the phone tells apart. Only what the tool's error
/// text lets us sort leaves here, never the text itself.
fn failure(error: &Failure, password_attempts: u32) -> Failure {
    static PLAN: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static OFFLINE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static KEYRING: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static UPDATE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static PASSWORD: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    if error.code().is_some() {
        return error.clone();
    }
    let detail = error.detail();
    if regex(r"(?i)paid plan|subscription|not authorized to use (?:the )?cli|plan does not|upgrade (?:your|to)", &PLAN).is_match(detail) {
        return setup_error("plan", "Proton Pass CLI needs a paid Proton plan.");
    }
    if regex(r"(?i)offline|network is unreachable|failed to connect|dns|connection (?:timed out|refused)|error sending request", &OFFLINE).is_match(detail) {
        return setup_error("offline", "Botkins couldn't reach Proton. Check the computer's connection and try again.");
    }
    if regex(r"(?i)keyring|encryption key|key provider", &KEYRING).is_match(detail) {
        return setup_error("keyring", "Botkins couldn't open its Proton Pass session.");
    }
    if regex(r"(?i)unknown (?:subcommand|argument)|unrecognized subcommand", &UPDATE).is_match(detail) {
        return setup_error("needs-update", "This copy of Proton Pass CLI needs an update.");
    }
    if password_attempts > 0 && regex(r"(?i)extra password|attempts", &PASSWORD).is_match(detail) {
        return setup_error("unknown", "Proton didn't accept the extra password. Sign in again.");
    }
    setup_error("unknown", if error.is_plain() { FAILED } else { error.message() })
}

/// The vaults a Proton Pass tool listed, as `{ id, name }` (and `vaultId` with `verify_identity`).
pub fn proton_vaults(result: &Value, verify_identity: bool) -> Result<Vec<Value>, Failure> {
    let unexpected = || Failure::new("Proton Pass sent back an unexpected vault list.");
    let rows = if result.is_array() { result } else { result.at("vaults") };
    let Some(rows) = rows.as_array() else { return Err(unexpected()) };
    let mut vaults = Vec::new();
    for row in rows {
        let id = crate::util::first([row.at("share_id"), row.at("shareId"), row.at("shareID"), row.at("id")]);
        let name = text(crate::util::first([row.at("name"), row.at("vault_name"), row.at("vaultName")]), 200);
        let mut vault = Map::new();
        put(&mut vault, "id", id.clone());
        if verify_identity {
            put(&mut vault, "vaultId", row.at("vault_id").clone());
        }
        put_some(&mut vault, "name", name);
        vaults.push(Value::Object(vault));
    }
    let ids: HashSet<&str> = vaults.iter().filter_map(|vault| vault.text("id")).collect();
    if vaults.iter().any(|vault| !vault.text("id").is_some_and(is_id) || vault.text("name").is_none_or(str::is_empty)) || ids.len() != rows.len() {
        return Err(unexpected());
    }
    if verify_identity {
        let vault_ids: HashSet<&str> = vaults.iter().filter_map(|vault| vault.text("vaultId")).collect();
        if vaults.iter().any(|vault| vault.text("vaultId").is_none_or(|id| js::trim(id).is_empty())) || vault_ids.len() != rows.len() {
            return Err(unexpected());
        }
    }
    Ok(vaults)
}

fn agent_token(result: &Value) -> Result<Secret, Failure> {
    static TOKEN: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let token = result.text("token").map(|token| token.strip_prefix("PROTON_PASS_PERSONAL_ACCESS_TOKEN=").unwrap_or(token)).unwrap_or("");
    if !regex(r"^pst_[A-Za-z0-9._+/=-]+::[A-Za-z0-9._+/=-]+$", &TOKEN).is_match(token) || js::len(token) > 4096 {
        return Err(Failure::new("Proton Pass didn't return a usable agent token."));
    }
    Ok(Secret::new(token))
}

/// What the app asks of the person during a setup, and what they answer.
enum Answer {
    ExtraPassword(Secret),
    ChooseVaults { ids: HashSet<String>, create_dedicated: bool },
}

struct Pending {
    kind: &'static str,
    send: oneshot::Sender<Answer>,
}

#[derive(Default)]
struct JobState {
    events: Vec<Value>,
    step: Option<String>,
    answer: Option<Pending>,
    error: Option<String>,
    code: Option<String>,
    result: Option<Value>,
    done: bool,
    attempts: u32,
    cleanup_failed: bool,
}

/// One install, sign-in or disconnection, which a phone watches by reading its events.
pub struct Job {
    kind: &'static str,
    session: String,
    cancel: CancellationToken,
    reason: Mutex<Option<Failure>>,
    state: Mutex<JobState>,
    finished: watch::Sender<bool>,
}

impl Job {
    /// Stops the job, saying why. The first reason stays.
    fn abort(&self, reason: Failure) {
        if !self.cancel.is_cancelled() {
            *lock(&self.reason) = Some(reason);
            self.cancel.cancel();
        }
    }

    fn reason(&self) -> Failure {
        lock(&self.reason).clone().unwrap_or_else(|| Failure::plain("This was stopped."))
    }

    /// `signal.throwIfAborted()`.
    fn check(&self) -> Result<(), Failure> {
        if self.cancel.is_cancelled() { Err(self.reason()) } else { Ok(()) }
    }

    fn state(&self) -> MutexGuard<'_, JobState> {
        lock(&self.state)
    }
}

/// Ends a job however its work ended. A panic neither keeps the next setup waiting for its place nor lets anyone wait for this one.
struct Ending {
    setup: Arc<ProtonSetup>,
    job: Arc<Job>,
}

impl Drop for Ending {
    fn drop(&mut self) {
        {
            let mut state = self.job.state();
            if !state.done {
                state.error = Some(FAILED.to_owned());
                state.done = true;
            }
        }
        {
            let mut held = lock(&self.setup.state);
            if held.active.as_ref().is_some_and(|active| Arc::ptr_eq(active, &self.job)) {
                held.active = None;
            }
        }
        // Not `send`, which keeps nothing while nobody listens: who cancels a job that is over would wait forever.
        self.job.finished.send_replace(true);
    }
}

/// Runs `callback` after `delay` unless the returned function is called first.
pub type Timer = Arc<dyn Fn(Duration, Box<dyn FnOnce() + Send>) -> Box<dyn FnOnce() + Send> + Send + Sync>;

/// The timer of a running program.
pub fn tokio_timer() -> Timer {
    Arc::new(|delay, callback| {
        let handle = tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            callback();
        });
        Box::new(move || handle.abort())
    })
}

/// Called when a job ends: its kind, and "succeeded", "failed" or "canceled".
pub type Finished = Box<dyn Fn(&str, &str) + Send + Sync>;

/// What the connection asks of the saved credentials around it.
pub struct SetupHooks {
    /// The connection's record; with `true`, the secrets of it too (`{ token, key }`).
    pub record: Box<dyn Fn(bool) -> Result<Value, Failure> + Send + Sync>,
    /// Replaces the record. The secret data, when given, is sealed with it.
    pub update: Box<dyn Fn(Value, Option<Value>) -> Result<(), Failure> + Send + Sync>,
    /// Fails when the saved credentials can't be changed.
    pub writable: Box<dyn Fn() -> Result<(), Failure> + Send + Sync>,
    /// The vault ids already linked to credentials.
    pub linked: Box<dyn Fn() -> Vec<String> + Send + Sync>,
    /// Called after anything a phone shows has changed.
    pub changed: Box<dyn Fn() + Send + Sync>,
    /// Called when a job ends: its kind, and "succeeded", "failed" or "canceled".
    pub finished: Finished,
}

/// How a connection is made.
pub struct SetupOptions {
    /// The folder of Proton Pass: the managed copy, and the sessions.
    pub dir: PathBuf,
    pub ctx: Arc<Context>,
    pub hooks: SetupHooks,
    /// A ready installer (a test's).
    pub installer: Option<ProtonInstaller>,
    /// How the tool is downloaded.
    pub fetcher: Arc<dyn Fetch>,
    pub timer: Timer,
}

struct ToolInfo {
    cli: PathBuf,
    source: &'static str,
    version: Option<String>,
}

struct PathProbe {
    cli: PathBuf,
    at: i64,
    answer: Option<Arc<ToolInfo>>,
}

#[derive(Default)]
struct State {
    jobs: Vec<Arc<Job>>,
    active: Option<Arc<Job>>,
    lease: i64,
    revoked: Option<String>,
    last_error: Option<Failure>,
}

/// The app's connection to Proton Pass.
pub struct ProtonSetup {
    dir: PathBuf,
    ctx: Arc<Context>,
    hooks: SetupHooks,
    installer: ProtonInstaller,
    timer: Timer,
    gate: Gate,
    state: Mutex<State>,
    path_probe: tokio::sync::Mutex<Option<PathProbe>>,
}

fn base() -> Map {
    let mut base = Map::new();
    put(&mut base, "id", "protonpass");
    put(&mut base, "name", NAME);
    put(&mut base, "setup", true);
    put(&mut base, "install", json!({ "url": PROTON_GUIDE }));
    base
}

fn find_text(info: &str, name: &str) -> Option<String> {
    let pattern = format!(r"(?im)^[\t ]*-?[\t ]*{name}:[\t ]*([^\r\n]+)");
    Regex::new(&pattern).ok()?.captures(info).map(|found| js::trim(&found[1]).to_owned())
}

type Env = Vec<(String, String)>;

impl ProtonSetup {
    pub fn new(options: SetupOptions) -> Arc<Self> {
        let installer = options.installer.unwrap_or_else(|| {
            ProtonInstaller::new(InstallerOptions {
                dir: options.dir.clone(),
                platform: Some(options.ctx.platform.clone()),
                arch: None,
                glibc: None,
                pin: None,
                fetcher: options.fetcher,
            })
        });
        let this = Arc::new(Self {
            dir: options.dir,
            ctx: options.ctx,
            hooks: options.hooks,
            installer,
            timer: options.timer,
            gate: Gate::new(1, 32),
            state: Mutex::default(),
            path_probe: tokio::sync::Mutex::new(None),
        });
        // The first check of the installed copy starts at once, so a status asks the disk only once.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let early = this.clone();
            runtime.spawn(async move {
                early.installer.installed().await;
            });
        }
        this
    }

    fn record(&self) -> Value {
        (self.hooks.record)(false).unwrap_or(Value::Null)
    }

    /// Whether the app is connected as an agent of the person's account.
    pub fn has_agent(&self) -> bool {
        truthy(self.record().at("agent"))
    }

    /// The managed copy, or a compatible one on the person's `PATH`.
    async fn tool(&self) -> Option<Arc<ToolInfo>> {
        if let Some(managed) = self.installer.installed().await {
            let version = self.installer.plan().ok().map(|plan| plan.version);
            return Some(Arc::new(ToolInfo { cli: managed, source: "managed", version }));
        }
        if self.installer.unsupported().is_some() || self.installer.tampered() {
            return None;
        }
        let found = self.ctx.find("pass-cli")?;
        let cli = std::path::absolute(&found).unwrap_or(found);
        let mut probe = self.path_probe.lock().await;
        let now = self.ctx.now();
        if probe.as_ref().is_none_or(|held| held.cli != cli || now - held.at > 10_000) {
            let env = self.env(None, None, &[]);
            let options = ToolOptions { env, ..ToolOptions::default() };
            let answer = async {
                run_tool(NAME, Some(&cli), &["agent".into(), "--help".into()], &options).await.ok()?;
                let out = run_tool(NAME, Some(&cli), &["--version".into()], &options).await.ok()?;
                Some(Arc::new(ToolInfo { cli: cli.clone(), source: "path", version: crate::managers::version_in(&out) }))
            }
            .await;
            *probe = Some(PathProbe { cli, at: now, answer });
        }
        probe.as_ref().and_then(|held| held.answer.clone())
    }

    fn metadata(record: &Value, out: &mut Map) {
        if truthy(record.at("agent")) {
            put(out, "account", record.at("account").clone());
            put(out, "expiresAt", record.at("expiresAt").clone());
            let names: Vec<Value> = record.list("vaults").iter().map(|vault| vault.at("name").clone()).collect();
            put(out, "sharedVaults", names);
        }
    }

    /// The connection's state: what to show the person, and the one thing to do next.
    pub async fn status(&self, ignore_job: bool) -> Value {
        let active = if ignore_job { None } else { lock(&self.state).active.clone() };
        if let Some(job) = active {
            let mut out = base();
            put(&mut out, "state", if job.kind == "install" { "installing" } else { "signing-in" });
            put_some(&mut out, "step", job.state().step.clone());
            return Value::Object(out);
        }
        let record = self.record();
        let now = self.ctx.now();
        let revoked = lock(&self.state).revoked.clone();
        let expires = record.number("expiresAt");
        if expires.is_some_and(|at| at != 0.0 && (at <= now as f64 || revoked.as_deref().is_some_and(|agent| record.text("agent") == Some(agent)))) {
            let mut out = base();
            Self::metadata(&record, &mut out);
            put(&mut out, "state", "expired");
            put(&mut out, "message", EXPIRED);
            return Value::Object(out);
        }
        let tool = self.tool().await;
        let mut fields = base();
        if let Some(tool) = &tool {
            put(&mut fields, "source", tool.source);
            put_some(&mut fields, "version", tool.version.clone());
        }
        Self::metadata(&record, &mut fields);
        if truthy(record.at("agent"))
            && let Err(error) = (self.hooks.writable)()
        {
            put(&mut fields, "state", "error");
            put(&mut fields, "code", "keyring");
            put(&mut fields, "message", failure(&error, 0).message());
            return Value::Object(fields);
        }
        if let Some(error) = lock(&self.state).last_error.clone() {
            put(&mut fields, "state", "error");
            put_some(&mut fields, "code", error.code().map(str::to_owned));
            put(&mut fields, "message", error.message());
            return Value::Object(fields);
        }
        if tool.is_none() {
            let found = self.ctx.find("pass-cli");
            let message = if let Some(reason) = self.installer.unsupported() {
                Some(reason.to_owned())
            } else if self.installer.tampered() {
                Some("Botkins couldn't verify its copy of Proton Pass. Install it again.".to_owned())
            } else if self.ctx.shim("pass-cli").is_some() {
                Some("The Proton Pass .cmd script can't be run safely. Install the standalone app.".to_owned())
            } else if found.is_some() {
                Some("This copy of Proton Pass CLI needs an update.".to_owned())
            } else {
                None
            };
            put(&mut fields, "state", "missing");
            put_some(&mut fields, "message", message);
            if self.installer.unsupported().is_some() {
                put(&mut fields, "unsupported", true);
            }
            if found.is_some() {
                put(&mut fields, "code", "needs-update");
            }
            return Value::Object(fields);
        }
        if truthy(record.at("agent")) {
            let left = record.number("expiresAt").unwrap_or(f64::NAN) - now as f64;
            put(&mut fields, "state", if left <= (14 * DAY) as f64 { "expiring" } else { "ready" });
            return Value::Object(fields);
        }
        put(&mut fields, "state", "signed-out");
        Value::Object(fields)
    }

    /// The tool's environment: a session folder and its key when there is one.
    fn env(&self, dir: Option<&Path>, secret: Option<&str>, extra: &[(&str, &str)]) -> Env {
        let mut vars: Env = Vec::new();
        if let Ok(tmp) = std::env::var("TMPDIR")
            && !tmp.is_empty()
        {
            vars.push(("TMPDIR".into(), tmp));
        }
        vars.push(("NO_COLOR".into(), "1".into()));
        vars.push(("PROTON_PASS_NO_UPDATE_CHECK".into(), "1".into()));
        vars.push(("PROTON_PASS_DISABLE_TELEMETRY".into(), "1".into()));
        if let Some(dir) = dir {
            vars.push(("PROTON_PASS_SESSION_DIR".into(), dir.to_string_lossy().into_owned()));
            vars.push(("PROTON_PASS_KEY_PROVIDER".into(), "env".into()));
            vars.push(("PROTON_PASS_ENCRYPTION_KEY".into(), secret.unwrap_or("").to_owned()));
        }
        for (name, value) in extra {
            match vars.iter_mut().find(|(have, _)| have == name) {
                Some(slot) => slot.1 = (*value).to_owned(),
                None => vars.push(((*name).to_owned(), (*value).to_owned())),
            }
        }
        tool_env(&self.ctx.dirs, &vars)
    }

    async fn execute(&self, cli: &Path, args: &[&str], env: &Env) -> Result<String, Failure> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        run_tool(NAME, Some(cli), &args, &ToolOptions { env: env.clone(), keep_error: true, cap: PASS_OUTPUT, ..ToolOptions::default() }).await
    }

    async fn logout(&self, cli: &Path, env: &Env) -> Result<(), Failure> {
        if self.execute(cli, &["logout"], env).await.is_err() {
            self.execute(cli, &["logout", "--force"], env).await?;
        }
        Ok(())
    }

    /// What an install would do. Runs nothing.
    pub fn plan(&self) -> Result<Value, Failure> {
        Ok(self.installer.plan()?.to_json())
    }

    /// Installs the managed copy of the tool, in a job a phone watches. `input.sha256` must be the
    /// hash of the plan the person was shown.
    pub fn install(self: &Arc<Self>, input: &Value) -> Result<Value, Failure> {
        let plan = self.installer.plan()?;
        if input.text("sha256") != Some(plan.sha256.as_str()) {
            return Err(Failure::new("Review the install plan before installing Proton Pass."));
        }
        let this = self.clone();
        let sha256 = plan.sha256;
        self.launch("install", move |job| async move {
            match this.installer.install(&sha256, &job.cancel).await {
                Ok(()) => Ok(()),
                Err(error) => {
                    job.check()?;
                    Err(setup_error("install-failed", if error.is_plain() { "Botkins couldn't install Proton Pass. Try again." } else { error.message() }))
                }
            }
        })
    }

    /// Starts a job. One runs at a time.
    fn launch<F, Fut>(self: &Arc<Self>, kind: &'static str, work: F) -> Result<Value, Failure>
    where
        F: FnOnce(Arc<Job>) -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), Failure>> + Send + 'static,
    {
        let (finished, _) = watch::channel(false);
        let job = Arc::new(Job {
            kind,
            session: hex(&bk_base::random_bytes::<18>()),
            cancel: CancellationToken::new(),
            reason: Mutex::new(None),
            state: Mutex::new(JobState::default()),
            finished,
        });
        {
            let mut state = lock(&self.state);
            if state.active.is_some() {
                return Err(Failure::new("Proton Pass setup is already in progress."));
            }
            state.active = Some(job.clone());
            state.jobs.push(job.clone());
            state.last_error = None;
            while state.jobs.len() > 8 {
                state.jobs.remove(0);
            }
        }
        (self.hooks.changed)();
        let this = self.clone();
        let running = job.clone();
        let ending = Ending { setup: self.clone(), job: job.clone() };
        tokio::spawn(async move {
            let _ending = ending;
            let ran = this
                .gate
                .run(NAME, async {
                    running.check()?;
                    work(running.clone()).await
                })
                .await
                .and_then(|result| result);
            if let Err(error) = ran {
                let safe = failure(&error, running.state().attempts);
                {
                    let mut state = running.state();
                    state.error = Some(safe.message().to_owned());
                    state.code = safe.code().map(str::to_owned);
                }
                if safe.message() != CANCELED {
                    lock(&this.state).last_error = Some(safe);
                }
            }
            let result = this.status(true).await;
            let error = {
                let mut state = running.state();
                state.result = Some(result);
                state.done = true;
                state.error.clone()
            };
            lock(&this.state).active = None;
            (this.hooks.changed)();
            (this.hooks.finished)(
                kind,
                match error.as_deref() {
                    None => "succeeded",
                    Some(CANCELED) => "canceled",
                    Some(_) => "failed",
                },
            );
        });
        Ok(json!({ "session": job.session }))
    }

    fn job(&self, input: &Value) -> Result<Arc<Job>, Failure> {
        let session = input.text("session");
        lock(&self.state)
            .jobs
            .iter()
            .find(|job| Some(job.session.as_str()) == session)
            .cloned()
            .ok_or_else(|| Failure::new("That Proton Pass setup session no longer exists."))
    }

    /// What a job has done since `input.after` events, and whether it is over.
    pub fn read(&self, input: &Value) -> Result<Value, Failure> {
        let job = self.job(input)?;
        let after = input.at("after").as_i64().filter(|after| (1..=(1 << 53) - 1).contains(after)).map_or(0, |after| after as usize);
        let state = job.state();
        let mut out = Map::new();
        put(&mut out, "events", state.events.iter().skip(after).cloned().collect::<Vec<_>>());
        put(&mut out, "next", state.events.len());
        put(&mut out, "done", state.done);
        if let Some(error) = state.error.as_ref().filter(|error| !error.is_empty()) {
            put(&mut out, "error", error.as_str());
            put_some(&mut out, "code", state.code.clone());
        }
        if let Some(result) = &state.result {
            put(&mut out, "result", result.clone());
        }
        Ok(Value::Object(out))
    }

    /// Stops a job and waits until its cleaning up is done.
    pub async fn cancel(&self, input: &Value) -> Result<Value, Failure> {
        let job = self.job(input)?;
        if !job.state().done {
            job.abort(setup_error("unknown", CANCELED));
        }
        let mut finished = job.finished.subscribe();
        let _ = finished.wait_for(|done| *done).await;
        Ok(json!({}))
    }

    /// Stops what is running.
    pub async fn stop(&self) {
        let active = lock(&self.state).active.clone();
        if let Some(job) = active {
            let _ = self.cancel(&json!({ "session": job.session })).await;
        }
    }

    fn step(&self, job: &Job, name: &str) {
        {
            let mut state = job.state();
            state.step = Some(name.to_owned());
            state.events.push(json!({ "type": "step", "name": name }));
        }
        (self.hooks.changed)();
    }

    /// Asks the person something and waits for the answer.
    async fn ask(&self, job: &Arc<Job>, kind: &'static str, cancel: &CancellationToken, fields: Value) -> Result<Answer, Failure> {
        if cancel.is_cancelled() {
            return Err(job.reason());
        }
        let (send, answer) = oneshot::channel();
        job.state().answer = Some(Pending { kind, send });
        self.step(job, kind);
        let mut event = Map::new();
        put(&mut event, "type", kind);
        if let Value::Object(fields) = fields {
            event.extend(fields);
        }
        job.state().events.push(Value::Object(event));
        tokio::select! {
            answer = answer => answer.map_err(|_| job.reason()),
            () = cancel.cancelled() => {
                job.state().answer = None;
                Err(job.reason())
            }
        }
    }

    /// The person's answer to what a job asked.
    pub fn input(&self, input: &Value) -> Result<Value, Failure> {
        let job = self.job(input)?;
        let mut state = job.state();
        match state.answer.as_ref().map(|pending| pending.kind) {
            Some("extra-password") => {
                let password = input.text("extraPassword").unwrap_or("");
                if password.is_empty() || password.len() > 1024 || password.contains(['\0', '\r', '\n']) {
                    return Err(Failure::new("Enter your Proton Pass extra password."));
                }
                if let Some(pending) = state.answer.take() {
                    let _ = pending.send.send(Answer::ExtraPassword(Secret::new(password)));
                }
                Ok(json!({}))
            }
            Some("choose-vaults") => {
                let offered: Vec<Value> = state
                    .events
                    .iter()
                    .find(|event| event.text("type") == Some("choose-vaults"))
                    .map(|event| event.list("vaults").to_vec())
                    .unwrap_or_default();
                let wanted = input.at("vaultIds");
                let ids: Vec<&Value> = if wanted.is_null() { Vec::new() } else { wanted.as_array().map(|items| items.iter().collect()).unwrap_or_default() };
                let valid = (wanted.is_null() || wanted.is_array())
                    && ids.len() <= offered.len()
                    && ids.iter().all(|id| id.as_str().is_some_and(|id| is_id(id) && offered.iter().any(|vault| vault.text("id") == Some(id))));
                if !valid {
                    return Err(Failure::new("Choose vaults from the list Proton Pass returned."));
                }
                let create_dedicated = input.yes("createDedicated");
                if ids.is_empty() && !create_dedicated {
                    return Err(Failure::new("Choose at least one vault to share."));
                }
                if let Some(pending) = state.answer.take() {
                    let ids = ids.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect();
                    let _ = pending.send.send(Answer::ChooseVaults { ids, create_dedicated });
                }
                Ok(json!({}))
            }
            _ => Err(Failure::new("Proton Pass isn't waiting for an answer.")),
        }
    }

    /// Signs in with Proton in the person's browser, and connects. With `renew`, to the account the
    /// app is already connected to.
    pub fn start(self: &Arc<Self>, input: &Value) -> Result<Value, Failure> {
        (self.hooks.writable)()?;
        if input.yes("renew") && !self.has_agent() {
            return Err(Failure::new("Sign in with Proton before renewing access."));
        }
        let this = self.clone();
        self.launch("sign-in", move |job| async move { this.with_account(&job, Task::Connect).await })
    }

    /// Runs a task as the person's account: signs in in a private session folder, does the task, and
    /// signs out and removes the folder whatever came of it.
    async fn with_account(self: &Arc<Self>, job: &Arc<Job>, task: Task) -> Result<(), Failure> {
        let Some(tool) = self.tool().await else {
            return Err(setup_error("needs-update", self.installer.unsupported().unwrap_or("Install Proton Pass before signing in.")));
        };
        let cli = tool.cli.clone();
        fs::create_dir_all(&self.dir).map_err(|error| Failure::plain(error.to_string()))?;
        let dir = self.dir.join(format!(".login-{}", &bk_base::uuid()[..8]));
        crate::keystore::make_private_dir(&dir).map_err(|error| Failure::plain(error.to_string()))?;
        let env = self.env(Some(&dir), Some(&key()), &[]);
        let timeout = job.clone();
        let stop_timer =
            (self.timer)(Duration::from_secs(11 * 60), Box::new(move || timeout.abort(setup_error("unknown", "Proton Pass sign-in timed out. Try again."))));
        self.step(job, "page");
        let reason_job = job.clone();
        let open_job = job.clone();
        let receive_job = job.clone();
        let this = self.clone();
        let receive: Receive = Arc::new(move |cancel| {
            let (this, job) = (this.clone(), receive_job.clone());
            Box::pin(async move {
                let attempt = {
                    let mut state = job.state();
                    let attempt = state.attempts + 1;
                    if attempt > 3 {
                        return Err(Failure::new("Proton didn't accept the extra password. Sign in again."));
                    }
                    state.attempts = attempt;
                    attempt
                };
                match this.ask(&job, "extra-password", &cancel, json!({ "attempt": attempt })).await? {
                    Answer::ExtraPassword(password) => Ok(password),
                    Answer::ChooseVaults { .. } => Err(Failure::plain("Not a password.")),
                }
            })
        });
        let login = browser_login(LoginOptions {
            cli: cli.clone(),
            env: env.clone(),
            dir: dir.clone(),
            cancel: job.cancel.clone(),
            reason: Arc::new(move || reason_job.reason()),
            on_open: Arc::new(move |url| open_job.state().events.push(json!({ "type": "open", "url": url }))),
            receive,
        })
        .await;
        let outcome = async {
            login?;
            job.check()?;
            match task {
                Task::Connect => self.connect(job, &cli, &env).await,
                Task::Disconnect(record) => self.drop_agent(job, &cli, &env, &record).await,
            }
        }
        .await;
        stop_timer();
        if self.logout(&cli, &env).await.is_err() && outcome.is_ok() {
            job.state().cleanup_failed = true;
        }
        let _ = fs::remove_dir_all(&dir);
        outcome?;
        if job.state().cleanup_failed {
            return Err(Failure::new("Botkins cleared its temporary Proton Pass session, but Proton didn't confirm sign-out."));
        }
        Ok(())
    }

    /// The account that signed in: its name, and its id when the tool says it.
    async fn account(&self, cli: &Path, env: &Env) -> Result<Value, Failure> {
        let info = self.execute(cli, &["info"], env).await?;
        let account = find_text(&info, "Email").filter(|found| !found.is_empty()).or_else(|| find_text(&info, "Username")).filter(|found| !found.is_empty());
        let account_id = find_text(&info, "ID");
        match account {
            Some(account) if !account.chars().any(|c| c <= '\u{1f}') && js::len(&account) <= 200 => {
                let mut out = Map::new();
                put(&mut out, "account", account);
                if let Some(id) = account_id.filter(|id| is_id(id)) {
                    put(&mut out, "accountId", id);
                }
                Ok(Value::Object(out))
            }
            _ => Err(Failure::new("Botkins couldn't identify the Proton account that signed in.")),
        }
    }

    async fn list_vaults(&self, cli: &Path, env: &Env) -> Result<Vec<Value>, Failure> {
        let out = self.execute(cli, &["vault", "list", "--output", "json"], env).await?;
        proton_vaults(&parse_json(NAME, &out)?, true)
    }

    async fn connect(&self, job: &Arc<Job>, cli: &Path, env: &Env) -> Result<(), Failure> {
        let identity = self.account(cli, env).await?;
        let before = self.record();
        Self::same_account(&before, &identity)?;
        let offered = self.list_vaults(cli, env).await?;
        let mut suggestions: HashSet<String> = (self.hooks.linked)().into_iter().collect();
        suggestions.extend(before.list("vaults").iter().filter_map(|vault| vault.text("id").map(str::to_owned)));
        let shown: Vec<Value> = offered
            .iter()
            .map(|vault| json!({ "id": vault.at("id"), "name": vault.at("name"), "suggested": vault.text("id").is_some_and(|id| suggestions.contains(id)) }))
            .collect();
        let choice = self.ask(job, "choose-vaults", &job.cancel, json!({ "vaults": shown })).await?;
        let Answer::ChooseVaults { ids, create_dedicated } = choice else { return Err(Failure::plain("Not a choice of vaults.")) };
        self.step(job, "setting-up");
        let mut selected: Vec<Value> = offered.iter().filter(|vault| vault.text("id").is_some_and(|id| ids.contains(id))).cloned().collect();
        if create_dedicated {
            let names: HashSet<&str> = offered.iter().filter_map(|vault| vault.text("name")).collect();
            let mut name = "Botkins".to_owned();
            if names.contains(name.as_str()) {
                name = format!("{name} {}", hex(&bk_base::random_bytes::<4>()));
            }
            self.execute(cli, &["vault", "create", "--name", &name], env).await?;
            let updated = self.list_vaults(cli, env).await?;
            let new: Vec<&Value> = updated
                .iter()
                .filter(|vault| vault.text("name") == Some(name.as_str()) && !offered.iter().any(|old| old.text("id") == vault.text("id")))
                .collect();
            if new.len() != 1 {
                return Err(Failure::new("Botkins couldn't confirm the new Proton Pass vault."));
            }
            selected.push(new[0].clone());
        }
        job.check()?;
        let agent = format!("Botkins-{}", hex(&bk_base::random_bytes::<12>()));
        let session_key = key();
        let agent_dir = self.dir.join(&agent);
        let (mut issued, mut saved) = (false, false);
        let result = async {
            let created = self.execute(cli, &["agent", "create", &agent, "--expiration", "1y"], env).await?;
            issued = true;
            let token = agent_token(&parse_json(NAME, &created)?)?;
            let expires_at = self.ctx.now() + YEAR;
            for vault in &selected {
                job.check()?;
                self.execute(cli, &["agent", "access", "grant", &agent, "--share-id", vault.text("id").unwrap_or(""), "--role", "viewer"], env).await?;
            }
            crate::keystore::make_private_dir(&agent_dir).map_err(|error| Failure::plain(error.to_string()))?;
            let auth = self.env(Some(&agent_dir), Some(&session_key), &[("PROTON_PASS_AGENT_REASON", AUDIT_REASON)]);
            self.login_agent(cli, &auth, &token).await?;
            // Each principal has its own share ID for the same underlying vault.
            let checked = self.list_vaults(cli, &auth).await?;
            let agent_shares: HashMap<&str, &str> = checked.iter().filter_map(|vault| Some((vault.text("vaultId")?, vault.text("id")?))).collect();
            if agent_shares.len() != selected.len() || selected.iter().any(|vault| !vault.text("vaultId").is_some_and(|id| agent_shares.contains_key(id))) {
                return Err(Failure::new("Proton Pass didn't confirm access to exactly the selected vaults. Nothing was connected."));
            }
            job.check()?;
            if let Some(previous) = before.text("agent").filter(|agent| !agent.is_empty()) {
                self.delete_agent(cli, env, previous).await?;
            }
            let vaults: Vec<Value> = selected
                .iter()
                .map(|vault| json!({ "id": vault.at("id"), "name": vault.at("name"), "agentShareId": vault.text("vaultId").and_then(|id| agent_shares.get(id)) }))
                .collect();
            let mut record = Map::new();
            put(&mut record, "agent", agent.as_str());
            if let Value::Object(identity) = &identity {
                record.extend(identity.clone());
            }
            put(&mut record, "expiresAt", expires_at);
            put(&mut record, "vaults", vaults);
            (self.hooks.update)(Value::Object(record), Some(json!({ "token": token.expose(), "key": session_key })))?;
            saved = true;
            {
                let mut state = lock(&self.state);
                state.lease = self.ctx.now() + LEASE;
                state.revoked = None;
            }
            if let Some(previous) = before.text("agent").filter(|agent| !agent.is_empty()) {
                self.remove_session(previous)?;
            }
            Ok(())
        }
        .await;
        if !saved {
            let deleted = if issued { self.delete_agent(cli, env, &agent).await } else { Ok(()) };
            let _ = fs::remove_dir_all(&agent_dir);
            // The first failure is the one that is told.
            if result.is_ok() {
                deleted?;
            }
        }
        result
    }

    /// Disconnects: the app's agent is deleted on the account, its saved record is dropped.
    async fn drop_agent(&self, job: &Arc<Job>, cli: &Path, env: &Env, record: &Value) -> Result<(), Failure> {
        Self::same_account(record, &self.account(cli, env).await?)?;
        self.step(job, "setting-up");
        job.check()?;
        let agent = record.text("agent").unwrap_or("").to_owned();
        self.delete_agent(cli, env, &agent).await?;
        (self.hooks.update)(json!({ "disconnected": true }), None)?;
        lock(&self.state).lease = 0;
        self.remove_session(&agent)
    }

    fn same_account(record: &Value, identity: &Value) -> Result<(), Failure> {
        if !truthy(record.at("agent")) {
            return Ok(());
        }
        let (account, account_id) = (identity.text("account").unwrap_or(""), identity.filled("accountId"));
        let differs = match (record.filled("accountId"), account_id) {
            (Some(known), Some(given)) => known != given,
            _ => record.text("account").map(str::to_lowercase) != Some(account.to_lowercase()),
        };
        if differs { Err(Failure::new("Sign in to the same Proton account Botkins is connected to.")) } else { Ok(()) }
    }

    async fn delete_agent(&self, cli: &Path, env: &Env, agent: &str) -> Result<(), Failure> {
        static GONE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
        match self.execute(cli, &["agent", "delete", agent], env).await {
            Ok(_) => Ok(()),
            Err(error) if regex(r"(?i)(?:agent|token)[^\n\r\x{2028}\x{2029}]{0,40}(?:not found|does not exist)", &GONE).is_match(error.detail()) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Disconnects from Proton Pass: signs in again as the person to delete the app's agent.
    pub fn disconnect(self: &Arc<Self>) -> impl Future<Output = Result<Value, Failure>> + Send + use<> {
        let this = self.clone();
        async move {
            let record = this.record();
            if !truthy(record.at("agent")) {
                return Ok(this.status(false).await);
            }
            (this.hooks.writable)()?;
            let worker = this.clone();
            let started = this.launch("disconnect", move |job| async move { worker.with_account(&job, Task::Disconnect(record)).await })?;
            let mut status = this.status(false).await;
            put_some(status.as_object_mut().unwrap_or(&mut Map::new()), "session", started.text("session").map(str::to_owned));
            if let (Some(session), Some(object)) = (started.text("session"), status.as_object_mut()) {
                put(object, "session", session);
            }
            Ok(status)
        }
    }

    fn agent_dir(&self, agent: &str) -> Result<PathBuf, Failure> {
        static NAME_OF_AGENT: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
        if !regex(r"^Botkins-[a-f0-9]{24}$", &NAME_OF_AGENT).is_match(agent) {
            return Err(Failure::new("Botkins couldn't read its Proton Pass connection."));
        }
        Ok(self.dir.join(agent))
    }

    fn remove_session(&self, agent: &str) -> Result<(), Failure> {
        match fs::remove_dir_all(self.agent_dir(agent)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(Failure::plain(error.to_string())),
        }
    }

    async fn login_agent(&self, cli: &Path, env: &Env, token: &Secret) -> Result<(), Failure> {
        static BAD: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
        let mut with_token = env.clone();
        with_token.push(("PROTON_PASS_PERSONAL_ACCESS_TOKEN".into(), token.expose().to_owned()));
        match self.execute(cli, &["login"], &with_token).await {
            Ok(_) => Ok(()),
            Err(error)
                if regex(r"(?i)(?:invalid|expired|revoked|deleted)[^\n\r\x{2028}\x{2029}]{0,35}token|token[^\n\r\x{2028}\x{2029}]{0,35}(?:invalid|expired|revoked|deleted)", &BAD).is_match(error.detail()) =>
            {
                Err(setup_error("expired", EXPIRED))
            }
            Err(error) => Err(error),
        }
    }

    /// Runs the tool's command for a vault as the app's agent (or, for a person who connected
    /// before, in the older session).
    pub async fn run(&self, make_args: &(dyn Fn(Option<&str>) -> Vec<String> + Send + Sync), vault_id: Option<&str>) -> Result<String, Failure> {
        self.gate
            .run(NAME, async {
                let record = self.record();
                if record.is_null() || !truthy(&record) {
                    return self.ctx.run(NAME, "pass-cli", &make_args(vault_id), &self.ctx.proton_legacy_env()).await;
                }
                let Some(agent) = record.text("agent").filter(|agent| !agent.is_empty()) else { return Err(Failure::new(SIGN_IN)) };
                let now = self.ctx.now();
                if record.number("expiresAt").is_none_or(|at| now as f64 >= at) || lock(&self.state).revoked.as_deref() == Some(agent) {
                    return Err(Failure::new(EXPIRED));
                }
                let vault = vault_id.filter(|id| !id.is_empty()).map(|id| record.list("vaults").iter().find(|vault| vault.text("id") == Some(id)));
                if vault.is_some_and(|found| found.is_none()) {
                    return Err(Failure::new(UNSHARED));
                }
                // Older saved connections verified that both sessions used the same share ID.
                let share = vault.flatten().and_then(|vault| vault.text("agentShareId")).or(vault_id);
                let args = make_args(share);
                if args.first().map(String::as_str) == Some("vault") && args.get(1).map(String::as_str) == Some("list") {
                    return Ok(js::stringify(record.at("vaults")));
                }
                let Some(tool) = self.tool().await else { return Err(Failure::new("Install Proton Pass before reading linked credentials.")) };
                let dir = self.agent_dir(agent)?;
                let secrets = (self.hooks.record)(true)?;
                let (token, session_key) = (Secret::new(secrets.text("token").unwrap_or("")), Secret::new(secrets.text("key").unwrap_or("")));
                let env = self.env(Some(&dir), Some(session_key.expose()), &[("PROTON_PASS_AGENT_REASON", AUDIT_REASON)]);
                let log_in = || async {
                    lock(&self.state).lease = 0;
                    self.remove_session(agent)?;
                    fs::create_dir_all(&dir).map_err(|error| Failure::plain(error.to_string()))?;
                    self.login_agent(&tool.cli, &env, &token).await?;
                    lock(&self.state).lease = self.ctx.now() + LEASE;
                    Ok::<(), Failure>(())
                };
                let result = async {
                    if self.ctx.now() >= lock(&self.state).lease {
                        log_in().await?;
                    }
                    match self.execute(&tool.cli, &args.iter().map(String::as_str).collect::<Vec<_>>(), &env).await {
                        Ok(out) => Ok(out),
                        Err(_) => {
                            log_in().await?;
                            self.execute(&tool.cli, &args.iter().map(String::as_str).collect::<Vec<_>>(), &env).await
                        }
                    }
                }
                .await;
                result.map_err(|error| {
                    if error.code() == Some("expired") {
                        lock(&self.state).revoked = Some(agent.to_owned());
                        (self.hooks.changed)();
                    }
                    failure(&error, 0)
                })
            })
            .await?
    }

    /// One of the phone's Proton Pass calls, by its action name.
    pub async fn call(self: &Arc<Self>, action: &str, input: &Value) -> Result<Value, Failure> {
        match action {
            "plan" => self.plan(),
            "install" => self.install(input),
            "start" => self.start(input),
            "read" => self.read(input),
            "input" => self.input(input),
            "cancel" => self.cancel(input).await,
            "disconnect" => self.disconnect().await,
            _ => Err(Failure::new("That Proton Pass action isn't supported.")),
        }
    }
}

enum Task {
    Connect,
    Disconnect(Value),
}
