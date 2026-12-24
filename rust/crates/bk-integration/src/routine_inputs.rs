//! The API input of a routine's script (`desktop/desktop/routine-input.mjs`): one fixed HTTPS resource the script gets on
//! standard input, never the saved key. The key and the standing grants are the secure inputs', the scopes are
//! `bk-tools`'. Nothing here is asked for while the workspace state is held, except where a `State` is passed in.

use std::sync::{Arc, MutexGuard, PoisonError};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::Workspace;
use bk_credentials::{
    credentials::Credentials,
    domain::{ParseOptions, WebUrl, parse_web_url},
    grants::CredentialGrants,
};
use bk_routines::input::{require_private_owner, scope};
use bk_secure::{
    perform::{Adapters, Signal, UsePlan},
    plan::validate_https_header,
    tools::Hub,
};
use bk_state::{Chat, Run, State};
use bk_tools::{
    ToolsFeature,
    decide::{Lookup, Scene, Task, connector_scopes, resolve_effective_connector_scope},
    families::resolve_bot_tool_setting,
    tools::Reads,
};

const LOCKED: &str = "Unlock saved credentials on this computer first.";
const AGAIN: &str = "The routine needs fresh approval for its API input.";

fn grants(hub: &Hub) -> Result<MutexGuard<'_, CredentialGrants>> {
    let held = hub.grants.as_ref().ok_or_else(|| Error::new(LOCKED))?;
    Ok(held.lock().unwrap_or_else(PoisonError::into_inner))
}

fn store(hub: &Hub) -> Result<Arc<Credentials>> {
    (hub.credentials)().filter(|store| !store.locked()).ok_or_else(|| Error::new(LOCKED))
}

/// The saved key of this id.
fn key(store: &Credentials, id: &str) -> Option<Value> {
    store.list().into_iter().find(|item| item.text("id") == Some(id))
}

/// The name and source of a saved API key, as the approval card names them.
pub fn key_of(hub: &Hub, id: &str) -> Option<(String, String)> {
    let store = (hub.credentials)()?;
    let found = key(&store, id)?;
    Some((found.text("name").unwrap_or_default().to_owned(), found.text("source").unwrap_or_default().to_owned()))
}

fn address(hub: &Hub, url: Option<&str>) -> Result<WebUrl> {
    let options = ParseOptions { allow_http: hub.allow_local_http, allow_bare_host: false };
    let found = url.and_then(|url| parse_web_url(url, options));
    match found.filter(|url| url.href().split_once('#').is_none_or(|(_, rest)| rest.is_empty()) && js::len(url.href()) <= 2048) {
        Some(url) => Ok(url),
        None => refuse!("Use one HTTPS URL without a login or fragment."),
    }
}

/// Checks the input's credential and endpoint: `{ credentialId, url, header? }` or the reason it can't be used.
pub fn checked(hub: &Hub, ws: &Workspace, state: &State, bot: &str, input: &Value) -> Result<Value> {
    let url = address(hub, input.text("url"))?;
    let header = match input.has("header").then(|| input.at("header")) {
        None => None,
        Some(Value::String(header)) => Some(validate_https_header(&json!({"header": header}))?.header),
        Some(_) => refuse!("Use a header name, not its value."),
    };
    let store = store(hub)?;
    let id = input.text("credentialId").unwrap_or_default();
    if id.is_empty() || key(&store, id).is_none_or(|key| key.text("kind") != Some("api-key")) {
        refuse!("Choose a saved API key from find_saved_credentials.");
    }
    let off = ws.get::<ToolsFeature>().is_some_and(|feature| {
        let reads = Reads { data: feature.tools.data(), state };
        resolve_bot_tool_setting(&reads.bot(bot), "use_credential", "secureInputs", Some(&reads.host())).setting == "off"
    });
    let denied = {
        let mut grants = grants(hub)?;
        let mut denies = |operation: &str| -> Result<bool> {
            let tuple = json!({"botId": bot, "credentialId": id, "destination": url.origin(), "operation": operation});
            Ok(grants.lookup(&tuple)?.is_some_and(|grant| grant.text("level") == Some("deny")))
        };
        denies("https_header")? || denies("bearer_get")?
    };
    if off || denied {
        refuse!("This credential read is disabled.");
    }
    let mut out = json!({"credentialId": id, "url": url.href()});
    if let Some(header) = header {
        out.put("header", header);
    }
    Ok(out)
}

/// What the input's grant is bound to, as the grants are keyed.
fn tuple(chat: &Chat, entry: &Value) -> Value {
    let binding = scope(chat, entry);
    json!({"botId": binding.bot_id, "credentialId": binding.credential_id, "operation": binding.operation, "destination": binding.destination})
}

fn drop_old(hub: &Hub, chat: &Chat, entry: &Value) -> Result<()> {
    if entry.at("scriptInput").is_null() {
        return Ok(());
    }
    let mut grants = grants(hub)?;
    if let Some(old) = grants.lookup(&tuple(chat, entry))? {
        grants.revoke(old.text("id"))?;
    }
    Ok(())
}

/// Gives the routine's input a standing grant, bound to exactly these settings. `previous` is what it had.
#[allow(clippy::too_many_arguments)]
pub fn approve(hub: &Hub, ws: &Workspace, state: &State, chat: &str, bot: &str, entry: &Value, previous: Option<&Value>) -> Result<()> {
    let input = checked(hub, ws, state, bot, entry.at("scriptInput"))?;
    let (name, source) = key_of(hub, input.text("credentialId").unwrap_or_default()).unwrap_or_default();
    let chat = Chat { id: chat.into(), bot_id: bot.into(), ..Chat::default() };
    let origin = address(hub, input.text("url"))?.origin();
    let mut grant = tuple(&chat, entry);
    let destination = grant.at("destination").clone();
    grant.put("botName", state.bot(bot).map(|bot| bot.name.clone()).unwrap_or_default());
    grant.put("credentialName", name);
    grant.put("source", source);
    grant.put("destinationLabel", format!("Routine: {} · {origin}", js::string(entry.at("name"))));
    grant.put("level", "always");
    grants(hub)?.set_grant(&grant)?;
    match previous {
        Some(previous) if !previous.at("scriptInput").is_null() && tuple(&chat, previous).at("destination") != &destination => drop_old(hub, &chat, previous),
        _ => Ok(()),
    }
}

/// Whether the read is still the one that was approved, and still allowed. Gives the grant.
fn still(hub: &Hub, ws: &Workspace, chat: &str, entry: &Value, bound: &Value) -> Result<Value> {
    let state = ws.read();
    let held = state.chat(chat).ok_or_else(|| Error::new(AGAIN))?;
    require_private_owner(ws, &state, held)?;
    if let Some(feature) = ws.get::<ToolsFeature>() {
        let run = Run { extra: Map::from_iter([("scheduleId".into(), entry.at("id").clone())]), ..Run::default() };
        let task = Task::none();
        let scene = Scene::new(ws, &state, held, Some(&run), &task);
        let scopes = connector_scopes(&scene, &Reads { data: feature.tools.data(), state: &state });
        let level = resolve_effective_connector_scope(&["secureInputs".into(), "use_credential".into()], &scopes).scope;
        if level == "off" || level == "read" {
            refuse!("This routine's scope doesn't allow saved credentials.");
        }
    }
    let grant = grants(hub)?.lookup(bound)?.filter(|grant| grant.text("level") == Some("always"));
    let kept = held.schedules.iter().flatten().find(|kept| kept.at("id") == entry.at("id"));
    let same = kept.is_some_and(|kept| !kept.at("scriptInput").is_null() && !kept.truthy("createdBy") && tuple(held, kept) == *bound);
    let Some(grant) = grant.filter(|_| same && bound.text("botId") == Some(held.bot_id.as_str())) else { refuse!("{AGAIN}") };
    checked(hub, ws, &state, &held.bot_id, entry.at("scriptInput"))?;
    Ok(grant)
}

/// Reads the input's resource once, with the saved key, and gives the response body.
pub async fn read(hub: &Hub, ws: &Arc<Workspace>, chat: &str, entry: &Value) -> Result<String> {
    let bound = {
        let state = ws.read();
        let held = state.chat(chat).ok_or_else(|| Error::new(AGAIN))?;
        tuple(held, entry)
    };
    let grant = still(hub, ws, chat, entry, &bound)?;
    let bot = bound.at("botId").clone();
    if !grants(hub)?.check_rate_limit(&bot).yes("ok") {
        refuse!("This bot has reached its credential rate limit.");
    }
    let input = entry.at("scriptInput");
    let url = address(hub, input.text("url"))?;
    let mut audit = bound.clone();
    audit.put("destination", url.origin());
    for field in ["botName", "credentialName", "source"] {
        audit.put(field, grant.at(field).clone());
    }
    audit.put("grantLevel", "always");
    audit.put("reason", "Routine input");

    let got: Result<String> = async {
        let id = bound.text("credentialId").unwrap_or_default();
        let value = store(hub)?.read(id).await.map_err(|_| Error::new("unread"))?;
        still(hub, ws, chat, entry, &bound)?;
        let header = match input.filled("header") {
            Some(header) => json!({"header": header}),
            None => json!({"header": "Authorization", "prefix": "Bearer "}),
        };
        let plan = UsePlan {
            operation: "https_header".into(),
            url: Some(url.href().to_owned()),
            http: Some(validate_https_header(&header)?),
            allow_local_http: hub.allow_local_http,
            routine_input: true,
            ..UsePlan::default()
        };
        let values = vec![("value".to_owned(), value)];
        let adapters = Adapters::new(Signal::default_timeout());
        let answer = hub.perform.perform(&plan, &values, &adapters).await.map_err(|_| Error::new("unread"))?;
        still(hub, ws, chat, entry, &bound)?;
        answer.filter(|answer| answer.yes("ok")).and_then(|answer| answer.text("body").map(str::to_owned)).ok_or_else(|| Error::new("unread"))
    }
    .await;

    let mut grants = grants(hub)?;
    match got {
        Ok(body) => {
            grants.touch_grant(grant.text("id").unwrap_or_default())?;
            audit.put("outcome", "allowed");
            grants.record_audit(&audit, None)?;
            Ok(body)
        }
        Err(_) => {
            grants.record_rate_failure(&bot);
            audit.put("outcome", "failed");
            grants.record_audit(&audit, None)?;
            // Provider errors and response bodies can hold private values. They never reach a run's history.
            Err(Error::new("Could not read the routine's API input. Check the saved key, permission and endpoint."))
        }
    }
}
