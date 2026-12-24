//! The person's model plans and keys as the host sees them: [`Plans`], what the settings screens, the
//! model pickers and the turn engine ask. Follows the parts of `desktop/desktop/workspace.mjs`
//! (`providerStatuses`, `providerChanged`, `setProviderEnabled`, `adoptDefaultModel`,
//! `firstDefaultModel`, `isProviderBusy`, `consumeProviderResetCredit`) and `runtime.mjs` that stand
//! behind the provider calls, over the providers of [`crate::providers`].
//!
//! What other features answer is told, not called: a provider that was signed in, out, switched or
//! given a new service is told as `Event::Told { name: "provider.changed", about: { provider, connected } }`,
//! and sessions open on a provider's old sign-in are let go with `"provider.release"`
//! (`{ provider, busy: true }`). A banked reset that worked says `"provider.quotaReset"` (`{ provider }`),
//! so the holds of that provider's quota end, and a default model that moved says `"provider.models"`.

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{BoxFuture, Event, Feature, Workspace};
use bk_gateway::{
    HttpClient,
    keyed::{KEYED_IDS, KeyedModels, KeyedSettings, needs},
};
use bk_state::Run;
use parking_lot::{Mutex, RwLock};
use tokio::sync::watch;

use crate::{
    access::Internals,
    around::Around,
    cli::Machine,
    copilot_cli::Shipped,
    held::Held,
    jobs::{Hooks, ProviderCliUpdates, Settings as UpdateSettings},
    net::Net,
    opencode_server::{Server as OpenCodeServer, Settings as OpenCodeSettings},
    provider::{Provider, SignInWay},
    providers::{
        botkins::Botkins,
        claude::Claude,
        codex::Codex,
        copilot::{self, Copilot},
        keyed::Keyed,
        opencode::OpenCode,
    },
    registry::{Providers, Waits},
    resolver::{CliOptions, ProviderCli},
    signin::{SignIns, key_vault_id},
    updates::{Fetch, Web},
    usage::{ProviderUsage, Timing, clock},
};

/// The provider the person's pasted Claude token and Codex sign-in belong to are named in `signin.rs`.
const ROUTER_PROVIDER: &str = "botkins-router";

/// How a host is set up: where it keeps its files, and what it reaches the web with.
pub struct Config {
    /// The data folder. Each provider keeps its own files in a folder of its own inside it.
    pub data_dir: PathBuf,
    /// Botkins' version, as the providers name it to the programs they start.
    pub version: String,
    pub machine: Machine,
    /// The web, for the model lists of the providers that answer on a key.
    pub http: Arc<dyn HttpClient>,
    /// The web, for the newest version of each program.
    pub web: Arc<dyn Fetch>,
    /// Providers that another part of the host brings (the ACP programs). They are listed after
    /// OpenCode.
    pub more: Vec<Arc<dyn Provider>>,
    /// Only these providers (`BOTKINS_PROVIDERS`), for tests that must not depend on the tools this
    /// computer has. Empty keeps every provider.
    pub only: Vec<String>,
    /// Whether the programs are looked at for updates by themselves.
    pub update_auto_check: bool,
    pub waits: Waits,
    pub usage: Timing,
    pub updates: UpdateSettings,
    /// For tests: what the real computer decides.
    pub internals: Internals,
    pub opencode: OpenCodeSettings,
    /// The Copilot runtime that ships with this app.
    pub copilot_shipped: Option<Shipped>,
    /// A data folder named by hand, for a trial: Copilot never uses the sign-in in the keychain.
    pub trial: bool,
}

impl Config {
    /// The usual set-up for a data folder.
    pub fn new(data_dir: PathBuf, version: &str) -> Self {
        Self {
            version: version.to_owned(),
            machine: Machine::current(),
            http: Net::shared(),
            web: Arc::new(Web::new()),
            more: Vec::new(),
            only: std::env::var("BOTKINS_PROVIDERS")
                .map(|only| only.split(',').map(|id| js::trim(id).to_owned()).filter(|id| !id.is_empty()).collect())
                .unwrap_or_default(),
            update_auto_check: true,
            waits: Waits::default(),
            usage: Timing::default(),
            updates: UpdateSettings::new(Some(data_dir.clone())),
            internals: Internals::default(),
            opencode: OpenCodeSettings::new(data_dir.join("opencode")),
            copilot_shipped: Shipped::find(),
            trial: false,
            data_dir,
        }
    }
}

/// Who knows what the plans can't: whether a turn or a background job of the host uses a provider.
pub trait Uses: Send + Sync {
    /// A turn, a worker or a background job runs on this provider (or the router), so its program
    /// may not be replaced.
    fn busy(&self, ws: &Arc<Workspace>, provider: &str) -> bool;
}

/// What the host gives the plans: the vault, the browser and what the others are told.
/// Where the plans are once they are made: what they give out needs them before they are.
type Handle = Arc<OnceLock<Weak<Plans>>>;

fn upgrade(handle: &Handle) -> Option<Arc<Plans>> {
    handle.get().and_then(Weak::upgrade)
}

struct WsAround {
    ws: Weak<Workspace>,
    plans: Handle,
}

impl WsAround {
    fn ws(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }
}

impl Around for WsAround {
    fn vault_get(&self, id: &str) -> Option<String> {
        let ws = self.ws()?;
        let vault = ws.vault();
        if vault.is_locked() { None } else { vault.get(id) }
    }

    fn vault_put(&self, id: &str, secret: &str, about: Map) -> Result<()> {
        match self.ws() {
            Some(ws) => ws.vault().put(id, secret, about),
            None => Err(Error::new("Botkins is closing")),
        }
    }

    fn vault_remove(&self, id: &str) -> bool {
        let Some(ws) = self.ws() else { return false };
        let vault = ws.vault();
        let had = vault.get(id).is_some();
        vault.remove(id);
        had
    }

    fn changed(&self, id: &str) -> BoxFuture<()> {
        let (plans, id) = (self.plans.clone(), id.to_owned());
        Box::pin(async move {
            if let Some(plans) = upgrade(&plans) {
                plans.provider_changed(Some(&id)).await;
            }
        })
    }

    fn enable(&self, id: &str) -> BoxFuture<()> {
        let (plans, id) = (self.plans.clone(), id.to_owned());
        Box::pin(async move {
            let Some(plans) = upgrade(&plans) else { return };
            let Ok(provider) = plans.providers.require(&id).cloned() else { return };
            if !plans.providers.is_enabled(provider.as_ref()) {
                let _ = plans.set_provider_enabled(&json!(id), &json!(true)).await;
            }
        })
    }

    fn open_external(&self, url: &str) -> BoxFuture<Result<()>> {
        let (ws, url) = (self.ws(), url.to_owned());
        Box::pin(async move {
            let Some(ws) = ws else { return Err(Error::new("Botkins is closing")) };
            // Only a web page opens.
            if !url::Url::parse(&url).is_ok_and(|parsed| parsed.scheme() == "https") {
                return Err(Error::new("That sign-in page can't be opened."));
            }
            ws.host.open_external(&url).await
        })
    }

    fn busy(&self, id: &str) -> bool {
        upgrade(&self.plans).is_some_and(|plans| plans.is_provider_busy(id))
    }

    fn release(&self, id: &str) -> BoxFuture<()> {
        if let Some(ws) = self.ws() {
            ws.tell(Event::Told { name: "provider.release", about: json!({ "provider": id, "busy": true }) });
        }
        Box::pin(async {})
    }
}

/// The person's model plans and keys.
pub struct Plans {
    ws: Weak<Workspace>,
    providers: Arc<Providers>,
    keyed_models: Arc<KeyedModels>,
    signins: Arc<SignIns>,
    usage: Arc<ProviderUsage>,
    updates: Arc<ProviderCliUpdates>,
    around: Arc<WsAround>,
    internals: Internals,
    codex: Codex,
    claude: Claude,
    copilot: Copilot,
    opencode: OpenCodeServer,
    update_auto_check: bool,
    /// Where the plans' usage is remembered.
    usage_file: PathBuf,
    revision: watch::Sender<u64>,
    /// How often each provider changed ([`Plans::provider_changed`]).
    changed: Mutex<BTreeMap<String, u64>>,
    uses: RwLock<Option<Arc<dyn Uses>>>,
    checking: Mutex<bool>,
}

impl Plans {
    /// The plans of a workspace. They do nothing until the host starts them.
    pub fn new(ws: &Arc<Workspace>, config: Config) -> Result<Arc<Self>> {
        let Config { data_dir, version, machine, http, web, more, only, update_auto_check, waits, usage, updates, internals, opencode, copilot_shipped, trial } =
            config;
        {
            let me: Handle = Arc::default();
            let around = Arc::new(WsAround { ws: Arc::downgrade(ws), plans: me.clone() });
            let held = Held::new();
            let cli = |command: &str, folder: &str| {
                let mut options = CliOptions::new(command, Some(&data_dir.join(folder)));
                options.machine = machine.clone();
                options.held = held.clone();
                ProviderCli::new(options)
            };
            let home = |name: &str, folder: &str| {
                machine.env.get(name).filter(|value| !value.is_empty()).map_or_else(|| PathBuf::from(&machine.home).join(folder), PathBuf::from)
            };
            let copilot_cli = cli("copilot", "copilot");
            let codex_cli = cli("codex", "codex");
            let claude_cli = cli("claude", "claude");
            let opencode_cli = cli("opencode", "opencode");
            let pasted = {
                let around = around.clone();
                Arc::new(move || around.vault_get(&key_vault_id("copilot")))
            };
            let switched_on = {
                let me = me.clone();
                Arc::new(move || {
                    upgrade(&me).is_none_or(|plans| plans.providers.require("copilot").is_ok_and(|provider| plans.providers.is_enabled(provider.as_ref())))
                })
            };
            let copilot_host = copilot::Host { shipped: copilot_shipped, trial, token: Some(pasted), enabled: Some(switched_on) };
            let copilot = Copilot::new(copilot_cli, Some(data_dir.join("copilot")), Some(data_dir.clone()), copilot_host);
            copilot.set_user_home(home("COPILOT_HOME", ".copilot"));
            let codex = Codex::new(codex_cli, Some(home("CODEX_HOME", ".codex")), Some(data_dir.join("codex")), &version);
            let server = OpenCodeServer::new(opencode_cli.clone(), opencode);
            let keyed_models = Arc::new(KeyedModels::new(KeyedSettings::new(Some(&data_dir.join("keyed")))));
            let claude = Claude::with_http(claude_cli, Some(data_dir.join("claude").join("model-limits.json")), http.clone());
            let mut every: Vec<Arc<dyn Provider>> =
                vec![Arc::new(copilot.clone()), Arc::new(codex.clone()), Arc::new(claude.clone()), Arc::new(OpenCode::new(opencode_cli, server.clone()))];
            every.extend(more);
            let around_dyn: Arc<dyn Around> = around.clone();
            for id in KEYED_IDS {
                if let Some(keyed) = Keyed::new(id, keyed_models.clone(), around_dyn.clone(), http.clone()) {
                    every.push(Arc::new(keyed));
                }
            }
            every.push(Arc::new(Botkins::new(&version)));
            let chosen: Vec<Arc<dyn Provider>> = every.iter().filter(|provider| only.iter().any(|id| id == provider.id())).cloned().collect();
            let list = if chosen.iter().all(|provider| provider.harness()) { every } else { chosen };
            let providers = Arc::new(Providers::new(list, waits)?);
            let (revision, _) = watch::channel(0);
            let bump = {
                let me = me.clone();
                move || {
                    if let Some(plans) = upgrade(&me) {
                        plans.bump();
                    }
                }
            };
            let usage = ProviderUsage::new(providers.clone(), Some(data_dir.join("provider-usage.json")), usage, clock(), Arc::new(bump.clone()));
            let hooks = Hooks {
                busy: {
                    let me = me.clone();
                    Arc::new(move |id| upgrade(&me).is_some_and(|plans| plans.is_provider_busy(id)))
                },
                after_update: {
                    let me = me.clone();
                    Arc::new(move |id| {
                        let (me, id) = (me.clone(), id.to_owned());
                        Box::pin(async move {
                            match upgrade(&me) {
                                Some(plans) => plans.models(true, Some(&json!(id))).await,
                                None => Ok(Vec::new()),
                            }
                        })
                    })
                },
                changed: Arc::new(bump),
            };
            let updates = ProviderCliUpdates::new(providers.clone(), web, hooks, updates);
            let signins = SignIns::new(providers.clone(), around_dyn, held, machine);
            let plans = Arc::new(Self {
                ws: Arc::downgrade(ws),
                providers,
                keyed_models,
                signins,
                usage,
                updates,
                around,
                internals,
                codex,
                claude,
                copilot,
                opencode: server,
                update_auto_check,
                usage_file: data_dir.join("provider-usage.json"),
                revision,
                changed: Mutex::default(),
                uses: RwLock::new(None),
                checking: Mutex::new(false),
            });
            let _ = me.set(Arc::downgrade(&plans));
            Ok(plans)
        }
    }

    /// What signs the providers in and keeps the tokens pasted.
    pub fn signins(&self) -> &Arc<SignIns> {
        &self.signins
    }

    /// The update jobs of the programs behind the providers.
    pub fn updates(&self) -> &Arc<ProviderCliUpdates> {
        &self.updates
    }

    /// The providers with an update to offer or a job running.
    pub fn updates_summary(&self, settings: Option<&Value>) -> Vec<Value> {
        self.updates.summary(settings)
    }

    pub(crate) fn internals(&self) -> &Internals {
        &self.internals
    }

    /// Every provider that is on and connected with its plan and limits (`providerUsage`).
    pub async fn usage_list(&self, refresh: bool) -> Vec<Value> {
        self.usage.list(refresh).await
    }

    /// Lets go of the sessions open on a provider's old sign-in or settings, even those at work.
    pub(crate) async fn release(&self, id: &str) {
        self.around.release(id).await;
    }

    /// Something the providers show changed: the apps look again.
    pub fn revision_changed(&self) {
        self.bump();
    }

    /// A host that says what runs on which provider.
    pub fn set_uses(&self, uses: Arc<dyn Uses>) {
        *self.uses.write() = Some(uses);
    }

    /// The registry of providers.
    pub fn providers(&self) -> &Arc<Providers> {
        &self.providers
    }

    /// OpenCode's server, which the relay for other harnesses uses too.
    pub fn opencode(&self) -> OpenCodeServer {
        self.opencode.clone()
    }

    /// GitHub Copilot, whose runtime lends a request's sign-in to the gateway.
    pub fn copilot(&self) -> Copilot {
        self.copilot.clone()
    }

    /// ChatGPT through Codex, which renews its sign-in itself.
    pub fn codex(&self) -> Codex {
        self.codex.clone()
    }

    /// Claude Code: its environment, and the limits a turn reported.
    pub fn claude(&self) -> Claude {
        self.claude.clone()
    }

    /// A number that grows each time what the plans show changed (a sign-in, a switch, an update, a slow answer).
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.revision.subscribe()
    }

    fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Something the providers show changed: the apps look again.
    pub(crate) fn bump(&self) {
        self.revision.send_modify(|revision| *revision += 1);
        if let Some(ws) = self.ws.upgrade() {
            ws.mark("providers");
        }
    }

    /// How often each provider was signed in or out, switched or given another service since the start.
    pub fn times_changed(&self) -> BTreeMap<String, u64> {
        self.changed.lock().clone()
    }

    /// The revision of what the providers show.
    pub fn revision(&self) -> u64 {
        *self.revision.borrow()
    }

    /// The image provider shares Foundry's endpoint and API version with the model provider.
    pub fn foundry_config(&self) -> Value {
        self.keyed_models.settings.config("foundry")
    }

    /// A single connection for workspace-side model requests. Use the very same settings
    /// that providerConfigure updates, and only look up this provider's key.
    pub fn keyed_connection(&self, id: &str) -> Option<bk_gateway::keyed::KeyedConnection> {
        self.keyed_connection_in(id, None)
    }

    /// A router holding state passes its settings so the provider switch never re-enters state.
    pub fn keyed_connection_in(&self, id: &str, settings: Option<&Value>) -> Option<bk_gateway::keyed::KeyedConnection> {
        if !KEYED_IDS.contains(&id) {
            return None;
        }
        let enabled = match settings {
            Some(settings) => self.providers.is_enabled_in(settings, id),
            None => self.providers.is_enabled(self.providers.require(id).ok()?.as_ref()),
        };
        if !enabled {
            return None;
        }
        bk_gateway::keyed::connection(id, &self.keyed_models.settings.config(id), self.signins.token(id).as_deref())
    }

    /// The models a key provider has for live computer use (`computerModels()`). Asks nothing.
    pub fn computer_models(&self, id: &str) -> Vec<Value> {
        self.keyed_models.computer_models(id)
    }

    /// The keys of the plans that have one and are configured, by provider id. The host sends them to
    /// the process that makes the requests. Never log one.
    pub fn keys(&self) -> Map {
        let mut keys = Map::new();
        let Some(ws) = self.ws.upgrade() else { return keys };
        let vault = ws.vault();
        if vault.is_locked() {
            return keys;
        }
        let settings = KeyedSettings::new(Some(&ws.dir().join("keyed")));
        for id in KEYED_IDS {
            let Some(key) = vault.get(&key_vault_id(id)).filter(|key| !key.is_empty()) else { continue };
            if needs(id, &settings.config(id), true).is_none() {
                keys.put(id, key);
            }
        }
        // A pasted Claude token signs that process's own tool in too. Copilot's runtime is this process's.
        if let Some(token) = vault.get(&key_vault_id("claude")).filter(|token| !token.is_empty()) {
            keys.put("claude", token);
        }
        keys
    }

    /// Whether a turn, a worker or a background job uses the provider, so its program may not be replaced.
    pub fn is_provider_busy(&self, id: &str) -> bool {
        if self.providers.list().iter().any(|provider| provider.id() == id && provider.is_busy()) {
            return true;
        }
        let uses = self.uses.read().clone();
        match (uses, self.ws.upgrade()) {
            (Some(uses), Some(ws)) => uses.busy(&ws, id),
            _ => false,
        }
    }

    /// Every model provider as Settings shows it, with what is known of an update to its program.
    pub async fn statuses(self: &Arc<Self>, refresh: bool) -> Vec<Value> {
        let statuses = self.providers.statuses(refresh).await;
        // A default model whose provider can't answer would make every new chat fail.
        self.adopt_default_model(&statuses).await;
        if refresh {
            // A look at the programs' newest versions is waited for a moment, no longer.
            let updates = self.updates.clone();
            let _ = tokio::time::timeout(Duration::from_secs(4), async move { updates.check_all(true).await }).await;
        } else if self.update_auto_check {
            let needs_check = statuses
                .iter()
                .any(|status| status.truthy("enabled") && status.truthy("installed") && self.updates.snapshot(status.text("id").unwrap_or_default()).is_none());
            let looking = {
                let mut looking = self.checking.lock();
                !std::mem::replace(&mut *looking, true) && needs_check
            };
            if looking {
                let me = self.clone();
                tokio::spawn(async move {
                    let _ = me.updates.check_all(false).await;
                    *me.checking.lock() = false;
                });
            } else if !needs_check {
                *self.checking.lock() = false;
            }
        }
        statuses
            .into_iter()
            .map(|status| match status.text("id").and_then(|id| self.updates.snapshot(id)) {
                Some(update) => {
                    let mut status = status;
                    status.put("cliUpdate", update);
                    status
                }
                None => status,
            })
            .collect()
    }

    /// The models of every provider that is on and connected, in one list. Each entry names its provider.
    pub async fn models(&self, refresh: bool, provider: Option<&Value>) -> Result<Vec<Value>> {
        self.providers.models(refresh, provider).await
    }

    /// How much of a provider's plan is used, as the model picker shows it: `{ limits }`, or null.
    pub async fn usage_of(&self, provider: &str) -> Value {
        let list = self.usage.list(false).await;
        match list.iter().find(|entry| entry.text("provider") == Some(provider)) {
            Some(entry) if !entry.list("limits").is_empty() => json!({ "limits": entry.at("limits") }),
            _ => Value::Null,
        }
    }

    /// Switches a provider on or off. At least one stays on.
    pub async fn set_provider_enabled(self: &Arc<Self>, id: &Value, enabled: &Value) -> Result<()> {
        let provider = match id.as_str() {
            Some(id) => self.providers.require(id)?.clone(),
            None => return Err(crate::provider::unknown_provider()),
        };
        let Some(on) = enabled.as_bool() else { return Err(Error::new("Choose on or off")) };
        let others = self.providers.enabled().iter().filter(|other| other.id() != provider.id()).count();
        if !on && others == 0 {
            return Err(Error::new("Keep at least one model provider on."));
        }
        {
            let ws = self.ws()?;
            let mut state = ws.write();
            let settings = state.settings_mut();
            let mut all = settings.at("providers").as_object().cloned().unwrap_or_default();
            all.insert(provider.id().to_owned(), json!({ "enabled": on }));
            settings.put("providers", Value::Object(all));
        }
        // A provider that is switched off lets go of what it holds open and of what it keeps running.
        if !on {
            self.release(provider.id()).await;
            provider.stop().await;
        }
        self.provider_changed(Some(provider.id())).await;
        Ok(())
    }

    /// A provider was signed in or out, switched, or given a new model service: everything about it is read again.
    pub async fn provider_changed(self: &Arc<Self>, id: Option<&str>) {
        // Whether Copilot's runtime is wanted may rest on what changed.
        if id.is_none_or(|id| id == "copilot") {
            self.copilot.look_again();
        }
        self.read_again(id).await;
    }

    /// What was heard of a provider is old, and the account is the same. Whoever shows it asks again; nothing is decided here, so a runtime that
    /// comes up without a network moves nobody's default model.
    fn ask_later(&self, id: &str) {
        self.providers.outdate(id);
        *self.changed.lock().entry(id.to_owned()).or_default() += 1;
        self.bump();
    }

    /// What is known of a provider is asked for anew, and told on.
    async fn read_again(self: &Arc<Self>, id: Option<&str>) {
        self.providers.invalidate(id);
        {
            let mut changed = self.changed.lock();
            for provider in self.providers.list().iter().filter(|provider| id.is_none_or(|id| id == provider.id())) {
                *changed.entry(provider.id().to_owned()).or_default() += 1;
            }
        }
        // Told at once, before the providers are asked how they are: the chats' process drops what it holds of the old
        // account, such as the headers Copilot lent.
        self.bump();
        let mut connected = false;
        if let Some(id) = id {
            let statuses = self.providers.statuses(false).await;
            connected = statuses.iter().find(|status| status.text("id") == Some(id)).is_some_and(|status| status.truthy("connected"));
        }
        if let Ok(ws) = self.ws() {
            ws.tell(Event::Told { name: "provider.changed", about: json!({ "provider": id, "connected": connected }) });
        }
        self.bump();
        let statuses = self.providers.statuses(false).await;
        self.adopt_default_model(&statuses).await;
    }

    /// Moves the global default model to a provider that can answer, when the one it names is
    /// switched off or signed out, and says so. A provider that is still starting, or failing, or that
    /// says nothing of it, is left alone: that says nothing about the person's choice. Gives whether
    /// the default changed.
    pub async fn adopt_default_model(&self, statuses: &[Value]) -> bool {
        let Ok(ws) = self.ws() else { return false };
        let (unset, model, router) = {
            let state = ws.read();
            let settings = state.settings();
            let router = settings.at("router");
            (settings.truthy("modelUnset"), settings.at("model").clone(), router.yes("enabled") && !router.list("pool").is_empty())
        };
        if unset {
            return self.first_default_model(statuses).await;
        }
        // The Botkins Router picks among its pool's switched-on providers itself.
        if model.text("provider") == Some(ROUTER_PROVIDER) && router {
            return false;
        }
        let current = self.providers.for_selection(&model).id().to_owned();
        let Some(status) = statuses.iter().find(|status| status.text("id") == Some(current.as_str())) else { return false };
        let away = status.no("enabled") || status.no("connected");
        if status.truthy("starting") || status.truthy("error") || !away {
            return false;
        }
        if !statuses.iter().any(|status| status.truthy("enabled") && status.truthy("connected")) {
            return false;
        }
        let catalog: Vec<Value> = self.providers.models(false, None).await.unwrap_or_default().into_iter().filter(|model| model.truthy("available")).collect();
        let Some(pick) = catalog.iter().find(|model| model.truthy("recommended")).or_else(|| catalog.first()) else { return false };
        self.choose(&ws, pick, false);
        true
    }

    /// A new workspace's first default model: the recommended model of the provider the person
    /// connected. With several connected at once (their tools were already signed in), the first by
    /// name, alphabetically: no provider is preferred. Gives whether the default was set.
    pub async fn first_default_model(&self, statuses: &[Value]) -> bool {
        let Ok(ws) = self.ws() else { return false };
        let name = |status: &Value| status.text("name").or_else(|| status.text("id")).unwrap_or_default().to_lowercase();
        let on: Vec<&Value> = statuses.iter().filter(|status| status.truthy("enabled")).collect();
        let mut connected: Vec<&Value> =
            on.iter().copied().filter(|status| status.truthy("connected") && !status.truthy("starting") && !status.truthy("error")).collect();
        connected.sort_by_key(|status| name(status));
        let Some(first) = connected.first() else { return false };
        // One that is still starting, and comes earlier in the alphabet, may be the one to choose:
        // its answer is waited for, so the choice doesn't depend on which tool is quickest.
        if on.iter().any(|status| status.truthy("starting") && name(status) < name(first)) {
            return false;
        }
        let catalog: Vec<Value> =
            self.providers.models(false, None).await.unwrap_or_default().into_iter().filter(|model| model.at("available") != &Value::Bool(false)).collect();
        for status in connected {
            let models: Vec<&Value> = catalog.iter().filter(|model| model.text("provider") == status.text("id")).collect();
            let Some(pick) = models.iter().copied().find(|model| model.truthy("recommended")).or_else(|| models.first().copied()) else { continue };
            self.choose(&ws, pick, true);
            return true;
        }
        // Connected, but no models listed yet: asked again at the next look.
        false
    }

    /// Makes a catalog entry the global default model.
    fn choose(&self, ws: &Arc<Workspace>, pick: &Value, set: bool) {
        let mut chosen = Map::new();
        chosen.put("model", pick.at("id").clone());
        chosen.put("provider", pick.at("provider").clone());
        if let Some(source) = pick.filled("source") {
            chosen.put("source", source);
        }
        {
            let mut state = ws.write();
            let settings = state.settings_mut();
            settings.put("model", Value::Object(chosen));
            if set {
                settings.drop_field("modelUnset");
            }
        }
        ws.tell(Event::Told { name: "provider.models", about: json!({}) });
    }

    /// Redeems a banked rate-limit reset credit for a provider (currently ChatGPT through Codex).
    /// Ends the holds of that provider's quota when the outcome is `reset`, and reads its usage again.
    pub async fn consume_provider_reset_credit(self: &Arc<Self>, provider: &str, credit: &Value, key: &Value) -> Result<Value> {
        if js::trim(provider).is_empty() {
            return Err(Error::new("Choose a provider that supports banked resets."));
        }
        let provider = self.providers.require(js::trim(provider))?.clone();
        if !self.providers.is_enabled(provider.as_ref()) {
            return Err(Error::new(format!("{} is switched off.", provider.name())));
        }
        if provider.id() != "codex" {
            return Err(Error::new(format!("{} doesn't support banked resets.", provider.name())));
        }
        let result = self.codex.consume_reset_credit(credit, key).await?;
        if result.text("outcome") == Some("reset")
            && let Ok(ws) = self.ws()
        {
            ws.tell(Event::Told { name: "provider.quotaReset", about: json!({ "provider": provider.id() }) });
        }
        let usage = self.usage.refresh_one(provider.id()).await.ok().flatten();
        let mut out = Map::new();
        out.put("outcome", result.at("outcome").clone());
        if let Some(usage) = usage {
            out.put("usage", usage);
        }
        Ok(Value::Object(out))
    }

    /// A sign-in page a provider asks for opens in the person's browser, and only a web page does.
    pub(crate) fn open_sign_in(&self) -> crate::provider::Open {
        let around = self.around.clone();
        Arc::new(move |url: String| around.open_external(&url))
    }

    /// How a sign-in from a call reaches the person: a page in the browser of this computer.
    pub(crate) fn sign_in_way(&self) -> SignInWay {
        SignInWay { open: Some(self.open_sign_in()), device: None, owner: None }
    }
}

impl bk_core::Plans for Plans {
    fn usage(&self, ws: &Arc<Workspace>, provider: &str) -> BoxFuture<Value> {
        let _ = ws;
        let (usage, provider) = (self.usage.clone(), provider.to_owned());
        Box::pin(async move {
            let list = usage.list(false).await;
            match list.iter().find(|entry| entry.text("provider") == Some(provider.as_str())) {
                Some(entry) if !entry.list("limits").is_empty() => json!({ "limits": entry.at("limits") }),
                _ => Value::Null,
            }
        })
    }
}

impl Plans {
    /// Keeps Copilot's one runtime up while it is wanted. The first start after the update also asks whether the
    /// person used Copilot: its usage was read before, or the default model, a bot or a chat is one of its.
    fn keep_copilot(&self, ws: &Arc<Workspace>) {
        if self.providers.require("copilot").is_err() {
            return;
        }
        let (usage, providers, state) = (self.usage_file.clone(), self.providers.clone(), Arc::downgrade(ws));
        let used_before = move || {
            let recorded = std::fs::read_to_string(&usage).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
            if recorded.is_some_and(|recorded| recorded.has("copilot")) {
                return true;
            }
            let Some(ws) = state.upgrade() else { return false };
            let state = ws.read();
            let copilot = |model: &Value| providers.for_selection(model).id() == "copilot";
            let chosen = |model: &Option<Map>| model.as_ref().is_some_and(|model| copilot(&Value::Object(model.clone())));
            let settings = state.settings();
            (!settings.truthy("modelUnset") && settings.has("model") && copilot(settings.at("model")))
                || state.bots().iter().any(|bot| chosen(&bot.model))
                || state.chats().iter().any(|chat| chosen(&chat.model))
        };
        let me = self.around.plans.clone();
        let changed = move || {
            if let Some(plans) = upgrade(&me) {
                plans.ask_later("copilot");
            }
        };
        self.copilot.keep(changed, used_before);
    }
}

/// The provider that answered a run: what the router picked, else the run's own model's.
fn served_by(run: &Run) -> Option<String> {
    let picked = run.extra.at("router").at("parent").filled("provider");
    picked.or_else(|| run.model.as_ref()?.filled("provider")).map(str::to_owned)
}

impl Feature for Plans {
    fn start(&self, ws: &Arc<Workspace>) {
        // Tokens kept from an earlier start go where the tools read them.
        self.signins.restore();
        self.keep_copilot(ws);
        // A turn used some of its provider's plan: that one is read again, behind the turn.
        let usage = self.usage.clone();
        ws.events.on(move |ws, event| {
            if let Event::Turn { run, .. } = event
                && let Some(provider) = ws.read().run(run).and_then(served_by)
                && let Ok(runtime) = tokio::runtime::Handle::try_current()
            {
                let usage = usage.clone();
                runtime.spawn(async move { usage.turn_ended(&provider).await });
            }
        });
    }

    fn secrets(&self) -> Vec<String> {
        let mut secrets: Vec<String> =
            KEYED_IDS.iter().chain(["claude", "codex", "copilot", "opencode"].iter()).filter_map(|id| self.signins.token(id)).collect();
        secrets.extend(self.keys().into_iter().filter_map(|(_, key)| key.as_str().map(str::to_owned)));
        secrets
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let (signins, updates, providers) = (self.signins.clone(), self.updates.clone(), self.providers.clone());
        self.copilot.close();
        Box::pin(async move {
            signins.close().await;
            updates.stop();
            providers.stop().await;
        })
    }
}
