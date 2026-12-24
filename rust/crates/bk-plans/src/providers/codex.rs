//! ChatGPT as a model provider, through the Codex CLI's app-server. The plan side of
//! `desktop/desktop/providers/codex/index.mjs`: status, sign-in, sign-out, models and usage.
//!
//! Botkins starts `codex app-server` once and talks to it in JSON-RPC over its standard input and
//! output. Signing in is Codex's own "Sign in with ChatGPT" (`account/login/start`), so the person's
//! ChatGPT plan pays for the models and Botkins never sees a password or a token. Codex renews its
//! sign-in itself, only through the app-server (`account/read` with `refreshToken`), never by us.
//!
//! Left out: the conversation threads and their tools (the turn engine runs on the gateway).

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_models::{ProviderBilling, ReportedLimits, model_details, set_provider_billing};
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::Mutex as Async;
use tokio_util::sync::CancellationToken;

use crate::{
    provider::{CliInfo, Provider, SignInWay},
    resolver::ProviderCli,
    rpc::{Rpc, RpcError},
    updates::{Channel, Install},
    usage::{RESET_CREDIT_OUTCOMES, codex_usage},
};

const CONTROL_CHARS: &str = r"[\x00-\x1f\x7f]";
const ACCOUNT_WAIT: Duration = Duration::from_secs(20);

/// How Codex is installed, and where it is announced.
pub fn install() -> Install {
    Install {
        command: Some("npm install -g @openai/codex".to_owned()),
        url: Some("https://developers.openai.com/codex/cli".to_owned()),
        npm_package: Some("@openai/codex".to_owned()),
        self_update_args: Vec::new(),
        channel: Some(Channel::Npm { package: "@openai/codex".to_owned(), registry: None }),
    }
}

/// A ChatGPT plan's name from Codex's `planType`.
pub fn plan_name(plan_type: &Value) -> String {
    match plan_type.as_str() {
        Some("free") => "ChatGPT Free".to_owned(),
        Some("go") => "ChatGPT Go".to_owned(),
        Some("plus") => "ChatGPT Plus".to_owned(),
        Some("pro" | "prolite") => "ChatGPT Pro".to_owned(),
        Some("team") => "ChatGPT Team".to_owned(),
        Some("business") => "ChatGPT Business".to_owned(),
        Some("enterprise") => "ChatGPT Enterprise".to_owned(),
        Some("edu") => "ChatGPT Edu".to_owned(),
        Some(other) if !other.is_empty() && other != "unknown" => format!("ChatGPT {other}"),
        // Anything else that isn't empty is named by its text, as JavaScript's `+` would.
        None if bk_base::json::truthy(plan_type) => format!("ChatGPT {}", js::string(plan_type)),
        _ => "ChatGPT".to_owned(),
    }
}

/// Whether a sign-in page is OpenAI's: https on openai.com or chatgpt.com.
pub fn sign_in_page(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else { return false };
    parsed.scheme() == "https"
        && parsed.host_str().is_some_and(|host| Regex::new(r"(?i)(^|\.)(openai\.com|chatgpt\.com)$").expect("a fixed pattern").is_match(host))
}

/// The speed tiers a model offers, by their wire ids.
pub fn fast_modes(model: &Value) -> Map {
    let mut modes = Map::new();
    for tier in model.list("serviceTiers") {
        let Some(id) = tier.filled("id") else { continue };
        let name = tier.text("name").unwrap_or(id).to_lowercase().replace([' ', '_', '-'], "");
        if name == "ultrafast" || id == "ultrafast" {
            modes.put("ultrafast", id);
        } else if name == "fast" || id == "priority" {
            modes.put("fast", id);
        }
    }
    // Older Codex versions report the UI name for priority rather than the wire tier.
    if model.at("serviceTiers").is_null() && model.list("additionalSpeedTiers").iter().any(|tier| tier.as_str() == Some("fast")) {
        modes.put("fast", "priority");
    }
    let id = model.text("model").or_else(|| model.text("id")).unwrap_or("");
    if Regex::new(r"^(?:openai/)?gpt-6\.3-astra(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$").expect("a fixed pattern").is_match(id) {
        modes.drop_field("ultrafast");
    }
    modes
}

fn unsupported_reset_credit(error: &RpcError) -> bool {
    if error.code == json!(-32601) {
        return true;
    }
    Regex::new(r"(?i)method not found|unknown variant|unknown (?:rpc )?method|unrecognized method|unsupported (?:rpc )?method|not implemented")
        .expect("a fixed pattern")
        .is_match(&error.message)
}

fn failure(error: RpcError) -> Error {
    Error::new(error.message)
}

/// What a person's ChatGPT plan is, as Codex tells it. Cheap to clone: the clones share one app-server.
#[derive(Clone)]
pub struct Codex(Arc<Shared>);

impl std::ops::Deref for Codex {
    type Target = Shared;

    fn deref(&self) -> &Shared {
        &self.0
    }
}

/// The state behind every clone of [`Codex`].
pub struct Shared {
    cli: Arc<ProviderCli>,
    home: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    app_version: String,
    connection: Async<Option<Arc<Rpc>>>,
    version: Mutex<String>,
    login: Mutex<Option<CancellationToken>>,
}

impl Codex {
    /// `home` is Codex's own folder, for its model catalog; `data_dir` is where Botkins keeps what a turn learned.
    pub fn new(cli: Arc<ProviderCli>, home: Option<PathBuf>, data_dir: Option<PathBuf>, app_version: &str) -> Self {
        Self(Arc::new(Shared {
            cli,
            home,
            data_dir,
            app_version: app_version.to_owned(),
            connection: Async::new(None),
            version: Mutex::new(String::new()),
            login: Mutex::new(None),
        }))
    }
}

impl Shared {
    /// The connected app-server. It starts on first use and again after it stops.
    async fn rpc(&self) -> Result<Arc<Rpc>> {
        let mut held = self.connection.lock().await;
        if let Some(rpc) = held.as_ref().filter(|rpc| !rpc.is_closed()) {
            return Ok(rpc.clone());
        }
        let rpc = self.connect().await?;
        *held = Some(rpc.clone());
        Ok(rpc)
    }

    async fn connect(&self) -> Result<Arc<Rpc>> {
        let Some(file) = self.cli.locate().await? else {
            return Err(Error::new("The Codex CLI isn't installed. Install it from https://developers.openai.com/codex/cli and try again."));
        };
        // Botkins decides when a thread is unloaded; Codex's own delay would only add to that.
        let env = self.cli.environment(&[("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", Some("Botkins"))]).await;
        let rpc =
            Rpc::spawn(&file, &["app-server".to_owned(), "-c".to_owned(), "thread_unload_delay_secs=0".to_owned()], &env, None, false).map_err(failure)?;
        // The approval policy of "Run everything" is Codex's granular one, which Codex 0.169 and later
        // take only from a client that says it uses the experimental API.
        let started = rpc
            .request("initialize", Some(json!({ "clientInfo": { "name": "botkins", "title": "Botkins", "version": self.app_version }, "capabilities": { "experimentalApi": true, "requestAttestation": false } })), Duration::from_secs(60))
            .await;
        let started = match started {
            Ok(started) => started,
            Err(error) => {
                // A CLI that started but won't shake hands is not left running.
                rpc.close().await;
                return Err(failure(error));
            }
        };
        let _ = rpc.notify("initialized", None).await;
        let agent = started.text("userAgent").unwrap_or("");
        *self.version.lock() =
            Regex::new(r"/(\S+)").expect("a fixed pattern").captures(agent).map(|found| crate::cli::version_of(&found[1])).unwrap_or_default();
        Ok(rpc)
    }

    async fn account(&self, rpc: &Rpc) -> Result<Value> {
        rpc.request("account/read", Some(json!({ "refreshToken": false })), ACCOUNT_WAIT).await.map_err(failure)
    }

    /// Redeems one banked rate-limit reset credit (`account/rateLimitResetCredit/consume`). Needs a
    /// ChatGPT subscription sign-in, never an API key.
    pub async fn consume_reset_credit(&self, credit_id: &Value, idempotency_key: &Value) -> Result<Value> {
        let control = Regex::new(CONTROL_CHARS).expect("a fixed pattern");
        let mut clean_credit: Option<String> = None;
        if !credit_id.is_null() {
            let Some(text) = credit_id.as_str() else { return Err(Error::new("Invalid reset credit ID.")) };
            let trimmed = js::trim(text);
            if trimmed.is_empty() || js::len(trimmed) > 200 || control.is_match(trimmed) {
                return Err(Error::new("Invalid reset credit ID."));
            }
            clean_credit = Some(trimmed.to_owned());
        }
        let mut clean_key: Option<String> = None;
        if !idempotency_key.is_null() {
            let Some(text) = idempotency_key.as_str() else { return Err(Error::new("Invalid idempotency key.")) };
            let trimmed = js::trim(text);
            if trimmed.is_empty() || js::len(trimmed) > 128 || control.is_match(trimmed) {
                return Err(Error::new("Invalid idempotency key."));
            }
            clean_key = Some(trimmed.to_owned());
        }
        let rpc = self.rpc().await?;
        let account = self.account(&rpc).await?;
        let account = account.at("account");
        if account.is_null() {
            return Err(Error::new("Codex isn't signed in. Sign in with your ChatGPT account to use banked resets."));
        }
        if account.text("type") != Some("chatgpt") {
            return Err(Error::new("Banked resets require a ChatGPT subscription sign-in, not an API key."));
        }
        let mut params = Map::new();
        params.put("idempotencyKey", clean_key.unwrap_or_else(bk_base::uuid));
        if let Some(credit) = clean_credit {
            params.put("creditId", credit);
        }
        let reply = match rpc.request("account/rateLimitResetCredit/consume", Some(Value::Object(params)), ACCOUNT_WAIT).await {
            Ok(reply) => reply,
            Err(error) if unsupported_reset_credit(&error) => return Err(Error::new("Update the Codex CLI to use banked resets.")),
            Err(error) => return Err(failure(error)),
        };
        let outcome = reply.text("outcome");
        let Some(outcome) = outcome.filter(|outcome| RESET_CREDIT_OUTCOMES.contains(outcome)) else {
            return Err(Error::new("Codex returned an unexpected reset result."));
        };
        Ok(json!({ "outcome": outcome }))
    }

    /// Has Codex renew its ChatGPT sign-in when it is about to end. The gateway asks for this when
    /// another harness uses the ChatGPT plan; Codex keeps the sign-in.
    pub async fn renew_sign_in(&self) -> Result<()> {
        let rpc = self.rpc().await?;
        rpc.request("account/read", Some(json!({ "refreshToken": true })), Duration::from_secs(30)).await.map_err(failure)?;
        Ok(())
    }

    /// The windows in Codex's own model catalog (`models_cache.json` in the Codex home, which Codex
    /// writes when it lists models): `{ [model]: { contextWindow, maxPrompt? } }`. Empty when the
    /// file isn't there or reads differently.
    pub fn catalog_limits(&self, override_window: &Value) -> Map {
        let mut out = Map::new();
        let configured = override_window.as_i64().filter(|window| *window > 0);
        let Some(home) = &self.home else { return out };
        let Some(saved) = std::fs::read_to_string(home.join("models_cache.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) else {
            return out;
        };
        for model in saved.list("models") {
            let (Some(slug), Some(window)) = (model.text("slug"), model.at("context_window").as_i64().filter(|window| *window > 0)) else { continue };
            // The override replaces the default, but cannot exceed the model's stated maximum.
            let max = model.at("max_context_window").as_i64().filter(|max| *max > 0);
            let context_window = match (configured, max) {
                (None, _) => window,
                (Some(configured), Some(max)) => configured.min(max),
                (Some(configured), None) => configured,
            };
            let mut limits = Map::new();
            limits.put("contextWindow", context_window);
            if let Some(share) = model.at("effective_context_window_percent").as_f64().filter(|share| *share > 0.0 && *share < 100.0) {
                limits.put("maxPrompt", ((context_window as f64) * share / 100.0).floor() as i64);
            }
            out.put(slug, Value::Object(limits));
        }
        out
    }
}

impl Provider for Codex {
    fn id(&self) -> &str {
        "codex"
    }

    fn name(&self) -> String {
        "ChatGPT".to_owned()
    }

    fn description(&self) -> String {
        "Your ChatGPT plan, through the Codex CLI.".to_owned()
    }

    fn cli(&self) -> Option<Arc<ProviderCli>> {
        Some(self.cli.clone())
    }

    fn cli_info(&self) -> Option<CliInfo> {
        Some(CliInfo { command: "codex".to_owned(), bundled: false, install: install(), version_args: Vec::new() })
    }

    fn is_busy(&self) -> bool {
        self.login.lock().is_some()
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let me = self.0.clone();
        Box::pin(async move {
            if me.cli.locate().await?.is_none() {
                let install = install();
                return Ok(json!({
                    "installed": false,
                    "connected": false,
                    "signIn": "browser",
                    "signOut": false,
                    "message": "Install the Codex CLI to use your ChatGPT plan.",
                    "install": { "url": install.url, "command": install.command },
                }));
            }
            let rpc = me.rpc().await?;
            let read = me.account(&rpc).await?;
            let account = read.at("account");
            // A ChatGPT sign-in is a plan; an OpenAI key or a cloud account is billed by use.
            let metered = !account.is_null() && account.text("type") != Some("chatgpt");
            set_provider_billing("codex", ProviderBilling { metered, local: false });
            let mut out = Map::new();
            out.put("installed", true);
            out.put("version", me.version.lock().clone());
            out.put("signIn", "browser");
            if account.is_null() {
                let requires = read.truthy("requiresOpenaiAuth");
                out.put("connected", !requires);
                out.put("signOut", false);
                if requires {
                    out.put("message", "Sign in with your ChatGPT account.");
                }
                return Ok(Value::Object(out));
            }
            let kind = account.text("type");
            out.put("connected", true);
            out.put("signOut", matches!(kind, Some("chatgpt" | "apiKey")));
            if kind == Some("chatgpt") {
                if let Some(email) = account.at("email").as_str() {
                    out.put("account", email);
                }
                out.put("plan", plan_name(account.at("planType")));
            } else {
                out.put(
                    "plan",
                    match kind {
                        Some("apiKey") => "OpenAI API key",
                        Some("amazonBedrock") => "Amazon Bedrock",
                        _ => "Google Cloud",
                    },
                );
            }
            Ok(Value::Object(out))
        })
    }

    fn auth(&self) -> BoxFuture<Result<Value>> {
        let status = self.status();
        Box::pin(async move {
            let status = status.await?;
            Ok(json!({ "connected": status.at("connected"), "login": status.at("account"), "type": status.at("plan") }))
        })
    }

    /// Codex's own "Sign in with ChatGPT": it gives a page to open and says when the person is done.
    fn sign_in(&self, way: SignInWay) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move {
            let rpc = me.rpc().await?;
            let cancel = CancellationToken::new();
            {
                let mut login = me.login.lock();
                if login.is_some() {
                    return Err(Error::new("A sign-in is already in progress."));
                }
                *login = Some(cancel.clone());
            }
            let mut notices = rpc.notifications();
            let mut exited = rpc.exited();
            let mut login_id: Option<String> = None;
            let mut finished = false;
            let outcome: Result<()> = async {
                let started = rpc.request("account/login/start", Some(json!({ "type": "chatgpt" })), Duration::from_secs(60)).await.map_err(failure)?;
                let url = started.filled("authUrl").filter(|_| started.text("type") == Some("chatgpt"));
                let Some(url) = url else { return Err(Error::new("Codex didn't offer a ChatGPT sign-in page.")) };
                login_id = started.text("loginId").map(str::to_owned);
                if !sign_in_page(url) {
                    return Err(Error::new("Codex offered a sign-in page that isn't OpenAI's."));
                }
                let Some(open) = way.open.as_ref() else { return Err(Error::new("This sign-in needs a browser on this computer.")) };
                open(url.to_owned()).await?;
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(Error::new("Sign-in cancelled.")),
                        _ = exited.changed() => return Err(Error::new("The Codex CLI stopped before sign-in finished.")),
                        notice = notices.recv() => match notice {
                            Ok((method, params)) if method == "account/login/completed" => {
                                if let (Some(theirs), Some(ours)) = (params.text("loginId").filter(|id| !id.is_empty()), login_id.as_deref())
                                    && theirs != ours
                                {
                                    continue;
                                }
                                if params.truthy("success") {
                                    return Ok(());
                                }
                                return Err(Error::new(params.filled("error").unwrap_or("Sign-in didn't finish.")));
                            }
                            Ok(_) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                            Err(_) => return Err(Error::new("The Codex CLI stopped before sign-in finished.")),
                        },
                    }
                }
            }
            .await;
            if outcome.is_ok() {
                finished = true;
            }
            *me.login.lock() = None;
            // An attempt that didn't finish is cancelled at Codex too, so its listener doesn't block the next one.
            if !finished && let Some(id) = login_id {
                let _ = rpc.request("account/login/cancel", Some(json!({ "loginId": id })), Duration::from_secs(10)).await;
            }
            outcome
        })
    }

    fn cancel_sign_in(&self, _owner: Option<&str>) -> BoxFuture<()> {
        // `sign_in` sees the end and cancels the attempt at Codex.
        if let Some(login) = self.login.lock().take() {
            login.cancel();
        }
        crate::provider::ready(())
    }

    fn sign_out(&self) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move {
            let rpc = me.rpc().await?;
            rpc.request("account/logout", None, ACCOUNT_WAIT).await.map_err(failure)?;
            Ok(())
        })
    }

    /// The ChatGPT plan and what is left of its limits, as Codex's own app server reads them with
    /// its own sign-in (`account/rateLimits/read`). An API key has no plan limits.
    fn usage(&self) -> BoxFuture<Result<Option<Value>>> {
        let me = self.0.clone();
        Box::pin(async move {
            let rpc = me.rpc().await?;
            let read = me.account(&rpc).await?;
            let account = read.at("account");
            if account.is_null() {
                return Err(Error::new("Codex isn't signed in."));
            }
            if account.text("type") != Some("chatgpt") {
                return Ok(Some(json!({ "account": "api-key", "limits": [], "source": "Codex" })));
            }
            let limits = rpc.request("account/rateLimits/read", None, ACCOUNT_WAIT).await.map_err(failure)?;
            let mut usage = codex_usage(&limits)?;
            let plan_type = usage.at("planType").clone();
            usage.drop_field("planType");
            let plan = plan_name(if plan_type.is_null() { account.at("planType") } else { &plan_type });
            usage.put("plan", plan);
            usage.put("source", "Codex");
            Ok(Some(usage))
        })
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let me = self.0.clone();
        Box::pin(async move {
            let rpc = me.rpc().await?;
            let mut list: Vec<Value> = Vec::new();
            let mut cursor: Option<String> = None;
            loop {
                let params = cursor.as_ref().map_or_else(|| json!({}), |cursor| json!({ "cursor": cursor }));
                let page = rpc.request("model/list", Some(params), Duration::from_secs(30)).await.map_err(failure)?;
                list.extend(page.list("data").iter().cloned());
                cursor = page.filled("nextCursor").map(str::to_owned);
                if cursor.is_none() || list.len() >= 500 {
                    break;
                }
            }
            // Read Codex's resolved setting so the catalog uses the same override.
            let config =
                if me.home.is_some() { rpc.request("config/read", Some(json!({ "includeLayers": false })), Duration::from_secs(5)).await.ok() } else { None };
            let catalog = me.catalog_limits(config.as_ref().map_or(&Value::Null, |config| config.at("config").at("model_context_window")));
            let reported = ReportedLimits::new(me.data_dir.as_ref().map(|dir| dir.join("model-limits.json")));
            Ok(list
                .iter()
                .filter(|model| !model.truthy("hidden"))
                .map(|model| {
                    let id = model.text("model").or_else(|| model.text("id")).unwrap_or_default().to_owned();
                    let speeds = fast_modes(model);
                    let efforts = model.list("supportedReasoningEfforts");
                    let mut seen: Vec<&str> = Vec::new();
                    for effort in efforts.iter().filter_map(|effort| effort.text("reasoningEffort")) {
                        if !seen.contains(&effort) {
                            seen.push(effort);
                        }
                    }
                    let mut raw = Map::new();
                    raw.put("description", model.at("description").clone());
                    if let Some(inputs) = model.at("inputModalities").as_array() {
                        raw.put("vision", inputs.iter().any(|input| input.as_str() == Some("image")));
                    }
                    // Codex lists the models that can run Codex, which works by calling tools.
                    raw.put("tools", true);
                    let mut notes = Map::new();
                    for effort in efforts {
                        if let Some(level) = effort.text("reasoningEffort") {
                            notes.put(level, effort.at("description").clone());
                        }
                    }
                    raw.put("effortNotes", Value::Object(notes));
                    raw.extend(reported.for_model(&id));
                    if let Some(known) = catalog.get(&id).and_then(Value::as_object) {
                        raw.extend(known.clone());
                    }
                    let mut out = Map::new();
                    out.put("id", id.as_str());
                    if !speeds.is_empty() {
                        out.put("fastModes", Value::Object(speeds));
                    }
                    let name =
                        [model.text("displayName"), model.text("model"), model.text("id")].into_iter().flatten().find(|name| !name.is_empty()).unwrap_or("");
                    out.put("name", name);
                    out.put("provider", "codex");
                    out.put("efforts", seen.iter().map(|effort| Value::from(*effort)).collect::<Vec<_>>());
                    if let Some(default) = model.filled("defaultReasoningEffort") {
                        out.put("defaultEffort", default);
                    }
                    out.extend(model_details(&Value::Object(raw)));
                    if model.truthy("isDefault") {
                        out.put("recommended", true);
                    }
                    out.put("available", true);
                    Value::Object(out)
                })
                .collect())
        })
    }

    /// Switched off or changed: the app-server is let go; the next use starts it again.
    fn stop(&self) -> BoxFuture<()> {
        let me = self.0.clone();
        Box::pin(async move {
            let connection = me.connection.lock().await.take();
            *me.version.lock() = String::new();
            if let Some(rpc) = connection {
                rpc.close().await;
            }
        })
    }
}
