//! The workspace's tools and what is saved of them: the catalog, the host's and each bot's policy,
//! the scopes of routines and Spaces, and how often a bot used each tool.
//!
//! Follows the tool parts of desktop/desktop/workspace.mjs. Every method that changes something
//! says so in its name, and the calls the apps make (`botTools`, `setBotToolPolicy`, ...) are
//! registered by [`crate::install`] on top of these.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Begin, Turn, Workspace, rules};
use bk_state::{Chat, Doc, Run, State};
use parking_lot::RwLock;
use regex::Regex;
use std::sync::LazyLock;

use crate::{
    data::{CatalogRow, Data},
    decide::{Listing, Lookup, Scene, Task, listing_policies},
    families::{
        CONNECTOR_SCOPE_TARGETS, LINK_WALLET_AUTO_REASON, empty_bot_policy, families, family_for_tool, is_mcp_server_family, mcp_server_family_id,
        mcp_server_slug, normalize_family_id, normalize_host_policy, normalize_setting_value, resolve_bot_tool_setting, resolve_host_family_setting,
        resolve_mcp_server_setting,
    },
    mcp_catalog::proxy_name,
    scope::{normalize_scope_level, normalize_scope_target, parent_family_for_scope_target, sanitize_scope_policy_map},
    summary::{build_catalog_entry, summarize_bot_tools},
    view::view,
};

static TOOL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[a-z0-9_.:-]+$").expect("a fixed pattern"));

/// The catalog as it was last built, kept in memory so a listing need not read the database.
#[derive(Default)]
struct Memo {
    entries: Vec<Value>,
    by_name: HashMap<String, Value>,
}

type Catalog = Box<dyn Fn(&Workspace) -> Vec<Value> + Send + Sync>;

/// The tools of one workspace.
pub struct Tools {
    pub(crate) data: Data,
    memo: RwLock<Memo>,
    catalog: std::sync::OnceLock<Catalog>,
    /// Whether the catalog was made with a bot to ask the features as: before the first bot there is none.
    probed: std::sync::atomic::AtomicBool,
}

/// The saved policies a decision reads, from the database and the state it is given.
pub struct Reads<'a> {
    pub data: &'a Data,
    pub state: &'a State,
}

impl Lookup for Reads<'_> {
    fn bot(&self, bot: &str) -> Value {
        if bot.is_empty() || bot == "routines" || bot == "spaces" { empty_bot_policy() } else { self.data.bot_policy(bot) }
    }

    fn host(&self) -> Value {
        normalize_host_policy(self.state.key("hostToolPolicy"))
    }

    fn routine_scope(&self, routine: &str) -> Value {
        self.data.scope_policy("routine", js::trim(routine))
    }

    fn space_scope(&self, space: &str) -> Value {
        self.data.scope_policy("space", js::trim(space))
    }
}

fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::trim(&js::string(value)).to_owned() }
}

/// Whether a setting argument clears the choice: nothing, null or "default".
fn clears(setting: &Value) -> bool {
    setting.is_null() || setting == "default"
}

fn mac_level(settings: &Value, tool: &str) -> &'static str {
    let saved = settings.at("macTools");
    let saved = if saved.is_object() { saved } else { &Value::Null };
    ["off", "read", "interact"].into_iter().find(|level| saved.at(tool) == *level).unwrap_or("off")
}

impl Tools {
    /// The tools of a workspace. Builds nothing yet: see [`Tools::rebuild_catalog`].
    pub fn new(ws: &Workspace) -> Self {
        Self { data: Data::new(ws.store().clone()), memo: RwLock::new(Memo::default()), catalog: Default::default(), probed: Default::default() }
    }

    /// The host lists the tools whose availability in a turn depends on installed devices
    /// or sign-in separately. Only descriptions are added. This grants no access.
    pub fn set_catalog_extras(&self, catalog: impl Fn(&Workspace) -> Vec<Value> + Send + Sync + 'static) {
        let _ = self.catalog.set(Box::new(catalog));
    }

    /// The tables.
    pub fn data(&self) -> &Data {
        &self.data
    }

    // ── catalog ─────────────────────────────────────────────────────────────────────────────────

    /// Every tool the features give a turn nobody is in, as their JSON views, each name once.
    ///
    /// The features are asked as for a stopped turn with `catalog` set in `turn.state().more`, so a
    /// feature that lists differently for a catalog (everything it could ever give) can say so.
    pub fn collect_live_tool_definitions(&self, ws: &Arc<Workspace>) -> Vec<Value> {
        let bot = ws.read().bots().first().map_or_else(|| "__catalog__".to_owned(), |bot| bot.id.clone());
        let chat = Chat::from_map(json!({"id": "__catalog_chat__", "botId": bot, "messages": []}).as_object().cloned().unwrap_or_default());
        let run = Run::from_map(json!({"id": "__catalog_run__", "chatId": "__catalog_chat__", "status": "Working"}).as_object().cloned().unwrap_or_default());
        let turn = Turn::new(
            ws,
            Begin {
                chat_id: "__catalog_chat__".into(),
                run_id: "__catalog_run__".into(),
                bot_id: bot,
                view: Some(chat),
                own_run: Some(run),
                ..Begin::default()
            },
        );
        {
            let mut state = turn.state();
            state.more.put("catalog", true);
            state.stopped = true;
            state.ended = true;
        }
        let mut seen: Vec<String> = Vec::new();
        let mut out = Vec::new();
        for source in ws.registry().tool_sources() {
            for tool in source.tools(ws, &turn) {
                if tool.name.is_empty() || seen.contains(&tool.name) {
                    continue;
                }
                seen.push(tool.name.clone());
                out.push(view(&tool));
            }
        }
        out
    }

    /// Makes the catalog match the tools there are now: the database rows, the search index and the
    /// copy in memory. `extra` are tools that no feature lists.
    pub fn rebuild_catalog(&self, ws: &Arc<Workspace>, version: &str, now: i64, extra: &[Value]) -> Result<Value> {
        self.probed.store(!ws.read().bots().is_empty(), std::sync::atomic::Ordering::Relaxed);
        let mut live = self.collect_live_tool_definitions(ws);
        let additions = self.catalog.get().map(|catalog| catalog(ws)).unwrap_or_default();
        for tool in extra.iter().chain(&additions) {
            if let Some(name) = tool.text("name").filter(|name| !name.is_empty())
                && !live.iter().any(|known| known.text("name") == Some(name))
            {
                live.push(tool.clone());
            }
        }
        let entries: Vec<Value> = live.iter().map(|tool| build_catalog_entry(tool, now)).collect();
        {
            let mut memo = self.memo.write();
            memo.by_name = entries.iter().filter_map(|entry| Some((entry.text("name")?.to_owned(), entry.clone()))).collect();
            memo.entries.clone_from(&entries);
        }
        let rows: Vec<CatalogRow> = entries.iter().filter_map(|entry| CatalogRow::from_json(entry, now)).collect();
        self.data.rebuild_catalog(&rows, Some(version))
    }

    /// A catalog made before the first bot was there lacks the tools that need one: makes it again.
    pub fn ensure_probed(&self, ws: &Arc<Workspace>) {
        if self.probed.load(std::sync::atomic::Ordering::Relaxed) || ws.read().bots().is_empty() {
            return;
        }
        if let Err(error) = self.rebuild_catalog(ws, ws.version(), now_ms(), &[]) {
            tracing::warn!(%error, "the tool catalog was not built");
        }
    }

    /// The catalog rows: the database's when it has any, else the copy in memory.
    pub fn catalog_entries(&self) -> Vec<Value> {
        let rows = self.data.catalog();
        if rows.is_empty() { self.memo.read().entries.clone() } else { rows.iter().map(CatalogRow::to_json).collect() }
    }

    /// The copy of the catalog in memory.
    pub fn memo_entries(&self) -> Vec<Value> {
        self.memo.read().entries.clone()
    }

    /// A tool's canonical family: the one it says, else the catalog's, else the shipped table's.
    pub fn tool_family_for(&self, name: &str, explicit: Option<&str>) -> String {
        if let Some(explicit) = explicit.filter(|family| !family.is_empty()) {
            return normalize_family_id(explicit).unwrap_or_else(|| explicit.to_owned());
        }
        if let Some(family) = self.memo.read().by_name.get(name).and_then(|entry| entry.text("family")).filter(|family| !family.is_empty()) {
            return family.to_owned();
        }
        family_for_tool(Some(name), None, None)
    }

    // ── what decisions read ─────────────────────────────────────────────────────────────────────

    /// The policies for one listing of a turn's tools.
    pub fn listing(&self, ws: &Workspace, state: &State, chat: &Chat, run: Option<&Run>, task: &Task, bot: &str) -> Listing {
        let scene = Scene::new(ws, state, chat, run, task);
        listing_policies(&scene, &Reads { data: &self.data, state }, bot)
    }

    // ── host policy ─────────────────────────────────────────────────────────────────────────────

    /// The host's default choices for tool families: `{ families: { id: { setting, auto, reason, updatedAt } } }`.
    pub fn host_tool_policy(state: &State) -> Value {
        normalize_host_policy(state.key("hostToolPolicy"))
    }

    /// A family's id, also by the name of an MCP server ("HiveAttic" is `mcp:hiveattic`).
    pub fn resolve_family_target(state: &State, raw: &Value) -> Option<String> {
        let text = text_of(raw);
        if text.is_empty() {
            return None;
        }
        if let Some(direct) = normalize_family_id(&text) {
            return Some(direct);
        }
        let needle = mcp_server_slug(&text);
        state.key("mcpServers").as_array().into_iter().flatten().find_map(|server| {
            let name = server.text("name").filter(|name| !name.is_empty())?;
            (name.to_lowercase() == text.to_lowercase() || mcp_server_slug(name) == needle).then(|| mcp_server_family_id(name))
        })
    }

    /// The host's choice for one family, settled: `{ setting, source, ... }`.
    pub fn host_tool_policy_for_family(state: &State, family: &Value) -> Result<Value> {
        let raw = text_of(family);
        let resolved = Self::resolve_family_target(state, family).ok_or_else(|| Error::new(format!("Unknown tool family \"{raw}\".")))?;
        Ok(resolve_host_family_setting(&Self::host_tool_policy(state), &resolved))
    }

    /// Sets or clears the host's default for a family. An owner's call always records `auto: false`, so
    /// connecting Link never overrides it; Link passes `auto` and its reason.
    pub fn set_host_tool_policy(ws: &Arc<Workspace>, family: &Value, setting: &Value, auto: bool, reason: Option<&str>) -> Result<Value> {
        Self::change_host_tool_policy(ws, family, setting, auto, reason, |_| true)?.ok_or_else(|| Error::new("The tool policy changed."))
    }

    // An automatic policy must still be ours at the instant it changes.
    fn change_host_tool_policy(
        ws: &Arc<Workspace>,
        family: &Value,
        setting: &Value,
        auto: bool,
        reason: Option<&str>,
        change: impl FnOnce(&Value) -> bool,
    ) -> Result<Option<Value>> {
        let raw = text_of(family);
        let normalized = {
            let state = ws.read();
            let resolved = Self::resolve_family_target(&state, family).ok_or_else(|| Error::new(format!("Unknown tool family \"{raw}\".")))?;
            let normalized = if clears(setting) {
                None
            } else {
                Some(
                    normalize_setting_value(setting)
                        .ok_or_else(|| Error::new(format!("Invalid tool setting \"{}\". Use always, deferred, or off.", js::string(setting))))?,
                )
            };
            (resolved, normalized)
        };
        let (resolved, normalized) = normalized;
        let result = {
            let mut state = ws.write();
            let mut host = Self::host_tool_policy(&state);
            if !change(host.at("families").at(resolved.as_str())) {
                return Ok(None);
            }
            match normalized {
                None => {
                    host.object_mut("families").shift_remove(&resolved);
                }
                Some(setting) => {
                    let reason = reason.map(js::trim).filter(|reason| auto && !reason.is_empty());
                    host.object_mut("families").insert(resolved.clone(), json!({"setting": setting, "auto": auto, "reason": reason, "updatedAt": now_ms()}));
                }
            }
            if host.at("families").as_object().is_some_and(|families| !families.is_empty()) {
                *state.key_mut("hostToolPolicy") = host;
            } else {
                state.remove_key("hostToolPolicy");
            }
            Self::host_tool_policy_for_family(&state, &Value::String(resolved))?
        };
        tell_access_changed(ws);
        Ok(Some(result))
    }

    /// Stripe Link was signed in: payments are on demand, unless the owner chose for themselves.
    pub fn on_link_wallet_connected(ws: &Arc<Workspace>) -> Result<bool> {
        let changed = Self::change_host_tool_policy(ws, &json!("payments"), &json!("deferred"), true, Some(LINK_WALLET_AUTO_REASON), |current| {
            !bk_base::json::truthy(current) || (current.yes("auto") && (current.at("setting") != "deferred" || current.at("reason") != LINK_WALLET_AUTO_REASON))
        })?;
        Ok(changed.is_some())
    }

    /// Stripe Link was signed out: payments go back to the shipped default, but only when the sign-in
    /// is what turned them on.
    pub fn on_link_wallet_disconnected(ws: &Arc<Workspace>) -> Result<bool> {
        let changed = Self::change_host_tool_policy(ws, &json!("payments"), &Value::Null, false, None, |current| {
            current.yes("auto") && current.at("reason") == LINK_WALLET_AUTO_REASON
        })?;
        Ok(changed.is_some())
    }

    /// The effective setting of one MCP server for a bot.
    pub fn mcp_server_policy(&self, state: &State, bot: &str, server_name: &str) -> Value {
        resolve_mcp_server_setting(&Reads { data: &self.data, state }.bot(bot), server_name, Some(&Self::host_tool_policy(state)))
    }

    // ── a bot's policy ──────────────────────────────────────────────────────────────────────────

    /// What the bot's tools page shows.
    pub fn bot_tools(&self, ws: &Arc<Workspace>, bot_id: &str) -> Result<Value> {
        self.ensure_probed(ws);
        let catalog = self.catalog_entries();
        let state = ws.read();
        let bot = rules::bot(&state, bot_id)?;
        let policy = self.data.bot_policy(&bot.id);
        let usage = self.data.usage(&bot.id);
        let off: Vec<&str> = bot.extra.texts("mcpOff");
        let known = ws.get::<dyn crate::services::McpApps>();
        // Resolve the catalog id from the state already held here. Hub::identity would read it again.
        let configured = state.key("mcpServers").as_array().map(Vec::as_slice).unwrap_or_default();
        let composio = crate::background::composio_server(configured).and_then(|row| row.text("id"));
        let servers: Vec<Value> = configured
            .iter()
            .filter(|server| server.yes("enabled") && !server.text("id").is_some_and(|id| off.contains(&id)))
            .map(|server| {
                let id = server.text("id").unwrap_or_default();
                let id = if Some(id) == composio { "composio" } else { id };
                let tools = known.as_ref().and_then(|known| known.known_tools(id)).map(|tools| {
                    tools
                        .iter()
                        .map(|tool| {
                            let name = tool.text("name").unwrap_or_default();
                            let description = [tool.at("description"), tool.at("title"), tool.at("name")]
                                .into_iter()
                                .find(|value| !value.is_null())
                                .cloned()
                                .unwrap_or(Value::Null);
                            json!({"name": proxy_name(server.text("name").unwrap_or_default(), name), "description": description})
                        })
                        .collect::<Vec<_>>()
                });
                json!({"name": server.at("name").clone(), "tools": tools.unwrap_or_default()})
            })
            .collect();
        Ok(summarize_bot_tools(&bot.id, &bot.name, &catalog, &policy, &usage, &Self::host_tool_policy(&state), &Value::Array(servers)))
    }

    /// Sets a bot's choice for a family or one tool: always, deferred or off, or clears it.
    pub fn set_bot_tool_policy(&self, ws: &Arc<Workspace>, bot_id: &str, target: &Value, setting: &Value, options: &Value) -> Result<Value> {
        self.ensure_probed(ws);
        let (bot, resolved_scope, resolved_target, normalized) = {
            let catalog = self.catalog_entries();
            let state = ws.read();
            let bot = rules::bot(&state, bot_id)?.id.clone();
            let raw = text_of(target);
            if raw.is_empty() {
                return Err(Error::new("Choose a tool family or tool name."));
            }
            let clear = clears(setting);
            let normalized = if clear { None } else { normalize_setting_value(setting) };
            if !clear && normalized.is_none() {
                return Err(Error::new(format!("Invalid tool setting \"{}\". Use always, deferred, or off.", js::string(setting))));
            }
            let names: Vec<&str> = catalog.iter().filter_map(|entry| entry.text("name")).collect();
            let mut family_ids: Vec<String> = families().iter().map(|family| family.id.to_owned()).collect();
            family_ids.extend(catalog.iter().filter_map(|entry| entry.text("family")).map(str::to_owned));
            for server in state.key("mcpServers").as_array().into_iter().flatten() {
                if let Some(name) = server.text("name").filter(|name| !name.is_empty()) {
                    family_ids.push(mcp_server_family_id(name));
                }
            }
            let known_family = |id: &str| family_ids.iter().any(|family| family == id);
            let scope = options.text("scope").filter(|scope| *scope == "family" || *scope == "tool");
            let raw_value = Value::String(raw.clone());
            let family_of_raw = || Self::resolve_family_target(&state, &raw_value).or_else(|| known_family(&raw).then(|| raw.clone()));
            let (scope, resolved) = match scope {
                Some("family") => {
                    let family = family_of_raw().filter(|family| known_family(family) || is_mcp_server_family(family));
                    ("family", family.ok_or_else(|| Error::new(format!("Unknown tool family \"{raw}\".")))?)
                }
                Some(_) => {
                    if !names.contains(&raw.as_str()) && !TOOL_NAME.is_match(&raw) {
                        return Err(Error::new(format!("Unknown tool \"{raw}\".")));
                    }
                    ("tool", raw.clone())
                }
                None => match family_of_raw() {
                    Some(family) if (known_family(&family) || is_mcp_server_family(&family)) && !names.contains(&raw.as_str()) => ("family", family),
                    _ if names.contains(&raw.as_str()) => ("tool", raw.clone()),
                    _ => return Err(Error::new(format!("Unknown tool or family \"{raw}\"."))),
                },
            };
            (bot, scope, resolved, normalized)
        };
        self.data.set_bot_policy(&bot, resolved_scope, &resolved_target, normalized)?;
        {
            let mut state = ws.write();
            let all = state.key_mut("toolPolicies");
            let entry = all.object_mut(&bot);
            let bucket = entry.object_mut(if resolved_scope == "family" { "families" } else { "tools" });
            match normalized {
                None => {
                    bucket.shift_remove(&resolved_target);
                }
                Some(setting) => {
                    bucket.insert(resolved_target, setting.into());
                }
            }
            let empty = |key: &str| entry.at(key).as_object().is_none_or(Map::is_empty);
            if empty("families")
                && empty("tools")
                && let Some(map) = all.as_object_mut()
            {
                map.shift_remove(&bot);
            }
            if all.as_object().is_none_or(Map::is_empty) {
                state.remove_key("toolPolicies");
            }
        }
        // A changed policy changes which tools are always loaded and the fixed prompt line.
        tell_access_changed(ws);
        self.bot_tools(ws, &bot)
    }

    /// A deleted bot's policy, usage and the toolPolicies it had in the state go.
    pub fn delete_bot_tool_policies(&self, state: &mut State, bot: &str) {
        if bot.is_empty() {
            return;
        }
        if let Err(error) = self.data.delete_bot(bot) {
            tracing::warn!(%error, bot, "a bot's tool policy was not removed");
        }
        for key in ["toolPolicies", "toolUsage"] {
            let has = state.keys().get(key).and_then(Value::as_object).is_some_and(|map| map.contains_key(bot));
            if has && let Some(held) = state.key_mut(key).as_object_mut() {
                held.shift_remove(bot);
            }
            if state.keys().get(key).and_then(Value::as_object).is_some_and(Map::is_empty) {
                state.remove_key(key);
            }
        }
    }

    /// A cloned bot has the policy of the bot it was cloned from.
    pub fn copy_bot_tool_policies(&self, state: &mut State, from: &str, to: &str) {
        if from.is_empty() || to.is_empty() {
            return;
        }
        if let Err(error) = self.data.copy_bot(from, to) {
            tracing::warn!(%error, from, to, "a bot's tool policy was not copied");
        }
        let source = state.keys().get("toolPolicies").and_then(|all| all.get(from)).cloned();
        if let Some(source) = source {
            let copy = json!({"families": source.at("families").as_object().cloned().unwrap_or_default(), "tools": source.at("tools").as_object().cloned().unwrap_or_default()});
            if let Some(all) = state.key_mut("toolPolicies").as_object_mut() {
                all.insert(to.to_owned(), copy);
            }
        }
    }

    // ── usage ───────────────────────────────────────────────────────────────────────────────────

    /// How often a bot used each tool: `{ tool: { count, lastUsed } }`.
    pub fn tool_usage(&self, bot: &str) -> Value {
        self.data.usage(bot)
    }

    /// Counts one use of a tool.
    pub fn record_tool_usage(&self, bot: &str, tool: &str, at: i64) {
        if let Err(error) = self.data.count_use(bot, tool, at) {
            tracing::debug!(%error, "a tool use was not counted");
        }
    }

    // ── scopes of routines and Spaces ───────────────────────────────────────────────────────────

    /// The connectors a routine or a Space can scope: Mac and phone sources, the browser, MCP servers,
    /// the Composio toolkits there are choices for, and the other families.
    pub fn available_scope_connectors(state: &State) -> Vec<Value> {
        let mut list: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        let mut push = |id: &str, label: &str, kind: &str, family: Option<&str>| {
            let Some(norm) = normalize_scope_target(&Value::String(id.into())) else { return };
            if seen.contains(&norm) {
                return;
            }
            seen.push(norm.clone());
            let family = family.map(str::to_owned).or_else(|| parent_family_for_scope_target(&Value::String(norm.clone()))).unwrap_or_else(|| norm.clone());
            list.push(json!({"id": norm, "label": label, "kind": kind, "family": family}));
        };
        for (id, family, label) in CONNECTOR_SCOPE_TARGETS {
            push(id, label, if family == "mac" { "mac" } else { "phone" }, Some(family));
        }
        push("browser", "Browser", "family", Some("browser"));
        push("computerUse", "Computer use", "family", Some("computerUse"));
        push("composio", "Connected apps (Composio)", "composio", Some("composio"));
        push("mcp", "MCP servers (all)", "mcp", Some("mcp"));
        for server in state.key("mcpServers").as_array().into_iter().flatten() {
            let Some(name) = server.text("name").filter(|name| !name.is_empty()) else { continue };
            let family = mcp_server_family_id(name);
            if family == "composio" {
                continue;
            }
            push(&family, name, "mcp", Some(&family));
        }
        for slug in state.settings().at("backgroundSync").at("composio").as_object().into_iter().flat_map(Map::keys) {
            push(&format!("composio:{slug}"), &format!("Composio · {slug}"), "composio", Some("composio"));
        }
        for family in families() {
            if ["mac", "phone", "browser", "computerUse", "composio", "mcp", "secureInputs", "payments"].contains(&family.id) {
                continue;
            }
            push(family.id, family.label, "family", Some(family.id));
        }
        list
    }

    /// The most a routine may do with one connector, whatever its scope says: what its bot's policy,
    /// the host, Background Sync and the rules of unattended turns leave: "off", "read" or "write".
    pub fn routine_baseline_cap(&self, state: &State, bot_id: &str, target: &Value) -> &'static str {
        let Some(norm) = normalize_scope_target(target) else { return "off" };
        let parent = parent_family_for_scope_target(&Value::String(norm.clone())).unwrap_or_else(|| norm.clone());
        if ["phone", "secureInputs", "payments", "plugins", "scriptCommands"].contains(&parent.as_str()) {
            return "off";
        }
        let Some(bot) = state.bot(bot_id) else { return "off" };
        let policy = self.data.bot_policy(&bot.id);
        let host = Self::host_tool_policy(state);
        if resolve_bot_tool_setting(&policy, "", &parent, Some(&host)).setting == "off" {
            return "off";
        }
        let settings = state.settings();
        let sync = settings.at("backgroundSync");
        let mac_on = |source: &str| {
            cfg!(target_os = "macos") && mac_level(settings, source) != "off" && crate::background::is_mac_source_allowed_in_background(settings, source)
        };
        if norm == "mac_imessage" || norm == "mac_mail" {
            let source = if norm == "mac_mail" { "mail" } else { "imessage" };
            if !mac_on(source) {
                return "off";
            }
            return "read";
        }
        if norm == "mac" {
            return if mac_on("imessage") || mac_on("mail") { "read" } else { "off" };
        }
        if let Some(slug) = norm.strip_prefix("composio:")
            && sync.at("composio").at(slug) == "deny"
        {
            return "off";
        }
        if is_mcp_server_family(&norm) {
            let slug = norm.strip_prefix("mcp:").unwrap_or_default();
            let server = state
                .key("mcpServers")
                .as_array()
                .into_iter()
                .flatten()
                .find(|server| server.text("name").is_some_and(|name| !name.is_empty() && mcp_server_slug(name) == slug));
            if let Some(server) = server
                && (!bk_base::json::truthy(server.at("enabled"))
                    || bot.extra.texts("mcpOff").iter().any(|id| server.text("id") == Some(id))
                    || server.at("backgroundSync") == "deny")
            {
                return "off";
            }
        }
        "write"
    }

    fn find_routine<'a>(state: &'a State, id: &str) -> Option<(&'a Chat, &'a Value)> {
        state.chats().iter().find_map(|chat| {
            let entry = chat.schedules.iter().flatten().find(|entry| entry.truthy("routine"))?;
            (chat.id == id || js::string(entry.at("id")) == id).then_some((chat, entry))
        })
    }

    /// The scope of one routine, as the page lists it. `scopes` are what is saved for it.
    fn routine_view(&self, state: &State, connectors: &[Value], chat: &Chat, entry: &Value) -> Value {
        let saved = self.data.scope_policy("routine", &chat.id);
        let scopes = sanitize_scope_policy_map(&json!({chat.id.clone(): saved})).at(&chat.id).clone();
        let scopes = if scopes.is_object() { scopes } else { json!({}) };
        let bot = state.bot(&chat.bot_id);
        let mut items: Vec<Value> = connectors
            .iter()
            .map(|connector| {
                let stored = scopes.at(connector.text("id").unwrap_or_default());
                let mut item = connector.as_object().cloned().unwrap_or_default();
                item.put("scope", if stored.is_object() { stored.at("scope").clone() } else { "inherit".into() });
                item.put("updatedAt", if stored.is_object() && !stored.at("updatedAt").is_null() { stored.at("updatedAt").clone() } else { json!(0) });
                item.put("maxLevel", self.routine_baseline_cap(state, &chat.bot_id, connector.at("id")));
                Value::Object(item)
            })
            .collect();
        for (target, record) in scopes.as_object().into_iter().flatten() {
            if items.iter().any(|item| item.text("id") == Some(target)) {
                continue;
            }
            items.push(json!({
                "id": target,
                "label": target,
                "kind": "custom",
                "family": parent_family_for_scope_target(&Value::String(target.clone())).unwrap_or_else(|| target.clone()),
                "scope": record.at("scope").clone(),
                "updatedAt": record.at("updatedAt").clone(),
                "maxLevel": self.routine_baseline_cap(state, &chat.bot_id, &Value::String(target.clone())),
            }));
        }
        let name = [entry.at("name"), &Value::from(chat.title.clone())]
            .into_iter()
            .find(|value| bk_base::json::truthy(value))
            .cloned()
            .unwrap_or_else(|| "Routine".into());
        json!({
            "id": chat.id,
            "scheduleId": entry.at("id").clone(),
            "name": name,
            "botId": chat.bot_id,
            "botName": bot.map_or_else(|| chat.bot_id.clone(), |bot| bot.name.clone()),
            "enabled": entry.at("enabled") != false,
            "overrideCount": scopes.as_object().map_or(0, Map::len),
            "scopes": scopes,
            "connectors": items,
        })
    }

    /// The scopes of one routine, or of all of them as `{ routines }`.
    pub fn routine_tool_scopes(&self, state: &State, routine: &Value) -> Result<Value> {
        let connectors = Self::available_scope_connectors(state);
        if bk_base::json::truthy(routine) {
            let id = text_of(routine);
            let (chat, entry) = Self::find_routine(state, &id).ok_or_else(|| Error::new(format!("Unknown routine: {}", js::string(routine))))?;
            return Ok(self.routine_view(state, &connectors, chat, entry));
        }
        let list: Vec<Value> = state
            .chats()
            .iter()
            .filter_map(|chat| Some(self.routine_view(state, &connectors, chat, chat.schedules.iter().flatten().find(|entry| entry.truthy("routine"))?)))
            .collect();
        Ok(json!({"routines": list}))
    }

    fn space_view(&self, connectors: &[Value], space: &Value) -> Value {
        let id = space.text("id").unwrap_or_default();
        let saved = self.data.scope_policy("space", id);
        let scopes = sanitize_scope_policy_map(&json!({id: saved})).at(id).clone();
        let scopes = if scopes.is_object() { scopes } else { json!({}) };
        let mut items: Vec<Value> = connectors
            .iter()
            .map(|connector| {
                let stored = scopes.at(connector.text("id").unwrap_or_default());
                let mut item = connector.as_object().cloned().unwrap_or_default();
                item.put("scope", if stored.is_object() { stored.at("scope").clone() } else { "inherit".into() });
                item.put("updatedAt", if stored.is_object() && !stored.at("updatedAt").is_null() { stored.at("updatedAt").clone() } else { json!(0) });
                Value::Object(item)
            })
            .collect();
        for (target, record) in scopes.as_object().into_iter().flatten() {
            if items.iter().any(|item| item.text("id") == Some(target)) {
                continue;
            }
            items.push(json!({
                "id": target,
                "label": target,
                "kind": "custom",
                "family": parent_family_for_scope_target(&Value::String(target.clone())).unwrap_or_else(|| target.clone()),
                "scope": record.at("scope").clone(),
                "updatedAt": record.at("updatedAt").clone(),
            }));
        }
        json!({
            "id": id,
            "name": space.at("name").clone(),
            "builtin": space.at("builtin") == true,
            "overrideCount": scopes.as_object().map_or(0, Map::len),
            "scopes": scopes,
            "connectors": items,
        })
    }

    /// The scopes of one Space, or of all of them as `{ spaces }`.
    pub fn space_tool_scopes(&self, state: &State, space: &Value) -> Result<Value> {
        let connectors = Self::available_scope_connectors(state);
        let spaces = state.docs(bk_state::Docs::Spaces);
        if bk_base::json::truthy(space) {
            let id = text_of(space);
            let found =
                spaces.iter().find(|item| item.text("id") == Some(id.as_str())).ok_or_else(|| Error::new(format!("Unknown Space: {}", js::string(space))))?;
            return Ok(self.space_view(&connectors, found));
        }
        Ok(json!({"spaces": spaces.iter().map(|item| self.space_view(&connectors, item)).collect::<Vec<_>>()}))
    }

    /// A scope's target: a connector id, a family or an MCP server's name.
    fn resolve_scope_target(state: &State, raw: &Value) -> Option<String> {
        normalize_scope_target(raw).or_else(|| Self::resolve_family_target(state, raw))
    }

    /// Sets or clears (with "inherit") one connector scope of a routine. A scope only narrows.
    pub fn set_routine_tool_scope(&self, ws: &Arc<Workspace>, routine: &Value, target: &Value, level: &Value) -> Result<Value> {
        let id = text_of(routine);
        if id.is_empty() {
            return Err(Error::new("Choose a routine."));
        }
        let (key, target, level) = {
            let state = ws.read();
            let (chat, _) = Self::find_routine(&state, &id).ok_or_else(|| Error::new(format!("Unknown routine: {id}")))?;
            let target = Self::resolve_scope_target(&state, target)
                .ok_or_else(|| Error::new(format!("Unknown connector or tool family \"{}\".", js::string(target))))?;
            let level = normalize_scope_level(level)
                .ok_or_else(|| Error::new(format!("Invalid scope level \"{}\". Use inherit, off, read, or write.", js::string(level))))?;
            (chat.id.clone(), target, level)
        };
        let now = now_ms();
        self.data.set_scope_policy("routine", &key, &target, Some(level), now)?;
        mirror_scope(ws, "routines", &key, &target, level, now);
        tell_access_changed(ws);
        self.routine_tool_scopes(&ws.read(), &Value::String(key))
    }

    /// Sets or clears one connector scope of a Space.
    pub fn set_space_tool_scope(&self, ws: &Arc<Workspace>, space: &Value, target: &Value, level: &Value) -> Result<Value> {
        let id = text_of(space);
        if id.is_empty() {
            return Err(Error::new("Choose a Space."));
        }
        let (target, level) = {
            let state = ws.read();
            if !state.docs(bk_state::Docs::Spaces).iter().any(|item| item.text("id") == Some(id.as_str())) {
                return Err(Error::new(format!("Unknown Space: {id}")));
            }
            let target = Self::resolve_scope_target(&state, target)
                .ok_or_else(|| Error::new(format!("Unknown connector or tool family \"{}\".", js::string(target))))?;
            let level = normalize_scope_level(level)
                .ok_or_else(|| Error::new(format!("Invalid scope level \"{}\". Use inherit, off, read, or write.", js::string(level))))?;
            (target, level)
        };
        let now = now_ms();
        self.data.set_scope_policy("space", &id, &target, Some(level), now)?;
        mirror_scope(ws, "spaces", &id, &target, level, now);
        tell_access_changed(ws);
        self.space_tool_scopes(&ws.read(), &Value::String(id))
    }

    /// A deleted routine's scopes go.
    pub fn clear_routine_tool_scopes(&self, state: &mut State, ids: &[String]) {
        for id in ids.iter().map(|id| js::trim(id)).filter(|id| !id.is_empty()) {
            if let Err(error) = self.data.delete_scope_policies("routine", id) {
                tracing::warn!(%error, id, "a routine's tool scopes were not removed");
            }
            drop_scope(state, "routines", id);
        }
    }

    /// A deleted Space's scopes go.
    pub fn clear_space_tool_scopes(&self, state: &mut State, id: &str) {
        let id = js::trim(id);
        if id.is_empty() {
            return;
        }
        if let Err(error) = self.data.delete_scope_policies("space", id) {
            tracing::warn!(%error, id, "a Space's tool scopes were not removed");
        }
        drop_scope(state, "spaces", id);
    }

    /// What the Permissions screen counts.
    pub fn permissions_overview(&self, ws: &Arc<Workspace>) -> Result<Value> {
        let state = ws.read();
        let routines = self.routine_tool_scopes(&state, &Value::Null)?;
        let spaces = self.space_tool_scopes(&state, &Value::Null)?;
        let (routines, spaces) = (routines.list("routines"), spaces.list("spaces"));
        let scoped = |list: &[Value]| list.iter().filter(|item| item.at("overrideCount").as_i64().unwrap_or(0) > 0).count();
        let counts = ws.get::<dyn crate::services::PermissionCounts>();
        let recipients = counts.as_ref().map_or(0, |counts| counts.recipients(&state));
        let codes = counts.as_ref().map_or(0, |counts| counts.codes(&state));
        Ok(json!({
            "bots": {"count": state.bots().len(), "allProjects": state.settings().at("access").at("allBots") != false},
            "routines": {"count": routines.len(), "scopedCount": scoped(routines)},
            "spaces": {"count": spaces.len(), "scopedCount": scoped(spaces)},
            "recipients": {"count": recipients},
            "codes": {"count": codes},
        }))
    }
}

/// What a policy change asks of whoever keeps sessions: the tools a session was told of may differ.
pub fn tell_access_changed(ws: &Arc<Workspace>) {
    for feature in ws.every_feature() {
        feature.access_changed(ws);
    }
}

fn mirror_scope(ws: &Arc<Workspace>, kind: &str, id: &str, target: &str, level: &str, now: i64) {
    let mut state = ws.write();
    if level == "inherit" {
        drop_target(&mut state, kind, id, target);
        return;
    }
    let all = state.key_mut("toolPolicies");
    all.object_mut(kind).object_mut(id).insert(target.to_owned(), json!({"scope": level, "updatedAt": now}));
}

fn drop_target(state: &mut State, kind: &str, id: &str, target: &str) {
    let Some(all) = state.keys().get("toolPolicies").cloned() else { return };
    let mut all = all;
    if let Some(owner) = all.get_mut(kind).and_then(|bucket| bucket.get_mut(id)).and_then(Value::as_object_mut) {
        owner.shift_remove(target);
        if owner.is_empty()
            && let Some(bucket) = all.get_mut(kind).and_then(Value::as_object_mut)
        {
            bucket.shift_remove(id);
        }
    }
    finish_policies(state, all, kind);
}

fn drop_scope(state: &mut State, kind: &str, id: &str) {
    let Some(mut all) = state.keys().get("toolPolicies").cloned() else { return };
    if let Some(bucket) = all.get_mut(kind).and_then(Value::as_object_mut) {
        bucket.shift_remove(id);
    }
    finish_policies(state, all, kind);
}

fn finish_policies(state: &mut State, mut all: Value, kind: &str) {
    if all.get(kind).and_then(Value::as_object).is_some_and(Map::is_empty)
        && let Some(map) = all.as_object_mut()
    {
        map.shift_remove(kind);
    }
    if all.as_object().is_none_or(Map::is_empty) {
        state.remove_key("toolPolicies");
    } else {
        *state.key_mut("toolPolicies") = all;
    }
}

/// `Doc::to_map` for a chat, for what needs the chat as JSON.
pub fn card_of(chat: &Chat) -> Value {
    Value::Object(Doc::to_map(chat))
}
