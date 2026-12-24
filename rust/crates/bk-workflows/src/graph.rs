//! Making a workflow's graph from what a person, a bot or a file gave: nodes, edges, schedules,
//! webhook triggers, scope and mode, and the checks before a workflow is saved.
//!
//! Follows `normalizeGraph`, `scopeFields`, `prepareCreate`, `prepareUpdate` and the layout helpers
//! of desktop/desktop/workflows.mjs.

use std::collections::{HashMap, HashSet, VecDeque};

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_state::{Bot, Docs, State};

use crate::{
    collab::{Around, clean_notify_channels, only_keeps_notify_channels},
    credentials::{clean_workflow_credentials, proposed_credentials, refuse_bot_signing_secrets},
    fields::{MAX_WORKFLOW_CREDENTIALS, NODE_KINDS, TRIGGER_KINDS, Validation, WORKFLOW_MODES, default_node_label, parse_template_tokens, validate_workflow},
    util::clamp_str,
    webhook,
};

/// The next `updatedAt` of a workflow: now, but always later than its last one. A bot's approved change is refused
/// when `updatedAt` moved while the card waited, so two changes in the same millisecond must still differ.
pub fn next_updated_at(workflow: &Value, now: i64) -> i64 {
    now.max(workflow.at("updatedAt").as_f64().map_or(0.0, |at| if at.is_nan() { 0.0 } else { at }) as i64 + 1)
}

/// A workflow without the references to its vault entries, as it goes to the apps.
pub fn sanitize_workflow(workflow: &Value) -> Value {
    let Some(map) = workflow.as_object() else { return workflow.clone() };
    let mut out = map.clone();
    let nodes: Vec<Value> = workflow
        .at("nodes")
        .as_array()
        .map(|nodes| nodes.as_slice())
        .unwrap_or_default()
        .iter()
        .map(|node| {
            if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("webhook") {
                return node.clone();
            }
            let mut config = node.object("config").cloned().unwrap_or_default();
            let had = config.get("secretRef").is_some_and(bk_base::json::truthy);
            config.shift_remove("secretRef");
            config.shift_remove("secret");
            let has_secret = had || node.at("config").truthy("hasSecret");
            config.insert("hasSecret".into(), has_secret.into());
            let mut node = node.clone();
            node["config"] = Value::Object(config);
            node
        })
        .collect();
    out.insert("nodes".into(), Value::Array(nodes));
    Value::Object(out)
}

/// Places nodes in columns from left (triggers) to right (outputs) when they have no position.
pub fn auto_layout_nodes(nodes: &mut [Value], edges: &[Value]) {
    let ids: HashSet<String> = nodes.iter().filter_map(|node| node.text("id").map(str::to_owned)).collect();
    let mut outgoing: HashMap<String, Vec<String>> = ids.iter().map(|id| (id.clone(), Vec::new())).collect();
    let mut in_degree: HashMap<String, i64> = ids.iter().map(|id| (id.clone(), 0)).collect();
    for edge in edges {
        let (Some(from), Some(to)) = (edge.text("from"), edge.text("to")) else { continue };
        if ids.contains(from) && ids.contains(to) {
            outgoing.entry(from.to_owned()).or_default().push(to.to_owned());
            *in_degree.entry(to.to_owned()).or_insert(0) += 1;
        }
    }
    let mut depth: HashMap<String, i64> = HashMap::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    for node in nodes.iter() {
        let Some(id) = node.text("id") else { continue };
        if node.text("kind") == Some("trigger") || in_degree.get(id).copied().unwrap_or(0) == 0 {
            depth.insert(id.to_owned(), 0);
            queue.push_back(id.to_owned());
        }
    }
    while let Some(id) = queue.pop_front() {
        let d = depth.get(&id).copied().unwrap_or(0);
        for next in outgoing.get(&id).cloned().unwrap_or_default() {
            // A step can sit no deeper than there are steps. The JavaScript never stops on a cycle that a trigger leads into;
            // here the layout ends and the cycle is refused where it is checked.
            if d < nodes.len() as i64 && depth.get(&next).is_none_or(|previous| *previous < d + 1) {
                depth.insert(next.clone(), d + 1);
                queue.push_back(next);
            }
        }
    }
    let mut rows: HashMap<i64, i64> = HashMap::new();
    for node in nodes.iter_mut() {
        let column = node.text("id").and_then(|id| depth.get(id)).copied().unwrap_or(0);
        let row = rows.entry(column).or_insert(0);
        let placed = node.object("position").is_some_and(|position| position.at("x").is_number() && position.at("y").is_number());
        if !placed {
            node["position"] = json!({"x": 64 + column * 340, "y": 72 + *row * 190});
        }
        *row += 1;
    }
}

/// What the graph needs from the rest of the host while it is made.
pub struct Cx<'a> {
    pub state: &'a State,
    pub around: &'a Around,
    pub now: i64,
}

/// A graph, ready to be checked and saved.
pub struct Graph {
    pub nodes: Vec<Value>,
    pub edges: Vec<Value>,
    /// The secrets a person typed for webhook triggers, by node id. They are kept in the vault when the workflow is saved.
    pub secrets: Vec<(String, String)>,
}

fn short_id(prefix: &str) -> String {
    format!("{prefix}{}", &bk_base::uuid()[..8])
}

fn text_or<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.text(key).filter(|text| !text.is_empty())
}

fn bot_named<'a>(bots: &'a [Bot], name: &str) -> Option<&'a Bot> {
    let wanted = js::trim(name).to_lowercase();
    bots.iter().find(|bot| bot.name.to_lowercase() == wanted)
}

fn graph_signature(nodes: &[Value], edges: &[Value]) -> String {
    let signature: Vec<Value> = nodes
        .iter()
        .map(|node| {
            let mut config = node.object("config").cloned().unwrap_or_default();
            for key in ["secretRef", "hasSecret", "routeId"] {
                config.shift_remove(key);
            }
            json!({"id": node.at("id").as_str().unwrap_or_default(), "kind": node.at("kind").as_str().unwrap_or_default(), "triggerKind": node.at("triggerKind").as_str().map_or(Value::Null, Value::from), "cfg": config})
        })
        .collect();
    let mut edge_keys: Vec<String> = edges
        .iter()
        .map(|edge| {
            let branch = edge.at("branch");
            format!(
                "{}->{}:{}",
                js::string(edge.at("from")),
                js::string(edge.at("to")),
                if bk_base::json::truthy(branch) { js::string(branch) } else { "default".into() }
            )
        })
        .collect();
    edge_keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    js::stringify(&json!({"nodes": signature, "edges": edge_keys}))
}

/// The nodes and edges a person, a bot or a file gave, as they are kept.
pub fn normalize_graph(cx: &Cx, raw_nodes: &Value, raw_edges: &Value, existing_nodes: &[Value], by: &str, existing_edges: &[Value]) -> Result<Graph> {
    let bots = cx.state.bots();
    let mut secrets: Vec<(String, String)> = Vec::new();
    let mut nodes: Vec<Value> = Vec::new();

    for raw in raw_nodes.as_array().map(Vec::as_slice).unwrap_or_default() {
        let id = Some(clamp_str(raw.at("id"), 80)).filter(|id| !id.is_empty()).unwrap_or_else(|| short_id("n_"));
        let kind = raw.text("kind").filter(|kind| NODE_KINDS.contains(kind)).unwrap_or("agent");
        let previous = existing_nodes.iter().find(|node| node.text("id") == Some(id.as_str()));
        let mut config: Map = raw.object("config").cloned().unwrap_or_default();

        if !config.get("botId").is_some_and(bk_base::json::truthy)
            && let Some(name) = config.text("botName").filter(|name| !js::trim(name).is_empty())
            && let Some(bot) = bot_named(bots, name)
        {
            config.insert("botId".into(), bot.id.clone().into());
        }

        let trigger_kind = raw.text("triggerKind").filter(|kind| TRIGGER_KINDS.contains(kind)).unwrap_or("manual");
        let mut node = Map::new();
        node.insert("id".into(), id.clone().into());
        node.insert("kind".into(), kind.into());
        if kind == "trigger" {
            node.insert("triggerKind".into(), trigger_kind.into());
        }
        let label = Some(clamp_str(raw.at("label"), 80))
            .filter(|label| !label.is_empty())
            .unwrap_or_else(|| default_node_label(&json!({"kind": kind, "triggerKind": raw.at("triggerKind")})).to_owned());
        node.insert("label".into(), label.clone().into());
        let position = raw.at("position");
        if position.at("x").is_number() && position.at("y").is_number() {
            let round = |value: &Value| bk_base::json::number(js::round(value.as_f64().unwrap_or_default()));
            node.insert("position".into(), json!({"x": round(position.at("x")), "y": round(position.at("y"))}));
        }

        let original = config.clone();
        let is_trigger = |wanted: &str| kind == "trigger" && trigger_kind == wanted;

        if is_trigger("schedule") {
            let cfg = config.clone();
            node.insert("config".into(), Value::Object(schedule_config(cx, &cfg, previous)?));
        } else if is_trigger("webhook") {
            let cfg = config.clone();
            let (webhook_config, secret) = webhook_config(&id, &cfg, previous, by)?;
            if let Some(secret) = secret {
                match secrets.iter_mut().find(|(known, _)| *known == id) {
                    Some(entry) => entry.1 = secret,
                    None => secrets.push((id.clone(), secret)),
                }
            }
            node.insert("config".into(), Value::Object(webhook_config));
        } else if is_trigger("github") {
            node.insert("config".into(), cx.around.github.normalize_trigger_config(&Value::Object(config)));
        } else if kind == "output" {
            output_config(cx, &mut config, previous, by)?;
            node.insert("config".into(), Value::Object(config));
        } else if kind == "agent" {
            agent_config(cx, &mut config, previous, by, &id, &label)?;
            node.insert("config".into(), Value::Object(config));
        } else {
            node.insert("config".into(), Value::Object(config));
        }
        if kind != "agent" && by != "owner" && (original.has("credentials") || original.has("allowExternalCredentials")) {
            refuse!("Only the computer's owner can attach, keep, or edit credentials on a workflow step.");
        }
        nodes.push(Value::Object(node));
    }

    let ids: HashSet<&str> = nodes.iter().filter_map(|node| node.text("id")).collect();
    let mut edges: Vec<Value> = Vec::new();
    for edge in raw_edges.as_array().map(Vec::as_slice).unwrap_or_default() {
        let (Some(from), Some(to)) = (edge.text("from"), edge.text("to")) else { continue };
        if !ids.contains(from) || !ids.contains(to) || from == to {
            continue;
        }
        let id = Some(clamp_str(edge.at("id"), 80)).filter(|id| !id.is_empty()).unwrap_or_else(|| short_id("e_"));
        let branch = Some(clamp_str(edge.at("branch"), 32)).filter(|branch| !branch.is_empty()).unwrap_or_else(|| "default".into());
        edges.push(json!({"id": id, "from": from, "to": to, "branch": branch}));
    }

    // A change by anybody but the owner to how the graph behaves clears every decision gate until the owner turns them on again.
    if by != "owner" && !existing_nodes.is_empty() && graph_signature(existing_nodes, existing_edges) != graph_signature(&nodes, &edges) {
        for node in &mut nodes {
            if node.text("kind") == Some("agent")
                && node.at("config").truthy("gate")
                && let Some(config) = node.get_mut("config").and_then(Value::as_object_mut)
            {
                config.shift_remove("gate");
            }
        }
    }

    auto_layout_nodes(&mut nodes, &edges);
    Ok(Graph { nodes, edges, secrets })
}

fn schedule_config(cx: &Cx, cfg: &Map, previous: Option<&Value>) -> Result<Map> {
    let truthy = |key: &str| cfg.get(key).filter(|value| bk_base::json::truthy(value));
    let kind = truthy("cadence").cloned().unwrap_or_else(|| Value::from(if truthy("cron").is_some() { "custom" } else { "daily" }));
    let mut cadence = Map::new();
    cadence.insert("kind".into(), kind);
    cadence.insert("time".into(), truthy("time").cloned().unwrap_or_else(|| "09:00".into()));
    for key in ["days", "date", "cron"] {
        if let Some(value) = cfg.get(key) {
            cadence.insert(key.into(), value.clone());
        }
    }
    let zone = truthy("timezone").cloned().unwrap_or_else(|| {
        let host = bk_routines::cadence::local_zone();
        Value::from(bk_talk::time_location::resolve_owner_host_time_zone(cx.state.settings(), Some(&host)).zone)
    });
    let compiled = bk_routines::cadence::compile_cadence(&Value::Object(cadence), &zone, cx.now)?;
    let mut config = cfg.clone();
    config.insert("cadence".into(), compiled.cadence.at("kind").clone());
    match &compiled.cron {
        Some(cron) => config.insert("cron".into(), cron.clone().into()),
        None => config.shift_remove("cron"),
    };
    config.insert("timezone".into(), compiled.timezone.clone().into());
    config.insert("when".into(), bk_routines::cadence::describe_cadence(&compiled.cadence)?.into());
    let before = previous.map(|node| node.at("config"));
    let cron_of =
        |config: Option<&Value>| config.and_then(|config| config.get("cron")).map(|cron| cron.as_str().map(str::to_owned).unwrap_or_else(|| "\0".into()));
    let kept = before
        .filter(|before| {
            cron_of(Some(before)) == compiled.cron && before.text("timezone") == Some(compiled.timezone.as_str()) && before.at("nextAt").is_number()
        })
        .map(|before| before.at("nextAt").clone());
    let next_at = kept.unwrap_or_else(|| compiled.next_at.map_or(Value::Null, Value::from));
    config.insert("nextAt".into(), next_at);
    Ok(config)
}

fn webhook_config(id: &str, cfg: &Map, previous: Option<&Value>, by: &str) -> Result<(Map, Option<String>)> {
    let previous = previous.filter(|node| node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("webhook"));
    let before = previous.map(|node| node.at("config"));
    let route_id = before.and_then(|before| text_or(before, "routeId")).map(str::to_owned).unwrap_or_else(hex16);
    let secret_ref = before.and_then(|before| text_or(before, "secretRef")).map(str::to_owned).or_else(|| {
        // Only the owner may point a trigger at a vault entry: a bot, an import or the socket never names one.
        (by == "owner").then(|| cfg.text("secretRef").filter(|reference| reference.starts_with("vault:")).map(str::to_owned)).flatten()
    });
    let provided = cfg.text("secret").map(|secret| js::trim(secret).to_owned()).unwrap_or_default();
    let secret = if provided.is_empty() { None } else { Some(webhook::validate_secret_input(&Value::String(provided.clone()))?) };
    let raw_mode = cfg.text("authMode").map(|mode| js::trim(mode).to_owned()).unwrap_or_default();
    let auth_mode = if !raw_mode.is_empty() {
        raw_mode
    } else if let Some(mode) = before.and_then(|before| text_or(before, "authMode")) {
        mode.to_owned()
    } else if previous.is_some() {
        "legacy".to_owned()
    } else {
        "standard".to_owned()
    };
    let fields = webhook::normalize_fields(cfg.at("fields"));
    let mut config = Map::new();
    config.insert("routeId".into(), route_id.into());
    config.insert("authMode".into(), auth_mode.into());
    if fields.as_array().is_some_and(|fields| !fields.is_empty()) {
        config.insert("fields".into(), fields);
    }
    if let Some(reference) = &secret_ref {
        config.insert("secretRef".into(), reference.clone().into());
    }
    config.insert("hasSecret".into(), (secret_ref.is_some() || !provided.is_empty()).into());
    let _ = id;
    Ok((config, secret))
}

fn hex16() -> String {
    bk_base::random_bytes::<16>().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A notification step's channels are the owner's choice: a bot or a file can keep or remove the ones there, never add one.
fn output_config(cx: &Cx, config: &mut Map, previous: Option<&Value>, by: &str) -> Result<()> {
    let before: Vec<Value> =
        previous.filter(|node| node.text("kind") == Some("output")).map(|node| node.at("config").list("channels").to_vec()).unwrap_or_default();
    if by == "bot" && !config.contains_key("channels") && !before.is_empty() {
        config.insert("channels".into(), Value::Array(before.clone()));
    }
    let channels = config.get("channels").cloned();
    let empty = channels.as_ref().is_none_or(|channels| channels.is_null() || channels.as_array().is_some_and(Vec::is_empty));
    if config.text("destination") != Some("notification") || empty {
        config.shift_remove("channels");
        return Ok(());
    }
    let wanted = clean_notify_channels(channels.as_ref().unwrap_or(&Value::Null))?;
    if by != "owner" && !only_keeps_notify_channels(&before, &wanted) {
        refuse!("Only the computer's owner can send a workflow's notifications to a channel.");
    }
    let checked = cx.around.channels.check_notify_targets(cx.state, &wanted, &before)?;
    if checked.is_empty() {
        config.shift_remove("channels");
    } else {
        config.insert("channels".into(), Value::Array(checked));
    }
    Ok(())
}

fn agent_config(cx: &Cx, config: &mut Map, previous: Option<&Value>, by: &str, id: &str, label: &str) -> Result<()> {
    let previous = previous.filter(|node| node.text("kind") == Some("agent"));
    let before_config = previous.map(|node| node.at("config")).unwrap_or(&Value::Null);
    // The outside agent a step targets: `config.actor = { kind: "external", id }`, or the legacy `externalAgentId`.
    if let Some(external) = config.text("externalAgentId").filter(|external| !js::trim(external).is_empty())
        && !config.get("actor").is_some_and(bk_base::json::truthy)
    {
        let external = js::trim(external).to_owned();
        config.insert("actor".into(), json!({"kind": "external", "id": external}));
    }
    config.shift_remove("externalAgentId");
    let actor = config.get("actor").filter(|actor| !actor.is_null()).cloned();
    if let Some(actor) = actor {
        let Some(normalized) = bk_team::task_roles::normalize_actor(Some(&actor), true, "agent step actor")? else {
            return Err(Error::new("Cannot read properties of null (reading 'kind')"));
        };
        if normalized.kind == "person" {
            return Err(Error::new(format!(
                "Agent step \"{}\" cannot target a person; choose a bot or external agent.",
                if label.is_empty() { id } else { label }
            )));
        }
        let value = json!({"kind": normalized.kind, "id": normalized.id});
        if normalized.kind == "external" {
            let known = before_config.at("actor");
            let previous_id = (known.text("kind") == Some("external")).then(|| known.text("id")).flatten();
            if previous_id != Some(normalized.id.as_str()) {
                if !cx.around.external.enabled() {
                    refuse!("External agents are not configured on this computer.");
                }
                cx.around.external.find_principal(cx.state, &normalized.id)?;
            }
            config.insert("actor".into(), value);
            if let Some(name) = cx.around.external.actor_name(cx.state, &normalized.id).filter(|name| !name.is_empty()) {
                config.insert("externalAgentName".into(), name.into());
            }
        } else {
            config.insert("actor".into(), value);
            if !config.get("botId").is_some_and(bk_base::json::truthy) {
                config.insert("botId".into(), normalized.id.clone().into());
            }
            config.shift_remove("externalAgentName");
        }
    } else {
        config.shift_remove("actor");
        config.shift_remove("externalAgentName");
    }

    // Quiet ("don't notify") is kept only when on.
    if config.yes("quiet") {
        config.insert("quiet".into(), true.into());
    } else {
        config.shift_remove("quiet");
    }

    gate_config(config, before_config, previous.is_some(), by)?;
    credentials_config(config, before_config, previous.is_some(), by, id)
}

fn gate_config(config: &mut Map, before_config: &Value, had_agent: bool, by: &str) -> Result<()> {
    let previous_gate = if had_agent { bk_models::decisions::gate_field(before_config.at("gate"))? } else { None };
    let previous_prompt = if had_agent && !before_config.at("prompt").is_null() { js::string(before_config.at("prompt")) } else { String::new() };
    let next_prompt = if config.get("prompt").is_none_or(Value::is_null) { String::new() } else { js::string(config.at("prompt")) };
    let known: HashSet<String> = parse_template_tokens(&previous_prompt).into_iter().map(|token| token.name).collect();
    let widened = parse_template_tokens(&next_prompt).iter().any(|token| !known.contains(&token.name));
    let changed = previous_prompt != next_prompt;
    if by == "bot" && !config.contains_key("gate") && previous_gate.is_some() {
        // A bot that edits a gated step's prompt, or widens what it reads, switches the gate off until the owner turns it on.
        if changed || widened {
            config.shift_remove("gate");
        } else if let Some(gate) = previous_gate {
            config.insert("gate".into(), gate);
        }
        return Ok(());
    }
    let gate = bk_models::decisions::gate_field(config.at("gate"))?;
    let same = js::stringify(&previous_gate.clone().unwrap_or(Value::Null)) == js::stringify(&gate.clone().unwrap_or(Value::Null));
    if by != "owner" && gate.is_some() && (!same || changed || widened) {
        refuse!("Only the computer's owner can enable or edit a workflow step's decision gate or its gated prompt.");
    }
    match gate {
        Some(gate) => config.insert("gate".into(), gate),
        None => config.shift_remove("gate"),
    };
    Ok(())
}

/// Credentials on an agent step: the owner attaches them in the canvas. A bot may keep the ones there, remove them, or
/// propose new ones with pinned destinations. Imports and the control socket never keep, add, swap or opt into them.
fn credentials_config(config: &mut Map, before_config: &Value, had_agent: bool, by: &str, id: &str) -> Result<()> {
    let credentials = config.get("credentials").cloned();
    let allow_external = config.get("allowExternalCredentials").cloned();
    if by == "bot" {
        let before = if had_agent { clean_workflow_credentials(before_config.at("credentials")) } else { Vec::new() };
        let before_external = !before.is_empty() && before_config.yes("allowExternalCredentials");
        match &credentials {
            None => {
                if before.is_empty() {
                    config.shift_remove("credentials");
                } else {
                    config.insert("credentials".into(), Value::Array(before.clone()));
                }
            }
            Some(list) if list.as_array().is_some_and(Vec::is_empty) => {
                config.shift_remove("credentials");
            }
            Some(list) => {
                config.insert("credentials".into(), Value::Array(proposed_credentials(list, &before, id)?));
            }
        }
        let kept = config.get("credentials").and_then(Value::as_array).is_some_and(|list| !list.is_empty());
        let external = match &allow_external {
            None => before_external,
            Some(value) => value.as_bool() == Some(true),
        };
        if kept && external {
            config.insert("allowExternalCredentials".into(), true.into());
        } else {
            config.shift_remove("allowExternalCredentials");
        }
    } else if by != "owner" {
        let raw = credentials.as_ref().is_some_and(|list| !list.as_array().is_some_and(Vec::is_empty));
        if raw || allow_external.as_ref().and_then(Value::as_bool) == Some(true) {
            refuse!("Only the computer's owner can attach, keep, or edit credentials on a workflow step.");
        }
        config.shift_remove("credentials");
        config.shift_remove("allowExternalCredentials");
    } else {
        if let Some(list) = credentials.as_ref().and_then(Value::as_array)
            && list.len() <= MAX_WORKFLOW_CREDENTIALS
        {
            // Invalid items are left as they are, so validation can name them.
            let invalid = list.iter().any(|item| !item.is_object() || item.text("id").is_none_or(|id| js::trim(id).is_empty()));
            if !invalid {
                let wanted = clean_workflow_credentials(&Value::Array(list.clone()));
                if wanted.is_empty() {
                    config.shift_remove("credentials");
                } else {
                    config.insert("credentials".into(), Value::Array(wanted));
                }
            }
        }
        let kept = config.get("credentials").and_then(Value::as_array).is_some_and(|list| !list.is_empty());
        if !kept || config.at("allowExternalCredentials").as_bool() != Some(true) {
            config.shift_remove("allowExternalCredentials");
        }
    }
    Ok(())
}

/// The project scope and mode of a workflow ("task-pipelines-v1"). Only the keys that are defined are in the answer;
/// the others leave the workflow without them.
pub fn scope_fields(state: &State, data: &Value, previous: Option<&Value>) -> Result<Map> {
    let mut out = Map::new();
    let project = data.get("projectId");
    match project {
        Some(project) => {
            if !(project.is_null() || project.as_str() == Some("")) {
                let found = project.as_str().and_then(|id| state.doc(Docs::Projects, id));
                let Some(found) = found else { refuse!("This project no longer exists.") };
                out.insert("projectId".into(), found.at("id").clone());
            }
        }
        None => {
            if let Some(kept) = previous.map(|previous| previous.at("projectId")).filter(|kept| bk_base::json::truthy(kept)) {
                out.insert("projectId".into(), kept.clone());
            }
        }
    }
    let mode = data.get("mode").or_else(|| previous.and_then(|previous| previous.get("mode")));
    if let Some(mode) = mode.filter(|mode| !mode.is_null())
        && !mode.as_str().is_some_and(|mode| WORKFLOW_MODES.contains(&mode))
    {
        refuse!("Use graph or pipeline for a workflow's mode.");
    }
    if mode.and_then(Value::as_str) == Some("pipeline") {
        out.insert("mode".into(), "pipeline".into());
        let stages = match data.get("stages") {
            Some(stages) => Value::Array(bk_tasks::pipeline_rules::normalize_stages(stages, true)?),
            None => previous.map(|previous| previous.at("stages").clone()).filter(|stages| !stages.is_null()).unwrap_or_else(|| Value::Array(Vec::new())),
        };
        out.insert("stages".into(), stages);
    }
    Ok(out)
}

/// What `create` would save, without saving anything.
pub struct PreparedCreate {
    pub workflow: Value,
    pub secrets: Vec<(String, String)>,
}

/// The workflow `create` would save, and its webhook secrets.
pub fn prepare_create(cx: &Cx, data: &Value, strict_fields: bool, by: &str) -> Result<PreparedCreate> {
    let name = clamp_str(data.at("name"), 80);
    if name.is_empty() {
        refuse!("Workflow name is required.");
    }
    let now = cx.now;
    let empty = Value::Array(Vec::new());
    let graph = normalize_graph(
        cx,
        data.get("nodes").filter(|nodes| !nodes.is_null()).unwrap_or(&empty),
        data.get("edges").filter(|edges| !edges.is_null()).unwrap_or(&empty),
        &[],
        by,
        &[],
    )?;
    let enabled = data.at("enabled").as_bool() != Some(false);
    let mut workflow = Map::new();
    workflow.insert("id".into(), bk_base::uuid().into());
    workflow.insert("name".into(), name.into());
    workflow.insert("description".into(), clamp_str(data.at("description"), 500).into());
    workflow.insert("enabled".into(), enabled.into());
    workflow.insert("pausedAt".into(), if data.at("enabled").as_bool() == Some(false) { now.into() } else { Value::Null });
    workflow.insert("nodes".into(), Value::Array(graph.nodes));
    workflow.insert("edges".into(), Value::Array(graph.edges));
    for (key, value) in scope_fields(cx.state, data, None)? {
        workflow.insert(key, value);
    }
    workflow.insert("createdAt".into(), now.into());
    workflow.insert("updatedAt".into(), now.into());
    let workflow = Value::Object(workflow);
    let check = validate_workflow(&workflow, Validation { strict_fields });
    if !check.valid {
        return Err(Error::new(check.errors.join(" ")));
    }
    if by == "bot" {
        refuse_bot_signing_secrets(None, &workflow, !graph.secrets.is_empty())?;
    }
    Ok(PreparedCreate { workflow, secrets: graph.secrets })
}

/// What `update` would save, without changing anything.
pub struct PreparedUpdate {
    /// The workflow as it is now.
    pub current: Value,
    pub candidate: Value,
    pub secrets: Vec<(String, String)>,
    /// Its `updatedAt` when this was prepared.
    pub based_on: Value,
}

/// The workflow `update` would save, and its webhook secrets.
pub fn prepare_update(cx: &Cx, id: &str, patch: &Value, strict_fields: bool, by: &str) -> Result<PreparedUpdate> {
    let Some(current) = cx.state.doc(Docs::Workflows, id) else { refuse!("Workflow not found.") };
    let next_name = if patch.get("name").is_some() { clamp_str(patch.at("name"), 80) } else { current.text("name").unwrap_or_default().to_owned() };
    if next_name.is_empty() {
        refuse!("Workflow name is required.");
    }
    let touches_graph = patch.get("nodes").is_some() || patch.get("edges").is_some();
    let (nodes, edges, secrets) = if touches_graph {
        let pick = |key: &str| patch.get(key).filter(|value| !value.is_null()).cloned().unwrap_or_else(|| current.at(key).clone());
        let graph = normalize_graph(cx, &pick("nodes"), &pick("edges"), current.list("nodes"), by, current.list("edges"))?;
        (graph.nodes, graph.edges, graph.secrets)
    } else {
        (current.list("nodes").to_vec(), current.list("edges").to_vec(), Vec::new())
    };
    let mut candidate = current.as_object().cloned().unwrap_or_default();
    candidate.insert("name".into(), next_name.into());
    let description = if patch.get("description").is_some() { clamp_str(patch.at("description"), 500).into() } else { current.at("description").clone() };
    candidate.insert("description".into(), description);
    candidate.insert("nodes".into(), Value::Array(nodes));
    candidate.insert("edges".into(), Value::Array(edges));
    let scope = scope_fields(cx.state, patch, Some(current))?;
    for key in ["projectId", "mode", "stages"] {
        match scope.get(key) {
            Some(value) => candidate.insert(key.into(), value.clone()),
            None => candidate.shift_remove(key),
        };
    }
    candidate.insert("updatedAt".into(), next_updated_at(current, cx.now).into());
    let candidate = Value::Object(candidate);
    let check = validate_workflow(&candidate, Validation { strict_fields });
    if !check.valid {
        return Err(Error::new(check.errors.join(" ")));
    }
    if by == "bot" {
        refuse_bot_signing_secrets(Some(current), &candidate, !secrets.is_empty())?;
    }
    Ok(PreparedUpdate { current: current.clone(), candidate, secrets, based_on: current.at("updatedAt").clone() })
}
