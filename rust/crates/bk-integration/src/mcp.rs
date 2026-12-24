//! What `bk-mcp` asks of the rest of the host: the card views of a finished call, and what a server may do in a
//! turn (`desktop/desktop/mcp-apps.mjs` `blocked` and `checkToolArgumentsPolicy`, and the server rules of
//! `Workspace.reply`): the bot's setting, the routine's and Space's connector scopes, Background Sync, plugins
//! and their sign-ins, and whether the turn's person may use connected apps at all.
//!
//! The turn owns the verified server connection. The installed views read only from that connection.
use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Json, Result, Value, js, json};
use bk_connects::connects::Connects;
use bk_core::{Turn, Workspace, people::agent_origin};
use bk_mcp::{
    hooks::{Asked, Completed, Hooks},
    hub::trusted_composio,
    integrations::SignInOptions,
    oauth::{Client, McpOAuth, SignIn, Target},
    phone::SignIns,
};
use bk_mcpapps::{Views, views::NewCard};
use bk_plugins::feature::PluginFeature;
use bk_proactive::check::SourceWindow;
use bk_secure::himalaya::{allows_of, himalaya_send_kind, is_himalaya_server};
use bk_state::State;
use bk_tools::{
    background::{
        composio_meta_tool_denied_slugs, composio_server, composio_tool_blocked_in_background, filter_composio_search_result, find_composio_server,
        is_background_turn, is_composio_server, is_mcp_server_allowed_in_background,
    },
    data::Data,
    decide::{Ask, Batch, Lookup, Scene, Task, connector_scopes, evaluate, evaluate_composio_multi_execute_scopes, resolve_effective_connector_scope},
    families::{mcp_server_family_id, resolve_mcp_server_setting},
    mcp_catalog::proxy_name,
    scope::{composio_toolkit_from_slug, raw_mcp_operation_name, scope_targets_for_mcp_server},
    search::tool_loading_for,
    tools::{Reads, Tools},
};
use futures_util::future::BoxFuture;
use sha2::{Digest, Sha256};

#[derive(Default)]
pub struct McpHooks {
    views: OnceLock<Weak<Views>>,
    known: OnceLock<Known>,
}

/// What the rules of a turn are read from. Without it (a host with no tool policy) everything is allowed.
struct Known {
    policies: Data,
    plugins: Weak<PluginFeature>,
    oauth: Arc<McpOAuth>,
}

/// The person's stored servers.
fn stored(state: &State) -> &[Value] {
    state.key("mcpServers").as_array().map_or(&[], Vec::as_slice)
}

/// The stored row of a server, or the row given (a plugin's server has no stored one).
fn row_of<'a>(servers: &'a [Value], server: &'a Value) -> &'a Value {
    servers.iter().find(|item| item.text("id") == server.text("id")).unwrap_or(server)
}

fn is_plugin(server: &Value) -> bool {
    server.text("id").is_some_and(|id| id.starts_with("plugin-mcp:"))
}

fn composio(servers: &[Value], server: &Value, tool: &Value) -> bool {
    !is_plugin(server) && composio_server(servers).is_some_and(|found| found.text("id") == server.text("id"))
        || is_composio_server(row_of(servers, server), servers)
        || proxy_name(&js::string(server.at("name")), &js::string(tool.at("name"))).to_lowercase().starts_with("composio__")
}

/// A server's tool as the policy code looks at it (`canonicalToolMeta`).
fn tool_meta(servers: &[Value], server: &Value, tool: &Value, is_composio: bool) -> Value {
    let name = js::string(server.at("name"));
    let operation = js::string(tool.at("name"));
    let canonical = !is_plugin(server) && composio_server(servers).is_some_and(|found| found.text("id") == server.text("id"));
    let server_family = mcp_server_family_id(&name);
    let mut source = json!({
        "kind": if is_composio { "composio" } else { "mcp" },
        "isComposio": is_composio,
        "trustedComposio": !is_plugin(server) && trusted_composio(servers, server.text("id").unwrap_or_default()),
        "serverId": if canonical { json!("composio") } else { server.at("id").clone() },
        "serverName": name,
        "serverFamily": server_family,
        "operation": operation,
        "readOnly": tool.at("annotations").at("readOnlyHint") == &json!(true) && tool.at("annotations").at("destructiveHint") != &json!(true),
    });
    let toolkit = if is_composio { composio_toolkit_from_slug(Some(&operation), None) } else { String::new() };
    if !toolkit.is_empty()
        && let Some(source) = source.as_object_mut()
    {
        source.insert("connector".into(), json!(format!("composio:{toolkit}")));
    }
    let family = if is_composio || canonical { "composio".to_owned() } else { server_family };
    let mut meta = json!({"name": proxy_name(&name, &operation), "family": family, "sourceMeta": source});
    if tool.at("annotations").is_object()
        && let Some(meta) = meta.as_object_mut()
    {
        meta.insert("annotations".into(), tool.at("annotations").clone());
    }
    meta
}

impl McpHooks {
    pub fn connect(&self, views: &Arc<Views>) {
        let _ = self.views.set(Arc::downgrade(views));
    }

    /// The tool policy, the plugins and the sign-ins the rules below read.
    pub fn connect_policy(&self, tools: &Tools, plugins: &Arc<PluginFeature>, oauth: Arc<McpOAuth>) {
        let _ = self.known.set(Known { policies: tools.data().clone(), plugins: Arc::downgrade(plugins), oauth });
    }

    fn plugins(&self) -> Option<Arc<PluginFeature>> {
        self.known.get()?.plugins.upgrade()
    }

    /// The row of a plugin, seen without copying the others.
    fn plugin<T>(&self, plugin: &str, look: impl FnOnce(Option<&Value>) -> T) -> Option<T> {
        let plugins = self.plugins()?;
        Some(plugins.plugins().with_records(|rows| look(rows.iter().find(|row| row.at("preview").text("id") == Some(plugin)))))
    }

    /// Reads the turn's chat and run beside the saved policies, in one look at the state.
    fn scene<T>(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, look: impl FnOnce(&Scene, &Reads) -> T) -> Option<T> {
        let known = self.known.get()?;
        let task = Task::of(turn);
        let state = ws.read();
        let own = turn.own_run.as_ref().map(|run| run.lock().clone());
        let run = own.as_ref().or_else(|| state.run(&turn.run_id));
        let reads = Reads { data: &known.policies, state: &state };
        Some(turn.see(&state, |chat| look(&Scene::new(ws, &state, chat, run, &task), &reads)))
    }

    /// The routine's and the Space's scope of a server in this turn, and whether the server is Composio.
    fn server_scope(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, server: &Value) -> (&'static str, bool) {
        let name = js::string(server.at("name"));
        if name.is_empty() {
            return ("inherit", false);
        }
        self.scene(ws, turn, |scene, reads| {
            let servers = stored(scene.state);
            let is_composio = mcp_server_family_id(&name) == "composio" || is_composio_server(row_of(servers, server), servers);
            let targets = scope_targets_for_mcp_server(Some(&name), is_composio);
            (resolve_effective_connector_scope(&targets, &connector_scopes(scene, reads)).scope, is_composio)
        })
        .unwrap_or(("inherit", false))
    }
}

impl Hooks for McpHooks {
    fn account_person(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> String {
        let state = ws.read();
        turn.see(&state, |chat| ws.people(&state).personal_account(chat, &turn.sender, state.run(&turn.run_id)).unwrap_or_default())
    }

    fn is_background(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        turn.run(&ws.read(), |run| {
            run.panel_id.is_some()
                || run.extra.at("recovery").truthy("proactiveCheck")
                || run.extra.truthy("proactive")
                || !run.extra.at("scheduleId").is_null()
                || run.extra.truthy("upkeep")
                || run.extra.at("inbox").truthy("unattended")
        })
        .unwrap_or(false)
    }

    fn collecting(&self, turn: &Arc<Turn>) -> bool {
        SourceWindow::with(turn, |_| ()).is_some()
    }

    fn app_of(&self, server: &Value) -> Option<String> {
        bk_connects::mcp_catalog::app_of(server)
    }

    fn is_managed_mail(&self, server: &Value) -> bool {
        is_himalaya_server(server)
    }

    fn wanted(&self, server: &Value) -> bool {
        is_himalaya_server(server) || is_composio_server(server, &[])
    }

    fn setting(&self, ws: &Arc<Workspace>, bot: &str, server: &str) -> Option<String> {
        let known = self.known.get()?;
        let state = ws.read();
        let policy = Reads { data: &known.policies, state: &state }.bot(bot);
        resolve_mcp_server_setting(&policy, server, Some(&Tools::host_tool_policy(&state))).text("setting").map(str::to_owned)
    }

    fn allows_mcp(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        let state = ws.read();
        turn.see(&state, |chat| ws.people(&state).access(chat, &turn.sender).mcp)
    }

    fn refuses(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Option<String> {
        let outside = turn.sender.agent().is_some() || turn.run(&ws.read(), |run| agent_origin(&run.extra).is_some()).unwrap_or(false);
        outside.then(|| "External agent requests cannot use connected apps.".to_owned())
    }

    fn blocked(&self, asked: &Asked, server: &Value, tool: &Value) -> String {
        self.scene(asked.ws, asked.turn, |scene, reads| {
            let servers = stored(scene.state);
            let is_composio = composio(servers, server, tool);
            if is_composio && is_background_turn(&scene.run_card) {
                let denied = find_composio_server(servers).is_some_and(|found| !is_mcp_server_allowed_in_background(found));
                if denied || !composio_tool_blocked_in_background(scene.state.settings(), &js::string(tool.at("name"))).is_empty() {
                    return "is denied for background sync".to_owned();
                }
            }
            let meta = tool_meta(servers, server, tool, is_composio);
            let name = meta.text("name").unwrap_or_default();
            let ask = Ask { bot: asked.bot, tool_name: name, tool: Some(&meta), catalog: None, allow_multi_execute_outer: true, listing: None };
            let decision = evaluate(scene, reads, &ask);
            match (decision.allowed, decision.scope) {
                (true, _) => String::new(),
                (false, "read") => "is set to Read only".to_owned(),
                (false, _) => "is set to Off".to_owned(),
            }
        })
        .unwrap_or_default()
    }

    fn check_arguments(&self, asked: &Asked, server: &Value, tool: &Value, args: &Value) -> Option<String> {
        // An opaque or future delivery can't name an exact message and recipient set: the send is made by name.
        if is_himalaya_server(server) {
            match himalaya_send_kind(tool, args) {
                "automatic" => return Some("Himalaya Mail cannot enable automatic vacation replies because future recipients cannot be approved.".into()),
                "implicit" => return Some("Prepare the draft without send or no-save, then use message_send so the host can review the final email.".into()),
                "message" if !allows_of(&server.list("args").iter().map(js::string).collect::<Vec<_>>()).send => {
                    return Some("Send is off for this Himalaya Mail account.".into());
                }
                _ => {}
            }
        }
        self.scene(asked.ws, asked.turn, |scene, reads| {
            let servers = stored(scene.state);
            let is_composio = composio(servers, server, tool);
            let label = format!("{} / {}", js::string(server.at("name")), js::string(tool.at("name")));
            if is_composio && is_background_turn(&scene.run_card) {
                let slugs = composio_meta_tool_denied_slugs(scene.state.settings(), &js::string(tool.at("name")), args);
                if !slugs.is_empty() {
                    return Some(format!("{label} references toolkit(s) denied for background sync ({}), so it wasn't run.", slugs.join(", ")));
                }
            }
            let meta = tool_meta(servers, server, tool, is_composio);
            let name = meta.text("name").unwrap_or_default();
            let ask = Ask { bot: asked.bot, tool_name: name, tool: Some(&meta), catalog: None, allow_multi_execute_outer: true, listing: None };
            let decision = evaluate(scene, reads, &ask);
            if !decision.allowed {
                return Some(decision.reason.unwrap_or_else(|| format!("{label} is not allowed by this turn's connector scope.")));
            }
            if is_composio && raw_mcp_operation_name(tool.text("name"), None).to_uppercase() == "COMPOSIO_MULTI_EXECUTE_TOOL" {
                let family = mcp_server_family_id(&js::string(server.at("name")));
                let batch = Batch { tools: &[], inner_tool_lookup: None, server_family: Some(&family) };
                let blocked = evaluate_composio_multi_execute_scopes(scene, reads, asked.bot, args, &batch);
                if !blocked.is_empty() {
                    let summary = blocked.iter().map(|one| format!("{}: {}", one.slug, one.reason)).collect::<Vec<_>>().join("; ");
                    return Some(format!("Blocked COMPOSIO_MULTI_EXECUTE_TOOL by connector scope ({summary})."));
                }
            }
            None
        })
        .flatten()
    }

    fn server_off(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, server: &Value) -> bool {
        self.server_scope(ws, turn, server).0 == "off"
    }

    fn must_route(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, server: &Value) -> bool {
        // A profile names single tools, never a whole server of the harness's own.
        if Task::of(turn).plugin_tools.is_some() {
            return true;
        }
        let (scope, is_composio) = self.server_scope(ws, turn, server);
        // Composio is always Botkins': its sends go by the recipient grants, and its toolkits can be narrowed.
        scope != "inherit" || is_composio
    }

    fn deferred_loading(&self, ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        self.deferred_by_default(ws)
    }

    fn deferred_by_default(&self, ws: &Arc<Workspace>) -> bool {
        self.known.get().is_some() && tool_loading_for(ws.read().settings(), "botkins") == "deferred"
    }

    fn plugin_present(&self, plugin: &str) -> bool {
        self.plugin(plugin, |row| row.is_some()).unwrap_or(true)
    }

    fn plugin_print(&self, plugin: &str) -> String {
        self.plugin(plugin, |row| match row {
            Some(row) => Sha256::digest(js::stringify(row).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect(),
            None => "-".to_owned(),
        })
        .unwrap_or_default()
    }

    fn plugin_on_for(&self, plugin: &str, bot: &str) -> bool {
        self.plugin(plugin, |row| {
            row.is_some_and(|row| row.yes("enabled") && (row.at("bots") == "all" || row.list("bots").iter().any(|id| id.as_str() == Some(bot))))
        })
        .unwrap_or(true)
    }

    fn plugin_token(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, request: &Value) -> Option<BoxFuture<'static, Value>> {
        let plugins = self.plugins()?;
        let bot = turn.speaking();
        let may = {
            let state = ws.read();
            turn.see(&state, |chat| ws.people(&state).access(chat, &turn.sender).plugins)
        };
        if !may || !plugins.plugins().signs_in(&bot, request) {
            return None;
        }
        let request = request.clone();
        Some(Box::pin(async move {
            plugins.plugins().token(&bot, &request).await.unwrap_or_else(|error| {
                tracing::warn!("A plugin's sign-in could not be used: {error}");
                Value::Null
            })
        }))
    }

    fn plugin_sign_ins(&self) -> Option<Arc<dyn SignIns>> {
        let known = self.known.get()?;
        Some(Arc::new(PluginSignIns { plugins: known.plugins.upgrade()?, oauth: known.oauth.clone() }))
    }

    fn narrowed(&self, asked: &Asked, server: &Value, tool: &Value, result: Value) -> Value {
        if tool.text("name").is_none_or(|name| !name.eq_ignore_ascii_case("COMPOSIO_SEARCH_TOOLS")) || result.yes("isError") {
            return result;
        }
        let kept = self.scene(asked.ws, asked.turn, |scene, _| {
            let mine = is_background_turn(&scene.run_card) && composio(stored(scene.state), server, tool);
            mine.then(|| filter_composio_search_result(scene.state.settings(), &result))
        });
        kept.flatten().unwrap_or(result)
    }

    fn answered<'a>(&'a self, call: Completed<'a>) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            if call.tool.text("name") != Some("COMPOSIO_MANAGE_CONNECTIONS") {
                return None;
            }
            let Asked { ws, turn, .. } = call.asked;
            {
                let state = ws.read();
                let own = composio_server(stored(&state)).is_some_and(|found| found.text("id") == call.server.row.text("id"));
                let shows = turn.run(&state, |run| !run.extra.truthy("proactive") && !run.extra.truthy("noViews")).unwrap_or(false);
                if !own || !shows || call.server.direct.is_some() {
                    return None;
                }
            }
            ws.get::<Connects>()?.cards_for(turn, call.result).await
        })
    }

    fn shows_views(&self, _ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        self.views.get().and_then(Weak::upgrade).is_some_and(|views| views.wants_views(&turn.run_id))
    }

    fn view<'a>(&'a self, call: Completed<'a>, uri: &'a str, show: Option<bool>) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let Some(views) = self.views.get().and_then(Weak::upgrade) else { return };
            let turn = call.asked.turn;
            if !views.wants_views(&turn.run_id) || !call.asked.ws.active.is(turn) || !turn.is_live() {
                return;
            }
            // A view failure must not trigger another call of an operation that already succeeded.
            let _ = views
                .card(NewCard {
                    chat_id: &turn.chat_id,
                    run_id: &turn.run_id,
                    turn,
                    server: call.server,
                    upstream: call.upstream,
                    tool: call.tool,
                    uri,
                    args: call.args,
                    result: call.result,
                    show,
                    alive: call.alive,
                })
                .await;
        })
    }
}

/// The sign-ins of the plugins' servers, for a phone (`phoneSignIns` over `workspace.plugins`).
struct PluginSignIns {
    plugins: Arc<PluginFeature>,
    oauth: Arc<McpOAuth>,
}

impl SignIns for PluginSignIns {
    fn sign_in(&self, id: &str, how: SignInOptions) -> BoxFuture<'static, Result<Value>> {
        let (plugins, oauth, id) = (self.plugins.clone(), self.oauth.clone(), id.to_owned());
        Box::pin(async move {
            let server = plugins.plugins().sign_in_server(&id)?;
            let client = server.filled("clientId").map(|client_id| Client { client_id: client_id.to_owned(), ..Client::default() });
            let SignInOptions { open, patience, finished, followed, redirect, answer_redirect } = how;
            oauth.sign_in(&Target::of(&server), SignIn { client, open, patience, finished, followed, redirect, answer_redirect, ..SignIn::default() }).await?;
            plugins.plugins().signed_in(&id, &server)
        })
    }

    fn answer(&self, id: &str, address: &str) -> Result<()> {
        self.oauth.answer(id, address)
    }

    fn cancel(&self, id: &str) {
        self.plugins.plugins().cancel_sign_in(id);
    }

    fn sign_out(&self, id: &str) -> BoxFuture<'static, Result<()>> {
        let (plugins, id) = (self.plugins.clone(), id.to_owned());
        Box::pin(async move { plugins.plugins().sign_out(&id).await })
    }

    fn open_name(&self, id: &str) -> Option<String> {
        self.oauth.signing_in_name(id)
    }
}
