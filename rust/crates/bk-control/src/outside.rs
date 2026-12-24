//! What reaches beyond this computer: `hosts.*` (`control-hosts.mjs`), `channels.*`
//! (`control-channels.mjs`), `node.*` (`control-node.mjs`) and `apps.*` (`control-apps.mjs`).

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_state::Docs;
use regex::Regex;

use crate::{
    api::{Api, Req, bad, coded, text, truth, view},
    lookup::bot,
    terminal::RemoteHosts,
};

/// Registers the calls of these areas.
pub fn add(api: &mut Api) {
    hosts(api);
    channels(api);
    node(api);
    apps(api);
}

// ── hosts ───────────────────────────────────────────────────────────────────────────────────────

fn unavailable() -> Error {
    coded("UNAVAILABLE", "Paired computers are not available on this host.")
}

fn remote_of(req: &Req) -> Result<Arc<dyn RemoteHosts>> {
    req.terminal.remote().ok_or_else(unavailable)
}

/// What a person typed to name something: `String(ref ?? "").trim()`.
fn typed_ref(req: &Req, place: usize) -> String {
    crate::api::typed(req.arg(place))
}

fn host_ref(remote: &dyn RemoteHosts, wanted: &str) -> Result<Value> {
    if wanted.is_empty() {
        return Err(bad("Give a computer's name or id. Run `botkins hosts list` to see them."));
    }
    let hosts = remote.list();
    if let Some(found) = hosts.iter().find(|host| host.text("id") == Some(wanted)) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = hosts.iter().filter(|host| host.text("name").unwrap_or("").to_lowercase() == lower).collect();
    match named.len() {
        1 => Ok(named[0].clone()),
        0 => Err(coded("NOT_FOUND", format!("No paired computer matches {}. Run `botkins hosts list` to see them.", js::quoted(wanted)))),
        _ => Err(coded("AMBIGUOUS", format!("More than one computer is called {}. Give its id from `botkins hosts list`.", js::quoted(wanted)))),
    }
}

fn hosts_status(req: &Req) -> Value {
    let name = req.terminal.link().status().text("name").filter(|name| !name.is_empty()).unwrap_or("This computer").to_owned();
    let Some(remote) = req.terminal.remote() else {
        return json!({"localName": name, "unified": false, "unifiedEnabled": false, "using": null, "hosts": []});
    };
    let hosts: Vec<Value> = remote
        .list()
        .into_iter()
        .map(|host| {
            let mut shown = host.as_object().cloned().unwrap_or_default();
            if let Some(live) = host.text("id").and_then(|id| remote.live_stats(id)) {
                shown.insert("bots".into(), live.at("bots").clone());
                shown.insert("requests".into(), live.at("requests").clone());
            }
            Value::Object(shown)
        })
        .collect();
    json!({"localName": name, "unified": remote.is_unified(), "unifiedEnabled": remote.unified_enabled(), "using": remote.in_use().unwrap_or(Value::Null), "hosts": hosts})
}

fn changed(req: &Req) {
    req.terminal.changed();
    req.counter.bump();
}

fn hosts(api: &mut Api) {
    api.now("hosts.status", |req| Ok(hosts_status(req)));
    api.now("hosts.unified", |req| {
        let remote = remote_of(req)?;
        let Some(enabled) = req.arg(0).as_bool() else { return Err(bad("Give true or false to turn unified view on or off.")) };
        remote.set_unified(enabled);
        changed(req);
        Ok(hosts_status(req))
    });
    api.now("hosts.include", |req| {
        let remote = remote_of(req)?;
        let Some(included) = req.arg(1).as_bool() else { return Err(bad("Give true or false to include or exclude a computer.")) };
        let host = host_ref(remote.as_ref(), &typed_ref(req, 0))?;
        remote.set_host_included(host.text("id").unwrap_or(""), included);
        changed(req);
        Ok(hosts_status(req))
    });
    // `local` renames this host, the name every device and the profile directory show; a paired computer takes the new name too.
    api.add("hosts.rename", |req| async move {
        static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\u{0}-\u{1f}\u{7f}]").expect("a fixed pattern"));
        let clean = typed_ref(&req, 1);
        if clean.is_empty() || js::len(&clean) > 60 || CONTROL.is_match(&clean) {
            return Err(bad("Give a name of up to 60 characters."));
        }
        let wanted = typed_ref(&req, 0);
        let mut synced = true;
        if wanted.is_empty() || wanted.to_lowercase() == "local" {
            req.terminal.link().rename_host(&clean)?;
        } else {
            let remote = remote_of(&req)?;
            let id = host_ref(remote.as_ref(), &wanted)?.text("id").unwrap_or("").to_owned();
            synced = remote.rename(&id, &clean).await?;
            if let Some(profile) = req.terminal.profile().filter(|profile| profile.token_set()) {
                tokio::spawn(async move {
                    let _ = profile.call("bindAll", &[]).await;
                });
            }
        }
        changed(&req);
        let mut status = hosts_status(&req).as_object().cloned().unwrap_or_default();
        status.insert("synced".into(), json!(synced));
        Ok(Value::Object(status))
    });
    api.now("hosts.focus", |req| {
        let remote = remote_of(req)?;
        let wanted = typed_ref(req, 0);
        if wanted.is_empty() || wanted.to_lowercase() == "local" {
            remote.use_host(None);
        } else {
            let host = host_ref(remote.as_ref(), &wanted)?;
            remote.use_host(host.text("id"));
        }
        changed(req);
        Ok(hosts_status(req))
    });
}

// ── channels ────────────────────────────────────────────────────────────────────────────────────

/// `cleanText(value, max)`: control characters taken out, trimmed, cut.
fn clean_text(value: &str, max: usize) -> String {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\u{0}-\u{1f}\u{7f}]").expect("a fixed pattern"));
    js::head(js::trim(&CONTROL.replace_all(value, "")), max).to_owned()
}

/// A connection by its id or its label in any case (`channels.find`).
fn connection(req: &Req, reference: &Value) -> Result<Value> {
    let shown = if req.args.0.is_empty() { "undefined".to_owned() } else { js::string(reference) };
    let clean = clean_text(&if reference.is_null() { String::new() } else { js::string(reference) }, 160);
    let found = if clean.is_empty() {
        None
    } else {
        let state = req.ws.read();
        let all = state.key("channels").as_array().cloned().unwrap_or_default();
        all.iter()
            .find(|conn| conn.text("id") == Some(clean.as_str()))
            .or_else(|| all.iter().find(|conn| conn.text("label").unwrap_or("").to_lowercase() == clean.to_lowercase()))
            .cloned()
    };
    found.ok_or_else(|| coded("NOT_FOUND", format!("No channel connection matching \"{shown}\".")))
}

/// `{ ...value }`.
fn spread(value: &Value) -> bk_base::Map {
    match value {
        Value::Object(fields) => fields.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect(),
        _ => bk_base::Map::new(),
    }
}

/// A channel's `bot` is a name; the app wants the bot's `botId`.
fn name_the_bot(req: &Req, next: &mut bk_base::Map) -> Result<()> {
    if truth(next.get("bot").unwrap_or(&Value::Null)) && !truth(next.get("botId").unwrap_or(&Value::Null)) {
        let named = next.get("bot").cloned().unwrap_or(Value::Null);
        let id = if truth(next.get("botHostId").unwrap_or(&Value::Null)) { named } else { bot(&req.ws, &named)?.at("id").clone() };
        next.insert("botId".into(), id);
        next.shift_remove("bot");
    }
    Ok(())
}

fn channels(api: &mut Api) {
    api.thin("channels.list", "channelsList", |_| Ok(vec![]));
    api.thin("channels.remoteBots", "channelRemoteBots", |_| Ok(vec![]));
    api.add("channels.add", |req| async move {
        let input = req.arg(0);
        if !(input.is_object() || input.is_array()) {
            return Err(bad("Provide channel configuration."));
        }
        let mut next = spread(input);
        name_the_bot(&req, &mut next)?;
        req.handler("channelAdd", vec![Value::Object(next)]).await
    });
    api.add("channels.update", |req| async move {
        let conn = connection(&req, req.arg(0))?;
        let mut next = spread(if req.arg(1).is_null() { &Value::Null } else { req.arg(1) });
        name_the_bot(&req, &mut next)?;
        req.handler("channelUpdate", vec![conn.at("id").clone(), Value::Object(next)]).await
    });
    api.add("channels.remove", |req| async move {
        let conn = connection(&req, req.arg(0))?;
        req.handler("channelRemove", vec![conn.at("id").clone()]).await
    });
    api.add("channels.bind", |req| async move {
        let conn = connection(&req, req.arg(0))?;
        let options = req.arg(2);
        let opts = if options.is_string() {
            Some(json!({"botHostId": options}))
        } else if options.is_object() || options.is_array() {
            Some(options.clone())
        } else {
            None
        };
        if let Some(opts) = opts.filter(|opts| truth(opts.at("botHostId"))) {
            return req.handler("channelBind", vec![conn.at("id").clone(), req.arg(1).clone(), opts]).await;
        }
        let found = bot(&req.ws, req.arg(1))?;
        req.handler("channelBind", vec![conn.at("id").clone(), found.at("id").clone()]).await
    });
    api.add("channels.policy", |req| async move {
        let conn = connection(&req, req.arg(0))?;
        req.handler("channelSetPolicy", vec![conn.at("id").clone(), req.object(1)]).await
    });
    for (name, handler) in [("channels.pause", "channelPause"), ("channels.resume", "channelResume"), ("channels.test", "channelTest")] {
        api.add(name, move |req| async move {
            let conn = connection(&req, req.arg(0))?;
            req.handler(handler, vec![conn.at("id").clone()]).await
        });
    }
    api.add("channels.pair.list", |req| async move { req.handler("channelPairList", vec![optional_connection(&req, 0).await?]).await });
    api.add("channels.pair.approve", |req| async move {
        let id = optional_connection(&req, 1).await?;
        req.handler("channelPairApprove", vec![req.arg(0).clone(), id]).await
    });
    api.add("channels.pair.deny", |req| async move {
        let id = optional_connection(&req, 1).await?;
        req.handler("channelPairDeny", vec![req.arg(0).clone(), id]).await
    });
    api.add("channels.destinations", |req| async move { req.handler("channelNotifyDestinations", vec![optional_connection(&req, 0).await?]).await });
    api.add("channels.logs", |req| async move {
        let id = optional_connection(&req, 0).await?;
        req.handler("channelLogs", vec![id, req.object(1)]).await
    });
}

/// The id of the connection a call names, or null when it names none (`ref ? resolve(ref).id : null`).
async fn optional_connection(req: &Req, place: usize) -> Result<Value> {
    if truth(req.arg(place)) { Ok(connection(req, req.arg(place))?.at("id").clone()) } else { Ok(Value::Null) }
}

// ── node ────────────────────────────────────────────────────────────────────────────────────────

fn resolve_project(req: &Req, reference: &Value, allow_missing: bool) -> Result<Value> {
    let wanted = text(reference, 200, "a project name or id")?;
    let projects = req.ws.read().docs(Docs::Projects).to_vec();
    if let Some(found) = projects.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = projects.iter().filter(|entry| js::string(entry.at("name")).to_lowercase() == lower && !entry.at("name").is_null()).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one project is called {wanted}. Use its id (see `botkins projects list`).")));
    }
    if let Some(found) = named.first() {
        return Ok((*found).clone());
    }
    if allow_missing && req.terminal.shared_projects().contains(&wanted) {
        return Ok(json!({"id": wanted, "name": wanted}));
    }
    Err(coded("NOT_FOUND", format!("There is no project called {wanted}. See `botkins projects list`.")))
}

/// An optional id: nothing when it isn't given, else text.
fn optional_text(value: &Value, max: usize, what: &str) -> Result<Option<String>> {
    if value.is_null() || value == &json!("") { Ok(None) } else { text(value, max, what).map(Some) }
}

/// The app's own status with one more field after it.
fn after(status: Value, key: &str, value: Value) -> Value {
    let mut answer = status.as_object().cloned().unwrap_or_default();
    answer.insert(key.to_owned(), value);
    Value::Object(answer)
}

fn node(api: &mut Api) {
    api.thin("node.status", "nodeStatus", |_| Ok(vec![]));
    api.now("node.approvals", |req| {
        let rows = req.ws.asks.views().into_iter().filter(|entry| entry.at("nodeJob") == &json!(true) || entry.at("nodeAsk").is_string());
        Ok(Value::Array(
            rows.map(|entry| {
                let given = |key: &str| entry.get(key).cloned();
                let when_set = |key: &str| truth(entry.at(key)).then(|| entry.at(key).clone());
                view([
                    ("id", given("id")),
                    ("kind", given("kind")),
                    ("title", given("title")),
                    ("label", when_set("label")),
                    ("preview", when_set("preview")),
                    ("detail", when_set("detail")),
                    ("chatId", given("chatId")),
                    ("botId", given("botId")),
                    ("nodeJob", Some(json!(true))),
                    ("dispatch", truth(entry.at("dispatch")).then(|| json!(true))),
                    ("review", truth(entry.at("review")).then(|| json!(true))),
                    ("operation", when_set("operation")),
                    ("resourceId", when_set("resourceId")),
                    ("resourceName", when_set("resourceName")),
                    ("sourceBotName", when_set("sourceBotName")),
                    ("sourceHostName", when_set("sourceHostName")),
                    ("targetHostName", when_set("targetHostName")),
                    ("time", given("time")),
                ])
            })
            .collect(),
        ))
    });
    api.thin("node.audit", "nodeAuditLog", |req| Ok(vec![req.arg(0).clone()]));
    api.thin("node.setup", "nodeSetup", |req| Ok(vec![json!({"name": text(req.arg(0), 80, "a name for this node host")?})]));
    api.thin("node.rename", "nodeRename", |req| Ok(vec![json!(text(req.arg(0), 80, "a name for this node host")?)]));
    api.thin("node.pause", "nodePause", |req| Ok(vec![json!(req.arg(0) == &json!(true))]));
    api.thin("node.wholeComputer", "nodeSetWholeComputer", |req| Ok(vec![json!(req.arg(0) == &json!(true))]));
    api.thin("node.execMode", "nodeSetExecMode", |req| Ok(vec![json!(text(req.arg(0), 32, "an exec policy mode (deny, allowlist, ask or full)")?)]));
    api.thin("node.allowlist.add", "nodeAddAllowlistRule", |req| {
        let pattern = text(req.arg(0), 240, "a command or executable path pattern")?;
        let bot_id = optional_text(req.arg(1), 160, "a source bot id or *")?.unwrap_or_else(|| "*".into());
        Ok(vec![json!({"pattern": pattern, "botId": bot_id})])
    });
    api.add("node.allowlist.remove", |req| async move {
        let id = optional_text(req.arg(0), 120, "an allowlist rule id")?;
        let status = req.handler("nodeRemoveAllowlistRule", vec![id.as_ref().map_or(Value::Null, |id| json!(id))]).await?;
        Ok(after(status, "removed", json!(id.unwrap_or_else(|| "all".into()))))
    });
    api.add("node.share", |req| async move {
        let share = req.arg(1) != &json!(false);
        let project = resolve_project(&req, req.arg(0), !share)?;
        let status = req.handler("nodeShareProject", vec![project.at("id").clone(), json!(share)]).await?;
        let mut answer = status.as_object().cloned().unwrap_or_default();
        answer.insert("project".into(), json!({"id": project.at("id"), "name": project.at("name"), "shared": share}));
        Ok(Value::Object(answer))
    });
    api.add("node.revoke", |req| async move {
        let id = optional_text(req.arg(0), 120, "a grant id")?;
        let status = req.handler("nodeRevokeGrant", vec![id.as_ref().map_or(Value::Null, |id| json!(id))]).await?;
        Ok(after(status, "revoked", json!(id.unwrap_or_else(|| "all".into()))))
    });
    api.thin("node.disconnect", "nodeDisconnect", |_| Ok(vec![]));
    api.thin("node.convert.inspect", "nodeConvertInspect", |_| Ok(vec![]));
    api.thin("node.convert.plan", "nodeConvertPlan", |req| Ok(vec![object_or_empty(req.arg(0))]));
    api.thin("node.convert.run", "nodeConvertRun", |req| Ok(vec![object_or_empty(req.arg(0))]));
    api.thin("node.convert.status", "nodeConvertStatus", |_| Ok(vec![]));
    api.thin("node.convert.undo", "nodeConvertUndo", |req| {
        Ok(vec![if truth(req.arg(0)) { json!({"snapshotId": text(req.arg(0), 160, "a snapshot id")?}) } else { json!({}) }])
    });
    api.thin("node.remote.status", "nodeRemoteStatus", |req| Ok(vec![json!(text(req.arg(0), 160, "a remote host id")?)]));
    api.thin("node.remote.control", "nodeRemoteControl", |req| {
        let host = text(req.arg(0), 160, "a remote host id")?;
        let action = text(req.arg(1), 32, "a remote control action")?;
        Ok(vec![json!(host), json!(action), object_or_empty(req.arg(2))])
    });
}

/// `value && typeof value === "object" ? value : {}`.
fn object_or_empty(value: &Value) -> Value {
    if value.is_object() || value.is_array() { value.clone() } else { json!({}) }
}

// ── apps ────────────────────────────────────────────────────────────────────────────────────────

const DEFAULT_LIMIT: f64 = 40.0;

async fn catalog(req: &Req) -> Result<Value> {
    req.handler("composio.catalog", vec![]).await
}

fn list_of<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.at(key).as_array().map_or(&[], Vec::as_slice)
}

/// An app by its slug or its name, from the list Composio publishes.
async fn app(req: &Req, reference: &Value) -> Result<Value> {
    static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9_]{1,64}$").expect("a fixed pattern"));
    let Some(given) = reference.as_str().map(js::trim).filter(|given| !given.is_empty()) else {
        return Err(bad("Give an app's name or slug (see `botkins apps list`)."));
    };
    let wanted = given.to_lowercase();
    let toolkits = catalog(req).await?;
    let kits = list_of(&toolkits, "toolkits");
    if let Some(found) = kits
        .iter()
        .find(|kit| kit.text("slug") == Some(wanted.as_str()))
        .or_else(|| kits.iter().find(|kit| js::string(kit.at("name")).to_lowercase() == wanted))
    {
        return Ok(found.clone());
    }
    if SLUG.is_match(&wanted) {
        return Ok(json!({"slug": wanted, "name": wanted, "noAuth": false}));
    }
    Err(coded("NOT_FOUND", format!("No app is called {given}. See `botkins apps list`.")))
}

fn name_of(toolkits: &[Value], slug: &str) -> Value {
    toolkits.iter().find(|kit| kit.text("slug") == Some(slug)).map_or_else(|| json!(slug), |kit| kit.at("name").clone())
}

/// The newest Connect card for an app in a chat: the chat and the card. One that its bot took back is no longer the chat's.
fn card_in(req: &Req, kit: &Value, chat_ref: &Value) -> Result<(String, Value)> {
    let Some(given) = chat_ref.as_str().map(js::trim).filter(|given| !given.is_empty()) else {
        return Err(bad("Give the chat's id (`botkins chat list` lists them)."));
    };
    let state = req.ws.read();
    if state.chat(given).is_none() {
        return Err(coded("NOT_FOUND", format!("There is no chat {given}. See `botkins chat list`.")));
    }
    for run in state.runs().iter().filter(|run| run.chat_id == given) {
        let connects = run.whole();
        let mine = |card: &&Value| card.at("toolkit") == kit.at("slug") && card.text("status") != Some("withdrawn");
        if let Some(card) = connects.list("connects").iter().rev().find(mine) {
            return Ok((given.to_owned(), card.clone()));
        }
    }
    Err(coded("NOT_FOUND", format!("That chat shows no card to connect {}.", js::string(kit.at("name")))))
}

/// A card's state for the command line: never its page unless `page` is given.
fn card_view(kit: &Value, chat: &str, state: &Value, page: Option<Value>) -> Value {
    view([
        ("slug", Some(kit.at("slug").clone())),
        ("name", Some(kit.at("name").clone())),
        ("chat", Some(json!(chat))),
        ("card", Some(state.at("card").clone())),
        ("status", Some(state.get("closed").unwrap_or(state.at("status")).clone())),
        ("note", truth(state.at("note")).then(|| state.at("note").clone())),
        ("page", page.filter(truth)),
    ])
}

fn apps(api: &mut Api) {
    api.add("apps.list", |req| async move {
        let options = req.object(0);
        let everything = catalog(&req).await?;
        let (categories, toolkits) = (list_of(&everything, "categories"), list_of(&everything, "toolkits"));
        let lowered = |key: &str| options.at(key).as_str().map(|given| js::trim(given).to_lowercase()).unwrap_or_default();
        let (query, category) = (lowered("query"), lowered("category"));
        if !category.is_empty() && !categories.iter().any(|entry| entry.text("id") == Some(category.as_str())) {
            let ids: Vec<String> = categories.iter().map(|entry| js::string(entry.at("id"))).collect();
            return Err(coded("NOT_FOUND", format!("There is no category {}. These are: {}.", js::string(options.at("category")), ids.join(", "))));
        }
        let limit = js::to_number(options.at("limit"));
        let limit = if limit.is_finite() && limit != 0.0 { limit } else { DEFAULT_LIMIT }.clamp(1.0, 2000.0) as usize;
        let base: Vec<&Value> = toolkits
            .iter()
            .filter(|kit| category.is_empty() || list_of(kit, "categories").iter().any(|each| each.as_str() == Some(category.as_str())))
            .collect();
        let found: Vec<&Value> = if query.is_empty() {
            base
        } else {
            let (mut starts, mut names, mut texts) = (Vec::new(), Vec::new(), Vec::new());
            for kit in base {
                let both = format!("{} {}", js::string(kit.at("name")), js::string(kit.at("slug"))).to_lowercase();
                match both.find(&query) {
                    Some(0) => starts.push(kit),
                    Some(_) => names.push(kit),
                    None if js::string(kit.at("description")).to_lowercase().contains(&query) => texts.push(kit),
                    None => {}
                }
            }
            starts.into_iter().chain(names).chain(texts).collect()
        };
        Ok(json!({"categories": categories, "apps": found.iter().take(limit).collect::<Vec<_>>(), "total": found.len()}))
    });
    api.add("apps.connected", |req| async move {
        // Asked together: whichever can't answer first says why, as with a person who never signed in.
        let (everything, slugs) = tokio::try_join!(catalog(&req), req.handler("composio.connected", vec![]))?;
        let Some(slugs) = slugs.as_array() else { return Ok(json!({"known": false, "apps": []})) };
        let accounts =
            if slugs.is_empty() { json!({}) } else { req.handler("composio.accounts", vec![json!(slugs.iter().take(50).collect::<Vec<_>>())]).await? };
        let toolkits = list_of(&everything, "toolkits");
        let apps: Vec<Value> = slugs
            .iter()
            .filter(|slug| {
                let own = accounts.at(&js::string(slug));
                !truth(own) || own.as_array().is_some_and(|list| list.iter().any(|account| account.text("status") == Some("active")))
            })
            .map(|slug| {
                let own = accounts.at(&js::string(slug));
                json!({"slug": slug, "name": name_of(toolkits, &js::string(slug)), "accounts": if own.is_null() { json!([]) } else { own.clone() }})
            })
            .collect();
        Ok(json!({"known": true, "apps": apps}))
    });
    api.add("apps.accounts", |req| async move {
        let refs: Vec<Value> = match req.arg(0) {
            Value::Array(items) => items.clone(),
            _ if req.has(0) => vec![req.arg(0).clone()],
            _ => Vec::new(),
        };
        if refs.is_empty() {
            return Err(bad("Give one app or more."));
        }
        if refs.len() > 50 {
            return Err(bad("Ask about 50 apps at most."));
        }
        let mut kits = Vec::new();
        for reference in &refs {
            kits.push(app(&req, reference).await?);
        }
        let accounts = req.handler("composio.accounts", vec![json!(kits.iter().map(|kit| kit.at("slug")).collect::<Vec<_>>())]).await?;
        let mut answer = bk_base::Map::new();
        for kit in &kits {
            let own = accounts.at(&js::string(kit.at("slug")));
            answer.insert(js::string(kit.at("slug")), json!({"name": kit.at("name"), "accounts": if own.is_null() { json!([]) } else { own.clone() }}));
        }
        Ok(Value::Object(answer))
    });
    api.add("apps.connect", |req| async move {
        let kit = app(&req, req.arg(0)).await?;
        let options = req.object(1);
        if options.has("chat") {
            let (chat, card) = card_in(&req, &kit, options.at("chat"))?;
            let state = req.handler("composio.cardOpen", vec![json!(chat), card.at("id").clone()]).await?;
            return Ok(card_view(&kit, &chat, &state, Some(state.at("url").clone())));
        }
        if truth(kit.at("noAuth")) {
            return Err(coded("NOT_NEEDED", format!("{} needs no sign-in: it is ready.", js::string(kit.at("name")))));
        }
        let started = req.handler("composio.connect", vec![kit.at("slug").clone()]).await?;
        Ok(view([
            ("slug", Some(kit.at("slug").clone())),
            ("name", Some(kit.at("name").clone())),
            ("page", started.get("redirectUrl").cloned()),
            ("pendingId", truth(started.at("pendingId")).then(|| started.at("pendingId").clone())),
            ("accounts", started.get("accounts").cloned()),
        ]))
    });
    api.add("apps.card", |req| async move {
        let kit = app(&req, req.arg(0)).await?;
        let (chat, card) = card_in(&req, &kit, req.arg(1))?;
        let state = req.handler("composio.cardCheck", vec![json!(chat), card.at("id").clone()]).await?;
        Ok(card_view(&kit, &chat, &state, None))
    });
    api.add("apps.dismiss", |req| async move {
        let kit = app(&req, req.arg(0)).await?;
        let (chat, card) = card_in(&req, &kit, req.arg(1))?;
        let state = req.handler("composio.cardDismiss", vec![json!(chat), card.at("id").clone()]).await?;
        Ok(card_view(&kit, &chat, &state, None))
    });
    api.add("apps.remove", |req| async move {
        let kit = app(&req, req.arg(0)).await?;
        let Some(account) = req.arg(1).as_str().map(js::trim).filter(|given| !given.is_empty()) else {
            return Err(bad(format!("Give the account's id (`botkins apps accounts {}` lists them).", js::string(kit.at("slug")))));
        };
        req.handler("composio.removeAccount", vec![kit.at("slug").clone(), json!(account)]).await?;
        Ok(json!({"slug": kit.at("slug"), "name": kit.at("name"), "removed": account}))
    });
}
