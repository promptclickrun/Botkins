//! Sign-in for remote MCP servers that use OAuth, following the MCP authorization rules: find the server's
//! authorization server (RFC 9728, RFC 8414, OpenID discovery), register Botkins with it when it allows that
//! (RFC 7591), send the person to their browser with PKCE, receive the answer on this computer (a loopback
//! address), and keep the tokens in the vault. A model provider asks for a token through [`McpOAuth::token`], which
//! also renews it without the person.
//!
//! Follows `desktop/desktop/oauth.mjs`. The app's page never sees a token: it asks to sign in or out and reads
//! [`McpOAuth::status`].

pub mod listener;
pub mod rules;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time};
use futures_util::FutureExt;
use futures_util::StreamExt;
use futures_util::future::{BoxFuture, Shared};
use parking_lot::Mutex;
use reqwest::Method;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::credentials::Credentials;
use crate::oauth_clients::approved_client;
pub use listener::{Answer, Listener, SIGN_IN_TIMEOUT};
pub use rules::*;

const TIMEOUT: Duration = Duration::from_secs(15);
/// A token this close to its end is renewed first.
const EARLY_MS: i64 = 60_000;
/// How long a sign-in waits for the port of one that it ended.
const PORT_FREE_MS: u64 = 5000;
/// Bytes read from any one answer of a sign-in server.
const MAX_ANSWER: usize = 1_000_000;
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn cancelled() -> Error {
    Error::new("Sign-in was cancelled.")
}

/// A server whose sign-in is kept: what the sign-in needs to know of it.
#[derive(Clone, Debug)]
pub struct Target {
    pub id: String,
    pub name: String,
    pub url: String,
    /// What the vault entries of this server are owned by (`mcp:<id>` when none).
    pub owner: Option<String>,
}

impl Target {
    /// From a server of the person's list (or a plugin's).
    pub fn of(server: &Value) -> Self {
        Self {
            id: js::string(server.at("id")),
            name: js::string(server.at("name")),
            url: server.text("url").unwrap_or("").to_owned(),
            owner: server.text("vaultOwner").map(str::to_owned),
        }
    }
}

/// An app registration the person entered by hand.
#[derive(Clone, Debug, Default)]
pub struct Client {
    pub client_id: String,
    pub client_secret: Option<String>,
    /// The origin of the sign-in server the secret was first used at.
    pub bound_to: Option<String>,
}

/// What a server said it needs.
#[derive(Clone, Debug, Default)]
pub struct Hint {
    pub resource_metadata_url: Option<String>,
    pub scope: Option<String>,
}

/// What the browser (or the terminal) is told to open.
#[derive(Clone, Debug, Default)]
pub struct OpenInfo {
    /// The return address the sign-in sends the browser back to.
    pub redirect: Option<String>,
    /// A code the person types on the page (a device sign-in).
    pub code: Option<String>,
    pub expires_in: Option<u64>,
}

/// Opens an address for the person.
pub type Opener = Arc<dyn Fn(String, OpenInfo) -> BoxFuture<'static, Result<()>> + Send + Sync>;

/// What a finished sign-in says.
#[derive(Clone, Debug, Default)]
pub struct Finished {
    /// The email the sign-in server says the account has.
    pub account: Option<String>,
    /// Whether a sign-in was there before and is replaced.
    pub again: bool,
}

/// How a sign-in goes.
#[derive(Clone, Default)]
pub struct SignIn {
    pub client: Option<Client>,
    pub scope: Option<String>,
    pub hint: Hint,
    /// Replaces the opener the sign-in was made with (a terminal host has no browser).
    pub open: Option<Opener>,
    /// How long the answer may take.
    pub patience: Option<Duration>,
    pub finished: Option<Arc<dyn Fn(Finished) + Send + Sync>>,
    /// Whether a person follows this sign-in at this moment; with none the answer is yes.
    pub followed: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// A phone's return address (its browser bounces back to the phone app).
    pub redirect: Option<String>,
    pub answer_redirect: Option<String>,
}

/// What `token()` is asked for.
#[derive(Clone, Debug, Default)]
pub struct TokenRequest {
    /// "initial" (the default), "refresh", "reauth" or "upscope".
    pub reason: Option<String>,
    pub client: Option<Client>,
    pub rejected_access_token: Option<String>,
}

/// A token for a server's requests.
#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: Option<i64>,
}

/// The authorization server found for an MCP server.
#[derive(Clone, Debug)]
pub struct Found {
    pub issuer: String,
    pub meta: Value,
    pub limit: u8,
    pub scope: Option<String>,
    pub resource: String,
    pub entra: bool,
    pub send_resource: bool,
    pub challenge_client: Option<String>,
}

/// Takes the address a sign-in came back to.
type Taker = Arc<dyn Fn(&str) -> Result<()> + Send + Sync>;

struct Flow {
    id: String,
    name: String,
    cancelled: AtomicBool,
    reason: Mutex<Option<String>>,
    cancel: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    abort: CancellationToken,
    port: Mutex<Option<u16>>,
    followed: Arc<dyn Fn() -> bool + Send + Sync>,
    take: Mutex<Option<Taker>>,
}

impl Flow {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(cancelled()) } else { Ok(()) }
    }
}

struct Reply {
    ok: bool,
    status: u16,
    body: Option<Value>,
}

type Renewal = Shared<BoxFuture<'static, Option<Value>>>;

struct Generation {
    revision: u64,
    locked: bool,
    views: HashMap<String, Value>,
}

/// How a McpOAuth is made.
pub struct Setup {
    pub credentials: Arc<dyn Credentials>,
    /// Opens the person's browser.
    pub open: Opener,
    /// Called when a server's sign-in state changes.
    pub changed: Arc<dyn Fn() + Send + Sync>,
    pub port: u16,
    pub client_name: String,
}

impl Setup {
    pub fn new(credentials: Arc<dyn Credentials>, open: Opener) -> Self {
        Self { credentials, open, changed: Arc::new(|| {}), port: REDIRECT_PORT, client_name: "Botkins".to_owned() }
    }
}

/// The OAuth sign-ins of MCP servers.
pub struct McpOAuth {
    credentials: Arc<dyn Credentials>,
    open: Opener,
    changed: Arc<dyn Fn() + Send + Sync>,
    port: u16,
    client_name: String,
    http: reqwest::Client,
    flows: Mutex<HashMap<String, Arc<Flow>>>,
    renewals: Mutex<HashMap<String, Renewal>>,
    generation: Mutex<Option<Generation>>,
}

fn form(fields: &[(&str, &str)]) -> String {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in fields {
        out.append_pair(name, value);
    }
    out.finish()
}

/// `a ?? b`.
fn first<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    if a.is_null() { b } else { a }
}

fn coded(error: &Error) -> Option<&str> {
    error.code()
}

impl McpOAuth {
    pub fn new(setup: Setup) -> Self {
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap_or_default();
        Self {
            credentials: setup.credentials,
            open: setup.open,
            changed: setup.changed,
            port: setup.port,
            client_name: setup.client_name,
            http,
            flows: Mutex::new(HashMap::new()),
            renewals: Mutex::new(HashMap::new()),
            generation: Mutex::new(None),
        }
    }

    fn changed(&self) {
        (self.changed)();
    }

    /// The vault entry of a server's sign-in.
    pub fn entry(server: &Target) -> String {
        format!("mcp-oauth-{}", server.id)
    }

    /// The saved sign-in of a server.
    pub fn read(&self, server: &Target) -> Option<Value> {
        let text = self.credentials.get(&Self::entry(server))?;
        serde_json::from_str(&text).ok().filter(|saved: &Value| !saved.is_null())
    }

    fn write(&self, server: &Target, data: &Value) -> Result<()> {
        let owner = server.owner.clone().unwrap_or_else(|| format!("mcp:{}", server.id));
        self.credentials.put(
            &js::stringify(data),
            &json!({"label": format!("{} sign-in", server.name), "kind": "oauth", "owner": owner}),
            Some(&Self::entry(server)),
        )?;
        Ok(())
    }

    /// What the app's page shows about a server's sign-in.
    pub fn status(&self, server: &Target) -> Value {
        let mut shown = self.shown(server);
        shown.put("signingIn", self.flows.lock().contains_key(&server.id));
        shown
    }

    /// Every visible window flush asks this for each OAuth server, so the public fields are kept per server for one
    /// vault generation (the same revision and lock state) and the vault is read again only after it changes. Only
    /// those fields are kept: never a token, the saved record or an error.
    fn shown(&self, server: &Target) -> Value {
        let Some(revision) = self.credentials.revision() else { return self.display(server) };
        let locked = self.credentials.locked();
        let mut generation = self.generation.lock();
        if !generation.as_ref().is_some_and(|held| held.revision == revision && held.locked == locked) {
            *generation = Some(Generation { revision, locked, views: HashMap::new() });
        }
        let Some(held) = generation.as_mut() else { return self.display(server) };
        if let Some(view) = held.views.get(&server.id) {
            return view.clone();
        }
        let view = self.display(server);
        held.views.insert(server.id.clone(), view.clone());
        view
    }

    fn display(&self, server: &Target) -> Value {
        let saved = self.read(server);
        let saved = saved.as_ref().unwrap_or(&Value::Null);
        let needs = saved.truthy("needsSignIn");
        let mut out = Map::new();
        out.insert("signedIn".into(), json!(saved.truthy("accessToken") && !needs));
        if needs {
            out.insert("needsSignIn".into(), json!(true));
        }
        for key in ["expiresAt", "scope", "issuer"] {
            if saved.truthy(key) {
                out.insert(key.into(), saved.at(key).clone());
            }
        }
        out.insert("canRenew".into(), json!(saved.truthy("refreshToken")));
        Value::Object(out)
    }

    /// Whether a sign-in is open for a server.
    pub fn is_signing_in(&self, id: &str) -> bool {
        self.flows.lock().contains_key(id)
    }

    /// The server name of the sign-in that is open for a server.
    pub fn signing_in_name(&self, id: &str) -> Option<String> {
        self.flows.lock().get(id).map(|flow| flow.name.clone())
    }

    /// A response's text, up to a limit: a sign-in server never needs to say more.
    async fn capped(response: reqwest::Response) -> Result<String> {
        let mut stream = response.bytes_stream();
        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| Error::new("fetch failed"))?;
            if bytes.len() + chunk.len() > MAX_ANSWER {
                return Err(Error::new("The sign-in server's answer was too large."));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn failed(error: &reqwest::Error) -> Error {
        if error.is_timeout() { Error::new("The operation was aborted due to timeout") } else { Error::new("fetch failed") }
    }

    /// One request to a sign-in address, answered as JSON. A redirect is followed only for a GET, at most three
    /// times, and each new address is held to the same rules; a POST is never redirected, so a code or a secret
    /// can't be passed on to another address.
    async fn json(&self, method: Method, url: &str, headers: &[(&str, String)], body: Option<String>, limit: Option<u8>, what: &str) -> Result<Reply> {
        let mut target = url.to_owned();
        let mut hop = 0;
        loop {
            let mut request = self.http.request(method.clone(), &target).timeout(TIMEOUT);
            for (name, value) in headers {
                request = request.header(*name, value);
            }
            if let Some(body) = &body {
                request = request.body(body.clone());
            }
            let response = request.send().await.map_err(|error| Self::failed(&error))?;
            let status = response.status();
            let next = if status.is_redirection() { response.headers().get("location").and_then(|value| value.to_str().ok()).map(str::to_owned) } else { None };
            if let (Some(next), Some(limit)) = (&next, limit)
                && method == Method::GET
                && hop < 3
            {
                let joined = Url::parse(&target).and_then(|base| base.join(next)).map_err(|_| Error::new(format!("The server gave an invalid {what}.")))?;
                target = rules::endpoint(joined.as_str(), what, limit)?;
                hop += 1;
                continue;
            }
            let text = Self::capped(response).await?;
            let body = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
            return Ok(Reply { ok: status.is_success(), status: status.as_u16(), body });
        }
    }

    /// Finds the authorization server for an MCP server. What the server says about its sign-in is checked before it
    /// is believed: its description must be about this server, the sign-in server's own description must name the
    /// address it was fetched from, and the page the person signs in on must be on that sign-in server.
    pub async fn discover(&self, server: &Target, hint: &Hint) -> Result<Found> {
        let url = Url::parse(&server.url).map_err(|_| Error::new("Invalid URL"))?;
        let limit = rules::zone(url.host_str().unwrap_or(""));
        if url.scheme() != "https" && limit != 2 {
            return Err(Error::new("Sign-in needs a secure (https) server address."));
        }
        let origin = rules::origin_of(&url);
        let path = url.path().trim_end_matches('/').to_owned();
        let own = format!("{origin}{path}");
        let mut metadata_url = hint.resource_metadata_url.clone();
        let mut scope = hint.scope.clone();
        // The Microsoft app that a server behind Entra names in its challenge, for a sign-in server that doesn't register apps.
        let mut challenge_client: Option<String> = None;
        if metadata_url.is_none() {
            // An unauthenticated request makes the server say where its sign-in lives.
            let body = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":self.client_name,"version":"1"}}});
            let probe = self
                .http
                .post(&server.url)
                .timeout(TIMEOUT)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(body.to_string())
                .send()
                .await;
            // The well-known addresses below are tried next.
            if let Ok(probe) = probe {
                let challenge = probe.headers().get("www-authenticate").and_then(|value| value.to_str().ok()).map(str::to_owned);
                metadata_url = rules::challenge_param(challenge.as_deref(), "resource_metadata");
                if scope.is_none() {
                    scope = rules::challenge_param(challenge.as_deref(), "scope");
                }
                challenge_client = rules::challenge_param(challenge.as_deref(), "client_id");
            }
        }
        let mut places: Vec<String> = Vec::new();
        places.extend(metadata_url);
        if !path.is_empty() {
            places.push(format!("{origin}/.well-known/oauth-protected-resource{path}"));
        }
        places.push(format!("{origin}/.well-known/oauth-protected-resource"));
        // The description is about this server: the same site, and this server's path or a parent of it (RFC 9728).
        let about_this = |value: &Value| -> bool {
            let Ok(named) = Url::parse(&js::string(value)) else { return false };
            let base = named.path().trim_end_matches('/');
            rules::origin_of(&named) == origin && (path == base || path.starts_with(&format!("{base}/")) || base.is_empty())
        };
        let mut resource: Option<Value> = None;
        for place in &places {
            let attempt = async {
                let place = rules::endpoint(place, "sign-in information address", limit)?;
                self.json(Method::GET, &place, &[], None, Some(limit), "sign-in address").await
            }
            .await;
            if let Ok(found) = attempt {
                let body = found.body.unwrap_or(Value::Null);
                if found.ok && body.at("authorization_servers").as_array().is_some_and(|list| !list.is_empty()) && about_this(body.at("resource")) {
                    resource = Some(body);
                    break;
                }
            }
        }
        let named = resource
            .as_ref()
            .and_then(|resource| resource.at("authorization_servers").get(0))
            .filter(|first| !first.is_null())
            .map_or_else(|| origin.clone(), js::string);
        let issuer = Url::parse(&rules::endpoint(&named, "sign-in server address", limit)?)
            .map_err(|_| Error::new("The server gave an invalid sign-in server address."))?;
        let issuer_path = issuer.path().trim_end_matches('/').to_owned();
        let issuer_origin = rules::origin_of(&issuer);
        let tries: Vec<String> = if issuer_path.is_empty() {
            vec![format!("{issuer_origin}/.well-known/oauth-authorization-server"), format!("{issuer_origin}/.well-known/openid-configuration")]
        } else {
            vec![
                format!("{issuer_origin}/.well-known/oauth-authorization-server{issuer_path}"),
                format!("{issuer_origin}/.well-known/openid-configuration{issuer_path}"),
                format!("{issuer_origin}{issuer_path}/.well-known/openid-configuration"),
            ]
        };
        let mut meta: Option<Value> = None;
        let mut entra = false;
        for place in &tries {
            let Ok(found) = self.json(Method::GET, place, &[], None, Some(limit), "sign-in address").await else { continue };
            let body = found.body.unwrap_or(Value::Null);
            // The description must be the sign-in server's own (RFC 8414): it names the address it was asked at.
            // Entra's shared addresses name a template instead, which is accepted only as `entra_describes` says.
            if !found.ok || !body.truthy("authorization_endpoint") || !body.truthy("token_endpoint") {
                continue;
            }
            if rules::same_address(&js::string(body.at("issuer")), issuer.as_str()) {
                meta = Some(body);
                break;
            }
            if rules::entra_describes(&body, &issuer) {
                // From here on the sign-in server is the address that was asked, not the template.
                let mut changed = body.clone();
                changed.put("issuer", issuer.as_str().trim_end_matches('/'));
                meta = Some(changed);
                entra = true;
                break;
            }
        }
        // Servers from before these discovery rules keep their sign-in at fixed paths on the same host.
        if meta.is_none() && resource.is_none() {
            meta = Some(
                json!({"issuer": origin, "authorization_endpoint": format!("{origin}/authorize"), "token_endpoint": format!("{origin}/token"), "registration_endpoint": format!("{origin}/register")}),
            );
        }
        let Some(meta) = meta else {
            return Err(Error::new(format!(
                "Botkins couldn't find how to sign in to {}. Its sign-in information is missing or doesn't match its address.",
                server.name
            )));
        };
        if let Some(methods) = meta.at("code_challenge_methods_supported").as_array()
            && !methods.iter().any(|method| method.as_str() == Some("S256"))
        {
            return Err(Error::new(format!("{} doesn't support the secure sign-in Botkins uses (PKCE with S256).", server.name)));
        }
        let authorization = rules::endpoint(&js::string(meta.at("authorization_endpoint")), "sign-in page address", limit)?;
        // The person signs in on the sign-in server itself. A description can't borrow another service's sign-in page.
        let page_origin = Url::parse(&authorization).map(|url| rules::origin_of(&url)).unwrap_or_default();
        let named_origin = Url::parse(&js::string(meta.at("issuer"))).map(|url| rules::origin_of(&url)).map_err(|_| Error::new("Invalid URL"))?;
        if page_origin != named_origin {
            return Err(Error::new(format!("{}'s sign-in page is on a different site than its sign-in server, which Botkins doesn't accept.", server.name)));
        }
        let mut shown = meta.as_object().cloned().unwrap_or_default();
        shown.insert("authorization_endpoint".into(), json!(authorization));
        shown.insert("token_endpoint".into(), json!(rules::endpoint(&js::string(meta.at("token_endpoint")), "token address", limit)?));
        if meta.truthy("registration_endpoint") {
            shown.insert("registration_endpoint".into(), json!(rules::endpoint(&js::string(meta.at("registration_endpoint")), "registration address", limit)?));
        }
        if meta.truthy("revocation_endpoint") {
            shown.insert("revocation_endpoint".into(), json!(js::string(meta.at("revocation_endpoint"))));
        }
        let supported = resource
            .as_ref()
            .and_then(|resource| resource.at("scopes_supported").as_array())
            .map(|list| list.iter().map(js::string).collect::<Vec<_>>().join(" "));
        let resource_value = resource.as_ref().map_or(Value::Null, |resource| resource.at("resource").clone());
        Ok(Found {
            issuer: js::string(meta.at("issuer")).trim_end_matches('/').to_owned(),
            meta: Value::Object(shown),
            limit,
            scope: rules::entra_scope(scope.as_deref().or(supported.as_deref()), entra),
            // The token is asked for this server and no other (RFC 8707). Anything after "?" stays out of it.
            resource: if about_this(&resource_value) { js::string(&resource_value) } else { own },
            entra,
            send_resource: !entra,
            challenge_client: challenge_client.filter(|client| entra && rules::is_guid(client)),
        })
    }

    /// POSTs to a token endpoint as the given client.
    async fn token_request(&self, meta: &Value, client: &Client, fields: &[(&str, &str)]) -> Result<Value> {
        let mut pairs: Vec<(&str, &str)> = fields.to_vec();
        let mut headers: Vec<(&str, String)> =
            vec![("content-type", "application/x-www-form-urlencoded".to_owned()), ("accept", "application/json".to_owned())];
        let methods = meta.at("token_endpoint_auth_methods_supported").as_array();
        let secret = client.client_secret.as_deref().filter(|secret| !secret.is_empty());
        if let (Some(secret), true) = (secret, methods.is_none_or(|list| list.iter().any(|method| method.as_str() == Some("client_secret_basic")))) {
            let pair = format!("{}:{}", js::encode_component(&client.client_id), js::encode_component(secret));
            headers.push(("authorization", format!("Basic {}", STANDARD.encode(pair))));
        } else {
            pairs.push(("client_id", &client.client_id));
            if let Some(secret) = secret {
                pairs.push(("client_secret", secret));
            }
        }
        let reply = self.json(Method::POST, &js::string(meta.at("token_endpoint")), &headers, Some(form(&pairs)), None, "sign-in address").await?;
        let body = reply.body.clone().unwrap_or(Value::Null);
        if !reply.ok || !body.truthy("access_token") {
            let message = [body.at("error_description"), body.at("error")]
                .into_iter()
                .find(|text| js::len(&js::string(text)) > 0 && bk_base::json::truthy(text))
                .map_or_else(|| format!("The sign-in server answered {}.", reply.status), js::string);
            return Err(match body.at("error").as_str() {
                Some(code) => Error::coded(code, message),
                None => Error::new(message),
            });
        }
        Ok(body)
    }

    fn tokens(reply: &Value, previous: &Value) -> Map {
        let mut out = Map::new();
        out.insert("accessToken".into(), json!(js::string(reply.at("access_token"))));
        out.insert("tokenType".into(), json!(rules::scheme(reply.text("token_type"))));
        let expires = js::to_number(reply.at("expires_in"));
        if expires.is_finite() {
            out.insert("expiresAt".into(), json!(time::now_ms() + js::round(expires * 1000.0) as i64));
        }
        // A server that rotates refresh tokens sends a new one; otherwise the old one stays good.
        let refresh = first(reply.at("refresh_token"), previous.at("refreshToken"));
        if bk_base::json::truthy(refresh) {
            out.insert("refreshToken".into(), json!(js::string(refresh)));
        }
        let scope = first(reply.at("scope"), previous.at("scope"));
        if bk_base::json::truthy(scope) {
            out.insert("scope".into(), json!(js::string(scope)));
        }
        out
    }

    fn running(&self, id: &str) -> Option<Arc<Flow>> {
        self.flows.lock().get(id).cloned()
    }

    /// Signs the person in through their browser. `how.client` is set when the person entered an app registration
    /// by hand, and `how.hint` is what the server said it needs. A terminal host has no browser: it passes its own
    /// `open`, which shows the address to the person, and gives the answer with [`McpOAuth::answer`].
    ///
    /// The answer comes back to one port. When another sign-in of this app holds it, a tool that can use another
    /// port does (the port of a registration kept for this server, else one from the system). A tool that cannot (an
    /// approved client, a client the person typed in, a server with no registration) ends the holder when
    /// `followed()` of the holder says that nobody follows it, and is refused, with the holder named, while somebody
    /// does.
    ///
    /// A cancel ([`McpOAuth::cancel`]) ends the sign-in in any state: before the page, while it waits, after the
    /// address was taken and while the token request is out. Nothing is written after it.
    pub async fn sign_in(&self, server: &Target, how: SignIn) -> Result<Value> {
        if self.flows.lock().contains_key(&server.id) {
            return Err(Error::new(format!("A sign-in for {} is already open in your browser.", server.name)));
        }
        let followed = how.followed.clone().unwrap_or_else(|| Arc::new(|| true));
        let flow = Arc::new(Flow {
            id: server.id.clone(),
            name: server.name.clone(),
            cancelled: AtomicBool::new(false),
            reason: Mutex::new(None),
            cancel: Mutex::new(None),
            abort: CancellationToken::new(),
            port: Mutex::new(None),
            followed,
            take: Mutex::new(None),
        });
        self.flows.lock().insert(server.id.clone(), flow.clone());
        self.changed();
        let mut run = Run::default();
        let outcome = self.sign_in_steps(server, &how, &flow, &mut run).await;
        let outcome = outcome.map_err(|error| {
            // A sign-in that was ended for a reason says that reason, whichever step it was in.
            if flow.is_cancelled()
                && let Some(reason) = flow.reason.lock().clone()
            {
                return Error::new(reason);
            }
            // Microsoft names its refusals with a number: they are said in plain words, with the number.
            let plain = if run.entra && !flow.is_cancelled() { rules::entra_reason(error.message(), &server.name) } else { None };
            match plain {
                Some(plain) => match error.code() {
                    Some(code) => Error::coded(code, plain),
                    None => Error::new(plain),
                },
                None => error,
            }
        });
        if let Some(listener) = &run.listener {
            listener.close();
        }
        self.flows.lock().remove(&server.id);
        self.changed();
        outcome
    }

    fn missing_client(server: &Target, entra: bool) -> Error {
        Error::new(if entra {
            format!(
                "Microsoft's sign-in doesn't let apps register themselves, and {0} didn't name a Microsoft app to sign in with. Ask your administrator for the client ID of an app registration for {0} (a public client that allows http://localhost), and enter it in this server's advanced sign-in settings.",
                server.name
            )
        } else {
            format!(
                "Ask your administrator or the server operator to configure an approved OAuth client for {}. You can also enter a client ID in this server's advanced sign-in settings.",
                server.name
            )
        })
    }

    async fn sign_in_steps(&self, server: &Target, how: &SignIn, flow: &Arc<Flow>, run: &mut Run) -> Result<Value> {
        let found = self.discover(server, &how.hint).await?;
        let meta = found.meta.clone();
        run.entra = found.entra;
        let entra = found.entra;
        let saved = self.read(server).unwrap_or_else(|| json!({}));
        let approved = match &how.client {
            Some(_) => None,
            None => approved_client(&server.url, &js::string(meta.at("issuer"))).await?,
        };
        let wanted: Option<String> = match &approved {
            Some(approved) => Some(approved.scope.clone()),
            None => rules::entra_scope(how.scope.as_deref(), entra).filter(|scope| !scope.is_empty()).or_else(|| found.scope.clone()),
        };
        let port = approved.as_ref().map_or(self.port, |approved| approved.callback.port_or_known_default().unwrap_or(80));
        let open = how.open.clone().unwrap_or_else(|| self.open.clone());
        let redirect_given = how.redirect.clone();
        // Microsoft Entra registers no apps. The client is the one the person entered, else the one the server named in its
        // challenge. That one signs in with a code typed on Microsoft's page (it takes no return address of Botkins'), as
        // does any Entra sign-in from a phone; a client the person entered signs in through this computer's browser.
        if entra && approved.is_none() {
            let app = how.client.clone().or_else(|| found.challenge_client.clone().map(|client_id| Client { client_id, ..Client::default() }));
            let Some(app) = app else { return Err(Self::missing_client(server, true)) };
            if how.client.is_none() || (redirect_given.is_some() && how.client.as_ref().is_some_and(|client| client.client_secret.is_none())) {
                if !meta.truthy("device_authorization_endpoint") {
                    return Err(Self::missing_client(server, true));
                }
                return self.device_sign_in(server, flow, &found, &app, wanted.as_deref(), &open, how, how.open.is_none() && redirect_given.is_none()).await;
            }
        }
        if approved.is_none() && how.client.is_none() && !meta.truthy("registration_endpoint") && !saved.truthy("registered") {
            return Err(Self::missing_client(server, false));
        }
        // A phone's browser uses its own redirect URI (bounced back to the phone app), so only a client Botkins registers itself can be used.
        if redirect_given.is_some() && (approved.is_some() || how.client.is_some()) {
            return Err(Error::new(format!(
                "{} signs in with a fixed return address on this computer. Sign in from the Botkins app on a computer, or with `botkins tools sign-in`.",
                server.name
            )));
        }
        if let Some(redirect) = &redirect_given
            && !meta.truthy("registration_endpoint")
            && !(saved.truthy("registered") && saved.text("redirectUri") == Some(redirect))
        {
            return Err(Self::missing_client(server, false));
        }
        // The answer comes back to one port. When another sign-in of this app holds it, a tool that can use another port does.
        // A tool that cannot (its return address is fixed) ends a holder that nobody follows, and is refused while somebody does.
        let can_move = approved.is_none() && how.client.is_none() && meta.truthy("registration_endpoint");
        let patience = how.patience.unwrap_or(SIGN_IN_TIMEOUT);
        // (A phone's sign-in needs no port here: its answer comes back through `answer`. A free one is taken, so it holds none.)
        if redirect_given.is_some() {
            run.listener = Some(Listener::bind(0, None, patience).await.map_err(|_| Error::new("fetch failed"))?);
        }
        let holder = |me: &Self| -> Option<Arc<Flow>> {
            if port != 0 && redirect_given.is_none() {
                me.flows.lock().values().find(|other| !Arc::ptr_eq(other, flow) && *other.port.lock() == Some(port)).cloned()
            } else {
                None
            }
        };
        let held = |other: &Flow| {
            Error::new(format!("Another sign-in (to {}) is open on this computer and holds the port. Finish it or cancel it, then try again.", other.name))
        };
        if let Some(other) = holder(self)
            && !can_move
        {
            let follows = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (other.followed)())).unwrap_or(true);
            if follows {
                return Err(held(&other));
            }
            self.cancel(&other.id, Some(rules::ENDED_FOR_PORT));
            // Its end frees its port: that is waited for, not for ever.
            let mut waited = 0;
            while holder(self).is_some() && waited < PORT_FREE_MS {
                tokio::time::sleep(Duration::from_millis(10)).await;
                waited += 10;
            }
            if let Some(other) = holder(self) {
                return Err(held(&other));
            }
        }
        if run.listener.is_none() && holder(self).is_none() {
            *flow.port.lock() = (port != 0).then_some(port);
            match Listener::bind(port, approved.as_ref().map(|approved| &approved.callback), patience).await {
                Ok(listener) => run.listener = Some(listener),
                Err(_) => {
                    *flow.port.lock() = None;
                    if let (Some(other), false) = (holder(self), can_move) {
                        return Err(held(&other));
                    }
                    if !can_move {
                        return Err(Error::new(format!("Botkins couldn't listen for the sign-in on port {port}. Close what is using it and try again.")));
                    }
                }
            }
        }
        if run.listener.is_none() {
            // Another port: first that of a registration kept for this server (it is used again, so none is made), then one from the system.
            let token_endpoint = js::string(meta.at("token_endpoint"));
            let mut kept: Vec<u16> = Vec::new();
            for entry in
                [saved.truthy("registered").then_some(&saved), saved.get("registration").filter(|entry| bk_base::json::truthy(entry))].into_iter().flatten()
            {
                if entry.truthy("clientId")
                    && entry.text("issuer") == Some(found.issuer.as_str())
                    && entry.text("tokenEndpoint") == Some(token_endpoint.as_str())
                {
                    let other = rules::kept_port(&js::string(entry.at("redirectUri")));
                    if other != 0 && other != port {
                        kept.push(other);
                    }
                }
            }
            for other in kept {
                if let Ok(listener) = Listener::bind(other, None, patience).await {
                    run.listener = Some(listener);
                    break;
                }
            }
            if run.listener.is_none() {
                run.listener = Some(Listener::bind(0, None, patience).await.map_err(|_| Error::new("fetch failed"))?);
            }
        }
        let Some(listener) = run.listener.as_ref() else { return Err(Error::new("fetch failed")) };
        let listener_port = listener.port;
        *flow.port.lock() = if redirect_given.is_some() { None } else { Some(listener_port) };
        flow.check()?;
        // Entra takes any port on http://localhost for an app registered with it, and 127.0.0.1 only when that is registered too.
        let redirect = redirect_given
            .clone()
            .or_else(|| approved.as_ref().map(|approved| approved.redirect_uri.clone()))
            .unwrap_or_else(|| if entra { format!("http://localhost:{listener_port}/callback") } else { rules::redirect_uri(listener_port) });
        let token_origin = Url::parse(&js::string(meta.at("token_endpoint"))).map(|url| rules::origin_of(&url)).unwrap_or_default();
        let mut app: Option<(Client, bool)> = how
            .client
            .clone()
            .map(|client| (client, false))
            .or_else(|| approved.as_ref().map(|approved| (Client { client_id: approved.client_id.clone(), ..Client::default() }, false)));
        // A secret the person entered was for one sign-in server. It is never sent to another one the
        // server names later; entering it again accepts the new one.
        if let Some(client) = &how.client
            && client.client_secret.as_deref().is_some_and(|secret| !secret.is_empty())
            && client.bound_to.as_deref().is_some_and(|bound| !bound.is_empty())
            && client.bound_to.as_deref() != Some(token_origin.as_str())
        {
            let host = Url::parse(&js::string(meta.at("token_endpoint")))
                .ok()
                .and_then(|url| url.host_str().map(|host| format!("{host}{}", url.port().map_or(String::new(), |port| format!(":{port}")))))
                .unwrap_or_default();
            return Err(Error::new(format!(
                "{} now signs in at {host}, not where its client secret was first used. If that is right, enter the client secret again in this server's sign-in settings.",
                server.name
            )));
        }
        // A registration Botkins made is reused only with the very sign-in server it was made at, and for the
        // same return address. One of a sign-in that was done is in the saved sign-in itself; one of a sign-in
        // that was cancelled or ran out of time is `registration`. Neither holds a token.
        let token_endpoint = js::string(meta.at("token_endpoint"));
        let reusable = [saved.truthy("registered").then_some(&saved), saved.get("registration").filter(|entry| bk_base::json::truthy(entry))]
            .into_iter()
            .flatten()
            .find(|kept| {
                kept.truthy("clientId")
                    && kept.text("redirectUri") == Some(redirect.as_str())
                    && kept.text("issuer") == Some(found.issuer.as_str())
                    && kept.text("tokenEndpoint") == Some(token_endpoint.as_str())
            });
        if app.is_none()
            && let Some(kept) = reusable
        {
            app = Some((
                Client { client_id: js::string(kept.at("clientId")), client_secret: kept.text("clientSecret").map(str::to_owned), bound_to: None },
                true,
            ));
        }
        let (app, registered) = match app {
            Some(app) => app,
            None => {
                if !meta.truthy("registration_endpoint") {
                    return Err(Self::missing_client(server, false));
                }
                let mut body = json!({
                    "client_name": self.client_name,
                    "redirect_uris": [redirect],
                    "grant_types": ["authorization_code", "refresh_token"],
                    "response_types": ["code"],
                    "token_endpoint_auth_method": "none",
                    "application_type": "native",
                });
                if let Some(scope) = wanted.as_deref().filter(|scope| !scope.is_empty()) {
                    body.put("scope", scope);
                }
                let reply = self
                    .json(
                        Method::POST,
                        &js::string(meta.at("registration_endpoint")),
                        &[("content-type", "application/json".to_owned()), ("accept", "application/json".to_owned())],
                        Some(body.to_string()),
                        None,
                        "sign-in address",
                    )
                    .await?;
                let answer = reply.body.clone().unwrap_or(Value::Null);
                if !reply.ok || !answer.truthy("client_id") {
                    let detail = answer.at("error_description");
                    return Err(Error::new(format!(
                        "{} didn't accept Botkins' registration{}",
                        server.name,
                        if bk_base::json::truthy(detail) { format!(": {}", js::head(&js::string(detail), 200)) } else { ".".to_owned() }
                    )));
                }
                let client = Client {
                    client_id: js::string(answer.at("client_id")),
                    client_secret: answer.truthy("client_secret").then(|| js::string(answer.at("client_secret"))),
                    bound_to: None,
                };
                // Kept now, in the same place as the sign-in and with the same care, so that a start that is cancelled or
                // runs out of time does not make a new client at the next start. An earlier sign-in's own values stay as they are.
                let mut registration = Map::new();
                registration.insert("clientId".into(), json!(client.client_id));
                if let Some(secret) = &client.client_secret {
                    registration.insert("clientSecret".into(), json!(secret));
                }
                registration.insert("redirectUri".into(), json!(redirect));
                registration.insert("issuer".into(), json!(found.issuer));
                registration.insert("tokenEndpoint".into(), json!(token_endpoint));
                let mut record = self.read(server).unwrap_or_else(|| json!({}));
                record.put("registration", Value::Object(registration));
                self.write(server, &record)?;
                (client, true)
            }
        };
        let verifier = b64(&bk_base::random_bytes::<48>());
        let state = b64(&bk_base::random_bytes::<24>());
        let mut authorize = Url::parse(&js::string(meta.at("authorization_endpoint"))).map_err(|_| Error::new("Invalid URL"))?;
        let mut pairs: Vec<(String, String)> = authorize.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
        let challenge = b64(&Sha256::digest(verifier.as_bytes()));
        let mut set: Vec<(&str, String)> = vec![
            ("response_type", "code".into()),
            ("client_id", app.client_id.clone()),
            ("redirect_uri", redirect.clone()),
            ("state", state.clone()),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256".into()),
        ];
        if found.send_resource {
            set.push(("resource", found.resource.clone()));
        }
        if let Some(scope) = wanted.as_deref().filter(|scope| !scope.is_empty()) {
            set.push(("scope", scope.to_owned()));
        }
        for (key, value) in set {
            match pairs.iter().position(|(held, _)| held == key) {
                Some(at) => {
                    pairs[at].1 = value;
                    let mut seen = false;
                    pairs.retain(|(held, _)| {
                        if held == key {
                            let keep = !seen;
                            seen = true;
                            keep
                        } else {
                            true
                        }
                    });
                }
                None => pairs.push((key.to_owned(), value)),
            }
        }
        authorize.query_pairs_mut().clear().extend_pairs(pairs.iter().map(|(key, value)| (key.as_str(), value.as_str())));
        let answered = listener.wait(&state);
        let expected_answer = how.answer_redirect.clone().unwrap_or_else(|| redirect.clone());
        self.set_take(flow, run, &expected_answer);
        open(authorize.as_str().to_owned(), OpenInfo { redirect: Some(redirect.clone()), ..OpenInfo::default() }).await?;
        let answer = tokio::select! {
            answer = answered => answer?,
            () = flow.abort.cancelled() => return Err(cancelled()),
        };
        // A cancel after the address was taken ends the sign-in too: the token request is not sent.
        flow.check()?;
        // When the server names itself in the answer it must be the one that was asked (RFC 9207),
        // and a server that says it names itself must do so.
        // (Entra's shared address answers for the person's own organization: its issuer is that organization's, on the same host.)
        let issuer_ok = match answer.iss.as_deref() {
            Some(iss) => rules::same_address(iss, &found.issuer) || (entra && rules::entra_tenant_issuer(iss, &found.issuer)),
            None => meta.at("authorization_response_iss_parameter_supported") != &json!(true),
        };
        if !issuer_ok {
            return Err(Error::new("The sign-in answer came from a different server than the one asked. The sign-in is over. Start it again."));
        }
        let mut fields: Vec<(&str, &str)> =
            vec![("grant_type", "authorization_code"), ("code", &answer.code), ("redirect_uri", &redirect), ("code_verifier", &verifier)];
        if found.send_resource {
            fields.push(("resource", &found.resource));
        }
        // A cancel while the request is out ends the sign-in at once; what the request brings is dropped.
        let reply = tokio::select! {
            reply = self.token_request(&meta, &app, &fields) => reply?,
            () = flow.abort.cancelled() => return Err(cancelled()),
        };
        // Nothing between this look and the write waits: a cancel is either before it, and nothing is written, or after it.
        flow.check()?;
        if entra {
            rules::check_entra_id_token(&reply, &found.issuer)?;
        }
        let kept = Kept { client_id: app.client_id.clone(), registered, client_secret: app.client_secret.clone(), redirect_uri: Some(redirect.clone()) };
        self.keep(server, &found, &kept, &reply, wanted.as_deref(), how.finished.as_ref())?;
        Ok(self.status(server))
    }

    /// Lets a terminal give the address the browser was sent back to (see [`McpOAuth::answer`]).
    fn set_take(&self, flow: &Arc<Flow>, run: &Run, redirect: &str) {
        let Some(listener) = run.listener.as_ref() else { return };
        let redirect = redirect.to_owned();
        let taker = listener.handle();
        let canceller = taker.clone();
        *flow.take.lock() = Some(Arc::new(move |address: &str| taker.take(address, &redirect)));
        *flow.cancel.lock() = Some(Arc::new(move || canceller.cancel()));
    }

    /// Writes a finished sign-in to the vault and says so to `finished`.
    fn keep(
        &self,
        server: &Target,
        found: &Found,
        app: &Kept,
        reply: &Value,
        wanted: Option<&str>,
        finished: Option<&Arc<dyn Fn(Finished) + Send + Sync>>,
    ) -> Result<()> {
        let meta = &found.meta;
        let again = self.read(server).is_some_and(|saved| saved.truthy("accessToken"));
        let account = rules::account_of(reply);
        let mut data = Map::new();
        data.insert("grantId".into(), json!(b64(&bk_base::random_bytes::<18>())));
        data.insert("issuer".into(), json!(found.issuer));
        data.insert("tokenEndpoint".into(), meta.at("token_endpoint").clone());
        if meta.truthy("revocation_endpoint") {
            data.insert("revocationEndpoint".into(), meta.at("revocation_endpoint").clone());
        }
        data.insert("limit".into(), json!(found.limit));
        if meta.at("token_endpoint_auth_methods_supported").is_array() {
            data.insert("authMethods".into(), meta.at("token_endpoint_auth_methods_supported").clone());
        }
        data.insert("resource".into(), json!(found.resource));
        if !found.send_resource {
            data.insert("sendResource".into(), json!(false));
        }
        data.insert("url".into(), json!(server.url));
        if let Some(redirect) = app.redirect_uri.as_deref().filter(|redirect| !redirect.is_empty()) {
            data.insert("redirectUri".into(), json!(redirect));
        }
        data.insert("clientId".into(), json!(app.client_id));
        if app.registered {
            data.insert("registered".into(), json!(true));
            if let Some(secret) = app.client_secret.as_deref().filter(|secret| !secret.is_empty()) {
                data.insert("clientSecret".into(), json!(secret));
            }
        }
        let previous = json!({ "scope": wanted });
        data.extend(Self::tokens(reply, &previous));
        self.write(server, &Value::Object(data))?;
        if let Some(finished) = finished {
            finished(Finished { account, again });
        }
        Ok(())
    }

    /// Signs in with a code the person types on the sign-in server's own page (RFC 8628), for a Microsoft app that
    /// takes no return address of Botkins'. Nothing comes back to this computer: Botkins asks the token address until
    /// the person is done, the code runs out, or the sign-in is cancelled.
    ///
    /// The page and the code go to `open(page, { code, expires_in })`. The window has no place for a code, so for it
    /// Botkins shows a page of its own on this computer with the code and a link on to Microsoft. A terminal shows
    /// the code, and a phone's sign-in hands it to the phone (`own_page` is false then).
    #[allow(clippy::too_many_arguments)]
    async fn device_sign_in(
        &self,
        server: &Target,
        flow: &Arc<Flow>,
        found: &Found,
        app: &Client,
        wanted: Option<&str>,
        open: &Opener,
        how: &SignIn,
        own_page: bool,
    ) -> Result<Value> {
        let meta = &found.meta;
        let device_endpoint = rules::endpoint(&js::string(meta.at("device_authorization_endpoint")), "sign-in code address", found.limit)?;
        let origin_of = |text: &str| Url::parse(text).map(|url| rules::origin_of(&url)).unwrap_or_default();
        if origin_of(&device_endpoint) != origin_of(&js::string(meta.at("token_endpoint"))) {
            return Err(Error::new(format!(
                "{}'s sign-in code address is on a different site than its sign-in server, which Botkins doesn't accept.",
                server.name
            )));
        }
        let mut fields: Vec<(&str, &str)> = vec![("client_id", &app.client_id)];
        if let Some(scope) = wanted.filter(|scope| !scope.is_empty()) {
            fields.push(("scope", scope));
        }
        let headers = [("content-type", "application/x-www-form-urlencoded".to_owned()), ("accept", "application/json".to_owned())];
        let asked = tokio::select! {
            asked = self.json(Method::POST, &device_endpoint, &headers, Some(form(&fields)), None, "sign-in address") => asked?,
            () = flow.abort.cancelled() => return Err(cancelled()),
        };
        flow.check()?;
        let given = asked.body.clone().unwrap_or_else(|| json!({}));
        let user_code_ok =
            given.text("user_code").is_some_and(|code| (4..=24).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'));
        if !asked.ok || given.text("device_code").is_none() || !user_code_ok {
            let message = [given.at("error_description"), given.at("error")]
                .into_iter()
                .find(|text| bk_base::json::truthy(text))
                .map_or_else(|| format!("The sign-in server answered {}.", asked.status), js::string);
            return Err(match given.at("error").as_str() {
                Some(code) => Error::coded(code, message),
                None => Error::new(message),
            });
        }
        let device_code = given.text("device_code").unwrap_or("").to_owned();
        let user_code = given.text("user_code").unwrap_or("").to_owned();
        let page = Url::parse(&js::string(first(given.at("verification_uri"), given.at("verification_url")))).ok();
        // The person types the code on the sign-in server's own page, and on no other.
        let device_page = |host: &str| {
            [".microsoft.com", ".microsoftonline.com", ".microsoftonline.us", ".microsoftonline.cn", ".chinacloudapi.cn"]
                .iter()
                .any(|suffix| host.ends_with(suffix) || host == &suffix[1..])
        };
        let page = match page {
            Some(page) if page.scheme() == "https" && page.username().is_empty() && page.password().is_none() && device_page(page.host_str().unwrap_or("")) => {
                page
            }
            _ => {
                return Err(Error::new(format!(
                    "{}'s sign-in named a page to enter its code on that isn't Microsoft's, which Botkins doesn't accept.",
                    server.name
                )));
            }
        };
        let expires = js::to_number(given.at("expires_in"));
        let default_ms = if expires > 0.0 { expires * 1000.0 } else { 900_000.0 };
        let patience = how.patience.unwrap_or(SIGN_IN_TIMEOUT).as_millis() as f64;
        let lasts = default_ms.min(patience);
        let ends = time::now_ms() as f64 + lasts;
        let mut every = (js::to_number(given.at("interval"))
            .max(0.0)
            .max(if js::to_number(given.at("interval")).is_finite() && js::to_number(given.at("interval")) != 0.0 { 1.0 } else { 5.0 }))
            * 1000.0;
        if !every.is_finite() {
            every = 5000.0;
        }
        let wake = Arc::new(Notify::new());
        {
            let wake = wake.clone();
            *flow.cancel.lock() = Some(Arc::new(move || wake.notify_one()));
        }
        let mut shown: Option<listener::CodePage> = None;
        let outcome = async {
            if own_page {
                let code_page = listener::code_page(&server.name, &user_code, page.as_str(), Duration::from_millis(lasts as u64))
                    .await
                    .map_err(|_| Error::new("fetch failed"))?;
                let url = code_page.url.clone();
                shown = Some(code_page);
                open(url, OpenInfo::default()).await?;
            } else {
                open(
                    page.as_str().to_owned(),
                    OpenInfo { code: Some(user_code.clone()), expires_in: Some(js::round(lasts / 1000.0) as u64), ..OpenInfo::default() },
                )
                .await?;
            }
            loop {
                let wait = every.min((ends - time::now_ms() as f64).max(0.0));
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_millis(wait as u64)) => {}
                    () = wake.notified() => {}
                }
                flow.check()?;
                if time::now_ms() as f64 >= ends {
                    return Err(Error::new("The sign-in code ran out before it was entered. Start the sign-in again."));
                }
                let polled = [("grant_type", DEVICE_GRANT), ("device_code", device_code.as_str())];
                let attempt = tokio::select! {
                    reply = self.token_request(meta, app, &polled) => reply,
                    () = flow.abort.cancelled() => return Err(cancelled()),
                };
                match attempt {
                    Ok(reply) => {
                        flow.check()?;
                        if found.entra {
                            rules::check_entra_id_token(&reply, &found.issuer)?;
                        }
                        let kept = Kept { client_id: app.client_id.clone(), registered: false, client_secret: None, redirect_uri: None };
                        self.keep(server, found, &kept, &reply, wanted, how.finished.as_ref())?;
                        return Ok(self.status(server));
                    }
                    Err(error) => {
                        flow.check()?;
                        match coded(&error) {
                            Some("authorization_pending") => continue,
                            Some("slow_down") => {
                                every += 5000.0;
                                continue;
                            }
                            Some("expired_token") => return Err(Error::new("The sign-in code ran out before it was entered. Start the sign-in again.")),
                            Some("access_denied" | "authorization_declined") => return Err(cancelled()),
                            _ => return Err(error),
                        }
                    }
                }
            }
        }
        .await;
        if let Some(shown) = shown {
            shown.close();
        }
        outcome
    }

    /// Takes a sign-in a paired phone made, so the person doesn't sign in a second time here. The phone hands over
    /// its own client and tokens: `{ clientId, accessToken, refreshToken?, expiresIn?, scope?, redirectUri }`.
    /// Nothing in the grant chooses an address: every endpoint comes from discovery, exactly as in `sign_in`, so a
    /// phone can't point Botkins' tokens anywhere.
    pub async fn adopt(&self, server: &Target, grant: &Value) -> Result<Value> {
        let text = |value: &Value, max: usize| value.as_str().is_some_and(|text| !text.is_empty() && js::len(text) <= max);
        let present = |name: &str| !grant.at(name).is_null();
        let complete = grant.is_object()
            && text(grant.at("clientId"), 4096)
            && text(grant.at("accessToken"), 4096)
            && (!present("refreshToken") || text(grant.at("refreshToken"), 4096))
            && (!present("expiresIn") || grant.at("expiresIn").as_f64().is_some_and(|number| number.is_finite() && number > 0.0))
            && (!present("scope") || grant.at("scope").as_str().is_some_and(|scope| js::len(scope) <= 512))
            && grant.at("redirectUri").as_str().is_some_and(|redirect| js::len(redirect) <= 512);
        if !complete {
            return Err(Error::new(format!("The phone's sign-in for {} is incomplete.", server.name)));
        }
        let found = self.discover(server, &Hint::default()).await?;
        let meta = &found.meta;
        // A browser sign-in that is still open would write over this one.
        self.cancel(&server.id, None);
        let mut data = Map::new();
        data.insert("grantId".into(), json!(b64(&bk_base::random_bytes::<18>())));
        data.insert("issuer".into(), json!(found.issuer));
        data.insert("tokenEndpoint".into(), meta.at("token_endpoint").clone());
        if meta.truthy("revocation_endpoint") {
            data.insert("revocationEndpoint".into(), meta.at("revocation_endpoint").clone());
        }
        data.insert("limit".into(), json!(found.limit));
        if meta.at("token_endpoint_auth_methods_supported").is_array() {
            data.insert("authMethods".into(), meta.at("token_endpoint_auth_methods_supported").clone());
        }
        data.insert("resource".into(), json!(found.resource));
        data.insert("url".into(), json!(server.url));
        data.insert("redirectUri".into(), grant.at("redirectUri").clone());
        data.insert("clientId".into(), grant.at("clientId").clone());
        data.insert("registered".into(), json!(true));
        let mut reply = json!({"access_token": grant.at("accessToken"), "token_type": "Bearer"});
        if present("expiresIn") {
            reply.put("expires_in", grant.at("expiresIn").clone());
        }
        if present("refreshToken") {
            reply.put("refresh_token", grant.at("refreshToken").clone());
        }
        if present("scope") {
            reply.put("scope", grant.at("scope").clone());
        }
        data.extend(Self::tokens(&reply, &Value::Null));
        self.write(server, &Value::Object(data))?;
        self.changed();
        Ok(self.status(server))
    }

    /// The answer to an open sign-in, as the address the browser was sent back to, pasted by the person when the
    /// browser is on another device. It is judged as the browser's own answer is: `state` must be this sign-in's,
    /// and `sign_in` then checks `iss`. Says why an address is turned away; the sign-in stays open for the right one.
    pub fn answer(&self, server_id: &str, address: &str) -> Result<()> {
        let take = self.running(server_id).and_then(|flow| flow.take.lock().clone());
        let Some(take) = take else { return Err(Error::coded("NO_SIGN_IN", "No sign-in is waiting for that address. Start the sign-in again.")) };
        take(address)
    }

    /// Ends a sign-in, in whatever state it is in. Whether there was one.
    pub fn cancel(&self, server_id: &str, reason: Option<&str>) -> bool {
        let Some(flow) = self.running(server_id) else { return false };
        if let Some(reason) = reason {
            *flow.reason.lock() = Some(reason.to_owned());
        }
        // Whatever state the sign-in is in: before the page, waiting, after the address was taken, with the token request out.
        flow.cancelled.store(true, Ordering::SeqCst);
        let cancel = flow.cancel.lock().clone();
        if let Some(cancel) = cancel {
            cancel();
        }
        flow.abort.cancel();
        true
    }

    /// Forgets a server's tokens, telling the sign-in server when it offers a way to.
    pub async fn sign_out(&self, server: &Target) {
        let saved = self.read(server);
        self.cancel(&server.id, None);
        self.credentials.remove(&Self::entry(server));
        self.changed();
        let Some(saved) = saved else { return };
        let token = [saved.at("refreshToken"), saved.at("accessToken")].into_iter().find(|token| bk_base::json::truthy(token)).map(js::string);
        if saved.truthy("revocationEndpoint")
            && let Some(token) = token
        {
            let limit = saved.whole("limit").unwrap_or(0).clamp(0, 2) as u8;
            // The tokens are gone from this computer either way.
            let Ok(address) = rules::endpoint(&js::string(saved.at("revocationEndpoint")), "sign-out address", limit) else { return };
            let body = form(&[("token", &token), ("client_id", &js::string(saved.at("clientId")))]);
            let _ = self.http.post(address).timeout(Duration::from_secs(5)).header("content-type", "application/x-www-form-urlencoded").body(body).send().await;
        }
    }

    /// Marks a server as needing the person to sign in again.
    pub fn lapse(&self, server: &Target, saved: &Value) -> Result<()> {
        if saved.truthy("needsSignIn") {
            return Ok(());
        }
        let mut next = saved.clone();
        next.put("needsSignIn", true);
        self.write(server, &next)?;
        self.changed();
        Ok(())
    }

    /// Renews a server's access token with its refresh token. One renewal at a time per server.
    pub async fn renew(self: &Arc<Self>, server: &Target, client: Option<&Client>) -> Option<Value> {
        let running = self.renewals.lock().get(&server.id).cloned();
        if let Some(running) = running {
            return running.await;
        }
        let me = self.clone();
        let target = server.clone();
        let client = client.cloned();
        let work: BoxFuture<'static, Option<Value>> = Box::pin(async move {
            let result = me.renew_once(&target, client.as_ref()).await;
            me.renewals.lock().remove(&target.id);
            result
        });
        let shared = work.shared();
        self.renewals.lock().insert(server.id.clone(), shared.clone());
        shared.await
    }

    async fn renew_once(&self, server: &Target, client: Option<&Client>) -> Option<Value> {
        let saved = self.read(server)?;
        if !saved.truthy("refreshToken") || saved.truthy("needsSignIn") {
            return None;
        }
        // A sign-out, fresh consent, or scope refusal while the token request is out wins over it.
        let unchanged = || self.read(server).as_ref() == Some(&saved);
        let attempt = async {
            let limit = saved.whole("limit").unwrap_or(0).clamp(0, 2) as u8;
            let endpoint = rules::endpoint(&js::string(saved.at("tokenEndpoint")), "token address", limit)?;
            let meta = json!({"token_endpoint": endpoint, "token_endpoint_auth_methods_supported": saved.at("authMethods").clone()});
            let secret =
                if saved.truthy("registered") { saved.text("clientSecret").map(str::to_owned) } else { client.and_then(|client| client.client_secret.clone()) };
            let app = Client { client_id: js::string(saved.at("clientId")), client_secret: secret, bound_to: None };
            let refresh = js::string(saved.at("refreshToken"));
            let resource = js::string(saved.at("resource"));
            let mut fields: Vec<(&str, &str)> = vec![("grant_type", "refresh_token"), ("refresh_token", &refresh)];
            if saved.truthy("resource") && saved.at("sendResource") != &json!(false) {
                fields.push(("resource", &resource));
            }
            // Entra v2 names what a token is for by its scope, never by `resource`.
            let scope = rules::entra_scope(saved.text("scope"), true).unwrap_or_default();
            if saved.at("sendResource") == &json!(false) && saved.truthy("scope") {
                fields.push(("scope", &scope));
            }
            self.token_request(&meta, &app, &fields).await
        }
        .await;
        match attempt {
            Ok(reply) => {
                if !unchanged() {
                    return None;
                }
                let mut next = saved.clone();
                next.drop_field("needsSignIn");
                for (key, value) in Self::tokens(&reply, &saved) {
                    next.put(&key, value);
                }
                if !js::to_number(reply.at("expires_in")).is_finite() {
                    next.drop_field("expiresAt");
                }
                self.write(server, &next).ok()?;
                self.changed();
                Some(next)
            }
            Err(error) => {
                // The sign-in itself has ended (revoked or expired). Anything else may work next time.
                if matches!(coded(&error), Some("invalid_grant" | "invalid_client")) && unchanged() {
                    let mut next = saved.clone();
                    for key in ["accessToken", "refreshToken", "expiresAt"] {
                        next.drop_field(key);
                    }
                    next.put("needsSignIn", true);
                    let _ = self.write(server, &next);
                    self.changed();
                }
                None
            }
        }
    }

    /// A token for a server's requests, without involving the person: the saved one while it is good, a renewed one
    /// when it isn't or when the server turned it down. None when the person has to sign in.
    pub async fn token(self: &Arc<Self>, server: &Target, request: &TokenRequest) -> Result<Option<Token>> {
        let mut reason = request.reason.clone().unwrap_or_else(|| "initial".to_owned());
        let Some(mut saved) = self.read(server) else { return Ok(None) };
        if saved.truthy("needsSignIn") {
            return Ok(None);
        }
        // A sign-in made for another address is never sent to this one.
        if saved.truthy("url") && saved.text("url") != Some(server.url.as_str()) {
            return Ok(None);
        }
        // An old challenge must not invalidate a newer sign-in or rotate a newer token.
        if let Some(rejected) = request.rejected_access_token.as_deref().filter(|rejected| !rejected.is_empty())
            && saved.text("accessToken") != Some(rejected)
        {
            if reason == "upscope" {
                return Ok(None);
            }
            reason = "initial".to_owned();
        }
        let now = time::now_ms();
        let usable = |saved: &Value| saved.truthy("accessToken") && !saved.truthy("needsSignIn");
        let live = |saved: &Value| usable(saved) && (!saved.truthy("expiresAt") || saved.number("expiresAt").unwrap_or(0.0) > now as f64);
        let good = |saved: &Value| usable(saved) && (!saved.truthy("expiresAt") || saved.number("expiresAt").unwrap_or(0.0) - now as f64 > EARLY_MS as f64);
        if reason == "upscope" {
            self.lapse(server, &saved)?;
            return Ok(None);
        }
        if reason != "initial" || !good(&saved) {
            match self.renew(server, request.client.as_ref()).await {
                Some(renewed) => saved = renewed,
                None => {
                    let Some(held) = self.read(server) else { return Ok(None) };
                    saved = held;
                    // The server turned the token down and there is nothing to renew it with: the person signs in again.
                    if reason == "reauth" && !saved.truthy("refreshToken") {
                        self.lapse(server, &saved)?;
                    }
                    // A renewal that failed for now (the network, the sign-in server) doesn't end the sign-in:
                    // the token is still handed out while it lasts, unless the server just turned it down.
                    if reason == "reauth" || !live(&saved) {
                        return Ok(None);
                    }
                }
            }
        }
        if !usable(&saved) {
            return Ok(None);
        }
        let expires = saved.truthy("expiresAt").then(|| ((saved.number("expiresAt").unwrap_or(0.0) - time::now_ms() as f64) / 1000.0).round().max(1.0) as i64);
        Ok(Some(Token { access_token: js::string(saved.at("accessToken")), token_type: rules::scheme(saved.text("tokenType")), expires_in: expires }))
    }
}

/// What a sign-in run holds that has to be let go of at its end.
#[derive(Default)]
struct Run {
    listener: Option<Listener>,
    entra: bool,
}

/// The app a finished sign-in was made with.
struct Kept {
    client_id: String,
    registered: bool,
    client_secret: Option<String>,
    redirect_uri: Option<String>,
}
