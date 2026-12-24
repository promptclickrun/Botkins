//! Calls that ask for the person's yes or take a thing by its name: `hooks.*` and `market.hookInstall`
//! (`control-hooks.mjs`) and `team.external.*` (`control-external-agents.mjs`).

use bk_base::{Error, Json, Map, Result, Value, js, json};

use crate::{
    api::{Api, Req, bad, coded, needs_yes_to_lose, truth},
    lookup::bot,
};

/// Registers the calls of these areas.
pub fn add(api: &mut Api) {
    hooks(api);
    external(api);
}

// ── hooks ───────────────────────────────────────────────────────────────────────────────────────

/// The app's own rules refuse with plain errors. A caller gets their sentence, as a refusal of what it gave.
fn checked<T>(done: Result<T>) -> Result<T> {
    done.map_err(|error| if error.code().is_some() { error } else { bad(error.message()) })
}

fn need_agreed(options: &Value, what: &str) -> Result<()> {
    if options.get("agreed") == Some(&json!(true)) {
        return Ok(());
    }
    Err(coded(
        "NEEDS_YES",
        format!(
            "{what} runs a shell command on this computer, as the user that runs Botkins. Show the person the whole command and give `{{ \"agreed\": true }}` as the last argument (on the command line, `--yes`)."
        ),
    ))
}

/// `JSON.stringify(a ?? null) === JSON.stringify(b ?? null)`.
fn same(a: &Value, b: &Value) -> bool {
    js::stringify(a) == js::stringify(b)
}

/// Does `after` run for a bot that `before` did not?
fn wider(before: &Value, after: &Value) -> bool {
    if before == &json!("all") {
        return false;
    }
    if after == &json!("all") {
        return true;
    }
    let had = before.as_array().map_or(&[][..], Vec::as_slice);
    after.as_array().is_some_and(|ids| ids.iter().any(|id| !had.contains(id)))
}

fn bot_names(req: &Req, bots: &Value) -> Value {
    if bots == &json!("all") {
        return json!("all");
    }
    let state = req.ws.read();
    let names: Vec<String> = bots
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .filter_map(|id| state.bots().iter().find(|entry| Some(entry.id.as_str()) == id.as_str()).map(|entry| entry.name.clone()))
        .collect();
    json!(names)
}

fn hook_view(req: &Req, row: &Value) -> Value {
    let mut shown = row.as_object().cloned().unwrap_or_default();
    shown.insert("botNames".into(), bot_names(req, row.at("bots")));
    Value::Object(shown)
}

async fn all_hooks(req: &Req) -> Result<Value> {
    req.handler("hooks.list", vec![]).await
}

/// A hook by its id, or by its name when exactly one has it.
async fn hook(req: &Req, reference: &Value) -> Result<Value> {
    let Some(wanted) = reference.as_str().map(js::trim).filter(|given| !given.is_empty()) else { return Err(bad("Give a hook's id or name.")) };
    let listed = all_hooks(req).await?;
    let list = listed.at("hooks").as_array().map_or(&[][..], Vec::as_slice);
    if let Some(found) = list.iter().find(|entry| entry.text("id") == Some(wanted)) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = list.iter().filter(|entry| js::string(entry.at("name")).to_lowercase() == lower).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one hook is called {wanted}. Use its id (see `botkins hooks list`).")));
    }
    named.first().map(|found| (*found).clone()).ok_or_else(|| coded("NOT_FOUND", format!("No hook is called {wanted}. See `botkins hooks list`.")))
}

/// "all", or bots by their names or ids, as the app's own calls take them: ids.
fn bot_ids(req: &Req, bots: &Value) -> Result<Value> {
    if bots == &json!("all") {
        return Ok(json!("all"));
    }
    let Some(refs) = bots.as_array().filter(|refs| !refs.is_empty()) else { return Err(bad("Give `all`, or the bots.")) };
    let mut ids: Vec<Value> = Vec::new();
    for reference in refs {
        let id = bot(&req.ws, reference)?.at("id").clone();
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    Ok(Value::Array(ids))
}

/// What a caller gave, with its bots as ids.
fn hook_input(req: &Req, data: &Value) -> Result<Map> {
    let mut rest = if data.is_object() { data.as_object().cloned().unwrap_or_default() } else { Map::new() };
    if let Some(bots) = rest.shift_remove("bots") {
        rest.insert("bots".into(), bot_ids(req, &bots)?);
    }
    Ok(rest)
}

/// What a hook keeps through an edit.
fn kept(row: &Value) -> Map {
    let mut kept = Map::new();
    for key in ["name", "description", "event", "command", "conditions", "bots", "timeoutSec"] {
        if let Some(value) = row.get(key) {
            kept.insert(key.into(), value.clone());
        }
    }
    kept
}

/// A hook as it will be after `data` (a new one when `before` is none), what changes, and whether it needs a yes.
fn review(req: &Req, before: Option<&Value>, data: &Value) -> Result<Value> {
    let mut fields = hook_input(req, data)?;
    let enabled = fields.shift_remove("enabled").unwrap_or(Value::Null);
    let after = checked(req.terminal.normalize_hook(&Value::Object(fields), &before.map(kept).unwrap_or_default()))?;
    let after = Value::Object(after);
    let on = enabled.as_bool().unwrap_or_else(|| before.is_none_or(|row| row.at("enabled") != &json!(false)));
    let names = bot_names(req, after.at("bots"));
    let Some(before) = before else {
        let mut shown = after.as_object().cloned().unwrap_or_default();
        shown.insert("enabled".into(), json!(on));
        shown.insert("botNames".into(), names);
        shown.insert("changes".into(), json!([]));
        shown.insert("asks".into(), json!(true));
        return Ok(Value::Object(shown));
    };
    let differs = |key: &str| after.at(key) != before.at(key);
    let moved = |key: &str| !same(after.at(key), before.at(key));
    let mut changes: Vec<&str> = Vec::new();
    for (changed, name) in [
        (differs("name"), "name"),
        (differs("description"), "description"),
        (differs("event"), "event"),
        (differs("command"), "command"),
        (moved("conditions"), "conditions"),
        (moved("bots"), "bots"),
        (differs("timeoutSec"), "time limit"),
    ] {
        if changed {
            changes.push(name);
        }
    }
    if before.get("enabled") != Some(&json!(on)) {
        changes.push(if on { "switched on" } else { "switched off" });
    }
    let asks = differs("event")
        || differs("command")
        || moved("conditions")
        || differs("timeoutSec")
        || wider(before.at("bots"), after.at("bots"))
        || (on && before.at("enabled") == &json!(false));
    let mut shown = bk_base::Map::new();
    shown.insert("id".into(), before.at("id").clone());
    shown.extend(after.as_object().cloned().unwrap_or_default());
    shown.insert("enabled".into(), json!(on));
    shown.insert("botNames".into(), names);
    shown.insert("changes".into(), json!(changes));
    shown.insert("asks".into(), json!(asks));
    Ok(Value::Object(shown))
}

/// `{ id, name, ...result }` or `{ ...result, id, name }`: the hook's own fields around what the app answered.
fn with_hook(found: &Value, result: &Value, result_first: bool) -> Value {
    let mut answer = bk_base::Map::new();
    let own = |answer: &mut bk_base::Map| {
        answer.insert("id".into(), found.at("id").clone());
        answer.insert("name".into(), found.at("name").clone());
    };
    if !result_first {
        own(&mut answer);
    }
    answer.extend(result.as_object().cloned().unwrap_or_default());
    if result_first {
        own(&mut answer);
    }
    Value::Object(answer)
}

fn hooks(api: &mut Api) {
    api.add("hooks.list", |req| async move {
        let listed = all_hooks(&req).await?;
        let rows: Vec<Value> = listed.at("hooks").as_array().map_or(&[][..], Vec::as_slice).iter().map(|row| hook_view(&req, row)).collect();
        Ok(json!({"hooks": rows, "events": listed.at("events")}))
    });
    api.add("hooks.get", |req| async move { Ok(hook_view(&req, &hook(&req, req.arg(0)).await?)) });
    // Saves nothing: the hook as it would be, for the command line to show before it asks. A new one has no reference.
    api.add("hooks.review", |req| async move {
        let before = if req.arg(0).is_null() { None } else { Some(hook(&req, req.arg(0)).await?) };
        review(&req, before.as_ref(), req.arg(1))
    });
    api.add("hooks.create", |req| async move {
        need_agreed(req.arg(1), "A hook")?;
        let made = checked(req.handler("hooks.create", vec![Value::Object(hook_input(&req, req.arg(0))?)]).await)?;
        Ok(hook_view(&req, &made))
    });
    api.add("hooks.update", |req| async move {
        let before = hook(&req, req.arg(0)).await?;
        if truth(review(&req, Some(&before), req.arg(1))?.at("asks")) {
            need_agreed(req.arg(2), &format!("This change to the hook {}", js::string(before.at("name"))))?;
        }
        let made = checked(req.handler("hooks.update", vec![before.at("id").clone(), Value::Object(hook_input(&req, req.arg(1))?)]).await)?;
        Ok(hook_view(&req, &made))
    });
    api.add("hooks.setEnabled", |req| async move {
        let before = hook(&req, req.arg(0)).await?;
        let on = req.arg(1) == &json!(true);
        if on && before.at("enabled") == &json!(false) {
            need_agreed(req.arg(2), &format!("Switching on the hook {}", js::string(before.at("name"))))?;
        }
        let made = checked(req.handler("hooks.setEnabled", vec![before.at("id").clone(), json!(on)]).await)?;
        Ok(hook_view(&req, &made))
    });
    api.add("hooks.remove", |req| async move {
        let found = hook(&req, req.arg(0)).await?;
        needs_yes_to_lose(req.arg(1), &format!("Removing the hook {}, with its run history,", js::string(found.at("name"))), "botkins hooks remove")?;
        let done = checked(req.handler("hooks.remove", vec![found.at("id").clone()]).await)?;
        Ok(with_hook(&found, &done, true))
    });
    api.add("hooks.test", |req| async move {
        let found = hook(&req, req.arg(0)).await?;
        need_agreed(req.arg(1), &format!("Testing the hook {}", js::string(found.at("name"))))?;
        let done = checked(req.handler("hooks.test", vec![found.at("id").clone()]).await)?;
        Ok(with_hook(&found, &done, false))
    });
    api.add("hooks.runs", |req| async move {
        let found = hook(&req, req.arg(0)).await?;
        let done = checked(req.handler("hooks.runs", vec![found.at("id").clone(), req.arg(1).clone()]).await)?;
        Ok(with_hook(&found, &done, false))
    });
    // Installs the hook that `market.hookPreview` gave the token for. Its bots by name; all bots when none are given.
    api.add("market.hookInstall", |req| async move {
        let options = req.object(1);
        need_agreed(&options, "A hook from a marketplace")?;
        let mut rest = if options.is_object() { options.as_object().cloned().unwrap_or_default() } else { Map::new() };
        rest.shift_remove("agreed");
        if let Some(bots) = rest.shift_remove("bots") {
            rest.insert("bots".into(), bot_ids(&req, &bots)?);
        }
        let made = checked(req.handler("market.hookInstall", vec![req.arg(0).clone(), Value::Object(rest)]).await)?;
        Ok(hook_view(&req, &made))
    });
}

// ── external agents ─────────────────────────────────────────────────────────────────────────────

/// Text for these calls: they say USAGE, and the length is that of the trimmed text. No line breaks or NUL.
fn usage_text(value: &Value, max: usize, what: &str) -> Result<String> {
    match value.as_str() {
        Some(given) if !js::trim(given).is_empty() && js::len(js::trim(given)) <= max && !given.contains(['\r', '\n', '\0']) => Ok(js::trim(given).to_owned()),
        _ => Err(coded("USAGE", format!("Give {what}."))),
    }
}

fn needs_yes(what: &str, command: &str) -> Error {
    coded("NEEDS_YES", format!("{what} needs confirmation (`agreed: true`, or `--yes` with `{command}`)."))
}

fn agreed(options: &Value) -> bool {
    options.get("agreed") == Some(&json!(true))
}

async fn principal_id(req: &Req, query: &Value) -> Result<String> {
    let reference = usage_text(query, 160, "an external agent name or id")?;
    let overview = req.handler("externalAgentsOverview", vec![]).await?;
    let principals = overview.at("principals").as_array().map_or(&[][..], Vec::as_slice);
    if let Some(found) = principals.iter().find(|entry| entry.text("id") == Some(reference.as_str())) {
        return Ok(js::string(found.at("id")));
    }
    let lower = reference.to_lowercase();
    let exact: Vec<&Value> = principals.iter().filter(|entry| entry.at("profile").text("name").unwrap_or("").to_lowercase() == lower).collect();
    match exact.len() {
        1 => Ok(js::string(exact[0].at("id"))),
        0 => Err(coded("NOT_FOUND", format!("No external agent matches {reference}. See `botkins team external show`."))),
        _ => Err(coded("AMBIGUOUS", format!("More than one external agent is named {reference}. Give its id."))),
    }
}

async fn role_id(req: &Req, query: &Value) -> Result<String> {
    let reference = usage_text(query, 120, "a template or role name or id")?;
    let overview = req.handler("externalAgentsOverview", vec![]).await?;
    let roles = overview.at("roles").as_array().map_or(&[][..], Vec::as_slice);
    if let Some(found) = roles.iter().find(|entry| entry.text("id") == Some(reference.as_str())) {
        return Ok(js::string(found.at("id")));
    }
    let lower = reference.to_lowercase();
    let exact: Vec<&Value> = roles.iter().filter(|entry| js::string(entry.at("name")).to_lowercase() == lower).collect();
    if exact.len() == 1 {
        return Ok(js::string(exact[0].at("id")));
    }
    Err(coded("NOT_FOUND", format!("No external agent template matches {reference}.")))
}

/// An object that is not a list.
fn plain_object(value: &Value, message: &str) -> Result<Value> {
    if value.is_object() { Ok(value.clone()) } else { Err(coded("USAGE", message)) }
}

fn external(api: &mut Api) {
    api.thin("team.external.overview", "externalAgentsOverview", |_| Ok(vec![]));
    api.add("team.external.detail", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        req.handler("externalAgentDetail", vec![json!(id)]).await
    });
    api.add("team.external.invite", |req| async move {
        let input = req.options(0);
        let mut out = plain_object(input, "Give invitation options as an object.")?.as_object().cloned().unwrap_or_default();
        if let Some(role) = out.get("roleId").cloned() {
            out.insert("roleId".into(), json!(role_id(&req, &role).await?));
        }
        req.handler("externalAgentCreateInvitation", vec![Value::Object(out)]).await
    });
    api.add("team.external.inviteRevoke", |req| async move {
        let id = usage_text(req.arg(0), 160, "an invitation id")?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Revoking invitation {id}"), "botkins team external invite-revoke"));
        }
        req.handler("externalAgentRevokeInvitation", vec![json!(id)]).await?;
        Ok(json!({"id": id, "revoked": true}))
    });
    api.add("team.external.setRole", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        let role = role_id(&req, req.arg(1)).await?;
        req.handler("externalAgentSetRole", vec![json!(id), json!(role)]).await
    });
    api.add("team.external.setOverrides", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        let overrides = plain_object(req.arg(1), "Give access overrides as an object.")?;
        req.handler("externalAgentSetOverrides", vec![json!(id), overrides]).await
    });
    api.add("team.external.setSetup", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        let setup = plain_object(req.arg(1), "Give setup preferences as an object.")?;
        req.handler("externalAgentSetSetup", vec![json!(id), setup]).await
    });
    api.add("team.external.revoke", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Revoking external agent {id}"), "botkins team external revoke"));
        }
        req.handler("externalAgentRevoke", vec![json!(id)]).await?;
        Ok(json!({"id": id, "revoked": true}))
    });
    api.add("team.external.rolesSave", |req| async move {
        let input = plain_object(req.arg(0), "Give a template name and policy.")?;
        req.handler("externalAgentSaveRole", vec![input]).await
    });
    api.add("team.external.rolesDelete", |req| async move {
        let id = role_id(&req, req.arg(0)).await?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Deleting external template {id}"), "botkins team external roles-delete"));
        }
        req.handler("externalAgentDeleteRole", vec![json!(id)]).await?;
        Ok(json!({"id": id, "deleted": true}))
    });
    api.add("team.external.credentialIssue", |req| async move {
        let id = principal_id(&req, req.arg(0)).await?;
        req.handler("externalAgentIssueCredential", vec![json!(id)]).await
    });
    api.add("team.external.credentialRotate", |req| async move {
        let id = usage_text(req.arg(0), 160, "a credential id")?;
        req.handler("externalAgentRotateCredential", vec![json!(id)]).await
    });
    api.add("team.external.credentialRevoke", |req| async move {
        let id = usage_text(req.arg(0), 160, "a credential id")?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Revoking credential {id}"), "botkins team external credential-revoke"));
        }
        let detail = req.handler("externalAgentRevokeCredential", vec![json!(id)]).await?;
        Ok(json!({"id": id, "principalId": detail.at("principal").at("id"), "revoked": true}))
    });
    api.add("team.external.audit", |req| async move {
        let mut opts = if req.arg(0).is_object() { req.arg(0).as_object().cloned().unwrap_or_default() } else { Map::new() };
        if let Some(principal) = opts.get("principalId").filter(|principal| truth(principal)).cloned() {
            opts.insert("principalId".into(), json!(principal_id(&req, &principal).await?));
        }
        req.handler("externalAgentAudit", vec![Value::Object(opts)]).await
    });
}
