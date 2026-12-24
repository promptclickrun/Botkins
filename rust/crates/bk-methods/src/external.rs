//! External agents management calls ("external-agents-v1"), validated to bounded shapes: who may do
//! what is a policy of grants for bots and resources, cut to the same keys in the same order. It follows
//! `externalAgentArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, len, nullish, num, obj, plain, refusal, s, text, whole};
use crate::checks::{re, within};
use crate::methods::EXTERNAL_AGENT_METHODS;
use crate::plugins::holds_ref;

static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));

const BOT_GRANTS: [&str; 4] = ["view", "send", "receive", "delegate"];
/// The resources a policy names and what each may be allowed to do, in the order they are written out.
const RESOURCE_ACTIONS: [(&str, [&str; 2]); 6] = [
    ("chats", ["read", "write"]),
    ("projects", ["read", "write"]),
    ("wiki", ["read", "write"]),
    ("tasks", ["read", "write"]),
    ("attachments", ["read", "write"]),
    ("workflows", ["read", "run"]),
];
const MODES: [&str; 4] = ["none", "selected", "all", "allExcept"];
const CLIENTS: [&str; 5] = ["cli", "mcp", "sdk", "a2a", "json"];
const PICKUPS: [&str; 3] = ["manual", "scheduled", "live"];

/// An id of the thing a call names: text of up to 160 characters on one line, trimmed.
fn req_id(value: A, what: &str) -> Result<Value> {
    let id = text(value).filter(|id| !js::trim(id).is_empty() && len(js::trim(id)) <= 160 && !BREAK.is_match(id));
    id.map(|id| s(js::trim(id))).ok_or_else(|| refusal(&format!("Choose a valid {what}.")))
}

/// Ids, each once in the order first seen. `star` lets `"*"` stand for all of them.
fn clean_ids(list: A, label: &str, star: bool) -> Result<Vec<String>> {
    let Some(list) = list else { return Ok(Vec::new()) };
    let Some(items) = list.as_array().filter(|items| items.len() <= 500) else { return Err(refusal(&format!("{label} holds too many ids."))) };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let id = text(Some(item)).filter(|id| !id.is_empty() && len(id) <= 200 && !BREAK.is_match(id));
        let Some(id) = id else { return Err(refusal(&format!("{label} holds an invalid id."))) };
        if id == "*" && !star {
            return Err(refusal(&format!("{label} can't list \"*\".")));
        }
        if !out.iter().any(|seen| seen == id) {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

fn id_list(ids: Vec<String>) -> Value {
    Value::Array(ids.into_iter().map(Value::String).collect())
}

fn mode_of<'a>(value: A<'a>) -> Option<&'a str> {
    text(value).filter(|mode| MODES.contains(mode))
}

fn clean_selector(selector: A, label: &str) -> Result<Value> {
    if !plain(selector) || !selector.is_some_and(|selector| within(selector, &["mode", "ids"])) {
        return Err(refusal(&format!("{label} must be {{ mode, ids }}.")));
    }
    let Some(mode) = mode_of(g(selector, "mode")) else { return Err(refusal(&format!("{label} has an invalid mode."))) };
    let ids = clean_ids(g(selector, "ids"), label, false)?;
    Ok(obj([("mode", s(mode)), ("ids", if matches!(mode, "selected" | "allExcept") { id_list(ids) } else { Value::Array(Vec::new()) })]))
}

fn clean_bot_grants(bots: &Value) -> Result<Value> {
    if !bots.is_object() || !within(bots, &BOT_GRANTS) {
        return Err(refusal("Invalid bot grants."));
    }
    let mut out = Map::new();
    for grant in BOT_GRANTS {
        if let Some(selector) = g(Some(bots), grant) {
            out.insert(grant.into(), clean_selector(Some(selector), &format!("bots.{grant}"))?);
        }
    }
    Ok(Value::Object(out))
}

fn clean_resource_grants(resources: &Value) -> Result<Value> {
    if !resources.is_object() || !within(resources, &RESOURCE_ACTIONS.map(|(kind, _)| kind)) {
        return Err(refusal("Invalid resource grants."));
    }
    let mut out = Map::new();
    for (kind, allowed) in RESOURCE_ACTIONS {
        let Some(entry) = g(Some(resources), kind) else { continue };
        if !entry.is_object() || !within(entry, &["mode", "ids", "actions"]) {
            return Err(refusal(&format!("resources.{kind} must be {{ mode, ids, actions }}.")));
        }
        let Some(mode) = mode_of(g(Some(entry), "mode")) else { return Err(refusal(&format!("resources.{kind} has an invalid mode."))) };
        let empty = Value::Array(Vec::new());
        let actions = g(Some(entry), "actions").unwrap_or(&empty);
        let actions = actions.as_array().filter(|actions| actions.iter().all(|action| action.as_str().is_some_and(|action| allowed.contains(&action))));
        let Some(actions) = actions else { return Err(refusal(&format!("resources.{kind} allows only {}.", allowed.join(" and ")))) };
        let ids = clean_ids(g(Some(entry), "ids"), &format!("resources.{kind}"), false)?;
        let kept = allowed.iter().filter(|action| actions.iter().any(|given| given.as_str() == Some(**action))).map(|action| s(action)).collect();
        let ids = if matches!(mode, "selected" | "allExcept") { id_list(ids) } else { Value::Array(Vec::new()) };
        out.insert(kind.into(), obj([("mode", s(mode)), ("ids", ids), ("actions", Value::Array(kept))]));
    }
    Ok(Value::Object(out))
}

fn clean_denies(deny: &Value) -> Result<Value> {
    if !deny.is_object() || !within(deny, &["bots", "resources"]) {
        return Err(refusal("deny holds only bots and resources."));
    }
    let mut out = Map::new();
    if let Some(bots) = g(Some(deny), "bots") {
        let Some(entries) = bots.as_object() else { return Err(refusal("Invalid bot denies.")) };
        if entries.len() > 500 {
            return Err(refusal("Too many denied bots."));
        }
        let mut kept = Map::new();
        for (bot, grants) in entries {
            clean_ids(Some(&Value::Array(vec![s(bot)])), "deny.bots", true)?;
            let grants = grants.as_array().filter(|grants| {
                !grants.is_empty() && grants.iter().all(|grant| grant.as_str().is_some_and(|grant| grant == "*" || BOT_GRANTS.contains(&grant)))
            });
            let Some(grants) = grants else { return Err(refusal("Invalid denied bot grants.")) };
            let names = if grants.iter().any(|grant| grant.as_str() == Some("*")) {
                vec![s("*")]
            } else {
                BOT_GRANTS.iter().filter(|grant| grants.iter().any(|given| given.as_str() == Some(**grant))).map(|grant| s(grant)).collect()
            };
            kept.insert(bot.clone(), Value::Array(names));
        }
        out.insert("bots".into(), Value::Object(kept));
    }
    if let Some(resources) = g(Some(deny), "resources") {
        if !resources.is_object() || !within(resources, &RESOURCE_ACTIONS.map(|(kind, _)| kind)) {
            return Err(refusal("Invalid resource denies."));
        }
        let mut kept = Map::new();
        for (kind, ids) in resources.as_object().into_iter().flatten() {
            let ids = clean_ids(Some(ids), &format!("deny.resources.{kind}"), true)?;
            if !ids.is_empty() {
                kept.insert(kind.clone(), if ids.iter().any(|id| id == "*") { Value::Array(vec![s("*")]) } else { id_list(ids) });
            }
        }
        out.insert("resources".into(), Value::Object(kept));
    }
    Ok(Value::Object(out))
}

/// A policy of grants. A partial one drops grants it leaves empty.
fn clean_policy(raw: A, partial: bool) -> Result<Value> {
    if nullish(raw) {
        return Ok(Value::Object(Map::new()));
    }
    if !plain(raw) || !raw.is_some_and(|raw| within(raw, &["bots", "resources", "deny"])) {
        return Err(refusal("A policy holds only bots, resources and deny."));
    }
    let mut out = Map::new();
    if let Some(bots) = g(raw, "bots") {
        let bots = clean_bot_grants(bots)?;
        if !(partial && bots.as_object().is_some_and(Map::is_empty)) {
            out.insert("bots".into(), bots);
        }
    }
    if let Some(resources) = g(raw, "resources") {
        let resources = clean_resource_grants(resources)?;
        if !(partial && resources.as_object().is_some_and(Map::is_empty)) {
            out.insert("resources".into(), resources);
        }
    }
    if let Some(deny) = g(raw, "deny") {
        out.insert("deny".into(), clean_denies(deny)?);
    }
    Ok(Value::Object(out))
}

/// How an agent is set up to pick up work, or nothing when none was given.
fn clean_setup(raw: A) -> Result<Option<Map>> {
    if nullish(raw) {
        return Ok(None);
    }
    if !plain(raw) || !raw.is_some_and(|raw| within(raw, &["client", "pickup", "intervalMinutes"])) {
        return Err(refusal("Invalid setup preferences."));
    }
    let mut out = Map::new();
    if let Some(client) = g(raw, "client") {
        if !client.as_str().is_some_and(|client| CLIENTS.contains(&client)) {
            return Err(refusal("Choose cli, mcp, sdk, a2a or json."));
        }
        out.insert("client".into(), client.clone());
    }
    if let Some(pickup) = g(raw, "pickup") {
        if !pickup.as_str().is_some_and(|pickup| PICKUPS.contains(&pickup)) {
            return Err(refusal("Choose manual, scheduled or live."));
        }
        out.insert("pickup".into(), pickup.clone());
    }
    if let Some(minutes) = g(raw, "intervalMinutes").filter(|minutes| !minutes.is_null()) {
        let minutes = js::to_number(minutes);
        if !(minutes.is_finite() && minutes.fract() == 0.0 && (5.0..=60.0).contains(&minutes)) {
            return Err(refusal("Choose a schedule interval between 5 and 60 minutes."));
        }
        out.insert("intervalMinutes".into(), num(minutes));
    }
    Ok(Some(out))
}

/// The calls that manage external agents, cut to their shapes, or nothing when `method` is not one.
pub fn external_agent_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !EXTERNAL_AGENT_METHODS.contains(&method) {
        return Ok(None);
    }
    if holds_ref(&Value::Array(args.to_vec()), 0) {
        return Err(refusal("A saved credential can't be used here."));
    }
    let first = arg(args, 0);
    let exactly = |count: usize, sentence: &str| if args.len() == count { Ok(()) } else { Err(refusal(sentence)) };
    Ok(Some(match method {
        "externalAgentsOverview" => {
            if !args.is_empty() {
                return Err(refusal("externalAgentsOverview takes no arguments."));
            }
            Vec::new()
        }
        "externalAgentDetail" | "externalAgentRevoke" | "externalAgentIssueCredential" => {
            exactly(1, "Choose an external agent.")?;
            vec![req_id(first, "external agent")?]
        }
        "externalAgentRevokeInvitation" => {
            exactly(1, "Choose an invitation.")?;
            vec![req_id(first, "invitation")?]
        }
        "externalAgentDeleteRole" => {
            exactly(1, "Choose a template or role.")?;
            vec![req_id(first, "template or role")?]
        }
        "externalAgentRotateCredential" | "externalAgentRevokeCredential" => {
            exactly(1, "Choose a credential.")?;
            vec![req_id(first, "credential")?]
        }
        "externalAgentSetRole" => {
            exactly(2, "Choose an external agent and a template or role.")?;
            vec![req_id(first, "external agent")?, req_id(arg(args, 1), "template or role")?]
        }
        "externalAgentSetOverrides" => {
            exactly(2, "Choose an external agent and its access overrides.")?;
            vec![req_id(first, "external agent")?, clean_policy(arg(args, 1), true)?]
        }
        "externalAgentSetSetup" => {
            exactly(2, "Choose an external agent and setup preferences.")?;
            let Some(setup) = clean_setup(arg(args, 1))? else { return Err(refusal("Provide setup preferences.")) };
            vec![req_id(first, "external agent")?, Value::Object(setup)]
        }
        "externalAgentCreateInvitation" => {
            if args.len() > 1 {
                return Err(refusal("Provide one invitation object."));
            }
            let empty = Value::Object(Map::new());
            let raw = first.filter(|raw| !raw.is_null()).unwrap_or(&empty);
            if !raw.is_object() || !within(raw, &["roleId", "overrides", "note", "ttlMs", "setup"]) {
                return Err(refusal("Invalid invitation options."));
            }
            let raw = Some(raw);
            let mut out = Map::new();
            if let Some(role) = g(raw, "roleId") {
                out.insert("roleId".into(), req_id(Some(role), "template or role")?);
            }
            if let Some(overrides) = g(raw, "overrides") {
                out.insert("overrides".into(), clean_policy(Some(overrides), true)?);
            }
            if let Some(note) = g(raw, "note").filter(|note| !note.is_null() && note.as_str() != Some("")) {
                let Some(note) = note.as_str().filter(|note| len(note) <= 200 && !BREAK.is_match(note)) else {
                    return Err(refusal("Give a note of up to 200 characters."));
                };
                out.insert("note".into(), s(js::trim(note)));
            }
            if let Some(ttl) = g(raw, "ttlMs") {
                if !whole(Some(ttl), 10.0 * 60_000.0, 30.0 * 24.0 * 60.0 * 60_000.0) {
                    return Err(refusal("Invitation expiry must be between 10 minutes and 30 days."));
                }
                out.insert("ttlMs".into(), ttl.clone());
            }
            if let Some(setup) = clean_setup(g(raw, "setup"))?.filter(|setup| !setup.is_empty()) {
                out.insert("setup".into(), Value::Object(setup));
            }
            vec![Value::Object(out)]
        }
        "externalAgentSaveRole" => {
            if args.len() != 1 || !plain(first) || !first.is_some_and(|first| within(first, &["id", "name", "policy"])) {
                return Err(refusal("Give a template name and policy."));
            }
            let name = text(g(first, "name")).filter(|name| !js::trim(name).is_empty() && len(js::trim(name)) <= 60 && !BREAK.is_match(name));
            let Some(name) = name else { return Err(refusal("Give a template name of up to 60 characters.")) };
            let mut out = Map::new();
            out.insert("name".into(), s(js::trim(name)));
            out.insert("policy".into(), clean_policy(g(first, "policy"), false)?);
            if let Some(id) = g(first, "id").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                out.insert("id".into(), req_id(Some(id), "template or role")?);
            }
            vec![Value::Object(out)]
        }
        "externalAgentAudit" => {
            if args.len() > 1 {
                return Err(refusal("Invalid audit options."));
            }
            let empty = Value::Object(Map::new());
            let raw = first.filter(|raw| !raw.is_null()).unwrap_or(&empty);
            if !raw.is_object() || !within(raw, &["principalId", "before", "limit"]) {
                return Err(refusal("Invalid audit options."));
            }
            let raw = Some(raw);
            let mut out = Map::new();
            if let Some(principal) = g(raw, "principalId").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                out.insert("principalId".into(), req_id(Some(principal), "external agent")?);
            }
            if let Some(before) = g(raw, "before").filter(|before| !before.is_null()) {
                if !crate::access::is_integer(Some(before)) || crate::access::number(Some(before)).is_some_and(|before| before < 1.0) {
                    return Err(refusal("Invalid audit cursor."));
                }
                out.insert("before".into(), before.clone());
            }
            if let Some(limit) = g(raw, "limit").filter(|limit| !limit.is_null()) {
                if !whole(Some(limit), 1.0, 500.0) {
                    return Err(refusal("Choose a limit between 1 and 500."));
                }
                out.insert("limit".into(), limit.clone());
            }
            vec![Value::Object(out)]
        }
        _ => return Ok(None),
    }))
}
