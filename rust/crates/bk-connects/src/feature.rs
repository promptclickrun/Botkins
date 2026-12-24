//! Puts the apps in the host: the calls of `runtime.mjs` that belong to them (`composio.*`, `mcpCatalog.*`, `market.*` of the version 2
//! marketplace, its hooks and its personalities), and the tool a bot asks the person to connect an app with.
//!
//! Follows the handlers of `runtime.mjs` (`composioHandlers`, `mcpCatalog`, `MarketV2`) and `Workspace.connects`. Phone sign-ins are
//! `bk_mcp::phone::PhoneSignIns`, which `bk-mcp` registers (`link.startMcpSignIn`, `link.finishMcpSignIn`); the recipe marketplace
//! (`market.recipe*`) belongs to its own feature.

use std::sync::Arc;

use bk_base::{Json, Result, Value, js, json};
use bk_core::{BoxFuture, Call, Feature, OWNER, Registry, Sender, Workspace};
use bk_mcp::{
    integrations::Integrations,
    oauth::{Target, TokenRequest},
};
use bk_plugins::{
    feature::{PluginFeature, services::Integrations as SkillKeeper},
    plugin_catalog::PluginCatalog,
    plugins::Plugins,
    skills_catalog::SkillsCatalog,
};

use crate::{
    composio::{self, Apps, Backend, Composio},
    connects::{Connects, Timing},
    market_v2::{MarketHost, MarketV2},
    mcp_catalog::{Added, Installer, McpCatalog, download_himalaya},
};

/// What the marketplace needs of the parts of the host that keep shared skills, bots and profiles. Whoever keeps those puts it in.
pub trait MarketExtras: Send + Sync {
    fn remove_bot_catalog_skill(&self, bot: &str, name: &str) -> Result<()>;
    /// Makes a bot from a template's fields; `active_routines` are the routines that start on.
    fn add_bot(&self, data: &Value, person: &str, active_routines: &[String]) -> Result<String>;
    fn delete_bot(&self, id: &str) -> BoxFuture<Result<()>>;
    /// Whether a browser is paired.
    fn browser_paired(&self) -> bool;
    /// A bot's profile file (empty when it has none).
    fn read_profile(&self, bot: &str, file: &str) -> Result<String>;
}

/// The marketplace on this workspace: the plugins' feature for catalogs, skills, plugins and hooks, and the extras for the rest.
pub struct WorkspaceMarket {
    ws: Arc<Workspace>,
    plugins: Arc<PluginFeature>,
    extras: Arc<dyn MarketExtras>,
}

impl WorkspaceMarket {
    pub fn new(ws: &Arc<Workspace>, plugins: Arc<PluginFeature>, extras: Arc<dyn MarketExtras>) -> Self {
        Self { ws: ws.clone(), plugins, extras }
    }
}

impl MarketHost for WorkspaceMarket {
    fn catalog(&self) -> &PluginCatalog {
        self.plugins.plugins().catalog()
    }

    fn skills(&self) -> &SkillsCatalog {
        self.plugins.skills_catalog()
    }

    fn plugins(&self) -> &Plugins {
        self.plugins.plugins()
    }

    fn bots(&self) -> Vec<Value> {
        self.ws.read().bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect()
    }

    fn shared_listing(&self, name: &str) -> Option<Value> {
        self.ws.get::<dyn SkillKeeper>()?.listing_of(name)
    }

    fn shared_skills(&self) -> Vec<Value> {
        self.ws.get::<dyn SkillKeeper>().map(|keeper| keeper.skills()).unwrap_or_default()
    }

    fn remove_shared_skill(&self, name: &str) -> Result<()> {
        match self.ws.get::<dyn SkillKeeper>() {
            Some(keeper) => keeper.remove_skill(&Value::from(name)).map(|_| ()),
            None => Err(bk_plugins::feature::services::unsupported()),
        }
    }

    fn remove_bot_catalog_skill(&self, bot: &str, name: &str) -> Result<()> {
        self.extras.remove_bot_catalog_skill(bot, name)
    }

    fn hooks(&self) -> Vec<Value> {
        self.plugins.hooks().list()
    }

    fn create_hook(&self, input: &Value, source: &Value) -> Result<Value> {
        self.plugins.hooks().create(input, None, Some(source))
    }

    fn update_hook(&self, id: &str, patch: &Value, source: &Value) -> Result<Value> {
        self.plugins.hooks().update_with_source(id, patch, source)
    }

    fn add_bot(&self, data: &Value, person: &str, active_routines: &[String]) -> Result<String> {
        self.extras.add_bot(data, person, active_routines)
    }

    fn delete_bot(&self, id: &str) -> BoxFuture<Result<()>> {
        self.extras.delete_bot(id)
    }

    fn browser_paired(&self) -> bool {
        self.extras.browser_paired()
    }

    fn read_profile(&self, bot: &str, file: &str) -> Result<String> {
        self.extras.read_profile(bot, file)
    }
}

/// The tool servers and sign-ins that Composio's client asks of the computer.
struct Stored(Arc<Integrations>);

impl Backend for Stored {
    fn servers(&self) -> Vec<Value> {
        self.0.servers()
    }

    fn token(&self, server: &Value, reason: &str) -> BoxFuture<Result<Option<(String, String)>>> {
        let (integrations, server, reason) = (self.0.clone(), server.clone(), reason.to_owned());
        Box::pin(async move {
            let request = TokenRequest { reason: Some(reason), client: integrations.client(&server), rejected_access_token: None };
            let token = integrations.oauth.token(&Target::of(&server), &request).await?;
            Ok(token.map(|token| (token.token_type, token.access_token)))
        })
    }
}

/// How the feature is put in.
pub struct Parts {
    /// The servers, sign-ins and accounts (`bk_mcp`).
    pub integrations: Arc<Integrations>,
    /// Skills, plugins and hooks (`bk_plugins`).
    pub plugins: Arc<PluginFeature>,
    /// What other parts of the host keep for the marketplace.
    pub extras: Arc<dyn MarketExtras>,
    /// Told when a server is added, so that its tools are read (`workspace.mcpApps.refresh`).
    pub added: Added,
    /// Puts Himalaya on this computer when mail is added and it isn't there (`download_himalaya()` unless a test sets it).
    pub installer: Option<Installer>,
}

/// What the feature keeps.
pub struct ConnectsFeature {
    pub composio: Composio,
    pub connects: Connects,
    pub catalog: McpCatalog,
    pub market: MarketV2,
}

impl Feature for ConnectsFeature {
    /// Open sign-ins have no reason to go on once the host stops.
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.connects.close();
        Box::pin(async {})
    }
}

/// Who a call is for: the caller, and for the computer's own window and command line, the person named at `place`.
fn person_of(call: &Call, place: usize) -> String {
    let named = if call.caller.is_local() { call.args.text(place).filter(|person| !person.is_empty()) } else { None };
    named.unwrap_or(&call.caller.person).to_owned()
}

fn nothing() -> Result<Value> {
    Ok(Value::Null)
}

/// Puts the feature in the host. Call it inside the tokio runtime the host runs on.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, parts: Parts) -> Result<Arc<ConnectsFeature>> {
    let Parts { integrations, plugins, extras, added, installer } = parts;
    let composio = Composio::new(Arc::new(Stored(integrations.clone())), Some(ws.dir()), ws.version(), composio::Options::default())?;
    let servers = integrations.clone();
    let connects =
        Connects::new(ws, Arc::new(composio.clone()) as Arc<dyn Apps>, Arc::new(move |state, person| servers.servers_in(state, person)), Timing::default());
    let catalog = McpCatalog::new(integrations, ws.dir(), installer.unwrap_or_else(download_himalaya));
    let market = MarketV2::new(Arc::new(WorkspaceMarket::new(ws, plugins, extras)));
    let feature = Arc::new(ConnectsFeature { composio, connects, catalog, market });
    ws.services.put::<Composio>(Arc::new(feature.composio.clone()));
    ws.services.put::<Connects>(Arc::new(feature.connects.clone()));
    ws.add_feature(feature.clone());
    registry.tools(Arc::new(feature.connects.clone()));
    // Whether the bot has the person's Composio account: the engine has the words for it.
    let cards = feature.connects.clone();
    registry.says("composio", move |prompting| {
        let offered = cards.server_in(prompting.state, &prompting.bot.id, prompting.chat, &Sender::default(), None);
        offered.map(|server| js::string(server.at("name"))).unwrap_or_default()
    });
    let cards = feature.connects.clone();
    registry.adds("dismissals", move |sending| cards.dismissals(sending.bot, &sending.turn.chat_id));
    register_composio(&feature, registry);
    register_catalog(&feature, registry, added);
    register_market(&feature, registry);
    Ok(feature)
}

fn register_composio(feature: &Arc<ConnectsFeature>, registry: &mut Registry) {
    let me = feature.clone();
    registry.call("composio.catalog", move |call| {
        let me = me.clone();
        async move { me.composio.catalog(call.args.at(0).at("fresh") == &Value::Bool(true)).await }
    });
    let me = feature.clone();
    registry.call("composio.connected", move |_| {
        let me = me.clone();
        async move { Ok(me.composio.connected(None).await?.map_or(Value::Null, |slugs| json!(slugs))) }
    });
    let me = feature.clone();
    registry.call("composio.accounts", move |call| {
        let me = me.clone();
        async move { me.composio.accounts(call.args.at(0), None).await }
    });
    let me = feature.clone();
    registry.call("composio.connect", move |call| {
        let me = me.clone();
        async move { Ok(me.composio.connect(&js::string(call.args.at(0)), None).await?.to_value()) }
    });
    let me = feature.clone();
    registry.call("composio.removeAccount", move |call| {
        let me = me.clone();
        async move {
            me.composio.remove_account(&js::string(call.args.at(0)), &js::string(call.args.at(1)), None).await?;
            nothing()
        }
    });
    let me = feature.clone();
    registry.call("composio.cardOpen", move |call| {
        let me = me.clone();
        async move { me.connects.open(call.args.at(0), call.args.at(1)).await }
    });
    let me = feature.clone();
    registry.call("composio.cardCheck", move |call| {
        let me = me.clone();
        async move { me.connects.check(call.args.at(0), call.args.at(1)).await }
    });
    let me = feature.clone();
    registry.answer("composio.cardDismiss", move |call| me.connects.dismiss(call.args.at(0), call.args.at(1)));
}

fn register_catalog(feature: &Arc<ConnectsFeature>, registry: &mut Registry, added: Added) {
    let me = feature.clone();
    registry.answer("mcpCatalog.list", move |call| Ok(me.catalog.list(&person_of(call, 0))));
    let me = feature.clone();
    let told = added.clone();
    registry.answer("mcpCatalog.add", move |call| {
        // A missing second argument is `{}` (a default of the JavaScript function); a null one is an invalid option.
        let options = call.args.0.get(1).cloned().unwrap_or_else(|| json!({}));
        let done = me.catalog.add(call.args.at(0), &options, &person_of(call, 2))?;
        told(&done);
        Ok(done)
    });
    let me = feature.clone();
    registry.call("mcpCatalog.addMail", move |call| {
        let (me, told) = (me.clone(), added.clone());
        async move {
            let shared = call.args.at(2).yes("shared");
            let done = me.catalog.add_mail(call.args.at(0), call.args.at(1), &person_of(&call, 3), shared).await?;
            told(&done);
            Ok(done)
        }
    });
    let me = feature.clone();
    registry.answer("mcpCatalog.removeAccount", move |call| me.catalog.remove_account(call.args.text(0).unwrap_or_default(), &person_of(call, 1)));
}

fn register_market(feature: &Arc<ConnectsFeature>, registry: &mut Registry) {
    macro_rules! market {
        ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
            let $me = feature.clone();
            registry.call($name, move |$call| {
                let $me = $me.clone();
                async move { $body }
            });
        }};
    }
    market!("market.catalog", |me, _call| me.market.list().await);
    market!("market.skillImage", |me, call| me.market.image(call.args.at(0)).await);
    market!("market.skillPreview", |me, call| me.market.skill_preview(call.args.at(0)).await);
    market!("market.skillInstall", |me, call| me.market.skill_install(call.args.at(0), call.args.at(1)).await);
    market!("market.packPreview", |me, call| me.market.pack_preview(call.args.at(0)).await);
    market!("market.packInstall", |me, call| me.market.pack_install(call.args.at(0), call.args.at(1)).await);
    market!("market.templatePreview", |me, call| me.market.template_preview(call.args.at(0)).await);
    // The window and the link name no person here: a template's bot is the owner's.
    market!("market.templateInstall", |me, call| me.market.template_install(call.args.at(0), call.args.at(1), OWNER).await);
    market!("market.personalityList", |me, _call| me.market.personality_list().await);
    market!("market.hookPreview", |me, call| me.market.hook_preview(call.args.at(0)).await);
    market!("market.personalityPreview", |me, call| me.market.personality_preview(call.args.at(0), call.args.at(1)).await);
    let me = feature.clone();
    registry.answer("market.hookInstall", move |call| me.market.hook_install(call.args.at(0), call.args.at(1)));
}
