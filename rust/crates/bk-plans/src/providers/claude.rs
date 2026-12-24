//! Claude as a model provider, through Claude Code. The plan side of
//! `desktop/desktop/providers/claude/index.mjs`: status, sign-in, sign-out, models and usage.
//!
//! Claude is only ever used through Claude Code, and the sign-in is never read from the keychain: Claude
//! Code is asked (`claude auth status --json`), and it signs in and out itself. The models and the
//! plan's limits come from Claude Code's own control messages, with a run that has no prompt, so no
//! request reaches Anthropic and nothing is used from the plan.
//!
//! Left out: Claude Code's copy that ships with the SDK (the JavaScript host's `bundled` choice), the
//! turn (the engine's), and the commands and skills Claude Code lists.

use std::{
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use bk_core::BoxFuture;
use bk_gateway::HttpClient;
use bk_models::ProviderBilling;
use bk_models::{ReportedLimits, claude_model_id, claude_published, friendly_model, is_family_alias, model_details, set_provider_billing};
use parking_lot::Mutex;
use regex::Regex;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Notify,
};

use crate::{
    cli::{RunOptions, cli_launch, launched, run, version_of},
    net::Net,
    provider::{CliInfo, Provider, SignInWay},
    providers::supplemental::Supplemental,
    resolver::ProviderCli,
    updates::{Channel, Install},
    usage::{claude_plan, claude_usage},
};

/// A Claude Code session that started Botkins exports these; a child given them would act as part of it.
const HOST_VARIABLES: [&str; 12] = [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
];
/// How long the list of models is kept.
const CATALOG_MS: i64 = 10 * 60 * 1000;
/// How long a probe of Claude Code waits.
const PROBE_LIMIT: Duration = Duration::from_secs(60);
/// How long a sign-in waits for the person.
const SIGN_IN_LIMIT: Duration = Duration::from_secs(10 * 60);
const NOT_INSTALLED: &str = "Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup and try again.";

/// How Claude Code is installed.
pub fn install() -> Install {
    Install {
        command: Some("curl -fsSL https://claude.ai/install.sh | bash".to_owned()),
        url: Some("https://code.claude.com/docs/en/setup".to_owned()),
        npm_package: Some("@anthropic-ai/claude-code".to_owned()),
        self_update_args: vec!["update".to_owned()],
        channel: Some(Channel::Npm { package: "@anthropic-ai/claude-code".to_owned(), registry: None }),
    }
}

/// A model's name as the picker shows it.
pub fn claude_model_name(model: &Value) -> String {
    let given = js::trim(model.text("displayName").unwrap_or("")).to_owned();
    let named = if given.is_empty() {
        String::new()
    } else if Regex::new(r"(?i)^claude").expect("a fixed pattern").is_match(&given) {
        given.clone()
    } else {
        format!("Claude {given}")
    };
    let resolved = model.filled("resolvedModel");
    let digits = given.chars().any(|c| c.is_ascii_digit());
    if digits || resolved.is_none_or(is_family_alias) {
        return if named.is_empty() { friendly_model(resolved.or_else(|| model.text("value")).unwrap_or("")) } else { named };
    }
    friendly_model(resolved.unwrap_or(""))
}

/// The models Claude Code lists, as the picker's entries, and after them the ids of `supplement` that
/// it doesn't list.
pub fn claude_models(models: &[Value], reported: &ReportedLimits, supplement: &[String]) -> Vec<Value> {
    // "default" is Claude Code's own pick; Botkins lists the model it stands for once, marked.
    let recommended = models.iter().find(|model| model.text("value") == Some("default")).and_then(|model| model.filled("resolvedModel")).map(str::to_owned);
    // An id that another entry stands for is listed once, as that entry.
    let aliased: Vec<&str> = models
        .iter()
        .filter(|model| model.text("value") != Some("default"))
        .filter_map(|model| model.filled("resolvedModel").filter(|resolved| model.text("value") != Some(*resolved)))
        .collect();
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for model in models.iter().filter(|model| model.text("value") != Some("default") && !model.text("value").is_some_and(|value| aliased.contains(&value))) {
        let resolved = model.filled("resolvedModel").or_else(|| model.text("value")).unwrap_or("").to_owned();
        if seen.contains(&resolved) {
            continue;
        }
        seen.push(resolved.clone());
        let id = model.text("value").unwrap_or("");
        let mut entry = Map::new();
        entry.put("id", id);
        entry.put("name", claude_model_name(model));
        // The model an alias ("opus") stands for today: usage, names and prompts go by it.
        if let Some(resolved) = model.filled("resolvedModel").filter(|resolved| *resolved != id) {
            entry.put("resolvedModel", resolved);
        }
        entry.put("provider", "claude");
        if model.truthy("supportsFastMode") {
            entry.put("fastModes", json!({ "fast": "fast" }));
        }
        let efforts: Vec<Value> = if model.at("supportsEffort") == &Value::Bool(false) { Vec::new() } else { model.list("supportedEffortLevels").to_vec() };
        entry.put("efforts", efforts);
        // Claude Code's list has its own line about a model and no numbers. The limits are the ones Claude
        // Code reported for the model on this person's plan, and until it has, Anthropic's published ones.
        // Claude Code lists the models that can run Claude Code, which works by calling tools.
        let mut raw = Map::new();
        raw.put("description", model.at("description").clone());
        raw.put("tools", true);
        raw.extend(claude_published(&resolved));
        raw.extend(reported.for_model(&claude_model_id(&resolved)));
        entry.extend(model_details(&Value::Object(raw)));
        if recommended.as_deref() == Some(resolved.as_str()) {
            entry.put("recommended", true);
        }
        entry.put("available", true);
        out.push(Value::Object(entry));
    }
    // A list that Claude Code didn't give is never made up, and no plan's access is inferred.
    if out.is_empty() {
        return out;
    }
    for id in supplement {
        if seen.contains(id) || out.iter().any(|entry| entry.text("id") == Some(id.as_str())) {
            continue;
        }
        let mut entry = Map::new();
        entry.put("id", id.as_str());
        entry.put("name", friendly_model(id));
        entry.put("provider", "claude");
        entry.put("efforts", Vec::<Value>::new());
        entry.put("available", true);
        entry.put("supplemental", true);
        entry.put("description", "Supplemental listing. Account access unverified.");
        entry.put("tools", true);
        entry.extend(reported.for_model(&claude_model_id(id)));
        out.push(Value::Object(entry));
    }
    out
}

struct Shared {
    cli: Arc<ProviderCli>,
    reported: Mutex<ReportedLimits>,
    /// The file `reported` is kept in, and when it was last written, as this process knows: the harness
    /// process reports limits too, and what it added is read again before anything is written.
    limits_file: Option<std::path::PathBuf>,
    limits_stamp: Mutex<Option<std::time::SystemTime>>,
    catalog: Mutex<Option<(i64, Value)>>,
    metered: AtomicBool,
    login: Mutex<Option<Arc<Notify>>>,
    cancelled: AtomicBool,
    supplement: Supplemental,
}

/// Your Claude plan, through Claude Code. Cheap to clone.
#[derive(Clone)]
pub struct Claude(Arc<Shared>);

impl Claude {
    /// `limits` is the file that keeps each model's limits as Claude Code reported them after a turn.
    pub fn new(cli: Arc<ProviderCli>, limits: Option<std::path::PathBuf>) -> Self {
        Self::with_http(cli, limits, Net::shared())
    }

    /// `http` is what a refresh of the models asks for the newer supplemental list.
    pub fn with_http(cli: Arc<ProviderCli>, limits: Option<std::path::PathBuf>, http: Arc<dyn HttpClient>) -> Self {
        Self(Arc::new(Shared {
            supplement: Supplemental::new(http),
            cli,
            reported: Mutex::new(ReportedLimits::new(limits.clone())),
            limits_stamp: Mutex::new(limits.as_deref().and_then(modified)),
            limits_file: limits,
            catalog: Mutex::new(None),
            metered: AtomicBool::new(false),
            login: Mutex::new(None),
            cancelled: AtomicBool::new(false),
        }))
    }

    /// Claude Code's environment: the person's own, with the full search path and what Botkins sets for it, without
    /// the variables of the host that started Botkins. The harness process starts Claude Code with the same.
    pub async fn env(&self) -> std::collections::BTreeMap<String, String> {
        self.0.env().await
    }

    /// Whether the current sign-in is billed per use, as reported by Claude Code.
    pub fn metered(&self) -> bool {
        self.0.metered.load(Ordering::SeqCst)
    }

    /// Takes what Claude Code said about its models at the end of a turn (a result's `modelUsage`): each model's
    /// window and the most it may write, on this person's plan. What another process added to the file is kept.
    pub fn note_limits(&self, model_usage: &Value) {
        let Some(used) = model_usage.as_object() else { return };
        let mut reported = self.0.reported.lock();
        self.0.reload_limits(&mut reported);
        for (model, usage) in used {
            let mut said = Map::new();
            if usage.at("contextWindow").is_number() {
                said.put("contextWindow", usage.at("contextWindow").clone());
            }
            if usage.at("maxOutputTokens").is_number() {
                said.put("maxOutput", usage.at("maxOutputTokens").clone());
            }
            reported.note(&claude_model_id(model), &Value::Object(said));
        }
        *self.0.limits_stamp.lock() = self.0.limits_file.as_deref().and_then(modified);
    }
}

/// When a file was last written.
fn modified(file: &std::path::Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(file).ok()?.modified().ok()
}

impl Shared {
    /// Reads the limits file again when another process has written it since this one did. Nothing is held for good.
    fn reload_limits(&self, reported: &mut ReportedLimits) {
        let Some(file) = &self.limits_file else { return };
        let now = modified(file);
        if now.is_some() && now != *self.limits_stamp.lock() {
            *reported = ReportedLimits::new(Some(file.clone()));
            *self.limits_stamp.lock() = now;
        }
    }

    async fn env(&self) -> std::collections::BTreeMap<String, String> {
        let mut env = self
            .cli
            .environment(&[
                ("CLAUDE_CODE_ENTRYPOINT", Some("botkins")),
                // Botkins supplies a bot's MCP servers itself. The connectors of the person's claude.ai
                // account and a running editor are left alone: waiting for them made every turn start slowly.
                ("ENABLE_CLAUDEAI_MCP_SERVERS", Some("false")),
                ("MCP_TOOL_TIMEOUT", Some("900000")),
                ("CLAUDE_CODE_AUTO_CONNECT_IDE", Some("0")),
                ("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", Some("1")),
            ])
            .await;
        for name in HOST_VARIABLES {
            env.remove(name);
        }
        env
    }

    async fn file(&self) -> Result<String> {
        self.cli.locate().await?.ok_or_else(|| Error::new(NOT_INSTALLED))
    }

    async fn cli_run(&self, args: &[&str]) -> Result<crate::cli::Ran> {
        let file = self.file().await?;
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        run(&file, &args, &RunOptions { env: Some(self.env().await), ..Default::default() }).await.map_err(|error| Error::new(error.message))
    }

    async fn status(&self) -> Result<Value> {
        if self.cli.locate().await?.is_none() {
            let install = install();
            return Ok(json!({
                "installed": false,
                "connected": false,
                "signIn": "browser",
                "signOut": false,
                "message": "Install Claude Code to use your Claude plan.",
                "install": { "url": install.url, "command": install.command },
            }));
        }
        let (status, version) = tokio::join!(self.cli_run(&["auth", "status", "--json"]), self.cli_run(&["--version"]));
        let stdout = status?.stdout;
        let version = version.map(|ran| ran.stdout).unwrap_or_default();
        let info: Value = match stdout.find('{').and_then(|at| serde_json::from_str(&stdout[at..]).ok()) {
            Some(info) => info,
            // Not an answer about signing in: reported as a problem, never as "signed out".
            None => return Err(Error::new("Claude Code didn't say whether it is signed in. Update Claude Code and try again.")),
        };
        let mut out = Map::new();
        out.put("installed", true);
        out.put("version", version_of(&version));
        out.put("signIn", "browser");
        if !info.truthy("loggedIn") {
            out.put("connected", false);
            out.put("signOut", false);
            out.put("message", "Sign in with your Claude account.");
            return Ok(Value::Object(out));
        }
        // Only a claude.ai sign-in is a plan; an API key or a cloud provider is billed by use.
        let method = info.text("authMethod");
        let metered = method != Some("claude.ai");
        self.metered.store(metered, Ordering::SeqCst);
        // Every harness's turn on Claude's models is billed this way, the gateway's too.
        set_provider_billing("claude", ProviderBilling { metered, local: false });
        out.put("connected", true);
        out.put("signOut", matches!(method, Some("claude.ai" | "console")));
        if let Some(email) = info.filled("email") {
            out.put("account", email);
        }
        let plan = match info.filled("apiProvider") {
            Some(api) if api != "firstParty" => format!("Claude on {api}"),
            _ if method == Some("claude.ai") => claude_plan(info.at("subscriptionType"), info.at("planTier")),
            _ => "Anthropic API".to_owned(),
        };
        out.put("plan", plan);
        Ok(Value::Object(out))
    }

    /// Starts Claude Code without a prompt, asks one control question and ends it. The reply is the
    /// answer's body, or none when Claude Code doesn't know the question.
    async fn probe(&self, request: Value) -> Result<Option<Value>> {
        let file = self.file().await?;
        let env = self.env().await;
        let args: Vec<String> = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--tools",
            "",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            "{\"mcpServers\":{}}",
            "--no-session-persistence",
        ]
        .map(str::to_owned)
        .to_vec();
        let mut command = launched(&cli_launch(&file, &args, &env, bk_core::platform()).map_err(Error::new)?);
        command.env_clear().envs(&env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| Error::new(error.to_string()))?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else { return Err(Error::new("Claude Code didn't start.")) };
        let id = format!("botkins-{}", bk_base::uuid());
        let asked = json!({ "type": "control_request", "request_id": id, "request": request });
        let outcome = tokio::time::timeout(PROBE_LIMIT, async {
            stdin.write_all(format!("{asked}\n").as_bytes()).await.map_err(|error| Error::new(error.to_string()))?;
            stdin.flush().await.map_err(|error| Error::new(error.to_string()))?;
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                if message.text("type") != Some("control_response") || message.at("response").text("request_id") != Some(id.as_str()) {
                    continue;
                }
                let response = message.at("response");
                return match response.text("subtype") {
                    Some("success") => Ok(Some(response.at("response").clone())),
                    // An older Claude Code doesn't know the question.
                    _ => Ok(None),
                };
            }
            Err(Error::new("Claude Code stopped before it answered."))
        })
        .await;
        drop(stdin);
        let _ = child.start_kill();
        let _ = child.wait().await;
        match outcome {
            Ok(result) => result,
            Err(_) => Err(Error::new("Claude Code took too long to answer.")),
        }
    }

    /// What Claude Code says it offers (its models), kept for ten minutes.
    async fn capabilities(&self) -> Result<Value> {
        if let Some((time, kept)) = self.catalog.lock().as_ref()
            && now_ms() - time < CATALOG_MS
        {
            return Ok(kept.clone());
        }
        let reply = self.probe(json!({ "subtype": "initialize" })).await?.unwrap_or(Value::Null);
        *self.catalog.lock() = Some((now_ms(), reply.clone()));
        Ok(reply)
    }

    async fn usage(&self) -> Result<Option<Value>> {
        let status = self.status().await?;
        if !status.truthy("connected") {
            return Err(Error::new("Claude Code isn't signed in."));
        }
        if self.metered.load(Ordering::SeqCst) {
            return Ok(Some(json!({ "account": "api-key", "limits": [], "source": "Claude Code" })));
        }
        let Some(reply) = self.probe(json!({ "subtype": "get_usage", "skip_behaviors": true })).await? else {
            return Ok(Some(json!({
                "account": "subscription",
                "plan": status.at("plan"),
                "limits": [],
                "note": "This version of Claude Code doesn't report plan limits.",
                "source": "Claude Code",
            })));
        };
        let mut usage = claude_usage(&reply)?;
        usage.put("plan", status.at("plan").clone());
        usage.put("source", "Claude Code");
        Ok(Some(usage))
    }

    /// Claude Code's own sign-in. It opens the browser itself and ends when the person is done.
    async fn sign_in(&self) -> Result<()> {
        let stop = Arc::new(Notify::new());
        {
            let mut login = self.login.lock();
            if login.is_some() {
                return Err(Error::new("A sign-in is already in progress."));
            }
            *login = Some(stop.clone());
        }
        self.cancelled.store(false, Ordering::SeqCst);
        let outcome = self.log_in(&stop).await;
        *self.login.lock() = None;
        *self.catalog.lock() = None;
        outcome?;
        if !self.status().await?.truthy("connected") {
            return Err(Error::new("Sign-in didn't finish. Try again."));
        }
        Ok(())
    }

    async fn log_in(&self, stop: &Notify) -> Result<()> {
        let file = self.file().await?;
        let env = self.env().await;
        let args = ["auth", "login", "--claudeai"].map(str::to_owned).to_vec();
        let mut command = launched(&cli_launch(&file, &args, &env, bk_core::platform()).map_err(Error::new)?);
        command.env_clear().envs(&env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| Error::new(error.to_string()))?;
        let output = Arc::new(Mutex::new(String::new()));
        for pipe in [child.stdout.take().map(Pipe::Out), child.stderr.take().map(Pipe::Err)].into_iter().flatten() {
            let output = output.clone();
            tokio::spawn(async move {
                match pipe {
                    Pipe::Out(pipe) => collect(pipe, output).await,
                    Pipe::Err(pipe) => collect(pipe, output).await,
                }
            });
        }
        let _stdin = child.stdin.take();
        let code = tokio::select! {
            code = child.wait() => code.ok().and_then(|status| status.code()),
            () = stop.notified() => { let _ = child.start_kill(); let _ = child.wait().await; None }
            () = tokio::time::sleep(SIGN_IN_LIMIT) => { let _ = child.start_kill(); let _ = child.wait().await; None }
        };
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(Error::new("Sign-in cancelled."));
        }
        if code != Some(0) {
            let kept = output.lock().clone();
            let last = kept.trim().lines().rfind(|line| !Regex::new(r"https?://").expect("a fixed pattern").is_match(line)).unwrap_or("").to_owned();
            return Err(Error::new(format!("Sign-in didn't finish. {}", js::head(&last, 300))));
        }
        Ok(())
    }

    fn cancel_sign_in(&self) {
        if let Some(stop) = self.login.lock().clone() {
            self.cancelled.store(true, Ordering::SeqCst);
            stop.notify_one();
        }
    }

    async fn sign_out(&self) -> Result<()> {
        let ran = self.cli_run(&["auth", "logout"]).await?;
        *self.catalog.lock() = None;
        if ran.code != Some(0) {
            return Err(Error::new(format!("Claude didn't sign out. {}", js::head(ran.stderr.trim(), 300))));
        }
        Ok(())
    }
}

enum Pipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

/// Keeps the last 4000 characters of what the tool prints.
async fn collect<R: tokio::io::AsyncRead + Unpin>(pipe: R, output: Arc<Mutex<String>>) {
    let mut lines = BufReader::new(pipe).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let mut kept = output.lock();
        kept.push_str(&line);
        kept.push('\n');
        let excess = kept.len().saturating_sub(4000);
        if excess > 0 {
            let cut = (excess..=kept.len()).find(|at| kept.is_char_boundary(*at)).unwrap_or(kept.len());
            kept.drain(..cut);
        }
    }
}

impl Provider for Claude {
    fn id(&self) -> &str {
        "claude"
    }

    fn name(&self) -> String {
        "Claude".to_owned()
    }

    fn description(&self) -> String {
        "Your Claude plan, through Claude Code.".to_owned()
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let me = self.0.clone();
        Box::pin(async move { me.status().await })
    }

    fn auth(&self) -> BoxFuture<Result<Value>> {
        let me = self.0.clone();
        Box::pin(async move {
            let status = me.status().await?;
            Ok(json!({ "connected": status.at("connected"), "login": status.at("account"), "type": status.at("plan") }))
        })
    }

    fn usage(&self) -> BoxFuture<Result<Option<Value>>> {
        let me = self.0.clone();
        Box::pin(async move { me.usage().await })
    }

    fn sign_in(&self, _way: SignInWay) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move { me.sign_in().await })
    }

    fn cancel_sign_in(&self, _owner: Option<&str>) -> BoxFuture<()> {
        self.0.cancel_sign_in();
        crate::provider::ready(())
    }

    fn sign_out(&self) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        Box::pin(async move { me.sign_out().await })
    }

    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        let me = self.0.clone();
        *me.catalog.lock() = None;
        Box::pin(async move {
            me.supplement.refresh().await;
            Ok(())
        })
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let me = self.0.clone();
        Box::pin(async move {
            let capabilities = me.capabilities().await?;
            let mut reported = me.reported.lock();
            me.reload_limits(&mut reported);
            Ok(claude_models(capabilities.list("models"), &reported, &me.supplement.ids()))
        })
    }

    fn is_busy(&self) -> bool {
        self.0.login.lock().is_some()
    }

    fn cli(&self) -> Option<Arc<ProviderCli>> {
        Some(self.0.cli.clone())
    }

    fn cli_info(&self) -> Option<CliInfo> {
        Some(CliInfo { command: "claude".to_owned(), bundled: false, install: install(), version_args: Vec::new() })
    }

    fn stop(&self) -> BoxFuture<()> {
        self.0.cancel_sign_in();
        crate::provider::ready(())
    }
}
