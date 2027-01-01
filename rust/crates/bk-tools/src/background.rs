//! Background Sync: which connectors a turn nobody watches may read.
//!
//! A connector the person denied stays usable in a chat they are in. Proactive checks, routines,
//! panel refreshes and upkeep never read it: that is enforced in code, never in a prompt only.
//!
//! Follows desktop/desktop/background-sync.mjs.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use regex::Regex;
use url::Url;

/// What the apps look for to know the host has Background Sync.
pub const BACKGROUND_SYNC_CAPABILITY: &str = "background-sync-v1";
/// The Mac sources that have a setting.
pub const BACKGROUND_SYNC_MAC_SOURCES: [&str; 2] = ["imessage", "mail"];
/// The tools Composio gives for finding and running its other tools.
pub const COMPOSIO_META_TOOLS: [&str; 3] = ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS"];
/// Where Composio's MCP server is.
pub const COMPOSIO_MCP_URL: &str = "https://connect.composio.dev/mcp";
const MAX_COMPOSIO_SLUGS: usize = 200;

static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u)^[a-z0-9][a-z0-9_-]{0,63}$").expect("a fixed pattern"));
static TRAILING_SLASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/+$").expect("a fixed pattern"));

/// What `settings.backgroundSync` is when nothing was chosen.
pub fn default_background_sync() -> Value {
    json!({"mac": {}, "composio": {}})
}

/// "allow" or "deny"; nothing was chosen when there is none.
pub fn normalize_background_sync(value: &Value) -> Result<Option<&'static str>> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) if text.is_empty() => Ok(None),
        Value::String(text) if text == "allow" => Ok(Some("allow")),
        Value::String(text) if text == "deny" => Ok(Some("deny")),
        _ => Err(Error::new("Choose allow or deny for background sync.")),
    }
}

/// A Composio toolkit's slug in lowercase, or "" when it is not one.
pub fn normalize_toolkit_slug(value: &Value) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let slug = js::trim(text).to_lowercase();
    if SLUG.is_match(&slug) { slug } else { String::new() }
}

fn choice(value: &Value) -> Option<&'static str> {
    match value.as_str() {
        Some("allow") => Some("allow"),
        Some("deny") => Some("deny"),
        _ => None,
    }
}

/// Checks `settings.backgroundSync` (`{ mac, composio }`) and gives it cleaned. `value` is what was
/// asked to change; a part it leaves out stays as `current` has it.
pub fn background_sync_field(value: &Value, current: &Value) -> Result<Value> {
    let mut base_mac = Map::new();
    if let Some(mac) = current.object("mac") {
        for source in BACKGROUND_SYNC_MAC_SOURCES {
            if let Some(setting) = choice(mac.at(source)) {
                base_mac.insert(source.into(), setting.into());
            }
        }
    }
    let mut base_composio = Map::new();
    if let Some(composio) = current.object("composio") {
        for (raw, setting) in composio.iter().take(MAX_COMPOSIO_SLUGS) {
            let slug = normalize_toolkit_slug(&Value::String(raw.clone()));
            if let (false, Some(setting)) = (slug.is_empty(), choice(setting)) {
                base_composio.insert(slug, setting.into());
            }
        }
    }
    if value.is_null() {
        return Ok(json!({"mac": base_mac, "composio": base_composio}));
    }
    let Some(requested) = value.as_object() else { return Err(Error::new("Invalid backgroundSync settings.")) };

    let mut mac = if requested.has("mac") { Map::new() } else { base_mac };
    if requested.has("mac") {
        let Some(sources) = requested.object("mac") else { return Err(Error::new("Invalid backgroundSync.mac settings.")) };
        for (source, raw) in sources {
            if !BACKGROUND_SYNC_MAC_SOURCES.contains(&source.as_str()) {
                return Err(Error::new(format!("Unknown Mac source: {source}")));
            }
            if let Some(setting) = normalize_background_sync(raw)? {
                mac.insert(source.clone(), setting.into());
            }
        }
    }

    let mut composio = if requested.has("composio") { Map::new() } else { base_composio };
    if requested.has("composio") {
        let Some(toolkits) = requested.object("composio") else { return Err(Error::new("Invalid backgroundSync.composio settings.")) };
        if toolkits.len() > MAX_COMPOSIO_SLUGS {
            return Err(Error::new("Too many Composio backgroundSync entries."));
        }
        for (raw, setting) in toolkits {
            let slug = normalize_toolkit_slug(&Value::String(raw.clone()));
            if slug.is_empty() {
                return Err(Error::new("Invalid Composio toolkit slug."));
            }
            if let Some(setting) = normalize_background_sync(setting)? {
                composio.insert(slug, setting.into());
            }
        }
    }
    Ok(json!({"mac": mac, "composio": composio}))
}

/// Whether a turn runs with no person there: a proactive check, a routine, a panel refresh or an
/// upkeep pass.
pub fn is_background_turn(run: &Value) -> bool {
    run.truthy("proactive") || !run.at("scheduleId").is_null() || !run.at("panelId").is_null() || run.truthy("upkeep") || run.at("inbox").truthy("unattended")
}

/// Whether an MCP server may be read in the background. It may, unless it says "deny".
pub fn is_mcp_server_allowed_in_background(server: &Value) -> bool {
    server.at("backgroundSync") != "deny"
}

/// "allow" or "deny" for an MCP server.
pub fn mcp_server_background_sync(server: &Value) -> &'static str {
    if server.at("backgroundSync") == "deny" { "deny" } else { "allow" }
}

/// Whether a Mac source ("imessage" or "mail") may be read in the background.
pub fn is_mac_source_allowed_in_background(settings: &Value, source: &str) -> bool {
    BACKGROUND_SYNC_MAC_SOURCES.contains(&source) && settings.at("backgroundSync").at("mac").text(source) == Some("allow")
}

/// "allow" or "deny" for a Mac source.
pub fn mac_source_background_sync(settings: &Value, source: &str) -> &'static str {
    if is_mac_source_allowed_in_background(settings, source) { "allow" } else { "deny" }
}

fn same_url(url: &Value) -> bool {
    url.as_str().is_some_and(|url| TRAILING_SLASHES.replace(url, "").to_lowercase() == COMPOSIO_MCP_URL)
}

/// The server at Composio's address, among the computer's servers.
pub fn composio_server(servers: &[Value]) -> Option<&Value> {
    servers.iter().find(|server| server.is_object() && server.at("type") != "stdio" && same_url(server.at("url")))
}

/// Whether a remote server's settings point at Composio's MCP address, whatever it is called.
pub fn is_composio_endpoint(config: &Value) -> bool {
    if !config.is_object() || config.at("type") == "stdio" {
        return false;
    }
    let Some(trimmed) = config.text("url").map(js::trim).filter(|url| !url.is_empty()) else { return false };
    if TRAILING_SLASHES.replace(trimmed, "").to_lowercase() == COMPOSIO_MCP_URL {
        return true;
    }
    let Ok(parsed) = Url::parse(trimmed) else { return false };
    if parsed.scheme() != "https" {
        return false;
    }
    let host = parsed.host_str().unwrap_or_default().to_lowercase();
    let path = TRAILING_SLASHES.replace(parsed.path(), "").to_lowercase();
    (host == "connect.composio.dev" && (path == "/mcp" || path.starts_with("/mcp/")))
        || (host == "backend.composio.dev" && (path == "/mcp" || path.ends_with("/mcp") || path.contains("/mcp/")))
}

/// Whether an MCP server is Composio: by its address, by being the computer's Composio server, or
/// (for old fixtures) by its name or id.
pub fn is_composio_server(server: &Value, servers: &[Value]) -> bool {
    if !server.is_object() {
        return false;
    }
    if is_composio_endpoint(server) || is_composio_endpoint(server.at("_directConfig")) {
        return true;
    }
    if !server.truthy("_directConfig") && composio_server(servers).is_some_and(|found| std::ptr::eq(found, server)) {
        return true;
    }
    server.at("id") == "composio" || js::trim(&name_of(server)).to_lowercase() == "composio"
}

/// `String(server.name || "")`.
fn name_of(server: &Value) -> String {
    let name = server.at("name");
    if bk_base::json::truthy(name) { js::string(name) } else { String::new() }
}

/// The computer's Composio server record.
pub fn find_composio_server(servers: &[Value]) -> Option<&Value> {
    composio_server(servers).or_else(|| servers.iter().find(|server| is_composio_server(server, servers)))
}

/// The slugs of Composio toolkits the person denied, in the order they were saved.
pub fn denied_composio_toolkits(settings: &Value) -> Vec<String> {
    let mut denied: Vec<String> = Vec::new();
    let Some(map) = settings.at("backgroundSync").object("composio") else { return denied };
    for (raw, value) in map {
        if value != "deny" {
            continue;
        }
        let slug = normalize_toolkit_slug(&Value::String(raw.clone()));
        if !slug.is_empty() && !denied.contains(&slug) {
            denied.push(slug);
        }
    }
    denied
}

/// "allow" or "deny" for a Composio toolkit.
pub fn composio_toolkit_background_sync(settings: &Value, slug: &Value) -> &'static str {
    let clean = normalize_toolkit_slug(slug);
    if clean.is_empty() {
        return "allow";
    }
    if settings.at("backgroundSync").at("composio").at(&clean) == "deny" { "deny" } else { "allow" }
}

/// Whether a Composio toolkit may be read in the background: its server and the toolkit both allow.
pub fn is_composio_toolkit_allowed_in_background(servers: &[Value], settings: &Value, slug: &Value) -> bool {
    if find_composio_server(servers).is_some_and(|composio| !is_mcp_server_allowed_in_background(composio)) {
        return false;
    }
    let clean = normalize_toolkit_slug(slug);
    clean.is_empty() || !denied_composio_toolkits(settings).contains(&clean)
}

fn strip_composio_prefix(name: &str) -> &str {
    let trimmed = js::trim(name);
    match trimmed.get(..10) {
        Some(head) if head.eq_ignore_ascii_case("composio__") => &trimmed[10..],
        _ => trimmed,
    }
}

/// The denied slug a tool's name belongs to, or "".
pub fn match_denied_composio_slug(name: &str, denied: &[String]) -> String {
    if denied.is_empty() {
        return String::new();
    }
    let stripped = strip_composio_prefix(name);
    if stripped.is_empty() {
        return String::new();
    }
    let upper = stripped.to_uppercase();
    if COMPOSIO_META_TOOLS.contains(&upper.as_str()) || upper.starts_with("COMPOSIO_") {
        return String::new();
    }
    let lower = stripped.to_lowercase();
    let compact_name = lower.replace(['-', '_'], "");
    for slug in denied {
        if lower == *slug || lower.starts_with(&format!("{slug}_")) || lower.starts_with(&format!("{slug}-")) {
            return slug.clone();
        }
        let compact_slug = slug.replace(['-', '_'], "");
        if !compact_slug.is_empty() && (lower == compact_slug || lower.starts_with(&format!("{compact_slug}_")) || compact_name == compact_slug) {
            return slug.clone();
        }
    }
    String::new()
}

/// The denied slug of a direct Composio tool call in the background, or "".
pub fn composio_tool_blocked_in_background(settings: &Value, tool_name: &str) -> String {
    let denied = denied_composio_toolkits(settings);
    if denied.is_empty() { String::new() } else { match_denied_composio_slug(tool_name, &denied) }
}

fn collect_denied(value: &Value, denied: &[String], found: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            let matched = match_denied_composio_slug(text, denied);
            if !matched.is_empty() && !found.contains(&matched) {
                found.push(matched);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| collect_denied(item, denied, found)),
        Value::Object(_) => {
            for key in ["tool_slug", "toolSlug", "slug", "name", "toolkit", "toolkit_slug", "toolkitSlug", "app", "appName"] {
                if value.at(key).is_string() {
                    collect_denied(value.at(key), denied, found);
                }
            }
            for key in ["toolkits", "apps", "tools", "queries"] {
                if value.at(key).is_array() {
                    collect_denied(value.at(key), denied, found);
                }
            }
        }
        _ => {}
    }
}

/// The denied toolkits a call of one of Composio's meta-tools refers to in its arguments.
pub fn composio_meta_tool_denied_slugs(settings: &Value, tool_name: &str, args: &Value) -> Vec<String> {
    let bare = strip_composio_prefix_any_case(tool_name).to_uppercase();
    if !COMPOSIO_META_TOOLS.contains(&bare.as_str()) {
        return Vec::new();
    }
    let denied = denied_composio_toolkits(settings);
    if denied.is_empty() {
        return Vec::new();
    }
    let mut found = Vec::new();
    if args.is_object() || args.is_array() {
        let keys: &[&str] = match bare.as_str() {
            "COMPOSIO_MULTI_EXECUTE_TOOL" => &["tool_slug", "toolSlug", "name", "slug", "toolkit", "toolkit_slug", "app", "toolkits", "apps"],
            "COMPOSIO_SEARCH_TOOLS" => &["toolkits", "toolkit", "toolkit_slug", "toolkitSlug", "app", "apps", "queries"],
            _ => &["toolkits", "toolkit", "toolkit_slug", "toolkitSlug", "app", "apps"],
        };
        if bare == "COMPOSIO_MULTI_EXECUTE_TOOL" {
            collect_denied(args.at("tools"), &denied, &mut found);
        }
        for key in keys {
            collect_denied(args.at(key), &denied, &mut found);
        }
    }
    found
}

/// `String(name || "").replace(/^composio__/i, "")` without the trim of [`strip_composio_prefix`].
fn strip_composio_prefix_any_case(name: &str) -> &str {
    match name.get(..10) {
        Some(head) if head.eq_ignore_ascii_case("composio__") => &name[10..],
        _ => name,
    }
}

fn is_denied_record(item: &Value, denied: &[String]) -> bool {
    if !item.is_object() {
        return false;
    }
    ["tool_slug", "toolSlug", "slug", "name", "toolkit", "toolkit_slug", "toolkitSlug", "app", "appName"]
        .iter()
        .any(|key| item.at(key).as_str().is_some_and(|text| !match_denied_composio_slug(text, denied).is_empty()))
}

fn strip_denied(value: &Value, denied: &[String], depth: usize) -> Value {
    if depth > 16 {
        return value.clone();
    }
    match value {
        Value::Array(items) => {
            Value::Array(items.iter().filter(|item| !is_denied_record(item, denied)).map(|item| strip_denied(item, denied, depth + 1)).collect())
        }
        Value::Object(fields) => {
            let mut out = Map::new();
            for (key, inner) in fields {
                if !is_denied_record(inner, denied) {
                    out.insert(key.clone(), strip_denied(inner, denied, depth + 1));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Takes the denied toolkits' tools out of what `COMPOSIO_SEARCH_TOOLS` answered in a background turn.
pub fn filter_composio_search_result(settings: &Value, result: &Value) -> Value {
    let denied = denied_composio_toolkits(settings);
    if denied.is_empty() {
        return result.clone();
    }
    // A list is copied as an object of its indexes, as `{ ...result }` does.
    let mut next = match result {
        Value::Object(fields) => fields.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect(),
        _ => return result.clone(),
    };
    if result.at("structuredContent").is_object() {
        next.put("structuredContent", strip_denied(result.at("structuredContent"), &denied, 0));
    }
    if let Some(content) = result.at("content").as_array() {
        let parts: Vec<Value> = content
            .iter()
            .map(|part| {
                let Some(text) = part.text("text").filter(|_| part.at("type") == "text") else { return part.clone() };
                match serde_json::from_str::<Value>(text) {
                    Ok(parsed) => {
                        let mut kept = part.clone();
                        kept.put("text", js::stringify(&strip_denied(&parsed, &denied, 0)));
                        kept
                    }
                    Err(_) => part.clone(),
                }
            })
            .collect();
        next.put("content", parts);
    }
    Value::Object(next)
}

/// Whether a background turn may use an MCP server, given as its record or as its name. `bot_setting`
/// is what the bot's and the host's policy make of the server ("off" keeps it out).
pub fn allow_background_server(servers: &[Value], server: &Value, bot_setting: impl Fn(&str) -> String) -> bool {
    if server.is_null() || server == "" {
        return false;
    }
    let canonical = find_composio_server(servers);
    let blocked_composio =
        |found: &Value| is_composio_server(found, servers) && canonical.is_some_and(|canonical| !is_mcp_server_allowed_in_background(canonical));
    if let Some(name) = server.as_str() {
        let found = servers.iter().find(|item| item.text("name") == Some(name));
        if found.is_some_and(|found| !is_mcp_server_allowed_in_background(found) || blocked_composio(found)) {
            return false;
        }
        return bot_setting(name) != "off";
    }
    if !is_mcp_server_allowed_in_background(server) || blocked_composio(server) {
        return false;
    }
    bot_setting(server.text("name").unwrap_or_default()) != "off"
}

static CONNECTION_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u)^[a-z0-9][a-z0-9_-]{0,79}$").expect("a fixed pattern"));

/// The source hints a connection is limited to: nothing for automatic (null or "auto"), else up to
/// 64 hints of 1 to 200 characters each, without repeats.
pub fn normalize_record_types(value: &Value) -> Result<Option<Vec<String>>> {
    if value.is_null() || value == "auto" {
        return Ok(None);
    }
    let invalid = || Error::new("Use up to 64 source hints of 1 to 200 characters each.");
    let Some(items) = value.as_array().filter(|items| items.len() <= 64) else { return Err(invalid()) };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let Some(text) = item.as_str().filter(|text| !js::trim(text).is_empty() && js::len(text) <= 200 && !text.chars().any(|c| c <= '\u{1f}')) else {
            return Err(invalid());
        };
        let text = js::trim(text).to_owned();
        if !out.contains(&text) {
            out.push(text);
        }
    }
    Ok(Some(out))
}

/// What `settings.sourceRecordTypes` is when nothing was chosen.
pub fn default_source_record_types() -> Value {
    json!({"composio": {}, "mac": {}})
}

/// Checks `settings.sourceRecordTypes` (`{ composio, mac }`, each by connection) and gives it
/// cleaned. `value` is what was asked to change, on top of `current`; a null for a connection clears it.
pub fn source_record_types_field(value: &Value, current: &Value) -> Result<Value> {
    let Some(requested) = value.as_object() else { return Err(Error::new("Invalid source record types setting.")) };
    for kind in requested.keys() {
        if kind != "composio" && kind != "mac" {
            return Err(Error::new(format!("Unknown source record types key: {kind}")));
        }
    }
    let mut next = Map::new();
    for kind in ["composio", "mac"] {
        let mut kept = Map::new();
        let patch = if requested.has(kind) { requested.at(kind) } else { &json!({}) };
        let Some(patch) = patch.as_object() else { return Err(Error::new(format!("Invalid record types for {kind}"))) };
        let mut merged: Map = current.at(kind).as_object().cloned().unwrap_or_default();
        for (key, types) in patch {
            merged.insert(key.clone(), types.clone());
        }
        for (raw, types) in &merged {
            let id = js::trim(raw).to_lowercase();
            if !CONNECTION_ID.is_match(&id) || (kind == "mac" && !BACKGROUND_SYNC_MAC_SOURCES.contains(&id.as_str())) {
                return Err(Error::new(format!("Invalid connection for record types: {raw}")));
            }
            match normalize_record_types(types)? {
                None => {
                    kept.shift_remove(&id);
                }
                Some(list) => {
                    kept.insert(id, list.into());
                }
            }
        }
        if kept.len() > 200 {
            return Err(Error::new("Too many record type overrides."));
        }
        next.insert(kind.into(), Value::Object(kept));
    }
    Ok(Value::Object(next))
}
