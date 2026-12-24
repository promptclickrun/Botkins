//! GitHub Copilot as a model provider: the plan side of `desktop/desktop/providers/copilot/index.mjs`
//! (status, usage, models, sign-in, sign-out). GitHub's runtime ([`crate::copilot_runtime`]) does the
//! work; Botkins never reads the GitHub sign-in itself.
//!
//! The runtime ships with Botkins, so nothing has to be installed. A newer copy the person has is used
//! instead ([`crate::copilot_cli`]). A host that ships without it asks for the Copilot CLI. Unlike the
//! JavaScript host this one downloads no newer runtime: it updates with Botkins.
//!
//! A host has one runtime, held in one slot under one lock: the account's calls and the requests it
//! lends come from the same program. While Copilot is connected it is kept running ([`Copilot::keep`]).
//! Who is connected is what the runtime says, as before; one that says nobody is is stopped again.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, json::truthy, time::now_ms};
use bk_core::BoxFuture;
use bk_gateway::plans::COPILOT_AUTO;
use bk_models::model_details;
use parking_lot::Mutex;
use tokio::sync::{Mutex as Async, Notify};
use tokio_util::sync::CancellationToken;

use crate::{
    agents::{match_model, read_agents},
    copilot_cli::{self, Candidate, NOT_VERIFIED, Selection, Shipped, Source, valid_runtime},
    copilot_runtime::{Borrowed, Launch, Lender, Runtime, Slot, Token},
    provider::{CliInfo, Provider, SignInWay},
    resolver::ProviderCli,
    updates::{Channel, Install},
    usage::copilot_usage,
};

const SIGNED_OUT: &str = "botkins-signed-out";
/// Written while GitHub says that someone is signed in here: the runtime then starts with the host. A sign-out
/// removes it. When GitHub later says that nobody is, it holds [`LAPSED`] instead: a runtime may say that only
/// because it has no network, so a computer where somebody was connected is asked again at every look, as before.
const SIGNED_IN: &str = "botkins-signed-in";
const LAPSED: &str = "lapsed";
/// Written once the first start after the update has asked who is signed in.
const FIRST_LOOK: &str = "botkins-first-look";
/// How long the models are waited for, to name those of the person's agents.
const CATALOG_WAIT: Duration = Duration::from_secs(6);
/// How long a status waits for the runtime, under what a plan screen waits for any provider: an account that is
/// connected then reads as connected and starting, never as signed out.
const STATUS_WAIT: Duration = Duration::from_secs(8);
/// A runtime that ran this long before it ended is started again at once.
const SETTLED: Duration = Duration::from_secs(30);
/// How long "nobody is signed in" is remembered. A screen with the plans asks every two minutes, and each answer
/// would cost a start of the runtime.
const NOBODY_FOR: Duration = Duration::from_secs(10 * 60);
/// The longest pause between two starts of a runtime that keeps ending.
const LONGEST_PAUSE: Duration = Duration::from_secs(10 * 60);

/// How the Copilot program is installed.
pub fn install() -> Install {
    Install {
        command: Some("npm install -g @github/copilot".to_owned()),
        url: Some("https://docs.github.com/copilot/how-tos/set-up/install-copilot-cli".to_owned()),
        npm_package: Some("@github/copilot".to_owned()),
        self_update_args: Vec::new(),
        channel: Some(Channel::Npm { package: "@github/copilot".to_owned(), registry: None }),
    }
}

/// Whether the account may use a model the runtime lists.
fn offered(model: &Value) -> bool {
    let policy = model.at("policy");
    policy.is_null() || !policy.truthy("state") || policy.text("state") == Some("enabled")
}

/// The model a new chat starts on, where GitHub's list would start on "auto" (it names no default of
/// its own): the newest Claude Sonnet, which GitHub's command line starts on, else the first it lists
/// as versatile, else the first.
pub fn recommended(list: &[Value]) -> Option<&str> {
    let offered: Vec<(&str, &Value)> =
        list.iter().filter(|model| offered(model)).filter_map(|model| Some((model.text("id").filter(|id| *id != COPILOT_AUTO)?, model))).collect();
    let release = |id: &str| id.strip_prefix("claude-sonnet-")?.split('.').map(|part| part.parse::<u32>().ok()).collect::<Option<Vec<_>>>();
    offered
        .iter()
        .filter_map(|(id, _)| Some((release(id)?, *id)))
        .max()
        .map(|(_, id)| id)
        .or_else(|| offered.iter().find(|(_, model)| model.text("modelPickerCategory") == Some("versatile")).map(|(id, _)| *id))
        .or_else(|| offered.first().map(|(id, _)| *id))
        // A plan with nothing else.
        .or_else(|| list.iter().find(|model| model.text("id") == Some(COPILOT_AUTO)).map(|_| COPILOT_AUTO))
}

/// What a sign-in's last step asks before the runtime keeps it: the answer, or none when there is none to give.
pub fn login_answer(result: &Value) -> Option<Value> {
    match result.text("status") {
        Some("needs-plaintext-consent") => Some(json!("allow")),
        Some("needs-account-selection") => {
            let offered: Vec<&Value> = result.list("accounts").iter().filter(|account| account.filled("selectionId").is_some()).collect();
            let chosen = offered
                .iter()
                .find(|account| result.filled("login").is_some() && account.text("login") == result.text("login"))
                .copied()
                .or(if offered.len() == 1 { offered.first().copied() } else { None });
            chosen.and_then(|chosen| chosen.filled("selectionId")).map(Value::from)
        }
        _ => None,
    }
}

/// What the host knows that the provider needs beside the person's own tool.
#[derive(Clone, Default)]
pub struct Host {
    /// The runtime that ships with Botkins.
    pub shipped: Option<Shipped>,
    /// A data folder named by hand, for a trial: it never uses the sign-in in the keychain.
    pub trial: bool,
    /// The GitHub token the person pasted, when one is kept.
    pub token: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    /// Whether the person has Copilot switched on; none: it is.
    pub enabled: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

/// The runtime that runs, and why it is not the one that was chosen.
struct Running {
    candidate: Candidate,
    note: Option<&'static str>,
    prerelease: bool,
}

impl Running {
    /// The runtime started from `program`, else the one that would be.
    fn of(selection: &Selection, program: Option<&str>) -> Option<Self> {
        let first = selection.candidates.first()?;
        let used = program.and_then(|program| selection.candidates.iter().find(|candidate| candidate.path == program)).unwrap_or(first);
        let note = if used == first { selection.note } else { Some(NOT_VERIFIED) };
        Some(Self { candidate: used.clone(), note, prerelease: selection.prerelease })
    }

    /// What Settings says of it. Nothing for the shipped one used as it should be: Settings knows that
    /// as bundled, and takes a runtime line to mean that this host can install newer ones.
    fn told(&self) -> Option<Value> {
        if self.candidate.source == Source::Bundled && self.note.is_none() {
            return None;
        }
        let mut out = Map::new();
        if !self.candidate.version.is_empty() {
            out.put("installedVersion", self.candidate.version.as_str());
        }
        out.put("source", self.candidate.source.name());
        out.put("channel", if self.prerelease { "prerelease" } else { "stable" });
        out.put("updateAvailable", false);
        if let Some(note) = self.note {
            out.put("fallbackReason", note);
        }
        Some(Value::Object(out))
    }
}

struct Flow {
    owner: Option<String>,
    cancelled: Arc<AtomicBool>,
    /// The runtime's id of the sign-in, once it began.
    id: Arc<Mutex<Option<(String, Value)>>>,
}

/// Why a runtime is asked for. A step on the account (sign in, sign out, its status) may start one for an account
/// that is switched off or unknown; a use of it (a borrow, the models, the usage) only for one that is signed in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Demand {
    Account,
    Use,
}

/// How long the keeper waits before another start: none after a run that held, then longer while it keeps ending.
#[derive(Default)]
struct Pause {
    failures: u32,
}

impl Pause {
    fn after(&mut self, ran: Duration) -> Duration {
        if ran >= SETTLED {
            self.failures = 0;
        }
        let wait = match self.failures {
            0 => Duration::ZERO,
            n => Duration::from_secs(1 << (n - 1).min(10)).min(LONGEST_PAUSE),
        };
        self.failures = self.failures.saturating_add(1);
        wait
    }
}

struct Shared {
    cli: Arc<ProviderCli>,
    base_directory: Option<PathBuf>,
    working_directory: Option<PathBuf>,
    host: Host,
    /// The runtimes to try, looked for once until the runtime stops.
    selection: Async<Option<Arc<Selection>>>,
    /// The one runtime, with the sign-in it was started with. Everything that starts or ends it holds this lock.
    slot: Async<Option<(Runtime, String)>>,
    /// How many starts failed, and the last one: the sign-in it was tried with, and what it said.
    failed: Mutex<(u64, Option<(String, Error)>)>,
    lender: Lender,
    running: Mutex<Option<Running>>,
    flow: Mutex<Option<Flow>>,
    /// When GitHub last said that nobody is signed in, on a computer where nobody was, and the status made of it.
    nobody: Mutex<Option<(Instant, Option<Value>)>>,
    /// GitHub confirmed a sign-in since the host started (the marker says so for a later one).
    confirmed: AtomicBool,
    /// Wakes the keeper: what it rests on may have changed.
    poke: Notify,
    /// The host is ending: nothing more is started.
    closed: CancellationToken,
    bypass_list_cache: AtomicBool,
    /// The person's own Copilot folder. Its agents are offered as bots, and nothing else in it is read.
    user_home: OnceLock<PathBuf>,
}

/// GitHub Copilot. Cheap to clone: the clones share one runtime.
#[derive(Clone)]
pub struct Copilot(Arc<Shared>);

impl Copilot {
    /// `base_directory` is the runtime's own folder (its account and sessions); none uses the person's.
    /// `cli` is how the person's own `copilot` is looked for.
    pub fn new(cli: Arc<ProviderCli>, base_directory: Option<PathBuf>, working_directory: Option<PathBuf>, host: Host) -> Self {
        Self(Arc::new(Shared {
            cli,
            base_directory,
            working_directory,
            host,
            selection: Async::new(None),
            slot: Async::new(None),
            failed: Mutex::default(),
            lender: Lender::default(),
            running: Mutex::new(None),
            flow: Mutex::new(None),
            nobody: Mutex::new(None),
            confirmed: AtomicBool::new(false),
            poke: Notify::new(),
            closed: CancellationToken::new(),
            bypass_list_cache: AtomicBool::new(false),
            user_home: OnceLock::new(),
        }))
    }

    pub fn set_user_home(&self, home: PathBuf) {
        let _ = self.0.user_home.set(home);
    }

    /// The address and headers that sign one request to `model`, borrowed from the host's runtime.
    pub async fn lend(&self, model: Option<&str>) -> Result<Borrowed> {
        self.0.lender.borrow(&Borrowing(self.0.clone()), model).await
    }

    /// Keeps the runtime there while Copilot is connected: it starts with the host, comes back when it ends and is
    /// never stopped for being idle. `changed` is told when another one is ready, or when it can't be started.
    /// `used_before` says whether the person used Copilot, and is asked at the first start after the update.
    pub fn keep(&self, changed: impl Fn() + Send + Sync + 'static, used_before: impl FnOnce() -> bool + Send + 'static) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let me = self.0.clone();
        runtime.spawn(async move {
            me.drop_relay_folder().await;
            me.first_look(used_before).await;
            me.keeper(changed).await;
        });
    }

    /// Something the choice to run it rests on changed: a sign-in, the switch, a token.
    pub fn look_again(&self) {
        self.0.look_again();
    }

    /// The host is ending: the keeper leaves, and nothing more is started.
    pub fn close(&self) {
        self.0.closed.cancel();
    }
}

/// The host's runtime as a borrow asks for it.
struct Borrowing(Arc<Shared>);

impl Slot for Borrowing {
    fn runtime(&self) -> BoxFuture<Result<Runtime>> {
        let me = self.0.clone();
        Box::pin(async move { me.runtime(Demand::Use).await })
    }
}

/// Whether the `config.json` of Botkins' own runtime names someone who is signed in.
fn names_a_user(folder: &Path) -> bool {
    let text = std::fs::read_to_string(folder.join("config.json")).unwrap_or_default();
    // The runtime writes comment lines above its JSON.
    let text = text.lines().filter(|line| !line.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    let accounts: Value = serde_json::from_str(&text).unwrap_or_default();
    !accounts.at("lastLoggedInUser").is_null() || !accounts.list("loggedInUsers").is_empty()
}

impl Shared {
    fn signed_out_file(&self) -> Option<PathBuf> {
        self.base_directory.as_ref().map(|base| base.join(SIGNED_OUT))
    }

    fn signed_out(&self) -> bool {
        self.signed_out_file().is_some_and(|file| file.exists())
    }

    /// `BOTKINS_<NAME>`, then the name the app had before.
    fn setting(&self, name: &str) -> Option<&str> {
        let machine = self.cli.machine();
        machine.var(&format!("BOTKINS_{name}")).or_else(|| machine.var(&format!("COMMANDER_{name}")))
    }

    fn pasted_token(&self) -> Option<String> {
        self.host.token.as_ref().and_then(|token| token())
    }

    /// How the runtime signs in, by the JavaScript host's rules (`githubOptions`, `trialGitHub`): with the
    /// pasted token, else in a trial with the token given for it or not at all, else with the saved sign-in
    /// unless the person signed out here. Gives a token, and whether the saved sign-in is loaded.
    fn sign_in_rule(&self, load_saved_account: bool) -> (Option<Token>, bool) {
        if let Some(token) = self.pasted_token() {
            return (Some(Token(token)), false);
        }
        if self.host.trial && self.setting("COPILOT_SIGNIN") != Some("keychain") {
            // The JavaScript host also asks the GitHub CLI for its token here. This one asks nothing of the keychain.
            let token = (self.setting("SIGNED_OUT") != Some("1")).then(|| self.setting("COPILOT_TOKEN")).flatten();
            return (token.map(|token| Token(token.to_owned())), false);
        }
        (None, load_saved_account || !self.signed_out())
    }

    /// What a running runtime's sign-in rests on: it is started again when this changes.
    fn stamp(&self) -> String {
        format!("{}|{}", self.signed_out(), self.pasted_token().unwrap_or_default())
    }

    /// Whether a token was given to sign in with: pasted here, or the trial's.
    fn given_token(&self) -> bool {
        self.sign_in_rule(false).0.is_some()
    }

    /// Signed out here, with no token that would sign in all the same: there is nothing to ask a runtime.
    fn signed_out_for_good(&self) -> bool {
        let environment = !self.host.trial
            && ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"].iter().any(|name| self.cli.machine().var(name).is_some_and(|token| !token.is_empty()));
        self.signed_out() && !self.given_token() && !environment
    }

    fn marker(&self) -> Option<PathBuf> {
        self.base_directory.as_ref().map(|base| base.join(SIGNED_IN))
    }

    /// GitHub says someone is signed in here.
    fn confirm(&self) {
        if self.signed_out() {
            return;
        }
        let new = !self.signed_in_here();
        self.confirmed.store(true, Ordering::SeqCst);
        if let Some(base) = &self.base_directory {
            let _ = crate::files::private_dir(base);
            let _ = std::fs::write(base.join(SIGNED_IN), "");
        }
        // The keeper waits for a change, and this is one.
        if new {
            self.poke.notify_waiters();
        }
    }

    /// GitHub says that nobody is signed in. That somebody was stays on record.
    fn lapse(&self) {
        self.confirmed.store(false, Ordering::SeqCst);
        if let Some(marker) = self.marker().filter(|marker| marker.exists()) {
            let _ = std::fs::write(marker, LAPSED);
        }
    }

    /// The sign-in was removed on purpose.
    fn unconfirm(&self) {
        self.confirmed.store(false, Ordering::SeqCst);
        if let Some(marker) = self.marker() {
            let _ = std::fs::remove_file(marker);
        }
    }

    /// Whether GitHub said that someone is signed in here, and nothing changed that since.
    fn signed_in_here(&self) -> bool {
        !self.signed_out()
            && (self.confirmed.load(Ordering::SeqCst) || self.marker().is_some_and(|marker| std::fs::read(marker).is_ok_and(|held| held.is_empty())))
    }

    /// Whether somebody was connected here and didn't sign out, whatever GitHub said last.
    fn somebody_was_here(&self) -> bool {
        !self.signed_out() && self.marker().is_some_and(|marker| marker.exists())
    }

    /// Whether there is an account here without asking: a token, or a sign-in GitHub confirmed.
    fn known(&self) -> bool {
        self.given_token() || self.signed_in_here()
    }

    /// Keeps a "nobody is signed in" for a while. Not where somebody was connected: that is asked again at every look.
    fn heard_nobody(&self, status: Option<Value>) {
        if !self.somebody_was_here() {
            *self.nobody.lock() = Some((Instant::now(), status));
        }
    }

    /// The kept "nobody", while it still counts, with the status made of it.
    fn nobody_lately(&self) -> Option<Option<Value>> {
        if self.known() {
            return None;
        }
        self.nobody.lock().as_ref().filter(|(since, _)| since.elapsed() < NOBODY_FOR).map(|(_, status)| status.clone())
    }

    fn switched_on(&self) -> bool {
        self.host.enabled.as_ref().is_none_or(|enabled| enabled())
    }

    /// Whether a runtime is to be kept.
    fn wanted(&self) -> bool {
        self.switched_on() && self.known()
    }

    /// The versions before lent from a second runtime, with a folder of its own beside this one: a copy of which
    /// account is signed in, and what that runtime wrote. Nothing reads it any more.
    async fn drop_relay_folder(&self) {
        let Some(base) = &self.base_directory else { return };
        let mut folder = base.clone().into_os_string();
        folder.push("-relay");
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(folder)).await;
    }

    /// Asks the runtime who is signed in, at the first start after the update, where nothing here says so. The sign-in
    /// may be GitHub CLI's or the person's own program's, which leave nothing with Botkins.
    async fn first_look(self: &Arc<Self>, used_before: impl FnOnce() -> bool) {
        let Some(base) = &self.base_directory else { return };
        let looked = base.join(FIRST_LOOK);
        let first = !looked.exists();
        let _ = crate::files::private_dir(base);
        // Shown as connected until the runtime says otherwise: the version before left a sign-in, or used Copilot.
        if first && !self.signed_out() && (names_a_user(base) || used_before()) {
            self.confirm();
        }
        if first && self.switched_on() && !self.signed_out_for_good() && self.asked_status().await.is_err() {
            // Looked again at the next start.
            return;
        }
        let _ = std::fs::write(looked, "");
    }

    async fn selection(&self) -> Arc<Selection> {
        let mut kept = self.selection.lock().await;
        if let Some(selection) = kept.as_ref() {
            return selection.clone();
        }
        let named = self.cli.override_path();
        let found = copilot_cli::select(self.cli.machine(), named.as_deref(), self.base_directory.as_deref(), self.host.shipped.as_ref()).await;
        let found = Arc::new(found);
        // Nothing yet: looked for again next time, so that an install is seen.
        if !found.candidates.is_empty() {
            *kept = Some(found.clone());
        }
        found
    }

    async fn launch(&self, load_saved_account: bool) -> Result<Launch> {
        let selection = self.selection().await;
        let env = self.cli.environment(&[]).await;
        if let Some(base) = &self.base_directory {
            let _ = crate::files::private_dir(base);
        }
        let (token, use_logged_in_user) = self.sign_in_rule(load_saved_account);
        let log_level = self.setting("COPILOT_LOG").map(str::to_owned);
        // Each runtime to try, with the next one to try when it doesn't start.
        let mut launch: Option<Launch> = None;
        for candidate in selection.candidates.iter().rev() {
            let mut env = env.clone();
            let shipped = candidate.source == Source::Bundled;
            if shipped {
                // A named program that was turned down is not picked up again by the runtime.
                env.remove("COPILOT_CLI_PATH");
            }
            launch = Some(Launch {
                file: candidate.path.clone(),
                base_directory: self.base_directory.clone(),
                working_directory: self.working_directory.clone(),
                env,
                use_logged_in_user,
                lend: true,
                token: token.clone(),
                log_level: log_level.clone(),
                version: (!shipped).then(|| candidate.version.clone()),
                or: launch.map(Box::new),
            });
        }
        launch.ok_or_else(|| {
            Error::new(
                "The GitHub Copilot CLI isn't installed. Install it from https://docs.github.com/copilot/how-tos/set-up/install-copilot-cli and try again.",
            )
        })
    }

    /// Starts a program: the one place a runtime is made.
    async fn start(&self, load_saved_account: bool) -> Result<Runtime> {
        let launch = self.launch(load_saved_account).await?;
        Runtime::start(&launch).await.map_err(|error| Error::new(error.message))
    }

    /// The host's runtime: the one that runs, or a new one. In a task of its own, so that a caller that gives up
    /// doesn't leave a program half started.
    async fn runtime(self: &Arc<Self>, demand: Demand) -> Result<Runtime> {
        let me = self.clone();
        tokio::spawn(async move { me.held_runtime(demand).await }).await.unwrap_or_else(|_| Err(Error::new("The Copilot runtime stopped.")))
    }

    async fn held_runtime(&self, demand: Demand) -> Result<Runtime> {
        let failures = self.failed.lock().0;
        let mut held = self.slot.lock().await;
        if self.closed.is_cancelled() {
            return Err(Error::new("The Copilot runtime stopped."));
        }
        // Asked under the lock: a sign-out made while this waited is heeded.
        // Signed out on purpose is a refusal, which ends the turn that asked. Anything else may pass, as a computer
        // that starts before its network does, so that turn tries again.
        let signed_out = || {
            let message = "GitHub Copilot isn't signed in.";
            if self.signed_out_for_good() { Error::coded("401", message) } else { Error::new(message) }
        };
        // A use of it, as the list of models, starts nothing for an account that was just found not to be there.
        if demand == Demand::Use && (!self.switched_on() || self.signed_out_for_good() || self.nobody_lately().is_some()) {
            return Err(signed_out());
        }
        let stamp = self.stamp();
        let running = held.as_ref().filter(|(runtime, started_with)| !runtime.is_closed() && *started_with == stamp).map(|(runtime, _)| runtime.clone());
        let runtime = match running {
            Some(runtime) => runtime,
            None => {
                // Whoever waited while a start failed is told the same: a turn never waits behind one start after
                // another of a program that hangs.
                if let (count, Some((tried, error))) = &*self.failed.lock()
                    && *count != failures
                    && *tried == stamp
                {
                    return Err(error.clone());
                }
                self.retire(&mut held).await;
                let runtime = match self.start(false).await {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        let mut failed = self.failed.lock();
                        *failed = (failed.0 + 1, Some((stamp, error.clone())));
                        return Err(error);
                    }
                };
                self.hold(&mut held, runtime.clone(), stamp).await;
                runtime
            }
        };
        // Nothing here says who is signed in, so the runtime does, before it is used.
        if demand == Demand::Use && !self.known() {
            if !runtime.auth_status().await.map_err(|error| Error::new(error.message))?.truthy("isAuthenticated") {
                // Of course nobody is signed in while a sign-in waits for the person, and it runs on this runtime.
                if self.flow.lock().is_none() {
                    self.retire(&mut held).await;
                    self.heard_nobody(None);
                }
                return Err(signed_out());
            }
            self.confirm();
        }
        Ok(runtime)
    }

    async fn hold(&self, held: &mut Option<(Runtime, String)>, runtime: Runtime, stamp: String) {
        let selection = self.selection().await;
        *self.running.lock() = Running::of(&selection, Some(runtime.program()));
        *held = Some((runtime, stamp));
        self.poke.notify_waiters();
    }

    /// Ends the runtime the slot holds, and the session that borrowed from it. Which program it was stays known.
    async fn retire(&self, held: &mut Option<(Runtime, String)>) {
        let Some((old, _)) = held.take() else { return };
        if let Some(session) = self.lender.take_session(old.id())
            && !old.is_closed()
        {
            let _ = tokio::time::timeout(Duration::from_secs(2), old.delete_session(&session)).await;
        }
        old.stop().await;
    }

    /// Stops the runtime. The next start looks for the programs again.
    async fn stop_runtime(&self) {
        let mut held = self.slot.lock().await;
        self.retire(&mut held).await;
        self.running.lock().take();
        self.selection.lock().await.take();
        self.look_again();
    }

    /// Ends a runtime that has nobody to run for. A sign-in that waits for the person keeps it.
    async fn stop_unneeded(&self) {
        let mut held = self.slot.lock().await;
        let signing_in = self.flow.lock().is_some();
        if !signing_in && !self.known() {
            self.retire(&mut held).await;
        }
    }

    /// Waits on the runtime's end, and starts another while Copilot is connected. It never looks by the clock: only a
    /// runtime that keeps ending is waited for, from a second to ten minutes.
    async fn keeper(self: Arc<Self>, changed: impl Fn() + Send + Sync) {
        let mut pause = Pause::default();
        // The runtime that is watched, and since when.
        let mut watched: Option<(u64, Instant)> = None;
        while !self.closed.is_cancelled() {
            // Registered before anything is looked at, so that a change made meanwhile wakes it.
            let poked = self.poke.notified();
            tokio::pin!(poked);
            poked.as_mut().enable();
            // What makes it unwanted (a sign-out, the switch) stops it itself.
            if !self.wanted() {
                tokio::select! {
                    () = self.closed.cancelled() => return,
                    () = &mut poked => continue,
                }
            }
            let wait = match self.runtime(Demand::Use).await {
                Ok(runtime) => {
                    if watched.is_none_or(|(id, _)| id != runtime.id()) {
                        watched = Some((runtime.id(), Instant::now()));
                        changed();
                    }
                    let mut exited = runtime.exited();
                    tokio::select! {
                        () = self.closed.cancelled() => return,
                        () = &mut poked => continue,
                        _ = exited.wait_for(|done| *done) => {}
                    }
                    // Stopped or replaced on purpose: nothing to wait out.
                    if self.slot.lock().await.as_ref().is_none_or(|(held, _)| held.id() != runtime.id()) {
                        continue;
                    }
                    tracing::warn!("GitHub Copilot's runtime ended by itself; it is started again");
                    pause.after(watched.map_or(Duration::ZERO, |(_, since)| since.elapsed()))
                }
                Err(error) => {
                    if !self.wanted() || self.closed.is_cancelled() {
                        continue;
                    }
                    tracing::warn!("GitHub Copilot's runtime didn't start: {}", error.message());
                    let first = pause.failures == 0;
                    let wait = pause.after(Duration::ZERO);
                    if first {
                        changed();
                    }
                    wait
                }
            };
            tokio::select! {
                () = self.closed.cancelled() => return,
                () = &mut poked => {}
                () = tokio::time::sleep(wait) => {}
            }
        }
    }

    async fn auth(self: &Arc<Self>) -> Result<Value> {
        if self.signed_out_for_good() {
            return Ok(json!({ "connected": false }));
        }
        let status = self.runtime(Demand::Account).await?.auth_status().await.map_err(|error| Error::new(error.message))?;
        if status.truthy("isAuthenticated") {
            self.confirm();
        }
        let mut out = Map::new();
        out.put("connected", status.truthy("isAuthenticated"));
        // What the runtime doesn't say is left out, not sent empty.
        for (name, said) in [("login", "login"), ("type", "authType"), ("host", "host")] {
            out.set(name, Some(status.at(said)).filter(|value| !value.is_null()).cloned());
        }
        Ok(Value::Object(out))
    }

    async fn status(self: &Arc<Self>) -> Result<Value> {
        let selection = self.selection().await;
        if selection.candidates.is_empty() {
            let install = install();
            return Ok(json!({
                "installed": false,
                "connected": false,
                "signIn": "browser",
                "signOut": false,
                "message": "Install the GitHub Copilot CLI to use your Copilot plan.",
                "install": { "url": install.url, "command": install.command },
            }));
        }
        if self.signed_out_for_good() {
            // Nothing is started to say that nobody is signed in.
            let version = selection.candidates.first().map(|candidate| candidate.version.clone()).filter(|version| valid_runtime(version, true));
            let mut out = Map::new();
            out.put("installed", true);
            if let Some(version) = version {
                out.put("version", version);
            }
            out.put("connected", false);
            out.put("signIn", "browser");
            out.put("signOut", false);
            out.put("message", "Sign in with a GitHub account that has Copilot access.");
            return Ok(Value::Object(out));
        }
        if let Some(Some(status)) = self.nobody_lately() {
            return Ok(status);
        }
        // In a task of its own: it goes on to its end when this gives up.
        let me = self.clone();
        let asked = tokio::time::timeout(STATUS_WAIT, tokio::spawn(async move { me.asked_status().await })).await;
        let known = self.known();
        let mut kept = Map::new();
        kept.put("installed", true);
        kept.put("connected", known);
        kept.put("signIn", "browser");
        kept.put("signOut", false);
        if known {
            kept.put("plan", "GitHub Copilot");
        }
        match asked {
            Ok(Ok(Ok(status))) => return Ok(status),
            // An account that is known to be there never reads as signed out because its runtime failed.
            Ok(Ok(Err(error))) if known => kept.put("error", error.message()),
            Ok(Ok(Err(error))) => return Err(error),
            Ok(Err(_)) => return Err(Error::new("The Copilot runtime stopped.")),
            Err(_) => kept.put("starting", true),
        }
        Ok(Value::Object(kept))
    }

    /// The status as the runtime says it.
    async fn asked_status(self: &Arc<Self>) -> Result<Value> {
        let auth = self.auth().await?;
        let version = match self.runtime(Demand::Account).await {
            Ok(runtime) => {
                runtime.status().await.ok().and_then(|status| status.text("version").filter(|version| valid_runtime(version, true)).map(str::to_owned))
            }
            Err(_) => None,
        };
        // A sign-in that came from the GitHub CLI or a token is removed there, not here.
        let connected = auth.truthy("connected");
        if !connected {
            self.lapse();
            self.stop_unneeded().await;
        }
        let kind = auth.text("type").unwrap_or("");
        let managed = connected && !kind.is_empty() && kind != "user";
        let mut out = Map::new();
        out.put("installed", true);
        if let Some(version) = version {
            out.put("version", version);
        }
        out.put("connected", connected);
        if let Some(login) = auth.filled("login") {
            out.put("account", login);
        }
        out.put("signIn", "browser");
        out.put("signOut", connected && !managed);
        if connected {
            let plan = if managed {
                let how = match kind {
                    "gh-cli" => "the GitHub CLI",
                    "env" => "an environment token",
                    "token" => "a token",
                    "api-key" => "an API key",
                    "hmac" => "a GitHub App",
                    other => other,
                };
                format!("Signed in through {how}")
            } else {
                "GitHub Copilot".to_owned()
            };
            out.put("plan", plan);
        } else {
            out.put("message", "Sign in with a GitHub account that has Copilot access.");
        }
        let out = Value::Object(out);
        if connected {
            self.nobody.lock().take();
        } else {
            self.heard_nobody(Some(out.clone()));
        }
        Ok(out)
    }

    /// The Copilot plan and what is left of the month's allowances, as GitHub's own runtime reads them.
    async fn usage(self: &Arc<Self>) -> Result<Option<Value>> {
        let runtime = self.runtime(Demand::Use).await?;
        let auth = runtime.auth_status().await.map_err(|error| Error::new(error.message))?;
        if !auth.truthy("isAuthenticated") {
            return Err(Error::new("GitHub Copilot isn't signed in."));
        }
        if auth.text("authType") == Some("api-key") {
            return Ok(Some(json!({ "account": "api-key", "limits": [], "source": "GitHub Copilot" })));
        }
        let quota = match runtime.quota().await {
            Ok(quota) => quota,
            // A runtime without the call has no usage to show.
            Err(error) if error.code == json!(-32601) => return Ok(None),
            Err(error) => return Err(Error::new(error.message)),
        };
        let current = runtime.current_auth().await;
        let user = current
            .as_ref()
            .map(|current| current.at("authInfo").at("copilotUser").clone())
            .filter(|user| !user.is_null())
            .or_else(|| auth.filled("copilotPlan").map(|plan| json!({ "copilot_plan": plan })))
            .unwrap_or(Value::Null);
        let mut usage = copilot_usage(&quota, &user, now_ms())?;
        usage.put("source", "GitHub Copilot");
        Ok(Some(usage))
    }

    async fn models(self: &Arc<Self>) -> Result<Vec<Value>> {
        let runtime = self.runtime(Demand::Use).await?;
        let _ = self.bypass_list_cache.swap(false, Ordering::SeqCst);
        let list = runtime.models().await.map_err(|error| Error::new(error.message))?;
        let recommended = recommended(&list);
        // "auto" too: the Free and Student plans have no other (`bk_gateway::copilot`).
        Ok(list
            .iter()
            .map(|model| {
                let id = model.text("id").unwrap_or_default();
                let mut out = Map::new();
                out.put("id", id);
                out.put("name", model.filled("name").unwrap_or(id));
                out.put("provider", "copilot");
                // The runtime's own reference to where the model comes from (Copilot itself or a configured endpoint).
                if let Some(source) = model.at("provider").filled("id") {
                    out.put("source", source);
                }
                let mut efforts: Vec<&str> = Vec::new();
                for effort in model.list("supportedReasoningEfforts").iter().filter_map(Value::as_str) {
                    if !efforts.contains(&effort) {
                        efforts.push(effort);
                    }
                }
                out.put("efforts", efforts.iter().map(|effort| Value::from(*effort)).collect::<Vec<_>>());
                if let Some(default) = model.at("defaultReasoningEffort").as_str() {
                    out.put("defaultEffort", default);
                }
                let supports = model.at("capabilities").at("supports");
                // A model that thinks only adaptively refuses a thinking budget: a harness that speaks
                // Anthropic's API to it must ask for adaptive thinking.
                if matches!(supports.text("adaptive_thinking"), Some("adaptive_only" | "required")) {
                    out.put("adaptiveThinking", true);
                }
                let limits = model.at("capabilities").at("limits");
                let mut raw = Map::new();
                raw.put("contextWindow", limits.at("max_context_window_tokens").clone());
                raw.put("maxPrompt", limits.at("max_prompt_tokens").clone());
                raw.put("maxOutput", limits.at("max_output_tokens").clone());
                raw.put("vision", supports.at("vision").clone());
                raw.put("tools", if supports.at("toolCalls").is_null() { supports.at("tool_calls").clone() } else { supports.at("toolCalls").clone() });
                raw.put("vendor", model.at("vendor").clone());
                raw.put("tier", model.at("modelPickerPriceCategory").clone());
                out.extend(model_details(&Value::Object(raw)));
                if recommended == Some(id) {
                    out.put("recommended", true);
                }
                out.put("available", offered(model));
                Value::Object(out)
            })
            .collect())
    }

    /// GitHub's sign-in. `open` opens the page in the person's browser on this computer. A host with
    /// no browser passes `device` instead: GitHub's device sign-in, where the person types a one-time
    /// code on a page they open on any device.
    async fn sign_in(self: &Arc<Self>, way: SignInWay) -> Result<()> {
        let (cancelled, id) = {
            let mut held = self.flow.lock();
            if held.as_ref().is_some_and(|flow| !flow.cancelled.load(Ordering::SeqCst)) {
                return Err(Error::new("A Copilot sign-in is already in progress on this host."));
            }
            let cancelled = Arc::new(AtomicBool::new(false));
            let id = Arc::new(Mutex::new(None));
            *held = Some(Flow { owner: way.owner.clone(), cancelled: cancelled.clone(), id: id.clone() });
            (cancelled, id)
        };
        let outcome = self.authorize(&way, &cancelled, &id).await;
        *self.flow.lock() = None;
        let finished = match outcome {
            Ok(_) if cancelled.load(Ordering::SeqCst) => Err(Error::new("Sign-in cancelled.")),
            Ok(Some(approved)) => self.resume_approved(&approved, &cancelled).await,
            Ok(None) => {
                self.confirm();
                Ok(())
            }
            Err(error) => Err(error),
        };
        // What was borrowed before may be another account's, and a flow that failed leaves nothing to run for.
        self.lender.forget();
        self.stop_unneeded().await;
        self.look_again();
        finished
    }

    fn look_again(&self) {
        self.nobody.lock().take();
        self.poke.notify_waiters();
    }

    async fn authorize(self: &Arc<Self>, way: &SignInWay, cancelled: &AtomicBool, id: &Mutex<Option<(String, Value)>>) -> Result<Option<Value>> {
        if cancelled.load(Ordering::SeqCst) {
            return Err(Error::new("Sign-in cancelled."));
        }
        let runtime = self.runtime(Demand::Account).await?;
        let fail = |error: crate::rpc::RpcError| Error::new(error.message);
        let session = runtime.open_session(None).await.map_err(fail)?;
        let outcome = async {
            let begun = runtime.login_begin(&session, if way.device.is_some() { "device-code" } else { "web" }).await.map_err(fail)?;
            let (flow_id, step) = (begun.at("flowId").clone(), begun.at("step").clone());
            *id.lock() = Some((session.clone(), flow_id.clone()));
            let finished = async {
                if cancelled.load(Ordering::SeqCst) {
                    return Err(Error::new("Sign-in cancelled."));
                }
                if let Some(device) = &way.device {
                    let from_github = step
                        .text("verificationUri")
                        .and_then(|uri| url::Url::parse(uri).ok())
                        .is_some_and(|uri| uri.origin().ascii_serialization() == "https://github.com");
                    if step.text("kind") != Some("device-code") || !from_github {
                        return Err(Error::new("GitHub didn't offer a one-time code. Sign in with a GitHub token instead."));
                    }
                    device(step.text("userCode").unwrap_or("").to_owned(), step.text("verificationUri").unwrap_or("").to_owned()).await;
                } else {
                    let from_github = step
                        .text("url")
                        .and_then(|url| url::Url::parse(url).ok())
                        .is_some_and(|url| url.origin().ascii_serialization() == "https://github.com");
                    if step.text("kind") != Some("open-url") || !from_github {
                        return Err(Error::new("Open Copilot CLI and run /login to connect your account."));
                    }
                    let Some(open) = &way.open else { return Err(Error::new("This sign-in needs a browser on this computer.")) };
                    open(step.text("url").unwrap_or("").to_owned()).await?;
                }
                let mut input: Option<Value> = None;
                let mut answered: Vec<String> = Vec::new();
                let next = loop {
                    let next = match runtime.login_advance(&session, &flow_id, input.as_ref()).await {
                        Ok(next) => next,
                        Err(error) => return Err(if cancelled.load(Ordering::SeqCst) { Error::new("Sign-in cancelled.") } else { fail(error) }),
                    };
                    if cancelled.load(Ordering::SeqCst) || next.text("kind") != Some("completed") {
                        input = None;
                        if next.text("kind") == Some("awaiting") && !cancelled.load(Ordering::SeqCst) {
                            continue;
                        }
                        break next;
                    }
                    // GitHub said yes, but the runtime may still need an answer before it keeps the sign-in.
                    // Each question is answered once: asked again, the answer wasn't taken.
                    let question = next.at("result").text("status").unwrap_or("").to_owned();
                    input = if answered.contains(&question) { None } else { login_answer(next.at("result")) };
                    if input.is_none() {
                        break next;
                    }
                    answered.push(question);
                };
                if cancelled.load(Ordering::SeqCst) {
                    return Err(Error::new("Sign-in cancelled."));
                }
                let status = if next.text("kind") == Some("completed") { next.at("result").text("status").map(str::to_owned) } else { None };
                match status.as_deref() {
                    Some("declined") => return Err(Error::new("GitHub Copilot's sign-in wasn't saved on this computer. Sign in with a GitHub token instead.")),
                    Some("needs-account-selection") => {
                        return Err(Error::new("GitHub Copilot asked which account to use. Sign in with a GitHub token instead."));
                    }
                    // Any other answer that isn't "completed" left the sign-in unkept. Another sign-in on the
                    // computer (the GitHub CLI's) would still make the check below pass, so it is not asked.
                    Some(other) if other != "completed" => {
                        return Err(Error::new(format!("Sign-in incomplete: GitHub Copilot didn't keep it ({other}). Sign in with a GitHub token instead.")));
                    }
                    _ => {}
                }
                if next.text("kind") != Some("completed") {
                    return Err(Error::new(next.filled("message").unwrap_or("GitHub did not finish approving this sign-in. Try again.")));
                }
                if self.signed_out_file().is_some_and(|file| file.exists()) {
                    if status.as_deref() != Some("completed") || next.at("result").filled("login").is_none() {
                        return Err(Error::new("GitHub did not confirm which account it approved. Try again."));
                    }
                    return Ok(Some(next.at("result").clone()));
                }
                let auth = runtime.auth_status().await.map_err(fail)?;
                if !auth.truthy("isAuthenticated") {
                    return Err(Error::new("Copilot could not load the GitHub sign-in on this host. Try again."));
                }
                Ok(None)
            }
            .await;
            let _ = runtime.login_cancel(&session, &flow_id).await;
            *id.lock() = None;
            finished
        }
        .await;
        runtime.delete_session(&session).await;
        outcome
    }

    // A runtime started with the saved account turned off can save an approved device login but stays
    // anonymous. Status and chat must both wait for the replacement to verify the saved identity, so the
    // old one goes and the new one is checked under one hold of the lock.
    async fn resume_approved(&self, approved: &Value, cancelled: &AtomicBool) -> Result<()> {
        let mut held = self.slot.lock().await;
        self.lender.forget();
        self.retire(&mut held).await;
        self.selection.lock().await.take();
        let runtime = self.start(true).await?;
        let verified = async {
            let auth = runtime.auth_status().await.map_err(|error| Error::new(error.message))?;
            let same_account = auth.text("login").map(str::to_lowercase) == approved.text("login").map(str::to_lowercase);
            let same_host = approved.filled("host").is_none() || auth.text("host") == approved.text("host");
            if !auth.truthy("isAuthenticated") || auth.text("authType") != Some("user") || !same_account || !same_host {
                return Err(Error::new("Copilot could not load the approved account on this host. Try signing in again."));
            }
            if cancelled.load(Ordering::SeqCst) {
                return Err(Error::new("Sign-in cancelled."));
            }
            Ok(())
        }
        .await;
        if let Err(error) = verified {
            runtime.stop().await;
            return Err(error);
        }
        if let Some(file) = self.signed_out_file() {
            let _ = std::fs::remove_file(file);
        }
        self.confirm();
        let stamp = self.stamp();
        self.hold(&mut held, runtime, stamp).await;
        Ok(())
    }

    async fn cancel_sign_in(self: &Arc<Self>, owner: Option<&str>) {
        let id = {
            let held = self.flow.lock();
            let Some(flow) = held.as_ref() else { return };
            if flow.owner.as_deref() != owner || flow.cancelled.load(Ordering::SeqCst) {
                return;
            }
            flow.cancelled.store(true, Ordering::SeqCst);
            flow.id.lock().clone()
        };
        // Ending the flow at the runtime lets the held `advance` return.
        if let (Some((session, flow)), Ok(runtime)) = (id, self.runtime(Demand::Account).await) {
            let _ = runtime.login_cancel(&session, &flow).await;
        }
    }

    // A shared keychain item can belong to another Copilot installation. If the OS protects it,
    // disconnect this host and start the runtime with automatic account loading disabled on every boot.
    // One step under the lock: no borrow starts a runtime between the sign-out and the end of the old one.
    async fn disconnect_account(&self, remove_token: Option<Box<dyn FnOnce() -> bool + Send>>) -> Result<()> {
        let Some(file) = self.signed_out_file() else { return Err(Error::new("A Botkins data folder is required to disconnect this account.")) };
        let mut held = self.slot.lock().await;
        let already = file.exists();
        if let Some(base) = &self.base_directory {
            crate::files::private_dir(base).map_err(|error| Error::new(error.to_string()))?;
        }
        std::fs::write(&file, "").map_err(|error| Error::new(error.to_string()))?;
        if let Some(remove) = remove_token
            && !remove()
        {
            if !already {
                let _ = std::fs::remove_file(&file);
            }
            return Err(Error::new("Could not remove the saved Copilot token."));
        }
        self.unconfirm();
        // Before the old runtime goes: a borrow that runs now is made again, and finds nobody signed in.
        self.lender.forget();
        self.retire(&mut held).await;
        self.running.lock().take();
        self.selection.lock().await.take();
        self.look_again();
        Ok(())
    }

    async fn sign_out(self: &Arc<Self>) -> Result<()> {
        let auth = self.auth().await?;
        // Botkins can only remove a sign-in the Copilot runtime owns.
        match auth.text("type") {
            Some("gh-cli") => return Err(Error::new("This computer is signed in through GitHub CLI. Run “gh auth logout” in a terminal to sign out.")),
            Some("env" | "token") => return Err(Error::new("This computer signs in with a GitHub token from its environment. Remove that token to sign out.")),
            _ => {}
        }
        let runtime = self.runtime(Demand::Account).await?;
        let session = runtime.open_session(None).await.map_err(|error| Error::new(error.message))?;
        // The call signs the session's active account out and removes the credentials the runtime owns.
        let outcome = runtime.logout(&session).await;
        runtime.delete_session(&session).await;
        if let Err(error) = outcome {
            let keychain = error.message.to_lowercase().contains("failed to remove token: keychain error: couldn't access platform storage");
            if self.signed_out_file().is_none() || !keychain {
                return Err(Error::new(error.message));
            }
        }
        if self.signed_out_file().is_some() {
            self.disconnect_account(None).await?;
            // Checked with a runtime of its own, which ends at once: none is kept for an account that is gone.
            let check = self.start(false).await?;
            let auth = check.auth_status().await;
            check.stop().await;
            if auth.map_err(|error| Error::new(error.message))?.truthy("isAuthenticated") {
                return Err(Error::new("Copilot still has an active account on this host."));
            }
        } else {
            self.unconfirm();
            self.lender.forget();
            self.stop_runtime().await;
        }
        Ok(())
    }
}

impl Provider for Copilot {
    fn id(&self) -> &str {
        "copilot"
    }

    fn name(&self) -> String {
        "GitHub Copilot".to_owned()
    }

    fn description(&self) -> String {
        "Your GitHub Copilot plan, including Copilot Free.".to_owned()
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let me = self.0.clone();
        Box::pin(async move { me.status().await })
    }

    fn auth(&self) -> BoxFuture<Result<Value>> {
        let me = self.0.clone();
        Box::pin(async move { me.auth().await })
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let me = self.0.clone();
        Box::pin(async move { me.models().await })
    }

    fn agents(&self) -> BoxFuture<Result<Vec<Value>>> {
        let me = self.0.clone();
        Box::pin(async move {
            let Some(folder) = me.user_home.get().map(|home| home.join("agents")) else { return Ok(Vec::new()) };
            let mut found = tokio::task::spawn_blocking(move || read_agents(&folder)).await.unwrap_or_default();
            if !found.iter().any(|agent| agent.has("model")) {
                return Ok(found);
            }
            // Signed out, offline or slow to start, the agents are still offered. They use the default model.
            let catalog = tokio::time::timeout(CATALOG_WAIT, me.models()).await.ok().and_then(Result::ok).unwrap_or_default();
            for agent in &mut found {
                let Some(Value::String(wanted)) = agent.as_object_mut().and_then(|agent| agent.shift_remove("model")) else { continue };
                if let Some(model) = match_model(&catalog, &wanted) {
                    let mut choice = json!({"model": model.at("id"), "provider": "copilot"});
                    choice.set("source", model.get("source").filter(|source| truthy(source)).cloned());
                    agent.put("model", choice);
                    agent.put("modelName", model.at("name").clone());
                } else if !catalog.is_empty() && wanted != COPILOT_AUTO {
                    // This account doesn't have the model that the file names.
                    agent.put("missingModel", wanted);
                }
            }
            Ok(found)
        })
    }

    fn forget_status(&self) {
        self.0.nobody.lock().take();
    }

    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        self.0.bypass_list_cache.store(true, Ordering::SeqCst);
        crate::provider::ready(Ok(()))
    }

    fn usage(&self) -> BoxFuture<Result<Option<Value>>> {
        let me = self.0.clone();
        Box::pin(async move { me.usage().await })
    }

    fn sign_in(&self, way: SignInWay) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move { me.sign_in(way).await })
    }

    fn cancel_sign_in(&self, owner: Option<&str>) -> BoxFuture<()> {
        let (me, owner) = (self.0.clone(), owner.map(str::to_owned));
        Box::pin(async move { me.cancel_sign_in(owner.as_deref()).await })
    }

    fn disconnect_account(&self, remove_token: Box<dyn FnOnce() -> bool + Send>) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move { me.disconnect_account(Some(remove_token)).await })
    }

    fn sign_out(&self) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move { me.sign_out().await })
    }

    fn is_busy(&self) -> bool {
        self.0.flow.lock().is_some()
    }

    // No `cli()`: the app has no command to choose for Copilot; its runtime is chosen by itself.
    fn cli_info(&self) -> Option<CliInfo> {
        let shipped = self.0.host.shipped.is_some();
        // What ships is GitHub's SDK package: its releases are what a newer Botkins would bring.
        let install = if shipped {
            Install { channel: Some(Channel::Npm { package: "@microsoft/copilot-sdk".to_owned(), registry: None }), ..Install::default() }
        } else {
            install()
        };
        Some(CliInfo { command: "copilot".to_owned(), bundled: shipped, install, version_args: vec!["--version".to_owned(), "--no-auto-update".to_owned()] })
    }

    fn tool_version(&self, _binary: Option<&str>) -> BoxFuture<Option<String>> {
        let me = self.0.clone();
        Box::pin(async move {
            match &me.host.shipped {
                Some(shipped) => Some(shipped.sdk.clone()),
                None => me.selection().await.candidates.first().map(|candidate| candidate.version.clone()),
            }
        })
    }

    fn has_runtime(&self) -> bool {
        true
    }

    fn runtime(&self) -> BoxFuture<Option<Value>> {
        let me = self.0.clone();
        Box::pin(async move {
            if let Some(running) = me.running.lock().as_ref() {
                return running.told();
            }
            let selection = me.selection().await;
            Running::of(&selection, None).and_then(|running| running.told())
        })
    }

    fn running_runtime(&self) -> Option<Option<Value>> {
        self.0.running.lock().as_ref().map(Running::told)
    }

    fn stop(&self) -> BoxFuture<()> {
        let me = self.0.clone();
        Box::pin(async move { me.stop_runtime().await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_runtime_that_keeps_ending_is_waited_for_longer_and_one_that_held_starts_at_once() {
        let mut pause = Pause::default();
        let short = Duration::from_secs(1);
        let waits: Vec<u64> = (0..14).map(|_| pause.after(short).as_secs()).collect();
        assert_eq!(waits, [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 600, 600, 600]);
        assert_eq!(pause.after(SETTLED), Duration::ZERO);
        assert_eq!(pause.after(short), Duration::from_secs(1));
    }
}
