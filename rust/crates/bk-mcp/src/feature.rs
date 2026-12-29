//! Puts the MCP servers in the host: the calls of `runtime.mjs` that belong to them, what the apps are shown, the tools
//! of the servers Botkins runs, and the [`Servers`] a turn asks.
//!
//! Follows `workspace.mjs` (`openSession`'s MCP part, `warmUp`, `releaseServerSessions`) and `runtime.mjs`'s handlers.
//! `setBackgroundSync` and `setSourceRecordTypes` are registered by `bk-tools`, which writes the same server fields.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::operations::Pending;
use bk_core::{Answer, BoxFuture, Feature, PluginSession, Prepared, Registry, Servers, ServersReady, Tool, Turn, Use, Workspace};
use bk_secure::himalaya::{allows_of, himalaya_send_kind, is_himalaya_server};
use bk_tools::{
    background::{allow_background_server, find_composio_server, is_composio_server, is_mcp_server_allowed_in_background},
    mcp_catalog::proxy_name,
};
use parking_lot::Mutex;

use crate::{
    credentials::{Credentials, WorkspaceCredentials},
    hooks::{Asked, Hooks, Permissive},
    hub::{Commit, Hub, Prepare, Server, Setup, describe, model_may, trusted_composio},
    integrations::{Integrations, Linked, SignInOptions},
    names::{CallError, Fault, safe_to_repeat},
    oauth::{self, McpOAuth, Opener},
    phone::{CODE_WAIT, Owner, PhoneSignIns, SignIns},
    sends, show_view,
    tasks::McpTasks,
    upstream::{Alive, Upstream},
};

/// How the feature is put in.
pub struct Options {
    pub hooks: Arc<dyn Hooks>,
    /// The vault, as this crate asks of it. The workspace's own when none.
    pub credentials: Option<Arc<dyn Credentials>>,
    /// The port the sign-in listener's address is on.
    pub oauth_port: Option<u16>,
    /// Told when what a warm session holds is out of date (menus are built per session).
    pub changed: Arc<dyn Fn() + Send + Sync>,
    /// Told when open sessions of the harnesses must reconnect (a sign-in changed).
    pub release_sessions: Arc<dyn Fn() + Send + Sync>,
    /// Opens a secret an earlier version encrypted with the keychain.
    pub unseal: Option<crate::integrations::Unseal>,
}

impl Default for Options {
    fn default() -> Self {
        Self { hooks: Arc::new(Permissive), credentials: None, oauth_port: None, changed: Arc::new(|| {}), release_sessions: Arc::new(|| {}), unseal: None }
    }
}

/// What the host keeps for MCP servers.
pub struct McpFeature {
    pub hub: Arc<Hub>,
    pub integrations: Arc<Integrations>,
    pub phone: Arc<PhoneSignIns>,
    /// The calls servers took on and finish later.
    pub tasks: Arc<McpTasks>,
    hooks: Arc<dyn Hooks>,
    release: Arc<dyn Fn() + Send + Sync>,
    families: Mutex<HashMap<String, &'static str>>,
    me: std::sync::Weak<McpFeature>,
}

struct Told {
    changed: Arc<dyn Fn() + Send + Sync>,
    release: Arc<dyn Fn() + Send + Sync>,
    hub: Arc<Hub>,
}

impl Linked for Told {
    fn changed(&self) {
        (self.changed)();
        Linked::changed(&*self.hub);
    }

    fn release_sessions(&self) {
        self.hub.auth_changed(None);
        (self.release)();
    }

    fn forget(&self, server: &Value) {
        Linked::forget(&*self.hub, server);
    }
}

/// Opens the sign-in page for the person. Discovery has already held it to a secure address, or one on this computer.
fn opener(ws: &Arc<Workspace>) -> Opener {
    let ws = ws.clone();
    Arc::new(move |url: String, _info| {
        let ws = ws.clone();
        Box::pin(async move { ws.host.open_external(&url).await })
    })
}

/// Puts the feature in the host with the permissive hooks.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<McpFeature> {
    install_with(ws, registry, Options::default())
}

/// Puts the feature in the host.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<McpFeature> {
    let Options { hooks, credentials, oauth_port, changed, release_sessions, unseal } = options;
    let credentials: Arc<dyn Credentials> = credentials.unwrap_or_else(|| Arc::new(WorkspaceCredentials(ws.clone())));
    let mut setup = oauth::Setup::new(credentials.clone(), opener(ws));
    if let Some(port) = oauth_port {
        setup.port = port;
    }
    let tell = ws.clone();
    setup.changed = Arc::new(move || tell.mark("mcpServers"));
    let oauth = Arc::new(McpOAuth::new(setup));
    let integrations = Integrations::new(ws.clone(), credentials, hooks.clone(), oauth);
    if let Some(unseal) = unseal {
        integrations.unseal_with(unseal);
    }
    let hub = Hub::new(Setup::new(ws.clone(), integrations.clone(), hooks.clone()));
    integrations.link(Arc::new(Told { changed, release: release_sessions.clone(), hub: hub.clone() }));
    let owner_integrations = integrations.clone();
    let owner_hooks = hooks.clone();
    let owner: Owner = Arc::new(move |id: &str| -> Option<Arc<dyn SignIns>> {
        if id.starts_with("plugin-") { owner_hooks.plugin_sign_ins() } else { Some(Arc::new(StoredSignIns(owner_integrations.clone()))) }
    });
    let me = Arc::new_cyclic(|me| McpFeature {
        tasks: McpTasks::new(hub.clone()),
        hub,
        integrations,
        phone: PhoneSignIns::new(owner),
        hooks,
        release: release_sessions,
        families: Mutex::new(HashMap::new()),
        me: me.clone(),
    });
    let _ = me.hub.tasks.set(Arc::downgrade(&me.tasks));
    ws.add_feature(me.clone());
    ws.put_servers(me.clone());
    ws.services.put::<dyn bk_tools::services::McpApps>(me.clone());
    me.register(registry);
    me
}

/// Signs the person's stored servers in.
struct StoredSignIns(Arc<Integrations>);

impl SignIns for StoredSignIns {
    fn sign_in(&self, id: &str, how: SignInOptions) -> BoxFuture<Result<Value>> {
        let (integrations, id) = (self.0.clone(), id.to_owned());
        Box::pin(async move { integrations.sign_in(&id, how).await })
    }

    fn answer(&self, id: &str, address: &str) -> Result<()> {
        self.0.answer_sign_in(id, address)
    }

    fn cancel(&self, id: &str) {
        let _ = self.0.cancel_sign_in(id);
    }

    fn open_name(&self, id: &str) -> Option<String> {
        self.0.signing_in_name(id)
    }

    fn sign_out(&self, id: &str) -> BoxFuture<Result<()>> {
        let (integrations, id) = (self.0.clone(), id.to_owned());
        Box::pin(async move { integrations.sign_out(&id).await })
    }
}

fn wallet_managed(id: &str) -> bool {
    id == "wallet-profile" || id == "shop-wallet-session" || id.starts_with("shop-receipt-")
}

fn nothing() -> Result<Value> {
    Ok(Value::Null)
}

fn fault(error: Fault) -> Error {
    Error::new(error.to_string())
}

/// The turn's own facts for the checks, taken once.
#[derive(Clone)]
struct Context {
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    bot: String,
    background: bool,
    person: String,
}

/// The live list, connection and arguments that a person authorizes. A later list of the same
/// server, even one with a tool of the same name, does not inherit this permission.
struct Verified {
    feature: Arc<McpFeature>,
    ctx: Context,
    server: Server,
    name: String,
    found: Value,
    args: Value,
    upstream: Arc<Upstream>,
    live: Arc<Vec<Value>>,
    commit: Commit,
    alive: Alive,
    instruction: bk_core::Instruction,
    /// What was approved by its recipients, when this call sends mail.
    sends: Option<Arc<sends::Decided>>,
    /// What the model said of showing the tool's view.
    show: Option<bool>,
}

impl Verified {
    fn writes(&self) -> bool {
        !safe_to_repeat(&self.found) || sends::contains_email(&self.name, &self.args)
    }

    /// Composio as the person set it up: the only connection a standing approval of recipients is good for.
    fn trusted_composio(&self) -> bool {
        self.server.direct.is_none() && trusted_composio(&self.feature.integrations.servers(), &self.server.id)
    }

    fn composio(&self) -> bool {
        self.feature.hub.identity(&self.server).id == "composio"
            || is_composio_server(&self.server.row, &self.feature.integrations.servers())
            || proxy_name(&self.server.name, &self.name).to_lowercase().starts_with("composio__")
    }

    /// A managed Mail send, which is a change whatever the tool says of itself.
    fn mails(&self) -> bool {
        is_himalaya_server(&self.server.row) && himalaya_send_kind(&self.found, &self.args) == "message"
    }

    async fn approve_sends(&self) -> Result<Option<sends::Decided>> {
        let call = sends::Call {
            ws: &self.ctx.ws,
            turn: &self.ctx.turn,
            hub: &self.feature.hub,
            server: &self.server,
            name: &self.name,
            found: &self.found,
            args: &self.args,
            live: &self.live,
            background: self.ctx.background,
            connected: self.upstream.mail_account.get().map(String::as_str),
            trusted_composio: self.trusted_composio(),
            preview,
        };
        call.approve().await
    }

    fn request(&self) -> Value {
        let label = format!("{} / {}", self.server.name, self.name);
        json!({
            "kind":"mcp", "toolName":self.name, "title":format!("Use {label}?"), "label":label, "preview":preview(&self.args),
            "remember":[format!("MCP tool {}/{}", self.server.name,self.name),self.server.name,self.name], "readOnly":false
        })
    }

    fn validate(&self) -> Result<()> {
        (self.alive)().map_err(fault)?;
        let ctx = &self.ctx;
        let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
        let hooks = &self.feature.hooks;
        if let Some(why) = hooks.refuses(&ctx.ws, &ctx.turn).or_else(|| hooks.check_arguments(&asked, &self.server.row, &self.found, &self.args)) {
            return Err(Error::new(why));
        }
        if !self.commit.ok(true) || !self.feature.hub.is_current(&self.server, &self.upstream, &self.live) {
            return Err(Error::new(format!("{} changed while you were asked, so {} wasn't run. Try it again.", self.server.name, self.name)));
        }
        Ok(())
    }

    fn prepare(self) -> Result<Prepared> {
        let identity = self.feature.hub.identity(&self.server);
        if !self.writes() || identity.id == "composio" || self.trusted_composio() || self.ctx.background {
            return Err(Error::new("This tool changed. Request it separately."));
        }
        let request = self.request();
        let planned = Mutex::new(Some(self.plan_changes()?));
        let call = Arc::new(self);
        let check = call.clone();
        Ok(Prepared {
            permission: true,
            request,
            binding: Some(Value::from(identity.key)),
            validate: Some(Arc::new(move || check.validate())),
            finish: Arc::new(move |decision| {
                let call = call.clone();
                let pending = planned.lock().take();
                Box::pin(async move {
                    let changes = pending.ok_or_else(|| Error::coded("CHECK_EFFECT", "This decision has already been used."))?;
                    call.finish(decision, changes).await
                })
            }),
        })
    }

    /// No generic "next URL" loop. Only send a calendar token back through
    /// the identical, live, verified operation. Hub owns transport retry.
    async fn calendar(&self, mut page: Value, mut pages: crate::calendar::Pages) -> Result<Answer> {
        let Self { feature, ctx, server, found, alive, commit, .. } = self;
        let gate = bk_core::Instruction::active().unwrap_or_else(|| ctx.turn.instructions().snapshot());
        let mut gap = None;
        while let Some(next) = pages.append(&page) {
            gate.admit(gate.revision()).await?;
            alive().map_err(fault)?;
            let (upstream, live) = feature.hub.verified_list(server, &self.name, alive, commit).await.map_err(fault)?;
            let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
            if !commit.ok(true)
                || !Arc::ptr_eq(&upstream, &self.upstream)
                || !live.iter().any(|t| t == found)
                || feature.hooks.refuses(&ctx.ws, &ctx.turn).is_some()
                || feature.hooks.check_arguments(&asked, &server.row, found, &next).is_some()
            {
                return Err(Error::coded("ACCESS_CHANGED", "The calendar connection changed. Check access before continuing."));
            }
            gate.admit(gate.revision()).await?;
            let result = feature.hub.call(server, found, &next, Some(&ctx.turn.run_id), alive, commit, None).await;
            alive().map_err(fault)?;
            let result = match result {
                Ok(result) => result,
                Err(Fault::Call(e)) if e.code == "mcp_timeout" || e.code == "mcp_unreachable" => {
                    gap = Some("The calendar didn’t return the remaining events.");
                    break;
                }
                Err(Fault::Call(e)) if e.code == "mcp_auth" => return Err(Error::coded("ACCESS_CHANGED", "Sign in again to check this calendar.")),
                Err(e) => return Err(fault(e)),
            };
            let result = feature.hooks.narrowed(&asked, &server.row, found, result);
            let done = crate::hooks::Completed { asked, server, upstream: &self.upstream, tool: found, args: &next, result: &result, alive };
            if let Some(told) = feature.hooks.answered(done).await {
                return Ok(Answer::Text(told));
            }
            let Some(data) = crate::calendar::data(&result) else {
                gap = Some("The calendar didn’t confirm its last page.");
                break;
            };
            page = data;
        }
        gate.admit(gate.revision()).await?;
        alive().map_err(fault)?;
        if !commit.ok(true) {
            return Err(Error::coded("ACCESS_CHANGED", "The calendar connection changed."));
        }
        Ok(Answer::Json(pages.result(gap)))
    }

    /// Always reserve a write, even on a task-capable connection. The
    /// server may return an ordinary result and discard its task entry.
    /// Match managed mail on the same effective arguments the owner sees.
    fn plan_changes(&self) -> Result<Vec<Pending>> {
        if self.mails() {
            let review = sends::mail_review(&self.server, &self.args)?;
            return self.changes(&review.args);
        }
        if self.writes() { self.changes(&self.args) } else { Ok(Vec::new()) }
    }

    fn changes(&self, args: &Value) -> Result<Vec<Pending>> {
        use bk_core::operations::{Definition, Kind};
        let ctx = &self.ctx;
        let authority = format!("{}\0{}\0{}", ctx.turn.chat_id, ctx.bot, ctx.person);
        let rules = ctx.turn.instructions();
        let mut changes = Vec::new();
        for (operation, input) in sends::changes(&self.name, args) {
            let key = format!("mcp\0{}\0{}", self.server.id, operation);
            let def = Definition::new(&key, self.found.at("inputSchema"), Kind::Once);
            let pending = rules.operations.begin(&def, self.instruction.revision(), None, &authority, input)?;
            pending.before_approval(&ctx.ws, &ctx.turn)?;
            changes.push(pending);
        }
        Ok(changes)
    }

    async fn finish(&self, decision: Value, mut changes: Vec<Pending>) -> Result<Answer> {
        if self.writes() || self.mails() {
            if !decision.yes("allow") {
                return Err(Error::new(format!("The person didn't allow {} / {}.", self.server.name, self.name)));
            }
            self.validate()?;
        }
        let Self { feature, ctx, server, found, args, alive, commit, sends, .. } = self;
        // What was approved is asked again right before it goes: a mode or an approval can be taken back meanwhile.
        let alive: Alive = match sends {
            Some(sends) => {
                let (alive, sends, ctx, server) = (alive.clone(), sends.clone(), ctx.clone(), server.clone());
                Arc::new(move || {
                    alive()?;
                    sends.stands(&ctx.ws, &ctx.turn, &server).map_err(Fault::Plain)
                })
            }
            None => alive.clone(),
        };
        let alive = &alive;
        let args = sends.as_ref().and_then(|sends| sends.args.as_ref()).unwrap_or(args);
        let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
        // Never a scoped read, unattended work, or a call whose result its caller needs now.
        let tracking = if ctx.background || self.composio() || self.trusted_composio() || feature.hooks.collecting(&ctx.turn) {
            None
        } else {
            feature.tasks.tracking(&ctx.turn, &ctx.bot, server, found, args)
        };
        let call = feature.hub.call(server, found, args, Some(&ctx.turn.run_id), alive, commit, tracking.as_ref());
        let result = if self.writes() || self.mails() {
            for pending in &mut changes {
                pending.reserve(&ctx.ws, &ctx.turn).await?;
            }
            self.validate()?;
            crate::dispatch::run(self.instruction.clone(), changes, tracking.as_deref(), call).await
        } else {
            call.await
        }
        .map_err(fault)?;
        alive().map_err(fault)?;
        if tracking.as_ref().is_some_and(|tracking| tracking.detached()) {
            return Ok(Answer::Text(crate::names::result_text(&result)));
        }
        let result = feature.hooks.narrowed(&asked, &server.row, found, result);
        let done = crate::hooks::Completed { asked, server, upstream: &self.upstream, tool: found, args, result: &result, alive };
        if let Some(told) = feature.hooks.answered(done).await {
            return Ok(Answer::Text(told));
        }
        let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
        let text = crate::names::result_text(&result);
        // Nothing a mail server says may carry a saved credential back.
        if self.mails() {
            let text = feature.hub.scrub_for(Some(server))(&text);
            return match (result.yes("isError"), text.is_empty()) {
                (true, true) => Err(Error::new("Himalaya Mail could not send the message.")),
                (true, false) => Err(Error::new(text)),
                (false, true) => Ok(Answer::Text("Sent.".to_owned())),
                (false, false) => Ok(Answer::Text(text)),
            };
        }
        if result.yes("isError") {
            return Err(Error::new(if text.is_empty() { "The tool failed.".to_owned() } else { text }));
        }
        if feature.hooks.collecting(&ctx.turn) {
            return Ok(Answer::Whole(result));
        }
        if bk_base::experiments::enabled("calendar-pages")
            && !ctx.background
            && !self.composio()
            && !self.mails()
            && crate::hub::view_of(found).is_none()
            && crate::calendar::supports(found, args)
            && let Some(page) = crate::calendar::data(&result)
            && let Some(pages) = crate::calendar::Pages::new(args, &page)
        {
            return self.calendar(page, pages).await;
        }
        if let Some(uri) = crate::hub::view_of(found) {
            feature
                .hooks
                .view(crate::hooks::Completed { asked, server, upstream: &self.upstream, tool: found, args, result: &result, alive }, &uri, self.show)
                .await;
            alive().map_err(fault)?;
        }
        Ok(Answer::Text(if text.is_empty() { "Done.".to_owned() } else { text }))
    }
}

impl bk_tools::services::McpApps for McpFeature {
    fn known_tools(&self, catalog_id: &str) -> Option<Vec<Value>> {
        if catalog_id.is_empty() { None } else { self.hub.catalog.tools_for(catalog_id) }
    }

    fn search_status(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str) -> Vec<Value> {
        if !self.hooks.allows_mcp(ws, turn) {
            return Vec::new();
        }
        self.hub.search_status(bot, &self.hooks.account_person(ws, turn), true)
    }
}

impl McpFeature {
    fn family(&self, family: &str) -> &'static str {
        // A family name is a server's own: one string for each server there has been, kept for the run.
        self.families.lock().entry(family.to_owned()).or_insert_with(|| Box::leak(family.to_owned().into_boxed_str()))
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        macro_rules! answer {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.answer($name, move |$call| $body);
            }};
        }
        macro_rules! call {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.call($name, move |$call| {
                    let $me = $me.clone();
                    async move { $body }
                });
            }};
        }

        // A server added or edited in Settings has its tool list read now, in the background. `person` is the calling
        // member (the link passes it at the second place): what they add is their own account.
        answer!("saveMcpServer", |me, call| {
            let data = call.args.at(0);
            if data.text("id").is_none_or(str::is_empty) {
                me.integrations.install_bots(data.at("bots"))?;
            }
            let by = call.caller.member().or_else(|| call.args.text(1)).filter(|by| !by.is_empty()).unwrap_or(bk_core::OWNER).to_owned();
            let id = me.integrations.save_server(data, &by, None)?;
            me.hub.refresh(&Server::stored(&me.integrations.server(&id)?));
            Ok(Value::from(id))
        });
        answer!("setMcpServerEnabled", |me, call| {
            let id = call.args.text(0).unwrap_or_default();
            me.integrations.set_server_enabled(id, call.args.at(1))?;
            let server = Server::stored(&me.integrations.server(id)?);
            if call.args.at(1) == &json!(true) && !me.hub.catalog.has(&me.hub.identity(&server).id) {
                me.hub.refresh(&server);
            }
            nothing()
        });
        answer!("removeMcpServer", |me, call| {
            me.integrations.remove_server(call.args.text(0).unwrap_or_default())?;
            nothing()
        });
        call!("testMcpServer", |me, call| me.test_server(call.args.text(0).unwrap_or_default()).await);
        call!("signInMcpServer", |me, call| {
            let id = call.args.text(0).unwrap_or_default().to_owned();
            if id.starts_with("plugin-") {
                let Some(plugins) = me.hooks.plugin_sign_ins() else { return Err(oauth_missing()) };
                return plugins.sign_in(&id, SignInOptions::default()).await;
            }
            me.integrations.sign_in(&id, SignInOptions::default()).await
        });
        answer!("cancelMcpSignIn", |me, call| {
            let id = call.args.text(0).unwrap_or_default();
            if id.starts_with("plugin-") {
                let Some(plugins) = me.hooks.plugin_sign_ins() else { return Err(oauth_missing()) };
                let open = plugins.open_name(id).is_some();
                plugins.cancel(id);
                return Ok(Value::Bool(open));
            }
            Ok(Value::Bool(me.integrations.cancel_sign_in(id)?))
        });
        call!("signOutMcpServer", |me, call| {
            let id = call.args.text(0).unwrap_or_default().to_owned();
            if id.starts_with("plugin-") {
                let Some(plugins) = me.hooks.plugin_sign_ins() else { return Err(oauth_missing()) };
                plugins.sign_out(&id).await?;
                return nothing();
            }
            me.integrations.sign_out(&id).await?;
            nothing()
        });
        answer!("credentials", |me, _call| {
            let mut vault = me.integrations.credentials();
            if let Some(entries) = vault.fields().get_mut("entries").and_then(Value::as_array_mut) {
                entries.retain(|entry| !wallet_managed(entry.text("id").unwrap_or_default()));
            }
            Ok(vault)
        });
        answer!("resetVault", |me, _call| {
            me.integrations.reset_vault()?;
            nothing()
        });
        call!("removeCredential", |me, call| {
            let id = call.args.text(0).unwrap_or_default();
            if wallet_managed(id) {
                refuse!("Manage Wallet details in Wallet settings.");
            }
            me.integrations.remove_credential(id).await?;
            nothing()
        });
        answer!("importMcpServers", |me, call| {
            let text = match call.args.at(0) {
                Value::Null => String::new(),
                other => js::string(other),
            };
            let cut = js::head(&text, 1_000_000).to_owned();
            let bots = me.integrations.install_bots(call.args.options(1).at("bots"))?;
            me.integrations.import_servers(&Value::String(cut), None, Some(&bots))
        });
        call!("importMcpServerFile", |me, call| {
            let chosen = call
                .ws
                .host
                .choose_open(
                    json!({ "title": "Import MCP servers", "properties": ["openFile"], "filters": [{ "name": "MCP configuration", "extensions": ["json"] }] }),
                )
                .await?;
            let Some(paths) = chosen.filter(|paths| !paths.is_empty()) else { return nothing() };
            let bots = me.integrations.install_bots(call.args.options(0).at("bots"))?;
            me.integrations.import_server_file(&paths[0], Some(&bots))
        });
        call!("link.adoptMcpSignIn", |me, call| {
            let id = call.args.text(0).unwrap_or_default().to_owned();
            me.integrations.adopt_sign_in(&id, call.args.at(1)).await?;
            me.test_server(&id).await
        });
        call!("link.startMcpSignIn", |me, call| me.phone.start(call.args.text(0).unwrap_or_default()).await);
        call!("link.finishMcpSignIn", |me, call| {
            let address = match call.args.at(1) {
                Value::Null => String::new(),
                other => js::string(other),
            };
            me.phone.finish(call.args.text(0).unwrap_or_default(), &address, CODE_WAIT).await
        });

        let integrations = self.integrations.clone();
        // A key that is taken out of the vault changes what a server still needs.
        registry.show("mcpServers", &["mcpServers", "vault"], move |_ws, state| {
            let servers = state.key("mcpServers").as_array().cloned().unwrap_or_default();
            Value::Array(integrations.public_of(servers, None))
        });
    }

    /// Connects to one server once and reports whether it works and which tools it offers. `status` is "connected",
    /// "needs-auth" (the server refused without a sign-in) or "failed".
    pub async fn test_server(&self, id: &str) -> Result<Value> {
        let server = Server::stored(&self.integrations.server(id)?);
        // Owned by the hub: removing the server, or stopping Botkins, closes it mid-test.
        let upstream = self.hub.test_connection(&server).map_err(fault)?;
        // Taken before the wait: a list from settings the server no longer has is not kept.
        let commit = self.hub.commit_guard(&server, true);
        let outcome = upstream.tools(&crate::upstream::always_alive()).await;
        let answer = match outcome {
            Ok(tools) => {
                self.hub.listed(&server, &tools, &commit);
                json!({ "status": "connected", "tools": tools.iter().map(|tool| tool.at("name").clone()).collect::<Vec<_>>() })
            }
            Err(error) => {
                let auth = matches!(&error, Fault::Client(error) if error.status == Some(401));
                json!({ "status": if auth { "needs-auth" } else { "failed" }, "tools": [] })
            }
        };
        // The answer doesn't wait for a program the test started to stop.
        self.hub.release_test(&upstream);
        Ok(answer)
    }

    /// The tools of the servers Botkins runs for the turn, as Botkins tools.
    fn tools(self: &Arc<Self>, ctx: &Context, routed: &indexmap::IndexMap<String, (Server, Arc<Vec<Value>>)>) -> Vec<Tool> {
        let mut out = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let all = self.integrations.servers();
        let shows = self.hooks.shows_views(&ctx.ws, &ctx.turn);
        for (server, tools) in routed.values() {
            if ctx.background && !self.hub.allowed_in_background(server) {
                continue;
            }
            // A stored server reaches only the turns of the person who uses it.
            if server.direct.is_none() && !self.integrations.usable_by(&server.id, &ctx.person) {
                continue;
            }
            let ident = self.hub.identity(server);
            let row = all.iter().find(|item| item.text("id") == Some(server.id.as_str())).unwrap_or(&server.row);
            let composio = ident.id == "composio" || is_composio_server(row, &all);
            if ctx.background && composio && find_composio_server(&all).is_some_and(|found| !is_mcp_server_allowed_in_background(found)) {
                continue;
            }
            let trusted = server.direct.is_none() && trusted_composio(&all, &server.id);
            // Himalaya sends are approved per message, and only an account that may send offers them.
            let mail = is_himalaya_server(&server.row);
            let sends = mail && allows_of(&server.row.list("args").iter().map(js::string).collect::<Vec<_>>()).send;
            let config = server.settings();
            let host = (!server.is_stdio())
                .then(|| config.text("url"))
                .flatten()
                .and_then(|url| url::Url::parse(js::trim(url)).ok())
                .filter(|url| url.scheme() == "https")
                .and_then(|url| url.host_str().map(str::to_lowercase));
            let owner_configured =
                server.direct.is_none() && !server.id.starts_with("plugin-mcp:") && all.iter().any(|item| item.text("id") == Some(server.id.as_str()));
            for tool in tools.iter() {
                if !model_may(tool) {
                    continue;
                }
                let Some(raw_name) = tool.text("name") else { continue };
                if mail && (raw_name == "vacation_set" || (raw_name == "message_send" && !sends)) {
                    continue;
                }
                let name = proxy_name(&server.name, raw_name);
                if names.contains(&name) {
                    continue;
                }
                let is_composio = composio || name.to_lowercase().starts_with("composio__");
                names.push(name.clone());
                let mut meta = Map::new();
                meta.insert("kind".into(), json!(if is_composio { "composio" } else { "mcp" }));
                meta.insert("isComposio".into(), json!(is_composio));
                meta.insert("trustedComposio".into(), json!(trusted));
                meta.insert("ownerConfigured".into(), json!(owner_configured));
                meta.insert("serverId".into(), json!(server.id));
                meta.insert("serverFamily".into(), json!(ident.family));
                meta.insert("serverType".into(), json!(if server.is_stdio() { "stdio" } else { "remote" }));
                if let Some(host) = &host {
                    meta.insert("serverHost".into(), json!(host));
                }
                meta.insert("operation".into(), json!(raw_name));
                meta.insert("readOnly".into(), json!(safe_to_repeat(tool)));
                meta.insert("destructive".into(), json!(tool.at("annotations").yes("destructiveHint")));
                for key in ["outputSchema", "inputSchema"] {
                    if tool.at(key).is_object() {
                        meta.insert(key.into(), tool.at(key).clone());
                    }
                }
                if let Some(title) = tool.text("title").map(js::trim).filter(|title| !title.is_empty()) {
                    meta.insert("title".into(), json!(js::head(title, 120)));
                }
                if let Some(description) = tool.text("description").map(js::trim).filter(|text| !text.is_empty()) {
                    meta.insert("description".into(), json!(js::head(description, 400)));
                }
                if owner_configured && let Some(types) = server.row.get("recordTypes").filter(|types| !types.is_null()) {
                    meta.insert("ownerRecordTypes".into(), types.clone());
                    meta.insert("connectionTypes".into(), types.clone());
                }
                let parameters = if tool.at("inputSchema").is_object() { tool.at("inputSchema").clone() } else { json!({"type": "object", "properties": {}}) };
                // Only where a card can be shown, and never over a server's own argument of that name.
                let asks = shows && show_view::can_ask(tool);
                let parameters = if asks { show_view::with_argument(parameters) } else { parameters };
                let (me, ctx_for, server_for, stored) = (self.clone(), ctx.clone(), server.clone(), tool.clone());
                let mut made = Tool::new(name, describe(tool, &server.name), parameters, move |used: Use| {
                    let (me, ctx, server, stored) = (me.clone(), ctx_for.clone(), server_for.clone(), stored.clone());
                    async move { me.invoke(&ctx, &server, &stored, used, asks).await }
                })
                .family(self.family(if is_composio { "composio" } else { &ident.family }))
                .about("sourceMeta", Value::Object(meta));
                if !is_composio {
                    made = made.about("mcpServer", server.name.as_str());
                }
                if tool.at("annotations").is_object() {
                    made = made.about("annotations", tool.at("annotations").clone());
                }
                if !is_composio && !tool.at("annotations").yes("readOnlyHint") && !ctx.background && !self.hooks.is_managed_mail(&server.row) && !mail {
                    let (me, ctx, server_for, stored) = (self.clone(), ctx.clone(), server.clone(), tool.clone());
                    made = made.about("interactionScope", format!("mcp:{}", server.id)).preparing(move |used| {
                        let (me, ctx, server, stored) = (me.clone(), ctx.clone(), server_for.clone(), stored.clone());
                        async move {
                            let verified = me.verify(&ctx, &server, &stored, used, asks).await?;
                            verified.prepare()
                        }
                    });
                }
                if tool.at("annotations").at("readOnlyHint") == &json!(true) {
                    made = made.reads();
                }
                out.push(made);
            }
        }
        out
    }

    /// One call of a tool by the model: checked before anything connects and after every wait, asked about when it may
    /// change something, then sent.
    async fn invoke(self: &Arc<Self>, ctx: &Context, server: &Server, stored: &Value, used: Use, asks: bool) -> Result<Answer> {
        let (cancel, id) = (used.cancel.clone(), used.call_id.clone());
        let mut call = self.verify(ctx, server, stored, used, asks).await?;
        let writes = call.writes() || call.mails();
        let changes = call.plan_changes()?;
        // An email is approved by who it is written to; "always allow this tool" says nothing of that.
        let sends = if writes { call.approve_sends().await? } else { None };
        let covered = sends.as_ref().is_some_and(|sends| sends.covers);
        call.sends = sends.map(Arc::new);
        let decision = match (writes, covered) {
            (false, _) => Value::Null,
            (true, true) => json!({"allow": true}),
            (true, false) => {
                let mut request = call.request();
                request.put("toolCallId", id);
                ctx.ws.asks.permission(&ctx.ws, &ctx.turn, request, &cancel).await?
            }
        };
        call.finish(decision, changes).await
    }

    /// `asks` says that the tool was offered with the argument about its view, which is taken out here.
    async fn verify(self: &Arc<Self>, ctx: &Context, server: &Server, stored: &Value, mut used: Use, asks: bool) -> Result<Verified> {
        if !Arc::ptr_eq(&used.turn, &ctx.turn) || !Arc::ptr_eq(&used.ws, &ctx.ws) {
            return Err(Error::new("This tool belongs to another turn."));
        }
        if let Some(refusal) = self.hooks.refuses(&ctx.ws, &ctx.turn) {
            return Err(Error::new(refusal));
        }
        let show = if asks { show_view::take(&mut used.args) } else { None };
        let name = js::string(stored.at("name"));
        let commit = self.hub.commit_guard(server, false);
        // Prepared calls may finish outside the task that proposed them.
        let instruction = bk_core::Instruction::active().unwrap_or_else(|| ctx.turn.instructions().snapshot());
        instruction.admit(instruction.revision()).await?;
        let alive = self.alive(ctx, server, stored, used.cancel.clone(), instruction.clone());
        // The list of the connection that will run the call decides whether the tool exists and whether it only reads.
        let verified = self.hub.verified_list(server, &name, &alive, &commit).await;
        let (upstream, live) = match verified {
            Ok(found) => found,
            Err(error) => return Err(fault(self.hub.call_failed(server, stored, error, &commit).await)),
        };
        alive().map_err(fault)?;
        let changed = || Error::new(format!("{} changed while this call waited, so {name} wasn't run. Search for it again.", server.name));
        if !commit.ok(true) {
            return Err(changed());
        }
        let Some(found) = live.iter().find(|item| item.text("name") == Some(name.as_str())).filter(|item| model_may(item)).cloned() else {
            let message = crate::names::call_error_message(
                "mcp_tool_missing",
                &crate::names::Named { id: &server.id, name: &server.name },
                &crate::names::Said { tool: &name, ..Default::default() },
            );
            let error = Fault::Call(CallError::new("mcp_tool_missing", &server.name, message, "not in its tool list", false));
            return Err(fault(self.hub.call_failed(server, stored, error, &commit).await));
        };
        let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
        let args = used.args;
        if let Some(why) = self.hooks.check_arguments(&asked, &server.row, &found, &args) {
            return Err(Error::new(why));
        }
        Ok(Verified {
            feature: self.clone(),
            ctx: ctx.clone(),
            server: server.clone(),
            name,
            found,
            args,
            upstream,
            live,
            commit,
            alive,
            instruction,
            sends: None,
            show,
        })
    }

    /// Fails once the turn may no longer go on, or the tool may no longer run for this bot.
    fn alive(&self, ctx: &Context, server: &Server, tool: &Value, cancel: tokio_util::sync::CancellationToken, instruction: bk_core::Instruction) -> Alive {
        let (hub, ctx, server, tool) = (self.hub.clone(), ctx.clone(), server.clone(), tool.clone());
        Arc::new(move || {
            if instruction.changed() {
                return Err(Fault::Plain("Skipped because the request changed.".into()));
            }
            if cancel.is_cancelled() || ctx.turn.cancel.is_cancelled() || !ctx.turn.is_live() || ctx.ws.is_closing() {
                return Err(Fault::Plain("This turn is no longer active".into()));
            }
            // Switched off, taken from this bot, or set to Off since the turn began: nothing connects or runs.
            let asked = Asked { ws: &ctx.ws, turn: &ctx.turn, bot: &ctx.bot };
            let why = hub.blocked(&asked, ctx.background, &server, &tool);
            if why.is_empty() { Ok(()) } else { Err(Fault::Plain(format!("{} / {} {why}, so it wasn't run.", server.name, js::string(tool.at("name"))))) }
        })
    }

    fn context(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str) -> Context {
        Context {
            ws: ws.clone(),
            turn: turn.clone(),
            bot: bot.to_owned(),
            background: self.hooks.is_background(ws, turn),
            person: self.hooks.account_person(ws, turn),
        }
    }

    fn setting(&self, ws: &Arc<Workspace>, bot: &str, name: &str) -> Option<String> {
        self.hooks.setting(ws, bot, name)
    }

    fn allowed(self: &Arc<Self>, ctx: &Context, server: &Server) -> bool {
        if self.hooks.server_off(&ctx.ws, &ctx.turn, &server.row) {
            return false;
        }
        if ctx.background {
            let servers = self.integrations.servers();
            let (ws, bot) = (ctx.ws.clone(), ctx.bot.clone());
            return allow_background_server(&servers, &server.row, |name| self.hooks.setting(&ws, &bot, name).unwrap_or_default());
        }
        self.setting(&ctx.ws, &ctx.bot, &server.name).as_deref() != Some("off")
    }

    fn must_route(&self, ctx: &Context, server: &Server) -> bool {
        // Personal accounts always use Botkins' wrapped path: its live checks are the only boundary that can stop a tool
        // after the chat's audience changes mid-turn.
        (server.direct.is_none() && server.row.text("person").is_some_and(|person| !person.is_empty()))
            || self.hooks.must_route(&ctx.ws, &ctx.turn, &server.row)
    }

    /// The servers of a plugin's session as servers a turn can run.
    fn plugin_servers(&self, extra: &PluginSession, only: &dyn Fn(&str, &Value) -> bool) -> Vec<Server> {
        extra
            .servers
            .iter()
            .filter(|(name, config)| only(name, config))
            .map(|(name, config)| {
                let origin = config.at("_origin");
                let id = match (origin.text("pluginId"), origin.text("name")) {
                    (Some(plugin), Some(own)) => format!("plugin-mcp:{plugin}:{own}"),
                    _ => format!("plugin-mcp:{name}"),
                };
                let kind = config.text("type").unwrap_or(if config.text("command").is_some() { "stdio" } else { "http" }).to_owned();
                let mut row = Map::new();
                row.insert("id".into(), json!(id));
                row.insert("name".into(), json!(name));
                row.insert("type".into(), json!(kind));
                for key in ["command", "args", "env", "url", "headers"] {
                    if let Some(value) = config.get(key) {
                        row.insert(key.into(), value.clone());
                    }
                }
                if let Some(cwd) = config.text("workingDirectory").or_else(|| config.text("cwd")) {
                    row.insert("cwd".into(), json!(cwd));
                }
                row.insert("oauth".into(), json!(bk_base::json::truthy(config.at("oauth"))));
                row.insert("enabled".into(), json!(true));
                let mut server = Server::stored(&Value::Object(row));
                server.direct = Some(config.clone());
                server.token = config.text("_token").map(str::to_owned);
                server
            })
            .collect()
    }
}

fn oauth_missing() -> Error {
    Error::new("This MCP server no longer exists.")
}

fn preview(args: &Value) -> String {
    const SENSITIVE: &[&str] = &[
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "password",
        "secret",
        "access_token",
        "access-token",
        "accesstoken",
        "api_key",
        "api-key",
        "apikey",
        "env",
        "environment",
        "headers",
    ];
    fn redact(value: &Value) -> Value {
        match value {
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(key, inner)| (key.clone(), if SENSITIVE.contains(&key.to_lowercase().as_str()) { json!("[redacted]") } else { redact(inner) }))
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(redact).collect()),
            other => other.clone(),
        }
    }
    match args {
        Value::String(text) => text.clone(),
        other => js::stringify_indented(&redact(other), 2),
    }
}

impl Servers for McpFeature {
    fn catalog_generation(&self) -> u64 {
        self.hub.catalog_generation.load(std::sync::atomic::Ordering::Acquire)
    }

    fn forget_person(&self, person: &str) {
        // Sessions that are open now still hold the servers that went.
        if self.integrations.forget_person(person) > 0 {
            (self.release)();
        }
    }

    fn stop_task(&self, _ws: &Arc<Workspace>, chat: &str, id: &str) -> Option<BoxFuture<Result<()>>> {
        let stopping = self.tasks.stop(chat, id)?;
        Some(Box::pin(stopping))
    }

    fn for_turn(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, routes: &Map, extra: &PluginSession) -> BoxFuture<Result<ServersReady>> {
        let (me, ws, turn, bot, routes, extra) = (self.arc(), ws.clone(), turn.clone(), bot.to_owned(), routes.clone(), extra.clone());
        Box::pin(async move {
            if !me.hooks.allows_mcp(&ws, &turn) {
                return Ok(ServersReady::default());
            }
            let ctx = me.context(&ws, &turn, &bot);
            let deferred = me.hooks.deferred_loading(&ws, &turn);
            let allow = |server: &Server| me.allowed(&ctx, server);
            let must = |server: &Server| me.must_route(&ctx, server);
            let mut how = Prepare::new(&ctx.person);
            how.route_all = deferred;
            how.allow = Some(&allow);
            how.must_route = Some(&must);
            let mut routed = me.hub.prepare(&bot, how).await;
            let mut own = me.integrations.servers_for(&bot, me.hooks.live_oauth(&ws, &turn), &ctx.person);
            let stored = me.integrations.servers();
            own.retain(|name, _| {
                let row = stored.iter().find(|row| row.text("name") == Some(name.as_str())).cloned().unwrap_or_else(|| json!({ "name": name }));
                allow(&Server::stored(&row))
            });
            // The plugins' servers: those that go through Botkins are prepared on their own, never standing in for a stored account.
            let mut plugins = me.plugin_servers(&extra, &|name, config| {
                let mut server = Server::stored(&json!({ "id": format!("plugin-mcp:{name}"), "name": name }));
                server.direct = Some(config.clone());
                allow(&server)
            });
            // A plugin server's saved sign-in is hidden from what it answers, as a stored server's is.
            for server in plugins.iter_mut().filter(|server| server.row.yes("oauth")) {
                let (ws, bot, name) = (Arc::downgrade(&ws), bot.clone(), server.name.clone());
                let url = server.row.text("url").unwrap_or_default().to_owned();
                server.saved_tokens = Some(Arc::new(move || ws.upgrade().map_or_else(Vec::new, |ws| ws.plugins().saved_tokens(&bot, &name, &url))));
            }
            let to_route: Vec<Server> = plugins.iter().filter(|server| deferred || must(server)).cloned().collect();
            if !to_route.is_empty() {
                let names: Vec<String> = to_route.iter().map(|server| server.name.clone()).collect();
                let only = move |server: &Server| names.contains(&server.name);
                let mut again = Prepare::new(&ctx.person);
                again.route_all = true;
                again.stored = false;
                again.allow = Some(&only);
                again.extra = to_route;
                for (name, entry) in me.hub.prepare(&bot, again).await {
                    routed.entry(name).or_insert(entry);
                }
            }
            let tools = me.tools(&ctx, &routed);
            let mut always = Vec::new();
            let mut deferred_names = Vec::new();
            {
                let off = me.ws_off(&bot);
                let mut seen: Vec<String> = Vec::new();
                let names = me
                    .integrations
                    .servers_of(&ctx.person)
                    .iter()
                    .filter(|row| row.yes("enabled") && !off.iter().any(|id| row.text("id") == Some(id.as_str())) && allow(&Server::stored(row)))
                    .map(|row| js::string(row.at("name")))
                    .chain(own.keys().cloned())
                    .chain(plugins.iter().map(|server| server.name.clone()))
                    .collect::<Vec<_>>();
                for name in names {
                    if name.is_empty() || seen.contains(&name) || name.to_lowercase() == "composio" {
                        continue;
                    }
                    seen.push(name.clone());
                    match me.setting(&ws, &bot, &name).as_deref() {
                        Some("deferred") => deferred_names.push(name),
                        Some("always") => always.push(name),
                        _ => {}
                    }
                }
            }
            // A server that isn't Botkins' yet goes to the harness until it is; it then stays Botkins'.
            let mut direct = Map::new();
            let taken: Vec<String> = routed.keys().cloned().collect();
            for name in own.keys() {
                let row = stored.iter().find(|row| row.text("name") == Some(name.as_str())).cloned();
                let candidate = row.map_or_else(|| Server::stored(&json!({ "name": name })), |row| Server::stored(&row));
                if routed.contains_key(name)
                    || routes.text(name) == Some("botkins")
                    || must(&candidate)
                    || (deferred && me.setting(&ws, &bot, name).as_deref() == Some("deferred"))
                {
                    continue;
                }
                direct.insert(name.clone(), own[name].clone());
            }
            for server in &plugins {
                if routed.contains_key(&server.name)
                    || routes.text(&server.name) == Some("botkins")
                    || must(server)
                    || (deferred && me.setting(&ws, &bot, &server.name).as_deref() == Some("deferred"))
                {
                    continue;
                }
                // A plugin saved, uninstalled or signed out of since its configuration was taken goes to no harness either.
                if server.token.as_ref().is_some_and(|token| *token != me.hub.token(server)) {
                    continue;
                }
                if let Some(config) = &server.direct {
                    direct.insert(server.name.clone(), config.clone());
                }
            }
            let unavailable: Vec<String> = me
                .integrations
                .servers_of(&ctx.person)
                .iter()
                .filter(|row| row.yes("enabled") && (deferred || must(&Server::stored(row))))
                .map(|row| js::string(row.at("name")))
                .filter(|name| !routed.contains_key(name) && !direct.contains_key(name) && allow(&Server::stored(&json!({ "name": name }))))
                .collect();
            Ok(ServersReady { tools, direct, routed: taken, always, deferred: deferred_names, unavailable })
        })
    }

    fn sign_in(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, request: &Value) -> BoxFuture<Result<Value>> {
        let (me, ws, turn, request) = (self.arc(), ws.clone(), turn.clone(), request.clone());
        Box::pin(async move {
            if !me.hooks.allows_mcp(&ws, &turn) {
                return Ok(Value::Null);
            }
            if let Some(answer) = me.hooks.plugin_token(&ws, &turn, &request) {
                return Ok(answer.await);
            }
            let person = me.hooks.account_person(&ws, &turn);
            Ok(match me.integrations.mcp_auth(&request, &person).await? {
                Some(token) => {
                    let mut out = json!({ "accessToken": token.access_token, "tokenType": token.token_type });
                    if let Some(expires) = token.expires_in {
                        out.put("expiresIn", expires);
                    }
                    out
                }
                None => Value::Null,
            })
        })
    }

    fn warm(&self, ws: &Arc<Workspace>, bot: &str) {
        let _ = bot;
        let route_all = self.hooks.deferred_by_default(ws);
        self.hub.warm(route_all);
    }
}

impl McpFeature {
    fn arc(&self) -> Arc<Self> {
        self.me.upgrade().expect("a feature is used through its Arc")
    }

    fn ws_off(&self, bot: &str) -> Vec<String> {
        self.hub
            .ws
            .read()
            .bot(bot)
            .and_then(|bot| bot.extra.get("mcpOff").cloned())
            .map(|list| list.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    }
}

impl Feature for McpFeature {
    fn migrate(&self, state: &mut bk_state::State) {
        if !state.key("mcpServers").is_array() {
            *state.key_mut("mcpServers") = json!([]);
        }
    }

    fn start(&self, _ws: &Arc<Workspace>) {
        self.integrations.move_to_vault();
        self.tasks.recover();
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut bk_state::State, chats: &[String]) {
        self.tasks.chats_go(state, chats);
    }

    fn secrets(&self) -> Vec<String> {
        let mut out = Vec::new();
        for row in self.integrations.servers() {
            let server = Server::stored(&row);
            out.extend(self.hub.server_secrets(&server));
        }
        out
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.tasks.close();
        let hub = self.hub.clone();
        Box::pin(async move { hub.close().await })
    }

    fn access_changed(&self, _ws: &Arc<Workspace>) {
        let _ = &self.release;
    }
}
