//! Workflow export and import in the `botkins.workflow` JSON format.
//!
//! Agents are exported by name (never by raw id alone), secrets are stripped and refused, newer
//! versions and unknown step kinds are refused with an "update required" message, and an imported
//! workflow always starts paused.
//!
//! Follows workflow-port.mjs.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time};
use bk_state::Bot;
use regex::Regex;

use crate::fields::{NODE_KINDS, OUTPUT_DESTINATIONS, TRIGGER_KINDS};

pub const WORKFLOW_FILE_FORMAT: &str = "botkins.workflow";
pub const WORKFLOW_SCHEMA_VERSION: i64 = 1;

static SECRET_PATTERNS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    let word = r"(?-u:\b)";
    let patterns: [(&str, String); 10] = [
        ("GitHub token", format!("{word}(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{{20,}}{word}")),
        ("GitHub fine-grained token", format!("{word}github_pat_[A-Za-z0-9_]{{20,}}{word}")),
        ("API key", format!("{word}sk-(?:proj-|ant-)?[A-Za-z0-9_-]{{16,}}{word}")),
        ("Slack token", format!("{word}xox[baprs]-[A-Za-z0-9-]{{10,}}{word}")),
        ("Google API key", format!("{word}AIza[0-9A-Za-z_-]{{30,}}{word}")),
        ("AWS access key", format!("{word}AKIA[0-9A-Z]{{16}}{word}")),
        ("Private key", "-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----".into()),
        ("Bearer token", format!("(?i){word}Bearer{space}+[A-Za-z0-9._~+/=-]{{20,}}{word}", space = format_args!("[{}]", crate::jsre::SPACE))),
        ("Webhook secret", format!("{word}whsec_[A-Za-z0-9+/=_-]{{16,}}{word}")),
        (
            "Embedded password/secret",
            format!("(?i){word}(?:api_key|apiKey|secret|password|access_token)[{s}]*[:=][{s}]*[\"']?[A-Za-z0-9._~+/=-]{{16,}}[\"']?", s = crate::jsre::SPACE),
        ),
    ];
    patterns.into_iter().map(|(label, pattern)| (label, Regex::new(&pattern).expect("a fixed pattern"))).collect()
});

static SECRET_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)secret|token|password|apikey|api_key|authorization").expect("a fixed pattern"));

/// A place in a workflow that holds a secret, and why it looks like one.
struct Hit {
    reason: String,
}

fn find_secret_in_value(value: &Value, path: &str, hits: &mut Vec<Hit>) {
    match value {
        Value::String(text) => {
            if let Some((label, _)) = SECRET_PATTERNS.iter().find(|(_, pattern)| pattern.is_match(text)) {
                hits.push(Hit { reason: (*label).to_owned() });
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                find_secret_in_value(item, &format!("{path}[{index}]"), hits);
            }
        }
        Value::Object(fields) => {
            for (key, inner) in fields {
                if SECRET_KEY.is_match(key) && inner.as_str().is_some_and(|text| !js::trim(text).is_empty() && !text.starts_with("vault:")) {
                    hits.push(Hit { reason: format!("Secret field \"{key}\"") });
                    continue;
                }
                find_secret_in_value(inner, &if path.is_empty() { key.clone() } else { format!("{path}.{key}") }, hits);
            }
        }
        _ => {}
    }
}

/// A step, or the description, that holds a secret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SecretFinding {
    pub node_id: Option<String>,
    pub label: String,
    pub reasons: Vec<String>,
}

/// Scans a workflow definition for embedded secrets. Gives the offending steps and why.
pub fn detect_secrets_in_workflow(workflow: &Value) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for node in workflow.list("nodes") {
        // Known safe vault references and route metadata are left out before checking.
        let mut config = node.at("config").as_object().cloned().unwrap_or_default();
        config.shift_remove("secretRef");
        config.shift_remove("hasSecret");
        let mut scanned = Map::new();
        if node.has("label") {
            scanned.insert("label".into(), node.at("label").clone());
        }
        scanned.insert("config".into(), Value::Object(config));
        let mut hits = Vec::new();
        find_secret_in_value(&Value::Object(scanned), "", &mut hits);
        if !hits.is_empty() {
            let label = if bk_base::json::truthy(node.at("label")) { node.at("label") } else { node.at("id") };
            findings.push(SecretFinding {
                node_id: node.text("id").map(str::to_owned),
                label: js::string(label),
                reasons: hits.into_iter().map(|hit| hit.reason).collect(),
            });
        }
    }
    if let Some(description) = workflow.text("description") {
        let mut hits = Vec::new();
        find_secret_in_value(&Value::String(description.to_owned()), "description", &mut hits);
        if !hits.is_empty() {
            findings.push(SecretFinding { node_id: None, label: "Workflow description".into(), reasons: hits.into_iter().map(|hit| hit.reason).collect() });
        }
    }
    findings
}

fn named(findings: &[SecretFinding]) -> String {
    findings.iter().map(|finding| format!("{} ({})", finding.label, finding.reasons.join(", "))).collect::<Vec<_>>().join("; ")
}

fn bot_name(bots: &[Bot], id: &Value) -> Option<String> {
    id.as_str().and_then(|id| bots.iter().find(|bot| bot.id == id)).map(|bot| bot.name.clone())
}

fn pin_bot_name(holder: &mut Value, bots: &[Bot], agents: &mut Vec<String>) {
    let Some(dispatch) = holder.fields().get_mut("dispatch").filter(|dispatch| bk_base::json::truthy(dispatch.at("botId"))) else { return };
    let name = bot_name(bots, dispatch.at("botId")).or_else(|| dispatch.text("botName").map(str::to_owned));
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        dispatch.put("botName", name.clone());
        if !agents.contains(&name) {
            agents.push(name);
        }
    }
    dispatch.drop_field("botId");
}

/// Exports a workflow as portable JSON. Bot ids become names, webhook secrets, route ids and local
/// chat ids are left out, and a workflow with a secret in it is refused.
pub fn export_workflow(workflow: &Value, bots: &[Bot], app_version: &str) -> Result<Value> {
    if !workflow.is_object() {
        return Err(Error::new("Workflow not found."));
    }
    let secrets = detect_secrets_in_workflow(workflow);
    if !secrets.is_empty() {
        return Err(Error::coded("WORKFLOW_SECRET_REFUSED", format!("Cannot export workflow containing a secret. Remove secrets from: {}", named(&secrets))));
    }
    let mut agents: Vec<String> = Vec::new();
    let mut nodes: Vec<Value> = Vec::new();
    for node in workflow.list("nodes") {
        let mut config = if node.at("config").is_object() { node.at("config").clone() } else { json!({}) };
        let kind = node.text("kind");
        let trigger = node.text("triggerKind");
        if bk_base::json::truthy(config.at("botId")) {
            let name = bot_name(bots, config.at("botId")).or_else(|| config.text("botName").map(str::to_owned));
            if let Some(name) = name.filter(|name| !name.is_empty()) {
                config.put("botName", name.clone());
                if !agents.contains(&name) {
                    agents.push(name);
                }
            }
            config.drop_field("botId");
        }
        // External principal ids are minted per host; they are left out of a portable export.
        if config.at("actor").text("kind") == Some("external") {
            config.drop_field("actor");
        }
        config.drop_field("externalAgentId");
        // Channel destinations name this computer's own connections and people.
        if kind == Some("output") {
            config.drop_field("channels");
        }
        config.drop_field("credentials");
        config.drop_field("allowExternalCredentials");
        if kind == Some("trigger") {
            match trigger {
                Some("webhook") => {
                    for key in ["secretRef", "secret", "routeId", "hasSecret"] {
                        config.drop_field(key);
                    }
                }
                Some("task") => config.drop_field("taskId"),
                Some("routine") => config.drop_field("routineChatId"),
                Some("chat") => config.drop_field("chatId"),
                _ => {}
            }
        }
        if kind == Some("output") {
            config.drop_field("chatId");
            if config.at("card").is_object() {
                pin_bot_name(config.fields().get_mut("card").expect("checked above"), bots, &mut agents);
            }
            if config.at("a2ui").is_object() && !config.at("a2ui").is_array() {
                pin_bot_name(config.fields().get_mut("a2ui").expect("checked above"), bots, &mut agents);
            }
        }
        let mut out = Map::new();
        out.insert("id".into(), node.at("id").clone());
        out.insert("kind".into(), node.at("kind").clone());
        if bk_base::json::truthy(node.at("triggerKind")) {
            out.insert("triggerKind".into(), node.at("triggerKind").clone());
        }
        if node.has("label") {
            out.insert("label".into(), node.at("label").clone());
        }
        if bk_base::json::truthy(node.at("position")) {
            let rounded = |axis: &str| bk_base::json::number(js::round(js::to_number(node.at("position").at(axis))));
            out.insert("position".into(), json!({"x": rounded("x"), "y": rounded("y")}));
        }
        out.insert("config".into(), config);
        nodes.push(Value::Object(out));
    }
    let edges: Vec<Value> = workflow
        .list("edges")
        .iter()
        .map(|edge| {
            let mut out = Map::new();
            if edge.has("id") {
                out.insert("id".into(), edge.at("id").clone());
            }
            out.insert("from".into(), edge.at("from").clone());
            out.insert("to".into(), edge.at("to").clone());
            if bk_base::json::truthy(edge.at("branch")) && edge.text("branch") != Some("default") {
                out.insert("branch".into(), edge.at("branch").clone());
            }
            Value::Object(out)
        })
        .collect();
    let description = if workflow.at("description").is_null() { json!("") } else { workflow.at("description").clone() };
    Ok(json!({
        "format": WORKFLOW_FILE_FORMAT,
        "schemaVersion": WORKFLOW_SCHEMA_VERSION,
        "appVersion": app_version,
        "exportedAt": time::iso(bk_base::now_ms()),
        "agents": agents,
        "workflow": {"name": workflow.at("name"), "description": description, "nodes": nodes, "edges": edges},
    }))
}

/// What an import makes: the workflow to create, and the agents that matched no bot here.
pub struct Imported {
    pub draft: Value,
    pub unresolved_agents: Vec<Value>,
}

fn push_unique(list: &mut Vec<Value>, value: Value) {
    if !list.contains(&value) {
        list.push(value);
    }
}

/// `${value}` in a template literal.
fn templated(value: &Value) -> String {
    js::string(value)
}

/// Checks an imported `botkins.workflow` document and turns it into a draft: files from a newer
/// version or with unknown kinds are refused, as are files with secrets; agent names are matched to
/// bots here (an override in `agent_map`, else the name); it always starts paused.
pub fn parse_imported_workflow(raw: &Value, bots: &[Bot], agent_map: &Value) -> Result<Imported> {
    let parsed;
    let doc = match raw.as_str() {
        Some(text) => {
            parsed = serde_json::from_str::<Value>(text).map_err(|_| Error::new("This file is not valid JSON."))?;
            &parsed
        }
        None => raw,
    };
    if !doc.is_object() || doc.text("format") != Some(WORKFLOW_FILE_FORMAT) || !bk_base::json::truthy(doc.at("workflow")) {
        return Err(Error::new("This file is not a Botkins workflow file."));
    }
    let workflow = doc.at("workflow");
    let mut unsupported: Vec<String> = Vec::new();
    if let Some(version) = doc.at("schemaVersion").as_f64().filter(|version| *version > WORKFLOW_SCHEMA_VERSION as f64) {
        unsupported.push(format!("schema v{}", js::number(version)));
    }
    let nodes = workflow.list("nodes");
    for node in nodes {
        let kind = node.at("kind");
        if !kind.as_str().is_some_and(|kind| NODE_KINDS.contains(&kind)) {
            unsupported.push(format!("step \"{}\"", if kind.is_null() { "unknown".into() } else { templated(kind) }));
        } else if kind.as_str() == Some("trigger") && !node.at("triggerKind").as_str().is_some_and(|kind| TRIGGER_KINDS.contains(&kind)) {
            let trigger = node.at("triggerKind");
            unsupported.push(format!("trigger \"{}\"", if trigger.is_null() { "unknown".into() } else { templated(trigger) }));
        } else if kind.as_str() == Some("output") {
            let destination = node.at("config").at("destination");
            if bk_base::json::truthy(destination) && !destination.as_str().is_some_and(|destination| OUTPUT_DESTINATIONS.contains(&destination)) {
                unsupported.push(format!("output \"{}\"", templated(destination)));
            }
        }
    }
    if !unsupported.is_empty() {
        let mut unique: Vec<String> = Vec::new();
        for item in unsupported {
            if !unique.contains(&item) {
                unique.push(item);
            }
        }
        return Err(Error::coded(
            "WORKFLOW_UPDATE_REQUIRED",
            format!("Update required: this workflow was created in a newer version of Botkins and uses unsupported features ({}).", unique.join(", ")),
        ));
    }
    let secrets = detect_secrets_in_workflow(workflow);
    if !secrets.is_empty() {
        return Err(Error::coded("WORKFLOW_SECRET_REFUSED", format!("Import refused: this workflow file contains a secret in {}.", named(&secrets))));
    }

    let mut by_lower_name: Vec<(String, &Bot)> = Vec::new();
    for bot in bots {
        let lower = bot.name.to_lowercase();
        match by_lower_name.iter_mut().find(|(name, _)| *name == lower) {
            Some(entry) => entry.1 = bot,
            None => by_lower_name.push((lower, bot)),
        }
    }
    let fallback = bots.first();
    let mut unresolved: Vec<Value> = Vec::new();
    let find = |name: &Value| -> Option<&Bot> {
        let mapped = agent_map.get(js::string(name)).filter(|mapped| bk_base::json::truthy(mapped));
        match mapped {
            Some(id) => bots.iter().find(|bot| id.as_str() == Some(bot.id.as_str())),
            None => {
                let lower = js::string(name).to_lowercase();
                by_lower_name.iter().find(|(known, _)| *known == lower).map(|(_, bot)| *bot)
            }
        }
    };
    let mut resolved: Vec<Value> = Vec::new();
    for node in nodes {
        let mut config = if node.at("config").is_null() { json!({}) } else { node.at("config").clone() };
        if bk_base::json::truthy(config.at("botName")) {
            let name = config.at("botName").clone();
            match find(&name) {
                Some(bot) => config.put("botId", bot.id.clone()),
                None => {
                    unresolved.push(name);
                    if let Some(fallback) = fallback.filter(|_| node.text("kind") == Some("agent")) {
                        config.put("botId", fallback.id.clone());
                    }
                }
            }
        }
        if node.text("kind") == Some("output") && bk_base::json::truthy(config.at("card").at("dispatch").at("botName")) {
            let name = config.at("card").at("dispatch").at("botName").clone();
            match find(&name) {
                Some(bot) => {
                    if let Some(dispatch) = config.fields().get_mut("card").and_then(|card| card.fields().get_mut("dispatch")) {
                        dispatch.put("botId", bot.id.clone());
                    }
                }
                None => push_unique(&mut unresolved, name),
            }
        }
        // Imported secrets, credential attachments, foreign external principal ids and route ids are never accepted.
        config.drop_field("credentials");
        config.drop_field("allowExternalCredentials");
        if config.at("actor").text("kind") == Some("external") {
            config.drop_field("actor");
            if bk_base::json::truthy(config.at("externalAgentName")) {
                let name = config.at("externalAgentName").clone();
                push_unique(&mut unresolved, name);
            }
        }
        config.drop_field("externalAgentId");
        if node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("webhook") {
            for key in ["secretRef", "secret", "routeId", "hasSecret"] {
                config.drop_field(key);
            }
        }
        let mut out = Map::new();
        out.insert("id".into(), node.at("id").clone());
        out.insert("kind".into(), node.at("kind").clone());
        if bk_base::json::truthy(node.at("triggerKind")) {
            out.insert("triggerKind".into(), node.at("triggerKind").clone());
        }
        if node.has("label") {
            out.insert("label".into(), node.at("label").clone());
        }
        if bk_base::json::truthy(node.at("position")) {
            out.insert("position".into(), node.at("position").clone());
        }
        out.insert("config".into(), config);
        resolved.push(Value::Object(out));
    }
    let mut unique: Vec<Value> = Vec::new();
    for name in unresolved {
        push_unique(&mut unique, name);
    }
    let text = |value: &Value, fallback: &str, max: usize| -> String {
        let text = if value.is_null() { fallback.to_owned() } else { js::string(value) };
        js::head(&text, max).to_owned()
    };
    let edges = if workflow.at("edges").is_array() { workflow.at("edges").clone() } else { json!([]) };
    Ok(Imported {
        draft: json!({
            "name": text(workflow.at("name"), "Imported workflow", 80),
            "description": text(workflow.at("description"), "", 500),
            "enabled": false,
            "nodes": resolved,
            "edges": edges,
        }),
        unresolved_agents: unique,
    })
}
