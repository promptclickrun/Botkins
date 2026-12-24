//! A tool as the catalog keeps it, and a bot's tools as the apps list them, grouped by family.
//!
//! Follows desktop/desktop/tool-policy.mjs (`shortDescription`, `buildCatalogEntry`, `summarizeBotTools`).

use std::{cmp::Ordering, sync::OnceLock};

use bk_base::{Json, Map, Value, js, json, json::number};
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};
use indexmap::IndexMap;
use sha2::{Digest, Sha256};

use crate::{
    families::{
        LINK_WALLET_AUTO_REASON, default_setting_for_tool, families, family_by_id, family_for_tool, is_mcp_server_family, mcp_server_family_id,
        mcp_server_slug_from_family, normalize_bot_policy, normalize_host_policy, resolve_bot_tool_setting,
    },
    tables::Family,
};

/// `a.localeCompare(b)`: Node compares with the root collation of the Unicode locale data.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).expect("the compiled-in collation data loads"))
        .compare(a, b)
}

/// One short line of a description: its first sentence when that fits, else its start.
pub fn short_description(description: &Value, max_len: usize) -> String {
    let text = if description.is_null() { String::new() } else { js::one_line(&js::string(description)) };
    if text.is_empty() {
        return String::new();
    }
    let units: Vec<char> = text.chars().collect();
    let first = (1..units.len())
        .find(|at| matches!(units[*at], '.' | '!' | '?') && units.get(at + 1).is_none_or(|next| js::is_space(*next)))
        .map(|at| units[..=at].iter().collect::<String>());
    let candidate = match first {
        Some(first) if js::len(&first) <= max_len => first,
        _ => text,
    };
    if js::len(&candidate) <= max_len { candidate } else { format!("{}…", js::trim_end(js::head(&candidate, max_len.saturating_sub(1)))) }
}

/// What a tool says of itself to the catalog: short text when it has some, else the first words of its description.
pub const CATALOG_SHORT: usize = 160;

fn text_field(tool: &Value, key: &str) -> Option<String> {
    tool.text(key).map(str::to_owned)
}

/// A `tool_catalog` row for a live tool: `{ name, family, short_description, full_definition_json, hash, updated_at }`.
pub fn build_catalog_entry(tool: &Value, now: i64) -> Value {
    let name = if tool.at("name").is_null() { String::new() } else { js::trim(&js::string(tool.at("name"))).to_owned() };
    let family = family_for_tool(Some(&name), Some(tool), None);
    let short = match tool.text("shortDescription").filter(|text| !js::trim(text).is_empty()) {
        Some(text) => short_description(&Value::String(text.into()), CATALOG_SHORT),
        None => short_description(&Value::String(text_field(tool, "description").unwrap_or_default()), CATALOG_SHORT),
    };
    let description = match tool.text("fullDescription").filter(|text| !js::trim(text).is_empty()) {
        Some(text) => text.to_owned(),
        None => text_field(tool, "description").unwrap_or_default(),
    };
    let object = |key: &str| Some(tool.at(key)).filter(|value| value.is_object() || value.is_array());
    let parameters = object("fullParameters").or_else(|| object("parameters")).cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}}));
    let examples = Some(tool.at("inputExamples")).filter(|examples| examples.as_array().is_some_and(|list| !list.is_empty()));
    let annotations = object("annotations");
    let read_only: Option<bool> = if let Some(annotations) = annotations {
        Some(annotations.at("readOnlyHint") == true && annotations.at("destructiveHint") != true)
    } else if let Some(flag) = tool.at("sourceMeta").flag("readOnly") {
        Some(flag)
    } else {
        tool.flag("readOnly")
    };
    let mut definition = Map::new();
    definition.insert("name".into(), name.clone().into());
    definition.insert("family".into(), family.clone().into());
    definition.insert("description".into(), description.into());
    definition.insert("parameters".into(), parameters);
    if let Some(read_only) = read_only {
        definition.insert("readOnly".into(), read_only.into());
    }
    if let Some(annotations) = annotations {
        definition.insert("annotations".into(), annotations.clone());
    }
    if let Some(examples) = examples {
        definition.insert("input_examples".into(), examples.clone());
    }
    let full = js::stringify(&Value::Object(definition));
    let hash: String = Sha256::digest(full.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    json!({"name": name, "family": family, "short_description": short, "full_definition_json": full, "hash": hash, "updated_at": now})
}

struct Server {
    name: String,
    tools: Vec<Value>,
}

fn servers_of(list: &Value) -> Vec<Server> {
    list.as_array()
        .map(|list| {
            list.iter()
                .filter_map(|server| {
                    let name = match server {
                        Value::String(name) => js::trim(name).to_owned(),
                        other => {
                            if other.at("name").is_null() {
                                String::new()
                            } else {
                                js::trim(&js::string(other.at("name"))).to_owned()
                            }
                        }
                    };
                    (!name.is_empty()).then(|| Server { name, tools: server.list("tools").to_vec() })
                })
                .collect()
        })
        .unwrap_or_default()
}

struct Meta {
    id: String,
    label: String,
    description: String,
    mcp_server: Option<String>,
}

fn family_meta(family: &Family) -> Meta {
    Meta { id: family.id.into(), label: family.label.into(), description: family.description.into(), mcp_server: None }
}

fn count_of(value: &Value) -> Value {
    let count = js::to_number(value);
    number(if count.is_nan() { 0.0 } else { count })
}

/// Everything a bot's tools page shows: families in display order, each with its tools, their
/// settings and where they come from, and the counts.
pub fn summarize_bot_tools(bot_id: &str, bot_name: &str, catalog: &[Value], policy: &Value, usage: &Value, host_policy: &Value, mcp_servers: &Value) -> Value {
    let normalized = normalize_bot_policy(policy);
    let host = normalize_host_policy(host_policy);
    let mut by_family: IndexMap<String, Vec<Map>> = families().iter().map(|family| (family.id.to_owned(), Vec::new())).collect();
    let mut server_meta: IndexMap<String, Meta> = IndexMap::new();
    let mut seen: Vec<String> = Vec::new();

    let mut add_tool = |entry: &Value, fallback: Option<&str>, by_family: &mut IndexMap<String, Vec<Map>>| {
        let Some(name) = Some(entry.at("name")).filter(|name| bk_base::json::truthy(name)).map(js::string) else { return };
        if seen.contains(&name) {
            return;
        }
        seen.push(name.clone());
        let entry_family = entry.text("family").filter(|family| family_by_id(family).is_some() || is_mcp_server_family(family));
        let family = match (entry_family, fallback) {
            (Some(family), _) => family.to_owned(),
            (None, Some(fallback)) => fallback.to_owned(),
            (None, None) => family_for_tool(Some(&name), Some(entry), None),
        };
        let setting = resolve_bot_tool_setting(&normalized, &name, &family, Some(&host));
        let stats = usage.at(&name);
        let mut description =
            [entry.at("short_description"), entry.at("shortDescription")].into_iter().find(|value| !value.is_null()).map_or_else(String::new, js::string);
        if description.is_empty()
            && let Some(text) = entry.text("description")
        {
            description = short_description(&Value::String(text.into()), CATALOG_SHORT);
        }
        if description.is_empty()
            && let Some(text) = entry.text("full_definition_json").filter(|text| !text.is_empty())
        {
            description =
                serde_json::from_str::<Value>(text).map_or_else(|_| String::new(), |parsed| short_description(parsed.at("description"), CATALOG_SHORT));
        }
        let last_used = if stats.at("last_used").is_null() { stats.at("lastUsed") } else { stats.at("last_used") };
        let mut tool = Map::new();
        tool.insert("name".into(), name.clone().into());
        tool.insert("family".into(), family.clone().into());
        tool.insert("description".into(), description.clone().into());
        tool.insert("shortDescription".into(), description.into());
        tool.insert("defaultSetting".into(), default_setting_for_tool(&name, &family).into());
        tool.insert("setting".into(), setting.setting.into());
        tool.insert("source".into(), setting.source.into());
        tool.insert("auto".into(), setting.auto.into());
        tool.insert("autoReason".into(), setting.reason.into());
        tool.insert("usageCount".into(), count_of(stats.at("count")));
        tool.insert("lastUsed".into(), count_of(last_used));
        by_family.entry(family).or_default().push(tool);
    };

    for entry in catalog {
        add_tool(entry, None, &mut by_family);
    }
    for server in servers_of(mcp_servers) {
        let family = mcp_server_family_id(&server.name);
        if family == "composio" {
            continue;
        }
        by_family.entry(family.clone()).or_default();
        server_meta.entry(family.clone()).or_insert_with(|| Meta {
            id: family.clone(),
            label: server.name.clone(),
            description: format!("Tools from the {} MCP server.", server.name),
            mcp_server: Some(server.name.clone()),
        });
        for tool in &server.tools {
            let mut entry = tool.as_object().cloned().unwrap_or_default();
            entry.insert("family".into(), family.clone().into());
            add_tool(&Value::Object(entry), Some(&family), &mut by_family);
        }
    }
    // A bot's or the host's choice for an MCP server stays shown while the server is offline.
    let kept: Vec<String> =
        normalized.at("families").as_object().into_iter().chain(host.at("families").as_object()).flat_map(|map| map.keys().cloned()).collect();
    for id in kept {
        if !is_mcp_server_family(&id) {
            continue;
        }
        by_family.entry(id.clone()).or_default();
        server_meta.entry(id.clone()).or_insert_with(|| {
            let slug = mcp_server_slug_from_family(&id).unwrap_or_else(|| id.clone());
            Meta { id: id.clone(), label: slug.clone(), description: format!("Tools from the {slug} MCP server."), mcp_server: Some(slug) }
        });
    }

    let has_servers = !server_meta.is_empty();
    let mut totals = json!({"total": 0, "always": 0, "deferred": 0, "off": 0});
    let mut dynamic: Vec<&String> = by_family.keys().filter(|id| family_by_id(id).is_none()).collect();
    let label_of = |id: &String| server_meta.get(id).map_or_else(|| id.clone(), |meta| meta.label.clone());
    dynamic.sort_by(|a, b| locale_compare(&label_of(a), &label_of(b)));
    let ordered: Vec<String> = families().iter().map(|family| family.id.to_owned()).chain(dynamic.into_iter().cloned()).collect();

    let mut out = Vec::new();
    for id in ordered {
        let mut tools = by_family.get(&id).cloned().unwrap_or_default();
        tools.sort_by(|a, b| locale_compare(a.text("name").unwrap_or_default(), b.text("name").unwrap_or_default()));
        let is_server = server_meta.contains_key(&id);
        let umbrella = id == "mcp" && (has_servers || normalized.at("families").truthy("mcp") || host.at("families").truthy("mcp"));
        if tools.is_empty() && !is_server && !umbrella {
            continue;
        }
        let meta = family_by_id(&id).map(family_meta).or_else(|| server_meta.shift_remove(&id)).unwrap_or_else(|| Meta {
            id: id.clone(),
            label: id.clone(),
            description: String::new(),
            mcp_server: None,
        });
        let mut counts = json!({"total": tools.len(), "always": 0, "deferred": 0, "off": 0});
        for tool in &tools {
            let setting = tool.text("setting").unwrap_or_default().to_owned();
            for target in [&mut counts, &mut totals] {
                let held = target.at(&setting).as_i64().unwrap_or(0);
                target[&setting] = json!(held + 1);
            }
            totals["total"] = json!(totals.at("total").as_i64().unwrap_or(0) + 1);
        }
        let explicit = normalized.at("families").at(&id).clone();
        let host_entry = host.at("families").at(&id);
        let host_setting = host_entry.at("setting").clone();
        let host_auto = host_entry.yes("auto");
        let host_reason = if host_auto { host_entry.at("reason").clone() } else { Value::Null };
        let auto_by_link = id == "payments"
            && explicit.is_null()
            && host_auto
            && host_reason == LINK_WALLET_AUTO_REASON
            && tools.iter().any(|tool| tool.text("source") == Some("host") && tool.yes("auto") && tool.at("autoReason") == LINK_WALLET_AUTO_REASON);
        let total = counts.at("total").as_i64().unwrap_or(0);
        let all = |setting: &str| counts.at(setting).as_i64() == Some(total);
        let setting = if tools.is_empty() {
            resolve_bot_tool_setting(&normalized, "", &id, Some(&host)).setting
        } else if all("always") {
            "always"
        } else if all("deferred") {
            "deferred"
        } else if all("off") {
            "off"
        } else {
            "mixed"
        };
        let mut family = Map::new();
        family.insert("id".into(), meta.id.into());
        family.insert("label".into(), meta.label.into());
        family.insert("description".into(), meta.description.into());
        if let Some(server) = meta.mcp_server {
            family.insert("mcpServer".into(), server.into());
        }
        family.insert("setting".into(), setting.into());
        family.insert("explicitSetting".into(), explicit);
        family.insert("hostSetting".into(), host_setting);
        family.insert("hostAuto".into(), host_auto.into());
        family.insert("hostAutoReason".into(), host_reason);
        family.insert("autoEnabledByLink".into(), auto_by_link.into());
        family.insert("counts".into(), counts);
        family.insert("tools".into(), Value::Array(tools.into_iter().map(Value::Object).collect()));
        out.push(Value::Object(family));
    }
    json!({"botId": bot_id, "botName": bot_name, "families": out, "totals": totals, "counts": totals})
}
