//! The client of Link, the person's wallet service (`LinkWallet` of `link-wallet.mjs`).
//!
//! It owns the sign-in (OAuth device flow with a public client id, no client secret), the tokens in
//! the vault, the calls to Link's API with the refresh of an expired token, the spend requests, and
//! the audit log. Tokens never leave this module except as the header of a request to Link.

use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Value, js, json, uuid};
use bk_core::Vault;
use parking_lot::Mutex;
use tokio::sync::{Mutex as Gate, Notify};
use tokio_util::sync::CancellationToken;

use crate::{
    host::Fut,
    http::{Http, Request},
    redact::{clean_line, clean_text, normalize_card_brand, redact, redact_text},
    terms::{
        self, LINK_APPROVAL_HOSTS, LINK_EXTERNAL_HOSTS, LINK_STATUSES, LINK_VERIFICATION_HOSTS, MAX_USD_SPEND_CENTS, VALID_CREDENTIAL_TYPES,
        check_spend_eligibility, check_spend_request_terms, extract_api_error, extract_oauth_error_code, is_loopback_base_url, masked_funding_source,
        normalize_user_info, sanitize_spend_request, should_continue_polling, terms_mismatch_log, validate_link_external_url, validate_spend_request_input,
    },
};

pub const DEFAULT_AUTH_BASE_URL: &str = "https://login.link.com";
pub const DEFAULT_API_BASE_URL: &str = "https://api.link.com";
/// The public OAuth client of Botkins.
pub const DEFAULT_LINK_CLIENT_ID: &str = "lwlpk_U7Qy7ThG69STZk";
pub const DEFAULT_LINK_SCOPE: &str = "userinfo:read payment_methods.agentic";

const EXPIRY_BUFFER_MS: i64 = 60_000;
const VAULT_OWNER: &str = "link-wallet";
const TOKEN_VAULT_ID: &str = "link-wallet-tokens";
const STATE_FILE: &str = "link-wallet.json";
const AUDIT_FILE: &str = "payments-audit.jsonl";
const MAX_AUDIT_ENTRIES: usize = 500;

/// What a signal is: the one that stops a call when it is cancelled.
pub type Signal = CancellationToken;

/// A refusal of Link, or of this module before Link is asked.
#[derive(Clone, Debug, PartialEq)]
pub struct LinkError {
    pub code: String,
    pub message: String,
    pub status: Option<u16>,
    pub details: Option<Box<Value>>,
}

impl LinkError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_owned(), message: message.into(), status: None, details: None }
    }

    fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    fn with_details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }
}

impl From<LinkError> for Error {
    fn from(error: LinkError) -> Self {
        Error::coded(error.code, error.message)
    }
}

impl From<Error> for LinkError {
    fn from(error: Error) -> Self {
        Self { code: error.code().unwrap_or("link_error").to_owned(), message: error.message().to_owned(), status: None, details: None }
    }
}

type Done<T> = std::result::Result<T, LinkError>;

/// Who waits for a spend request to change, each with the number it was given.
type Waiters = Vec<(u64, Arc<Notify>)>;

/// What happens around the wallet that the host wants to know of.
pub trait LinkEvents: Send + Sync {
    /// The public state of the connection changed.
    fn changed(&self) {}
    /// Sign-in succeeded and the tokens are kept.
    fn connected(&self) {}
    /// The tokens were wiped.
    fn disconnected(&self) {}
    /// The host's summary of the payments tool policy.
    fn tool_policy(&self) -> Option<Value> {
        None
    }
    /// A line for a diagnostic log. Never holds a secret.
    fn log(&self, _line: &str) {}
}

/// Events nobody listens to.
pub struct NoEvents;
impl LinkEvents for NoEvents {}

/// What the wallet is made from.
pub struct LinkConfig {
    pub dir: PathBuf,
    pub vault: Arc<dyn Vault>,
    pub http: Arc<dyn Http>,
    pub auth_base_url: Option<String>,
    pub api_base_url: Option<String>,
    pub client_id: Option<String>,
    pub client_name: Option<String>,
    /// This computer's name, for the label of the connection in Link.
    pub host_name: String,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub events: Arc<dyn LinkEvents>,
}

#[derive(Clone, Debug)]
struct Pending {
    id: String,
    device_code: String,
    user_code: String,
    verification_url: Option<String>,
    verification_url_complete: Option<String>,
    expires_at: i64,
    interval_sec: i64,
    status: &'static str,
    error: Option<String>,
}

/// What to do on the way of a poll.
pub trait PollHooks: Send + Sync {
    /// Every read of the request. A refusal ends the poll with that error.
    fn update<'a>(&'a self, _request: &'a Value) -> Fut<'a, Done<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Link wants the person somewhere and will carry on when they are back. Once for each place. A
    /// refusal ends the poll with that error.
    fn auto_resume<'a>(&'a self, _action: &'a Value, _request: &'a Value) -> Fut<'a, Done<()>> {
        Box::pin(async { Ok(()) })
    }
}

/// How a poll goes on.
#[derive(Clone, Default)]
pub struct PollOptions {
    pub interval: Option<Duration>,
    pub max_attempts: u32,
    pub timeout: Option<Duration>,
    pub signal: Option<Signal>,
}

/// How a poll ended.
#[derive(Clone, Debug, PartialEq)]
pub struct Polled {
    pub timed_out: bool,
    pub aborted: bool,
    pub request: Option<Value>,
}

type Listener = Arc<dyn Fn(Option<&str>) + Send + Sync>;

/// The Link wallet.
pub struct LinkWallet {
    dir: PathBuf,
    vault: Arc<dyn Vault>,
    http: Arc<dyn Http>,
    auth_base: String,
    api_base: String,
    client_id: String,
    client_name: String,
    host_name: String,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    events: Arc<dyn LinkEvents>,
    meta: Mutex<Map>,
    pending: Mutex<Option<Pending>>,
    /// Held while a refresh is under way; the others wait and share what it found.
    refreshing: Gate<()>,
    refreshed: AtomicU64,
    last_refresh: Mutex<Option<Done<String>>>,
    waits: Mutex<HashMap<String, Waiters>>,
    wait_ids: AtomicU64,
    listeners: Mutex<Vec<(u64, Listener)>>,
}

fn normalize_base(raw: Option<&str>, fallback: &str) -> String {
    let text = raw.map(js::trim).filter(|text| !text.is_empty()).unwrap_or(fallback);
    text.trim_end_matches('/').to_owned()
}

fn plain(value: &Value) -> bool {
    value.is_object()
}

fn form(params: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new()).extend_pairs(params.iter().copied()).finish()
}

fn encode(text: &str) -> String {
    js::encode_component(text)
}

impl LinkWallet {
    pub fn new(config: LinkConfig) -> Result<Self, Error> {
        let LinkConfig { dir, vault, http, auth_base_url, api_base_url, client_id, client_name, host_name, now, events } = config;
        let client_id = client_id.as_deref().map(js::trim).filter(|id| !id.is_empty()).unwrap_or(DEFAULT_LINK_CLIENT_ID).to_owned();
        let name = clean_text(client_name.as_deref().unwrap_or("Botkins"), 60);
        let wallet = Self {
            meta: Mutex::new(Self::load_meta(&dir)),
            auth_base: normalize_base(auth_base_url.as_deref(), DEFAULT_AUTH_BASE_URL),
            api_base: normalize_base(api_base_url.as_deref(), DEFAULT_API_BASE_URL),
            client_id,
            client_name: if name.is_empty() { "Botkins".to_owned() } else { name },
            host_name,
            dir,
            vault,
            http,
            now,
            events,
            pending: Mutex::new(None),
            refreshing: Gate::new(()),
            refreshed: AtomicU64::new(0),
            last_refresh: Mutex::new(None),
            waits: Mutex::new(HashMap::new()),
            wait_ids: AtomicU64::new(0),
            listeners: Mutex::new(Vec::new()),
        };
        Ok(wallet)
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn state_file(&self) -> PathBuf {
        self.dir.join(STATE_FILE)
    }

    fn audit_file(&self) -> PathBuf {
        self.dir.join(AUDIT_FILE)
    }

    fn load_meta(dir: &Path) -> Map {
        fs::read_to_string(dir.join(STATE_FILE))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default()
    }

    /// A line for the diagnostic log. Never holds a secret.
    pub fn log(&self, line: &str) {
        self.events.log(line);
    }

    /// Whether this wallet may open pages on the machine itself (a test server).
    pub fn allows_loopback_external_urls(&self) -> bool {
        is_loopback_base_url(&self.auth_base) || is_loopback_base_url(&self.api_base)
    }

    fn assert_unlocked(&self, message: &str) -> Done<()> {
        if self.vault.is_locked() { Err(LinkError::new("vault_locked", message)) } else { Ok(()) }
    }

    fn save_meta(&self) {
        let safe = {
            let meta = self.meta.lock();
            let mut safe = Map::new();
            safe.put("connected", json::truthy(meta.get("connected").unwrap_or(&Value::Null)));
            for key in
                ["tokenRef", "email", "name", "scope", "connectedAt", "defaultSpendRequestCurrency", "spendLimits", "verificationRequirement", "lastCheckedAt"]
            {
                if let Some(value) = meta.get(key).filter(|value| json::truthy(value)) {
                    safe.put(key, value.clone());
                }
            }
            Value::Object(safe)
        };
        let _ = fs::create_dir_all(&self.dir);
        #[cfg(unix)]
        let _ = fs::set_permissions(&self.dir, std::os::unix::fs::PermissionsExt::from_mode(0o700));
        let (file, temp) = (self.state_file(), self.dir.join(format!("{STATE_FILE}.tmp")));
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        if options.open(&temp).and_then(|mut handle| handle.write_all(js::stringify_indented(&safe, 2).as_bytes())).is_ok() {
            let _ = fs::rename(&temp, &file);
        }
        self.events.changed();
    }

    fn token_ref(&self) -> String {
        self.meta
            .lock()
            .get("tokenRef")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map_or_else(|| format!("vault:{TOKEN_VAULT_ID}"), str::to_owned)
    }

    fn vault_id(reference: &str) -> &str {
        reference.strip_prefix("vault:").unwrap_or(reference)
    }

    fn read_tokens(&self) -> Option<Value> {
        let raw = self.vault.get(Self::vault_id(&self.token_ref()))?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let usable = parsed.text("access_token").is_some_and(|token| !token.is_empty());
        usable.then_some(parsed)
    }

    fn write_tokens(&self, tokens: &Value) -> Done<()> {
        let expires_at = match tokens.get("expires_at").filter(|value| !value.is_null()) {
            Some(at) => at.clone(),
            None if json::truthy(tokens.at("expires_in")) => json!(self.now() as f64 + js::to_number(tokens.at("expires_in")) * 1000.0),
            None => Value::Null,
        };
        let scope = tokens.text("scope").filter(|scope| !scope.is_empty()).unwrap_or(DEFAULT_LINK_SCOPE);
        let payload = json!({
            "access_token": tokens.at("access_token").clone(),
            "refresh_token": tokens.get("refresh_token").filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null),
            "token_type": tokens.text("token_type").filter(|kind| !kind.is_empty()).unwrap_or("Bearer"),
            "expires_at": expires_at,
            "scope": scope,
        });
        let mut about = Map::new();
        about.put("label", "Link Wallet OAuth");
        about.put("kind", "oauth");
        about.put("owner", VAULT_OWNER);
        self.vault.put(TOKEN_VAULT_ID, &js::stringify(&payload), about).map_err(LinkError::from)?;
        {
            let mut meta = self.meta.lock();
            meta.put("tokenRef", format!("vault:{TOKEN_VAULT_ID}"));
            meta.put("connected", true);
            let kept = tokens
                .text("scope")
                .filter(|scope| !scope.is_empty())
                .map(str::to_owned)
                .or_else(|| meta.get("scope").and_then(Value::as_str).filter(|scope| !scope.is_empty()).map(str::to_owned))
                .unwrap_or_else(|| DEFAULT_LINK_SCOPE.to_owned());
            meta.put("scope", kept);
            if !meta.get("connectedAt").is_some_and(json::truthy) {
                meta.put("connectedAt", self.now());
            }
        }
        self.save_meta();
        Ok(())
    }

    fn clear_tokens(&self) {
        self.vault.remove(Self::vault_id(&self.token_ref()));
        self.vault.remove(TOKEN_VAULT_ID);
        *self.meta.lock() = Map::new();
        self.save_meta();
        self.events.disconnected();
    }

    /// Whether Link is signed in and its tokens can be read.
    pub fn is_connected(&self) -> bool {
        !self.vault.is_locked() && self.meta.lock().get("connected").is_some_and(json::truthy) && self.read_tokens().is_some()
    }

    fn pending_view(&self) -> Value {
        match self.pending.lock().as_ref().filter(|pending| pending.expires_at > self.now()) {
            Some(pending) => {
                let mut out = Map::new();
                out.put("id", pending.id.clone());
                out.put("userCode", pending.user_code.clone());
                out.put("verificationUrl", pending.verification_url.clone().map_or(Value::Null, Value::from));
                out.put("verificationUrlComplete", pending.verification_url_complete.clone().map_or(Value::Null, Value::from));
                out.put("expiresAt", pending.expires_at);
                out.put("intervalSec", pending.interval_sec);
                out.put("status", pending.status);
                if let Some(error) = pending.error.as_ref().filter(|error| !error.is_empty()) {
                    out.put("error", error.clone());
                }
                Value::Object(out)
            }
            None => Value::Null,
        }
    }

    /// The state of the connection, safe for the screen, the phone, the relay and the command line:
    /// never an access token, a refresh token or a device code.
    pub fn public_status(&self) -> Value {
        let pending = self.pending_view();
        let policy = self.events.tool_policy().filter(json::truthy);
        let mut out = Map::new();
        if self.vault.is_locked() {
            out.put("connected", false);
            out.put("vaultLocked", true);
            out.put("pending", pending);
            if let Some(policy) = policy {
                out.put("toolPolicy", policy);
            }
            return Value::Object(out);
        }
        let connected = self.meta.lock().get("connected").is_some_and(json::truthy) && self.read_tokens().is_some();
        out.put("connected", connected);
        if connected {
            let meta = self.meta.lock();
            let or_null = |key: &str| meta.get(key).filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
            out.put("email", or_null("email"));
            out.put("name", or_null("name"));
            out.put("scope", meta.get("scope").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::from(DEFAULT_LINK_SCOPE)));
            out.put("connectedAt", or_null("connectedAt"));
            out.put("defaultCurrency", meta.get("defaultSpendRequestCurrency").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::from("usd")));
            out.put("spendLimits", or_null("spendLimits"));
            out.put("verificationRequirement", or_null("verificationRequirement"));
            out.put("lastCheckedAt", or_null("lastCheckedAt"));
        }
        out.put("pending", pending);
        if let Some(policy) = policy {
            out.put("toolPolicy", policy);
        }
        Value::Object(out)
    }

    /// The public state, with Link asked again when `refresh` is set.
    pub async fn status(&self, refresh: bool) -> Value {
        if refresh
            && self.is_connected()
            && let Err(error) = self.get_user_info(None).await
        {
            let mut out = self.public_status();
            out.put("error", error.message);
            return out;
        }
        self.public_status()
    }

    async fn post_auth_form(&self, path: &str, params: &[(&str, &str)]) -> Done<(u16, Value, String)> {
        let url = format!("{}{path}", self.auth_base);
        let request = Request::new("POST", url).header("Content-Type", "application/x-www-form-urlencoded").body(form(params).into_bytes());
        let reply =
            self.http.send(request).await.map_err(|_| LinkError::new("network_error", format!("Could not reach Link auth server at {}.", self.auth_base)))?;
        let raw = reply.text();
        Ok((reply.status, serde_json::from_slice(&reply.body).unwrap_or(Value::Null), raw))
    }

    /// Starts the sign-in on the person's phone or computer. The answer holds only what the person
    /// needs to see: where to go and the code to type, never the device code.
    pub async fn start_connect(&self, scope: Option<&str>) -> Done<Value> {
        if self.vault.is_locked() {
            return Err(LinkError::new("vault_locked", "Unlock or reset the Botkins credential vault before connecting Link."));
        }
        let label = format!("{} on {}", self.client_name, self.host_name);
        let scope = scope.filter(|scope| !scope.is_empty()).unwrap_or(DEFAULT_LINK_SCOPE);
        let (status, data, raw) = self
            .post_auth_form(
                "/device/code",
                &[("client_id", &self.client_id), ("scope", scope), ("connection_label", &label), ("client_hint", &self.client_name)],
            )
            .await?;
        if !(200..300).contains(&status) || !plain(&data) || data.text("device_code").is_none() {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "device_auth_start_failed".to_owned());
            return Err(LinkError::new(&code, format!("Could not start Link sign-in ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        let number = |key: &str| js::to_number(data.at(key));
        let expires_in = {
            let n = number("expires_in");
            if n.is_nan() || n == 0.0 { 600.0 } else { n }.max(60.0)
        };
        let interval = {
            let n = number("interval");
            if n.is_nan() || n == 0.0 { 5.0 } else { n }.max(1.0)
        };
        let loopback = is_loopback_base_url(&self.auth_base);
        let pick = |a: &str, b: &str| -> Value {
            [data.get(a), data.get(b)].into_iter().flatten().find(|value| json::truthy(value)).cloned().unwrap_or_else(|| Value::from(""))
        };
        let url = validate_link_external_url(&pick("verification_uri", "verification_url"), &LINK_VERIFICATION_HOSTS, loopback, true)?;
        let complete_raw = pick("verification_uri_complete", "verification_url_complete");
        let complete =
            if json::truthy(&complete_raw) { validate_link_external_url(&complete_raw, &LINK_VERIFICATION_HOSTS, loopback, true)? } else { url.clone() };
        let user_code = if json::truthy(data.at("user_code")) { js::string(data.at("user_code")) } else { String::new() };
        let pending = Pending {
            id: uuid(),
            device_code: data.text("device_code").unwrap_or("").to_owned(),
            user_code,
            verification_url: url,
            verification_url_complete: complete,
            expires_at: self.now() + (expires_in * 1000.0) as i64,
            interval_sec: interval as i64,
            status: "pending",
            error: None,
        };
        *self.pending.lock() = Some(pending.clone());
        self.events.changed();
        let mut out = Map::new();
        out.put("id", pending.id);
        out.put("userCode", pending.user_code);
        out.put("verificationUrl", pending.verification_url.map_or(Value::Null, Value::from));
        out.put("verificationUrlComplete", pending.verification_url_complete.map_or(Value::Null, Value::from));
        out.put("expiresAt", pending.expires_at);
        out.put("intervalSec", pending.interval_sec);
        out.put("status", pending.status);
        Ok(Value::Object(out))
    }

    /// Looks once at the sign-in that is under way: pending, connected, expired, denied or error.
    pub async fn poll_connect(&self, id: Option<&str>) -> Done<Value> {
        self.assert_unlocked("Unlock or reset the Botkins credential vault before finishing Link sign-in.")?;
        let pending = self.pending.lock().clone().filter(|pending| id.is_none_or(|id| id.is_empty() || pending.id == id));
        let Some(pending) = pending else {
            let status = if self.is_connected() { "connected" } else { "idle" };
            return Ok(json!({"status": status, "wallet": self.public_status()}));
        };
        if self.now() >= pending.expires_at {
            *self.pending.lock() = None;
            self.events.changed();
            return Ok(json!({"status": "expired", "error": "Device code expired. Start Link sign-in again.", "wallet": self.public_status()}));
        }
        let (status, data, raw) = self
            .post_auth_form(
                "/device/token",
                &[("grant_type", "urn:ietf:params:oauth:grant-type:device_code"), ("device_code", &pending.device_code), ("client_id", &self.client_id)],
            )
            .await?;
        if (200..300).contains(&status) && plain(&data) && data.text("access_token").is_some() {
            *self.pending.lock() = None;
            self.write_tokens(&data)?;
            self.events.connected();
            let _ = self.get_user_info(None).await;
            return Ok(json!({"status": "connected", "wallet": self.public_status()}));
        }
        if status == 400 {
            match extract_oauth_error_code(&data).as_deref() {
                Some("authorization_pending") => return Ok(json!({"status": "pending", "intervalSec": pending.interval_sec, "wallet": self.public_status()})),
                Some("slow_down") => {
                    let slower = (pending.interval_sec + 5).min(30);
                    if let Some(held) = self.pending.lock().as_mut().filter(|held| held.id == pending.id) {
                        held.interval_sec = slower;
                    }
                    return Ok(json!({"status": "pending", "intervalSec": slower, "wallet": self.public_status()}));
                }
                Some("expired_token") => {
                    *self.pending.lock() = None;
                    self.events.changed();
                    return Ok(json!({"status": "expired", "error": "Device code expired. Start Link sign-in again.", "wallet": self.public_status()}));
                }
                Some("access_denied" | "authorization_failed") => {
                    *self.pending.lock() = None;
                    self.events.changed();
                    return Ok(json!({"status": "denied", "error": "Link authorization was declined.", "wallet": self.public_status()}));
                }
                _ => {}
            }
        }
        let message = format!("Link sign-in poll failed ({status}): {}", extract_api_error(&data, &raw));
        *self.pending.lock() = None;
        self.events.changed();
        Ok(json!({"status": "error", "error": message, "wallet": self.public_status()}))
    }

    /// Gives up the sign-in that is under way.
    pub fn cancel_connect(&self) -> Value {
        if self.pending.lock().take().is_none() {
            return json!({"cancelled": false});
        }
        self.events.changed();
        json!({"cancelled": true})
    }

    /// Tells everything that waits on a spend request that it is cancelled now, before Link is asked.
    fn announce_cancellation(&self, id: Option<&str>) {
        let listeners: Vec<Listener> = self.listeners.lock().iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            listener(id);
        }
    }

    /// Hears of a cancellation (`Some(id)`) or a disconnect (`None`) before the network is asked.
    /// Drop the returned handle's id with [`LinkWallet::forget_spend_cancellation`].
    pub fn on_spend_cancellation(&self, listener: Listener) -> u64 {
        let id = self.wait_ids.fetch_add(1, Ordering::SeqCst);
        self.listeners.lock().push((id, listener));
        id
    }

    pub fn forget_spend_cancellation(&self, id: u64) {
        self.listeners.lock().retain(|(held, _)| *held != id);
    }

    /// Revokes the tokens at Link and wipes them here. The wipe happens whatever Link answers.
    pub async fn disconnect(&self) -> Done<Value> {
        self.announce_cancellation(None);
        self.assert_unlocked("Unlock or reset the Botkins credential vault before disconnecting Link.")?;
        *self.pending.lock() = None;
        let tokens = self.read_tokens();
        let to_revoke = tokens
            .as_ref()
            .and_then(|tokens| [tokens.get("refresh_token"), tokens.get("access_token")].into_iter().flatten().find(|token| json::truthy(token)))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut revoked = false;
        if let Some(token) = to_revoke
            && let Ok((status, _, _)) = self.post_auth_form("/device/revoke", &[("client_id", &self.client_id), ("token", &token)]).await
        {
            revoked = (200..300).contains(&status);
        }
        self.clear_tokens();
        let mut out = Map::new();
        out.put("disconnected", true);
        out.put("revoked", revoked);
        if let Some(policy) = self.events.tool_policy().filter(json::truthy) {
            out.put("toolPolicy", policy);
        }
        Ok(Value::Object(out))
    }

    /// A valid access token, refreshed (and the refresh token rotated) before it expires. Callers that
    /// need a refresh at the same time share one, so a rotating refresh token is never spent twice.
    pub async fn access_token(&self, force: Option<&str>, always: bool) -> Done<String> {
        self.assert_unlocked("Unlock or reset the Botkins credential vault before accessing Link.")?;
        let forced = always || force.is_some();
        if forced {
            if let Ok(guard) = self.refreshing.try_lock() {
                drop(guard);
            } else {
                // Someone is refreshing: take what they find.
                let _wait = self.refreshing.lock().await;
                if let Some(result) = self.last_refresh.lock().clone() {
                    return result;
                }
            }
        }
        let tokens = self.read_tokens().ok_or_else(|| {
            LinkError::new("not_connected", "Link wallet is not connected. Connect Link in Settings › Credentials or run `botkins payments connect`.")
        })?;
        let expired = tokens.get("expires_at").filter(|at| !at.is_null()).is_some_and(|at| self.now() as f64 >= js::to_number(at) - EXPIRY_BUFFER_MS as f64);
        let current = tokens.text("access_token").unwrap_or("").to_owned();
        if let Some(stale) = force
            && current != stale
            && !expired
        {
            return Ok(current);
        }
        if !always && !expired {
            return Ok(current);
        }
        let Some(refresh) = tokens.text("refresh_token").filter(|token| !token.is_empty()).map(str::to_owned) else {
            return Err(LinkError::new("session_expired", "Link session expired and has no refresh token. Reconnect Link in Settings › Credentials."));
        };
        let seen = self.refreshed.load(Ordering::SeqCst);
        let guard = self.refreshing.lock().await;
        if self.refreshed.load(Ordering::SeqCst) != seen
            && let Some(result) = self.last_refresh.lock().clone()
        {
            return result;
        }
        let result = self.do_refresh(&refresh).await;
        self.refreshed.fetch_add(1, Ordering::SeqCst);
        *self.last_refresh.lock() = Some(result.clone());
        drop(guard);
        result
    }

    async fn do_refresh(&self, refresh_token: &str) -> Done<String> {
        self.assert_unlocked("Unlock or reset the Botkins credential vault before refreshing Link.")?;
        let (status, data, raw) =
            self.post_auth_form("/device/token", &[("grant_type", "refresh_token"), ("refresh_token", refresh_token), ("client_id", &self.client_id)]).await?;
        if !(200..300).contains(&status) || !plain(&data) || data.text("access_token").is_none() {
            let code = extract_oauth_error_code(&data);
            if code.as_deref() == Some("invalid_grant") {
                self.clear_tokens();
                return Err(
                    LinkError::new("invalid_grant", "Link authorization was revoked or expired. Reconnect Link in Settings › Credentials.").with_status(status)
                );
            }
            return Err(LinkError::new(
                code.as_deref().unwrap_or("refresh_failed"),
                format!("Could not refresh Link session ({status}): {}", extract_api_error(&data, &raw)),
            )
            .with_status(status));
        }
        // The rotated refresh token is kept at once, and the old one only if Link sent no new one.
        let mut kept = data.clone();
        if !json::truthy(data.at("refresh_token")) {
            kept.put("refresh_token", refresh_token);
        }
        self.write_tokens(&kept)?;
        Ok(data.text("access_token").unwrap_or("").to_owned())
    }

    async fn api_fetch(
        &self,
        method: &'static str,
        path: &str,
        body: Option<&Value>,
        query: &[(&str, String)],
        signal: Option<&Signal>,
    ) -> Done<(u16, Value, String)> {
        let mut url = url::Url::parse(&format!("{}{path}", self.api_base))
            .map_err(|_| LinkError::new("network_error", format!("Link API request failed ({method} {path}).")))?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().map(|(key, value)| (*key, value.as_str())));
        }
        let exec = |token: String| {
            let mut request = Request::new(method, url.to_string()).header("Authorization", format!("Bearer {token}"));
            if let Some(body) = body {
                request = request.header("Content-Type", "application/json").body(js::stringify(body).into_bytes());
            }
            let failed = || LinkError::new("network_error", format!("Link API request failed ({method} {path})."));
            async move {
                let sent = self.http.send(request);
                let reply = match signal {
                    Some(signal) => tokio::select! { () = signal.cancelled() => return Err(failed()), reply = sent => reply },
                    None => sent.await,
                };
                let reply = reply.map_err(|_| failed())?;
                let raw = reply.text();
                Ok((reply.status, serde_json::from_slice(&reply.body).unwrap_or(Value::Null), raw))
            }
        };
        let token = self.access_token(None, false).await?;
        let first = exec(token.clone()).await?;
        if first.0 == 401 {
            let token = self.access_token(Some(&token), true).await?;
            return exec(token).await;
        }
        Ok(first)
    }

    /// Link's view of the account: who, with which limits and which verification. Kept in the public
    /// state.
    pub async fn get_user_info(&self, signal: Option<&Signal>) -> Done<Value> {
        let (status, data, raw) = self.api_fetch("GET", "/userinfo", None, &[], signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "userinfo_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to retrieve Link user info ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        let normalized = normalize_user_info(&data, self.allows_loopback_external_urls())?.unwrap_or_else(|| json!({}));
        {
            let mut meta = self.meta.lock();
            for (key, from) in [("email", "email"), ("name", "name"), ("defaultSpendRequestCurrency", "defaultSpendRequestCurrency")] {
                meta.put(key, normalized.get(from).cloned().unwrap_or(Value::Null));
            }
            meta.put("spendLimits", normalized.get("spendLimits").filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null));
            meta.put("verificationRequirement", normalized.get("verificationRequirement").filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null));
            meta.put("lastCheckedAt", self.now());
        }
        self.save_meta();
        Ok(data)
    }

    /// An acknowledgement may hold only an id. It is read without asking for credentials, the read must
    /// stand on its own, and it can't repair a conflict.
    async fn resolve_acknowledgement(&self, ack: &Value, input: &Value, signal: Option<&Signal>, duplicate: bool) -> Option<Value> {
        let merchant = match input.text("credentialType") {
            Some("card") => "merchant_url",
            Some("shared_payment_token") => "network_id",
            _ => "merchant_account_id",
        };
        let needs = ["status", "amount", "currency", "credential_type", merchant].iter().any(|key| ack.get(key).is_none());
        if !needs || ack.text("id").is_none_or(|id| js::trim(id).is_empty()) {
            return Some(ack.clone());
        }
        let full = self.retrieve_spend_request(ack.text("id")?, &[], signal).await.ok().flatten()?;
        if full.text("id") != ack.text("id")
            || !full.text("status").is_some_and(|status| LINK_STATUSES.contains(&status))
            || !check_spend_request_terms(&full, input, duplicate).ok
        {
            return None;
        }
        let mut merged_for_check = full.clone();
        for (key, value) in ack.as_object().into_iter().flatten() {
            merged_for_check.put(key, value.clone());
        }
        if !check_spend_request_terms(&merged_for_check, input, false).ok {
            return None;
        }
        for key in ["merchant_name", "line_items", "totals", "delivery", "expires_at"] {
            if let (Some(a), Some(b)) = (ack.get(key).filter(|v| !v.is_null()), full.get(key).filter(|v| !v.is_null()))
                && js::stringify(a) != js::stringify(b)
            {
                return None;
            }
        }
        let mut merged = ack.clone();
        for (key, value) in full.as_object().into_iter().flatten() {
            merged.put(key, value.clone());
        }
        Some(merged)
    }

    /// Asks Link for a spend request, after the checks that can be made here.
    pub async fn create_spend_request(&self, raw_input: &Value, signal: Option<&Signal>) -> Done<Value> {
        let input = validate_spend_request_input(raw_input, false)?;
        let user_info = self.get_user_info(signal).await?;
        check_spend_eligibility(&user_info, js::to_number(input.at("amount")), input.text("currency").unwrap_or(""), self.allows_loopback_external_urls())?;
        let key = input.text("idempotencyKey").filter(|key| !key.is_empty()).map_or_else(|| format!("botkins_{}", uuid()), str::to_owned);
        let mut body = Map::new();
        body.put("credential_type", input.at("credentialType").clone());
        body.put("amount", input.at("amount").clone());
        body.put("currency", input.at("currency").clone());
        body.put("context", input.at("context").clone());
        body.put("idempotency_key", key.clone());
        if input.at("test") == &Value::Bool(true) {
            body.put("test", true);
        }
        match input.text("credentialType") {
            Some("card") => {
                body.put("merchant_name", input.at("merchantName").clone());
                body.put("merchant_url", input.at("merchantUrl").clone());
            }
            Some("shared_payment_token") => body.put("network_id", input.at("networkId").clone()),
            _ => body.put("merchant_account_id", input.at("merchantAccountId").clone()),
        }
        for (from, to) in [("lineItems", "line_items"), ("totals", "totals"), ("paymentDetails", "payment_details")] {
            if json::truthy(input.at(from)) {
                body.put(to, input.at(from).clone());
            }
        }
        let (status, data, raw) = self.api_fetch("POST", "/spend_requests", Some(&Value::Object(body)), &[], signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let duplicate = data.at("error").at("duplicate_spend_request");
            if plain(duplicate) && duplicate.text("id").is_some_and(|id| !js::trim(id).is_empty()) {
                let candidate = self.resolve_acknowledgement(duplicate, &input, signal, true).await;
                let candidate_value = candidate.clone().unwrap_or(Value::Null);
                let found = check_spend_request_terms(&candidate_value, &input, true);
                if !found.ok {
                    self.events.log(&terms_mismatch_log(&found, &candidate_value, &input, true));
                    return Err(LinkError::new(
                        "duplicate_spend_request_conflict",
                        "An existing spend request with this ID has conflicting or unverified payment terms.",
                    )
                    .with_status(409)
                    .with_details(json!({"field": found.field, "reason": found.reason})));
                }
                return Ok(json!({
                    "request": candidate_value.clone(),
                    "fundingSource": masked_funding_source(&user_info, &candidate_value, input.at("paymentDetails")).unwrap_or(Value::Null),
                    "idempotencyKey": key,
                    "duplicate": true,
                    "providerModeConfirmed": found.provider_mode_confirmed,
                }));
            }
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "create_spend_request_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to create spend request ({status}): {}", extract_api_error(&data, &raw)))
                .with_status(status)
                .with_details(redact(&data)));
        }
        let request = self.resolve_acknowledgement(&data, &input, signal, false).await;
        let request_value = request.clone().unwrap_or(Value::Null);
        let found = check_spend_request_terms(&request_value, &input, false);
        if !found.ok {
            self.events.log(&terms_mismatch_log(&found, &data, &input, false));
            return Err(LinkError::new("spend_request_terms_mismatch", "Link returned a spend request whose terms do not match the requested payment.")
                .with_status(409)
                .with_details(json!({"field": found.field, "reason": found.reason})));
        }
        Ok(json!({
            "request": request_value.clone(),
            "fundingSource": masked_funding_source(&user_info, &request_value, input.at("paymentDetails")).unwrap_or(Value::Null),
            "idempotencyKey": key,
            "duplicate": false,
            "providerModeConfirmed": found.provider_mode_confirmed,
        }))
    }

    fn clean_id(id: &str) -> Done<String> {
        let clean = clean_text(id, 120);
        if clean.is_empty() { Err(LinkError::new("invalid_id", "Spend request ID is required.")) } else { Ok(clean) }
    }

    /// Asks Link for the page where the person approves. The page must be Link's own.
    pub async fn request_approval(&self, id: &str, signal: Option<&Signal>) -> Done<Value> {
        let id = Self::clean_id(id)?;
        let (status, data, raw) = self.api_fetch("POST", &format!("/spend_requests/{}/request_approval", encode(&id)), None, &[], signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "request_approval_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to request approval ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        let raw_url = [data.get("approval_url"), data.get("approval_link")]
            .into_iter()
            .flatten()
            .find(|value| json::truthy(value))
            .cloned()
            .unwrap_or_else(|| Value::from(""));
        let url = validate_link_external_url(&raw_url, &LINK_APPROVAL_HOSTS, self.allows_loopback_external_urls(), true)?;
        let given = if json::truthy(data.at("id")) { js::string(data.at("id")) } else { id };
        Ok(json!({"id": given, "approvalUrl": url.map_or(Value::Null, Value::from)}))
    }

    /// One spend request, or nothing when Link has none. With `include` the credential comes back too,
    /// and a failure then says nothing of Link's own words.
    pub async fn retrieve_spend_request(&self, id: &str, include: &[&str], signal: Option<&Signal>) -> Done<Option<Value>> {
        let id = Self::clean_id(id)?;
        let wants_credential = include.iter().any(|item| VALID_CREDENTIAL_TYPES.contains(item));
        let query: Vec<(&str, String)> = if include.is_empty() { Vec::new() } else { vec![("include", include.join(","))] };
        let fetched = self.api_fetch("GET", &format!("/spend_requests/{}", encode(&id)), None, &query, signal).await;
        let (status, data, raw) = match fetched {
            Ok(reply) => reply,
            Err(error) if wants_credential => {
                return Err(match error.code.as_str() {
                    "not_connected" => LinkError::new("not_connected", "Link wallet is not connected."),
                    "vault_locked" => LinkError::new("vault_locked", "Vault is locked. Unlock Botkins to retrieve the approved payment credential."),
                    "token_refresh_failed" | "refresh_failed" | "invalid_grant" => LinkError::new(
                        if error.code == "invalid_grant" { "invalid_grant" } else { "token_refresh_failed" },
                        "Link wallet session could not be refreshed. Reconnect Link in Settings.",
                    ),
                    _ => LinkError::new("retrieve_spend_request_failed", "Link could not retrieve the approved payment credential."),
                });
            }
            Err(error) => return Err(error),
        };
        if status == 404 {
            return Ok(None);
        }
        if !(200..300).contains(&status) || !plain(&data) {
            if wants_credential {
                return Err(terms::credential_retrieve_error(status, &data).into());
            }
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "retrieve_spend_request_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to retrieve spend request ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        Ok(Some(data))
    }

    /// Changes a spend request that Link has not approved yet.
    pub async fn update_spend_request(&self, id: &str, patch: &Value, signal: Option<&Signal>) -> Done<Value> {
        let id = Self::clean_id(id)?;
        let mut body = Map::new();
        let currency = if json::truthy(patch.at("currency")) { js::string(patch.at("currency")).to_lowercase() } else { "usd".to_owned() };
        if let Some(raw) = patch.get("amount") {
            let amount = js::to_number(raw);
            if amount.fract() != 0.0 || amount.is_nan() || amount.is_infinite() || amount <= 0.0 {
                return Err(LinkError::new("invalid_amount", "Updated amount must be a positive integer."));
            }
            if currency == "usd" && amount > MAX_USD_SPEND_CENTS as f64 {
                return Err(LinkError::new("amount_exceeds_cap", format!("Amount exceeds maximum of {MAX_USD_SPEND_CENTS} cents USD.")));
            }
            let info = self.get_user_info(signal).await?;
            check_spend_eligibility(&info, amount, &currency, self.allows_loopback_external_urls())?;
            body.put("amount", amount as i64);
        }
        if patch.has("currency") {
            body.put("currency", currency);
        }
        let first = |a: &str, b: &str| crate::util::first(&[patch.get(a), patch.get(b)]).cloned();
        if let Some(url) = first("merchantUrl", "merchant_url") {
            body.put("merchant_url", clean_line(&url, 500));
        }
        if let Some(items) = first("lineItems", "line_items") {
            body.put("line_items", items);
        }
        if let Some(totals) = patch.get("totals") {
            body.put("totals", totals.clone());
        }
        if let Some(details) = first("paymentDetails", "payment_details") {
            body.put("payment_details", clean_line(&details, 120));
        }
        let (status, data, raw) = self.api_fetch("POST", &format!("/spend_requests/{}", encode(&id)), Some(&Value::Object(body)), &[], signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "update_spend_request_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to update spend request ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        Ok(data)
    }

    /// Cancels a spend request. Whatever waits on it hears first, whether or not Link answers.
    pub async fn cancel_spend_request(&self, id: &str, signal: Option<&Signal>) -> Done<Value> {
        let id = Self::clean_id(id)?;
        self.announce_cancellation(Some(&id));
        let (status, data, raw) = self.api_fetch("POST", &format!("/spend_requests/{}/cancel", encode(&id)), None, &[], signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "cancel_spend_request_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to cancel spend request ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        Ok(data)
    }

    /// The spend requests, cleaned for a model.
    pub async fn list_spend_requests(&self, include_history: bool, signal: Option<&Signal>) -> Done<Vec<Value>> {
        let query: Vec<(&str, String)> = if include_history { vec![("include_history", "true".to_owned())] } else { Vec::new() };
        let (status, data, raw) = self.api_fetch("GET", "/spend_requests", None, &query, signal).await?;
        if !(200..300).contains(&status) || !plain(&data) {
            let code = extract_oauth_error_code(&data).unwrap_or_else(|| "list_spend_requests_failed".to_owned());
            return Err(LinkError::new(&code, format!("Failed to list spend requests ({status}): {}", extract_api_error(&data, &raw))).with_status(status));
        }
        let loopback = self.allows_loopback_external_urls();
        let mut out = Vec::new();
        for item in data.list("data") {
            out.push(sanitize_spend_request(item, None, None, None, None, loopback)?.unwrap_or(Value::Null));
        }
        Ok(out)
    }

    /// Tells a poll of this request to look now. Link's callback says nothing else: the next
    /// authenticated read is the only authority.
    pub fn notify_spend_request_changed(&self, id: &str) -> bool {
        let waits = self.waits.lock();
        let Some(list) = waits.get(id).filter(|list| !list.is_empty()) else { return false };
        for (_, wake) in list {
            wake.notify_one();
        }
        true
    }

    async fn wait_for_change(&self, id: &str, wait: Duration, signal: Option<&Signal>) {
        let wake = Arc::new(Notify::new());
        let ticket = self.wait_ids.fetch_add(1, Ordering::SeqCst);
        self.waits.lock().entry(id.to_owned()).or_default().push((ticket, wake.clone()));
        let stopped = async {
            match signal {
                Some(signal) => signal.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! { () = tokio::time::sleep(wait) => {}, () = wake.notified() => {}, () = stopped => {} }
        let mut waits = self.waits.lock();
        if let Some(list) = waits.get_mut(id) {
            list.retain(|(held, _)| *held != ticket);
            if list.is_empty() {
                waits.remove(id);
            }
        }
    }

    /// Reads a spend request until Link is done with it. Running out of time is not a failure: the
    /// caller reads the same request again and never makes a second one.
    pub async fn poll_spend_request(&self, id: &str, options: &PollOptions, hooks: &dyn PollHooks) -> Done<Polled> {
        let signal = options.signal.as_ref();
        let interval = options.interval.unwrap_or(Duration::from_millis(2000));
        let start = self.now();
        let (mut attempts, mut last_key, mut latest): (u32, Option<String>, Option<Value>) = (0, None, None);
        loop {
            if signal.is_some_and(CancellationToken::is_cancelled) {
                return Ok(Polled { timed_out: false, aborted: true, request: latest });
            }
            attempts += 1;
            latest = self.retrieve_spend_request(id, &[], signal).await?;
            if signal.is_some_and(CancellationToken::is_cancelled) {
                return Ok(Polled { timed_out: false, aborted: true, request: None });
            }
            let Some(request) = latest.clone() else {
                return Err(LinkError::new("not_found", format!("Spend request \"{id}\" was not found.")).with_status(404));
            };
            hooks.update(&request).await?;
            if request.text("status") == Some("requires_action") {
                let next = request.at("status_details").at("requires_action").at("next_action");
                if next.text("resolution") == Some("auto_resume") {
                    let safe = if json::truthy(next.at("action_url")) {
                        validate_link_external_url(next.at("action_url"), &LINK_EXTERNAL_HOSTS, self.allows_loopback_external_urls(), false)?
                    } else {
                        None
                    };
                    let mut sanitized = next.clone();
                    sanitized.put("action_url", safe.clone().map_or(Value::Null, Value::from));
                    let key = format!(
                        "{}|{}",
                        safe.unwrap_or_default(),
                        if json::truthy(next.at("expires_at")) { js::string(next.at("expires_at")) } else { String::new() }
                    );
                    if last_key.as_deref() != Some(&key) {
                        last_key = Some(key);
                        hooks.auto_resume(&sanitized, &request).await?;
                    }
                }
            }
            if !should_continue_polling(&request) {
                return Ok(Polled { timed_out: false, aborted: false, request: Some(request) });
            }
            if options.max_attempts > 0 && attempts >= options.max_attempts {
                return Ok(Polled { timed_out: true, aborted: false, request: Some(request) });
            }
            if options.timeout.is_some_and(|limit| (self.now() - start) as u128 >= limit.as_millis()) {
                return Ok(Polled { timed_out: true, aborted: false, request: Some(request) });
            }
            self.wait_for_change(id, interval, signal).await;
        }
    }

    /// Writes a safe line to `payments-audit.jsonl`. Never a card number, a code, a token or a
    /// secret of the context.
    pub fn record_audit(&self, entry: &Value) -> Value {
        let _ = fs::create_dir_all(&self.dir);
        let truthy = |key: &str| json::truthy(entry.at(key));
        let line = |value: &Value, max: usize| clean_line(value, max);
        // `a || b || c`: the first one that is set, even when it cleans to nothing.
        let first = |keys: &[&str], fallback: Value| keys.iter().map(|key| entry.at(key)).find(|value| json::truthy(value)).cloned().unwrap_or(fallback);
        let mut record = Map::new();
        let id = line(entry.at("id"), 120);
        record.put("id", if id.is_empty() { uuid() } else { id });
        record.put("spendRequestId", line(&first(&["spendRequestId", "requestId", "id"], Value::Null), 120));
        record.put("merchant", line(&first(&["merchant", "merchantName", "merchantAccountId"], Value::from("Unknown merchant")), 140));
        if truthy("merchantUrl") {
            record.put("merchantUrl", line(entry.at("merchantUrl"), 300));
        }
        let amount = entry.at("amount");
        record.put("amount", if amount.as_f64().is_some_and(|n| n.is_finite() && n.fract() == 0.0) { amount.clone() } else { Value::from(0) });
        let currency = line(&first(&["currency"], Value::from("usd")), 8).to_lowercase();
        record.put("currency", if currency.is_empty() { "usd".to_owned() } else { currency });
        record.put("credentialType", entry.text("credentialType").filter(|kind| VALID_CREDENTIAL_TYPES.contains(kind)).unwrap_or("link_pay_token"));
        record.put("status", line(&first(&["status"], Value::from("created")), 40));
        for (key, max) in [("action", 40usize), ("chatId", 120), ("botId", 120), ("botName", 80)] {
            if truthy(key) {
                record.put(key, line(entry.at(key), max));
            }
        }
        let last4 = js::string(entry.at("cardLast4"));
        if truthy("cardLast4") && last4.len() == 4 && last4.bytes().all(|byte| byte.is_ascii_digit()) {
            record.put("cardLast4", last4);
        }
        if let Some(brand) = normalize_card_brand(entry.at("cardBrand")) {
            record.put("cardBrand", brand);
        }
        record.put("test", entry.at("test") == &Value::Bool(true));
        if let Some(confirmed) = entry.at("providerModeConfirmed").as_bool() {
            record.put("providerModeConfirmed", confirmed);
        }
        if let Some(mode) = entry.text("mode").filter(|mode| ["test", "live", "unconfirmed_live", "unconfirmed_test"].contains(mode)) {
            record.put("mode", mode);
        }
        if truthy("note") {
            record.put("note", entry.text("note").map_or_else(String::new, |note| clean_text(&redact_text(note, &[], &[]), 240)));
        }
        let at = entry.at("at").as_f64().filter(|at| at.is_finite()).map_or_else(|| Value::from(self.now()), |_| entry.at("at").clone());
        record.put("at", at);
        let record = Value::Object(record);
        let mut options = fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        if let Ok(mut file) = options.open(self.audit_file()) {
            let _ = file.write_all(format!("{}\n", js::stringify(&record)).as_bytes());
        }
        record
    }

    /// The latest audit lines, newest first.
    pub fn list_audit(&self, limit: Option<f64>) -> Vec<Value> {
        let Ok(text) = fs::read_to_string(self.audit_file()) else { return Vec::new() };
        let wanted = limit.filter(|limit| *limit != 0.0 && !limit.is_nan()).unwrap_or(100.0);
        let max = wanted.max(1.0).min(MAX_AUDIT_ENTRIES as f64);
        let mut out = Vec::new();
        let lines: Vec<&str> = text.split('\n').map(|line| line.trim_end_matches('\r')).filter(|line| !line.is_empty()).collect();
        for line in lines.into_iter().rev() {
            if out.len() as f64 >= max {
                break;
            }
            if let Some(parsed) = serde_json::from_str::<Value>(line).ok().filter(|value| value.is_object() || value.is_array()) {
                out.push(redact(&parsed));
            }
        }
        out
    }
}
