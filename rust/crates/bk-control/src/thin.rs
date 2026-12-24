//! The small areas, each a few calls that check what they are given and make one call of the app:
//! `simulators.*` (`control-simulators.mjs`), `people.*` (`control-people.mjs`), `images.*`
//! (`control-images.mjs`), `payments.*` (`control-payments.mjs`), `permissions.*`
//! (`control-permissions.mjs`) and `profile.*` (`control-profile.mjs`).

use bk_base::{Json, Result, Value, js, json};
use bk_core::Vault;
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::{
    api::{Api, Req, bad, coded, truth},
    coverage::keys_of,
};

/// Registers the calls of these areas.
pub fn add(api: &mut Api, has_profile: bool) {
    simulators(api);
    people(api);
    images(api);
    payments(api);
    permissions(api);
    if has_profile {
        profile(api);
    }
}

fn simulators(api: &mut Api) {
    api.thin("simulators.status", "simulators.status", |_| Ok(vec![]));
    api.thin("simulators.install", "simulators.install", |_| Ok(vec![]));
    api.thin("simulators.hosts", "simulators.hosts", |_| Ok(vec![]));
    for (name, handler) in [
        ("simulators.list", "simulators.list"),
        ("simulators.boot", "simulators.boot"),
        ("simulators.shutdown", "simulators.shutdown"),
        ("simulators.frame", "simulators.frame"),
        ("simulators.input", "simulators.input"),
        ("simulators.open", "simulators.open"),
    ] {
        api.thin(name, handler, |req| Ok(vec![req.object(0)]));
    }
}

/// `String(value).trim().toLowerCase()`.
fn lowered(value: &Value) -> String {
    js::trim(&js::string(value)).to_lowercase()
}

/// A kind of entry: nothing for none, else "person" or "group" (and "all" where that is allowed).
fn kind_of(value: &Value, allow_all: bool) -> Result<Option<String>> {
    if value.is_null() || value == &json!("") {
        return Ok(None);
    }
    let kind = lowered(value);
    if kind == "person" || kind == "group" || (allow_all && kind == "all") {
        return Ok(Some(kind));
    }
    Err(bad("Kind must be \"person\" or \"group\"."))
}

/// A slug as `typeof value === "string" ? value.trim().toLowerCase() : ""`.
fn slug_of(value: &Value) -> String {
    value.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default()
}

fn people(api: &mut Api) {
    api.thin("people.list", "peopleList", |req| {
        let options = req.options(0);
        let mut query = bk_base::Map::new();
        if let Some(kind) = kind_of(options.at("kind"), true)? {
            query.insert("kind".into(), json!(kind));
        }
        if let Some(text) = options.text("query").map(js::trim).filter(|text| !text.is_empty()) {
            query.insert("query".into(), json!(text));
        }
        Ok(vec![Value::Object(query)])
    });
    api.thin("people.show", "peopleRead", |req| {
        let slug = slug_of(req.arg(0));
        if slug.is_empty() {
            return Err(bad("Give a person or group slug."));
        }
        let kind = kind_of(req.options(1).at("kind"), false)?.unwrap_or_else(|| "person".into());
        Ok(vec![json!(kind), json!(slug)])
    });
    api.thin("people.search", "peopleSearch", |req| {
        let options = req.options(1);
        let mut search = bk_base::Map::new();
        search.insert("query".into(), json!(req.arg(0).as_str().map(js::trim).unwrap_or("")));
        if let Some(kind) = kind_of(options.at("kind"), true)? {
            search.insert("kind".into(), json!(kind));
        }
        if options.has("limit") {
            search.insert("limit".into(), bk_base::json::number(js::to_number(options.at("limit"))));
        }
        Ok(vec![Value::Object(search)])
    });
    api.thin("people.save", "peopleSave", |req| Ok(vec![req.options(0).clone()]));
    api.thin("people.merge", "peopleMerge", |req| Ok(vec![req.options(0).clone()]));
    api.thin("people.forget", "peopleForgetFact", |req| match req.arg(0).as_str().map(js::trim) {
        Some(id) if !id.is_empty() => Ok(vec![json!(id)]),
        _ => Err(bad("Give the fact entry id to forget.")),
    });
    api.thin("people.delete", "peopleDelete", |req| {
        let kind = kind_of(req.arg(0), false)?.unwrap_or_else(|| "person".into());
        let slug = slug_of(req.arg(1));
        if slug.is_empty() {
            return Err(bad("Give the slug to delete."));
        }
        Ok(vec![json!(kind), json!(slug)])
    });
    api.thin("people.explain", "peopleExplain", |req| Ok(vec![req.object(0)]));
}

/// Image generation. The rules of Voice hold here too: a key goes in and never comes out, and an
/// address is where its key goes, so setting one needs the person's yes.
pub const IMAGE_ADDRESS_NEEDS_A_YES: &str = "Setting an image server's address removes the key that is saved for it: a key is for the address that it was given for. Show that to the person, and give `{ \"agreed\": true }` after the change (on the command line, `botkins images set --server <provider>=<url>`, which asks first).";
const KEYED: [&str; 4] = ["openai", "gemini", "fal", "compatible"];

async fn has_key(req: &Req, id: &str) -> Result<bool> {
    let settings = req.handler("images.settings", vec![]).await?;
    Ok(settings
        .at("providers")
        .as_array()
        .and_then(|all| all.iter().find(|provider| provider.at("id") == &json!(id)))
        .is_some_and(|provider| provider.at("hasKey") == &json!(true)))
}

fn images(api: &mut Api) {
    api.thin("images.get", "images.settings", |req| Ok(vec![json!(req.arg(0) == &json!(true))]));
    api.add("images.set", |req| async move {
        let patch = req.arg(0).clone();
        match patch.as_object() {
            Some(fields) if !fields.is_empty() => {}
            _ => return Err(bad("Give what to change.")),
        }
        if patch.has("servers") && req.arg(1).get("agreed") != Some(&json!(true)) {
            return Err(coded("NEEDS_YES", IMAGE_ADDRESS_NEEDS_A_YES));
        }
        let status = req.handler("images.set", vec![patch.clone()]).await?;
        let mut answer = status.as_object().cloned().unwrap_or_default();
        answer.insert("changed".into(), json!(keys_of(&patch)));
        if truth(patch.at("servers")) {
            answer.insert("addressChanged".into(), json!(keys_of(patch.at("servers"))));
        }
        Ok(Value::Object(answer))
    });
    api.add("images.key", |req| async move {
        let id = slug_of(req.arg(0));
        if !KEYED.contains(&id.as_str()) {
            return Err(bad(format!("A key is for one of {}.", KEYED.join(", "))));
        }
        let key = req.arg(1);
        let given = req.has(1) && !key.is_null();
        if !req.has(1) || (given && key.as_str().is_none_or(|text| js::trim(text).is_empty())) {
            return Err(bad("Give the key, or null to remove it."));
        }
        if req.arg(2).get("agreed") != Some(&json!(true)) && has_key(&req, &id).await? {
            return Err(coded(
                "NEEDS_YES",
                format!("Replacing or removing the {id} key that is saved loses the old one. That needs a yes: give `{{ \"agreed\": true }}` as the last argument (on the command line, `botkins images key {id} --yes`)."),
            ));
        }
        req.handler("images.setKey", vec![json!(id), key.clone()]).await?;
        Ok(json!({"provider": id, "hasKey": has_key(&req, &id).await?}))
    });
    api.thin("images.test", "images.test", |_| Ok(vec![]));
    api.thin("images.retry", "images.retry", |req| {
        if !(0..3).all(|place| req.arg(place).as_str().is_some_and(|text| !text.is_empty())) {
            return Err(bad("Give the chat, the turn and the picture's item."));
        }
        Ok(vec![req.arg(0).clone(), req.arg(1).clone(), req.arg(2).clone()])
    });
}

/// The vault key of an ACP store: `acp-` and the digest of its name as JSON text (`acpKey`).
pub fn acp_key(host: &Value) -> Option<String> {
    static HOST: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$").expect("a fixed pattern"));
    let name = host.as_str().filter(|name| js::len(name) <= 190 && HOST.is_match(name))?;
    let digest = Sha256::digest(js::stringify(&json!(name)).as_bytes());
    Some(format!("acp-{}", digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()))
}

fn vault(req: &Req) -> Result<std::sync::Arc<dyn Vault>> {
    req.ws.get::<dyn Vault>().ok_or_else(|| bk_base::Error::new("Secrets can't be kept on this host."))
}

/// A spend request's id: text, not blank, no longer than 120.
fn spend_id(value: &Value) -> Result<String> {
    match value.as_str().map(js::trim) {
        Some(id) if !id.is_empty() && js::len(id) <= 120 => Ok(id.to_owned()),
        _ => Err(bad("Give a spend request ID.")),
    }
}

fn policy_setting(value: &Value) -> Result<Value> {
    let refusal = || bad("Setting must be always, deferred, off, or default.");
    if value.is_null() {
        return Ok(Value::Null);
    }
    let clean = js::trim(value.as_str().ok_or_else(refusal)?).to_lowercase();
    match clean.as_str() {
        "always" | "deferred" | "off" => Ok(json!(clean)),
        "default" => Ok(Value::Null),
        _ => Err(refusal()),
    }
}

fn payments(api: &mut Api) {
    api.now("payments.acpConnect", |req| {
        static TOKEN: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._~+/-]{1,4096}={0,2}$").expect("a fixed pattern"));
        let (host, token) = (req.arg(0), req.arg(1));
        let key = acp_key(host);
        let (Some(key), Some(token)) = (key, token.as_str().filter(|token| TOKEN.is_match(token))) else { return Err(bad("Invalid ACP host or key.")) };
        let vault = vault(req)?;
        if vault.get(&key).is_some() {
            return Err(bad("Disconnect this ACP store before replacing its key."));
        }
        let name = js::string(host);
        let mut about = bk_base::Map::new();
        about.insert("label".into(), json!(format!("ACP {name}")));
        about.insert("owner".into(), json!(format!("acp:{name}")));
        about.insert("kind".into(), json!("acp"));
        vault.put(&key, token, about)?;
        Ok(json!({"host": host, "connected": true}))
    });
    api.now("payments.acpDisconnect", |req| {
        let host = req.arg(0);
        let refusal = || bad("Could not disconnect this ACP store.");
        let key = acp_key(host).ok_or_else(refusal)?;
        let vault = vault(req)?;
        if vault.get(&key).is_none() {
            return Err(refusal());
        }
        vault.remove(&key);
        // A purchase that is open with that store ends with its key.
        req.ws.payments().disconnect_acp(host.as_str().unwrap_or_default());
        Ok(json!({"host": host, "connected": false}))
    });
    api.thin("payments.status", "linkWalletStatus", |req| Ok(vec![json!({"refresh": req.arg(0).get("refresh") == Some(&json!(true))})]));
    api.thin("payments.connectStart", "linkWalletConnectStart", |_| Ok(vec![]));
    api.thin("payments.connectPoll", "linkWalletConnectPoll", |req| Ok(if req.arg(0).is_string() { vec![req.arg(0).clone()] } else { vec![] }));
    api.thin("payments.connectCancel", "linkWalletConnectCancel", |_| Ok(vec![]));
    api.thin("payments.disconnect", "linkWalletDisconnect", |_| Ok(vec![]));
    api.thin("payments.list", "linkWalletList", |req| Ok(vec![json!({"includeHistory": req.arg(0).get("includeHistory") != Some(&json!(false))})]));
    api.thin("payments.cancel", "linkWalletCancel", |req| Ok(vec![json!(spend_id(req.arg(0))?)]));
    api.thin("payments.audit", "linkWalletAudit", |req| {
        let mut options = bk_base::Map::new();
        if req.arg(0).has("limit") {
            options.insert("limit".into(), req.arg(0).at("limit").clone());
        }
        Ok(vec![Value::Object(options)])
    });
    api.thin("payments.policy", "hostToolPolicy", |_| Ok(vec![json!("payments")]));
    api.thin("payments.setPolicy", "setHostToolPolicy", |req| Ok(vec![json!("payments"), policy_setting(req.arg(0))?]));
}

/// Text for the Permissions screen's calls: they say USAGE, not BAD_ARGUMENT, and cut by the length it was given.
fn usage_text(value: &Value, max: usize, what: &str) -> Result<String> {
    match value.as_str() {
        Some(given) if !js::trim(given).is_empty() && js::len(given) <= max => Ok(js::trim(given).to_owned()),
        _ => Err(coded("USAGE", format!("Give {what}."))),
    }
}

fn needs_yes(what: &str, command: &str) -> bk_base::Error {
    coded("NEEDS_YES", format!("{what} needs confirmation (`agreed: true`, or `--yes` with `{command}`)."))
}

/// An optional id of the Permissions calls: nothing when it is null or blank.
fn optional_id(value: &Value, what: &str) -> Result<Value> {
    if value.is_null() || js::trim(&js::string(value)).is_empty() { Ok(Value::Null) } else { Ok(json!(usage_text(value, 160, what)?)) }
}

fn scope_args(req: &Req, what: &str) -> Result<Vec<Value>> {
    let id = usage_text(req.arg(0), 160, what)?;
    let target = usage_text(req.arg(1), 100, "a connector or tool family")?;
    let level = usage_text(req.arg(2), 20, "a scope level (inherit, off, read, write)")?.to_lowercase();
    Ok(vec![json!(id), json!(target), json!(level)])
}

/// A filter for the grants: the argument when it is an object, else none.
fn filter(req: &Req) -> Value {
    let given = if req.has(0) { req.arg(0) } else { &json!({}) };
    if given.is_object() || given.is_array() { given.clone() } else { json!({}) }
}

fn permissions(api: &mut Api) {
    api.thin("permissions.overview", "permissionsOverview", |_| Ok(vec![]));
    api.thin("permissions.routines", "routineToolScopes", |req| Ok(vec![optional_id(req.arg(0), "a routine id")?]));
    api.thin("permissions.routine.set", "setRoutineToolScope", |req| scope_args(req, "a routine id"));
    api.thin("permissions.spaces", "spaceToolScopes", |req| Ok(vec![optional_id(req.arg(0), "a Space id")?]));
    api.thin("permissions.space.set", "setSpaceToolScope", |req| scope_args(req, "a Space id"));
    api.thin("permissions.recipients.list", "recipientGrants", |req| Ok(vec![filter(req)]));
    api.add("permissions.recipients.revoke", |req| async move {
        let id = usage_text(req.arg(0), 120, "a recipient grant id")?;
        if req.arg(1).get("agreed") != Some(&json!(true)) {
            return Err(needs_yes(&format!("Revoking standing recipient approval {id}"), "botkins permissions recipient-revoke"));
        }
        if !truth(&req.handler("revokeRecipientGrant", vec![json!(id)]).await?) {
            return Err(coded("NOT_FOUND", format!("No standing recipient grant with id {id}. See `botkins permissions recipients`.")));
        }
        Ok(json!({"revoked": id}))
    });
    api.thin("permissions.recipients.audit", "recipientAudit", |req| Ok(vec![filter(req)]));
    api.thin("permissions.codes.list", "otpHandles", |_| Ok(vec![]));
    api.add("permissions.codes.revoke", |req| async move {
        let id = usage_text(req.arg(0), 120, "a verification code handle id")?;
        if req.arg(1).get("agreed") != Some(&json!(true)) {
            return Err(needs_yes(&format!("Discarding verification code handle {id}"), "botkins permissions code-revoke"));
        }
        if !truth(&req.handler("revokeOtpHandle", vec![json!(id)]).await?) {
            return Err(coded("NOT_FOUND", format!("No active verification code handle with id {id}. See `botkins permissions codes`.")));
        }
        Ok(json!({"revoked": id}))
    });
}

/// A profile field: text, not blank, cut to `max` characters.
fn short(value: &Value, max: usize) -> String {
    match value.as_str().map(js::trim) {
        Some(text) if !text.is_empty() => js::head(text, max).to_owned(),
        _ => String::new(),
    }
}

fn need(value: &Value, what: &str) -> Result<Value> {
    let id = short(value, 200);
    if id.is_empty() { Err(bad(format!("Give {what}."))) } else { Ok(json!(id)) }
}

fn profile(api: &mut Api) {
    fn forward(api: &mut Api, name: &'static str, short_name: &'static str, args: fn(&Req) -> Result<Vec<Value>>) {
        api.add(name, move |req| async move {
            let Some(profile) = req.terminal.profile() else { return Err(coded("UNSUPPORTED", "This copy of Botkins has no profile.")) };
            profile.call(short_name, &args(&req)?).await
        });
    }
    forward(api, "profile.status", "status", |req| Ok(vec![if req.arg(0).is_object() { req.arg(0).clone() } else { json!({}) }]));
    forward(api, "profile.start", "start", |req| {
        let label = short(req.arg(0), 120);
        Ok(vec![json!(if label.is_empty() { "This device".to_owned() } else { label })])
    });
    forward(api, "profile.finish", "finish", |_| Ok(vec![]));
    forward(api, "profile.refresh", "refresh", |_| Ok(vec![json!({"retry": true})]));
    forward(api, "profile.home", "home", |_| Ok(vec![]));
    forward(api, "profile.update", "update", |req| {
        let name = short(req.arg(0), 120);
        if name.is_empty() {
            return Err(bad("Give your profile name."));
        }
        Ok(vec![json!(name), json!(short(req.arg(1), 32))])
    });
    forward(api, "profile.disconnect", "disconnectLocal", |_| Ok(vec![]));
    forward(api, "profile.reconnect", "reconnectLocal", |_| Ok(vec![]));
    forward(api, "profile.deleteAccount", "deleteAccount", |req| {
        let typed = short(req.arg(0), 254);
        if typed.is_empty() {
            return Err(bad("Give the signed-in profile email through standard input."));
        }
        Ok(vec![json!(typed)])
    });
    forward(api, "profile.optOut", "optOut", |_| Ok(vec![]));
    forward(api, "profile.signOut", "signOut", |_| Ok(vec![]));
    forward(api, "profile.approve", "approve", |req| {
        if short(req.arg(1), 64).is_empty() {
            return Err(bad("Give the short code from the device's profile page through standard input."));
        }
        Ok(vec![need(req.arg(0), "the device id")?, req.arg(1).clone()])
    });
    forward(api, "profile.revoke", "revoke", |req| Ok(vec![need(req.arg(0), "the device id")?]));
    forward(api, "profile.connect", "connect", |req| Ok(vec![need(req.arg(0), "the computer id")?]));
    forward(api, "profile.markMigrationPrompted", "markMigrationPrompted", |_| Ok(vec![]));
}
