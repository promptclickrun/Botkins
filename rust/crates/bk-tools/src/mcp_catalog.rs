//! Each MCP server's last good tool list, kept in the workspace database (`mcp_tool_catalog`,
//! `mcp_server_state`, `mcp_tool_catalog_fts`) and mirrored in memory.
//!
//! A turn's MCP tools come from here, never from whether a connection is up: a cold, slow or
//! idle-closed server keeps its tools listed, and only a call needs the connection. Rows change on a
//! successful list and when a server goes. A failed list changes nothing but the server's state, which
//! tells Settings why and backs background work off.
//!
//! Follows desktop/desktop/mcp-tool-catalog.mjs and the MCP parts of workspace-sqlite.mjs.

use std::sync::Arc;

use bk_base::{Json, Map, Value, js, json};
use bk_state::Store;
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

/// Rows older than this get a list in the background at the next turn that uses the server.
pub const STALE_LIST_MS: i64 = 24 * 60 * 60_000;
const MAX_ERROR: usize = 160;
const BACKOFF_MS: f64 = 30_000.0;
const MAX_BACKOFF_MS: f64 = 10.0 * 60_000.0;
/// Failures that say nothing about whether the server is up (a bad argument, a tool it dropped).
const NO_BACKOFF: [&str; 2] = ["mcp_protocol", "mcp_tool_missing"];

static NOT_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("a fixed pattern"));

/// A server's or tool's name as it goes in a Botkins tool name: letters, digits, `_` and `-`.
fn slug(text: &str) -> String {
    let replaced = NOT_NAME.replace_all(text, "_");
    let trimmed = replaced.trim_matches('_');
    if trimmed.is_empty() { "x".into() } else { trimmed.to_owned() }
}

/// How the Botkins names of a server's tools begin (a long one may be cut short within it).
pub fn proxy_prefix(server: &str) -> String {
    format!("{}__", slug(server))
}

/// A Botkins tool's name for a server's tool: letters, digits, `_` and `-`, 64 at most, the same each time.
pub fn proxy_name(server: &str, tool: &str) -> String {
    let name = format!("{}{}", proxy_prefix(server), slug(tool));
    if js::len(&name) <= 64 {
        return name;
    }
    let digest: String = Sha256::digest(format!("{server}\0{tool}").as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}_{}", js::head(&name, 55), &digest[..8])
}

static SEPARATORS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[_-]+").expect("a fixed pattern"));

/// How long background work waits after `failures` in a row: 30 s × 2^(n-1), at most 10 minutes,
/// within ±20%. `random` is a number from 0 up to 1.
pub fn backoff_ms(failures: i64, random: f64) -> i64 {
    let base = (BACKOFF_MS * 2f64.powi((failures - 1).max(0) as i32)).min(MAX_BACKOFF_MS);
    js::round(base * (0.8 + 0.4 * random)) as i64
}

fn words(text: &str) -> &'static str {
    match text {
        "mcp_unreachable" => "unreachable",
        "mcp_auth" => "needs sign-in",
        "mcp_timeout" => "timing out",
        _ => "failing",
    }
}

fn clock_time(at: i64) -> String {
    let moment = bk_base::time::in_zone(at, None);
    format!("{:02}:{:02}", moment.hour(), moment.minute())
}

/// `text.replace(/\s+/g, " ")`.
fn spaced(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut gap = false;
    for c in text.chars() {
        if js::is_space(c) {
            gap = true;
            continue;
        }
        if gap {
            out.push(' ');
            gap = false;
        }
        out.push(c);
    }
    if gap {
        out.push(' ');
    }
    out
}

/// What a server said last of itself, as `mcp_server_state` keeps it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ServerState {
    pub server_id: String,
    pub server_key: String,
    pub last_list_at: Option<i64>,
    pub last_ok_at: Option<i64>,
    pub last_error: Option<String>,
    pub last_error_code: Option<String>,
    pub last_error_at: Option<i64>,
    pub failures: i64,
    pub next_retry_at: Option<i64>,
    pub fail_key: Option<String>,
}

impl ServerState {
    /// The row as JSON, with the column names.
    pub fn to_json(&self) -> Value {
        json!({
            "server_id": self.server_id,
            "server_key": self.server_key,
            "last_list_at": self.last_list_at,
            "last_ok_at": self.last_ok_at,
            "last_error": self.last_error,
            "last_error_code": self.last_error_code,
            "last_error_at": self.last_error_at,
            "failures": self.failures,
            "next_retry_at": self.next_retry_at,
            "fail_key": self.fail_key,
        })
    }
}

/// Why a configured server has no tool in a turn, for a search that names its family. `tools` is
/// what its catalog rows hold, nothing when it was never listed.
pub fn unavailable_reason(tools: Option<&[Value]>, state: Option<&ServerState>, enabled: bool, off: bool) -> String {
    if !enabled {
        return "switched off in Settings > MCP servers".into();
    }
    if off {
        return "off for this bot".into();
    }
    let code = state.and_then(|state| state.last_error_code.as_deref()).filter(|code| !code.is_empty());
    let why = match (state, code) {
        (Some(state), Some(code)) => {
            let since = state.last_error_at.filter(|at| *at != 0).map(clock_time).unwrap_or_default();
            let mut why = words(code).to_owned();
            if !since.is_empty() {
                why.push_str(" since ");
                why.push_str(&since);
            }
            if let Some(error) = state.last_error.as_deref().filter(|error| !error.is_empty()) {
                why.push_str(": ");
                why.push_str(js::head(error, MAX_ERROR));
            }
            why
        }
        _ => String::new(),
    };
    let tail = if why.is_empty() { String::new() } else { format!(" ({why})") };
    match tools {
        None => format!("no tools listed yet{tail}"),
        Some([]) => "it lists no tools".into(),
        Some(_) => format!("its tools aren't available in this turn{tail}"),
    }
}

/// What is kept of a tool: what a turn and a view need, never the rest of `_meta`.
pub fn stored_definition(tool: &Value) -> Value {
    let mut meta = Map::new();
    if tool.at("_meta").at("ui").is_object() || tool.at("_meta").at("ui").is_array() {
        meta.insert("ui".into(), tool.at("_meta").at("ui").clone());
    }
    if let Some(uri) = tool.at("_meta").text("ui/resourceUri") {
        meta.insert("ui/resourceUri".into(), uri.into());
    }
    let mut out = Map::new();
    out.insert("name".into(), tool.at("name").clone());
    for key in ["title", "description"] {
        if let Some(text) = tool.text(key) {
            out.insert(key.into(), text.into());
        }
    }
    let schema = tool.at("inputSchema");
    out.insert("inputSchema".into(), if schema.is_object() || schema.is_array() { schema.clone() } else { json!({"type": "object", "properties": {}}) });
    for key in ["outputSchema", "annotations"] {
        if tool.at(key).is_object() || tool.at(key).is_array() {
            out.insert(key.into(), tool.at(key).clone());
        }
    }
    if !meta.is_empty() {
        out.insert("_meta".into(), Value::Object(meta));
    }
    Value::Object(out)
}

fn search_text(proxy: &str, definition: &Value) -> String {
    let mut parts = vec![proxy.to_owned(), SEPARATORS.replace_all(proxy, " ").into_owned(), definition.text("title").unwrap_or_default().to_owned()];
    parts.push(js::head(definition.text("description").unwrap_or_default(), 500).to_owned());
    if let Some(props) = definition.at("inputSchema").at("properties").as_object() {
        for (key, value) in props {
            parts.push(key.clone());
            parts.push(value.text("description").map(|text| js::head(text, 200).to_owned()).unwrap_or_default());
        }
    }
    parts.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
}

/// How the catalog knows a server: its id, the hash of its settings, its name and its family.
#[derive(Clone, Debug)]
pub struct Ident<'a> {
    pub id: &'a str,
    pub key: &'a str,
    pub name: &'a str,
    pub family: &'a str,
}

struct Entry {
    key: String,
    name: String,
    family: String,
    listed_at: i64,
    tools: Vec<Value>,
}

#[derive(Default)]
struct Held {
    servers: IndexMap<String, Entry>,
    states: IndexMap<String, ServerState>,
}

/// Builds the name a server's tool has in the registry from the server id and the tool name.
type Namer = Box<dyn Fn(&str, &str) -> String + Send + Sync>;

/// The MCP servers' tool lists and states.
pub struct McpCatalog {
    store: Option<Arc<Store>>,
    proxy: Namer,
    held: Mutex<Held>,
}

impl McpCatalog {
    /// Loads what the database has. `proxy(server name, tool name)` is the name the model calls a tool by.
    pub fn new(store: Option<Arc<Store>>, proxy: impl Fn(&str, &str) -> String + Send + Sync + 'static) -> Self {
        let catalog = Self { store, proxy: Box::new(proxy), held: Mutex::new(Held::default()) };
        catalog.load();
        catalog
    }

    /// Reads every stored row again.
    pub fn load(&self) {
        let mut held = Held::default();
        if let Some(store) = &self.store {
            let tools = store
                .with(|db| {
                    let mut statement = db.prepare_cached(
                        "SELECT server_id, server_key, server_name, tool_name, proxy_name, family, short_description, definition_json, hash, listed_at FROM mcp_tool_catalog ORDER BY server_id, tool_name",
                    )?;
                    statement
                        .query_map([], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(5)?, row.get::<_, String>(7)?, row.get::<_, i64>(9)?))
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap_or_default();
            for (server_id, server_key, server_name, family, definition, listed_at) in tools {
                let Ok(definition) = serde_json::from_str::<Value>(&definition) else { continue };
                let entry =
                    held.servers.entry(server_id).or_insert_with(|| Entry { key: server_key, name: server_name, family, listed_at: 0, tools: Vec::new() });
                entry.tools.push(definition);
                entry.listed_at = entry.listed_at.max(listed_at);
            }
            let states = store
                .with(|db| {
                    let mut statement = db.prepare_cached(
                        "SELECT server_id, server_key, last_list_at, last_ok_at, last_error, last_error_code, last_error_at, failures, next_retry_at, fail_key FROM mcp_server_state ORDER BY server_id",
                    )?;
                    statement
                        .query_map([], |row| {
                            Ok(ServerState {
                                server_id: row.get(0)?,
                                server_key: row.get(1)?,
                                last_list_at: row.get(2)?,
                                last_ok_at: row.get(3)?,
                                last_error: row.get(4)?,
                                last_error_code: row.get(5)?,
                                last_error_at: row.get(6)?,
                                failures: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
                                next_retry_at: row.get(8)?,
                                fail_key: row.get(9)?,
                            })
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap_or_default();
            for state in states {
                held.states.insert(state.server_id.clone(), state);
            }
        }
        // A server that listed no tools has a state row and no tool rows: it was still listed.
        let unlisted: Vec<(String, ServerState)> = held
            .states
            .iter()
            .filter(|(id, state)| !held.servers.contains_key(*id) && state.last_list_at.is_some_and(|at| at != 0))
            .map(|(id, state)| (id.clone(), state.clone()))
            .collect();
        for (id, state) in unlisted {
            held.servers.insert(
                id.clone(),
                Entry { key: state.server_key.clone(), name: id, family: String::new(), listed_at: state.last_list_at.unwrap_or(0), tools: Vec::new() },
            );
        }
        *self.held.lock() = held;
    }

    /// The stored definitions of a server's tools, nothing when it was never listed.
    pub fn tools_for(&self, id: &str) -> Option<Vec<Value>> {
        self.held.lock().servers.get(id).map(|entry| entry.tools.clone())
    }

    pub fn has(&self, id: &str) -> bool {
        self.held.lock().servers.contains_key(id)
    }

    /// Whether the rows were listed under other settings than `key` (still served until a list succeeds).
    pub fn stale(&self, id: &str, key: &str) -> bool {
        self.held.lock().servers.get(id).is_some_and(|entry| entry.key != key)
    }

    /// Whether the last good list is older than [`STALE_LIST_MS`].
    pub fn old(&self, id: &str, now: i64) -> bool {
        self.held.lock().servers.get(id).is_some_and(|entry| now - entry.listed_at > STALE_LIST_MS)
    }

    pub fn state(&self, id: &str) -> Option<ServerState> {
        self.held.lock().states.get(id).cloned()
    }

    /// Every server there are rows or a state for.
    pub fn ids(&self) -> Vec<String> {
        let held = self.held.lock();
        let mut ids: Vec<String> = held.servers.keys().cloned().collect();
        ids.extend(held.states.keys().filter(|id| !held.servers.contains_key(*id)).cloned());
        ids
    }

    /// A successful tools/list of a server: the tools it returned replace its rows (what it no longer
    /// returns is deleted), in one transaction.
    pub fn replace(&self, ident: &Ident, tools: &Value, at: i64) {
        let mut seen: Vec<String> = Vec::new();
        let mut definitions = Vec::new();
        let mut rows = Vec::new();
        for tool in tools.as_array().map(Vec::as_slice).unwrap_or_default() {
            let Some(name) = tool.text("name").filter(|name| !name.is_empty() && !seen.iter().any(|seen| seen == name)) else { continue };
            seen.push(name.to_owned());
            let definition = stored_definition(tool);
            let text = js::stringify(&definition);
            let proxy = (self.proxy)(ident.name, name);
            let short = {
                let source = [definition.text("description"), definition.text("title")].into_iter().flatten().find(|text| !text.is_empty()).unwrap_or(name);
                js::head(&spaced(source), 200).to_owned()
            };
            let hash: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
            rows.push((name.to_owned(), proxy.clone(), short, text, hash, search_text(&proxy, &definition)));
            definitions.push(definition);
        }
        let state = ServerState {
            server_id: ident.id.into(),
            server_key: ident.key.into(),
            fail_key: Some(ident.key.into()),
            last_list_at: Some(at),
            last_ok_at: Some(at),
            last_error: None,
            last_error_code: None,
            last_error_at: None,
            failures: 0,
            next_retry_at: None,
        };
        if let Some(store) = &self.store {
            let written = store.with(|db| {
                let fts: bool = db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'mcp_tool_catalog_fts'", [], |_| Ok(())).optional()?.is_some();
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let before: Vec<(String, String, String)> = {
                    let mut statement = tx.prepare("SELECT tool_name, proxy_name, hash FROM mcp_tool_catalog WHERE server_id = ?")?;
                    statement.query_map([ident.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?.collect::<rusqlite::Result<_>>()?
                };
                for (name, proxy, short, text, hash, search) in &rows {
                    tx.execute(
                        "INSERT INTO mcp_tool_catalog (server_id, server_key, server_name, tool_name, proxy_name, family, short_description, definition_json, hash, listed_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(server_id, tool_name) DO UPDATE SET
                           server_key = excluded.server_key, server_name = excluded.server_name, proxy_name = excluded.proxy_name, family = excluded.family,
                           short_description = excluded.short_description, definition_json = excluded.definition_json, hash = excluded.hash, listed_at = excluded.listed_at",
                        params![ident.id, ident.key, ident.name, name, proxy, ident.family, short, text, hash, at],
                    )?;
                    let prev = before.iter().find(|(old, _, _)| old == name);
                    if fts && prev.is_none_or(|(_, old_proxy, old_hash)| old_hash != hash || old_proxy != proxy) {
                        if let Some((_, old_proxy, _)) = prev {
                            tx.execute("DELETE FROM mcp_tool_catalog_fts WHERE proxy_name = ?", [old_proxy])?;
                        }
                        tx.execute("DELETE FROM mcp_tool_catalog_fts WHERE proxy_name = ?", [proxy])?;
                        tx.execute("INSERT INTO mcp_tool_catalog_fts (proxy_name, family, short_description, search_text) VALUES (?, ?, ?, ?)", params![proxy, ident.family, short, search])?;
                    }
                }
                for (name, proxy, _) in &before {
                    if rows.iter().any(|(kept, ..)| kept == name) {
                        continue;
                    }
                    tx.execute("DELETE FROM mcp_tool_catalog WHERE server_id = ? AND tool_name = ?", params![ident.id, name])?;
                    if fts {
                        tx.execute("DELETE FROM mcp_tool_catalog_fts WHERE proxy_name = ?", [proxy])?;
                    }
                }
                put_state(&tx, &state)?;
                tx.commit()
            });
            if let Err(error) = written {
                tracing::warn!(%error, server = ident.id, "the MCP tool list was not saved");
            }
        }
        let mut held = self.held.lock();
        held.servers
            .insert(ident.id.into(), Entry { key: ident.key.into(), name: ident.name.into(), family: ident.family.into(), listed_at: at, tools: definitions });
        held.states.insert(ident.id.into(), state);
    }

    /// A connect, list or call failed: the rows stay, the state says why, and background work backs
    /// off. Failures under other settings don't count. `reason` must already be scrubbed.
    pub fn failed(&self, id: &str, key: &str, code: &str, reason: &str, at: i64, random: f64) {
        let previous = self.held.lock().states.get(id).cloned();
        let prev = previous.clone().unwrap_or_default();
        let same_settings =
            prev.fail_key.as_deref().or((!prev.server_key.is_empty() || previous.is_some()).then_some(prev.server_key.as_str())).unwrap_or(key) == key;
        let before = if same_settings { prev.failures } else { 0 };
        let counts = !NO_BACKOFF.contains(&code);
        let failures = if counts { before + 1 } else { before };
        let state = ServerState {
            server_id: id.into(),
            server_key: if previous.is_some() { prev.server_key.clone() } else { key.into() },
            fail_key: Some(key.into()),
            last_error: Some(js::head(&spaced(reason), MAX_ERROR).to_owned()),
            last_error_code: Some(code.into()),
            last_error_at: Some(at),
            failures,
            next_retry_at: if counts {
                Some(at + backoff_ms(failures, random))
            } else if same_settings {
                prev.next_retry_at
            } else {
                None
            },
            ..prev
        };
        self.held.lock().states.insert(id.into(), state.clone());
        self.put(&state);
    }

    /// Whether background work for a server under these settings waits: its retry time is still ahead.
    pub fn backing_off(&self, id: &str, key: &str, at: i64) -> bool {
        let held = self.held.lock();
        let Some(state) = held.states.get(id) else { return false };
        let Some(next) = state.next_retry_at.filter(|next| *next != 0) else { return false };
        let counted = state.fail_key.as_deref().unwrap_or(&state.server_key);
        counted == key && next > at
    }

    /// A call or connect succeeded.
    pub fn ok(&self, id: &str, key: &str, at: i64) {
        let previous = self.held.lock().states.get(id).cloned();
        if let Some(prev) = &previous
            && prev.failures == 0
            && prev.last_ok_at.is_some_and(|ok| ok != 0 && at - ok < 60_000)
        {
            return;
        }
        let prev = previous.clone().unwrap_or_default();
        let state = ServerState {
            server_id: id.into(),
            server_key: if previous.is_some() { prev.server_key.clone() } else { key.into() },
            fail_key: Some(key.into()),
            last_ok_at: Some(at),
            failures: 0,
            last_error: None,
            last_error_code: None,
            last_error_at: None,
            next_retry_at: None,
            ..prev
        };
        self.held.lock().states.insert(id.into(), state.clone());
        self.put(&state);
    }

    fn put(&self, state: &ServerState) {
        if let Some(store) = &self.store
            && let Err(error) = store.with(|db| put_state(db, state))
        {
            tracing::warn!(%error, "the MCP server state was not saved");
        }
    }

    /// One tool the server disowned goes, when its list couldn't be fetched again. Settings that
    /// changed meanwhile keep their rows.
    pub fn drop_tool(&self, id: &str, key: &str, tool: &str) {
        {
            let mut held = self.held.lock();
            let Some(entry) = held.servers.get_mut(id).filter(|entry| entry.key == key && entry.tools.iter().any(|known| known.text("name") == Some(tool)))
            else {
                return;
            };
            entry.tools.retain(|known| known.text("name") != Some(tool));
        }
        if let Some(store) = &self.store {
            let gone = store.with(|db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let proxy: Option<String> = tx
                    .query_row("SELECT proxy_name FROM mcp_tool_catalog WHERE server_id = ? AND tool_name = ?", params![id, tool], |row| row.get(0))
                    .optional()?;
                if let Some(proxy) = proxy {
                    tx.execute("DELETE FROM mcp_tool_catalog WHERE server_id = ? AND tool_name = ?", params![id, tool])?;
                    tx.execute("DELETE FROM mcp_tool_catalog_fts WHERE proxy_name = ?", [proxy]).ok();
                }
                tx.commit()
            });
            if let Err(error) = gone {
                tracing::warn!(%error, "an MCP tool row was not removed");
            }
        }
    }

    /// A server is removed: its rows and its state go.
    pub fn remove(&self, id: &str) {
        {
            let mut held = self.held.lock();
            held.servers.shift_remove(id);
            held.states.shift_remove(id);
        }
        if let Some(store) = &self.store {
            let gone = store.with(|db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let proxies: Vec<String> = {
                    let mut statement = tx.prepare("SELECT proxy_name FROM mcp_tool_catalog WHERE server_id = ?")?;
                    statement.query_map([id], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?
                };
                for proxy in proxies {
                    tx.execute("DELETE FROM mcp_tool_catalog_fts WHERE proxy_name = ?", [proxy]).ok();
                }
                tx.execute("DELETE FROM mcp_tool_catalog WHERE server_id = ?", [id])?;
                tx.execute("DELETE FROM mcp_server_state WHERE server_id = ?", [id])?;
                tx.commit()
            });
            if let Err(error) = gone {
                tracing::warn!(%error, "an MCP server's rows were not removed");
            }
        }
    }

    /// Every server whose id starts so (a plugin's servers, `plugin-mcp:<pluginId>:`).
    pub fn remove_prefix(&self, prefix: &str) {
        for id in self.ids() {
            if id.starts_with(prefix) {
                self.remove(&id);
            }
        }
    }

    /// The name a server has in the catalog, for the one place that shows it.
    pub fn name_of(&self, id: &str) -> Option<String> {
        self.held.lock().servers.get(id).map(|entry| entry.name.clone())
    }

    /// The family a server's tools are in.
    pub fn family_of(&self, id: &str) -> Option<String> {
        self.held.lock().servers.get(id).map(|entry| entry.family.clone())
    }
}

fn put_state(db: &rusqlite::Connection, state: &ServerState) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO mcp_server_state (server_id, server_key, last_list_at, last_ok_at, last_error, last_error_code, last_error_at, failures, next_retry_at, fail_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(server_id) DO UPDATE SET
           server_key = excluded.server_key, last_list_at = excluded.last_list_at, last_ok_at = excluded.last_ok_at, last_error = excluded.last_error,
           last_error_code = excluded.last_error_code, last_error_at = excluded.last_error_at, failures = excluded.failures, next_retry_at = excluded.next_retry_at, fail_key = excluded.fail_key",
        params![
            state.server_id,
            state.server_key,
            state.last_list_at,
            state.last_ok_at,
            state.last_error,
            state.last_error_code,
            state.last_error_at,
            state.failures,
            state.next_retry_at,
            state.fail_key
        ],
    )
    .map(drop)
}
