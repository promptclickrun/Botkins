//! What a routine or a Space may do with a connector, and which tools are known to only read.
//!
//! A scope narrows, never widens: a connector can be "off", "read" or "write" for one routine or one
//! Space. A tool that isn't known to be read-only counts as a write.
//!
//! Follows desktop/desktop/tool-policy.mjs (scope targets, read-only tools).

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js, json, json::number};
use regex::Regex;

use crate::{
    background::{COMPOSIO_META_TOOLS, normalize_toolkit_slug},
    families::{
        CONNECTOR_SCOPE_TARGETS, Catalog, STORED_SCOPE_LEVELS, family_for_tool, is_mcp_server_family, mcp_server_family_id, normalize_family_id, phone_source,
        read_only_phone_tools,
    },
    tables::VERIFIED_READ_ONLY_TOOLS,
};

static COMPOSIO_CONNECTOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^composio:([a-z0-9][a-z0-9_-]{0,63})$").expect("a fixed pattern"));

/// "inherit", "off", "read" or "write" for what was typed. Nothing is "inherit".
pub fn normalize_scope_level(value: &Value) -> Option<&'static str> {
    let text = match value {
        Value::Null => return Some("inherit"),
        Value::String(text) if text.is_empty() => return Some("inherit"),
        Value::String(text) => js::trim(text).to_lowercase(),
        _ => return None,
    };
    if matches!(text.as_str(), "inherit" | "default" | "unset") {
        return Some("inherit");
    }
    STORED_SCOPE_LEVELS.iter().copied().find(|level| *level == text)
}

/// The target a routine or Space scope is about: a connector (`mac_mail`, `phone_calendar`,
/// `composio:<toolkit>`, `mcp:<slug>`) or a tool family.
pub fn normalize_scope_target(value: &Value) -> Option<String> {
    let trimmed = js::trim(value.as_str()?);
    if trimmed.is_empty() || js::len(trimmed) > 100 {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if CONNECTOR_SCOPE_TARGETS.iter().any(|(id, _, _)| *id == lower) {
        return Some(lower);
    }
    if let Some(found) = COMPOSIO_CONNECTOR.captures(trimmed) {
        let slug = normalize_toolkit_slug(&Value::String(found[1].to_owned()));
        return (!slug.is_empty()).then(|| format!("composio:{slug}"));
    }
    normalize_family_id(trimmed)
}

/// The family a scope target belongs to (`mac_mail` is in `mac`, `composio:gmail` in `composio`).
pub fn parent_family_for_scope_target(target: &Value) -> Option<String> {
    let norm = normalize_scope_target(target)?;
    if let Some((_, family, _)) = CONNECTOR_SCOPE_TARGETS.iter().find(|(id, _, _)| *id == norm) {
        return Some((*family).to_owned());
    }
    if norm.starts_with("composio:") {
        return Some("composio".into());
    }
    if is_mcp_server_family(&norm) {
        return Some("mcp".into());
    }
    Some(norm)
}

/// A saved `{ [scopeId]: { [target]: { scope, updatedAt } } }` cleaned, so it holds only ids,
/// levels ("off", "read", "write") and times.
pub fn sanitize_scope_policy_map(raw: &Value) -> Value {
    let mut out = Map::new();
    let Some(raw) = raw.as_object() else { return Value::Object(out) };
    for (raw_id, targets) in raw {
        let id = js::trim(raw_id);
        let Some(targets) = targets.as_object().filter(|_| !id.is_empty() && js::len(id) <= 160) else { continue };
        let mut clean = Map::new();
        for (raw_target, entry) in targets {
            let Some(target) = normalize_scope_target(&Value::String(raw_target.clone())) else { continue };
            let raw_scope = if entry.is_string() { entry.clone() } else { entry.at("scope").clone() };
            let scope = if raw_scope.is_null() { String::new() } else { js::trim(&js::string(&raw_scope)).to_lowercase() };
            let Some(scope) = STORED_SCOPE_LEVELS.iter().find(|level| **level == scope) else { continue };
            let at = if entry.is_object() { js::to_number(entry.at("updatedAt")) } else { f64::NAN };
            let updated = if at.is_finite() && at > 0.0 { at.floor() } else { 0.0 };
            clean.insert(target, json!({"scope": scope, "updatedAt": number(updated)}));
        }
        if !clean.is_empty() {
            out.insert(id.to_owned(), Value::Object(clean));
        }
    }
    Value::Object(out)
}

/// The name of the operation an MCP tool has on its server, without the `<server>__` the model sees.
pub fn raw_mcp_operation_name(raw_name: Option<&str>, tool: Option<&Value>) -> String {
    if let Some(operation) =
        tool.map(|tool| tool.at("sourceMeta").at("operation")).and_then(Value::as_str).map(js::trim).filter(|operation| !operation.is_empty())
    {
        return operation.to_owned();
    }
    let name = match raw_name {
        Some(name) => js::trim(name).to_owned(),
        None => js::trim(&tool.map_or_else(String::new, |tool| text_or_empty(tool.at("name")))).to_owned(),
    };
    match name.find("__") {
        Some(at) if at > 0 => name[at + 2..].to_owned(),
        _ => name,
    }
}

/// `String(value ?? "")`.
fn text_or_empty(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// The Composio toolkit an operation belongs to (`GMAIL_SEND_EMAIL` is `gmail`); its own meta-tools belong to none.
pub fn composio_toolkit_from_slug(raw_name: Option<&str>, tool: Option<&Value>) -> String {
    let stripped = raw_mcp_operation_name(raw_name, tool);
    if stripped.is_empty() {
        return String::new();
    }
    let upper = stripped.to_uppercase();
    if COMPOSIO_META_TOOLS.contains(&upper.as_str()) || upper.starts_with("COMPOSIO_") {
        return String::new();
    }
    let prefix = match stripped.find('_') {
        Some(at) if at > 0 => &stripped[..at],
        _ => &stripped,
    };
    normalize_toolkit_slug(&Value::String(prefix.to_owned()))
}

fn push_target(targets: &mut Vec<String>, key: &str) {
    if let Some(norm) = normalize_scope_target(&Value::String(key.to_owned()))
        && !targets.contains(&norm)
    {
        targets.push(norm);
    }
}

/// The targets of an MCP server: Composio when it is, the server's own family, and "mcp".
pub fn scope_targets_for_mcp_server(server_name: Option<&str>, is_composio: bool) -> Vec<String> {
    let mut targets = Vec::new();
    let family = server_name.filter(|name| !name.is_empty()).map(mcp_server_family_id);
    if is_composio || family.as_deref() == Some("composio") {
        push_target(&mut targets, "composio");
    }
    if let Some(family) = &family {
        push_target(&mut targets, family);
    }
    push_target(&mut targets, "mcp");
    targets
}

fn trimmed_name(tool_name: Option<&str>, tool: Option<&Value>) -> String {
    match tool_name {
        Some(name) => js::trim(name).to_owned(),
        None => js::trim(&tool.map_or_else(String::new, |tool| text_or_empty(tool.at("name")))).to_owned(),
    }
}

fn is_composio_tool(family: &str, name: &str, tool: Option<&Value>) -> bool {
    let meta = tool.map_or(&Value::Null, |tool| tool.at("sourceMeta"));
    family == "composio" || meta.at("kind") == "composio" || meta.at("isComposio") == true || name.starts_with("composio__")
}

/// The targets that apply to a tool, from the most specific (a connector, a toolkit) to its family and "mcp".
pub fn scope_targets_for_tool(tool_name: Option<&str>, tool: Option<&Value>, catalog: Option<&Catalog>) -> Vec<String> {
    let name = trimmed_name(tool_name, tool);
    let family = family_for_tool(Some(&name), tool, catalog);
    let meta = tool.map_or(&Value::Null, |tool| tool.at("sourceMeta"));
    let mut targets = Vec::new();
    if let Some(connector) = meta.text("connector").map(|text| js::trim(text).to_lowercase()).filter(|connector| !connector.is_empty()) {
        push_target(&mut targets, &connector);
    }
    if name.starts_with("imessage_") {
        push_target(&mut targets, "mac_imessage");
    } else if name.starts_with("mail_") {
        push_target(&mut targets, "mac_mail");
    } else if let Some(source) = phone_source(&name) {
        push_target(&mut targets, &format!("phone_{source}"));
    } else if let Some(rest) = name.strip_prefix("phone_") {
        let source = rest.split('_').next().unwrap_or_default();
        if !source.is_empty() {
            push_target(&mut targets, &format!("phone_{source}"));
        }
    }
    let composio = is_composio_tool(&family, &name, tool);
    if composio {
        let slug = composio_toolkit_from_slug(Some(&name), tool);
        if !slug.is_empty() {
            push_target(&mut targets, &format!("composio:{slug}"));
        }
        push_target(&mut targets, "composio");
    }
    let server_family = meta.text("serverFamily");
    if let Some(server_family) = server_family {
        push_target(&mut targets, server_family);
    }
    if !family.is_empty() {
        push_target(&mut targets, &family);
    }
    if is_mcp_server_family(&family) || composio || meta.at("kind") == "mcp" || server_family.is_some_and(is_mcp_server_family) {
        push_target(&mut targets, "mcp");
    }
    targets
}

fn entry_of<'a>(catalog: Option<&'a Catalog>, name: &str) -> Option<&'a Value> {
    catalog.and_then(|catalog| catalog.get(name))
}

fn mcp_read_only(annotations: &Value) -> bool {
    annotations.at("readOnlyHint") == true && annotations.at("destructiveHint") != true
}

/// Whether a tool is known to only read. Anything not known to is a write.
pub fn is_tool_verified_read_only(tool_name: Option<&str>, tool: Option<&Value>, catalog: Option<&Catalog>) -> bool {
    let name = trimmed_name(tool_name, tool);
    if name.is_empty() {
        return false;
    }
    let family = family_for_tool(Some(&name), tool, catalog);
    let is_mcp = family == "mcp" || family == "composio" || is_mcp_server_family(&family) || name.contains("__");
    let tool = tool.filter(|tool| tool.is_object());
    let annotations =
        tool.map(|tool| tool.at("annotations")).filter(|annotations| bk_base::json::truthy(annotations) && (annotations.is_object() || annotations.is_array()));

    if is_mcp {
        // The batch dispatcher's inner calls are each checked when it runs.
        if raw_mcp_operation_name(Some(&name), tool).to_uppercase() == "COMPOSIO_MULTI_EXECUTE_TOOL"
            && tool.is_some_and(|tool| tool.at("__composioOuterDispatchCheck") == true)
        {
            return true;
        }
        if let Some(annotations) = annotations {
            return mcp_read_only(annotations);
        }
        if let Some(entry) = entry_of(catalog, &name) {
            if entry.at("annotations").is_object() || entry.at("annotations").is_array() {
                return mcp_read_only(entry.at("annotations"));
            }
            if let Some(Ok(parsed)) = entry.text("full_definition_json").filter(|text| !text.is_empty()).map(serde_json::from_str::<Value>)
                && (parsed.at("annotations").is_object() || parsed.at("annotations").is_array())
            {
                return mcp_read_only(parsed.at("annotations"));
            }
        }
        return false;
    }

    if let Some(annotations) = annotations.filter(|annotations| annotations.is_object()) {
        if annotations.at("destructiveHint") == true {
            return false;
        }
        if let Some(hint) = annotations.flag("readOnlyHint") {
            return hint;
        }
    }
    if let Some(flag) = tool.map(|tool| tool.at("sourceMeta")).filter(|meta| meta.is_object()).and_then(|meta| meta.flag("readOnly")) {
        return flag;
    }
    if let Some(flag) = tool.and_then(|tool| tool.flag("readOnly")) {
        return flag;
    }
    if phone_source(&name).is_some() {
        return read_only_phone_tools().any(|read| read == name);
    }
    if let Some(entry) = entry_of(catalog, &name) {
        if let Some(flag) = entry.flag("readOnly") {
            return flag;
        }
        if let Some(Ok(parsed)) = entry.text("full_definition_json").filter(|text| !text.is_empty()).map(serde_json::from_str::<Value>)
            && let Some(flag) = parsed.flag("readOnly")
        {
            return flag;
        }
    }
    VERIFIED_READ_ONLY_TOOLS.contains(&name.as_str()) || read_only_phone_tools().any(|read| read == name)
}
