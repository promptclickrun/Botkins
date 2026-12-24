//! The person's MCP servers: who has which, their sign-ins and the vault entries behind them.
//!
//! Follows the MCP-server parts of `desktop/desktop/integrations.mjs` (`publicServers`, `credentials`,
//! `saveServer`, the sign-in methods, `mcpAuth`, `removeServer`, `importServers`, `serversOf`, `serversFor`,
//! `setBotIntegrations`). The servers are `state.mcpServers`, as JSON; a secret in one is a reference to the vault.

use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, OnceLock},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::Workspace;
use bk_plugins::install_bots::{assign_install, forget_install, install_bots};
use bk_state::State;
use bk_tools::background::{normalize_background_sync, normalize_record_types};
use regex::Regex;
use std::sync::LazyLock;

use crate::{
    credentials::{Credentials, is_ref},
    hooks::Hooks,
    oauth::{self, McpOAuth, Target},
    servers::{MAX_SERVERS, MCP_EXPOSURES, missing, parse_servers, server_field},
};

static UUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f-]{36}$").expect("a fixed pattern"));
static APP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,47}$").expect("a fixed pattern"));
/// How secrets were kept before the vault, when the keychain encrypted them.
const SEALED: &str = "enc:v1:";

/// Opens what the keychain encrypted, when this run can.
pub type Unseal = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// What an [`Integrations`] tells the rest of the host about.
pub trait Linked: Send + Sync {
    /// Menus are built per session, and a warm session keeps the old servers: they are made again.
    fn changed(&self) {}
    /// Open sessions reconnect to their servers: a sign-in changed.
    fn release_sessions(&self) {}
    /// A server was removed (or its account changed hands): its tool list and state go.
    fn forget(&self, _server: &Value) {}
}

/// How a sign-in is told to go (a terminal host's or a phone's).
#[derive(Clone, Default)]
pub struct SignInOptions {
    pub open: Option<oauth::Opener>,
    pub patience: Option<std::time::Duration>,
    pub finished: Option<Arc<dyn Fn(oauth::Finished) + Send + Sync>>,
    pub followed: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub redirect: Option<String>,
    pub answer_redirect: Option<String>,
}

/// The person's servers.
pub struct Integrations {
    ws: Arc<Workspace>,
    credentials: Arc<dyn Credentials>,
    hooks: Arc<dyn Hooks>,
    /// The sign-ins.
    pub oauth: Arc<McpOAuth>,
    linked: OnceLock<Arc<dyn Linked>>,
    unseal: OnceLock<Unseal>,
}

fn text_of(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

impl Integrations {
    pub fn new(ws: Arc<Workspace>, credentials: Arc<dyn Credentials>, hooks: Arc<dyn Hooks>, oauth: Arc<McpOAuth>) -> Arc<Self> {
        Arc::new(Self { ws, credentials, hooks, oauth, linked: OnceLock::new(), unseal: OnceLock::new() })
    }

    /// Says who to tell of changes. Once.
    pub fn link(&self, linked: Arc<dyn Linked>) {
        let _ = self.linked.set(linked);
    }

    /// Says how a value an earlier version encrypted is opened. Once.
    pub fn unseal_with(&self, unseal: Unseal) {
        let _ = self.unseal.set(unseal);
    }

    pub fn credentials_store(&self) -> &Arc<dyn Credentials> {
        &self.credentials
    }

    fn changed(&self) {
        if let Some(linked) = self.linked.get() {
            linked.changed();
        }
        self.ws.mark("mcpServers");
    }

    fn release(&self) {
        if let Some(linked) = self.linked.get() {
            linked.release_sessions();
        }
    }

    /// Every stored server.
    pub fn servers(&self) -> Vec<Value> {
        self.ws.read().key("mcpServers").as_array().cloned().unwrap_or_default()
    }

    /// One server, or a refusal that it is gone.
    pub fn server(&self, id: &str) -> Result<Value> {
        self.servers().into_iter().find(|server| server.text("id") == Some(id)).ok_or_else(missing)
    }

    fn edit<T>(&self, id: &str, change: impl FnOnce(&mut Value) -> T) -> Result<T> {
        let mut state = self.ws.write();
        let list = state.key_mut("mcpServers");
        let Some(server) = list.as_array_mut().and_then(|list| list.iter_mut().find(|server| server.text("id") == Some(id))) else { return Err(missing()) };
        Ok(change(server))
    }

    /// Stores a new secret of one server in the vault and gives the reference kept in the workspace.
    pub fn seal(&self, id: &str, name: &str, text: &str, key: &str, kind: &str) -> Result<String> {
        let kind = match kind {
            "header" => "header",
            "sign-in" => "client-secret",
            _ => "environment",
        };
        self.credentials.put(text, &json!({ "owner": format!("mcp:{id}"), "label": format!("{name} · {key}"), "kind": kind }), None)
    }

    /// A stored map of secrets with its values readable. One the vault can't give is left out.
    pub fn open(&self, map: &Value) -> Map {
        let mut out = Map::new();
        for (key, value) in map.as_object().into_iter().flat_map(|map| crate::servers::entries(map)) {
            match value.as_str().and_then(|text| self.reveal(text)) {
                Some(text) => {
                    out.insert(key.clone(), Value::String(text));
                }
                None => tracing::error!("MCP secret {key} can't be read on this computer. Enter it again in Settings › MCP servers."),
            }
        }
        out
    }

    /// What a stored value says: the vault's entry, or a value still in an earlier format, which is
    /// read the earlier way and never sent in its stored form.
    fn reveal(&self, text: &str) -> Option<String> {
        if is_ref(text) {
            return self.credentials.get(text);
        }
        match text.strip_prefix(SEALED) {
            Some(sealed) => self.unseal.get().and_then(|unseal| unseal(sealed)),
            None => Some(text.to_owned()),
        }
    }

    /// Servers saved by an earlier version kept their secrets in the workspace, as text or encrypted
    /// with the keychain. They move into the vault once. One that this run can't read or can't store
    /// is left exactly as it is, to move on a later start.
    pub fn move_to_vault(&self) {
        let mut servers = self.servers();
        let before = servers.clone();
        for server in &mut servers {
            if server.at("id").is_null() && server.is_object() {
                server.put("id", bk_base::uuid());
            }
            let id = js::string(server.at("id"));
            let name = js::string(server.at("name"));
            for (field, kind) in [("env", "environment"), ("headers", "header")] {
                let Some(map) = server.get_mut(field).and_then(Value::as_object_mut) else { continue };
                // Something that isn't text was never a usable value.
                map.retain(|_, value| value.is_string());
                if self.credentials.locked() {
                    continue;
                }
                for (key, value) in map.iter_mut() {
                    let Some(text) = value.as_str().filter(|text| !is_ref(text)).and_then(|text| self.reveal(text)).filter(|text| !text.is_empty()) else {
                        continue;
                    };
                    match self.seal(&id, &name, &text, key, kind) {
                        Ok(reference) => *value = Value::String(reference),
                        Err(error) => tracing::error!(%error, "MCP secret {key} stays where it was: the vault didn't take it"),
                    }
                }
            }
        }
        if servers != before {
            *self.ws.write().key_mut("mcpServers") = Value::Array(servers);
            self.ws.mark("mcpServers");
        }
        self.sweep();
    }

    /// Vault references a server still uses.
    fn refs(&self, server: &Value) -> HashSet<String> {
        let mut out = HashSet::new();
        for map in [server.at("env"), server.at("headers")] {
            for (_, value) in map.as_object().into_iter().flatten() {
                if let Some(text) = value.as_str() {
                    out.insert(crate::credentials::id_of(text).to_owned());
                }
            }
        }
        if let Some(secret) = text_of(server.at("oauth").at("clientSecret")) {
            out.insert(crate::credentials::id_of(secret).to_owned());
        }
        if server.at("oauth").is_object() || bk_base::json::truthy(server.at("oauth")) {
            out.insert(McpOAuth::entry(&Target::of(server)));
        }
        out
    }

    /// Removes vault entries of servers that are gone, and ones a server no longer uses.
    pub fn sweep(&self) {
        let servers = self.servers();
        for entry in self.credentials.list() {
            let Some(owner) = entry.text("owner").and_then(|owner| owner.strip_prefix("mcp:")) else { continue };
            let Some(id) = entry.text("id") else { continue };
            let used = servers.iter().find(|server| server.text("id") == Some(owner)).is_some_and(|server| self.refs(server).contains(id));
            if !used {
                self.credentials.remove(id);
            }
        }
    }

    /// What the app's page may see: everything except secrets.
    pub fn public_servers(&self, viewer: Option<&str>) -> Vec<Value> {
        self.public_of(self.servers(), viewer)
    }

    /// [`Integrations::public_servers`] of servers already read (the state must not be asked for again while it is held).
    pub fn public_of(&self, servers: Vec<Value>, viewer: Option<&str>) -> Vec<Value> {
        let lost = |map: &Value| -> Vec<String> {
            map.as_object()
                .into_iter()
                .flat_map(|map| map.iter())
                .filter(|(_, value)| {
                    value.as_str().is_some_and(|text| {
                        if is_ref(text) {
                            self.credentials.locked() || !self.credentials.has(text)
                        } else {
                            text.starts_with(SEALED) && self.reveal(text).is_none()
                        }
                    })
                })
                .map(|(key, _)| key.clone())
                .collect()
        };
        // A member sees the shared servers and their own accounts, never another member's.
        let shown: Vec<Value> = servers
            .into_iter()
            .filter(|server| match viewer {
                Some(viewer) if viewer != bk_core::OWNER => server.text("person").is_none_or(|person| person.is_empty() || person == viewer),
                _ => true,
            })
            .collect();
        shown
            .into_iter()
            .map(|server| {
                let mut out = Map::new();
                for (key, value) in server.as_object().into_iter().flatten() {
                    if !matches!(key.as_str(), "env" | "headers" | "oauth") {
                        out.insert(key.clone(), value.clone());
                    }
                }
                let (env, headers, oauth) = (server.at("env"), server.at("headers"), server.at("oauth"));
                if bk_base::json::truthy(env) {
                    out.insert("env".into(), json!(env.as_object().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default()));
                }
                if bk_base::json::truthy(headers) {
                    out.insert("headers".into(), json!(headers.as_object().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default()));
                }
                let needs: Vec<String> = lost(env).into_iter().chain(lost(headers)).collect();
                if !needs.is_empty() {
                    out.insert("needs".into(), json!(needs));
                }
                if server.text("type") != Some("stdio") {
                    let auth = if bk_base::json::truthy(oauth) {
                        let mut auth = Map::new();
                        auth.insert("type".into(), json!("oauth"));
                        if let Some(status) = self.oauth.status(&Target::of(&server)).as_object() {
                            for (key, value) in status {
                                auth.insert(key.clone(), value.clone());
                            }
                        }
                        if let Some(id) = text_of(oauth.at("clientId")) {
                            auth.insert("clientId".into(), json!(id));
                        }
                        if let Some(scope) = text_of(oauth.at("scope")) {
                            auth.insert("scope".into(), json!(scope));
                        }
                        auth.insert("clientSecret".into(), json!(bk_base::json::truthy(oauth.at("clientSecret"))));
                        Value::Object(auth)
                    } else {
                        json!({ "type": if headers.as_object().is_some_and(|map| !map.is_empty()) { "header" } else { "none" } })
                    };
                    out.insert("auth".into(), auth);
                }
                Value::Object(out)
            })
            .collect()
    }

    /// The vault as Settings shows it: how it is protected and what it holds, without any secret.
    pub fn credentials(&self) -> Value {
        let servers = self.servers();
        let mut out = Map::new();
        out.insert("protection".into(), json!(self.credentials.protection()));
        if self.credentials.locked() {
            out.insert("locked".into(), json!(self.credentials.reason()));
        }
        out.insert("redirectUrl".into(), json!(self.redirect_url()));
        let entries: Vec<Value> = self
            .credentials
            .list()
            .into_iter()
            .map(|mut entry| {
                let owner = entry.text("owner").and_then(|owner| owner.strip_prefix("mcp:")).map(str::to_owned);
                if let Some(server) = owner.and_then(|owner| servers.iter().find(|server| server.text("id") == Some(owner.as_str()))) {
                    entry.put("serverId", server.at("id").clone());
                    entry.put("usedBy", server.at("name").clone());
                }
                entry
            })
            .collect();
        out.insert("entries".into(), Value::Array(entries));
        Value::Object(out)
    }

    /// Where the person's browser hands a sign-in back: the address to register for a client ID entered by hand.
    pub fn redirect_url(&self) -> String {
        format!("http://127.0.0.1:{}/callback", oauth::rules::REDIRECT_PORT)
    }

    /// Sets a vault this computer can't open aside and starts an empty one.
    pub fn reset_vault(&self) -> Result<()> {
        if !self.credentials.reset() {
            refuse!("The vault doesn't need resetting.");
        }
        self.changed();
        self.release();
        Ok(())
    }

    /// Removes one credential. A sign-in is signed out; a key's name stays on its server so it can be entered again.
    pub async fn remove_credential(&self, id: &str) -> Result<()> {
        if self.credentials.locked() {
            refuse!("The vault can't be opened on this computer, so nothing in it can be removed. Reset it instead.");
        }
        let Some(entry) = self.credentials.list().into_iter().find(|entry| entry.text("id") == Some(id)) else { refuse!("This credential no longer exists.") };
        let owner = entry.text("owner").and_then(|owner| owner.strip_prefix("mcp:")).map(str::to_owned);
        let server = owner.and_then(|owner| self.servers().into_iter().find(|server| server.text("id") == Some(owner.as_str())));
        if let Some(server) = &server
            && entry.text("kind") == Some("oauth")
        {
            return self.sign_out(server.text("id").unwrap_or("")).await;
        }
        self.credentials.remove(id);
        if let Some(server) = server
            && let Some(secret) = server.at("oauth").text("clientSecret")
            && crate::credentials::id_of(secret) == id
            && let Some(server_id) = server.text("id")
        {
            self.edit(server_id, |server| {
                if let Some(oauth) = server.fields().get_mut("oauth") {
                    oauth.drop_field("clientSecret");
                }
            })?;
        }
        self.changed();
        self.release();
        Ok(())
    }

    /// The bots of the state as the install checks read them.
    fn installs(&self) -> Value {
        let state = self.ws.read();
        json!({ "bots": state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect::<Vec<Value>>(), "newBotOff": state.key("newBotOff") })
    }

    /// Checks which bots an install is for.
    pub fn install_bots(&self, selection: &Value) -> Result<Value> {
        install_bots(&self.installs(), selection)
    }

    fn assign_mcp_off(&self, keys: &[String], bots: &Value) {
        let mut working = self.installs();
        assign_install(&mut working, "mcpOff", keys, bots, false);
        self.write_installs(&working);
    }

    fn write_installs(&self, working: &Value) {
        let mut state = self.ws.write();
        for row in working.list("bots") {
            let Some(id) = row.text("id") else { continue };
            let Some(bot) = state.bot_mut(id) else { continue };
            match row.get("mcpOff") {
                Some(off) if bot.extra.get("mcpOff") != Some(off) => {
                    bot.extra.insert("mcpOff".into(), off.clone());
                }
                None if bot.extra.contains_key("mcpOff") => {
                    bot.extra.shift_remove("mcpOff");
                }
                _ => {}
            }
        }
        let defaults = working.at("newBotOff");
        if defaults.is_object() || state.key("newBotOff").is_object() {
            *state.key_mut("newBotOff") = defaults.clone();
        }
    }

    /// Adds or edits a server. `by` is the calling member, whose own account it is; `id` may be chosen for a new one.
    pub fn save_server(&self, data: &Value, by: &str, id: Option<&str>) -> Result<String> {
        let existing = match data.text("id").filter(|id| !id.is_empty()) {
            Some(id) => Some(self.server(id)?),
            None => None,
        };
        if let Some(existing) = &existing
            && by != bk_core::OWNER
            && existing.text("person") != Some(by)
        {
            let who = if text_of(existing.at("person")).is_some() { "its owner" } else { "the computer's owner" };
            refuse!("Only {who} can change {}.", js::string(existing.at("name")));
        }
        let person: Option<String> = match &existing {
            Some(existing) => text_of(existing.at("person")).map(str::to_owned),
            None if by != bk_core::OWNER => Some(by.to_owned()),
            None => text_of(data.at("person")).map(str::to_owned),
        };
        let app: Option<String> = match &existing {
            Some(existing) => text_of(existing.at("app")).map(str::to_owned),
            None => data.at("app").as_str().filter(|app| APP.is_match(app)).map(str::to_owned),
        };
        let label: Option<String> = match data.at("label").as_str() {
            Some(label) => Some(js::head(js::trim(label), 60).to_owned()).filter(|label| !label.is_empty()),
            None => existing.as_ref().and_then(|existing| text_of(existing.at("label")).map(str::to_owned)),
        };
        let bots = if data.get("bots").is_none() { None } else { Some(self.install_bots(data.at("bots"))?) };
        let servers = self.servers();
        let chosen = existing
            .as_ref()
            .and_then(|existing| existing.text("id").map(str::to_owned))
            .or_else(|| id.filter(|id| UUID.is_match(id) && !servers.iter().any(|server| server.text("id") == Some(id))).map(str::to_owned))
            .unwrap_or_else(bk_base::uuid);
        let sealing = data.at("name").as_str().map_or_else(|| "MCP server".to_owned(), |name| js::head(js::trim(name), 48).to_owned());
        let built = (|| -> Result<Map> {
            let mut seal = |value: &str, key: &str, kind: &str| self.seal(&chosen, &sealing, value, key, kind);
            let next = server_field(data, existing.as_ref(), &mut seal)?;
            let name = js::string(next.get("name").unwrap_or(&Value::Null));
            if servers.iter().any(|server| {
                server.text("id") != existing.as_ref().and_then(|e| e.text("id")) && js::string(server.at("name")).to_lowercase() == name.to_lowercase()
            }) {
                refuse!("Another MCP server is already named {name}.");
            }
            if existing.is_none() && servers.len() >= MAX_SERVERS {
                refuse!("Up to {MAX_SERVERS} MCP servers can be added.");
            }
            Ok(next)
        })();
        let next = match built {
            Ok(next) => next,
            Err(error) => {
                // Secrets stored for a save that didn't happen are removed again.
                self.sweep();
                return Err(error);
            }
        };
        // A sign-in belongs to the address it was made for.
        if let Some(existing) = &existing {
            let moved = existing.text("url") != next.get("url").and_then(Value::as_str) || !next.get("oauth").is_some_and(bk_base::json::truthy);
            let entry = McpOAuth::entry(&Target::of(existing));
            if moved && self.credentials.has(&entry) {
                self.oauth.cancel(existing.text("id").unwrap_or(""), None);
                self.credentials.remove(&entry);
            }
        }
        let mut row = Map::new();
        row.insert("id".into(), json!(chosen));
        for (key, value) in next {
            row.insert(key, value);
        }
        if let Some(person) = &person {
            row.insert("person".into(), json!(person));
        }
        if let Some(app) = &app {
            row.insert("app".into(), json!(app));
        }
        if let Some(label) = &label {
            row.insert("label".into(), json!(label));
        }
        let row = Value::Object(row);
        {
            let mut state = self.ws.write();
            let list = state.key_mut("mcpServers");
            if !list.is_array() {
                *list = json!([]);
            }
            if let Some(list) = list.as_array_mut() {
                match list.iter_mut().find(|server| server.text("id") == Some(chosen.as_str())) {
                    Some(slot) => *slot = row.clone(),
                    None => list.push(row.clone()),
                }
            }
        }
        if let Some(existing) = &existing
            && self.hooks.is_managed_mail(&row)
            && let Some(linked) = self.linked.get()
        {
            linked.forget(existing);
        }
        if existing.is_none()
            && let Some(bots) = &bots
        {
            self.assign_mcp_off(std::slice::from_ref(&chosen), bots);
        }
        self.sweep();
        self.changed();
        Ok(chosen)
    }

    /// The app registration the person entered by hand for a server's sign-in.
    pub fn client(&self, server: &Value) -> Option<oauth::Client> {
        let client_id = text_of(server.at("oauth").at("clientId"))?.to_owned();
        let secret = server.at("oauth").text("clientSecret").filter(|secret| !secret.is_empty()).and_then(|secret| self.credentials.get(secret));
        Some(oauth::Client { client_id, bound_to: secret.as_ref().and(text_of(server.at("oauth").at("boundTo")).map(str::to_owned)), client_secret: secret })
    }

    /// Signs the person in to a remote server through their browser and keeps the tokens in the vault.
    pub async fn sign_in(&self, id: &str, how: SignInOptions) -> Result<Value> {
        let server = self.server(id)?;
        if server.text("type") == Some("stdio") {
            refuse!("A local server signs in with its environment values.");
        }
        let target = Target::of(&server);
        self.oauth
            .sign_in(
                &target,
                oauth::SignIn {
                    client: self.client(&server),
                    scope: text_of(server.at("oauth").at("scope")).map(str::to_owned),
                    open: how.open,
                    patience: how.patience,
                    finished: how.finished,
                    followed: how.followed,
                    redirect: how.redirect,
                    answer_redirect: how.answer_redirect,
                    ..oauth::SignIn::default()
                },
            )
            .await?;
        // The server was removed while the browser was open: its sign-in goes with it.
        let Ok(now) = self.server(id) else {
            self.sweep();
            return Err(missing());
        };
        let bind = text_of(now.at("oauth").at("clientSecret")).is_some() && text_of(now.at("oauth").at("boundTo")).is_none();
        let origin = bind
            .then(|| self.oauth.read(&target))
            .flatten()
            .and_then(|saved| saved.text("tokenEndpoint").and_then(|endpoint| url::Url::parse(endpoint).ok()))
            .map(|endpoint| endpoint.origin().ascii_serialization());
        self.edit(id, |server| {
            if !server.at("oauth").is_object() {
                server.put("oauth", json!({}));
            }
            if let (Some(origin), Some(oauth)) = (origin, server.fields().get_mut("oauth")) {
                oauth.put("boundTo", origin);
            }
        })?;
        // Open sessions connect to the server again with the new sign-in.
        self.changed();
        self.release();
        Ok(self.public_servers(None).into_iter().find(|server| server.text("id") == Some(id)).map_or(Value::Null, |server| server.at("auth").clone()))
    }

    /// Takes the sign-in a paired phone made to a remote server that signs in with OAuth. The caller then tests the server.
    pub async fn adopt_sign_in(&self, id: &str, grant: &Value) -> Result<()> {
        let server = self.server(id)?;
        if server.text("type") == Some("stdio") {
            refuse!("A local server signs in with its environment values.");
        }
        if !bk_base::json::truthy(server.at("oauth")) {
            refuse!("{} isn't set to sign in with your browser (OAuth).", js::string(server.at("name")));
        }
        self.oauth.adopt(&Target::of(&server), grant).await?;
        if self.server(id).is_err() {
            self.sweep();
            return Err(missing());
        }
        self.changed();
        self.release();
        Ok(())
    }

    pub fn cancel_sign_in(&self, id: &str) -> Result<bool> {
        let server = self.server(id)?;
        Ok(self.oauth.cancel(server.text("id").unwrap_or(""), None))
    }

    pub fn signing_in_name(&self, id: &str) -> Option<String> {
        let server = self.server(id).ok()?;
        self.oauth.signing_in_name(server.text("id").unwrap_or(""))
    }

    /// The address the browser was sent back to, for a sign-in a terminal host started.
    pub fn answer_sign_in(&self, id: &str, address: &str) -> Result<()> {
        let server = self.server(id)?;
        self.oauth.answer(server.text("id").unwrap_or(""), address)
    }

    pub async fn sign_out(&self, id: &str) -> Result<()> {
        let server = self.server(id)?;
        self.oauth.sign_out(&Target::of(&server)).await;
        self.changed();
        self.release();
        Ok(())
    }

    /// A model provider asks for a server's token when the server wants one. Answers from the vault, renewing the
    /// token when needed; nothing means the person has to sign in.
    pub async fn mcp_auth(&self, request: &Value, person: &str) -> Result<Option<oauth::Token>> {
        let servers = self.servers_of(person);
        let wanted = request.text("server");
        let Some(server) = self
            .servers()
            .into_iter()
            .find(|server| bk_base::json::truthy(server.at("enabled")) && server.text("type") != Some("stdio") && server.text("name") == wanted)
        else {
            return Ok(None);
        };
        if !bk_base::json::truthy(server.at("oauth")) || !servers.iter().any(|usable| usable.text("id") == server.text("id")) {
            return Ok(None);
        }
        if let Some(id) = request.text("serverId").filter(|id| !id.is_empty())
            && (server.text("id") != Some(id) || server.text("url") != request.text("url"))
        {
            return Ok(None);
        }
        // The token goes only to the address the person signed in to.
        if let Some(url) = request.text("url").filter(|url| !url.is_empty()) {
            let (Ok(asked), Ok(own)) = (url::Url::parse(url), url::Url::parse(server.text("url").unwrap_or(""))) else { return Ok(None) };
            if asked.origin() != own.origin() {
                return Ok(None);
            }
        }
        let how = oauth::TokenRequest {
            reason: request.text("reason").map(str::to_owned),
            client: self.client(&server),
            rejected_access_token: request.text("serverId").and(request.text("rejectedAccessToken")).map(str::to_owned),
        };
        // The oauth is shared: renewing takes the one Arc.
        self.oauth.token(&Target::of(&server), &how).await
    }

    /// Changes only the arguments of a stdio server whose command stays the same, keeping its stored values.
    pub fn set_server_args(&self, id: &str, args: &Value) -> Result<()> {
        let server = self.server(id)?;
        let valid = args.as_array().is_some_and(|list| list.iter().all(Value::is_string));
        if server.text("type") != Some("stdio") || !valid {
            refuse!("Invalid arguments for {}", js::string(server.at("name")));
        }
        self.edit(id, |server| server.put("args", args.clone()))?;
        self.changed();
        self.release();
        Ok(())
    }

    pub fn set_server_enabled(&self, id: &str, enabled: &Value) -> Result<()> {
        let server = self.server(id)?;
        let on = enabled == &json!(true);
        if self.hooks.is_managed_mail(&server)
            && bk_base::json::truthy(server.at("enabled")) != on
            && let Some(linked) = self.linked.get()
        {
            linked.forget(&server);
        }
        self.edit(id, |server| server.put("enabled", on))?;
        self.changed();
        Ok(())
    }

    /// The background-sync setting of a server: `"allow"` when it has none.
    pub fn set_server_background_sync(&self, id: &str, setting: &Value) -> Result<String> {
        self.server(id)?;
        let normalized = normalize_background_sync(setting)?;
        self.edit(id, |server| match normalized {
            Some(value) => server.put("backgroundSync", value),
            None => server.drop_field("backgroundSync"),
        })?;
        self.changed();
        self.release();
        Ok(normalized.unwrap_or("allow").to_owned())
    }

    /// The record types a server's sync reads: nothing when it has none.
    pub fn set_server_record_types(&self, id: &str, record_types: &Value) -> Result<Value> {
        self.server(id)?;
        let normalized = normalize_record_types(record_types)?;
        self.edit(id, |server| match &normalized {
            Some(value) => server.put("recordTypes", json!(value)),
            None => server.drop_field("recordTypes"),
        })?;
        self.changed();
        self.release();
        Ok(normalized.map_or(Value::Null, |value| json!(value)))
    }

    pub fn remove_server(&self, id: &str) -> Result<()> {
        let server = self.server(id)?;
        self.oauth.cancel(server.text("id").unwrap_or(""), None);
        // Its catalog rows go with it (taken before it leaves the list: Composio's id depends on it).
        if let Some(linked) = self.linked.get() {
            linked.forget(&server);
        }
        {
            let mut state = self.ws.write();
            if let Some(list) = state.key_mut("mcpServers").as_array_mut() {
                list.retain(|server| server.text("id") != Some(id));
            }
        }
        let mut working = self.installs();
        forget_install(&mut working, "mcpOff", &[id.to_owned()]);
        self.write_installs(&working);
        self.sweep();
        {
            let mut state = self.ws.write();
            let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
            for bot_id in ids {
                let Some(bot) = state.bot_mut(&bot_id) else { continue };
                if let Some(exposure) = bot.extra.get_mut("mcpExposure").and_then(Value::as_object_mut) {
                    exposure.shift_remove(id);
                    if exposure.is_empty() {
                        bot.extra.shift_remove("mcpExposure");
                    }
                }
            }
        }
        self.changed();
        Ok(())
    }

    /// Adds the servers in MCP JSON (pasted, or from a file such as Claude's or VS Code's). Gives `{ added, skipped }`.
    pub fn import_servers(&self, json: &Value, base: Option<&Path>, bots: Option<&Value>) -> Result<Value> {
        let bots = match bots {
            Some(bots) => Some(self.install_bots(bots)?),
            None => None,
        };
        let parsed = {
            let mut seal = |id: &str, name: &str, value: &str, key: &str, kind: &str| self.seal(id, name, value, key, kind);
            parse_servers(json, base, &mut seal)
        };
        let parsed = match parsed {
            Ok(parsed) => parsed,
            Err(error) => {
                // Nothing is left in the vault for servers that didn't get added.
                self.sweep();
                return Err(error);
            }
        };
        let (mut added, mut ids, mut skipped) = (Vec::new(), Vec::new(), Vec::new());
        {
            let mut state = self.ws.write();
            let list = state.key_mut("mcpServers");
            if !list.is_array() {
                *list = json!([]);
            }
            let list = list.as_array_mut().expect("made an array above");
            for parsed in parsed {
                let name = js::string(parsed.server.get("name").unwrap_or(&Value::Null));
                if list.iter().any(|server| js::string(server.at("name")).to_lowercase() == name.to_lowercase()) || list.len() >= MAX_SERVERS {
                    skipped.push(name);
                } else {
                    let mut row = Map::new();
                    row.insert("id".into(), json!(parsed.id));
                    for (key, value) in parsed.server {
                        row.insert(key, value);
                    }
                    list.push(Value::Object(row));
                    ids.push(parsed.id);
                    added.push(name);
                }
            }
        }
        self.sweep();
        if let Some(bots) = &bots {
            self.assign_mcp_off(&ids, bots);
        }
        if !added.is_empty() {
            self.changed();
        }
        Ok(json!({ "added": added, "skipped": skipped }))
    }

    /// Reads an MCP JSON file (at most 1,000,000 bytes) and adds its servers.
    pub fn import_server_file(&self, path: &Path, bots: Option<&Value>) -> Result<Value> {
        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let read = || -> std::io::Result<String> {
            if std::fs::metadata(path)?.len() > 1_000_000 {
                return Err(std::io::Error::other("too large"));
            }
            std::fs::read_to_string(path)
        };
        let Ok(source) = read() else { return Err(Error::new(format!("Botkins couldn't read {name}."))) };
        self.import_servers(&Value::String(source), path.parent(), bots)
    }

    /// The servers one person's turns may use. A server with no `person` is shared; one with `person` is that
    /// person's own account. A person's own account of an app replaces the shared one of the same app.
    pub fn servers_of(&self, person: &str) -> Vec<Value> {
        self.servers_in(&self.ws.read(), person)
    }

    /// [`Integrations::servers_of`] for who has the state already.
    pub fn servers_in(&self, state: &State, person: &str) -> Vec<Value> {
        let servers = state.key("mcpServers").as_array().cloned().unwrap_or_default();
        let own_apps: HashSet<String> =
            servers.iter().filter(|server| server.text("person") == Some(person)).filter_map(|server| text_of(server.at("app")).map(str::to_owned)).collect();
        servers
            .into_iter()
            .filter(|server| match text_of(server.at("person")) {
                Some(owner) => owner == person,
                None => own_apps.is_empty() || !self.hooks.app_of(server).is_some_and(|app| own_apps.contains(&app)),
            })
            .collect()
    }

    /// Whether a stored server is one this person's turns may use now.
    pub fn usable_by(&self, id: &str, person: &str) -> bool {
        self.servers_of(person).iter().any(|server| server.text("id") == Some(id))
    }

    /// Removes every account that belongs to a member who left the team, with its vault entries.
    pub fn forget_person(&self, person: &str) -> usize {
        if person.is_empty() || person == bk_core::OWNER {
            return 0;
        }
        let gone: Vec<String> =
            self.servers().iter().filter(|server| server.text("person") == Some(person)).filter_map(|server| server.text("id").map(str::to_owned)).collect();
        for id in &gone {
            let _ = self.remove_server(id);
        }
        gone.len()
    }

    /// The servers a bot's sessions connect to, in the shape of a session's spec. `person` is whose turn it is.
    pub fn servers_for(&self, bot: &str, live_oauth: bool, person: &str) -> Map {
        let (off, overrides) = {
            let state = self.ws.read();
            let extra = state.bot(bot).map(|bot| bot.extra.clone()).unwrap_or_default();
            let off: HashSet<String> =
                extra.get("mcpOff").and_then(Value::as_array).into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
            (off, extra.get("mcpExposure").cloned().unwrap_or(Value::Null))
        };
        let mut out = Map::new();
        for server in self.servers_of(person) {
            let id = js::string(server.at("id"));
            if !bk_base::json::truthy(server.at("enabled")) || off.contains(&id) || self.hooks.is_managed_mail(&server) {
                continue;
            }
            let exposure = overrides.text(&id).filter(|value| MCP_EXPOSURES.contains(value)).map(str::to_owned);
            let home = text_of(server.at("person")).map(|person| crate::hub::person_env(&self.ws, person));
            let mut config = self.server_config(&server, exposure.as_deref(), home.as_deref());
            if live_oauth
                && server.text("type") == Some("http")
                && bk_base::json::truthy(server.at("oauth"))
                && !config.at("headers").as_object().is_some_and(|headers| headers.keys().any(|name| name.eq_ignore_ascii_case("authorization")))
            {
                config.put("oauthId", id.clone());
            }
            out.insert(js::string(server.at("name")), config);
        }
        out
    }

    /// One stored server as a session's MCP configuration; its secrets are read from the vault.
    pub fn server_config(&self, server: &Value, exposure: Option<&str>, home: Option<&[(String, String)]>) -> Value {
        let exposure = exposure.or_else(|| server.text("exposure").filter(|value| !value.is_empty()));
        let mut config = Map::new();
        if server.text("type") == Some("stdio") {
            config.insert("type".into(), json!("stdio"));
            config.insert("command".into(), server.at("command").clone());
            config.insert("args".into(), json!(server.list("args")));
            let mut env = Map::new();
            for (key, value) in home.into_iter().flatten() {
                env.insert(key.clone(), json!(value));
            }
            for (key, value) in self.open(server.at("env")) {
                env.insert(key, value);
            }
            config.insert("env".into(), Value::Object(env));
            config.insert("tools".into(), json!(["*"]));
            if let Some(cwd) = text_of(server.at("cwd")).filter(|cwd| Path::new(cwd).exists()) {
                config.insert("workingDirectory".into(), json!(cwd));
            }
        } else {
            config.insert("type".into(), server.at("type").clone());
            config.insert("url".into(), server.at("url").clone());
            config.insert("headers".into(), Value::Object(self.open(server.at("headers"))));
            config.insert("tools".into(), json!(["*"]));
        }
        if let Some(exposure) = exposure {
            config.insert("exposure".into(), json!(exposure));
        }
        Value::Object(config)
    }

    /// What Settings sets on a bot: the servers it doesn't use and how each is shown to it.
    pub fn set_bot_integrations(&self, bot: &str, mcp_off: Option<&Value>, mcp_exposure: Option<&Value>) -> Result<()> {
        let servers: HashSet<String> = self.servers().iter().filter_map(|server| server.text("id").map(str::to_owned)).collect();
        let off = match mcp_off {
            Some(list) => {
                let valid = list.as_array().is_some_and(|list| {
                    list.len() <= 10000 && list.iter().all(|item| item.as_str().is_some_and(|text| !text.is_empty() && js::len(text) <= 200))
                });
                if !valid {
                    refuse!("Check the list of tools or skills for this bot.");
                }
                let mut seen: Vec<&str> = Vec::new();
                for id in list.as_array().into_iter().flatten().filter_map(Value::as_str) {
                    if !seen.contains(&id) {
                        seen.push(id);
                    }
                }
                Some(seen.into_iter().filter(|id| servers.contains(*id)).map(str::to_owned).collect::<Vec<_>>())
            }
            None => None,
        };
        let exposure = match mcp_exposure {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::Object(map)) => {
                let current = self.ws.read().bot(bot).and_then(|bot| bot.extra.get("mcpExposure").and_then(Value::as_object).cloned()).unwrap_or_default();
                let mut next = current;
                for (id, value) in crate::servers::entries(map) {
                    if !servers.contains(id) {
                        continue;
                    }
                    match value {
                        Value::Null => {
                            next.shift_remove(id);
                        }
                        Value::String(text) if text.is_empty() || text == "default" => {
                            next.shift_remove(id);
                        }
                        other => {
                            let clean = match other {
                                Value::String(text) => {
                                    let clean = js::trim(text).to_lowercase();
                                    MCP_EXPOSURES.contains(&clean.as_str()).then_some(clean)
                                }
                                _ => None,
                            };
                            let Some(clean) = clean else { refuse!("Choose direct, deferred, or codemode for exposure.") };
                            next.insert(id.clone(), json!(clean));
                        }
                    }
                }
                Some(if next.is_empty() { None } else { Some(next) })
            }
            Some(_) => refuse!("Invalid MCP exposure overrides."),
        };
        {
            let mut state = self.ws.write();
            let Some(row) = state.bot_mut(bot) else { refuse!("Bot not found: {bot}") };
            if let Some(off) = off {
                row.extra.insert("mcpOff".into(), json!(off));
            }
            match exposure {
                Some(Some(next)) => {
                    row.extra.insert("mcpExposure".into(), Value::Object(next));
                }
                Some(None) => {
                    row.extra.shift_remove("mcpExposure");
                }
                None => {}
            }
        }
        self.changed();
        Ok(())
    }
}
