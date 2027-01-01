//! The feature that puts the tool policy in the host: the calls the apps make, the policy the engine
//! asks, and what a bot's, a chat's or a Space's going takes with it.
//!
//! Follows the handlers of desktop/desktop/runtime.mjs that call tool policy, and
//! `setBackgroundSync` and `setSourceRecordTypes` of workspace.mjs.

use std::sync::{Arc, OnceLock};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms};
use bk_core::{Call, Feature, Registry, Workspace};
use bk_state::State;

use crate::{
    background::{
        background_sync_field, default_background_sync, default_source_record_types, normalize_background_sync, normalize_record_types, normalize_toolkit_slug,
        source_record_types_field,
    },
    prepare::ToolPolicy,
    tools::{Tools, tell_access_changed},
};

/// What the host keeps for tool policy. Give it to whatever needs more than a call: Link's wallet
/// hooks, the Spaces and the bot copier.
pub struct ToolsFeature {
    pub tools: Arc<Tools>,
    release: Release,
}

/// Makes the sessions that are open start again (`releaseServerSessions`): what a source may do changed.
type Release = Arc<OnceLock<Arc<dyn Fn() + Send + Sync>>>;

/// Puts tool policy in the host: registers the calls, the policy and the clean-ups.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<ToolsFeature> {
    let me = Arc::new(ToolsFeature { tools: Arc::new(Tools::new(ws)), release: Release::default() });
    ws.add_feature(me.clone());
    ws.put_policy(Arc::new(ToolPolicy::new(me.tools.clone())));
    ws.services.put(me.clone());
    me.register(registry);
    me
}

fn arg(call: &Call, index: usize) -> &Value {
    call.args.at(index)
}

fn id_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

impl ToolsFeature {
    fn register(&self, registry: &mut Registry) {
        let tools = self.tools.clone();
        registry.answer("botTools", {
            let tools = tools.clone();
            move |call| tools.bot_tools(&call.ws, id_of(arg(call, 0)))
        });
        registry.answer("setBotToolPolicy", {
            let tools = tools.clone();
            move |call| {
                let options = if arg(call, 3).is_null() { json!({}) } else { arg(call, 3).clone() };
                tools.set_bot_tool_policy(&call.ws, id_of(arg(call, 0)), arg(call, 1), arg(call, 2), &options)
            }
        });
        registry.answer("hostToolPolicy", |call| {
            let state = call.ws.read();
            if bk_base::json::truthy(arg(call, 0)) { Tools::host_tool_policy_for_family(&state, arg(call, 0)) } else { Ok(Tools::host_tool_policy(&state)) }
        });
        registry.answer("setHostToolPolicy", |call| Tools::set_host_tool_policy(&call.ws, arg(call, 0), arg(call, 1), false, None));
        registry.answer("permissionsOverview", {
            let tools = tools.clone();
            move |call| tools.permissions_overview(&call.ws)
        });
        registry.answer("routineToolScopes", {
            let tools = tools.clone();
            move |call| tools.routine_tool_scopes(&call.ws.read(), arg(call, 0))
        });
        registry.answer("setRoutineToolScope", {
            let tools = tools.clone();
            move |call| tools.set_routine_tool_scope(&call.ws, arg(call, 0), arg(call, 1), arg(call, 2))
        });
        registry.answer("spaceToolScopes", {
            let tools = tools.clone();
            move |call| tools.space_tool_scopes(&call.ws.read(), arg(call, 0))
        });
        registry.answer("setSpaceToolScope", {
            let tools = tools.clone();
            move |call| tools.set_space_tool_scope(&call.ws, arg(call, 0), arg(call, 1), arg(call, 2))
        });
        for (method, value) in [("setBackgroundSync", "setting"), ("setSourceRecordTypes", "recordTypes")] {
            let release = self.release.clone();
            registry.answer(method, move |call| {
                let req = request(call, value);
                let changed = if method == "setBackgroundSync" { set_background_sync(call, &req)? } else { set_source_record_types(&call.ws, &req)? };
                if let Some(release) = release.get() {
                    release();
                }
                Ok(changed)
            });
        }
    }

    /// What is called once a source's background use or record types changed.
    pub fn release_with(&self, release: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.release.set(release);
    }

    /// Stripe Link was signed in. See [`Tools::on_link_wallet_connected`].
    pub fn link_wallet_connected(&self, ws: &Arc<Workspace>) -> Result<bool> {
        Tools::on_link_wallet_connected(ws)
    }

    /// Stripe Link was signed out. See [`Tools::on_link_wallet_disconnected`].
    pub fn link_wallet_disconnected(&self, ws: &Arc<Workspace>) -> Result<bool> {
        Tools::on_link_wallet_disconnected(ws)
    }

    /// The host's choice for payments, as Link asks it.
    pub fn payments_policy(&self, ws: &Arc<Workspace>) -> Result<Value> {
        Tools::host_tool_policy_for_family(&ws.read(), &json!("payments"))
    }

    /// A bot was copied: the copy has its policy.
    pub fn bot_copied(&self, state: &mut State, from: &str, to: &str) {
        self.tools.copy_bot_tool_policies(state, from, to);
    }

    /// A Space was deleted: its scopes go.
    pub fn space_deleted(&self, state: &mut State, id: &str) {
        self.tools.clear_space_tool_scopes(state, id);
    }
}

impl Feature for ToolsFeature {
    /// The policies and usage the database keeps are also in the state, under `toolPolicies` and
    /// `toolUsage`, as the apps' snapshot has them.
    fn migrate(&self, state: &mut State) {
        let data = self.tools.data();
        let mut policies = data.all_bot_policies();
        let (routines, spaces) = data.all_scope_policies();
        if !routines.is_empty() {
            policies.insert("routines".into(), Value::Object(routines));
        }
        if !spaces.is_empty() {
            policies.insert("spaces".into(), Value::Object(spaces));
        }
        if !policies.is_empty() {
            *state.key_mut("toolPolicies") = Value::Object(policies);
        }
        let usage = data.all_usage();
        if !usage.is_empty() {
            *state.key_mut("toolUsage") = Value::Object(usage);
        }
    }

    fn start(&self, ws: &Arc<Workspace>) {
        if let Err(error) = self.tools.rebuild_catalog(ws, ws.version(), now_ms(), &[]) {
            tracing::warn!(%error, "the tool catalog was not built");
        }
        if let Err(error) = self.tools.data().backfill_fts() {
            tracing::warn!(%error, "the tool search index was not filled");
        }
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        self.tools.clear_routine_tool_scopes(state, chats);
    }

    fn bot_goes(&self, _ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        self.tools.delete_bot_tool_policies(state, bot);
    }
}

/// What a call to change a source setting asks for: an object as the first argument, or the three
/// arguments (`kind`, `id`, and what to set under `key`).
fn request(call: &Call, key: &str) -> Value {
    let first = arg(call, 0);
    if first.is_object() {
        return first.clone();
    }
    let mut out = json!({"kind": first.clone(), "id": arg(call, 1).clone()});
    out.put(key, arg(call, 2).clone());
    out
}

fn kind_of(req: &Value) -> String {
    let kind = req.at("kind");
    if bk_base::json::truthy(kind) { js::trim(&js::string(kind)).to_lowercase() } else { String::new() }
}

/// The first of two that is not null or missing.
fn first<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    if a.is_null() { b } else { a }
}

fn texty(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::trim(&js::string(value)).to_lowercase() } else { String::new() }
}

/// Finds a configured MCP server and changes its record. Gives what `change` gives.
fn change_server<T>(ws: &Arc<Workspace>, id: &str, change: impl FnOnce(&mut Value) -> T) -> Result<T> {
    let mut state = ws.write();
    let known = state.key("mcpServers").as_array().is_some_and(|servers| servers.iter().any(|server| server.text("id") == Some(id)));
    if !known {
        return Err(Error::new("This MCP server no longer exists."));
    }
    let server = state.key_mut("mcpServers").as_array_mut().and_then(|servers| servers.iter_mut().find(|server| server.text("id") == Some(id)));
    server.map(change).ok_or_else(|| Error::new("This MCP server no longer exists."))
}

/// Allows or denies a connector in turns nobody watches.
fn set_background_sync(call: &Call, req: &Value) -> Result<Value> {
    let ws = &call.ws;
    let kind = kind_of(req);
    let setting = normalize_background_sync(first(req.at("value"), req.at("setting")))?;
    match kind.as_str() {
        "mcp" => {
            let id = req.text("id").map(js::trim).unwrap_or_default().to_owned();
            if id.is_empty() {
                return Err(Error::new("Choose an MCP server."));
            }
            change_server(ws, &id, |server| match setting {
                None => server.drop_field("backgroundSync"),
                Some(setting) => server.put("backgroundSync", setting),
            })?;
            tell_access_changed(ws);
            Ok(json!({"kind": "mcp", "id": id, "setting": setting.unwrap_or("allow")}))
        }
        "mac" => {
            let source = {
                let raw = if bk_base::json::truthy(req.at("source")) { req.at("source") } else { req.at("id") };
                texty(raw)
            };
            if source != "imessage" && source != "mail" {
                return Err(Error::new("Unknown Mac source."));
            }
            // A paired owner may stop access. Only the person at this Mac can enable it.
            let setting = setting.unwrap_or("deny");
            if !call.caller.is_owner() || (setting == "allow" && !call.caller.is_local()) {
                return Err(Error::new("Allow background reads on this Mac in Settings › MCP servers."));
            }
            change_sync(ws, "mac", &source, setting)?;
            Ok(json!({"kind": "mac", "id": source, "source": source, "setting": setting}))
        }
        "composio" => {
            let slug = normalize_toolkit_slug(first(req.at("slug"), req.at("id")));
            if slug.is_empty() {
                return Err(Error::new("Choose a Composio toolkit."));
            }
            let setting = setting.unwrap_or("allow");
            change_sync(ws, "composio", &slug, setting)?;
            Ok(json!({"kind": "composio", "id": slug, "slug": slug, "setting": setting}))
        }
        _ => Err(Error::new("Choose an MCP server, Mac source, or Composio toolkit.")),
    }
}

fn change_sync(ws: &Arc<Workspace>, kind: &str, id: &str, setting: &str) -> Result<()> {
    {
        let mut state = ws.write();
        // Never let a stale permission dialog restore access after the source was turned off.
        if kind == "mac" && setting == "allow" && !matches!(state.settings().at("macTools").text(id), Some("read" | "interact")) {
            return Err(Error::new("Turn on this Mac tool before allowing background reads."));
        }
        let current = state.settings().at("backgroundSync").clone();
        let current = if current.is_null() { default_background_sync() } else { current };
        let mut next = current.at(kind).as_object().cloned().unwrap_or_default();
        next.insert(id.to_owned(), setting.into());
        let field = background_sync_field(&json!({kind: next}), &current)?;
        state.settings_mut().put("backgroundSync", field);
    }
    tell_access_changed(ws);
    Ok(())
}

/// Limits what a connection reads in the background to some kinds of records.
pub fn set_source_record_types(ws: &Arc<Workspace>, req: &Value) -> Result<Value> {
    let kind = kind_of(req);
    let record_types = normalize_record_types(first(req.at("recordTypes"), req.at("value")))?;
    match kind.as_str() {
        "mcp" => {
            let id = req.text("id").map(js::trim).unwrap_or_default().to_owned();
            if id.is_empty() {
                return Err(Error::new("Choose an MCP server."));
            }
            change_server(ws, &id, |server| match &record_types {
                None => server.drop_field("recordTypes"),
                Some(types) => server.put("recordTypes", types.clone()),
            })?;
            tell_access_changed(ws);
            Ok(json!({"kind": "mcp", "id": id, "recordTypes": record_types}))
        }
        "composio" | "mac" => {
            let slug = normalize_toolkit_slug(first(req.at("slug"), req.at("id")));
            if slug.is_empty() {
                return Err(Error::new("Choose a connection."));
            }
            {
                let mut state = ws.write();
                let current = state.settings().at("sourceRecordTypes").clone();
                let current = if current.is_null() { default_source_record_types() } else { current };
                let field = source_record_types_field(&json!({kind.as_str(): {slug.clone(): record_types.clone()}}), &current)?;
                state.settings_mut().put("sourceRecordTypes", field);
            }
            tell_access_changed(ws);
            let mut out = json!({"kind": kind, "id": slug});
            if kind == "composio" {
                out.put("slug", slug.clone());
            }
            out.put("recordTypes", record_types);
            Ok(out)
        }
        _ => Err(Error::new("Choose an MCP server, Mac source, or Composio toolkit.")),
    }
}
