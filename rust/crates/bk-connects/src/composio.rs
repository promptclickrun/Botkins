//! Marketplace › Apps on the computer: the apps of the person's own Composio account, read and connected through the computer's
//! Composio tool (the MCP server at `https://connect.composio.dev/mcp`) and its sign-in. Follows `desktop/desktop/composio.mjs`.
//!
//! Requests go only to Composio's address (no redirect is followed) and to the public catalog. The token comes from the tool's
//! sign-in and is never logged, returned or kept here.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_tools::summary::locale_compare;
use futures_util::{FutureExt, StreamExt, future::Shared, stream::BoxStream};
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;

/// The app capability a window checks before it shows Apps for a computer it uses from afar.
pub const COMPOSIO_APPS: &str = "composio-apps-v1";
/// Composio's tool server.
pub const MCP_URL: &str = "https://connect.composio.dev/mcp";
/// The public list of Composio's apps.
pub const CATALOG_URL: &str = "https://catalog.bighelp.app/v1/composio/catalog.json";
/// What a caller is told when Botkins has no sign-in for Composio.
pub const SIGN_IN_FIRST: &str = "Sign in with Composio first.";

const CATALOG_MAX_AGE: i64 = 60 * 60 * 1000;
const CATALOG_MAX_BYTES: usize = 16 * 1024 * 1024;
const PROTOCOL: &str = "2025-06-18";
const TIMEOUT: Duration = Duration::from_secs(30);
const BATCH: usize = 25;
const MAX_SLUGS: usize = 50;

static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9_]{1,64}$").expect("a fixed pattern"));
static HTTPS_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https://").expect("a fixed pattern"));
const SPACE: &str = r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
static CONNECTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)connected the apps:{SPACE}*([^.]*)\.")).expect("a fixed pattern"));

/// What a sentence about Composio says.
pub fn failure(message: impl Into<String>) -> Error {
    Error::new(message)
}

/// Whether this is the refusal for a computer that isn't signed in to Composio.
pub fn is_sign_in_first(error: &Error) -> bool {
    !error.is_system() && error.message() == SIGN_IN_FIRST
}

/// Whether a text is an app's Composio slug.
pub fn is_slug(text: &str) -> bool {
    SLUG.is_match(text)
}

/// A text with its ends trimmed, or empty for anything that is not text.
fn str_of(value: &Value) -> &str {
    value.as_str().map_or("", js::trim)
}

fn same_url(url: &Value) -> bool {
    url.as_str().is_some_and(|url| url.trim_end_matches('/').to_lowercase() == MCP_URL)
}

/// The computer's Composio tool: the remote server at Composio's address.
pub fn composio_server(servers: &[Value]) -> Option<&Value> {
    servers.iter().find(|server| server.is_object() && server.text("type") != Some("stdio") && same_url(server.at("url")))
}

// ── The catalog ──────────────────────────────────────────────────────────────────────────────

/// Checks and shapes the catalog, as the phone's `parseCatalog`. Entries that don't fit are dropped. Refuses when the whole thing is wrong.
pub fn parse_catalog(raw: &Value) -> Result<Value> {
    let listed = |key: &str| raw.at(key).is_array();
    if !raw.is_object() || raw.at("schemaVersion").as_f64() != Some(1.0) || !listed("toolkits") || !listed("categories") {
        return Err(failure("The app list has a shape this app doesn't know."));
    }
    let mut names: Vec<(String, String)> = Vec::new();
    for item in raw.list("categories") {
        let (id, name) = (str_of(item.at("id")), str_of(item.at("name")));
        if !id.is_empty() && js::len(id) <= 64 && !name.is_empty() && js::len(name) <= 80 {
            match names.iter_mut().find(|(kept, _)| kept == id) {
                Some(kept) => kept.1 = name.to_owned(),
                None => names.push((id.to_owned(), name.to_owned())),
            }
        }
    }
    let mut toolkits: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut counts: Vec<(String, i64)> = Vec::new();
    for item in raw.list("toolkits") {
        if !item.is_object() {
            continue;
        }
        let (slug, name) = (str_of(item.at("slug")), str_of(item.at("name")));
        if !SLUG.is_match(slug) || name.is_empty() || js::len(name) > 80 || seen.iter().any(|kept| kept == slug) {
            continue;
        }
        let logo = str_of(item.at("logo"));
        let mut categories: Vec<String> = Vec::new();
        for id in item.list("categories").iter().map(str_of) {
            if names.iter().any(|(kept, _)| kept == id) && !categories.iter().any(|kept| kept == id) {
                categories.push(id.to_owned());
            }
        }
        for id in &categories {
            match counts.iter_mut().find(|(kept, _)| kept == id) {
                Some(kept) => kept.1 += 1,
                None => counts.push((id.clone(), 1)),
            }
        }
        toolkits.push(json!({
            "slug": slug,
            "name": name,
            "description": js::head(str_of(item.at("description")), 280),
            "logo": if HTTPS_PREFIX.is_match(logo) { Value::from(logo) } else { Value::Null },
            "categories": categories,
            "noAuth": item.yes("noAuth"),
        }));
        seen.push(slug.to_owned());
    }
    if toolkits.is_empty() {
        return Err(failure("The app list is empty."));
    }
    let mut categories: Vec<(String, String, i64)> = names
        .into_iter()
        .map(|(id, name)| {
            let count = counts.iter().find(|(kept, _)| *kept == id).map_or(0, |(_, count)| *count);
            (id, name, count)
        })
        .filter(|(.., count)| *count > 0)
        .collect();
    categories.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| locale_compare(&a.1, &b.1)));
    Ok(json!({
        "revision": str_of(raw.at("revision")),
        "categories": categories.into_iter().map(|(id, name, count)| json!({ "id": id, "name": name, "count": count })).collect::<Vec<_>>(),
        "toolkits": toolkits,
    }))
}

// ── Accounts, as COMPOSIO_MANAGE_CONNECTIONS answers ─────────────────────────────────────────

/// Where one account stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    Pending,
    Failed,
    Other,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Pending => "pending",
            Self::Failed => "failed",
            Self::Other => "other",
        }
    }
}

/// How Composio's word for a status reads.
pub fn status_of(value: &Value) -> Status {
    let status = value.as_str().map(str::to_lowercase).unwrap_or_default();
    match status.as_str() {
        "active" => Status::Active,
        "initiated" | "initializing" | "pending" => Status::Pending,
        "failed" | "expired" | "inactive" | "revoked" => Status::Failed,
        _ => Status::Other,
    }
}

/// One account of an app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub id: String,
    pub status: Status,
    pub label: Option<String>,
}

impl Account {
    pub fn is_active(&self) -> bool {
        self.status == Status::Active
    }

    pub fn to_value(&self) -> Value {
        let mut out = json!({ "id": self.id, "status": self.status.as_str() });
        if let Some(label) = &self.label {
            out["label"] = Value::from(label.as_str());
        }
        out
    }
}

fn accounts_of(value: &Value) -> Vec<Account> {
    let mut out = Vec::new();
    for item in value.as_array().map(Vec::as_slice).unwrap_or_default() {
        if !item.is_object() {
            continue;
        }
        let id = match (item.at("id").as_str(), item.at("account_id").as_str()) {
            (Some(id), _) => id,
            (None, Some(id)) => id,
            _ => "",
        };
        if id.is_empty() || js::len(id) > 200 {
            continue;
        }
        let email = item.at("user_info").text("email").filter(|text| !text.is_empty());
        let alias = item.text("alias").filter(|text| !text.is_empty());
        let label = email.or(alias).map(|label| js::head(label, 120).to_owned()).filter(|label| !label.is_empty());
        out.push(Account { id: id.to_owned(), status: status_of(item.at("status")), label });
    }
    out
}

/// The JSON a tool answered with, as `{ successful, data, error }`: `data`. Valid structured output is read first, then the
/// JSON-in-text form Composio sends when there is none.
pub fn payload_of(result: &Value) -> Result<Value> {
    let structured = result.at("structuredContent");
    let mut body = if structured.is_object() { Some(structured.clone()) } else { None };
    if body.is_none() {
        let part = result.list("content").iter().find(|part| part.text("type") == Some("text") && part.at("text").is_string());
        let text = part.and_then(|part| part.text("text")).filter(|text| !text.is_empty());
        body = text.and_then(|text| serde_json::from_str::<Value>(text).ok());
    }
    let body = body.filter(|body| body.is_object() || body.is_array());
    let Some(body) = body else { return Err(failure("Composio answered in a way the app doesn't know.")) };
    if json::truthy(result.at("isError")) || body.at("successful") == &Value::Bool(false) {
        let message = body.text("error").filter(|error| js::len(error) < 160).unwrap_or("Composio couldn't do that.");
        return Err(failure(message));
    }
    let data = body.at("data");
    Ok(if data.is_object() || data.is_array() { data.clone() } else { json!({}) })
}

/// An https address, unchanged, or nothing.
pub fn https_url(value: &Value) -> Option<String> {
    let text = value.as_str().filter(|text| js::len(text) <= 4096)?;
    (url::Url::parse(text).ok()?.scheme() == "https").then(|| text.to_owned())
}

/// What COMPOSIO_MANAGE_CONNECTIONS said of one app.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    /// The app's own status, or nothing when the reply names none.
    pub status: Option<Status>,
    /// The page to sign in on (https only, unchanged).
    pub redirect_url: Option<String>,
    /// The account an attempt made.
    pub account_id: Option<String>,
    pub accounts: Vec<Account>,
    pub error: Option<String>,
}

impl Entry {
    pub fn to_value(&self) -> Value {
        let mut out = json!({ "status": self.status.map_or(Value::Null, |status| Value::from(status.as_str())), "redirectUrl": self.redirect_url });
        if let Some(id) = &self.account_id {
            out["accountId"] = Value::from(id.as_str());
        }
        out["accounts"] = Value::Array(self.accounts.iter().map(Account::to_value).collect());
        if let Some(error) = &self.error {
            out["error"] = Value::from(error.as_str());
        }
        out
    }
}

/// The reply's `results`, by app slug. `results` may be an object by slug or an array of entries that name their toolkit; an
/// entry that names no app is dropped. (A slug that is a name of every JavaScript object, `constructor` and `__proto__`, is
/// dropped too: the JavaScript keeps its results in a plain object, which already "has" them.)
pub fn connection_results(data: &Value) -> Vec<(String, Entry)> {
    let results = data.at("results");
    let entries: Vec<(Value, &Value)> = match results {
        Value::Array(list) => {
            list.iter().map(|entry| (if entry.at("toolkit").is_null() { entry.at("name").clone() } else { entry.at("toolkit").clone() }, entry)).collect()
        }
        Value::Object(map) => map.iter().map(|(key, entry)| (Value::from(key.as_str()), entry)).collect(),
        _ => Vec::new(),
    };
    let mut out: Vec<(String, Entry)> = Vec::new();
    for (key, entry) in entries {
        let slug = key.as_str().map(str::to_lowercase).unwrap_or_default();
        if !SLUG.is_match(&slug) || !entry.is_object() || out.iter().any(|(kept, _)| *kept == slug) || slug == "constructor" || slug == "__proto__" {
            continue;
        }
        let accounts = accounts_of(entry.at("accounts"));
        let named = entry.text("connected_account_id").filter(|id| !id.is_empty() && js::len(id) <= 200).map(str::to_owned);
        let account_id = named.or_else(|| accounts.iter().find(|account| account.status == Status::Pending).map(|account| account.id.clone()));
        let error = [entry.at("error_message"), entry.at("error")].into_iter().filter_map(Value::as_str).find(|text| !js::trim(text).is_empty());
        let status = if entry.at("status").is_null() { None } else { Some(status_of(entry.at("status"))) };
        let redirect = if entry.at("redirect_url").is_null() { entry.at("redirectUrl") } else { entry.at("redirect_url") };
        out.push((
            slug,
            Entry { status, redirect_url: https_url(redirect), account_id, accounts, error: error.map(|text| js::head(js::trim(text), 160).to_owned()) },
        ));
    }
    out
}

fn entry_of<'a>(results: &'a [(String, Entry)], slug: &str) -> Option<&'a Entry> {
    results.iter().find(|(kept, _)| kept == slug).map(|(_, entry)| entry)
}

// ── Server-sent events ───────────────────────────────────────────────────────────────────────

fn matching(text: &str, id: i64) -> Option<Value> {
    let value: Value = serde_json::from_str(text).ok()?;
    let found = |message: &Value| message.is_object() && message.at("id").as_i64() == Some(id);
    match &value {
        Value::Array(list) => list.iter().find(|message| found(message)).cloned(),
        other => found(other).then(|| other.clone()),
    }
}

fn take(block: &str, id: i64) -> Option<Value> {
    let data: Vec<&str> = block
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
        .collect();
    if data.is_empty() { None } else { matching(&data.join("\n"), id) }
}

/// The end of the first blank line in a buffer (`\r?\n\r?\n`): where it starts and ends.
fn blank_line(buffer: &[u8]) -> Option<(usize, usize)> {
    let mut at = 0;
    while at < buffer.len() {
        if buffer[at] == b'\r' || buffer[at] == b'\n' {
            let mut cursor = at;
            let line_end = |cursor: &mut usize| -> bool {
                if buffer.get(*cursor) == Some(&b'\r') {
                    *cursor += 1;
                }
                if buffer.get(*cursor) == Some(&b'\n') {
                    *cursor += 1;
                    true
                } else {
                    false
                }
            };
            if line_end(&mut cursor) && line_end(&mut cursor) {
                return Some((at, cursor));
            }
        }
        at += 1;
    }
    None
}

/// Reads a server-sent-event body until the message with `id` arrives.
async fn read_events(mut body: BoxStream<'static, Result<Vec<u8>>>, id: i64) -> Result<Option<Value>> {
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = body.next().await;
        let done = chunk.is_none();
        if let Some(chunk) = chunk {
            buffer.extend_from_slice(&chunk?);
        }
        while let Some((start, end)) = blank_line(&buffer) {
            let block = String::from_utf8_lossy(&buffer[..start]).into_owned();
            buffer.drain(..end);
            if let Some(found) = take(&block, id) {
                return Ok(Some(found));
            }
        }
        if done {
            let rest = String::from_utf8_lossy(&buffer).into_owned();
            return Ok(if js::trim(&rest).is_empty() { None } else { take(&rest, id) });
        }
    }
}

fn http_failure(status: u16) -> Error {
    if status == 401 || status == 403 {
        failure("Composio refused the request.")
    } else if status >= 500 {
        failure("Composio is having trouble. Try again soon.")
    } else {
        failure("Composio didn't take that request.")
    }
}

// ── The way to the network ───────────────────────────────────────────────────────────────────

/// One request.
pub struct Request {
    pub url: String,
    pub post: bool,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

/// An answer, read as it arrives.
pub struct Response {
    pub status: u16,
    /// Names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: BoxStream<'static, Result<Vec<u8>>>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The whole body as text.
    pub async fn text(self) -> Result<String> {
        let mut body = self.body;
        let mut bytes = Vec::new();
        while let Some(chunk) = body.next().await {
            bytes.extend_from_slice(&chunk?);
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// Sends requests. A redirect is an error: the token goes nowhere but where it was meant to.
pub trait Fetch: Send + Sync {
    fn send(&self, request: Request) -> BoxFuture<Result<Response>>;
}

/// The network, over reqwest.
pub struct Network(reqwest::Client);

impl Network {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|error| Error::system(error.to_string()))?;
        Ok(Self(client))
    }
}

impl Fetch for Network {
    fn send(&self, request: Request) -> BoxFuture<Result<Response>> {
        let client = self.0.clone();
        Box::pin(async move {
            let mut call = if request.post { client.post(&request.url) } else { client.get(&request.url) };
            for (name, value) in &request.headers {
                call = call.header(name, value);
            }
            if let Some(body) = request.body {
                call = call.body(body);
            }
            let response = call.send().await.map_err(|error| Error::system(error.to_string()))?;
            if response.status().is_redirection() {
                return Err(Error::system("a redirect"));
            }
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let status = response.status().as_u16();
            let body = response.bytes_stream().map(|chunk| chunk.map(|bytes| bytes.to_vec()).map_err(|error| Error::system(error.to_string()))).boxed();
            Ok(Response { status, headers, body })
        })
    }
}

/// What the client asks of the computer: the tool servers, and the sign-in's token.
pub trait Backend: Send + Sync {
    /// The person's tool servers, as stored.
    fn servers(&self) -> Vec<Value>;
    /// The sign-in's token for a server as `(token type, access token)`, or nothing when there is none. `reason` is "initial" or "reauth".
    fn token(&self, server: &Value, reason: &str) -> BoxFuture<Result<Option<(String, String)>>>;
}

/// What a client is made with.
pub struct Options {
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub catalog_url: String,
    /// Composio's tool address. Tests point it at a listener of their own.
    pub mcp_url: String,
    pub fetch: Option<Arc<dyn Fetch>>,
}

impl Default for Options {
    fn default() -> Self {
        Self { now: Arc::new(bk_base::now_ms), catalog_url: CATALOG_URL.into(), mcp_url: MCP_URL.into(), fetch: None }
    }
}

/// The catalog as it is kept: with the ETag it came with, and when it was last asked about.
#[derive(Clone)]
struct Held {
    catalog: Value,
    etag: Option<String>,
    checked_at: i64,
}

/// The session with Composio's tool server: the server it belongs to, and Composio's session id.
#[derive(Clone)]
struct Session {
    key: String,
    id: Option<String>,
}

struct Inner {
    backend: Arc<dyn Backend>,
    fetch: Arc<dyn Fetch>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    catalog_url: String,
    mcp_url: String,
    dir: Option<PathBuf>,
    version: String,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    session: Option<Session>,
    opening: Option<Shared<BoxFuture<Result<()>>>>,
    next_id: i64,
    held: Option<Held>,
    read_disk: bool,
    checking: Option<Shared<BoxFuture<Result<Value>>>>,
}

/// The apps calls of one computer.
#[derive(Clone)]
pub struct Composio(Arc<Inner>);

/// What a post came back with.
struct Posted {
    status: u16,
    message: Option<Value>,
}

impl Composio {
    /// `dir` is where the catalog is kept; `version` is the app's, told to Composio.
    pub fn new(backend: Arc<dyn Backend>, dir: Option<&Path>, version: &str, options: Options) -> Result<Self> {
        let fetch = match options.fetch {
            Some(fetch) => fetch,
            None => Arc::new(Network::new()?),
        };
        Ok(Self(Arc::new(Inner {
            backend,
            fetch,
            now: options.now,
            catalog_url: options.catalog_url,
            mcp_url: options.mcp_url,
            dir: dir.map(Path::to_path_buf),
            version: version.to_owned(),
            state: Mutex::new(State { next_id: 1, ..State::default() }),
        })))
    }

    /// Forgets the MCP session (after the tool signed out, or for tests).
    pub fn reset(&self) {
        let mut state = self.0.state.lock();
        state.session = None;
        state.opening = None;
    }

    /// The requested Composio account, or the computer's default one for owner Settings calls.
    fn server(&self, server_id: Option<&str>) -> Result<Value> {
        let servers = self.0.backend.servers();
        let found = match server_id {
            Some(id) => servers.iter().find(|server| server.text("id") == Some(id)),
            None => composio_server(&servers),
        };
        let Some(found) = found.filter(|found| json::truthy(found.at("oauth"))) else { return Err(failure(SIGN_IN_FIRST)) };
        if composio_server(std::slice::from_ref(found)).is_none() {
            return Err(failure("That Composio account can't be used."));
        }
        Ok(found.clone())
    }

    async fn bearer(&self, found: &Value, reason: &str) -> Result<String> {
        match self.0.backend.token(found, reason).await {
            Ok(Some((kind, access))) if !access.is_empty() => Ok(format!("{} {}", if kind.is_empty() { "Bearer" } else { &kind }, access)),
            Ok(_) => Err(failure(SIGN_IN_FIRST)),
            Err(error) if !error.is_system() && error.message() == SIGN_IN_FIRST => Err(error),
            Err(_) => Err(failure("Couldn't reach Composio. Check the connection and try again.")),
        }
    }

    async fn post(&self, found: &Value, payload: Value, id: Option<i64>) -> Result<Posted> {
        let work = self.post_inside(found, payload, id);
        match tokio::time::timeout(TIMEOUT, work).await {
            Ok(result) => result,
            Err(_) => Err(failure("Composio took too long to answer.")),
        }
    }

    async fn post_inside(&self, found: &Value, payload: Value, id: Option<i64>) -> Result<Posted> {
        let key = format!("{} {}", js::string(found.at("id")), js::string(found.at("url")));
        let body = js::stringify(&payload);
        let send = |authorization: String| {
            let mut headers = vec![
                ("Content-Type".to_owned(), "application/json".to_owned()),
                ("Accept".to_owned(), "application/json, text/event-stream".to_owned()),
                ("Authorization".to_owned(), authorization),
                ("MCP-Protocol-Version".to_owned(), PROTOCOL.to_owned()),
            ];
            if let Some(session) = self.0.state.lock().session.as_ref().filter(|session| session.key == key)
                && let Some(id) = session.id.as_deref().filter(|id| !id.is_empty())
            {
                headers.push(("Mcp-Session-Id".to_owned(), id.to_owned()));
            }
            // Only ever Composio's own address, and no redirect: the token goes nowhere else.
            self.0.fetch.send(Request { url: self.0.mcp_url.clone(), post: true, headers, body: Some(body.clone()) })
        };
        let reached = |error: Error| {
            if is_sign_in_first(&error) || !error.is_system() { error } else { failure("Couldn't reach Composio. Check the connection and try again.") }
        };
        let mut response = send(self.bearer(found, "initial").await?).await.map_err(reached)?;
        if response.status == 401 {
            let _ = response.text().await;
            response = send(self.bearer(found, "reauth").await?).await.map_err(reached)?;
        }
        if let Some(session) = response.header("mcp-session-id").filter(|session| js::len(session) <= 200 && !session.is_empty()) {
            self.0.state.lock().session = Some(Session { key: key.clone(), id: Some(session.to_owned()) });
        }
        let status = response.status;
        let Some(id) = id.filter(|_| response.ok() && status != 202) else {
            let _ = response.text().await;
            return Ok(Posted { status, message: None });
        };
        let streaming = response.header("content-type").unwrap_or_default().contains("text/event-stream");
        let message = if streaming { read_events(response.body, id).await.map_err(reached)? } else { matching(&response.text().await.map_err(reached)?, id) };
        Ok(Posted { status, message })
    }

    fn open(&self, found: &Value) -> Shared<BoxFuture<Result<()>>> {
        let mut state = self.0.state.lock();
        if let Some(opening) = &state.opening {
            return opening.clone();
        }
        let (me, found) = (self.clone(), found.clone());
        let opening: BoxFuture<Result<()>> = Box::pin(async move {
            let key = format!("{} {}", js::string(found.at("id")), js::string(found.at("url")));
            let id = me.next_id();
            me.0.state.lock().session = None;
            let hello = json!({
                "jsonrpc": "2.0", "id": id, "method": "initialize",
                "params": { "protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": { "name": "Botkins", "version": me.0.version } },
            });
            let outcome = async {
                let Posted { status, message } = me.post(&found, hello, Some(id)).await?;
                let refused = message.as_ref().map(|message| json::truthy(message.at("error"))).unwrap_or(true);
                if status >= 300 || refused {
                    let said = message.as_ref().map(|message| message.at("error").at("message")).filter(|said| json::truthy(said));
                    return Err(match said {
                        Some(said) => failure(js::head(&js::string(said), 160)),
                        None => http_failure(if status == 0 { 502 } else { status }),
                    });
                }
                me.post(&found, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), None).await?;
                let mut state = me.0.state.lock();
                if state.session.is_none() {
                    state.session = Some(Session { key, id: None });
                }
                Ok(())
            }
            .await;
            if outcome.is_err() {
                me.0.state.lock().opening = None;
            }
            outcome
        });
        let shared = opening.shared();
        state.opening = Some(shared.clone());
        shared
    }

    fn next_id(&self) -> i64 {
        let mut state = self.0.state.lock();
        let id = state.next_id;
        state.next_id += 1;
        id
    }

    /// Calls a method and returns its result. Opens the session first, and again once if Composio forgot it.
    async fn rpc(&self, method: &str, params: Option<Value>, server_id: Option<&str>) -> Result<Value> {
        let found = self.server(server_id)?;
        let key = format!("{} {}", js::string(found.at("id")), js::string(found.at("url")));
        if self.0.state.lock().session.as_ref().is_some_and(|session| session.key != key) {
            self.reset();
        }
        for attempt in 0.. {
            self.open(&found).await?;
            let id = self.next_id();
            let mut call = json!({ "jsonrpc": "2.0", "id": id, "method": method });
            if let Some(params) = &params {
                call["params"] = params.clone();
            }
            let Posted { status, message } = self.post(&found, call, Some(id)).await?;
            if status == 404 && attempt == 0 {
                self.reset();
                continue;
            }
            if status >= 300 {
                return Err(http_failure(status));
            }
            let Some(message) = message else { return Err(failure("Composio didn't answer.")) };
            if json::truthy(message.at("error")) {
                let said = message.at("error").at("message");
                let said = if json::truthy(said) { js::string(said) } else { "Composio couldn't do that.".to_owned() };
                return Err(failure(js::head(&said, 160)));
            }
            return Ok(message.at("result").clone());
        }
        Err(failure("Composio didn't answer."))
    }

    async fn manage(&self, toolkits: Value, server_id: Option<&str>) -> Result<Value> {
        let result = self.rpc("tools/call", Some(json!({ "name": "COMPOSIO_MANAGE_CONNECTIONS", "arguments": { "toolkits": toolkits } })), server_id).await?;
        payload_of(&result)
    }

    // ── The catalog, kept on disk with its ETag ──

    fn body_file(&self) -> Option<PathBuf> {
        self.0.dir.as_ref().map(|dir| dir.join("composio-catalog.json"))
    }

    fn meta_file(&self) -> Option<PathBuf> {
        self.0.dir.as_ref().map(|dir| dir.join("composio-catalog.meta.json"))
    }

    fn write(&self, file: &Path, text: &str) {
        // The copy on disk is a convenience; the list still works from memory.
        let _ = (|| -> std::io::Result<()> {
            if let Some(dir) = &self.0.dir {
                std::fs::create_dir_all(dir)?;
            }
            let temp = PathBuf::from(format!("{}.tmp", file.display()));
            write_private(&temp, text.as_bytes())?;
            std::fs::rename(&temp, file)
        })();
    }

    /// The copy kept on disk, when it parses.
    fn read_kept(&self, body: &Path) -> Option<Held> {
        let catalog = parse_catalog(&serde_json::from_slice::<Value>(&std::fs::read(body).ok()?).ok()?).ok()?;
        let meta: Value =
            self.meta_file().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Value::Null);
        Some(Held { catalog, etag: meta.text("etag").map(str::to_owned), checked_at: meta.at("checkedAt").as_f64().map_or(0, |at| at as i64) })
    }

    fn load_kept(&self) {
        let mut state = self.0.state.lock();
        if state.read_disk || state.held.is_some() {
            return;
        }
        let Some(body) = self.body_file() else { return };
        state.read_disk = true;
        state.held = self.read_kept(&body);
    }

    /// Asks the catalog's server, with the held copy's ETag.
    fn check(&self) -> Shared<BoxFuture<Result<Value>>> {
        let mut state = self.0.state.lock();
        if let Some(checking) = &state.checking {
            return checking.clone();
        }
        let me = self.clone();
        let work: BoxFuture<Result<Value>> = Box::pin(async move {
            let outcome = tokio::time::timeout(TIMEOUT, me.fetch_catalog()).await.unwrap_or_else(|_| Err(failure("The app list didn't load.")));
            me.0.state.lock().checking = None;
            outcome
        });
        let shared = work.shared();
        state.checking = Some(shared.clone());
        shared
    }

    async fn fetch_catalog(&self) -> Result<Value> {
        let held = self.0.state.lock().held.clone();
        let mut headers = vec![("Accept".to_owned(), "application/json".to_owned())];
        if let Some(etag) = held.as_ref().and_then(|held| held.etag.as_deref()) {
            headers.push(("If-None-Match".to_owned(), etag.to_owned()));
        }
        let didnt_load = || failure("The app list didn't load.");
        let response = self.0.fetch.send(Request { url: self.0.catalog_url.clone(), post: false, headers, body: None }).await.map_err(|_| didnt_load())?;
        if response.status == 304
            && let Some(held) = held
        {
            let renewed = Held { checked_at: (self.0.now)(), ..held };
            if let Some(file) = self.meta_file() {
                self.write(&file, &meta_text(renewed.etag.as_deref(), renewed.checked_at));
            }
            let catalog = renewed.catalog.clone();
            self.0.state.lock().held = Some(renewed);
            return Ok(catalog);
        }
        if !response.ok() {
            return Err(didnt_load());
        }
        let etag = response.header("etag").map(str::to_owned);
        let text = response.text().await.map_err(|_| didnt_load())?;
        if js::len(&text) > CATALOG_MAX_BYTES {
            return Err(failure("The app list is too big."));
        }
        let raw: Value = serde_json::from_str(&text).map_err(|_| didnt_load())?;
        let catalog = parse_catalog(&raw)?;
        let held = Held { catalog: catalog.clone(), etag, checked_at: (self.0.now)() };
        if let (Some(body), Some(meta)) = (self.body_file(), self.meta_file()) {
            self.write(&body, &text);
            self.write(&meta, &meta_text(held.etag.as_deref(), held.checked_at));
        }
        self.0.state.lock().held = Some(held);
        Ok(catalog)
    }

    /// The saved copy at once when there is one (checked again in the background once it is an hour old); otherwise the server's.
    /// With `fresh` (a person asked for the list again), the server is asked now, with the saved copy's ETag, and a failure is
    /// said: the caller keeps what it shows.
    pub async fn catalog(&self, fresh: bool) -> Result<Value> {
        self.load_kept();
        let held = self.0.state.lock().held.clone();
        match held {
            Some(held) if !fresh => {
                if (self.0.now)() - held.checked_at >= CATALOG_MAX_AGE {
                    let check = self.check();
                    tokio::spawn(async move {
                        let _ = check.await;
                    });
                }
                Ok(held.catalog)
            }
            _ => self.check().await,
        }
    }

    /// Waits for a check of the catalog that is under way (tests).
    pub async fn settled(&self) {
        let checking = self.0.state.lock().checking.clone();
        if let Some(checking) = checking {
            let _ = checking.await;
        }
    }

    /// The apps the person connected, read from the description of Composio's search tool ("User has manually connected the
    /// apps: gmail, github."). Nothing when the sentence isn't there.
    pub async fn connected(&self, server_id: Option<&str>) -> Result<Option<Vec<String>>> {
        let mut cursor: Option<String> = None;
        for _ in 0..5 {
            let params = cursor.as_ref().map(|cursor| json!({ "cursor": cursor }));
            let result = self.rpc("tools/list", params, server_id).await?;
            if let Some(tool) = result.list("tools").iter().find(|entry| entry.text("name") == Some("COMPOSIO_SEARCH_TOOLS")) {
                let Some(found) = CONNECTED.captures(tool.text("description").unwrap_or_default()) else { return Ok(None) };
                let mut slugs: Vec<String> = Vec::new();
                for slug in found[1].split(',').map(|slug| js::trim(slug).to_lowercase()) {
                    if SLUG.is_match(&slug) && !slugs.contains(&slug) {
                        slugs.push(slug);
                    }
                }
                return Ok(Some(slugs));
            }
            match result.text("nextCursor").filter(|next| !next.is_empty()) {
                Some(next) => cursor = Some(next.to_owned()),
                None => return Ok(None),
            }
        }
        Ok(None)
    }

    /// The accounts of each app, by slug (at most 50). An app with none maps to `[]`.
    pub async fn accounts(&self, slugs: &Value, server_id: Option<&str>) -> Result<Value> {
        let Some(list) = slugs.as_array() else { return Err(failure("Those apps can't be found.")) };
        let mut valid: Vec<&str> = Vec::new();
        for slug in list.iter().filter_map(Value::as_str).filter(|slug| SLUG.is_match(slug)) {
            if !valid.contains(&slug) {
                valid.push(slug);
            }
        }
        valid.truncate(MAX_SLUGS);
        let mut out = Map::new();
        for batch in valid.chunks(BATCH) {
            let toolkits: Vec<Value> = batch.iter().map(|name| json!({ "name": name, "action": "list" })).collect();
            let results = connection_results(&self.manage(Value::Array(toolkits), server_id).await?);
            for slug in batch {
                let accounts = entry_of(&results, slug).map(|entry| entry.accounts.iter().map(Account::to_value).collect()).unwrap_or_default();
                out.insert((*slug).to_owned(), Value::Array(accounts));
            }
        }
        Ok(Value::Object(out))
    }

    /// Where one app stands: its own status as Composio states it (nothing when the reply only listed accounts), and its
    /// accounts. A chat's Connect card decides with this.
    pub async fn connection(&self, slug: &str, server_id: Option<&str>) -> Result<(Option<Status>, Vec<Account>)> {
        if !SLUG.is_match(slug) {
            return Err(failure("That app can't be found."));
        }
        let results = connection_results(&self.manage(json!([{ "name": slug, "action": "list" }]), server_id).await?);
        Ok(entry_of(&results, slug).map_or((None, Vec::new()), |entry| (entry.status, entry.accounts.clone())))
    }

    /// Starts connecting an app.
    pub async fn connect(&self, slug: &str, server_id: Option<&str>) -> Result<Connecting> {
        if !SLUG.is_match(slug) {
            return Err(failure("That app can't be found."));
        }
        let results = connection_results(&self.manage(json!([{ "name": slug, "action": "add" }]), server_id).await?);
        let entry = entry_of(&results, slug).cloned().unwrap_or_default();
        Ok(Connecting { redirect_url: entry.redirect_url, pending_id: entry.account_id, accounts: entry.accounts, status: entry.status, error: entry.error })
    }

    pub async fn remove_account(&self, slug: &str, account_id: &str, server_id: Option<&str>) -> Result<()> {
        if !SLUG.is_match(slug) || account_id.is_empty() || js::len(account_id) > 200 {
            return Err(failure("That account can't be found."));
        }
        self.manage(json!([{ "name": slug, "action": "remove", "account_id": account_id }]), server_id).await?;
        Ok(())
    }
}

/// What starting to connect an app gave.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Connecting {
    /// The page the person signs in on.
    pub redirect_url: Option<String>,
    /// The account it will become: the one Composio names for this attempt, else the pending one it listed.
    pub pending_id: Option<String>,
    pub accounts: Vec<Account>,
    /// The app's status when Composio says it is already active or the attempt failed.
    pub status: Option<Status>,
    pub error: Option<String>,
}

impl Connecting {
    /// The answer of `composio.connect`: `{ redirectUrl, pendingId?, accounts, status?, error? }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("redirectUrl".into(), self.redirect_url.clone().map_or(Value::Null, Value::from));
        if let Some(id) = self.pending_id.as_ref().filter(|id| !id.is_empty()) {
            out.insert("pendingId".into(), Value::from(id.as_str()));
        }
        out.insert("accounts".into(), Value::Array(self.accounts.iter().map(Account::to_value).collect()));
        if let Some(status) = self.status {
            out.insert("status".into(), Value::from(status.as_str()));
        }
        if let Some(error) = self.error.as_ref().filter(|error| !error.is_empty()) {
            out.insert("error".into(), Value::from(error.as_str()));
        }
        Value::Object(out)
    }
}

fn meta_text(etag: Option<&str>, checked_at: i64) -> String {
    match etag {
        Some(etag) => format!("{{\"etag\":{},\"checkedAt\":{checked_at}}}", js::quoted(etag)),
        None => format!("{{\"checkedAt\":{checked_at}}}"),
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(bytes)
}

/// What a Connect card asks of Composio: the catalog, where an app stands, starting to connect it, and taking an account away.
pub trait Apps: Send + Sync {
    fn catalog(&self) -> BoxFuture<Result<Value>>;
    fn connection(&self, slug: &str, server_id: Option<&str>) -> BoxFuture<Result<(Option<Status>, Vec<Account>)>>;
    fn connect(&self, slug: &str, server_id: Option<&str>) -> BoxFuture<Result<Connecting>>;
    fn remove_account(&self, slug: &str, account_id: &str, server_id: Option<&str>) -> BoxFuture<Result<()>>;
}

impl Apps for Composio {
    fn catalog(&self) -> BoxFuture<Result<Value>> {
        let me = self.clone();
        Box::pin(async move { me.catalog(false).await })
    }

    fn connection(&self, slug: &str, server_id: Option<&str>) -> BoxFuture<Result<(Option<Status>, Vec<Account>)>> {
        let (me, slug, server_id) = (self.clone(), slug.to_owned(), server_id.map(str::to_owned));
        Box::pin(async move { me.connection(&slug, server_id.as_deref()).await })
    }

    fn connect(&self, slug: &str, server_id: Option<&str>) -> BoxFuture<Result<Connecting>> {
        let (me, slug, server_id) = (self.clone(), slug.to_owned(), server_id.map(str::to_owned));
        Box::pin(async move { me.connect(&slug, server_id.as_deref()).await })
    }

    fn remove_account(&self, slug: &str, account_id: &str, server_id: Option<&str>) -> BoxFuture<Result<()>> {
        let (me, slug, account_id, server_id) = (self.clone(), slug.to_owned(), account_id.to_owned(), server_id.map(str::to_owned));
        Box::pin(async move { me.remove_account(&slug, &account_id, server_id.as_deref()).await })
    }
}
