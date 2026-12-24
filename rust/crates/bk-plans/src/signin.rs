//! Signing a model provider in from a terminal or a phone, with no browser needed on this
//! computer. Follows `desktop/desktop/terminal/signin.mjs`.
//!
//! A sign-in is a session with a numbered list of events that a client reads as they come:
//! `{ type: "code", url, code }` (open the page, type the code), `{ type: "open", url }` (open the
//! page on any device), `{ type: "output", text }` (a line the tool printed) and
//! `{ type: "prompt", text }` (the tool waits for a line). Nothing of a session is written to the
//! log: a page's address and a code are for the person who asked.
//!
//! The ways a provider is signed in: a one-time code (Copilot, `codex login --device-auth`), the
//! tool's own sign-in (Claude Code), or a pasted token or key, which goes to the vault (and to the
//! tool's standard input for Codex) and never into an argument, an error or the log.
//!
//! Left out: the sign-ins of tools on the web (MCP servers), which belong to the integrations.

use std::{
    collections::{BTreeMap, HashMap},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use bk_core::BoxFuture;
use bk_gateway::keyed::{KEYED, KEYED_IDS};
use parking_lot::Mutex;
use regex::Regex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Notify, mpsc, watch},
};
use tokio_util::sync::CancellationToken;

use crate::{
    around::Around,
    cli::{Machine, RunOptions, cli_env, cli_launch, launched, run},
    held::Held,
    provider::{Provider, ServiceOptions, SignInWay},
    registry::Providers,
};

const MAX_EVENTS: usize = 400;
const SESSION_MS: u64 = 15 * 60_000;
/// A sign-in nobody reads any more is ended after this long.
pub const ABANDONED_MS: u64 = 45_000;
/// A phone is given longer: the person is on the provider's page, and the app may be in the background.
pub const PHONE_PATIENCE_MS: u64 = 10 * 60_000;
const KEEP_MS: u64 = 60_000;

const TOKEN_PROVIDERS: [&str; 3] = ["codex", "claude", "copilot"];
const GUIDED_PROVIDERS: [&str; 3] = ["codex", "claude", "copilot"];

/// Where a pasted token is kept in the vault, by provider.
pub fn key_vault_id(id: &str) -> String {
    format!("terminal-provider-{id}")
}

/// What a pasted Claude token is, by its shape: an API key is billed by use, anything else is the plan's own token.
pub(crate) fn claude_env(token: &str) -> BTreeMap<String, String> {
    let name = if token.starts_with("sk-ant-api") { "ANTHROPIC_API_KEY" } else { "CLAUDE_CODE_OAUTH_TOKEN" };
    BTreeMap::from([(name.to_owned(), token.to_owned())])
}

/// Ends a running piece of work.
type Cancel = Arc<dyn Fn() -> BoxFuture<()> + Send + Sync>;
/// Takes one line the person typed.
type Input = Arc<dyn Fn(String) + Send + Sync>;

struct Inner {
    events: Vec<Value>,
    next: u64,
    done: bool,
    error: Option<String>,
    result: Option<Value>,
    waiting: usize,
    input: Option<Input>,
    cancel: Option<Cancel>,
    cancelled: bool,
    read: i64,
}

/// One sign-in or install, as the work that runs it sees it.
pub struct Session {
    pub id: String,
    key: Mutex<Option<String>>,
    kind: &'static str,
    inner: Mutex<Inner>,
    /// Counts what changed, so a reader that waits wakes for the next event or the end.
    bump: watch::Sender<u64>,
    over: Notify,
    stopped: CancellationToken,
}

impl Session {
    fn new(key: &str, kind: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id: bk_base::uuid(),
            key: Mutex::new(Some(key.to_owned())),
            kind,
            inner: Mutex::new(Inner {
                events: Vec::new(),
                next: 0,
                done: false,
                error: None,
                result: None,
                waiting: 0,
                input: None,
                cancel: None,
                cancelled: false,
                read: now_ms(),
            }),
            bump: watch::channel(0).0,
            over: Notify::new(),
            stopped: CancellationToken::new(),
        })
    }

    /// Adds an event, `{ n, ...event }`, to the list readers follow. The list keeps the last 400.
    pub fn emit(&self, event: Value) {
        {
            let mut inner = self.inner.lock();
            inner.next += 1;
            let mut numbered = Map::new();
            numbered.put("n", inner.next);
            if let Value::Object(fields) = event {
                numbered.extend(fields);
            }
            inner.events.push(Value::Object(numbered));
            if inner.events.len() > MAX_EVENTS {
                inner.events.remove(0);
            }
        }
        self.bump.send_modify(|count| *count += 1);
    }

    fn set_input(&self, input: Option<Input>) {
        self.inner.lock().input = input;
    }

    fn set_cancel(&self, cancel: Option<Cancel>) {
        self.inner.lock().cancel = cancel;
    }

    /// The person ended it.
    pub fn cancelled(&self) -> bool {
        self.inner.lock().cancelled
    }

    fn key(&self) -> Option<String> {
        self.key.lock().clone()
    }

    fn done(&self) -> bool {
        self.inner.lock().done
    }

    /// Somebody reads this session right now: a read waits for an event, or one came in the last 3 seconds.
    fn following(&self) -> bool {
        let inner = self.inner.lock();
        inner.waiting > 0 || now_ms() - inner.read < 3000
    }
}

/// What a run of a session came to, and how its result is made.
type Run = Box<dyn FnOnce(Arc<Session>) -> BoxFuture<Result<()>> + Send>;
type Settle = Box<dyn FnOnce(Option<Value>) -> BoxFuture<Result<Value>> + Send>;

/// Signs providers in, and keeps what was pasted.
pub struct SignIns {
    providers: Arc<Providers>,
    around: Arc<dyn Around>,
    held: Held,
    machine: Machine,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

fn status_text(status: &Option<Value>, key: &str) -> Value {
    status.as_ref().map_or(Value::Null, |status| status.at(key).clone())
}

impl SignIns {
    pub fn new(providers: Arc<Providers>, around: Arc<dyn Around>, held: Held, machine: Machine) -> Arc<Self> {
        Arc::new(Self { providers, around, held, machine, sessions: Mutex::new(HashMap::new()) })
    }

    /// How this provider can be signed in from here without a browser on this computer: `guided`,
    /// its own sign-in followed step by step; `token`, a pasted token or key.
    pub fn ways(&self, provider: &dyn Provider) -> Value {
        let guided = GUIDED_PROVIDERS.contains(&provider.id()) || provider.sign_in_command().is_some();
        json!({ "guided": guided, "token": TOKEN_PROVIDERS.contains(&provider.id()) || KEYED_IDS.contains(&provider.id()) })
    }

    // ── Pasted tokens ───────────────────────────────────────────────────────────────────────────

    /// The token kept for a provider, or none.
    pub fn token(&self, id: &str) -> Option<String> {
        self.around.vault_get(&key_vault_id(id))
    }

    pub fn has_token(&self, id: &str) -> bool {
        self.token(id).is_some()
    }

    /// Puts the kept tokens where the tools read them. Called when the host starts and when one changes.
    pub fn restore(&self) {
        self.held.replace(self.token("claude").map(|token| claude_env(&token)).unwrap_or_default());
    }

    /// Puts a token in the vault and where the tools read it.
    fn keep(&self, provider: &dyn Provider, secret: &str) -> Result<()> {
        let mut about = Map::new();
        about.put("label", format!("{} sign-in (terminal host)", provider.name()));
        about.put("kind", "provider-token");
        about.put("owner", format!("terminal:provider:{}", provider.id()));
        self.around.vault_put(&key_vault_id(provider.id()), secret, about)?;
        self.restore();
        Ok(())
    }

    fn forget(&self, id: &str) -> bool {
        let removed = self.around.vault_remove(&key_vault_id(id));
        if removed {
            self.restore();
        }
        removed
    }

    /// Signs a provider in with a token or key the person pasted.
    pub async fn use_token(&self, id: &str, token: &Value, service: Option<&str>) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        let secret = if token.is_null() { String::new() } else { js::trim(&js::string(token)).to_owned() };
        if secret.is_empty() || js::len(&secret) > 8000 || secret.chars().any(js::is_space) {
            return Err(Error::new("That isn't a token or key: it is one word with no spaces."));
        }
        if KEYED_IDS.contains(&provider.id()) {
            return self.use_key(&provider, &secret).await;
        }
        let mut previous = None;
        match provider.id() {
            "copilot" => {
                previous = self.token(provider.id());
                self.keep(provider.as_ref(), &secret)?;
                let outcome = async {
                    provider.stop().await;
                    // Waits for the runtime and says why when it can't: a status that only waited keeps a connected look.
                    let auth = provider.auth().await?;
                    let status = provider.status().await?;
                    if !auth.truthy("connected") || !status.truthy("connected") {
                        return Err(Error::new(format!("{} didn't accept that token.", provider.name())));
                    }
                    Ok(status)
                }
                .await;
                let status = match outcome {
                    Ok(status) => status,
                    Err(error) => {
                        match &previous {
                            Some(previous) => {
                                let _ = self.keep(provider.as_ref(), previous);
                            }
                            None => {
                                self.forget(provider.id());
                            }
                        }
                        provider.stop().await;
                        self.around.changed(provider.id()).await;
                        return Err(error);
                    }
                };
                self.around.enable(provider.id()).await;
                self.around.changed(provider.id()).await;
                return Ok(json!({ "connected": true, "account": status.at("account"), "plan": status.at("plan") }));
            }
            "codex" => {
                let file = match provider.cli() {
                    Some(cli) => cli.locate().await?,
                    None => None,
                };
                let Some(file) = file else { return Err(Error::new("The Codex CLI isn't installed on this host.")) };
                // An OpenAI API key, or an access token: Codex keeps either itself, read from its input.
                let flag = if secret.starts_with("sk-") { "--with-api-key" } else { "--with-access-token" };
                let env = match provider.cli() {
                    Some(cli) => cli.environment(&[]).await,
                    None => cli_env(&self.machine, &[]).await,
                };
                let options = RunOptions {
                    timeout: Duration::from_secs(60),
                    env: Some(env),
                    cwd: None,
                    input: Some(format!("{secret}\n")),
                    platform: self.machine.platform.clone(),
                };
                let result = run(&file, &["login".to_owned(), flag.to_owned()], &options).await.map_err(|error| Error::new(error.message))?;
                if result.code != Some(0) {
                    return Err(Error::new(format!("Codex didn't take that {}.", if flag == "--with-api-key" { "API key" } else { "access token" })));
                }
            }
            // The old token is kept until the new one is accepted (below).
            "claude" => {
                previous = self.token(provider.id());
                self.keep(provider.as_ref(), &secret)?;
            }
            "opencode" => {
                let Some(service) = service else {
                    return Err(Error::new("Name the model service the key is for, with --service (see `botkins providers services opencode`)."));
                };
                provider.connect_service(service, ServiceOptions { key: Some(secret.clone()), ..ServiceOptions::default() }).await?;
            }
            _ => return Err(Error::new(format!("{} doesn't take a pasted token. Use its own sign-in instead.", provider.name()))),
        }
        self.around.changed(provider.id()).await;
        let status = self.providers.status_of(provider.id()).await?;
        if !status.as_ref().is_some_and(|status| status.truthy("connected")) {
            // A token the provider turned down is not kept, and the one it replaced comes back as it was.
            if provider.id() == "claude" {
                match &previous {
                    Some(previous) => {
                        self.keep(provider.as_ref(), previous)?;
                        self.around.changed(provider.id()).await;
                    }
                    None => {
                        self.forget(provider.id());
                    }
                }
            }
            let message = status.as_ref().and_then(|status| status.filled("message")).map(|message| format!(" {message}")).unwrap_or_default();
            return Err(Error::new(format!("{} didn't accept that token.{message}", provider.name())));
        }
        Ok(json!({ "connected": true, "account": status_text(&status, "account"), "plan": status_text(&status, "plan") }))
    }

    /// Keeps the key of a provider that answers on one. The key alone may not make it ready
    /// (Foundry also needs an endpoint and a model), so it is kept either way; what is still
    /// missing is said in the answer. Once the provider has all it needs it is switched on.
    async fn use_key(&self, provider: &Arc<dyn Provider>, secret: &str) -> Result<Value> {
        if provider.id() == "openrouter" && !secret.starts_with("sk-or-") {
            let url = KEYED.iter().find(|spec| spec.id == "openrouter").and_then(|spec| spec.key_url).unwrap_or_default();
            return Err(Error::new(format!("That isn't an OpenRouter key: they start with sk-or- (make one at {url}).")));
        }
        self.keep(provider.as_ref(), secret)?;
        let status = provider.status().await?;
        if status.truthy("connected") {
            self.around.enable(provider.id()).await;
        }
        self.around.changed(provider.id()).await;
        let mut out = Map::new();
        out.put("connected", status.truthy("connected"));
        out.put("account", Value::Null);
        out.put("plan", status.at("plan").clone());
        if let Some(needs) = status.at("keyed").filled("needs") {
            out.put("needs", needs);
        }
        Ok(Value::Object(out))
    }

    /// Signs a provider out: the kept token goes, and the provider's own sign-in where it can remove one.
    pub async fn sign_out(&self, id: &str) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        if provider.id() == "copilot" && self.has_token(provider.id()) {
            // Removing our pasted token must not then log a different, shared keychain account out.
            let around = self.around.clone();
            let vault_id = key_vault_id(provider.id());
            provider.disconnect_account(Box::new(move || around.vault_remove(&vault_id))).await?;
            self.restore();
            self.around.changed(provider.id()).await;
            return Ok(json!({ "connected": provider.auth().await?.at("connected") }));
        }
        let had = self.forget(provider.id());
        let own = provider.sign_out().await.err();
        self.around.release(provider.id()).await;
        self.around.changed(provider.id()).await;
        // Nothing of ours to remove, and the provider couldn't remove its own: say why.
        if !had && let Some(own) = own {
            return Err(own);
        }
        let status = self.providers.status_of(provider.id()).await?;
        Ok(json!({ "connected": status.is_some_and(|status| status.truthy("connected")) }))
    }

    // ── Sign-in sessions ────────────────────────────────────────────────────────────────────────

    /// Starts a sign-in that needs the person: a one-time code, or the tool's own questions.
    /// Returns `{ session }`: the id to read events from.
    pub async fn start(self: &Arc<Self>, id: &str, service: Option<String>, method: Option<String>, abandoned_ms: Option<u64>) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        if KEYED_IDS.contains(&provider.id()) {
            return Err(Error::new(format!(
                "{} has no sign-in page: it takes a key. Paste it (`botkins providers login {} --token`, or the key field on a phone).",
                provider.name(),
                provider.id()
            )));
        }
        let me = self.clone();
        let flow_provider = provider.clone();
        let flow_service = service.clone();
        let settle_provider = provider.clone();
        let settled = service.is_some();
        self.begin(
            provider,
            "sign-in",
            Box::new(move |session| Box::pin(async move { me.flow(&flow_provider, &session, flow_service.as_deref(), method.as_deref()).await })),
            abandoned_ms.unwrap_or(ABANDONED_MS),
            Box::new(move |status| {
                Box::pin(async move {
                    if !status.as_ref().is_some_and(|status| status.truthy("connected")) && !settled {
                        let message = status.as_ref().and_then(|status| status.filled("message")).map(|message| format!(" {message}")).unwrap_or_default();
                        return Err(Error::new(format!("The sign-in ended, and {} is still signed out.{message}", settle_provider.name())));
                    }
                    Ok(json!({ "connected": true, "account": status_text(&status, "account"), "plan": status_text(&status, "plan") }))
                })
            }),
        )
        .await
    }

    /// Installs a provider's command-line tool with the command the provider names for it, in a
    /// shell, as this computer's own user. What it prints is followed like a sign-in. An npm global
    /// install goes to `~/.npm-global`, so it needs no administrator. Returns `{ session }`.
    pub async fn install(self: &Arc<Self>, id: &str, abandoned_ms: Option<u64>) -> Result<Value> {
        let provider = self.providers.require(id)?.clone();
        if let Some(cli) = provider.cli() {
            cli.require_missing(&provider.name()).await?;
            self.providers.invalidate(Some(provider.id()));
        }
        let status = self.providers.status_of(provider.id()).await?;
        if status.as_ref().is_some_and(|status| status.truthy("installed")) {
            return Err(Error::new(format!("{} is already installed.", provider.name())));
        }
        let command = status.as_ref().and_then(|status| status.at("install").text("command")).unwrap_or("").to_owned();
        let guide = status.as_ref().and_then(|status| status.at("install").filled("url")).map(|url| format!(" Its guide: {url}")).unwrap_or_default();
        if command.is_empty() {
            return Err(Error::new(format!("{} can't be installed from Botkins.{guide}", provider.name())));
        }
        if self.machine.platform == "win32" {
            return Err(Error::new(format!("Installing from a phone works on macOS and Linux. Install {} on this computer.{guide}", provider.name())));
        }
        let me = self.clone();
        let flow_provider = provider.clone();
        let settle_provider = provider.clone();
        self.begin(
            provider,
            "install",
            Box::new(move |session| Box::pin(async move { me.install_flow(&session, &command, &flow_provider).await })),
            abandoned_ms.unwrap_or(ABANDONED_MS),
            Box::new(move |now| {
                Box::pin(async move {
                    if !now.as_ref().is_some_and(|now| now.truthy("installed")) {
                        let message = now.as_ref().and_then(|now| now.filled("message")).map(|message| format!(" {message}")).unwrap_or_default();
                        return Err(Error::new(format!("The install finished, but {} still isn't found on this computer.{message}", settle_provider.name())));
                    }
                    Ok(json!({ "installed": true, "version": now.as_ref().map_or(Value::Null, |now| if now.has("version") { now.at("version").clone() } else { Value::Null }) }))
                })
            }),
        )
        .await
    }

    async fn install_flow(&self, session: &Arc<Session>, command: &str, provider: &Arc<dyn Provider>) -> Result<()> {
        let npm = Regex::new(r"^\s*npm\s+(?:i|install)\s+(?:-g|--global)(?-u:\b)").expect("a fixed pattern").is_match(command);
        let path = cli_env(&self.machine, &[]).await.get("PATH").cloned().unwrap_or_default();
        let prefix = crate::cli::join(&[&self.machine.home, ".npm-global"]);
        let mut extra: Vec<(String, Option<String>)> = vec![("PATH".into(), Some(path))];
        if npm {
            extra.push(("NPM_CONFIG_PREFIX".into(), Some(prefix)));
            extra.push(("npm_config_prefix".into(), None));
        }
        if let Some(cli) = provider.cli() {
            cli.require_missing(&provider.name()).await?;
        }
        if session.cancelled() {
            return Err(Error::new("Install cancelled."));
        }
        session.emit(json!({ "type": "output", "text": format!("$ {command}") }));
        self.tool(session, "/bin/sh", &["-c".to_owned(), command.to_owned()], extra, "The install didn't finish. ").await
    }

    /// A run that needs the person (a sign-in or an install), followed through its events. `settle`
    /// turns the provider's status once the run is over into its result, or says why it failed.
    async fn begin(self: &Arc<Self>, provider: Arc<dyn Provider>, what: &'static str, run: Run, abandoned_ms: u64, settle: Settle) -> Result<Value> {
        let busy = format!(
            "A{} {} is already in progress somewhere else (a terminal or a phone). Finish it there, or cancel it.",
            if what == "install" { "n install of" } else { " sign-in to" },
            provider.name()
        );
        let me = self.clone();
        let finishing = provider.clone();
        self.follow(
            provider.id(),
            what,
            busy,
            run,
            abandoned_ms,
            Box::new(move || {
                Box::pin(async move {
                    if what == "install"
                        && let Some(cli) = finishing.cli()
                    {
                        let found = cli.scan(true).await?;
                        if found.selected.is_none() {
                            return Err(Error::new(if found.state == "missing" {
                                format!("The install finished, but {} still isn't found on this computer.", finishing.name())
                            } else {
                                found.candidates.first().and_then(|first| first.message.clone()).unwrap_or_default()
                            }));
                        }
                        me.providers.invalidate(Some(finishing.id()));
                    }
                    me.around.changed(finishing.id()).await;
                    let status = me.providers.status_of(finishing.id()).await?;
                    settle(status).await
                })
            }),
        )
        .await
    }

    /// One session: `run` does the work and says what happens through `session.emit`; `finish`
    /// gives the result. `key` names what is signed in: one open session at a time for each.
    async fn follow(
        self: &Arc<Self>,
        key: &str,
        what: &'static str,
        busy: String,
        run: Run,
        abandoned_ms: u64,
        finish: Box<dyn FnOnce() -> BoxFuture<Result<Value>> + Send>,
    ) -> Result<Value> {
        let others: Vec<Arc<Session>> = self.sessions.lock().values().cloned().collect();
        for other in others {
            if other.key().as_deref() != Some(key) || other.done() {
                continue;
            }
            // One somebody is still following is theirs; one nobody follows any more is ended.
            if other.following() {
                return Err(Error::new(busy));
            }
            self.cancel(&other.id).await;
            // Its own end is waited for: what it held, a port or a place in a list, is free then. Not for ever.
            let _ = tokio::time::timeout(Duration::from_secs(5), other.over.notified()).await;
            if !other.done() {
                return Err(Error::new(busy));
            }
        }
        // The waits above let another caller in: only one open session has a key.
        if self.open(key).is_some() {
            return Err(Error::new(busy));
        }
        let session = Session::new(key, what);
        self.sessions.lock().insert(session.id.clone(), session.clone());
        // Ended as a left one when nobody reads it any more.
        let watch = self.clone();
        let watched = session.clone();
        tokio::spawn(async move {
            let every = Duration::from_millis((abandoned_ms / 4).clamp(10, 5000));
            loop {
                tokio::time::sleep(every).await;
                let (done, waiting, read) = {
                    let inner = watched.inner.lock();
                    (inner.done, inner.waiting, inner.read)
                };
                if done {
                    break;
                }
                if waiting == 0 && now_ms() - read > abandoned_ms as i64 {
                    watch.cancel(&watched.id).await;
                }
            }
        });
        let limit = self.clone();
        let limited = session.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(SESSION_MS)) => { limit.cancel(&limited.id).await; }
                _ = limited.stopped.cancelled() => {}
            }
        });
        let me = self.clone();
        let running = session.clone();
        tokio::spawn(async move {
            let outcome = match run(running.clone()).await {
                Ok(()) => finish().await,
                Err(error) => Err(error),
            };
            {
                let mut inner = running.inner.lock();
                match outcome {
                    Ok(result) => inner.result = Some(result),
                    Err(error) => inner.error = Some(error.message().to_owned()),
                }
                inner.done = true;
            }
            running.stopped.cancel();
            running.bump.send_modify(|count| *count += 1);
            running.over.notify_waiters();
            let sessions = me.clone();
            let id = running.id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(KEEP_MS)).await;
                sessions.sessions.lock().remove(&id);
            });
        });
        Ok(json!({ "session": session.id }))
    }

    /// The session with this key that is not over, or none.
    pub fn open(&self, key: &str) -> Option<Arc<Session>> {
        self.sessions.lock().values().find(|session| session.key().as_deref() == Some(key) && !session.done()).cloned()
    }

    /// One provider's way of signing in with the person's help. Returns when it is done.
    async fn flow(self: &Arc<Self>, provider: &Arc<dyn Provider>, session: &Arc<Session>, service: Option<&str>, method: Option<&str>) -> Result<()> {
        let emitting = session.clone();
        let open: crate::provider::Open = Arc::new(move |url| {
            emitting.emit(json!({ "type": "open", "url": url }));
            Box::pin(async { Ok(()) })
        });
        match provider.id() {
            "copilot" => {
                let target = provider.clone();
                let owner = session.id.clone();
                let handle = session.clone();
                session.set_cancel(Some(Arc::new(move || {
                    // The cancelled session remains readable by id. A retry can now own the provider key.
                    *handle.key.lock() = None;
                    let target = target.clone();
                    let owner = owner.clone();
                    Box::pin(async move { target.cancel_sign_in(Some(&owner)).await })
                })));
                let showing = session.clone();
                let device: crate::provider::Device = Arc::new(move |code, url| {
                    showing.emit(json!({ "type": "code", "url": url, "code": code }));
                    Box::pin(async {})
                });
                provider.sign_in(SignInWay { open: None, device: Some(device), owner: Some(session.id.clone()) }).await?;
                // Off providers have a synthetic signed-out status in the catalog. GitHub has now approved this one.
                self.around.enable(provider.id()).await;
                Ok(())
            }
            "codex" => {
                let file = self.located(provider).await?;
                self.tool(session, &file, &["login".into(), "--device-auth".into()], Vec::new(), "The sign-in didn't finish. ").await
            }
            "claude" => {
                let file = self.located(provider).await?;
                self.tool(session, &file, &["auth".into(), "login".into(), "--claudeai".into()], Vec::new(), "The sign-in didn't finish. ").await
            }
            "opencode" => {
                let Some(service) = service else {
                    return Err(Error::new(
                        "OpenCode connects model services one at a time. Name one with --service (see `botkins providers services opencode`).",
                    ));
                };
                let target = provider.clone();
                let named = service.to_owned();
                session.set_cancel(Some(Arc::new(move || {
                    let target = target.clone();
                    let named = named.clone();
                    Box::pin(async move {
                        let _ = target.cancel_service(&named).await;
                    })
                })));
                let services = provider.services("").await?;
                let found = services.as_array().and_then(|list| list.iter().find(|entry| entry.text("id") == Some(service)));
                let oauth: Vec<&Value> =
                    found.map(|found| found.list("methods").iter().filter(|entry| entry.text("type") == Some("oauth")).collect()).unwrap_or_default();
                let chosen = match method {
                    Some(method) => oauth.iter().find(|entry| entry.text("id") == Some(method)).copied(),
                    None => oauth.first().copied(),
                };
                let Some(chosen) = chosen else {
                    return Err(Error::new(if found.is_some() {
                        format!("That service signs in with a key: `botkins providers login opencode --service {service} --token`.")
                    } else {
                        format!("OpenCode has no model service called {service}.")
                    }));
                };
                let result =
                    provider.connect_service(service, ServiceOptions { key: None, method: chosen.text("id").map(str::to_owned), open: Some(open) }).await?;
                if result.at("code").is_object() {
                    let code = self.ask(session, &js::string(result.at("code").at("instructions"))).await?;
                    provider.finish_service(service, &js::string(result.at("code").at("attempt")), &Value::String(code)).await?;
                }
                Ok(())
            }
            _ if provider.sign_in_command().is_some() => {
                let command = provider.sign_in_command().unwrap_or_default();
                let args: Vec<String> = command.split_whitespace().skip(1).map(str::to_owned).collect();
                let file = self.located(provider).await?;
                self.tool(session, &file, &args, Vec::new(), "The sign-in didn't finish. ").await
            }
            _ => {
                let target = provider.clone();
                session.set_cancel(Some(Arc::new(move || {
                    let target = target.clone();
                    Box::pin(async move { target.cancel_sign_in(None).await })
                })));
                provider.sign_in(SignInWay { open: Some(open), device: None, owner: None }).await
            }
        }
    }

    async fn located(&self, provider: &Arc<dyn Provider>) -> Result<String> {
        let file = match provider.cli() {
            Some(cli) => cli.locate().await?,
            None => None,
        };
        file.ok_or_else(|| {
            Error::new(format!(
                "{}'s command-line tool isn't installed on this computer. Install it first (`botkins doctor` lists what is missing).",
                provider.name()
            ))
        })
    }

    /// Waits for one line from the person.
    async fn ask(&self, session: &Arc<Session>, text: &str) -> Result<String> {
        session.emit(json!({ "type": "prompt", "text": text }));
        let (send, mut receive) = mpsc::channel::<String>(1);
        session.set_input(Some(Arc::new(move |line| {
            let _ = send.try_send(line);
        })));
        let outcome = tokio::select! {
            line = receive.recv() => line.ok_or_else(|| Error::new("Sign-in cancelled.")),
            _ = session.stopped.cancelled() => Err(Error::new("Sign-in cancelled.")),
        };
        session.set_input(None);
        outcome
    }

    /// Runs a tool's own sign-in or an install. What it prints goes to the person, line by line; a
    /// web address in a line is also said on its own, so the command line can show it as the page
    /// to open. What the person types goes to the tool's input.
    async fn tool(&self, session: &Arc<Session>, file: &str, args: &[String], extra: Vec<(String, Option<String>)>, failure: &str) -> Result<()> {
        // No colors, no pager, and nothing that would look for a browser on this computer.
        let mut settings: Vec<(String, Option<String>)> = vec![
            ("NO_COLOR".into(), Some("1".into())),
            ("TERM".into(), Some("dumb".into())),
            ("BROWSER".into(), Some("/bin/false".into())),
            ("CI".into(), None),
        ];
        settings.extend(extra);
        let settings: Vec<(&str, Option<&str>)> = settings.iter().map(|(name, value)| (name.as_str(), value.as_deref())).collect();
        let resolver =
            if session.kind == "install" { None } else { session.key().and_then(|key| self.providers.require(&key).ok().and_then(|provider| provider.cli())) };
        let env = match &resolver {
            Some(resolver) => resolver.environment(&settings).await,
            None => cli_env(&self.machine, &settings).await,
        };
        let cancelled_text = if session.kind == "install" { "Install cancelled." } else { "Sign-in cancelled." };
        if session.cancelled() {
            return Err(Error::new(cancelled_text));
        }
        let launch = cli_launch(file, args, &env, &self.machine.platform).map_err(Error::new)?;
        let mut command = launched(&launch);
        command.env_clear().envs(&env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let mut child = command.spawn().map_err(|error| Error::new(error.to_string()))?;
        let stdin = Arc::new(tokio::sync::Mutex::new(child.stdin.take()));
        let writing = stdin.clone();
        session.set_input(Some(Arc::new(move |line| {
            let writing = writing.clone();
            tokio::spawn(async move {
                if let Some(pipe) = writing.lock().await.as_mut() {
                    let _ = pipe.write_all(format!("{line}\n").as_bytes()).await;
                }
            });
        })));
        let kill = Arc::new(Notify::new());
        let killing = kill.clone();
        session.set_cancel(Some(Arc::new(move || {
            killing.notify_one();
            Box::pin(async {})
        })));
        let (send, mut receive) = mpsc::channel::<String>(64);
        for pipe in [
            child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
            child.stderr.take().map(|pipe| Box::new(pipe) as _),
        ]
        .into_iter()
        .flatten()
        {
            let send = send.clone();
            tokio::spawn(async move {
                let mut pipe = pipe;
                let mut buffer = [0u8; 4096];
                while let Ok(count) = pipe.read(&mut buffer).await {
                    if count == 0 || send.send(String::from_utf8_lossy(&buffer[..count]).into_owned()).await.is_err() {
                        break;
                    }
                }
            });
        }
        drop(send);
        let mut said = Said::default();
        let mut idle = tokio::time::interval(Duration::from_millis(400));
        idle.tick().await;
        let mut killed = false;
        loop {
            tokio::select! {
                chunk = receive.recv() => match chunk {
                    Some(chunk) => said.lines(session, &chunk),
                    None => break,
                },
                _ = idle.tick() => said.idle(session),
                _ = kill.notified(), if !killed => { killed = true; let _ = child.start_kill(); }
            }
        }
        let status = child.wait().await;
        if !said.rest.trim().is_empty() {
            let rest = std::mem::take(&mut said.rest);
            said.say(session, &rest);
        }
        session.set_input(None);
        *stdin.lock().await = None;
        let code = status.map_err(|error| Error::new(error.to_string()))?.code();
        if code != Some(0) {
            if session.cancelled() {
                return Err(Error::new(cancelled_text));
            }
            let last = Regex::new(r"https://\S+").expect("a fixed pattern").replace_all(&said.last, "").into_owned();
            return Err(Error::new(format!("{failure}{}", js::head(&last, 300))));
        }
        Ok(())
    }

    /// The events after `after`: at once when there are some or the sign-in is over, else when one
    /// comes or `ms` have passed.
    pub async fn read(&self, id: &str, after: u64, ms: u64) -> Result<Value> {
        let session = self.sessions.lock().get(id).cloned().ok_or_else(|| Error::new("That sign-in is over."))?;
        let view = |session: &Session| {
            let inner = session.inner.lock();
            let mut out = Map::new();
            out.put("events", inner.events.iter().filter(|event| event.whole("n").is_some_and(|n| n as u64 > after)).cloned().collect::<Vec<_>>());
            out.put("next", inner.next);
            out.put("done", inner.done);
            if inner.done {
                if let Some(error) = &inner.error {
                    out.put("error", error.as_str());
                }
                if let Some(result) = &inner.result {
                    out.put("result", result.clone());
                }
            }
            out.put("wantsInput", inner.input.is_some() && !inner.done);
            Value::Object(out)
        };
        let mut changes = session.bump.subscribe();
        session.inner.lock().read = now_ms();
        let ready = view(&session);
        if !ready.list("events").is_empty() || ready.yes("done") {
            return Ok(ready);
        }
        session.inner.lock().waiting += 1;
        let _ = tokio::time::timeout(Duration::from_millis(ms), changes.changed()).await;
        {
            let mut inner = session.inner.lock();
            inner.waiting -= 1;
            inner.read = now_ms();
        }
        Ok(view(&session))
    }

    /// A line the person typed, for a sign-in that asked for one.
    pub fn input(&self, id: &str, text: &Value) -> Result<()> {
        let session = self.sessions.lock().get(id).cloned();
        let Some(session) = session.filter(|session| !session.done()) else { return Err(Error::new("That sign-in is over.")) };
        let input = session.inner.lock().input.clone().ok_or_else(|| Error::new("This sign-in isn't waiting for anything to be typed."))?;
        let Some(text) = text.as_str().filter(|text| js::len(text) <= 4000) else { return Err(Error::new("That is too long to be a code.")) };
        input(js::trim(text).to_owned());
        Ok(())
    }

    /// Ends a session. False when it was over already or unknown.
    pub async fn cancel(&self, id: &str) -> bool {
        let session = self.sessions.lock().get(id).cloned();
        let Some(session) = session.filter(|session| !session.done()) else { return false };
        let cancel = {
            let mut inner = session.inner.lock();
            inner.cancelled = true;
            inner.cancel.clone()
        };
        if let Some(cancel) = cancel {
            cancel().await;
        }
        // A session that is waiting for a typed line is waiting for nothing else.
        session.stopped.cancel();
        true
    }

    /// Ends every sign-in (the host is stopping).
    pub async fn close(&self) {
        let ids: Vec<String> = self.sessions.lock().keys().cloned().collect();
        for id in ids {
            self.cancel(&id).await;
        }
    }
}

/// What a tool printed, as lines.
#[derive(Default)]
struct Said {
    rest: String,
    last: String,
    seen: Vec<String>,
}

fn strip_ansi(text: &str) -> String {
    let pattern = Regex::new(
        "[\\u{1B}\\u{9B}][\\[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u{7})|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))",
    )
    .expect("a fixed pattern");
    pattern.replace_all(text, "").into_owned()
}

impl Said {
    fn lines(&mut self, session: &Session, chunk: &str) {
        self.rest.push_str(&strip_ansi(chunk).replace('\r', "\n"));
        let mut parts: Vec<String> = self.rest.split('\n').map(str::to_owned).collect();
        self.rest = parts.pop().unwrap_or_default();
        // A question usually ends without a new line ("Paste code here > "): it is said once it stands still.
        for line in parts {
            self.say(session, &line);
        }
    }

    fn say(&mut self, session: &Session, line: &str) {
        let text = js::trim_end(line);
        if js::trim(text).is_empty() {
            return;
        }
        self.last = js::trim(text).to_owned();
        session.emit(json!({ "type": "output", "text": js::head(text, 2000) }));
        for found in Regex::new(r#"https://[^\s"'<>)\]]+"#).expect("a fixed pattern").find_iter(text) {
            let url = found.as_str().to_owned();
            if !self.seen.contains(&url) {
                self.seen.push(url.clone());
                session.emit(json!({ "type": "open", "url": url }));
            }
        }
    }

    fn idle(&mut self, session: &Session) {
        if self.rest.trim().is_empty() {
            return;
        }
        let text = std::mem::take(&mut self.rest);
        self.say(session, &text);
        if Regex::new(r"[:>?]\s*$").expect("a fixed pattern").is_match(&text) {
            session.emit(json!({ "type": "prompt", "text": "" }));
        }
    }
}
