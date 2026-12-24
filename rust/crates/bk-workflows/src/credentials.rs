//! The credentials a workflow step carries: where each may be sent, what a bot's change to a
//! credentialed step does, and the card the owner reads before it is saved.
//!
//! A step's saved credentials are only as safe as what decides how they are used: its prompt, the
//! bot that runs it, the triggers that start the workflow and the steps that feed it. A bot may
//! change any of these for a credentialed step only after the owner approves a card that shows the
//! change, and what is saved is exactly what the owner saw (the review key).
//!
//! Follows workflow-credential-destinations.mjs, workflow-credential-review.mjs and the credential
//! parts of workflows.mjs.

use std::collections::{BTreeSet, HashSet, VecDeque};

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_plugins::shown::shown_text;
use bk_state::Bot;
use regex::Regex;
use sha2::{Digest, Sha256};
use url::Url;

use crate::{
    fields::{MAX_WORKFLOW_CREDENTIALS, WORKFLOW_EXTERNAL_TRIGGER_KINDS},
    util::clamp_str,
};

pub const MAX_CREDENTIAL_DESTINATIONS: usize = 10;
const MAX_DESTINATION_LENGTH: usize = 200;

fn scheme_start() -> Regex {
    Regex::new(r"(?i)^[a-z][a-z0-9+.-]*:").expect("a pattern")
}

/// One destination in its stored form, or the sentence that says why it is refused.
pub fn clean_credential_destination(raw: &Value) -> std::result::Result<String, String> {
    let text = raw.as_str().map(js::trim).unwrap_or_default();
    if text.is_empty() {
        return Err("A destination must be a host or an https:// address.".into());
    }
    if js::len(text) > MAX_DESTINATION_LENGTH {
        return Err(format!("The destination \"{}…\" is too long.", js::head(text, 60)));
    }
    if text.chars().any(|c| js::is_space(c) || c == '*') {
        return Err(format!("The destination \"{text}\" can't hold spaces or wildcards."));
    }
    let is_url = scheme_start().is_match(text);
    if is_url && !text.get(..8).is_some_and(|start| start.eq_ignore_ascii_case("https://")) {
        return Err(format!("The destination \"{text}\" must use https://."));
    }
    let url = Url::parse(&if is_url { text.to_owned() } else { format!("https://{text}") })
        .map_err(|_| format!("The destination \"{text}\" is not a valid host or address."))?;
    let query = url.query().is_some_and(|query| !query.is_empty());
    let fragment = url.fragment().is_some_and(|fragment| !fragment.is_empty());
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || query || fragment {
        return Err(format!("The destination \"{text}\" must be a plain https host or path, with no login, query or fragment."));
    }
    let host = url.host_str().unwrap_or_default().to_lowercase();
    if !host.contains('.') || bk_credentials::domain::registrable_domain(&host).is_none() {
        return Err(format!("The destination \"{text}\" is not a public host."));
    }
    if !is_url {
        if url.port().is_some() || url.path() != "/" || text.contains(['/', '?', '#', '@', ':']) {
            return Err(format!("Write \"{text}\" as a host alone (api.example.com) or as a full https:// address."));
        }
        return Ok(host);
    }
    let origin = url.origin().ascii_serialization();
    if url.path() == "/" && !text.ends_with('/') {
        return Ok(format!("{origin}/"));
    }
    Ok(format!("{origin}{}", url.path()))
}

/// Cleans a list of destinations. `strict` gives the first error instead of dropping bad entries.
pub fn clean_credential_destinations(raw: &Value, strict: bool) -> std::result::Result<Vec<String>, String> {
    let Some(items) = raw.as_array() else {
        return if strict { Err("destinations must be a list of hosts or https:// addresses.".into()) } else { Ok(Vec::new()) };
    };
    if strict && items.len() > MAX_CREDENTIAL_DESTINATIONS {
        return Err(format!("A credential can have at most {MAX_CREDENTIAL_DESTINATIONS} destinations."));
    }
    let mut list: Vec<String> = Vec::new();
    for item in items {
        match clean_credential_destination(item) {
            Err(error) if strict => return Err(error),
            Err(_) => continue,
            Ok(value) => {
                if !list.contains(&value) {
                    list.push(value);
                }
                if list.len() >= MAX_CREDENTIAL_DESTINATIONS {
                    break;
                }
            }
        }
    }
    Ok(list)
}

/// Whether `target` (a full URL) is allowed by one of the stored destinations. No list allows anything.
pub fn credential_destination_allowed(target: &str, destinations: Option<&Value>) -> bool {
    let Some(destinations) = destinations.and_then(Value::as_array) else { return true };
    let Ok(url) = Url::parse(target) else { return false };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or_default().to_lowercase();
    for entry in destinations.iter().filter_map(Value::as_str).filter(|entry| !entry.is_empty()) {
        if !entry.starts_with("https://") {
            if host == entry && url.port().is_none() {
                return true;
            }
            continue;
        }
        let Ok(pin) = Url::parse(entry) else { continue };
        if pin.origin() != url.origin() {
            continue;
        }
        let prefix = pin.path();
        if prefix == "/" || url.path() == prefix {
            return true;
        }
        let base = if prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
        if url.path().starts_with(&base) {
            return true;
        }
    }
    false
}

/// Keeps only the non-secret metadata of the credentials on an agent step.
pub fn clean_workflow_credentials(list: &Value) -> Vec<Value> {
    let Some(items) = list.as_array() else { return Vec::new() };
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in items {
        if !raw.is_object() {
            continue;
        }
        let id = clamp_str(raw.at("id"), 200);
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let name = Some(clamp_str(raw.at("name"), 120)).filter(|name| !name.is_empty()).unwrap_or_else(|| id.clone());
        let source = Some(clamp_str(raw.at("source"), 40)).filter(|source| !source.is_empty()).unwrap_or_else(|| "vault".into());
        let kind = clamp_str(raw.at("kind"), 40);
        // A destinations list that is there stays there, even when it cleans to nothing: an empty list allows nothing.
        let destinations = raw.at("destinations").is_array().then(|| clean_credential_destinations(raw.at("destinations"), false).unwrap_or_default());
        let mut entry = Map::new();
        entry.insert("id".into(), id.into());
        entry.insert("name".into(), name.into());
        entry.insert("source".into(), source.into());
        if !kind.is_empty() {
            entry.insert("kind".into(), kind.into());
        }
        if let Some(destinations) = destinations {
            entry.insert("destinations".into(), destinations.into());
        }
        out.push(Value::Object(entry));
        if out.len() >= MAX_WORKFLOW_CREDENTIALS {
            break;
        }
    }
    out
}

/// The credential list a bot proposes for a step: `{ id, destinations }` each. An id the step already
/// carries may leave out `destinations` to keep what it has; a new or changed one pins at least one.
pub fn proposed_credentials(raw: &Value, before: &[Value], node_id: &str) -> Result<Vec<Value>> {
    let Some(items) = raw.as_array() else { refuse!("Credentials on {node_id} must be a list of {{ id, destinations }}.") };
    if items.len() > MAX_WORKFLOW_CREDENTIALS {
        refuse!("Step {node_id} can attach at most {MAX_WORKFLOW_CREDENTIALS} credentials.");
    }
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let id = item.text("id").map(|id| js::trim(id).to_owned()).unwrap_or_default();
        if id.is_empty() {
            refuse!("Each credential on {node_id} needs the id that find_saved_credentials returned.");
        }
        if !seen.insert(id.clone()) {
            refuse!("Duplicate credential id \"{id}\" on {node_id}.");
        }
        let kept = before.iter().find(|credential| credential.text("id") == Some(id.as_str()));
        if !item.has("destinations")
            && let Some(kept) = kept
        {
            out.push(kept.clone());
            continue;
        }
        let list = match clean_credential_destinations(item.at("destinations"), true) {
            Ok(list) => list,
            Err(error) => refuse!("Credential \"{id}\" on {node_id}: {error}"),
        };
        if list.is_empty() {
            refuse!("Credential \"{id}\" on {node_id} needs at least one destination (a host like api.example.com, or an https:// address).");
        }
        let mut entry = Map::new();
        entry.insert("id".into(), id.clone().into());
        entry.insert("name".into(), kept.and_then(|kept| kept.filled("name")).map_or(id.clone(), str::to_owned).into());
        entry.insert("source".into(), kept.and_then(|kept| kept.filled("source")).unwrap_or("vault").into());
        if let Some(kind) = kept.and_then(|kept| kept.filled("kind")) {
            entry.insert("kind".into(), kind.into());
        }
        entry.insert("destinations".into(), list.into());
        out.push(Value::Object(entry));
    }
    Ok(out)
}

/// Whether a workflow has an Agent step with attached credentials.
pub fn has_credentialed_steps(workflow: &Value) -> bool {
    workflow.list("nodes").iter().any(|node| node.text("kind") == Some("agent") && !node.at("config").list("credentials").is_empty())
}

// ── What a bot's change does to credentialed steps ───────────────────────────────────────────

/// Trigger config that Botkins itself sets or that holds a secret: never part of what is compared.
const VOLATILE_CONFIG: [&str; 6] = ["routeId", "secretRef", "secret", "hasSecret", "nextAt", "when"];

fn stable_config(config: &Value) -> Map {
    let mut keys: Vec<&String> = config.as_object().map(|map| map.keys().collect()).unwrap_or_default();
    keys.sort();
    let mut out = Map::new();
    for key in keys {
        if !VOLATILE_CONFIG.contains(&key.as_str()) {
            out.insert(key.clone(), config.at(key).clone());
        }
    }
    out
}

fn node_shape(node: &Value) -> Value {
    let mut shape = Map::new();
    shape.insert("id".into(), node.at("id").clone());
    shape.insert("kind".into(), node.at("kind").clone());
    shape.insert("label".into(), if node.at("label").is_null() { "".into() } else { node.at("label").clone() });
    if bk_base::json::truthy(node.at("triggerKind")) {
        shape.insert("triggerKind".into(), node.at("triggerKind").clone());
    }
    shape.insert("config".into(), Value::Object(stable_config(node.at("config"))));
    Value::Object(shape)
}

fn id_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    js::string(a.at("id")).cmp(&js::string(b.at("id")))
}

fn credential_shape(node: &Value) -> (Vec<Value>, bool) {
    let mut credentials: Vec<Value> = node
        .at("config")
        .list("credentials")
        .iter()
        .map(|credential| {
            let mut entry = Map::new();
            entry.insert("id".into(), credential.at("id").clone());
            if let Some(destinations) = credential.at("destinations").as_array() {
                let mut sorted: Vec<String> = destinations.iter().map(js::string).collect();
                sorted.sort();
                entry.insert("destinations".into(), sorted.into());
            }
            Value::Object(entry)
        })
        .collect();
    credentials.sort_by(id_order);
    (credentials, node.at("config").yes("allowExternalCredentials"))
}

/// The steps that feed `node_id`, and the edges between them, in a form that compares as JSON.
fn upstream_shape(workflow: Option<&Value>, node_id: &str) -> Value {
    let nodes = workflow.map_or(&[][..], |workflow| workflow.list("nodes"));
    let edges = workflow.map_or(&[][..], |workflow| workflow.list("edges"));
    let mut seen: HashSet<String> = HashSet::from([node_id.to_owned()]);
    let mut queue: VecDeque<String> = VecDeque::from([node_id.to_owned()]);
    while let Some(at) = queue.pop_front() {
        for edge in edges {
            if edge.text("to") == Some(at.as_str())
                && let Some(from) = edge.text("from")
                && seen.insert(from.to_owned())
            {
                queue.push_back(from.to_owned());
            }
        }
    }
    seen.remove(node_id);
    let mut shown: Vec<Value> = nodes.iter().filter(|node| node.text("id").is_some_and(|id| seen.contains(id))).map(node_shape).collect();
    shown.sort_by(id_order);
    let known = |id: Option<&str>| id.is_some_and(|id| seen.contains(id) || id == node_id);
    let mut lines: Vec<String> = edges
        .iter()
        .filter(|edge| known(edge.text("from")) && known(edge.text("to")))
        .map(|edge| {
            let branch = if bk_base::json::truthy(edge.at("branch")) { js::string(edge.at("branch")) } else { "default".into() };
            format!("{}>{}:{branch}", js::string(edge.at("from")), js::string(edge.at("to")))
        })
        .collect();
    lines.sort();
    json!({"nodes": shown, "edges": lines})
}

fn triggers_shape(workflow: Option<&Value>) -> Value {
    let mut shapes: Vec<Value> =
        workflow.map_or(&[][..], |workflow| workflow.list("nodes")).iter().filter(|node| node.text("kind") == Some("trigger")).map(node_shape).collect();
    shapes.sort_by(id_order);
    Value::Array(shapes)
}

fn same(a: &Value, b: &Value) -> bool {
    js::stringify(a) == js::stringify(b)
}

fn same_optional(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => same(a, b),
        _ => false,
    }
}

/// Step config that [`credential_changes`] reports under its own reason, not as a step setting.
const OWN_REASON_KEYS: [&str; 5] = ["credentials", "allowExternalCredentials", "prompt", "botId", "botName"];

fn label_of(node: Option<&Value>) -> Value {
    node.map(|node| node.at("label")).filter(|label| !label.is_null()).cloned().unwrap_or_else(|| "".into())
}

/// The step settings, other than credentials, prompt and bot, whose value differs: every field a bot
/// controls that can reach the step's turn. The label counts too.
pub fn changed_step_settings(before: Option<&Value>, after: Option<&Value>) -> Vec<String> {
    let mut keys: BTreeSet<&String> = BTreeSet::new();
    for node in [before, after].into_iter().flatten() {
        if let Some(config) = node.at("config").as_object() {
            keys.extend(config.keys());
        }
    }
    let mut out: Vec<String> = Vec::new();
    if label_of(before) != label_of(after) {
        out.push("label".into());
    }
    for key in keys {
        if OWN_REASON_KEYS.contains(&key.as_str()) {
            continue;
        }
        let config = |node: Option<&Value>| node.and_then(|node| node.at("config").get(key.as_str())).cloned();
        if !same_optional(config(before).as_ref(), config(after).as_ref()) {
            out.push(key.clone());
        }
    }
    out
}

/// The steps that feed a step, for showing: in the order the workflow has them.
pub fn upstream_nodes<'a>(workflow: Option<&'a Value>, node_id: &str) -> Vec<&'a Value> {
    let shape = upstream_shape(workflow, node_id);
    let ids: HashSet<&str> = shape.list("nodes").iter().filter_map(|node| node.text("id")).collect();
    workflow.map_or(&[][..], |workflow| workflow.list("nodes")).iter().filter(|node| node.text("id").is_some_and(|id| ids.contains(id))).collect()
}

/// A step's config without signing material and Botkins' own bookkeeping, for comparing and showing.
pub fn shown_config(node: &Value) -> Map {
    stable_config(node.at("config"))
}

fn only_narrows(before: &Value, after: &Value) -> bool {
    let (was, was_external) = credential_shape(before);
    let (now, now_external) = credential_shape(after);
    if now_external && !was_external {
        return false;
    }
    now.iter().all(|credential| was.iter().any(|previous| same(previous, credential)))
}

/// A credentialed Agent step that a bot's change touches, and why.
#[derive(Clone, Debug)]
pub struct CredentialChange {
    pub node_id: String,
    /// "credentials", "prompt", "settings", "bot", "triggers" or "upstream".
    pub reasons: Vec<&'static str>,
    /// The step as it was, or nothing for a new one.
    pub before: Option<Value>,
    /// The step as it will be.
    pub after: Value,
}

/// The credentialed Agent steps of `after` that a change from `before` (the saved workflow, or
/// nothing for a new one) touches.
pub fn credential_changes(before: Option<&Value>, after: &Value) -> Vec<CredentialChange> {
    let mut out = Vec::new();
    let triggers_changed = !same(&triggers_shape(before), &triggers_shape(Some(after)));
    for node in after.list("nodes") {
        if node.text("kind") != Some("agent") || node.at("config").list("credentials").is_empty() {
            continue;
        }
        let prev = before
            .and_then(|before| before.list("nodes").iter().find(|candidate| candidate.at("id") == node.at("id") && candidate.text("kind") == Some("agent")));
        let mut reasons: Vec<&'static str> = Vec::new();
        if prev.is_none_or(|prev| !only_narrows(prev, node)) {
            reasons.push("credentials");
        }
        let or_empty = |value: &Value| if value.is_null() { Value::from("") } else { value.clone() };
        if let Some(prev) = prev {
            if or_empty(prev.at("config").at("prompt")) != or_empty(node.at("config").at("prompt")) {
                reasons.push("prompt");
            }
            if !changed_step_settings(Some(prev), Some(node)).is_empty() {
                reasons.push("settings");
            }
            let (pc, nc) = (prev.at("config"), node.at("config"));
            if or_empty(pc.at("botId")) != or_empty(nc.at("botId")) || or_empty(pc.at("botName")) != or_empty(nc.at("botName")) {
                reasons.push("bot");
            }
            if triggers_changed {
                reasons.push("triggers");
            }
            let id = node.text("id").unwrap_or_default();
            if !same(&upstream_shape(before, id), &upstream_shape(Some(after), id)) {
                reasons.push("upstream");
            }
        }
        if !reasons.is_empty() {
            out.push(CredentialChange { node_id: js::string(node.at("id")), reasons, before: prev.cloned(), after: node.clone() });
        }
    }
    out
}

/// A fingerprint of a reviewed change: the credentialed steps, the triggers, and what feeds each step, before and after.
pub fn credential_review_key(before: Option<&Value>, after: &Value, changes: &[CredentialChange]) -> String {
    let parts: Vec<Value> = changes
        .iter()
        .map(|change| {
            json!({
                "nodeId": change.node_id,
                "reasons": change.reasons,
                "before": change.before.as_ref().map_or(Value::Null, |node| json!({"node": node_shape(node), "upstream": upstream_shape(before, &change.node_id)})),
                "after": {"node": node_shape(&change.after), "upstream": upstream_shape(Some(after), &change.node_id)},
            })
        })
        .collect();
    let text = js::stringify(&json!({"parts": parts, "triggersBefore": triggers_shape(before), "triggersAfter": triggers_shape(Some(after))}));
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Refuses a bot's change to credentialed steps that the owner did not approve, as the review key.
pub fn require_credential_approval(before: Option<&Value>, after: &Value, approved: Option<&str>) -> Result<()> {
    let changes = credential_changes(before, after);
    if changes.is_empty() {
        return Ok(());
    }
    if approved.is_some_and(|key| !key.is_empty() && key == credential_review_key(before, after, &changes)) {
        return Ok(());
    }
    Err(Error::new("This change touches a step with credentials. The computer's owner must approve it first."))
}

/// A webhook's signing secret decides who can start a workflow. On a workflow with credentialed
/// steps a bot may not set one, and every webhook trigger there keeps the secret it had.
pub fn refuse_bot_signing_secrets(before: Option<&Value>, after: &Value, pending_secrets: bool) -> Result<()> {
    // Credentials before or after: removing the last credential and setting a secret in one edit is
    // refused whole, so a bot can't strip the credentials to slip a secret change past this check.
    if !before.is_some_and(has_credentialed_steps) && !has_credentialed_steps(after) {
        return Ok(());
    }
    if pending_secrets {
        refuse!("A bot can't set a webhook signing secret on a workflow with credentials. The owner sets or rotates it in the canvas.");
    }
    for node in before.map_or(&[][..], |before| before.list("nodes")) {
        if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("webhook") {
            continue;
        }
        let now = after.list("nodes").iter().find(|candidate| candidate.at("id") == node.at("id"));
        if let Some(now) = now.filter(|now| now.text("kind") == Some("trigger") && now.text("triggerKind") == Some("webhook"))
            && now.at("config").at("secretRef") != node.at("config").at("secretRef")
        {
            refuse!("A bot can't change a webhook's signing secret on a workflow with credentials.");
        }
    }
    Ok(())
}

// ── The owner's card ─────────────────────────────────────────────────────────────────────────

fn source_label(source: &str) -> String {
    match source {
        "vault" => "Botkins Vault".into(),
        "onepassword" => "1Password".into(),
        "bitwarden" => "Bitwarden".into(),
        "protonpass" => "Proton Pass".into(),
        other => shown_text(other),
    }
}

fn reason_label(reason: &str) -> &str {
    match reason {
        "credentials" => "credentials",
        "prompt" => "step prompt",
        "settings" => "step settings",
        "bot" => "bot",
        "triggers" => "triggers",
        "upstream" => "steps that feed it",
        other => other,
    }
}

/// Text shown line by line, so a prompt keeps its lines and every hidden character is still spelled out.
fn shown_lines(text: &str) -> String {
    lines_of(text).into_iter().map(shown_text).collect::<Vec<_>>().join("\n")
}

fn credential_lines(node: &Value) -> Vec<String> {
    let list = clean_workflow_credentials(node.at("config").at("credentials"));
    if list.is_empty() {
        return vec!["  (none)".into()];
    }
    list.iter()
        .map(|credential| {
            let where_to = match credential.at("destinations").as_array() {
                Some(destinations) if !destinations.is_empty() => format!(
                    "only to {} (HTTPS requests, and logins or forms on those pages in the Botkins extension)",
                    destinations.iter().map(|destination| shown_text(&js::string(destination))).collect::<Vec<_>>().join(", ")
                ),
                Some(_) => "nowhere (no destination)".into(),
                None => "any site the prompt names (attached by you in the canvas)".into(),
            };
            format!(
                "  - {} ({}, {}). Sent {where_to}.",
                shown_text(&js::string(credential.at("name"))),
                shown_text(credential.filled("kind").unwrap_or("login")),
                source_label(credential.text("source").unwrap_or_default())
            )
        })
        .collect()
}

fn step_bot_name(bots: &[Bot], node: &Value) -> String {
    let config = node.at("config");
    let found = bots.iter().find(|bot| config.text("botId") == Some(bot.id.as_str())).or_else(|| {
        config
            .has("botName")
            .then(|| bots.iter().find(|bot| bot.name.to_lowercase() == js::string(config.at("botName")).to_lowercase()))
            .flatten()
            .filter(|_| bk_base::json::truthy(config.at("botName")))
    });
    let name = found
        .map(|bot| bot.name.clone())
        .filter(|name| !name.is_empty())
        .or_else(|| bk_base::json::truthy(config.at("botName")).then(|| js::string(config.at("botName"))))
        .or_else(|| bk_base::json::truthy(config.at("botId")).then(|| js::string(config.at("botId"))))
        .or_else(|| bots.iter().find(|bot| bot.extra.truthy("primary")).or_else(|| bots.first()).map(|bot| bot.name.clone()).filter(|name| !name.is_empty()))
        .unwrap_or_else(|| "the main bot".into());
    shown_text(&name)
}

/// A config, without signing material, one key per line, for the card.
fn config_lines(config: &Map, indent: &str) -> Vec<String> {
    if config.is_empty() {
        return vec![format!("{indent}(no settings)")];
    }
    config
        .iter()
        .map(|(key, value)| {
            let body = shown_lines(&js::stringify_indented(value, 1)).split('\n').collect::<Vec<_>>().join(&format!("\n{indent}  "));
            format!("{indent}{}: {body}", shown_text(key))
        })
        .collect()
}

fn node_scope_lines(node: &Value, indent: &str) -> Vec<String> {
    let kind = if node.text("kind") == Some("trigger") { node.at("triggerKind") } else { node.at("kind") };
    let label = if bk_base::json::truthy(node.at("label")) { node.at("label") } else { node.at("id") };
    let head = format!("{indent}- {} \"{}\" ({})", shown_text(&js::string(kind)), shown_text(&js::string(label)), shown_text(&js::string(node.at("id"))));
    let mut lines = vec![head];
    lines.extend(config_lines(&shown_config(node), &format!("{indent}    ")));
    lines
}

fn trigger_lines(workflow: Option<&Value>) -> Vec<String> {
    let triggers: Vec<&Value> =
        workflow.map_or(&[][..], |workflow| workflow.list("nodes")).iter().filter(|node| node.text("kind") == Some("trigger")).collect();
    if triggers.is_empty() {
        return vec!["  (none)".into()];
    }
    triggers.iter().flat_map(|node| node_scope_lines(node, "  ")).collect()
}

fn upstream_lines(workflow: Option<&Value>, node_id: &str) -> Vec<String> {
    let all = upstream_nodes(workflow, node_id);
    let nodes: Vec<&&Value> = all.iter().filter(|node| node.text("kind") != Some("trigger")).collect();
    let mut ids: HashSet<&str> = all.iter().filter_map(|node| node.text("id")).collect();
    ids.insert(node_id);
    let edges: Vec<String> = workflow
        .map_or(&[][..], |workflow| workflow.list("edges"))
        .iter()
        .filter(|edge| edge.text("from").is_some_and(|from| ids.contains(from)) && edge.text("to").is_some_and(|to| ids.contains(to)))
        .map(|edge| {
            let branch = if bk_base::json::truthy(edge.at("branch")) { js::string(edge.at("branch")) } else { "default".into() };
            format!("  {} -> {} ({})", shown_text(&js::string(edge.at("from"))), shown_text(&js::string(edge.at("to"))), shown_text(&branch))
        })
        .collect();
    let mut lines = vec!["  Paths into this step:".to_owned()];
    if edges.is_empty() {
        lines.push("    (nothing)".into());
    } else {
        lines.extend(edges.into_iter().map(|line| format!("  {line}")));
    }
    if nodes.is_empty() {
        lines.push("  (no other steps before it)".into());
    } else {
        lines.extend(nodes.iter().flat_map(|node| node_scope_lines(node, "  ")));
    }
    lines
}

fn step_settings(node: &Value) -> Map {
    let config: Map = node
        .at("config")
        .as_object()
        .map(|config| config.iter().filter(|(key, _)| !OWN_REASON_KEYS.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect())
        .unwrap_or_default();
    shown_config(&json!({"config": config}))
}

/// The text of the owner's card for a bot's change to credentialed steps. Names and sources only, never a value.
pub fn credential_card_detail(bots: &[Bot], before: Option<&Value>, after: &Value, changes: &[CredentialChange]) -> String {
    let external: Vec<&Value> = after
        .list("nodes")
        .iter()
        .filter(|node| node.text("kind") == Some("trigger") && node.text("triggerKind").is_some_and(|kind| WORKFLOW_EXTERNAL_TRIGGER_KINDS.contains(&kind)))
        .collect();
    let mut lines: Vec<String> = vec![
        "A bot wants a workflow step to use saved credentials. The step's bot calls use_credential on its own, with nobody watching, every time the workflow runs.".into(),
        String::new(),
        format!("Workflow: {}", shown_text(&js::string(after.at("name")))),
        "Triggers now:".into(),
    ];
    lines.extend(trigger_lines(Some(after)));
    if before.is_some() && changes.iter().any(|change| change.reasons.contains(&"triggers")) {
        lines.push("Triggers before:".into());
        lines.extend(trigger_lines(before));
    }
    for change in changes {
        let node = &change.after;
        let prev = change.before.as_ref();
        let external_on = node.at("config").yes("allowExternalCredentials") && !external.is_empty();
        let label = if bk_base::json::truthy(node.at("label")) { node.at("label") } else { node.at("id") };
        lines.push(String::new());
        let reasons = change.reasons.iter().map(|reason| reason_label(reason)).collect::<Vec<_>>().join(", ");
        lines.push(format!("Step: {}{}", shown_text(&js::string(label)), if prev.is_some() { format!(" (changed: {reasons})") } else { " (new)".into() }));
        let was_bot = match prev {
            Some(prev) if change.reasons.contains(&"bot") => format!(" (was {})", step_bot_name(bots, prev)),
            _ => String::new(),
        };
        lines.push(format!("Runs as: {}{was_bot}", step_bot_name(bots, node)));
        lines.push("Credentials:".into());
        lines.extend(credential_lines(node));
        if let Some(prev) = prev.filter(|_| change.reasons.contains(&"credentials")) {
            lines.push("Credentials before:".into());
            lines.extend(credential_lines(prev));
        }
        if external_on {
            lines.push(format!(
                "WARNING: this step uses its credentials on runs started from outside ({}). A stranger's text can then steer the step.",
                external.iter().map(|node| shown_text(&js::string(node.at("triggerKind")))).collect::<Vec<_>>().join(", ")
            ));
        }
        lines.push("Step settings (output fields and their descriptions reach the step's turn too):".into());
        lines.extend(config_lines(&step_settings(node), "  "));
        if let Some(prev) = prev.filter(|_| change.reasons.contains(&"settings")) {
            lines.push(format!(
                "Changed settings: {}",
                changed_step_settings(Some(prev), Some(node)).iter().map(|key| shown_text(key)).collect::<Vec<_>>().join(", ")
            ));
            lines.push("Step settings before:".into());
            lines.extend(config_lines(&step_settings(prev), "  "));
        }
        lines.push("Steps that feed it:".into());
        lines.extend(upstream_lines(Some(after), &change.node_id));
        if prev.is_some() && change.reasons.contains(&"upstream") {
            lines.push("Steps that fed it before:".into());
            lines.extend(upstream_lines(before, &change.node_id));
        }
        if let Some(prev) = prev.filter(|_| change.reasons.contains(&"prompt")) {
            lines.push(String::new());
            lines.push("Prompt before:".into());
            lines.push(shown_lines(&string_or_empty(prev.at("config").at("prompt"))));
        }
        lines.push(String::new());
        lines.push(if prev.is_some() && change.reasons.contains(&"prompt") { "Prompt now:" } else { "Prompt:" }.into());
        lines.push(shown_lines(&string_or_empty(node.at("config").at("prompt"))));
    }
    lines.join("\n")
}

/// `String(value ?? "")`.
fn string_or_empty(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// Splits like `/\r?\n/`, so a line keeps no carriage return.
fn lines_of(text: &str) -> Vec<&str> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect()
}
