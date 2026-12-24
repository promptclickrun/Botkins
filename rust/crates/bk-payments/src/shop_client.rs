//! The client of Shop's agent service (`shop-client.mjs`).
//!
//! The registered app's service owns the HTTPS callback, the client secret and the Shop refresh
//! token. Only a service session goes into the Botkins vault.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, Result, Value, json, random_bytes, uuid};
use bk_core::Vault;
use parking_lot::Mutex;
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as Gate;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::http::{Http, Request};

const RESOURCE: &str = "https://mcp.shop.com";
const PROTOCOL: &str = "2026-07-28";
const ENTRY: &str = "shop-wallet-session";
const HOSTED_BASE: &str = "https://auth.botkins.app/shop/v1";
/// Shop's prototype command line registration. It is never a distributor's.
const PROTOTYPE_CLIENT: &str = "5c733ab2-1903-400a-891e-7ba20c09e2a3";

/// A failure with the code a caller reads and, for an HTTP refusal, the status.
#[derive(Clone, Debug, PartialEq)]
pub struct Fail {
    pub code: &'static str,
    pub message: String,
    pub status: Option<u16>,
}

impl From<Fail> for Error {
    fn from(fail: Fail) -> Self {
        Error::coded(fail.code, fail.message)
    }
}

type Done<T> = std::result::Result<T, Fail>;

fn failure(code: &'static str, message: impl Into<String>, status: Option<u16>) -> Fail {
    Fail { code, message: message.into(), status }
}

fn invalid() -> Fail {
    failure("invalid_response", "Shop did not return a valid response.", None)
}

fn reconnect() -> Fail {
    failure("not_connected", "Connect Shop in Wallet first.", None)
}

fn aborted() -> Fail {
    failure("AbortError", "This operation was aborted", None)
}

fn timed_out() -> Fail {
    failure("TimeoutError", "The operation was aborted due to timeout", None)
}

fn valid_session(value: Option<&str>) -> bool {
    static SESSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{32,512}$").expect("a fixed pattern"));
    value.is_some_and(|session| SESSION.is_match(session))
}

/// Where Shop's exchange lives and who the app is.
#[derive(Clone, Debug, PartialEq)]
pub struct Registration {
    pub client_id: String,
    pub base: String,
}

impl Registration {
    /// The registration a host was given, or nothing for one that can't be trusted.
    pub fn new(client_id: &str, exchange_url: &str) -> Option<Self> {
        static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[a-z0-9._~-]{1,256}$").expect("a fixed pattern"));
        if !ID.is_match(client_id)
            || client_id.to_lowercase() == PROTOTYPE_CLIENT
            || exchange_url.chars().any(|c| matches!(c, '?' | '#' | '\\') || bk_base::js::is_space(c))
        {
            return None;
        }
        let url = Url::parse(exchange_url).ok()?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || matches!(url.host_str(), Some("accounts.shop.app" | "mcp.shop.com"))
        {
            return None;
        }
        Some(Self { client_id: client_id.to_owned(), base: url.as_str().trim_end_matches('/').to_owned() })
    }
}

#[derive(Clone, Debug)]
struct Flow {
    id: u64,
    verifier: String,
    state: String,
    expires: i64,
    session: Option<String>,
    approval_url: Option<String>,
}

#[derive(Clone, Debug)]
struct Access {
    session: String,
    token: String,
    expires: i64,
    capabilities: HashSet<String>,
    tools: HashSet<String>,
    can_pay: bool,
    can_grant: bool,
}

#[derive(Default)]
struct Inner {
    pending: Option<Flow>,
    access: Option<Access>,
    availability: Option<(i64, bool)>,
    flows: u64,
    /// How many times an authorization has finished, and how the last one ended.
    finished: u64,
    last: Option<(String, Done<Option<Access>>)>,
}

/// What `status()` says: `{ connected, canConnect, canPay, canGrant }`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Standing {
    pub connected: bool,
    pub can_connect: bool,
    pub can_pay: bool,
    pub can_grant: bool,
}

impl Standing {
    pub fn to_value(self) -> Value {
        json!({"connected": self.connected, "canConnect": self.can_connect, "canPay": self.can_pay, "canGrant": self.can_grant})
    }
}

/// Shop's service, as the host talks to it.
pub struct ShopClient {
    vault: Arc<dyn Vault>,
    http: Arc<dyn Http>,
    config: Option<Registration>,
    app_version: String,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    inner: Mutex<Inner>,
    /// Held while one caller signs in or refreshes, so that the others share what it finds.
    gate: Gate<()>,
    connecting: Gate<()>,
    lifetime: Mutex<CancellationToken>,
}

fn pkce(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn object(value: &Value) -> bool {
    value.is_object()
}

impl ShopClient {
    pub fn new(vault: Arc<dyn Vault>, http: Arc<dyn Http>, config: Option<Registration>, app_version: &str, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self {
            vault,
            http,
            config,
            app_version: app_version.to_owned(),
            now,
            inner: Mutex::new(Inner::default()),
            gate: Gate::new(()),
            connecting: Gate::new(()),
            lifetime: Mutex::new(CancellationToken::new()),
        }
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn open_vault(&self) -> Done<&Arc<dyn Vault>> {
        if self.vault.is_locked() { Err(failure("vault_locked", "Unlock the Botkins credential vault to use Shop.", None)) } else { Ok(&self.vault) }
    }

    fn session(&self) -> Done<Option<String>> {
        let vault = self.open_vault()?;
        let Some(raw) = vault.get(ENTRY) else { return Ok(None) };
        let saved: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        let config = self.config.as_ref();
        if !valid_session(saved.text("session"))
            || config.map(|config| config.base.as_str()) != saved.text("base")
            || config.map(|config| config.client_id.as_str()) != saved.text("clientId")
        {
            return Err(failure("registration_changed", "Remove the old Shop sign-in in Credentials before you connect again.", None));
        }
        Ok(saved.text("session").map(str::to_owned))
    }

    /// One POST of JSON. A reply that isn't a success is a refusal, a lost one is `network_error`.
    async fn post(&self, url: &str, body: &Value, token: Option<&str>, headers: &[(&str, String)], deadline: Option<Duration>) -> Done<(u16, Option<Value>)> {
        let lifetime = self.lifetime.lock().clone();
        if lifetime.is_cancelled() {
            return Err(aborted());
        }
        let mut request =
            Request::new("POST", url).header("Content-Type", "application/json").header("Accept", "application/json").timeout(Duration::from_secs(40));
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        for (name, value) in headers {
            request = request.header(name, value.clone());
        }
        request = request.body(bk_base::js::stringify(body).into_bytes());
        request.max_body = 4 * 1024 * 1024;
        let stop = async {
            match deadline {
                Some(limit) => tokio::time::sleep(limit).await,
                None => std::future::pending().await,
            }
        };
        let reply = tokio::select! {
            () = lifetime.cancelled() => return Err(aborted()),
            () = tokio::time::sleep(Duration::from_secs(30)) => return Err(timed_out()),
            () = stop => return Err(timed_out()),
            reply = self.http.send(request) => reply,
        };
        let reply = match reply {
            Ok(reply) if !(300..400).contains(&reply.status) => reply,
            Ok(_) => return Err(failure("network_error", "Botkins could not confirm the response from Shop.", None)),
            Err(error) if error.code() == Some("too_large") => return Err(invalid()),
            Err(_) => return Err(failure("network_error", "Botkins could not confirm the response from Shop.", None)),
        };
        if lifetime.is_cancelled() {
            return Err(aborted());
        }
        if !reply.ok() {
            return Err(failure("shop_http_error", format!("Shop refused the request (HTTP {}).", reply.status), Some(reply.status)));
        }
        if reply.status == 202 || reply.status == 204 {
            return Ok((reply.status, None));
        }
        serde_json::from_slice(&reply.body).map(|data| (reply.status, Some(data))).map_err(|_| invalid())
    }

    async fn available(&self) -> bool {
        let Some(config) = &self.config else { return false };
        if config.base != HOSTED_BASE {
            return true;
        }
        if let Some((_, ready)) = self.inner.lock().availability.filter(|(until, _)| *until > self.now()) {
            return ready;
        }
        let request = Request::new("GET", format!("{}/health", config.base)).timeout(Duration::from_millis(4500));
        let ready = match tokio::time::timeout(Duration::from_millis(4500), self.http.send(request)).await {
            Ok(Ok(reply)) => reply.status == 200 && reply.text().trim() == "Botkins Shop exchange ready",
            _ => false,
        };
        self.inner.lock().availability = Some((self.now() + 30_000, ready));
        ready
    }

    /// Starts signing in. Returns where the person approves, `{ approvalUrl }`.
    pub async fn connect(&self) -> Result<Value> {
        Ok(self.start_connect().await?)
    }

    async fn start_connect(&self) -> Done<Value> {
        let _one = self.connecting.lock().await;
        let configured = self.config.is_some() && (self.config.as_ref().is_some_and(|config| config.base != HOSTED_BASE) || self.available().await);
        let Some(config) = self.config.clone().filter(|_| configured) else {
            return Err(failure("not_configured", "Shop sign-in is unavailable. Use the built-in browser.", None));
        };
        if self.session()?.is_some() {
            return Err(failure("already_connected", "Disconnect Shop before connecting another account.", None));
        }
        if let Some(url) = self.inner.lock().pending.as_ref().filter(|flow| flow.expires > self.now()).and_then(|flow| flow.approval_url.clone()) {
            return Ok(json!({"approvalUrl": url}));
        }
        let verifier = URL_SAFE_NO_PAD.encode(random_bytes::<48>());
        let state = URL_SAFE_NO_PAD.encode(random_bytes::<32>());
        let params = [
            ("client_id", config.client_id.clone()),
            ("redirect_uri", format!("{}/callback", config.base)),
            ("response_type", "code".to_owned()),
            ("resource", RESOURCE.to_owned()),
            ("scope", "openid personal_agent".to_owned()),
            ("state", state.clone()),
            ("code_challenge_method", "S256".to_owned()),
            ("code_challenge", pkce(&verifier)),
        ];
        let id = {
            let mut inner = self.inner.lock();
            inner.flows += 1;
            let id = inner.flows;
            inner.pending = Some(Flow { id, verifier, state, expires: self.now() + 600_000, session: None, approval_url: None });
            id
        };
        let body = Value::Object(params.iter().map(|(key, value)| ((*key).to_owned(), Value::from(value.as_str()))).collect());
        let started = self.post(&format!("{}/start", config.base), &body, None, &[], None).await;
        let finish = (|| -> Done<Value> {
            let (_, data) = started?;
            let mut inner = self.inner.lock();
            if inner.pending.as_ref().map(|flow| flow.id) != Some(id) {
                return Err(reconnect());
            }
            let session = data.as_ref().and_then(|data| data.text("session"));
            if !valid_session(session) {
                return Err(invalid());
            }
            let query = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(params.iter().map(|(key, value)| (*key, value.as_str()))).finish();
            let approval = format!("https://accounts.shop.app/oauth/authorize?{query}");
            if let Some(flow) = inner.pending.as_mut() {
                flow.session = session.map(str::to_owned);
                flow.approval_url = Some(approval.clone());
            }
            Ok(json!({"approvalUrl": approval}))
        })();
        if finish.is_err() {
            let mut inner = self.inner.lock();
            if inner.pending.as_ref().map(|flow| flow.id) == Some(id) {
                inner.pending = None;
            }
        }
        finish
    }

    /// Lets go of what is under way, and of what has not finished.
    pub fn close(&self) {
        self.lifetime.lock().cancel();
        let mut inner = self.inner.lock();
        inner.access = None;
        inner.pending = None;
    }

    /// Signs out: forgets the session here and asks Shop to revoke it.
    pub async fn disconnect(&self) -> Result<()> {
        Ok(self.drop_session().await?)
    }

    async fn drop_session(&self) -> Done<()> {
        let pending = self.inner.lock().pending.as_ref().and_then(|flow| flow.session.clone());
        let session = match pending {
            Some(session) => Some(session),
            None => self.session()?,
        };
        self.close();
        *self.lifetime.lock() = CancellationToken::new();
        self.open_vault()?.remove(ENTRY);
        if let (Some(session), Some(config)) = (session, &self.config) {
            let revoked = self.post(&format!("{}/revoke", config.base), &json!({}), Some(&session), &[], None).await;
            if !matches!(revoked, Ok((204, _))) {
                return Err(failure(
                    "revoke_failed",
                    "Shop was removed from this computer. Check the connection in Shop because revocation was not confirmed.",
                    None,
                ));
            }
        }
        Ok(())
    }

    async fn rpc(&self, token: &str, method: &str, params: Value, deadline: Option<Duration>) -> Done<Value> {
        let id = uuid();
        let meta = json!({
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": {"name": "Botkins", "version": self.app_version},
            "io.modelcontextprotocol/clientCapabilities": {},
        });
        let mut with_meta = params.as_object().cloned().unwrap_or_default();
        with_meta.insert("_meta".into(), meta);
        let mut headers = vec![
            ("Accept", "application/json, text/event-stream".to_owned()),
            ("MCP-Protocol-Version", PROTOCOL.to_owned()),
            ("Mcp-Method", method.to_owned()),
        ];
        if let Some(name) = params.text("name").filter(|name| !name.is_empty()) {
            headers.push(("Mcp-Name", name.to_owned()));
        }
        let body = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": Value::Object(with_meta)});
        let (status, data) = self.post(&format!("{RESOURCE}/"), &body, Some(token), &headers, deadline).await?;
        let data = data.unwrap_or(Value::Null);
        if status != 200 || data.text("jsonrpc") != Some("2.0") || data.text("id") != Some(&id) || data.has("error") || !object(data.at("result")) {
            return Err(invalid());
        }
        let result = data.at("result");
        let doc = result.at("structuredContent");
        if result.yes("isError") || doc.at("ucp").text("status") == Some("error") {
            let code = result.at("_meta").at("com.shopify/error").text("code");
            if code == Some("ambiguous_outcome") {
                return Err(failure("ambiguous_outcome", "Shop could not confirm the outcome. Check the order before taking any further action.", None));
            }
            return Err(failure("tool_error", "Shop could not complete that request.", None));
        }
        if method == "tools/list" {
            return Ok(result.clone());
        }
        if !object(doc) || result.get("resultType").is_some_and(|kind| !kind.is_null() && kind.as_str() != Some("complete")) {
            return Err(invalid());
        }
        Ok(doc.clone())
    }

    async fn discover(&self, token: &str) -> Done<HashSet<String>> {
        let mut tools = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..10 {
            let params = cursor.as_ref().map_or_else(|| json!({}), |cursor| json!({"cursor": cursor}));
            let result = self.rpc(token, "tools/list", params, None).await?;
            let Some(list) = result.at("tools").as_array() else { return Err(invalid()) };
            tools.extend(list.iter().filter_map(|tool| tool.text("name").map(str::to_owned)));
            match result.get("nextCursor").filter(|next| !next.is_null()) {
                None => return Ok(tools),
                Some(Value::String(next)) if !next.is_empty() => cursor = Some(next.clone()),
                Some(_) => return Err(invalid()),
            }
        }
        Err(invalid())
    }

    async fn issue(&self, session: &str) -> Done<Option<Access>> {
        let flow = self.inner.lock().pending.clone();
        let config = self.config.clone().ok_or_else(reconnect)?;
        let issued = self.now();
        let reply = match &flow {
            Some(flow) => {
                self.post(&format!("{}/exchange", config.base), &json!({"state": flow.state, "code_verifier": flow.verifier}), Some(session), &[], None).await
            }
            None => self.post(&format!("{}/refresh", config.base), &json!({}), Some(session), &[], None).await,
        };
        let (status, data) = match reply {
            Ok(reply) => reply,
            Err(error) => {
                if !matches!(error.status, Some(401 | 403 | 410)) {
                    return Err(error);
                }
                if let Some(flow) = &flow {
                    let mut inner = self.inner.lock();
                    if inner.pending.as_ref().map(|pending| pending.id) == Some(flow.id) {
                        inner.pending = None;
                        return Err(failure("access_denied", "Shop sign-in was declined or expired. Connect again to start over.", None));
                    }
                }
                if flow.is_none() && self.session()?.as_deref() == Some(session) {
                    self.open_vault()?.remove(ENTRY);
                }
                return Ok(None);
            }
        };
        if flow.is_some() && status == 202 {
            return Ok(None);
        }
        let data = data.unwrap_or(Value::Null);
        static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._~+/-]+=*$").expect("a fixed pattern"));
        let token = data.text("access_token");
        let expires_in = crate::util::safe_int(data.at("expires_in")).filter(|seconds| *seconds > 0);
        let scope_ok = data.text("scope").is_some_and(|scope| scope.split(' ').any(|part| part == "personal_agent"));
        if status != 200
            || !object(&data)
            || flow.as_ref().is_some_and(|flow| data.text("state") != Some(&flow.state))
            || ["refresh_token", "client_secret", "id_token"].iter().any(|key| data.has(key))
            || !token.is_some_and(|token| token.len() <= 8192 && TOKEN.is_match(token))
            || !data.text("token_type").is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
            || !scope_ok
            || expires_in.is_none()
        {
            return Err(invalid());
        }
        Ok(Some(Access {
            session: session.to_owned(),
            token: token.unwrap_or("").to_owned(),
            expires: issued + expires_in.unwrap_or(0) * 1000,
            capabilities: data
                .at("capabilities")
                .as_array()
                .map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            tools: HashSet::new(),
            can_pay: false,
            can_grant: false,
        }))
    }

    async fn authorize(&self, session: &str) -> Done<Option<Access>> {
        let flow = self.inner.lock().pending.clone();
        let current = self.inner.lock().access.take();
        let step = async {
            let access = match current {
                Some(access) if access.session == session && access.expires > self.now() + 30_000 => Some(access),
                _ => self.issue(session).await?,
            };
            let Some(access) = access else { return Ok(None) };
            let same = match &flow {
                Some(flow) => self.inner.lock().pending.as_ref().map(|pending| pending.id) == Some(flow.id),
                None => self.session()?.as_deref() == Some(session),
            };
            if !same {
                return Err(reconnect());
            }
            self.rpc(&access.token, "tools/call", json!({"name": "get_account", "arguments": {}}), None).await?;
            if let Some(flow) = &flow {
                let config = self.config.clone().ok_or_else(reconnect)?;
                if self.inner.lock().pending.as_ref().map(|pending| pending.id) != Some(flow.id) || flow.expires <= self.now() || self.session()?.is_some() {
                    return Err(reconnect());
                }
                let saved = json!({"clientId": config.client_id, "base": config.base, "session": session});
                let about = {
                    let mut about = bk_base::Map::new();
                    about.insert("owner".into(), "shop-wallet".into());
                    about.insert("kind".into(), "oauth".into());
                    about.insert("label".into(), "Shop sign-in".into());
                    about
                };
                self.open_vault()?
                    .put(ENTRY, &bk_base::js::stringify(&saved), about)
                    .map_err(|error| failure("vault_locked", error.message().to_owned(), None))?;
                self.inner.lock().pending = None;
            }
            Ok(Some(access))
        };
        let access = match step.await {
            Ok(Some(access)) => access,
            Ok(None) => return Ok(None),
            Err(error) => {
                if let Some(flow) = &flow {
                    if self.inner.lock().pending.as_ref().map(|pending| pending.id) == Some(flow.id) {
                        let _ = self.drop_session().await;
                    }
                } else if error.status == Some(401) && self.session().ok().flatten().as_deref() == Some(session) {
                    let _ = self.drop_session().await;
                }
                if error.status == Some(401) {
                    return Ok(None);
                }
                return Err(error);
            }
        };
        let tools = self.discover(&access.token).await?;
        if self.session()?.as_deref() != Some(session) || access.expires <= self.now() {
            return Err(reconnect());
        }
        let checkout = ["create_checkout", "get_checkout", "complete_checkout"].iter().all(|name| tools.contains(*name));
        let can_pay = checkout && access.capabilities.contains("complete_checkout");
        let can_grant =
            checkout && tools.contains("get_account") && tools.contains("create_spend_permission") && access.capabilities.contains("create_spend_permission");
        let ready = Access { tools, can_pay, can_grant, ..access };
        self.inner.lock().access = Some(ready.clone());
        Ok(Some(ready))
    }

    async fn ready(&self, session: &str, verify: bool) -> Done<Option<Access>> {
        let seen = {
            let inner = self.inner.lock();
            if !verify && let Some(access) = inner.access.as_ref().filter(|access| access.session == session && access.expires > self.now() + 30_000) {
                return Ok(Some(access.clone()));
            }
            inner.finished
        };
        let _one = self.gate.lock().await;
        let shared = {
            let inner = self.inner.lock();
            inner.last.as_ref().filter(|(finished_for, _)| finished_for == session && inner.finished != seen).map(|(_, result)| result.clone())
        };
        if let Some(result) = shared {
            return result;
        }
        let result = self.authorize(session).await;
        let mut inner = self.inner.lock();
        inner.finished += 1;
        inner.last = Some((session.to_owned(), result.clone()));
        result
    }

    /// Whether Shop is connected, and what it lets Botkins do.
    pub async fn status(&self) -> Result<Standing> {
        Ok(self.standing().await?)
    }

    async fn standing(&self) -> Done<Standing> {
        let off = Standing { connected: false, can_connect: true, can_pay: false, can_grant: false };
        if self.config.is_none() || self.vault.is_locked() {
            return Ok(Standing { can_connect: false, ..off });
        }
        let expired = self.inner.lock().pending.as_ref().is_some_and(|flow| flow.expires <= self.now());
        if expired {
            self.drop_session().await?;
            return Err(failure("expired", "Shop sign-in expired. Connect again.", None));
        }
        let pending = self.inner.lock().pending.as_ref().and_then(|flow| flow.session.clone());
        let session = match pending {
            Some(session) => Some(session),
            None => self.session()?,
        };
        let Some(session) = session else { return Ok(Standing { can_connect: self.available().await, ..off }) };
        match self.ready(&session, true).await? {
            None => Ok(off),
            Some(access) => Ok(Standing { connected: true, can_connect: true, can_pay: access.can_pay, can_grant: access.can_grant }),
        }
    }

    /// Calls one of Shop's tools. A call that is told to stop is dropped at `deadline`.
    pub async fn call(&self, name: &str, args: Value, deadline: Option<Duration>) -> Result<Value> {
        Ok(self.invoke(name, args, deadline).await?)
    }

    async fn invoke(&self, name: &str, args: Value, deadline: Option<Duration>) -> Done<Value> {
        let session = if self.config.is_some() { self.session()? } else { None };
        let Some(session) = session else { return Err(reconnect()) };
        let access = match deadline {
            Some(limit) => tokio::time::timeout(limit, self.ready(&session, false)).await.map_err(|_| timed_out())??,
            None => self.ready(&session, false).await?,
        };
        let Some(access) = access.filter(|_| self.session().ok().flatten().as_deref() == Some(session.as_str())) else { return Err(reconnect()) };
        if !access.tools.contains(name) || (name == "complete_checkout" && !access.can_pay) || (name == "create_spend_permission" && !access.can_grant) {
            return Err(failure("unavailable", "Shop has not enabled that tool for this connection.", None));
        }
        let result = self.rpc(&access.token, "tools/call", json!({"name": name, "arguments": args}), deadline).await;
        if let Err(error) = &result {
            // Refresh for the next request only. Never repeat an attempted write, even on 401.
            if error.status == Some(401) {
                let mut inner = self.inner.lock();
                if inner.access.as_ref().is_some_and(|held| held.token == access.token) {
                    inner.access = None;
                }
            }
        }
        result
    }
}

/// What the shop wallet needs of Shop's service. `ShopClient` is it; a test can give another.
pub trait ShopService: Send + Sync {
    fn status(&self) -> crate::host::Fut<'_, Result<Standing>>;
    fn call<'a>(&'a self, name: &'a str, args: Value, deadline: Option<Duration>) -> crate::host::Fut<'a, Result<Value>>;
    fn connect(&self) -> crate::host::Fut<'_, Result<Value>>;
    fn disconnect(&self) -> crate::host::Fut<'_, Result<()>>;
    fn close(&self);
}

impl ShopService for ShopClient {
    fn status(&self) -> crate::host::Fut<'_, Result<Standing>> {
        Box::pin(ShopClient::status(self))
    }
    fn call<'a>(&'a self, name: &'a str, args: Value, deadline: Option<Duration>) -> crate::host::Fut<'a, Result<Value>> {
        Box::pin(ShopClient::call(self, name, args, deadline))
    }
    fn connect(&self) -> crate::host::Fut<'_, Result<Value>> {
        Box::pin(ShopClient::connect(self))
    }
    fn disconnect(&self) -> crate::host::Fut<'_, Result<()>> {
        Box::pin(ShopClient::disconnect(self))
    }
    fn close(&self) {
        ShopClient::close(self);
    }
}
