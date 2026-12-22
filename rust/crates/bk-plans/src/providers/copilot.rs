//! GitHub Copilot as a model provider: the plan side of `desktop/desktop/providers/copilot/index.mjs`
//! (status, usage, models, sign-in, sign-out). GitHub's runtime ([`crate::copilot_runtime`]) does the
//! work; Botkins never reads the GitHub sign-in itself.
//!
//! The runtime ships with Botkins, so nothing has to be installed. A newer copy the person has is used
//! instead ([`crate::copilot_cli`]). A host that ships without it asks for the Copilot CLI. Unlike the
//! JavaScript host this one downloads no newer runtime: it updates with Botkins.

use std::{
    path::PathBuf,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, json::truthy, time::now_ms};
use bk_core::BoxFuture;
use bk_gateway::plans::COPILOT_AUTO;
use bk_models::model_details;
use parking_lot::Mutex;
use tokio::sync::Mutex as Async;

use crate::{
    agents::{match_model, read_agents},
    copilot_cli::{self, Candidate, NOT_VERIFIED, Selection, Shipped, Source, valid_runtime},
    copilot_runtime::{Launch, Runtime, Starts, Token},
    provider::{CliInfo, Provider, SignInWay},
    resolver::ProviderCli,
    updates::{Channel, Install},
    usage::copilot_usage,
};

const SIGNED_OUT: &str = "botkins-signed-out";
/// How long the models are waited for, to name those of the person's agents.
const CATALOG_WAIT: std::time::Duration = std::time::Duration::from_secs(6);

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
    /// Another process makes the sign-ins: the runtime starts again when one changes.
    pub follows_account: bool,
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

struct Shared {
    cli: Arc<ProviderCli>,
    base_directory: Option<PathBuf>,
    working_directory: Option<PathBuf>,
    host: Host,
    /// The runtimes to try, looked for once until the runtime stops.
    selection: Async<Option<Arc<Selection>>>,
    /// The runtime, with the sign-in it was started with.
    runtime: Async<Option<(Runtime, String)>>,
    running: Mutex<Option<Running>>,
    flow: Mutex<Option<Flow>>,
    bypass_list_cache: AtomicBool,
    /// The person's own Copilot folder. Its agents are offered as bots; nothing else in it is read.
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
            runtime: Async::new(None),
            running: Mutex::new(None),
            flow: Mutex::new(None),
            bypass_list_cache: AtomicBool::new(false),
            user_home: OnceLock::new(),
        }))
    }

    pub fn set_user_home(&self, home: PathBuf) {
        let _ = self.0.user_home.set(home);
    }

    /// What starts the runtime that lends one request's sign-in (for [`crate::copilot_runtime::Lender`]).
    pub fn lending(&self) -> Lending {
        Lending(self.0.clone())
    }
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

    /// What the sign-in rests on, for a process that doesn't make the sign-ins itself.
    fn stamp(&self) -> String {
        if !self.host.follows_account {
            return String::new();
        }
        let accounts = self.base_directory.as_ref().and_then(|base| std::fs::read_to_string(base.join("config.json")).ok()).unwrap_or_default();
        // The runtime writes comment lines above its JSON.
        let accounts: String = accounts.lines().filter(|line| !line.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
        let accounts: Value = serde_json::from_str(&accounts).unwrap_or_default();
        let token = self.pasted_token().unwrap_or_default();
        format!("{}|{token}|{}|{}", self.signed_out(), accounts.at("lastLoggedInUser"), accounts.at("loggedInUsers"))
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

    async fn launch(&self, relay: bool, load_saved_account: bool) -> Result<Launch> {
        let selection = self.selection().await;
        let env = self.cli.environment(&[]).await;
        let base_directory = if relay {
            // The relay's own folder beside Botkins' Copilot folder, with a copy of which account is signed in.
            self.base_directory.as_ref().map(|base| {
                let mut name = base.as_os_str().to_owned();
                name.push("-relay");
                let folder = PathBuf::from(name);
                let _ = crate::files::private_dir(&folder);
                let accounts = base.join("config.json");
                if accounts.exists() {
                    let _ = std::fs::copy(&accounts, folder.join("config.json"));
                }
                folder
            })
        } else {
            self.base_directory.clone()
        };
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
                base_directory: base_directory.clone(),
                working_directory: self.working_directory.clone(),
                env,
                use_logged_in_user,
                lend: relay,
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

    /// The runtime, started on first use and again after it stops.
    async fn runtime(&self, load_saved_account: bool) -> Result<Runtime> {
        let mut held = self.runtime.lock().await;
        let stamp = self.stamp();
        if let Some((runtime, started_with)) = held.as_ref()
            && !runtime.is_closed()
            && *started_with == stamp
        {
            return Ok(runtime.clone());
        }
        if let Some((old, _)) = held.take() {
            old.stop().await;
        }
        let launch = self.launch(false, load_saved_account).await?;
        let runtime = Runtime::start(&launch).await.map_err(|error| Error::new(error.message))?;
        let selection = self.selection().await;
        *self.running.lock() = Running::of(&selection, Some(runtime.program()));
        *held = Some((runtime.clone(), stamp));
        Ok(runtime)
    }

    /// Stops the runtime. The next start looks for the programs again.
    async fn stop_runtime(&self) {
        let runtime = self.runtime.lock().await.take();
        self.running.lock().take();
        self.selection.lock().await.take();
        if let Some((runtime, _)) = runtime {
            runtime.stop().await;
        }
    }

    async fn auth(&self) -> Result<Value> {
        let status = self.runtime(false).await?.auth_status().await.map_err(|error| Error::new(error.message))?;
        let mut out = Map::new();
        out.put("connected", status.truthy("isAuthenticated"));
        // What the runtime doesn't say is left out, not sent empty.
        for (name, said) in [("login", "login"), ("type", "authType"), ("host", "host")] {
            out.set(name, Some(status.at(said)).filter(|value| !value.is_null()).cloned());
        }
        Ok(Value::Object(out))
    }

    async fn status(&self) -> Result<Value> {
        if self.selection().await.candidates.is_empty() {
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
        let auth = self.auth().await?;
        let version = match self.runtime(false).await {
            Ok(runtime) => {
                runtime.status().await.ok().and_then(|status| status.text("version").filter(|version| valid_runtime(version, true)).map(str::to_owned))
            }
            Err(_) => None,
        };
        // A sign-in that came from the GitHub CLI or a token is removed there, not here.
        let connected = auth.truthy("connected");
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
        Ok(Value::Object(out))
    }

    /// The Copilot plan and what is left of the month's allowances, as GitHub's own runtime reads them.
    async fn usage(&self) -> Result<Option<Value>> {
        let runtime = self.runtime(false).await?;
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

    async fn models(&self) -> Result<Vec<Value>> {
        let runtime = self.runtime(false).await?;
        let _ = self.bypass_list_cache.swap(false, Ordering::SeqCst);
        let list = runtime.models().await.map_err(|error| Error::new(error.message))?;
        let recommended = recommended(&list);
        // Only the Copilot runtime's own harness can run "auto", and Botkins runs its own.
        Ok(list
            .iter()
            .filter(|model| model.text("id") != Some(COPILOT_AUTO))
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
    async fn sign_in(&self, way: SignInWay) -> Result<()> {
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
        let approved = outcome?;
        if cancelled.load(Ordering::SeqCst) {
            return Err(Error::new("Sign-in cancelled."));
        }
        if let Some(approved) = approved {
            self.resume_approved(&approved, &cancelled).await?;
        }
        Ok(())
    }

    async fn authorize(&self, way: &SignInWay, cancelled: &AtomicBool, id: &Mutex<Option<(String, Value)>>) -> Result<Option<Value>> {
        if cancelled.load(Ordering::SeqCst) {
            return Err(Error::new("Sign-in cancelled."));
        }
        let runtime = self.runtime(false).await?;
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
    // anonymous. Status and chat must both wait for the replacement to verify the saved identity.
    async fn resume_approved(&self, approved: &Value, cancelled: &AtomicBool) -> Result<()> {
        self.stop_runtime().await;
        let runtime = self.runtime(true).await?;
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
            self.stop_runtime().await;
            return Err(error);
        }
        if let Some(file) = self.signed_out_file() {
            let _ = std::fs::remove_file(file);
        }
        Ok(())
    }

    async fn cancel_sign_in(&self, owner: Option<&str>) {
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
        if let (Some((session, flow)), Ok(runtime)) = (id, self.runtime(false).await) {
            let _ = runtime.login_cancel(&session, &flow).await;
        }
    }

    // A shared keychain item can belong to another Copilot installation. If the OS protects it,
    // disconnect this host and start the runtime with automatic account loading disabled on every boot.
    async fn disconnect_account(&self, remove_token: Option<Box<dyn FnOnce() -> bool + Send>>) -> Result<()> {
        let Some(file) = self.signed_out_file() else { return Err(Error::new("A Botkins data folder is required to disconnect this account.")) };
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
        self.stop_runtime().await;
        Ok(())
    }

    async fn sign_out(&self) -> Result<()> {
        let auth = self.auth().await?;
        // Botkins can only remove a sign-in the Copilot runtime owns.
        match auth.text("type") {
            Some("gh-cli") => return Err(Error::new("This computer is signed in through GitHub CLI. Run “gh auth logout” in a terminal to sign out.")),
            Some("env" | "token") => return Err(Error::new("This computer signs in with a GitHub token from its environment. Remove that token to sign out.")),
            _ => {}
        }
        let runtime = self.runtime(false).await?;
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
            if self.auth().await?.truthy("connected") {
                return Err(Error::new("Copilot still has an active account on this host."));
            }
        } else {
            self.stop_runtime().await;
        }
        Ok(())
    }
}

/// What starts the runtime that lends a request's sign-in.
pub struct Lending(Arc<Shared>);

impl Starts for Lending {
    fn launch(&self) -> BoxFuture<Result<Launch>> {
        let shared = self.0.clone();
        Box::pin(async move { shared.launch(true, false).await })
    }

    fn stamp(&self) -> String {
        self.0.stamp()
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
            // "auto" is the runtime's own choice, which Botkins can't run: such an agent uses the default model.
            for agent in &mut found {
                if agent.text("model") == Some(COPILOT_AUTO) {
                    agent.drop_field("model");
                }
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
                } else if !catalog.is_empty() {
                    // This account doesn't have the model that the file names.
                    agent.put("missingModel", wanted);
                }
            }
            Ok(found)
        })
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
