//! The owner's calls for Settings › Team › External agents (`external-agents-v1`): who may come in,
//! what each may do, their credentials and what happened. Follows `external-agents-ipc.mjs`.
//!
//! Every change runs as the owner. Nothing here reads or returns a stored secret or hash: a token
//! is shown once, when it is issued.

use std::{collections::HashMap, path::Path, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Args, Call, Caller, Registry, Workspace};
use bk_state::{Docs, State};
use parking_lot::Mutex;

use crate::{delivery::Delivery, policy::BOT_GRANTS, principals::Actor, transport::Listener, util};

const UI_PREFS_FILE: &str = "external-agents-ui.json";
const CLIENTS: [&str; 5] = ["cli", "mcp", "sdk", "a2a", "json"];
const PICKUPS: [&str; 3] = ["manual", "scheduled", "live"];

/// Where the running listener is held, for the calls that say how agents can reach this computer.
pub type Listening = Arc<Mutex<Option<Arc<Listener>>>>;

/// How an agent picks its requests up, as the person chose it. Only a setup the person's pickers can make is kept.
fn clean_setup(raw: &Value, fallback: Option<&Value>) -> Value {
    if !raw.is_object() {
        return fallback.cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    }
    let mut out = Map::new();
    let known = |key: &str, list: &[&str]| raw.text(key).filter(|value| list.contains(value)).map(str::to_owned);
    let kept = |key: &str| fallback.and_then(|fallback| fallback.text(key)).map(str::to_owned);
    if let Some(client) = known("client", &CLIENTS).or_else(|| kept("client")) {
        out.insert("client".into(), client.into());
    }
    if let Some(pickup) = known("pickup", &PICKUPS).or_else(|| kept("pickup")) {
        out.insert("pickup".into(), pickup.into());
    }
    let (client, pickup) = (out.get("client").and_then(Value::as_str).map(str::to_owned), out.get("pickup").and_then(Value::as_str).map(str::to_owned));
    if (pickup.as_deref() == Some("live") && client.as_deref() != Some("json"))
        || (pickup.as_deref() == Some("scheduled") && !matches!(client.as_deref(), Some("cli" | "sdk")))
    {
        out.insert("pickup".into(), "manual".into());
    }
    if out.get("pickup").and_then(Value::as_str) != Some("scheduled") {
        return Value::Object(out);
    }
    let interval = js::integer(raw.at("intervalMinutes")).filter(|minutes| (5..=60).contains(minutes));
    match interval {
        Some(minutes) => out.insert("intervalMinutes".into(), minutes.into()),
        None => out.insert("intervalMinutes".into(), fallback.and_then(|fallback| fallback.get("intervalMinutes")).cloned().unwrap_or_else(|| 10.into())),
    };
    Value::Object(out)
}

fn read_prefs(dir: &Path) -> Result<Value> {
    let empty = || json!({"invitations": {}, "principals": {}});
    let text = match std::fs::read_to_string(dir.join(UI_PREFS_FILE)) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(empty()),
        Err(error) => return Err(Error::system(error.to_string())),
    };
    let parsed: Value = serde_json::from_str(&text).map_err(|error| Error::system(error.to_string()))?;
    let section = |key: &str| parsed.get(key).filter(|value| value.is_object()).cloned().unwrap_or_else(|| json!({}));
    Ok(json!({"invitations": section("invitations"), "principals": section("principals")}))
}

fn write_prefs(dir: &Path, data: &Value) -> Result<()> {
    util::make_private_dir(dir).map_err(|error| Error::system(error.to_string()))?;
    util::write_atomic(&dir.join(UI_PREFS_FILE), format!("{}\n", js::stringify_indented(data, 2)).as_bytes()).map_err(|error| Error::system(error.to_string()))
}

fn selector_matches(selector: &Value, id: &str) -> bool {
    match selector.text("mode") {
        Some("all") => true,
        Some("selected") => selector.at("ids").as_array().is_some_and(|ids| ids.iter().any(|held| held.as_str() == Some(id))),
        Some("allExcept") => selector.at("ids").as_array().is_none_or(|ids| !ids.iter().any(|held| held.as_str() == Some(id))),
        _ => false,
    }
}

/// How many of these bots the policy lets the agent reach.
fn count_accessible_bots(policy: &Value, bot_ids: &[String]) -> usize {
    bot_ids
        .iter()
        .filter(|bot| {
            let denied = |key: &str| policy.at("deny").at("bots").at(key).as_array().cloned().unwrap_or_default();
            let deny: Vec<Value> = denied(bot).into_iter().chain(denied("*")).collect();
            if deny.iter().any(|grant| grant.as_str() == Some("*")) {
                return false;
            }
            BOT_GRANTS.iter().any(|grant| !deny.iter().any(|held| held.as_str() == Some(grant)) && selector_matches(policy.at("bots").at(grant), bot))
        })
        .count()
}

/// The owner's management of external agents.
pub struct Management {
    delivery: Arc<Delivery>,
    listener: Listening,
}

impl Management {
    pub fn new(delivery: Arc<Delivery>, listener: Listening) -> Arc<Self> {
        Arc::new(Self { delivery, listener })
    }

    fn principals(&self) -> Result<Arc<crate::principals::Principals>> {
        if !self.delivery.enabled() && self.delivery.principals().is_err() {
            return Err(Error::new("External agents are not available on this host."));
        }
        Ok(self.delivery.principals()?)
    }

    /// How agents reach this computer.
    fn listener_info(&self) -> Value {
        let listener = self.listener.lock().clone().filter(|listener| listener.active() && listener.port() > 0);
        let mut info = json!({"active": listener.is_some(), "stream": listener.is_some()});
        if let Some(listener) = &listener {
            info.put("port", listener.port());
        }
        for (key, value) in [("discoveryPath", "/.well-known/botkins-external"), ("enrollPath", "/v1/enroll"), ("inboxPath", "/v1/inbox"), ("mcpPath", "/mcp")]
        {
            info.put(key, value);
        }
        info
    }

    fn validate_setup(&self, change: &Value, previous: &Value) -> Result<Value> {
        if change.has("client") && !change.text("client").is_some_and(|client| CLIENTS.contains(&client)) {
            return Err(Error::new("Choose a supported client."));
        }
        let mut merged = previous.as_object().cloned().unwrap_or_default();
        for (key, value) in change.as_object().into_iter().flatten() {
            merged.insert(key.clone(), value.clone());
        }
        let setup = clean_setup(&Value::Object(merged), None);
        if change.has("pickup") && change.get("pickup") != setup.get("pickup") {
            return Err(Error::new("Choose a pickup mode supported by this client."));
        }
        if setup.text("pickup") == Some("live") && self.listener_info().at("stream") != &Value::Bool(true) {
            return Err(Error::new("Start the external listener before choosing live pickup."));
        }
        if change.has("intervalMinutes") && !same_number(change.at("intervalMinutes"), setup.at("intervalMinutes")) {
            return Err(Error::new("Choose scheduled pickup and a whole interval from 5 to 60 minutes."));
        }
        Ok(setup)
    }

    /// The bots, chats, projects, wiki pages, tasks and workflows an agent's access can name.
    async fn catalog(&self, ws: &Arc<Workspace>) -> Value {
        let wiki = {
            let call = Call {
                ws: ws.clone(),
                method: "wikiTree".into(),
                args: Args::default(),
                caller: Caller::local(),
                cancel: tokio_util::sync::CancellationToken::new(),
            };
            ws.call(call).await.unwrap_or(Value::Null)
        };
        let state = ws.read();
        catalog_of(&state, &wiki)
    }

    async fn overview(&self, ws: &Arc<Workspace>) -> Result<Value> {
        let store = self.principals()?;
        let resources = self.catalog(ws).await;
        let roles: Vec<Value> = store.list_roles()?.iter().map(|role| role.to_value()).collect();
        let role_names: HashMap<String, String> = roles.iter().map(|role| (js::string(role.at("id")), js::string(role.at("name")))).collect();
        let role_name = |id: &Value| role_names.get(&js::string(id)).cloned().unwrap_or_else(|| js::string(id));
        let invitations_raw = store.list_invitations()?;
        let principals_raw = store.list_principals()?;
        let prefs = read_prefs(ws.dir())?;
        let (webhooks, pending) = self.safe_webhooks_and_pending(ws)?;
        let listener = self.listener_info();
        let bot_ids: Vec<String> = resources.list("bots").iter().map(|bot| js::string(bot.at("id"))).collect();

        let mut setup_by_principal: HashMap<String, Value> = HashMap::new();
        for invitation in &invitations_raw {
            if let (Some(principal), Some(setup)) = (invitation.filled("principalId"), invitation.text("id").and_then(|id| prefs.at("invitations").get(id))) {
                setup_by_principal.insert(principal.to_owned(), setup.clone());
            }
        }
        let invitations: Vec<Value> = invitations_raw
            .iter()
            .map(|invitation| {
                let mut shown = invitation.clone();
                shown.put("roleName", role_name(invitation.at("roleId")));
                if let Some(setup) = invitation.text("id").and_then(|id| prefs.at("invitations").get(id)) {
                    shown.put("setup", clean_setup(setup, None));
                }
                shown
            })
            .collect();

        let live = self.listener.lock().clone();
        let mut principals = Vec::new();
        for record in &principals_raw {
            let id = js::string(record.at("id"));
            let effective = store.effective_policy(&id)?.to_value();
            let latest = store.audit_log(Some(&id), None, Some(1))?.into_iter().next();
            let own_webhooks = webhooks.iter().filter(|hook| hook.text("principalId") == Some(id.as_str())).count();
            let queued: Vec<Value> = pending
                .iter()
                .filter(|item| item.text("principalId") == Some(id.as_str()))
                .map(|item| {
                    let mut rest = item.clone();
                    rest.drop_field("principalId");
                    rest
                })
                .collect();
            let saved =
                clean_setup(prefs.at("principals").at(&id).or_when_null(setup_by_principal.get(&id)), Some(&json!({"client": "cli", "pickup": "manual"})));
            let connection = match (&live, listener.truthy("active")) {
                (Some(listener), true) => listener.stream_status(&id),
                _ => json!({"observed": "offline", "streams": 0}),
            };
            let mut delivery = connection.as_object().cloned().unwrap_or_default();
            delivery.insert("webhooks".into(), own_webhooks.into());
            delivery.insert("queued".into(), queued.len().into());
            delivery.insert("client".into(), saved.text("client").unwrap_or("cli").into());
            delivery.insert("pickup".into(), saved.text("pickup").unwrap_or("manual").into());
            if let Some(minutes) = saved.get("intervalMinutes").filter(|minutes| js::to_number(minutes) != 0.0) {
                delivery.insert("intervalMinutes".into(), minutes.clone());
            }
            let active = record.text("status") == Some("active");
            let mut shown = json!({
                "id": id, "profile": record.at("profile").clone(), "roleId": record.at("roleId"), "roleName": role_name(record.at("roleId")),
                "overrides": if record.at("overrides").is_null() { json!({}) } else { record.at("overrides").clone() },
                "effective": effective, "status": record.at("status"), "origin": record.at("origin"),
                "createdAt": record.at("createdAt"), "updatedAt": record.at("updatedAt"),
            });
            if record.truthy("revokedAt") {
                shown.put("revokedAt", record.at("revokedAt").clone());
            }
            let activity = latest.as_ref().and_then(|event| event.get("at")).cloned().or_else(|| record.get("updatedAt").cloned()).unwrap_or(Value::Null);
            shown.put("lastActivityAt", activity);
            let credentials =
                record.at("credentials").as_array().map_or(0, |list| list.iter().filter(|credential| credential.text("status") == Some("active")).count());
            shown.put("activeCredentials", credentials);
            shown.put("delivery", Value::Object(delivery));
            shown.put("queuedItems", Value::Array(queued));
            shown.put("botCount", if active { count_accessible_bots(&shown.at("effective").clone(), &bot_ids) } else { 0 });
            shown.put("latestEvent", latest.unwrap_or(Value::Null));
            principals.push(shown);
        }
        Ok(json!({"listener": listener, "roles": roles, "principals": principals, "invitations": invitations, "resources": resources}))
    }

    fn safe_webhooks_and_pending(&self, ws: &Arc<Workspace>) -> Result<(Vec<Value>, Vec<Value>)> {
        if !self.delivery.enabled() {
            return Ok((Vec::new(), Vec::new()));
        }
        let service = self.delivery.service()?;
        let webhooks = service
            .host
            .webhooks()
            .all()?
            .into_iter()
            .map(|row| json!({"subscriptionId": row.subscription_id, "principalId": row.principal_id, "botId": row.bot_id, "threadId": row.thread_id, "attempts": row.attempts, "hasPending": row.pending_id.is_some()}))
            .collect();
        let (bots, chats): (HashMap<String, String>, HashMap<String, String>) = {
            let state = ws.read();
            (
                state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect(),
                state
                    .chats()
                    .iter()
                    .map(|chat| (chat.id.clone(), chat.title.clone().filter(|title| !title.is_empty()).unwrap_or_else(|| "Chat".into())))
                    .collect(),
            )
        };
        let pending = service
            .host
            .open_requests()?
            .into_iter()
            .map(|mut item| {
                let bot = js::string(item.at("botId"));
                let chat = js::string(item.at("chatId"));
                item.put("botName", bots.get(&bot).cloned().unwrap_or(bot));
                item.put("chatTitle", chats.get(&chat).cloned().unwrap_or_else(|| "Chat".into()));
                item
            })
            .collect();
        Ok((webhooks, pending))
    }

    async fn detail(&self, ws: &Arc<Workspace>, principal_id: &str) -> Result<Value> {
        let store = self.principals()?;
        let missing = || Error::new(format!("There is no external agent {principal_id}."));
        let raw = store.principal(principal_id)?.ok_or_else(missing)?;
        let overview = self.overview(ws).await?;
        let principal = overview.list("principals").iter().find(|principal| principal.text("id") == Some(principal_id)).cloned().ok_or_else(missing)?;
        let (webhooks, _) = self.safe_webhooks_and_pending(ws)?;
        let webhooks: Vec<Value> = webhooks
            .into_iter()
            .filter(|hook| hook.text("principalId") == Some(principal_id))
            .map(|mut hook| {
                hook.drop_field("principalId");
                hook
            })
            .collect();
        let bots: HashMap<String, String> =
            overview.at("resources").list("bots").iter().map(|bot| (js::string(bot.at("id")), js::string(bot.at("name")))).collect();
        let ids: Vec<String> = overview.at("resources").list("bots").iter().map(|bot| js::string(bot.at("id"))).collect();
        let activity: Vec<Value> = self
            .delivery
            .service()?
            .host
            .activity(principal_id, &ids)?
            .iter()
            .map(|item| {
                let event = item.at("event");
                let actor = if event.at("sender").text("kind") == Some("external") {
                    principal.at("profile").at("name").clone()
                } else {
                    bots.get(&js::string(item.at("botId"))).map_or(Value::Null, |name| Value::from(name.as_str()))
                };
                let text = ws.scrub(event.at("message").text("text").unwrap_or_default());
                json!({
                    "eventId": event.at("eventId"), "threadId": event.at("threadId"), "type": event.at("type"), "at": event.at("at"), "actor": actor,
                    "text": js::head(&text, 500),
                    "attachments": event.at("message").list("attachments").iter().map(|file| ws.scrub(&js::string(file.at("name")))).collect::<Vec<_>>(),
                    "decision": item.truthy("open") && event.at("message").truthy("choices"),
                })
            })
            .collect();
        Ok(json!({
            "principal": principal, "activity": activity, "credentials": if raw.at("credentials").is_null() { json!([]) } else { raw.at("credentials").clone() },
            "audit": store.audit_log(Some(principal_id), None, Some(100))?, "webhooks": webhooks,
        }))
    }

    /// Tells the windows that something about external agents changed.
    fn notify(&self, ws: &Workspace) {
        ws.mark("externalAgents");
    }

    /// The 14 calls of `external-agents-v1`.
    pub fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.call("externalAgentsOverview", move |call| {
            let me = me.clone();
            async move { me.overview(&call.ws).await }
        });
        let me = self.clone();
        registry.call("externalAgentDetail", move |call| {
            let me = me.clone();
            async move { me.detail(&call.ws, &js::string(call.args.at(0))).await }
        });
        let me = self.clone();
        registry.call("externalAgentCreateInvitation", move |call| {
            let me = me.clone();
            async move { me.create_invitation(&call.ws, call.args.at(0)) }
        });
        let me = self.clone();
        registry.call("externalAgentRevokeInvitation", move |call| {
            let me = me.clone();
            async move {
                me.principals()?.revoke_invitation(&js::string(call.args.at(0)), &Actor::owner())?;
                me.notify(&call.ws);
                me.overview(&call.ws).await
            }
        });
        let me = self.clone();
        registry.call("externalAgentSetRole", move |call| {
            let me = me.clone();
            async move {
                let id = js::string(call.args.at(0));
                me.principals()?.set_principal_role(&id, &js::string(call.args.at(1)), &Actor::owner())?;
                me.notify(&call.ws);
                me.detail(&call.ws, &id).await
            }
        });
        let me = self.clone();
        registry.call("externalAgentSetOverrides", move |call| {
            let me = me.clone();
            async move {
                let id = js::string(call.args.at(0));
                let overrides = if call.args.at(1).is_null() { json!({}) } else { call.args.at(1).clone() };
                me.principals()?.set_principal_overrides(&id, &overrides, &Actor::owner())?;
                me.notify(&call.ws);
                me.detail(&call.ws, &id).await
            }
        });
        let me = self.clone();
        registry.call("externalAgentSetSetup", move |call| {
            let me = me.clone();
            async move {
                let id = js::string(call.args.at(0));
                me.set_setup(&call.ws, &id, call.args.at(1))?;
                me.notify(&call.ws);
                me.detail(&call.ws, &id).await
            }
        });
        let me = self.clone();
        registry.call("externalAgentRevoke", move |call| {
            let me = me.clone();
            async move {
                me.principals()?.revoke_principal(&js::string(call.args.at(0)), &Actor::owner())?;
                me.notify(&call.ws);
                me.overview(&call.ws).await
            }
        });
        let me = self.clone();
        registry.answer("externalAgentSaveRole", move |call| {
            let store = me.principals()?;
            let role = store.save_role(call.args.at(0), &Actor::owner())?;
            me.notify(&call.ws);
            Ok(json!({"role": role.to_value(), "roles": store.list_roles()?.iter().map(|role| role.to_value()).collect::<Vec<_>>()}))
        });
        let me = self.clone();
        registry.answer("externalAgentDeleteRole", move |call| {
            let store = me.principals()?;
            store.delete_role(&js::string(call.args.at(0)), &Actor::owner())?;
            me.notify(&call.ws);
            Ok(json!({"roles": store.list_roles()?.iter().map(|role| role.to_value()).collect::<Vec<_>>()}))
        });
        let me = self.clone();
        registry.answer("externalAgentIssueCredential", move |call| {
            let issued = me.principals()?.issue_credential(&js::string(call.args.at(0)), &Actor::owner())?;
            me.notify(&call.ws);
            Ok(issued.to_value())
        });
        let me = self.clone();
        registry.answer("externalAgentRotateCredential", move |call| {
            let issued = me.principals()?.rotate_credential(&js::string(call.args.at(0)), &Actor::owner())?;
            me.notify(&call.ws);
            Ok(issued.to_value())
        });
        let me = self.clone();
        registry.call("externalAgentRevokeCredential", move |call| {
            let me = me.clone();
            async move {
                let updated = me.principals()?.revoke_credential(&js::string(call.args.at(0)), &Actor::owner())?;
                me.notify(&call.ws);
                me.detail(&call.ws, &js::string(updated.at("id"))).await
            }
        });
        let me = self.clone();
        registry.answer("externalAgentAudit", move |call| {
            let options = call.args.at(0);
            let principal = options.filled("principalId");
            let whole = |key: &str| js::integer(options.at(key));
            Ok(Value::Array(me.principals()?.audit_log(principal, whole("before"), whole("limit"))?))
        });
    }

    fn create_invitation(&self, ws: &Arc<Workspace>, input: &Value) -> Result<Value> {
        let store = self.principals()?;
        let input = if input.is_object() { input.clone() } else { json!({}) };
        let setup = self.validate_setup(input.at("setup"), &json!({"client": "cli", "pickup": "scheduled", "intervalMinutes": 10}))?;
        let mut options = Map::new();
        for key in ["roleId", "overrides", "note", "ttlMs"] {
            if let Some(value) = input.get(key) {
                options.insert(key.into(), value.clone());
            }
        }
        let (invitation, code) = store.create_invitation(&Value::Object(options), &Actor::owner())?;
        let mut prefs = read_prefs(ws.dir())?;
        prefs.object_mut("invitations").insert(js::string(invitation.at("id")), setup.clone());
        write_prefs(ws.dir(), &prefs)?;
        let role_name = store
            .list_roles()?
            .iter()
            .find(|role| Some(role.id.as_str()) == invitation.text("roleId"))
            .map_or_else(|| js::string(invitation.at("roleId")), |role| role.name.clone());
        self.notify(ws);
        let mut shown = invitation;
        shown.put("roleName", role_name);
        shown.put("setup", setup.clone());
        Ok(json!({"invitation": shown, "code": code, "setup": setup}))
    }

    fn set_setup(&self, ws: &Arc<Workspace>, id: &str, setup: &Value) -> Result<()> {
        let store = self.principals()?;
        if store.principal(id)?.is_none() {
            return Err(Error::new(format!("There is no external agent {id}.")));
        }
        let mut prefs = read_prefs(ws.dir())?;
        let invitation = store.list_invitations()?.into_iter().find(|invitation| invitation.text("principalId") == Some(id));
        let previous = [
            prefs.at("principals").get(id),
            invitation.as_ref().and_then(|invitation| invitation.text("id")).and_then(|invitation| prefs.at("invitations").get(invitation)),
        ]
        .into_iter()
        .flatten()
        .find(|value| value.truthy_value())
        .cloned()
        .unwrap_or_else(|| json!({"client": "cli", "pickup": "manual"}));
        let next = self.validate_setup(setup, &previous)?;
        prefs.object_mut("principals").insert(id.to_owned(), next);
        write_prefs(ws.dir(), &prefs)
    }
}

/// Whether two values are the same number as JavaScript compares them, or equal otherwise.
fn same_number(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => a == b,
        _ => a == b,
    }
}

trait Fallback {
    fn or_when_null<'a>(&'a self, other: Option<&'a Value>) -> &'a Value;
    fn truthy_value(&self) -> bool;
}

impl Fallback for Value {
    /// This value, or `other` (or null) when this one is null: `a ?? b`.
    fn or_when_null<'a>(&'a self, other: Option<&'a Value>) -> &'a Value {
        if self.is_null() { other.unwrap_or(&Value::Null) } else { self }
    }

    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}

/// The records an agent's access can name, as the person's pickers show them.
fn catalog_of(state: &State, wiki: &Value) -> Value {
    let bots: Vec<Value> = state
        .bots()
        .iter()
        .map(|bot| {
            let mut shown = json!({"id": bot.id, "name": bot.name});
            if let Some(role) = bot.role.as_deref().filter(|role| !role.is_empty()) {
                shown.put("role", role);
            }
            shown
        })
        .collect();
    let mut chats: Vec<&bk_state::Chat> = state.chats().iter().collect();
    let stamp = |chat: &bk_state::Chat| chat.extra.number("updatedAt").or(chat.created_at.map(|at| at as f64)).unwrap_or(0.0);
    chats.sort_by(|a, b| stamp(b).partial_cmp(&stamp(a)).unwrap_or(std::cmp::Ordering::Equal));
    let chats: Vec<Value> = chats
        .into_iter()
        .take(200)
        .map(|chat| json!({"id": chat.id, "title": chat.title.clone().filter(|title| !title.is_empty()).unwrap_or_else(|| "Chat".into()), "botId": chat.bot_id, "shared": chat.bot_ids.as_ref().is_some_and(|ids| ids.len() > 1)}))
        .collect();
    let projects: Vec<Value> = state.docs(Docs::Projects).iter().map(|project| json!({"id": project.at("id"), "name": project.at("name")})).collect();
    let folders = wiki.list("folders").iter().map(|folder| json!({"path": format!("{}/", js::string(folder)), "title": format!("{}/", js::string(folder))}));
    let pages = wiki.list("pages").iter().map(|page| {
        let title = page.filled("title").unwrap_or_else(|| page.text("path").unwrap_or_default());
        json!({"path": page.at("path"), "title": title})
    });
    let wiki_rows: Vec<Value> = folders.chain(pages).take(300).collect();
    let tasks: Vec<Value> = state
        .docs(Docs::Tasks)
        .iter()
        .take(200)
        .map(|task| {
            let mut shown = json!({"id": task.at("id"), "title": task.at("title")});
            if let Some(status) = task.filled("status") {
                shown.put("status", status);
            }
            shown
        })
        .collect();
    let workflows: Vec<Value> = state.docs(Docs::Workflows).iter().map(|workflow| json!({"id": workflow.at("id"), "name": workflow.at("name")})).collect();
    json!({"bots": bots, "chats": chats, "projects": projects, "wiki": wiki_rows, "tasks": tasks, "workflows": workflows})
}
