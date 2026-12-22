//! Saved credentials, the vault, password managers and the rest of a provider (`control-credentials.mjs`).
//!
//! The socket has no way to know that a person is there: whoever connects is the owner, and that is
//! also a bot's shell. So a call that reaches a secret which the caller cannot read by itself, or
//! that sends such a secret somewhere, is not for the socket. What these calls hold to:
//!  - A secret's value never leaves the service through a call here. Each answer is cut to what a
//!    list may show. A new value goes in, as text, and is dropped.
//!  - A reference to a saved credential, `{ "$credential": id }`, is refused in every call here.
//!  - A saved credential that exists gets a new value from here, and nothing else: not another name,
//!    website, kind, user name or note.
//!  - A password manager's items, its fields and its master password are not here.

use std::sync::LazyLock;

use bk_base::{Json, Map, Result, Value, js, json};
use regex::Regex;

use crate::{
    api::{Api, Req, bad, coded, text, truth, view},
    control::holds_reference,
    lookup::pick_named,
};

const KINDS: [&str; 6] = ["api-key", "login", "note", "totp", "payment-card", "id-card"];
const NOT_FROM_HERE: &str = "A saved credential gets another name, website or kind in the app's window or on a paired phone. From here you can give it a new value, or remove it and save it again.";
/// Each field that the app's save takes for a credential that exists, and that is not its value.
const SHOWN_AS: [&str; 7] = ["name", "kind", "username", "website", "notes", "card", "idCard"];
const REFUSED: &str = "A saved credential is chosen in the app's window or on a paired phone. From the command line, give the value itself.";
const LIMIT: [&str; 12] = ["id", "label", "percentRemaining", "percentUsed", "resetAt", "primary", "window", "model", "used", "limit", "unit", "unlimited"];
const RESET_CREDIT: [&str; 7] = ["id", "resetType", "status", "grantedAt", "expiresAt", "title", "description"];

fn iso_finite(value: &Value) -> Value {
    match value.as_f64().filter(|at| at.is_finite()) {
        Some(at) => json!(bk_base::time::iso(at as i64)),
        None => Value::Null,
    }
}

/// What a field is, when a caller gives it: text, or left out.
fn optional_text(value: &Value, present: bool, max: usize, what: &str) -> Result<Option<Value>> {
    if !present {
        return Ok(None);
    }
    match value.as_str() {
        Some(given) if js::len(given) <= max => Ok(Some(value.clone())),
        _ => Err(bad(format!("The {what} is text of up to {max} characters."))),
    }
}

/// The fields of an object that are there, of these keys.
fn keep(object: &Value, keys: &[&str]) -> Map {
    keys.iter().filter_map(|key| object.get(key).map(|value| ((*key).to_owned(), value.clone()))).collect()
}

/// A saved credential as the command line shows it: no value, no user name, no notes.
fn credential_view(entry: &Value) -> Value {
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("kind", Some(entry.at("kind").clone())),
        // "vault" when Botkins keeps the value; a password manager's id when the value stays there and is read each time.
        ("source", Some(if entry.at("source").is_null() { json!("vault") } else { entry.at("source").clone() })),
        ("reference", truth(entry.at("reference")).then(|| entry.at("reference").clone())),
        ("website", truth(entry.at("website")).then(|| entry.at("website").clone())),
        ("card", truth(entry.at("card")).then(|| Value::Object(keep(entry.at("card"), &["cardType", "brand", "last4", "expiryMonth", "expiryYear"])))),
        (
            "idCard",
            truth(entry.at("idCard")).then(|| Value::Object(keep(entry.at("idCard"), &["idType", "issuer", "state", "country", "last4", "expiryDate"]))),
        ),
        ("fields", entry.at("fields").as_array().filter(|fields| !fields.is_empty()).map(|fields| json!(fields))),
        ("createdAt", Some(iso_finite(entry.at("createdAt")))),
        ("updatedAt", Some(iso_finite(entry.at("updatedAt")))),
    ])
}

fn agreed(options: &Value) -> bool {
    options.is_object() && options.at("agreed") == &json!(true)
}

fn needs_yes(what: &str, command: &str) -> bk_base::Error {
    coded(
        "NEEDS_YES",
        format!(
            "{what} needs a yes, because it cannot be got back. Show it to the person, and give `{{ \"agreed\": true }}` as the last argument (on the command line, `{command} --yes`)."
        ),
    )
}

/// A manager's state: its words and an install hint, nothing else.
fn manager_view(entry: &Value) -> Value {
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("state", Some(entry.at("state").clone())),
        ("version", truth(entry.at("version")).then(|| entry.at("version").clone())),
        ("account", truth(entry.at("account")).then(|| entry.at("account").clone())),
        ("message", truth(entry.at("message")).then(|| entry.at("message").clone())),
        ("canUnlock", truth(entry.at("canUnlock")).then(|| json!(true))),
        ("install", truth(entry.at("install")).then(|| entry.at("install").clone())),
        ("source", truth(entry.at("source")).then(|| entry.at("source").clone())),
        ("expiresAt", truth(entry.at("expiresAt")).then(|| entry.at("expiresAt").clone())),
        ("sharedVaults", truth(entry.at("expiresAt")).then(|| entry.at("sharedVaults").clone())),
        ("step", truth(entry.at("step")).then(|| entry.at("step").clone())),
        ("code", truth(entry.at("code")).then(|| entry.at("code").clone())),
        ("unsupported", truth(entry.at("unsupported")).then(|| json!(true))),
    ])
}

fn reset_credits_view(raw: &Value) -> Option<Value> {
    let count = raw.at("availableCount").as_f64().filter(|count| count.is_finite())?;
    let credits: Vec<Value> = raw.at("credits").as_array().map_or(Vec::new(), |all| {
        all.iter().filter(|credit| credit.is_object() && credit.at("id").is_string()).map(|credit| Value::Object(keep(credit, &RESET_CREDIT))).collect()
    });
    let mut out = Map::new();
    out.insert("availableCount".into(), json!(count.floor().max(0.0) as i64));
    if !credits.is_empty() {
        out.insert("credits".into(), json!(credits));
    }
    Some(Value::Object(out))
}

/// One provider's plan and limits, each key named: nothing that a provider added is passed on.
fn usage_view(entry: &Value) -> Value {
    let mut out = keep(entry, &["provider", "name", "plan", "account"]);
    if let Some(allowed) = entry.at("ordinaryUsageAllowed").as_bool() {
        out.insert("ordinaryUsageAllowed".into(), json!(allowed));
    }
    let limits: Vec<Value> = entry.at("limits").as_array().map_or(Vec::new(), |all| all.iter().map(|limit| Value::Object(keep(limit, &LIMIT))).collect());
    out.insert("limits".into(), json!(limits));
    out.extend(keep(entry, &["credits"]));
    if let Some(credits) = reset_credits_view(entry.at("resetCredits")) {
        out.insert("resetCredits".into(), credits);
    }
    out.extend(keep(entry, &["note", "source", "updatedAt", "error"]));
    Value::Object(out)
}

async fn saved(req: &Req) -> Result<Vec<Value>> {
    Ok(req.handler("savedCredentials", vec![]).await?.at("entries").as_array().cloned().unwrap_or_default())
}

/// A model provider by id or name.
async fn provider(req: &Req, reference: &Value) -> Result<Value> {
    let wanted = text(reference, 200, "a provider's name or id")?;
    let statuses = req.handler("providers", vec![]).await?;
    let list = statuses.as_array().cloned().unwrap_or_default();
    if let Some(found) = list.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = list.iter().filter(|entry| crate::lookup::name_of(entry).to_lowercase() == lower).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one provider is called {wanted}. Use its id (see `botkins providers list`).")));
    }
    named
        .first()
        .map(|found| (*found).clone())
        .ok_or_else(|| coded("NOT_FOUND", format!("There is no model provider called {wanted}. See `botkins providers list`.")))
}

/// What an install would run, for the caller to look at first. Refuses when there is nothing to install.
async fn install_plan(req: &Req, reference: &Value) -> Result<Value> {
    let found = provider(req, reference).await?;
    let name = js::string(found.at("name"));
    let status = req.terminal.signins().install_status(&found).await?;
    if status.at("installed") == &json!(true) {
        return Err(coded("INSTALLED", format!("{name} is already installed.")));
    }
    let guide = status.at("install").text("url").filter(|url| !url.is_empty()).map(|url| format!(" Its guide: {url}")).unwrap_or_default();
    let Some(command) = status.at("install").text("command").filter(|command| !command.is_empty()) else {
        return Err(coded("NO_INSTALL", format!("{name} can't be installed from Botkins.{guide}")));
    };
    if req.terminal.signins().platform() == "win32" {
        return Err(coded("UNSUPPORTED", format!("Installing from Botkins works on macOS and Linux. Install {name} on this computer.{guide}")));
    }
    Ok(view([
        ("id", Some(found.at("id").clone())),
        ("name", Some(found.at("name").clone())),
        ("command", Some(json!(command))),
        ("url", truth(status.at("install").at("url")).then(|| status.at("install").at("url").clone())),
    ]))
}

/// The Copilot runtime's release channel from a caller's options, or none to keep the saved one.
fn runtime_channel(options: &Value) -> Result<Option<String>> {
    match options.at("channel") {
        Value::Null => Ok(None),
        Value::String(channel) if channel == "stable" || channel == "prerelease" => Ok(Some(channel.clone())),
        _ => Err(bad("Choose stable or prerelease.")),
    }
}

/// Registers the calls of this area. Each refuses a reference to a saved credential first.
pub fn add(api: &mut Api) {
    let mut inner = Api::default();
    calls(&mut inner);
    for name in inner.names() {
        let Some(call) = inner.get(&name).cloned() else { continue };
        api.add_named(name, move |req| {
            let call = call.clone();
            async move {
                if req.args.0.iter().any(|arg| holds_reference(arg, 0)) {
                    return Err(bad(REFUSED));
                }
                call(req).await
            }
        });
    }
}

fn calls(api: &mut Api) {
    api.add("credentials.list", |req| async move {
        let answer = req.handler("savedCredentials", vec![]).await?;
        let entries: Vec<Value> = answer.at("entries").as_array().map_or(Vec::new(), |all| all.iter().map(credential_view).collect());
        Ok(json!({"locked": answer.at("locked") == &json!(true), "entries": entries}))
    });
    // A new credential. `value` is its text, and it is dropped once it is stored. Answers the credential without it.
    api.add("credentials.save", |req| async move {
        let input = req.options(0).clone();
        if !input.is_object() {
            return Err(bad("Give the credential as an object: { name, value, kind?, username?, website?, notes?, card?, idCard?, fields? }."));
        }
        let name = text(input.at("name"), 80, "the credential a name")?;
        let kind = if input.has("kind") { input.at("kind").clone() } else { json!("api-key") };
        if !kind.as_str().is_some_and(|kind| KINDS.contains(&kind)) {
            return Err(bad(format!("A credential's kind is one of: {}.", KINDS.join(", "))));
        }
        let structured = matches!(kind.as_str(), Some("payment-card" | "id-card"))
            && input.at("fields").at("number").as_str().is_some_and(|number| !js::trim(number).is_empty());
        if !structured && input.at("value").as_str().is_none_or(|value| js::trim(value).is_empty()) {
            return Err(bad("Give the value to save, as text."));
        }
        let fields = [
            ("username", optional_text(input.at("username"), input.has("username"), 200, "user name")?),
            ("website", optional_text(input.at("website"), input.has("website"), 300, "website")?),
            ("notes", optional_text(input.at("notes"), input.has("notes"), 2000, "notes")?),
        ];
        // Two with one name could not be told apart by name.
        if saved(&req).await?.iter().any(|entry| js::string(entry.at("name")).to_lowercase() == name.to_lowercase()) {
            return Err(coded(
                "EXISTS",
                format!("A saved credential is called {name} already. Give it a new value with `botkins credentials edit`, or use another name."),
            ));
        }
        let mut payload = Map::new();
        payload.insert("name".into(), json!(name));
        payload.insert("kind".into(), kind.clone());
        if input.at("value").is_string() {
            payload.insert("value".into(), input.at("value").clone());
        }
        for (key, value) in fields {
            if let Some(value) = value {
                payload.insert(key.into(), value);
            }
        }
        for key in ["card", "idCard", "fields"] {
            if input.at(key).is_object() {
                payload.insert(key.into(), input.at(key).clone());
            }
        }
        let id = req.handler("saveSavedCredential", vec![Value::Object(payload)]).await?;
        let found = saved(&req).await?.into_iter().find(|entry| entry.at("id") == &id);
        Ok(credential_view(&found.unwrap_or_else(|| json!({"id": id, "name": name, "kind": kind}))))
    });
    // Gives one a new value. `patch` is `{ value }` and nothing else: the rest of a credential that exists is not for the socket.
    api.add("credentials.edit", |req| async move {
        let patch = req.options(1).clone();
        if !patch.is_object() {
            return Err(bad("Give the new value as an object: { value }."));
        }
        let all = saved(&req).await?;
        let found = pick_named(&all, req.arg(0), "saved credential", "botkins credentials list")?.clone();
        let given: Vec<&String> = patch.as_object().map_or(Vec::new(), |fields| fields.keys().collect());
        if given.iter().any(|key| SHOWN_AS.contains(&key.as_str())) {
            return Err(coded("NOT_FROM_HERE", NOT_FROM_HERE));
        }
        if given.iter().any(|key| key.as_str() != "value") {
            return Err(bad("Give the new value as { value }."));
        }
        let Some(value) = patch.at("value").as_str().filter(|value| !js::trim(value).is_empty()) else { return Err(bad("Give the new value as text.")) };
        if !agreed(req.arg(2)) {
            return Err(needs_yes(
                &format!("Replacing the value of {}, which overwrites the old one,", js::string(found.at("name"))),
                "botkins credentials edit",
            ));
        }
        req.handler("saveSavedCredential", vec![json!({"id": found.at("id"), "name": found.at("name"), "value": value})]).await?;
        let now = saved(&req).await?.into_iter().find(|entry| entry.at("id") == found.at("id")).unwrap_or(found);
        Ok(credential_view(&now))
    });
    api.add("credentials.remove", |req| async move {
        let all = saved(&req).await?;
        let found = pick_named(&all, req.arg(0), "saved credential", "botkins credentials list")?.clone();
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Removing the saved credential {}", js::string(found.at("name"))), "botkins credentials remove"));
        }
        req.handler("removeSavedCredential", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name")}))
    });
    api.thin("credentials.grants", "credentialGrants", |req| {
        Ok(vec![if req.has(0) && !req.arg(0).is_object() && !req.arg(0).is_array() { json!({}) } else { req.object(0) }])
    });
    api.add("credentials.revokeGrant", |req| async move {
        let id = text(req.arg(0), 120, "a grant id")?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Revoking credential grant {id}"), "botkins credentials revoke"));
        }
        if !truth(&req.handler("revokeCredentialGrant", vec![json!(id)]).await?) {
            return Err(coded("NOT_FOUND", format!("No credential grant with id {id}. See `botkins credentials grants`.")));
        }
        Ok(json!({"revoked": id}))
    });
    api.thin("credentials.audit", "credentialAudit", |req| Ok(vec![if req.options(0).is_object() { req.options(0).clone() } else { json!({}) }]));

    // ── The vault: the keys and sign-ins of tools and providers ──
    api.add("credentials.vault", |req| async move {
        let vault = req.handler("credentials", vec![]).await?;
        let locked = vault.has("locked");
        let entries: Vec<Value> = vault.at("entries").as_array().map_or(Vec::new(), |all| {
            all.iter()
                .map(|entry| {
                    let used = [entry.at("usedBy"), entry.at("owner")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(""));
                    json!({"id": entry.at("id"), "name": entry.at("label"), "kind": entry.at("kind"), "usedBy": used, "createdAt": iso_finite(entry.at("createdAt")), "updatedAt": iso_finite(entry.at("updatedAt"))})
                })
                .collect()
        });
        Ok(view([
            ("protection", Some(vault.at("protection").clone())),
            ("locked", Some(json!(locked))),
            ("reason", (locked && truth(vault.at("locked"))).then(|| json!(js::string(vault.at("locked"))))),
            ("entries", Some(json!(entries))),
        ]))
    });
    api.add("credentials.vaultRemove", |req| async move {
        let vault = req.handler("credentials", vec![]).await?;
        let entries: Vec<Value> =
            vault.at("entries").as_array().map_or(Vec::new(), |all| all.iter().map(|entry| json!({"id": entry.at("id"), "name": entry.at("label")})).collect());
        let found = pick_named(&entries, req.arg(0), "vault entry", "botkins vault list")?.clone();
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Removing {} from the vault", js::string(found.at("name"))), "botkins vault remove"));
        }
        req.handler("removeCredential", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name")}))
    });
    // Sets a vault that this computer cannot open aside, and starts an empty one. It needs two words, as the command does.
    api.add("credentials.vaultReset", |req| async move {
        let options = req.arg(0);
        if !agreed(options) || options.at("eraseAllSavedSecrets") != &json!(true) {
            return Err(coded(
                "NEEDS_YES",
                "Resetting the vault loses every key and sign-in in it, and it cannot be got back. It needs both `agreed: true` and `eraseAllSavedSecrets: true` (on the command line, `botkins vault reset --yes --erase-all-saved-secrets`).",
            ));
        }
        req.handler("resetVault", vec![]).await?;
        Ok(json!({"reset": true}))
    });

    // ── Password managers: their state, and locking one ──
    api.add("credentials.managers", |req| async move {
        let all = req.handler("passwordManagers", vec![json!(req.arg(0) == &json!(true))]).await?;
        Ok(json!(all.as_array().map_or(Vec::new(), |all| all.iter().map(manager_view).collect())))
    });
    api.add("credentials.managerLock", |req| async move {
        let all = req.handler("passwordManagers", vec![json!(false)]).await?;
        let found = pick_named(all.as_array().map_or(&[][..], Vec::as_slice), req.arg(0), "password manager", "botkins password-managers list")?.clone();
        Ok(manager_view(&req.handler("lockPasswordManager", vec![found.at("id").clone()]).await?))
    });
    api.thin("protonPass.installPlan", "protonPassInstallPlan", |_| Ok(vec![]));
    api.thin("protonPass.install", "protonPassInstall", |req| {
        if !agreed(req.arg(0)) {
            return Err(needs_yes("Installing Proton Pass", "botkins password-managers install proton-pass"));
        }
        Ok(vec![req.arg(0).clone()])
    });
    for (name, handler) in [
        ("protonPass.signInStart", "protonPassSignInStart"),
        ("protonPass.signInRead", "protonPassSignInRead"),
        ("protonPass.signInInput", "protonPassSignInInput"),
        ("protonPass.signInCancel", "protonPassSignInCancel"),
    ] {
        api.thin(name, handler, |req| Ok(vec![req.arg(0).clone()]));
    }
    api.thin("protonPass.disconnect", "protonPassDisconnect", |req| {
        if !agreed(req.arg(0)) {
            return Err(needs_yes("Disconnecting Proton Pass", "botkins password-managers disconnect proton-pass"));
        }
        Ok(vec![req.arg(0).clone()])
    });

    // ── The rest of a provider: its plan and limits, installing its tool, and a model service ──
    api.add("providers.usage", |req| async move {
        let options = req.options(0).clone();
        let only = if options.has("provider") { Some(provider(&req, options.at("provider")).await?.at("id").clone()) } else { None };
        let usage = req.handler("providerUsage", vec![json!({"refresh": options.at("refresh") == &json!(true)})]).await?;
        Ok(json!(
            usage.as_array().map_or(Vec::new(), |all| all
                .iter()
                .filter(|entry| only.as_ref().is_none_or(|only| entry.at("provider") == only))
                .map(usage_view)
                .collect())
        ))
    });
    api.add("providers.resetCredit", reset_credit);
    api.add("providers.scan", |req| async move {
        let found = provider(&req, req.arg(0)).await?;
        req.handler("providerCliSetup", vec![found.at("id").clone(), json!({"action": "scan"})]).await
    });
    api.add("providers.command", |req| async move {
        let request = req.arg(1);
        if request.at("confirmed") != &json!(true) || !request.text("action").is_some_and(|action| ["select", "enable", "disable"].contains(&action)) {
            return Err(bad("Confirm the command change first."));
        }
        let found = provider(&req, req.arg(0)).await?;
        req.handler("providerCliSetup", vec![found.at("id").clone(), request.clone()]).await
    });
    api.add("providers.installPlan", |req| async move { install_plan(&req, req.arg(0)).await });
    // Installs a provider's command-line tool, in a shell on this computer, as the user that runs Botkins. The caller says which command it looked at.
    api.add("providers.install", |req| async move {
        let plan = install_plan(&req, req.arg(0)).await?;
        let options = req.options(1);
        if options.text("command").is_none_or(|command| Some(command) != plan.text("command")) {
            return Err(bad(format!(
                "Say which command you looked at: it is `{}`. Run `botkins providers install {}` to see it first.",
                js::string(plan.at("command")),
                js::string(plan.at("id"))
            )));
        }
        req.terminal.signins().install(plan.text("id").unwrap_or("")).await
    });
    api.add("providers.install.read", |req| async move {
        let after = js::to_number(req.arg(1));
        let after = if after.is_finite() && after >= 1.0 { after as u64 } else { 0 };
        req.terminal.signins().read(&js::string(req.arg(0)), after, req.cancel.clone()).await
    });
    api.add("providers.install.input", |req| async move {
        req.terminal.signins().input(&js::string(req.arg(0)), req.arg(1)).await?;
        Ok(Value::Null)
    });
    api.add("providers.install.cancel", |req| async move { req.terminal.signins().cancel(&js::string(req.arg(0))).await });
    // The update plan for one CLI-backed provider. Nothing runs. `options.channel` (Copilot runtime): stable or prerelease.
    api.add("providers.updatePlan", |req| async move {
        let options = req.options(1).clone();
        let channel = runtime_channel(&options)?;
        if req.arg(0).is_null() || req.arg(0) == &json!("all") {
            if channel.is_some() {
                return Err(bad("Choose a release channel for one provider, not --all."));
            }
            return req.handler("providerCliUpdatePlans", vec![]).await;
        }
        let found = provider(&req, req.arg(0)).await?;
        let mut args = vec![found.at("id").clone()];
        if let Some(channel) = channel {
            args.push(json!({"channel": channel}));
        }
        let plan = req.handler("providerCliUpdatePlan", args).await.map_err(|error| if error.code().is_some() { error } else { bad(error.message()) })?;
        Ok(json!({"all": false, "plans": [plan]}))
    });
    // Updates one CLI-backed provider for the copy in use, waiting for idle.
    api.add("providers.update", |req| async move {
        let options = req.options(1).clone();
        if !agreed(&options) {
            return Err(needs_yes("Updating a provider CLI", "botkins providers update"));
        }
        let channel = runtime_channel(&options)?;
        if channel.is_some() && req.arg(0) == &json!("all") {
            return Err(bad("Choose a release channel for one provider, not --all."));
        }
        if req.arg(0) == &json!("all") {
            return req.handler("updateProviderClis", vec![json!({"wait": true})]).await;
        }
        let found = provider(&req, req.arg(0)).await?;
        let mut how = Map::new();
        how.insert("wait".into(), json!(true));
        if let Some(channel) = channel {
            how.insert("channel".into(), json!(channel));
        }
        let mut result = json!({"ok": true}).as_object().cloned().unwrap_or_default();
        result.extend(req.handler("updateProviderCli", vec![found.at("id").clone(), Value::Object(how)]).await?.as_object().cloned().unwrap_or_default());
        Ok(json!({"all": false, "results": [Value::Object(result)]}))
    });
    // Takes a model service (OpenCode's) away: its key or sign-in is removed.
    api.add("providers.disconnectService", |req| async move {
        let found = provider(&req, req.arg(0)).await?;
        let wanted = text(req.arg(1), 200, "a model service's name or id")?;
        let services = req.handler("providerServices", vec![found.at("id").clone(), json!(wanted)]).await?;
        let list = services.as_array().cloned().unwrap_or_default();
        let service = pick_named(&list, &json!(wanted), "model service", &format!("botkins providers services {}", js::string(found.at("id"))))?.clone();
        let name = js::string(service.at("name"));
        if !truth(service.at("connected")) {
            return Err(coded("NOT_CONNECTED", format!("{name} is not connected.")));
        }
        if !agreed(req.arg(2)) {
            return Err(needs_yes(&format!("Disconnecting {name}, which removes its key or sign-in,"), "botkins providers disconnect"));
        }
        req.handler("disconnectProviderService", vec![found.at("id").clone(), service.at("id").clone()]).await?;
        Ok(json!({"provider": found.at("id"), "service": service.at("id"), "name": service.at("name")}))
    });
}

/// Redeems a banked rate-limit reset credit for a provider (ChatGPT / Codex). Needs `agreed: true`.
async fn reset_credit(req: Req) -> Result<Value> {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\u{0}-\u{1f}\u{7f}]").expect("a fixed pattern"));
    let wanted = if req.arg(0).is_null() { json!("codex") } else { req.arg(0).clone() };
    let found = provider(&req, &wanted).await?;
    if found.text("id") != Some("codex") {
        return Err(bad(format!("{} doesn't support banked resets.", js::string(found.at("name")))));
    }
    let options = req.arg(1);
    if !options.is_null() && !options.is_object() {
        return Err(bad("Invalid reset credit options."));
    }
    let given = |key: &str, max: usize, refusal: &str| -> Result<Option<String>> {
        let value = options.at(key);
        if value.is_null() {
            return Ok(None);
        }
        match value.as_str().map(js::trim).filter(|text| !text.is_empty() && js::len(text) <= max && !CONTROL.is_match(value.as_str().unwrap_or(""))) {
            Some(text) => Ok(Some(text.to_owned())),
            None => Err(bad(refusal)),
        }
    };
    let credit = given("creditId", 200, "Invalid reset credit ID.")?;
    let key = given("idempotencyKey", 128, "Invalid idempotency key.")?;
    if !agreed(options) {
        return Err(needs_yes(
            &format!("Using a banked reset for {}", js::string(found.at("name"))),
            &format!("botkins providers reset-credit {}", js::string(found.at("id"))),
        ));
    }
    let mut ask = Map::new();
    ask.insert("provider".into(), found.at("id").clone());
    if let Some(credit) = credit {
        ask.insert("creditId".into(), json!(credit));
    }
    if let Some(key) = key {
        ask.insert("idempotencyKey".into(), json!(key));
    }
    let result = req.handler("consumeProviderResetCredit", vec![Value::Object(ask)]).await?;
    Ok(view([
        ("provider", Some(found.at("id").clone())),
        ("name", Some(found.at("name").clone())),
        ("outcome", Some(result.at("outcome").clone())),
        ("usage", truth(result.at("usage")).then(|| usage_view(result.at("usage")))),
    ]))
}
