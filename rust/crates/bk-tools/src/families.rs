//! Tool families and the settings a bot, or the host, gives them: which family a tool is in, what is
//! on by default, and how a bot's own choice, the host's and the shipped default settle one tool.
//!
//! Follows desktop/desktop/tool-policy.mjs (the first half). A tool here is the JSON a tool-like
//! object has in JavaScript (`name`, `family`, `sourceMeta`, `annotations`, ...), see [`crate::view`].

use std::{
    collections::HashMap,
    sync::{LazyLock, OnceLock},
};

use bk_base::{Json, JsonMut, Map, Value, js, json, json::number};
use regex::Regex;

use crate::tables::{DEFAULT_ALWAYS_TOOLS, DEFAULT_OFF_FAMILIES, KNOWN_TOOL_FAMILIES, TOOL_FAMILIES};

/// What the apps look for to know the host has per-bot tool policy.
pub const TOOL_POLICY_CAPABILITY: &str = "tool-policy-v1";
/// What the apps look for to know the host has the Permissions screen.
pub const PERMISSIONS_CAPABILITY: &str = "permissions-v1";
/// The settings a tool or a family can have.
pub const TOOL_POLICY_SETTINGS: [&str; 3] = ["always", "deferred", "off"];
/// What a routine or a Space can say of a connector.
pub const SCOPE_LEVELS: [&str; 4] = ["inherit", "off", "read", "write"];
/// The levels that are kept: no level at all is "inherit".
pub const STORED_SCOPE_LEVELS: [&str; 3] = ["off", "read", "write"];
/// The reason recorded when connecting Stripe Link turns payments on demand by itself.
pub const LINK_WALLET_AUTO_REASON: &str = "link-wallet";
/// Tools that reach into another chat's live work: a family choice never turns them on.
const LIVE_WORK_TOOLS: [&str; 2] = ["active_work", "work_interject"];

/// A connector that routines and Spaces can scope on its own, apart from its family: id, family, label.
pub const CONNECTOR_SCOPE_TARGETS: [(&str, &str, &str); 12] = [
    ("mac_imessage", "mac", "iMessage (Mac)"),
    ("mac_mail", "mac", "Mail (Mac)"),
    ("phone_alarms", "phone", "Alarms (Phone)"),
    ("phone_calendar", "phone", "Calendar (Phone)"),
    ("phone_homekit", "phone", "Apple Home (iPhone)"),
    ("phone_reminders", "phone", "Reminders (iPhone)"),
    ("phone_contacts", "phone", "Contacts (Phone)"),
    ("phone_health", "phone", "Health (Phone)"),
    ("phone_location", "phone", "Location (Phone)"),
    ("phone_photos", "phone", "Photos (Phone)"),
    ("phone_music", "phone", "Apple Music (Phone)"),
    ("phone_mail", "phone", "Mail (Phone)"),
];

/// The id of a family and what the apps show of it.
pub use crate::tables::Family;

/// Every family, in display order.
pub fn families() -> &'static [Family] {
    TOOL_FAMILIES
}

/// The family with this id.
pub fn family_by_id(id: &str) -> Option<&'static Family> {
    TOOL_FAMILIES.iter().find(|family| family.id == id)
}

fn lookup() -> &'static HashMap<String, &'static str> {
    static LOOKUP: OnceLock<HashMap<String, &'static str>> = OnceLock::new();
    LOOKUP.get_or_init(|| {
        let mut lookup = HashMap::new();
        for family in TOOL_FAMILIES {
            lookup.insert(family.id.to_lowercase(), family.id);
            for alias in family.aliases {
                lookup.insert(alias.to_lowercase(), family.id);
            }
        }
        lookup
    })
}

fn known() -> &'static HashMap<&'static str, &'static str> {
    static KNOWN: OnceLock<HashMap<&'static str, &'static str>> = OnceLock::new();
    KNOWN.get_or_init(|| KNOWN_TOOL_FAMILIES.iter().copied().collect())
}

static MCP_FAMILY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^mcp:([a-z0-9][a-z0-9_-]{0,63})$").expect("a fixed pattern"));
static SLUG_OK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u)^[a-z0-9][a-z0-9_-]{0,63}$").expect("a fixed pattern"));
static UNSAFE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("a fixed pattern"));

/// A name as an MCP server has it in tool names: lowercase, `_` between what isn't a letter or digit,
/// at most 64 characters, "x" when nothing is left.
pub fn mcp_server_slug(server_name: &str) -> String {
    let spaced = UNSAFE_NAME.replace_all(js::trim(server_name), "_");
    let clean = spaced.trim_matches('_').to_lowercase();
    let clean = if clean.is_empty() { "x".to_owned() } else { clean };
    js::head(&clean, 64).to_owned()
}

/// The family of an MCP server: "composio" for Composio, `mcp:<slug>` for the others, "mcp" for no name.
pub fn mcp_server_family_id(server_name: &str) -> String {
    let raw = js::trim(server_name);
    if raw.is_empty() {
        return "mcp".into();
    }
    if raw.to_lowercase() == "composio" {
        return "composio".into();
    }
    format!("mcp:{}", mcp_server_slug(raw))
}

/// Whether `family` is the family of one MCP server (`mcp:<slug>`).
pub fn is_mcp_server_family(family: &str) -> bool {
    MCP_FAMILY.is_match(js::trim(family))
}

/// The slug in an `mcp:<slug>` family, lowercase.
pub fn mcp_server_slug_from_family(family: &str) -> Option<String> {
    MCP_FAMILY.captures(js::trim(family)).map(|found| found[1].to_lowercase())
}

/// The family a name, an alias or `mcp:<server>` stands for.
pub fn normalize_family_id(value: &str) -> Option<String> {
    let trimmed = js::trim(value);
    if trimmed.is_empty() {
        return None;
    }
    if let Some(built_in) = lookup().get(&trimmed.to_lowercase()) {
        return Some((*built_in).to_owned());
    }
    if trimmed.len() >= 4 && trimmed.is_char_boundary(4) && trimmed[..4].eq_ignore_ascii_case("mcp:") {
        let rest = js::trim(&trimmed[4..]);
        if rest.is_empty() {
            return None;
        }
        if rest.to_lowercase() == "composio" {
            return Some("composio".into());
        }
        let slug = mcp_server_slug(rest);
        return SLUG_OK.is_match(&slug).then(|| format!("mcp:{slug}"));
    }
    None
}

/// [`normalize_family_id`] for a value from outside: anything but text is no family.
pub fn normalize_family_value(value: &Value) -> Option<String> {
    value.as_str().and_then(normalize_family_id)
}

/// "always", "deferred" or "off" for what was typed ("on demand" is "deferred").
pub fn normalize_tool_setting(value: &str) -> Option<&'static str> {
    let low = js::trim(value).to_lowercase();
    if matches!(low.as_str(), "on demand" | "on-demand" | "ondemand") {
        return Some("deferred");
    }
    TOOL_POLICY_SETTINGS.iter().copied().find(|setting| *setting == low)
}

/// [`normalize_tool_setting`] for a value from outside.
pub fn normalize_setting_value(value: &Value) -> Option<&'static str> {
    value.as_str().and_then(normalize_tool_setting)
}

fn is_setting(value: &Value) -> Option<&str> {
    value.as_str().filter(|setting| TOOL_POLICY_SETTINGS.contains(setting))
}

/// The family of a tool: the one it says, the catalog's, the known ones, or what its name starts with.
pub fn family_for_tool(tool_name: Option<&str>, tool: Option<&Value>, catalog: Option<&Catalog>) -> String {
    if let Some(family) = tool.map(|tool| tool.at("family")).filter(|family| js_truthy(family)) {
        return normalize_family_value(family).unwrap_or_else(|| js::string(family));
    }
    let name = match tool_name {
        Some(name) => name.to_owned(),
        None => tool.and_then(|tool| tool.text("name")).unwrap_or_default().to_owned(),
    };
    if name.is_empty() {
        return "other".into();
    }
    if let Some(family) = catalog.and_then(|catalog| catalog.get(&name)).map(|entry| entry.at("family")).filter(|family| js_truthy(family)) {
        return js::string(family);
    }
    if let Some(family) = known().get(name.as_str()) {
        return (*family).to_owned();
    }
    let starts = |prefix: &str| name.starts_with(prefix);
    let by_prefix: [(&[&str], &str); 17] = [
        (&["phone_"], "phone"),
        (&["imessage_", "mail_"], "mac"),
        (&["payment_"], "payments"),
        (&["merchant_"], "merchant"),
        (&["browser_"], "browser"),
        (&["computer_"], "computerUse"),
        (&["simulator_"], "simulators"),
        (&["routine_"], "routines"),
        (&["workflow_"], "workflows"),
        (&["side_pane_"], "sidepane"),
        (&["board_"], "board"),
        (&["task_"], "tasks"),
        (&["subagent_"], "subagents"),
        (&["node_"], "teamwork"),
        (&["wiki_"], "wiki"),
        (&["memory_"], "memory"),
        (&["profile_"], "profile"),
    ];
    if let Some((_, family)) = by_prefix.iter().find(|(prefixes, _)| prefixes.iter().any(|prefix| starts(prefix))) {
        return (*family).to_owned();
    }
    let more: [(&[&str], &str); 4] = [(&["people_"], "people"), (&["note_"], "notes"), (&["todo_", "project_"], "projects"), (&["composio__"], "composio")];
    if let Some((_, family)) = more.iter().find(|(prefixes, _)| prefixes.iter().any(|prefix| starts(prefix))) {
        return (*family).to_owned();
    }
    if let Some(at) = name.find("__") {
        return mcp_server_family_id(&name[..at]);
    }
    "other".into()
}

/// What a catalog is to a lookup by tool name: the rows of `tool_catalog` or the tools of a turn.
pub type Catalog = HashMap<String, Value>;

pub(crate) fn js_truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// The shipped setting of one tool: "off" for opt-in families, "always" for core tools, else "deferred".
pub fn default_setting_for_tool(tool_name: &str, family: &str) -> &'static str {
    if DEFAULT_OFF_FAMILIES.contains(&family) || LIVE_WORK_TOOLS.contains(&tool_name) {
        return "off";
    }
    if DEFAULT_ALWAYS_TOOLS.contains(&tool_name) { "always" } else { "deferred" }
}

/// The shipped setting of a family.
pub fn default_setting_for_family(family: &str) -> &'static str {
    let family = normalize_family_id(family).unwrap_or_else(|| family.to_owned());
    if DEFAULT_OFF_FAMILIES.contains(&family.as_str()) { "off" } else { "deferred" }
}

/// What the host says of its families: `{ families: {} }`.
pub fn empty_host_policy() -> Value {
    json!({"families": {}})
}

/// A host policy, cleaned: `{ families: { [id]: { setting, auto, reason, updatedAt } } }`. `auto` marks a
/// default the host set by itself (when Link connects), which an owner's choice is never undone by.
pub fn normalize_host_policy(raw: &Value) -> Value {
    let mut families = Map::new();
    let Some(raw_map) = raw.as_object() else { return empty_host_policy() };
    let named = raw_map.at("families");
    // `families` given as a list holds no family: it is not read as if the policy itself were the map.
    let source = match named.as_object() {
        Some(named) => named,
        None if named.is_array() => return empty_host_policy(),
        None => raw_map,
    };
    for (key, value) in source {
        let Some(family) = normalize_family_id(key) else { continue };
        if let Some(text) = value.as_str() {
            if let Some(setting) = normalize_tool_setting(text) {
                families.insert(family, json!({"setting": setting, "auto": false, "reason": null, "updatedAt": 0}));
            }
            continue;
        }
        if !value.is_object() {
            continue;
        }
        let Some(setting) = normalize_setting_value(value.at("setting")) else { continue };
        let auto = value.yes("auto");
        let reason = value.text("reason").map(js::trim).filter(|reason| auto && !reason.is_empty());
        let updated = js::to_number(value.at("updatedAt"));
        let updated = if updated.is_nan() || updated == 0.0 { 0.0 } else { updated };
        families.insert(family, json!({"setting": setting, "auto": auto, "reason": reason, "updatedAt": number(updated)}));
    }
    json!({"families": families})
}

/// The host's default for one family, with where it came from.
pub fn resolve_host_family_setting(host: &Value, family: &str) -> Value {
    let family = normalize_family_id(family).unwrap_or_else(|| js::trim(family).to_owned());
    let normalized = normalize_host_policy(host);
    let entry = normalized.at("families").at(&family);
    let shipped = default_setting_for_family(&family);
    if entry.is_object() {
        let auto = entry.yes("auto");
        return json!({
            "family": family,
            "setting": entry.at("setting"),
            "explicitSetting": entry.at("setting"),
            "source": "host",
            "auto": auto,
            "reason": if auto { entry.at("reason").clone() } else { Value::Null },
            "defaultSetting": shipped,
        });
    }
    json!({"family": family, "setting": shipped, "explicitSetting": null, "source": "default", "auto": false, "reason": null, "defaultSetting": shipped})
}

/// A bot's own choices: `{ families: {}, tools: {} }`.
pub fn empty_bot_policy() -> Value {
    json!({"families": {}, "tools": {}})
}

/// A bot's policy, cleaned.
pub fn normalize_bot_policy(raw: &Value) -> Value {
    let (mut families, mut tools) = (Map::new(), Map::new());
    if let Some(map) = raw.object("families") {
        for (key, value) in map {
            if let (Some(family), Some(setting)) = (normalize_family_id(key), normalize_setting_value(value)) {
                families.insert(family, setting.into());
            }
        }
    }
    if let Some(map) = raw.object("tools") {
        for (key, value) in map {
            let name = js::trim(key);
            if let (false, Some(setting)) = (name.is_empty(), normalize_setting_value(value)) {
                tools.insert(name.to_owned(), setting.into());
            }
        }
    }
    json!({"families": families, "tools": tools})
}

/// What settles one tool, and where it came from.
#[derive(Clone, Debug, PartialEq)]
pub struct Setting {
    pub setting: &'static str,
    /// "tool", "family", "host" or "default".
    pub source: &'static str,
    pub auto: bool,
    pub reason: Option<String>,
}

impl Setting {
    fn of(setting: &'static str, source: &'static str) -> Self {
        Self { setting, source, auto: false, reason: None }
    }

    /// The setting as the apps are shown it.
    pub fn to_json(&self) -> Value {
        json!({"setting": self.setting, "source": self.source, "auto": self.auto, "reason": self.reason})
    }
}

fn setting_of(value: &Value) -> Option<&'static str> {
    is_setting(value).and_then(|setting| TOOL_POLICY_SETTINGS.iter().copied().find(|known| *known == setting))
}

fn from_host(entry: &Value) -> Option<Setting> {
    let setting = setting_of(entry.at("setting"))?;
    let auto = entry.yes("auto");
    Some(Setting { setting, source: "host", auto, reason: if auto { entry.text("reason").map(str::to_owned) } else { None } })
}

/// A bot's own setting of one tool, without the cuts of a turn. A tool's own choice wins over its
/// family's, which wins over the host's, which wins over the shipped one. The tools of an MCP
/// server go by the server's family, then by the "mcp" family, in the bot's choices and then the host's.
pub fn resolve_bot_tool_setting(policy: &Value, tool_name: &str, family: &str, host: Option<&Value>) -> Setting {
    let policy_families = policy.at("families");
    let policy_tools = policy.at("tools");
    let host_families = host.map_or(&Value::Null, |host| host.at("families"));
    if LIVE_WORK_TOOLS.contains(&tool_name) {
        if host_families.at("teamwork").at("setting") == "off" {
            return Setting::of("off", "host");
        }
        if policy_families.at("teamwork") == "off" {
            return Setting::of("off", "family");
        }
        if setting_of(policy_tools.at(tool_name)).is_none() {
            return Setting::of("off", "default");
        }
    }
    // Two delivery modes of one capability. Existing per-tool restrictions
    // apply to new threads too. An explicit denial cannot be evaded by mode.
    if family == "teamwork" && matches!(tool_name, "ask_teammate" | "delegate_teammate") {
        let other = if tool_name == "ask_teammate" { "delegate_teammate" } else { "ask_teammate" };
        if let Some(setting) = setting_of(policy_tools.at(other))
            && (setting == "off" || setting_of(policy_tools.at(tool_name)).is_none())
        {
            return Setting::of(setting, "tool");
        }
    }
    if let Some(setting) = setting_of(policy_tools.at(tool_name)) {
        return Setting::of(setting, "tool");
    }
    if let Some(setting) = setting_of(policy_families.at(family)) {
        return Setting::of(setting, "family");
    }
    let is_server = is_mcp_server_family(family);
    if is_server && let Some(setting) = setting_of(policy_families.at("mcp")) {
        return Setting::of(setting, "family");
    }
    if let Some(setting) = from_host(host_families.at(family)) {
        return setting;
    }
    if is_server && let Some(setting) = from_host(host_families.at("mcp")) {
        return setting;
    }
    Setting::of(default_setting_for_tool(tool_name, family), "default")
}

/// What settles a whole MCP server: the bot's choice for the server, the bot's for all, the host's
/// for the server, the host's for all, then "deferred".
pub fn resolve_mcp_server_setting(policy: &Value, server_name: &str, host: Option<&Value>) -> Value {
    let family = mcp_server_family_id(server_name);
    let resolved = resolve_bot_tool_setting(policy, "", &family, host);
    let mut out = Map::new();
    out.put("family", family);
    if let Value::Object(rest) = resolved.to_json() {
        out.extend(rest);
    }
    Value::Object(out)
}

/// A tool as it is written to a model or the apps' tool list, for the policies that look at it.
pub fn read_only_phone_tools() -> impl Iterator<Item = &'static str> {
    crate::tables::DEVICE_TOOLS.iter().filter(|(_, _, level)| *level == "read").map(|(name, _, _)| *name)
}

/// The phone source of a tool (`homekit`, `alarms`, ...), when it is one of the phone's.
pub fn phone_source(tool_name: &str) -> Option<&'static str> {
    crate::tables::DEVICE_TOOLS.iter().find(|(name, _, _)| *name == tool_name).map(|(_, source, _)| *source)
}
