//! Model providers and models (`providers.*` and `models.*` of `control.mjs`).

use bk_base::{Json, Result, Value, js, json};

use crate::{
    api::{Api, Req, bad, coded, truth, typed, view, when_set},
    lookup::{bot, selection},
};

const NEEDS_YES_TO: &str = "That needs a yes. Show that to the person, and give `{ \"agreed\": true }` as the last argument";

fn effort_of(req: &Req, index: usize) -> Option<Value> {
    let effort = req.arg(index);
    truth(effort).then(|| json!(js::string(effort)))
}

/// A model and its thinking level: `{ ...selection, reasoningEffort? }`.
async fn chosen(req: &Req, reference: &Value, effort: Option<Value>, options: Option<Value>) -> Result<Value> {
    let mut model = selection(req, reference, options).await?;
    if let (Some(effort), Some(map)) = (effort, model.as_object_mut()) {
        map.insert("reasoningEffort".into(), effort);
    }
    Ok(model)
}

fn setting(req: &Req, key: &str) -> Value {
    req.ws.read().settings().get(key).cloned().unwrap_or(Value::Null)
}

fn is_clear(reference: &Value) -> bool {
    reference.is_null() || reference == &json!("")
}

/// The calls that set one default model and answer what the setting is now. `scope` is the
/// workspace's name for it, `key` the field of the settings that holds it.
fn default_model(api: &mut Api, name: &'static str, scope: &'static str, key: &'static str, computer: bool) {
    api.add(name, move |req| async move {
        let reference = req.arg(0);
        if is_clear(reference) && req.has(0) {
            req.handler("setModel", vec![json!(scope), Value::Null, Value::Null]).await?;
        } else if req.has(0) && !reference.is_null() {
            let options = computer.then(|| json!({"computerUse": true}));
            let model = chosen(&req, reference, effort_of(&req, 1), options).await?;
            req.handler("setModel", vec![json!(scope), Value::Null, model]).await?;
        }
        Ok(setting(&req, key))
    });
}

async fn router(req: Req) -> Result<Value> {
    let patch = req.arg(0);
    if patch.is_null() {
        return req.handler("routerStatus", vec![]).await;
    }
    let Some(patch) = patch.as_object() else { return Err(bad("Give the Router change as an object.")) };
    let current = setting(&req, "router");
    let mut pool: Vec<Value> = current.at("pool").as_array().cloned().unwrap_or_default();
    let key = |entry: &Value| format!("{}/{}", js::string(entry.at("provider")), js::string(entry.at("model")));
    let list = |name: &str| patch.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
    for reference in list("add") {
        let found = selection(&req, &reference, None).await?;
        if found.text("provider") == Some("botkins-router") {
            return Err(bad("Botkins Router can't be in its own pool."));
        }
        if !pool.iter().any(|entry| key(entry) == key(&found)) {
            pool.push(view([
                ("provider", Some(found.at("provider").clone())),
                ("model", Some(found.at("model").clone())),
                ("source", when_set(found.at("source"))),
            ]));
        }
    }
    for reference in list("remove") {
        let before = pool.len();
        let wanted = js::string(&reference);
        pool.retain(|entry| key(entry) != wanted && entry.text("model") != Some(wanted.as_str()));
        if pool.len() == before {
            return Err(coded("NOT_FOUND", format!("{wanted} isn't in the Router pool.")));
        }
    }
    let position = |pool: &[Value], wanted: &str| pool.iter().position(|entry| key(entry) == wanted || entry.text("model") == Some(wanted));
    if let Some(tiers) = patch.get("tier").and_then(Value::as_object) {
        for (reference, tier) in tiers {
            let Some(at) = position(&pool, reference) else {
                return Err(coded("NOT_FOUND", format!("{reference} isn't in the Router pool. Add it with --add first.")));
            };
            if let Some(entry) = pool[at].as_object_mut() {
                entry.insert("tier".into(), json!(js::string(tier)));
                entry.shift_remove("roles");
            }
        }
    }
    if let Some(roles) = patch.get("roles").and_then(Value::as_object) {
        for (reference, given) in roles {
            let Some(at) = position(&pool, reference) else {
                return Err(coded("NOT_FOUND", format!("{reference} isn't in the Router pool. Add it with --add first.")));
            };
            let Some(list) = given.as_array().filter(|list| !list.is_empty()) else { return Err(bad(format!("Give {reference} at least one role."))) };
            let list: Vec<Value> = list.iter().map(|role| json!(js::string(role))).collect();
            if let Some(entry) = pool[at].as_object_mut() {
                entry.insert("tier".into(), list[0].clone());
                entry.insert("roles".into(), Value::Array(list));
            }
        }
    }
    let mut change = bk_base::Map::new();
    if ["add", "remove", "tier", "roles"].iter().any(|name| truth(patch.get(*name).unwrap_or(&Value::Null))) {
        change.insert("pool".into(), Value::Array(pool));
    }
    for name in ["enabled", "preferPlan"] {
        if let Some(value) = patch.get(name) {
            change.insert(name.into(), json!(value == &json!(true)));
        }
    }
    req.handler("setRouter", vec![Value::Object(change)]).await.map_err(|error| if error.code().is_none() { bad(error.message()) } else { error })
}

async fn models(req: Req) -> Result<Value> {
    let options = req.options(0);
    let refresh = options.yes("refresh");
    let computer = options.yes("computerUse");
    let provider = options.text("provider").map(js::trim).filter(|provider| !provider.is_empty()).map(str::to_owned);
    if options.has("provider") && provider.is_none() {
        return Err(bad("Choose a valid model provider."));
    }
    let mut ask = bk_base::Map::new();
    if refresh {
        ask.insert("refresh".into(), json!(true));
    }
    if let Some(provider) = &provider {
        ask.insert("provider".into(), json!(provider));
    }
    if computer {
        ask.insert("computerUse".into(), json!(true));
    }
    let asked = if refresh || provider.is_some() || computer { vec![Value::Object(ask)] } else { vec![] };
    let list = match req.handler("models", asked).await {
        Ok(list) => list,
        Err(error) if provider.as_ref().is_some_and(|_| error.message().to_lowercase().contains("unknown model provider")) => {
            return Err(bad(format!("Unknown model provider: {}.", provider.unwrap_or_default())));
        }
        Err(error) => return Err(error),
    };
    let rows = list.as_array().cloned().unwrap_or_default();
    Ok(Value::Array(
        rows.iter()
            .filter(|model| provider.as_deref().is_none_or(|wanted| model.text("provider") == Some(wanted)))
            .map(|model| {
                view([
                    ("ref", Some(json!(format!("{}/{}", js::string(model.at("provider")), js::string(model.at("id")))))),
                    ("name", Some(model.at("name").clone())),
                    ("provider", Some(model.at("provider").clone())),
                    ("providerName", Some(model.at("providerName").clone())),
                    ("group", when_set(model.at("group"))),
                    ("available", Some(json!(!model.no("available")))),
                    ("supplemental", when_set(model.at("supplemental")).map(|_| json!(true))),
                    ("access", when_set(model.at("supplemental")).map(|_| json!("unverified"))),
                    ("computerDuplex", computer.then(|| json!(truth(model.at("computerDuplex"))))),
                    ("computerProbe", computer.then(|| json!(truth(model.at("computerProbe"))))),
                    ("vision", computer.then(|| model.at("vision").clone())),
                    ("recommended", when_set(model.at("recommended")).map(|_| json!(true))),
                    (
                        "fastModes",
                        when_set(model.at("fastModes"))
                            .map(|modes| Value::Array(modes.as_object().map(|modes| modes.keys().map(|mode| json!(mode)).collect()).unwrap_or_default())),
                    ),
                    ("efforts", Some(if model.at("efforts").is_null() { json!([]) } else { model.at("efforts").clone() })),
                ])
            })
            .collect(),
    ))
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("providers.list", |req| async move {
        let statuses = req.handler("providers", vec![json!(req.arg(0) == &json!(true))]).await?;
        let signins = req.terminal.signins();
        Ok(Value::Array(
            statuses
                .as_array()
                .into_iter()
                .flatten()
                .map(|entry| {
                    let keyed = entry.at("keyed");
                    view([
                        ("id", Some(entry.at("id").clone())),
                        ("name", Some(entry.at("name").clone())),
                        ("enabled", Some(entry.at("enabled").clone())),
                        ("installed", Some(json!(!entry.no("installed")))),
                        ("connected", Some(json!(entry.yes("connected")))),
                        ("account", when_set(entry.at("account"))),
                        ("plan", when_set(entry.at("plan"))),
                        ("version", when_set(entry.at("version"))),
                        ("message", when_set(entry.at("message"))),
                        ("error", when_set(entry.at("error"))),
                        ("install", when_set(entry.at("install"))),
                        ("cliUpdate", when_set(entry.at("cliUpdate"))),
                        ("default", when_set(entry.at("default")).map(|_| json!(true))),
                        ("token", signins.has_token(entry.text("id").unwrap_or("")).then(|| json!("kept by Botkins"))),
                        (
                            "keyed",
                            when_set(keyed).map(|keyed| {
                                view([
                                    ("hasKey", Some(keyed.at("hasKey").clone())),
                                    ("keyOptional", Some(keyed.at("keyOptional").clone())),
                                    ("fields", Some(keyed.at("fields").clone())),
                                    ("config", Some(keyed.at("config").clone())),
                                    ("needs", Some(keyed.at("needs").clone())),
                                    ("keyUrl", when_set(keyed.at("keyUrl"))),
                                ])
                            }),
                        ),
                    ])
                })
                .collect(),
        ))
    });
    api.add("providers.set", providers_set);
    api.add("providers.enable", |req| async move {
        req.handler("setProviderEnabled", vec![json!(js::string(req.arg(0))), json!(req.arg(1) == &json!(true))]).await?;
        Ok(Value::Null)
    });
    api.add("providers.services", |req| async move {
        let query = req.arg(1).as_str().map(|query| js::head(query, 100).to_owned()).unwrap_or_default();
        req.handler("providerServices", vec![json!(js::string(req.arg(0))), json!(query)]).await
    });
    api.add("providers.login", providers_login);
    api.add("providers.login.read", |req| async move {
        let after = crate::control::count(req.arg(1));
        req.handler("providerSignInRead", vec![json!(js::string(req.arg(0))), json!(after)]).await
    });
    api.add("providers.login.input", |req| async move {
        req.handler("providerSignInInput", vec![json!(js::string(req.arg(0))), req.arg(1).clone()]).await?;
        Ok(Value::Null)
    });
    api.add("providers.login.cancel", |req| async move { req.handler("providerSignInCancel", vec![json!(js::string(req.arg(0)))]).await });
    api.add("providers.logout", |req| async move {
        let id = js::string(req.arg(0));
        if !req.agreed(1) {
            return Err(coded(
                "NEEDS_YES",
                format!(
                    "Signing {id} out removes the token that Botkins keeps for it and the provider's own sign-in, and neither can be got back. That needs a yes. Show that to the person, and give `{{ \"agreed\": true }}` as the last argument (on the command line, `botkins providers logout {id} --yes`)."
                ),
            ));
        }
        req.handler("signOut", vec![json!(id)]).await
    });
    api.add("models", models);
    api.add("models.speed", |req| async move {
        let (scope, reference, speed) = (req.arg(0), req.arg(1), req.arg(2));
        let scopes = ["chat", "bot", "global"];
        let speeds = ["inherit", "off", "fast", "ultrafast"];
        if !scope.as_str().is_some_and(|scope| scopes.contains(&scope))
            || !speed.as_str().is_some_and(|speed| speeds.contains(&speed))
            || (scope == "global" && speed == "inherit")
        {
            return Err(bad("Choose a valid scope and fast mode."));
        }
        let id = if scope == "bot" { bot(&req.ws, reference)?.at("id").clone() } else { reference.clone() };
        let setting = if speed == "inherit" { Value::Null } else { speed.clone() };
        req.handler("setModel", vec![scope.clone(), id.clone(), Value::Null, setting]).await?;
        Ok(json!({"scope": scope, "id": id, "speed": speed}))
    });
    api.add("models.default", |req| async move {
        if req.has(0) && !req.arg(0).is_null() {
            let model = chosen(&req, req.arg(0), effort_of(&req, 1), None).await?;
            req.handler("setModel", vec![json!("global"), Value::Null, model]).await?;
        }
        Ok(setting(&req, "model"))
    });
    api.add("models.chat", |req| async move {
        let id = js::string(req.arg(0));
        let chat = crate::lookup::chat_head(&req.ws, &id)?;
        let model = if req.arg(1) == &json!("inherit") { Value::Null } else { chosen(&req, req.arg(1), effort_of(&req, 2), None).await? };
        req.handler("setModel", vec![json!("chat"), chat.at("id").clone(), model]).await?;
        // A Botkins Router choice is shown as itself, not the pool model it runs on now.
        let (chat, bot_model, global) = {
            let state = req.ws.read();
            let chat = state.chat(&id).map(|chat| Value::Object(bk_state::Doc::to_map(chat))).unwrap_or(Value::Null);
            let bot_model = state.bot(chat.text("botId").unwrap_or("")).map(|bot| bot.field("model")).unwrap_or(Value::Null);
            (chat, bot_model, state.settings().get("model").cloned().unwrap_or(Value::Null))
        };
        let own = chat.at("model");
        // The router's own model is a model like any other: a chat that has one keeps it.
        Ok(if truth(own) {
            own.clone()
        } else if truth(&bot_model) {
            bot_model
        } else {
            global
        })
    });
    default_model(api, "models.routines", "routines", "routineModel", false);
    default_model(api, "models.subagents", "subagents", "subagentModel", false);
    default_model(api, "models.computerUse", "computerUse", "computerUseModel", true);
    default_model(api, "models.avatar", "avatar", "avatarModel", false);
    default_model(api, "models.compaction", "compaction", "compactionModel", false);
    default_model(api, "models.upkeep", "upkeep", "upkeepModel", false);
    api.add("models.decision", |req| async move {
        let reference = req.arg(0);
        if req.has(0) && is_clear(reference) {
            req.handler("setModel", vec![json!("decision"), Value::Null, Value::Null]).await?;
        } else if req.has(0) && !reference.is_null() {
            let said = js::string(reference);
            let at = said
                .find('/')
                .filter(|at| *at >= 1)
                .ok_or_else(|| bad("Name the decision model as provider/model, like openrouter/microsoft/microsoft-decision-1.1."))?;
            req.handler("setModel", vec![json!("decision"), Value::Null, json!({"provider": &said[..at], "model": &said[at + 1..]})]).await?;
        }
        if !req.arg(1).is_null() {
            req.handler("setPreferences", vec![json!({"decisionSensitivity": js::string(req.arg(1))})]).await?;
        }
        let model = setting(&req, "decisionModel");
        let sensitivity = setting(&req, "decisionSensitivity");
        Ok(json!({"model": model, "sensitivity": if sensitivity.is_null() { json!("conservative") } else { sensitivity }}))
    });
    api.add("models.decisions", |req| async move { req.handler("decisionModels", vec![]).await });
    api.add("models.backup", |req| async move {
        let owner = if truth(req.arg(2)) { Some(bot(&req.ws, req.arg(2))?) } else { None };
        let (scope, id) = match &owner {
            Some(owner) => ("botBackup", owner.at("id").clone()),
            None => ("backup", Value::Null),
        };
        let reference = req.arg(0);
        if req.has(0) && is_clear(reference) {
            req.handler("setModel", vec![json!(scope), id, Value::Null]).await?;
        } else if req.has(0) && !reference.is_null() {
            let model = chosen(&req, reference, effort_of(&req, 1), None).await?;
            req.handler("setModel", vec![json!(scope), id, model]).await?;
        }
        Ok(match &owner {
            Some(owner) => req.ws.read().bot(owner.text("id").unwrap_or("")).map(|bot| bot.field("backupModel")).unwrap_or(Value::Null),
            None => setting(&req, "backupModel"),
        })
    });
    api.add("models.router", router);
    api.add("models.holds", |req| async move { req.handler("modelHolds", vec![]).await });
    api.add("models.holds.clear", |req| async move { req.handler("clearModelHold", vec![req.arg(0).clone()]).await });
}

async fn providers_set(req: Req) -> Result<Value> {
    let id = js::string(req.arg(0));
    let statuses = req.handler("providers", vec![]).await?;
    let status = statuses.as_array().into_iter().flatten().find(|entry| entry.text("id") == Some(id.as_str())).cloned();
    let Some(status) = status else { return Err(bad(format!("Unknown model provider: {id}."))) };
    let name = js::string(status.at("name"));
    if !truth(status.at("keyed")) {
        return Err(bad(format!("{name} has no settings.")));
    }
    let patch = req.options(1);
    if !patch.is_object() {
        return Err(bad("Give the settings as an object."));
    }
    let before = status.at("keyed").at("config").clone();
    let mut next = before.as_object().cloned().unwrap_or_default();
    let mut clear_models = false;
    for (key, value) in patch.as_object().into_iter().flatten() {
        if key == "clearModels" {
            clear_models = value == &json!(true);
        } else {
            next.insert(key.clone(), value.clone());
        }
    }
    if clear_models {
        next.insert("models".into(), json!([]));
    }
    let next = Value::Object(next);
    let address =
        |config: &Value| config.get("endpoint").filter(|value| !value.is_null()).or_else(|| config.get("baseUrl")).filter(|value| truth(value)).map(js::string);
    let (to, was) = (address(&next), address(&before));
    if let Some(to) = to
        && Some(&to) != was.as_ref()
        && req.terminal.signins().has_token(&id)
        && !req.agreed(2)
    {
        let host = url::Url::parse(&to).ok().and_then(|url| {
            url.host_str().map(|host| match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_owned(),
            })
        });
        return Err(coded(
            "NEEDS_YES",
            format!(
                "The key that Botkins keeps for {name} is sent to the address that is set, and this changes it to {}. {NEEDS_YES_TO} (on the command line, `botkins providers set {id} … --yes`).",
                host.unwrap_or(to)
            ),
        ));
    }
    let status = req
        .handler("providerConfigure", vec![json!(id), next])
        .await
        .map_err(|error| if error.code() == Some("BAD_CONFIG") { bad(error.message()) } else { error })?;
    let keyed = status.at("keyed");
    Ok(json!({
        "id": id,
        "name": name,
        "enabled": status.at("enabled"),
        "connected": status.yes("connected"),
        "hasKey": keyed.yes("hasKey"),
        "needs": if keyed.at("needs").is_null() { Value::Null } else { keyed.at("needs").clone() },
        "config": if keyed.at("config").is_null() { json!({}) } else { keyed.at("config").clone() },
    }))
}

async fn providers_login(req: Req) -> Result<Value> {
    let id = js::string(req.arg(0));
    let options = req.options(1);
    if let Some(token) = options.get("token").filter(|token| token.is_string()) {
        if req.terminal.signins().has_token(&id) && !req.agreed(2) {
            return Err(coded(
                "NEEDS_YES",
                format!(
                    "A new token for {id} replaces the token that Botkins keeps for it, and the old token is lost. {NEEDS_YES_TO} (on the command line, `botkins providers login {id} --token --yes`)."
                ),
            ));
        }
        let service = options.get("service").filter(|service| truth(service)).cloned().unwrap_or(Value::Null);
        return req.handler("providerUseToken", vec![json!(id), token.clone(), json!({"service": service})]).await;
    }
    // A provider that answers on a key has no sign-in to run: the caller gives the key, as a token.
    let statuses = req.handler("providers", vec![]).await?;
    if let Some(status) = statuses.as_array().into_iter().flatten().find(|entry| entry.text("id") == Some(id.as_str()))
        && truth(status.at("keyed"))
    {
        return Err(coded("NEEDS_KEY", format!("{} takes a key, not a sign-in page. Give it as a token.", typed(status.at("name")))));
    }
    req.handler("providerSignInStart", vec![json!(id), json!({"service": options.at("service"), "method": options.at("method")})]).await
}
