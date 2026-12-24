//! Skills, plugins, their marketplaces, standalone hooks and script commands as a feature of the workspace (`bk-core`).
//!
//! [`install`] puts them in the host: the calls they answer (`runtime.mjs`), the fields they show (`Workspace.snapshot`), the tools they give a bot
//! (`plugin-tools.mjs`, `hook-tools.mjs`, `scriptCommandTools`), and the traits of `bk_core::features` and `bk_teamwork::port` that the rest of the host asks
//! of them. What the JavaScript reached through `ws.integrations`, `ws.mcpApps`, `ws.vault` and the like is asked of the workspace's own features, or of
//! the small traits of [`services`], which whoever keeps those parts puts in `ws.services`.

mod calls;
mod host;
pub mod services;
mod tools;
mod turns;

pub use turns::TurnPlugins;

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json};
use bk_core::{BoxFuture, Feature, Registry, Workspace};
use bk_state::{Bot, State};
use tokio::time::Instant;

use self::{
    host::WorkspaceHost,
    services::{Extras, Integrations, NoExtras, unsupported},
    tools::{HookToolSource, PluginTools, ScriptTools},
};
use crate::{
    hooks::{Hooks, ShellProcess},
    plugin_catalog::Templates,
    plugin_sources::{Fetch, HttpFetch, Reply},
    plugins::{Credentials, PluginCall, Plugins},
    skill_import::SkillFolders,
    skills_catalog::{Answer, HttpSkillsFetch, SkillIntegrations, SkillsCatalog, SkillsFetch},
};

/// How often the marketplaces are read again in the background, once the host runs.
const WARM_EVERY: Duration = Duration::from_secs(60 * 60);
/// How long after the start they are read the first time.
const WARM_AFTER: Duration = Duration::from_secs(2);

/// What every part of the feature shares.
pub struct Core {
    ws: Weak<Workspace>,
    plugins: Plugins,
    hooks: Hooks,
    catalog: SkillsCatalog,
}

impl Core {
    pub(crate) fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    pub(crate) fn extras(&self) -> Arc<dyn Extras> {
        self.workspace().and_then(|ws| ws.get::<dyn Extras>()).unwrap_or_else(|| Arc::new(NoExtras))
    }

    pub(crate) fn credentials(&self) -> Arc<dyn Credentials> {
        self.workspace().and_then(|ws| ws.get::<dyn Credentials>()).unwrap_or_else(|| Arc::new(Unchecked))
    }
}

/// The calls that take settings or a choice of who may ask, when nobody checks them: the arguments go on as they are.
struct Unchecked;

#[async_trait]
impl Credentials for Unchecked {
    async fn plugin_args(&self, _method: &str, args: Vec<Value>) -> Result<PluginCall> {
        Ok(PluginCall { args, verify: None })
    }
}

/// The skills, plugins, hooks and script commands of a workspace.
pub struct PluginFeature {
    core: Arc<Core>,
}

impl PluginFeature {
    /// The installed plugins.
    pub fn plugins(&self) -> &Plugins {
        &self.core.plugins
    }

    /// The person's own hooks.
    pub fn hooks(&self) -> &Hooks {
        &self.core.hooks
    }

    /// The catalog of skills on the internet.
    pub fn skills_catalog(&self) -> &SkillsCatalog {
        &self.core.catalog
    }

    /// The hooks that the message with this token came from (`send`'s `hookChain` option): they don't run in the turn it starts.
    pub fn chain_of(&self, token: &str) -> Option<Vec<String>> {
        self.core.hooks.chain_of(token)
    }

    /// The script command a message asks for or sets up (`scriptCommandIn`): the one it is (`/name words`), or the one a schedule would run
    /// (`/every 1m /name words`, `/after 5m /name`), as `{ name, args, via? }`. A program that sends such a message needs the person's yes.
    pub fn script_command_in(&self, prompt: &str) -> Option<Value> {
        turns::script_command_in(&self.core, prompt)
    }

    /// The generation of plugins and hooks: it changes when what a session opened with does.
    pub fn revision(&self) -> String {
        turns::revision(&self.core)
    }
}

/// The workspace's bots as `{ bots: [...] }`: what the install checks read of the state.
pub(crate) fn bots_value(ws: &Workspace) -> Value {
    let state = ws.read();
    bots_in(&state)
}

pub(crate) fn bots_in(state: &State) -> Value {
    json!({"bots": state.bots().iter().filter_map(|bot: &Bot| serde_json::to_value(bot).ok()).collect::<Vec<Value>>()})
}

impl Feature for PluginFeature {
    fn bot_goes(&self, _ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        let ids = state.bots().iter().map(|bot| bot.id.clone()).collect();
        self.core.plugins.forget_bot_among(bot, ids);
    }

    /// Reads the marketplaces in the background, soon after the start and every hour, so that opening the Marketplace is instant.
    fn start(&self, ws: &Arc<Workspace>) {
        let (core, ws) = (self.core.clone(), ws.clone());
        tokio::spawn(async move {
            let closing = ws.closing().clone();
            let mut next = Instant::now() + WARM_AFTER;
            loop {
                tokio::select! {
                    () = closing.cancelled() => return,
                    () = tokio::time::sleep_until(next) => {}
                }
                let _ = core.plugins.catalog().warm().await;
                next = Instant::now() + WARM_EVERY;
            }
        });
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let plugins = self.core.plugins.clone();
        Box::pin(async move { plugins.settled().await })
    }
}

/// Puts the feature in the host: the traits that others ask of it, the calls, the fields and the tools. Call it once, inside the tokio runtime that
/// the host runs on, before the host starts. It refuses when `plugins.json` or `hooks.json` can't be read.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Result<Arc<PluginFeature>> {
    let host = WorkspaceHost::new(ws);
    let plugins = Plugins::new(host.clone(), Arc::new(Late(Arc::downgrade(ws))), Arc::new(Late(Arc::downgrade(ws))))?;
    host.belongs_to(plugins.clone());
    let hooks = Hooks::open(host, Arc::new(ShellProcess))?;
    let catalog = SkillsCatalog::new(Arc::new(Shelf(Arc::downgrade(ws))), Arc::new(Late(Arc::downgrade(ws))));
    let core = Arc::new(Core { ws: Arc::downgrade(ws), plugins, hooks, catalog });
    let feature = Arc::new(PluginFeature { core: core.clone() });
    ws.put_plugins(feature.clone());
    ws.put_skills(feature.clone());
    ws.put_scripts(feature.clone());
    ws.add_feature(feature.clone());
    ws.services.put::<PluginFeature>(feature.clone());
    registry.tools(Arc::new(PluginTools(core.clone())));
    registry.tools(Arc::new(ScriptTools(core.clone())));
    registry.tools(Arc::new(HookToolSource(core.clone())));
    calls::register(&core, registry);
    Ok(feature)
}

/// A thing that is asked of the workspace's services when it is needed, because whoever keeps it may be put in after this feature is.
struct Late(Weak<Workspace>);

impl Late {
    fn service<T: ?Sized + Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        self.0.upgrade().and_then(|ws| ws.get::<T>())
    }
}

/// The program's own way to read an address, made when the first is read.
fn http<T>(cell: &OnceLock<Result<Arc<T>>>, make: impl FnOnce() -> Result<T>) -> Result<Arc<T>> {
    cell.get_or_init(|| make().map(Arc::new)).clone()
}

#[async_trait]
impl Fetch for Late {
    async fn get(&self, url: &str, accept_json: bool, etag: Option<&str>, limit: u64) -> Result<Reply> {
        static OWN: OnceLock<Result<Arc<HttpFetch>>> = OnceLock::new();
        match self.service::<dyn Fetch>() {
            Some(fetch) => fetch.get(url, accept_json, etag, limit).await,
            None => http(&OWN, HttpFetch::new)?.get(url, accept_json, etag, limit).await,
        }
    }
}

#[async_trait]
impl SkillsFetch for Late {
    async fn get(&self, url: &str, accept: &str, max: usize, deadline: Instant) -> Result<Answer> {
        static OWN: OnceLock<Result<Arc<HttpSkillsFetch>>> = OnceLock::new();
        match self.service::<dyn SkillsFetch>() {
            Some(fetch) => fetch.get(url, accept, max, deadline).await,
            None => http(&OWN, HttpSkillsFetch::new)?.get(url, accept, max, deadline).await,
        }
    }
}

impl Templates for Late {
    fn parse_file(&self, text: &str, versions: &[i64]) -> Result<Value> {
        self.service::<dyn Templates>().ok_or_else(unsupported)?.parse_file(text, versions)
    }

    fn fields(&self, data: &Value) -> Result<Value> {
        self.service::<dyn Templates>().ok_or_else(unsupported)?.fields(data)
    }
}

/// What keeps the skills, as the skills catalog asks for it: the integrations of the workspace, asked at each call.
struct Shelf(Weak<Workspace>);

impl Shelf {
    fn workspace(&self) -> Result<Arc<Workspace>> {
        self.0.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    fn integrations(&self) -> Result<Arc<dyn Integrations>> {
        self.workspace()?.get::<dyn Integrations>().ok_or_else(unsupported)
    }
}

impl SkillFolders for Shelf {
    fn import_skill_folders(
        &self,
        folders: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &std::collections::HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        self.integrations()?.import_skill_folders(folders, replace, enable, standalone, bots)
    }
}

impl SkillIntegrations for Shelf {
    fn state(&self) -> Value {
        self.0.upgrade().map_or_else(|| json!({"bots": []}), |ws| bots_value(&ws))
    }

    fn listing_of(&self, name: &str) -> Option<Value> {
        self.integrations().ok()?.listing_of(name)
    }

    fn remember_listing(&self, name: &str, meta: &Value) {
        if let Ok(integrations) = self.integrations() {
            integrations.remember_listing(name, meta);
        }
    }

    fn skill_names(&self) -> Vec<String> {
        self.integrations().map(|integrations| integrations.skill_names()).unwrap_or_default()
    }

    fn check_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], meta: &Value) -> Result<()> {
        self.integrations()?.check_bot_catalog_skill(bot_id, files, meta)
    }

    fn install_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], executable: &std::collections::HashSet<String>, meta: &Value) -> Result<()> {
        self.integrations()?.install_bot_catalog_skill(bot_id, files, executable, meta)
    }

    fn changed(&self) {
        if let Ok(integrations) = self.integrations() {
            integrations.changed();
        }
    }
}
