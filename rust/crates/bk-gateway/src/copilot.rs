//! GitHub Copilot's models behind the gateway. Follows `desktop/desktop/harness/copilot.mjs` and the
//! parts of `desktop/desktop/providers/copilot/relay.mjs` that need no Copilot SDK.
//!
//! The harness writes its request in the API the model speaks. The gateway sends it on to Copilot's
//! model API as it is (less the tool-schema formats Copilot refuses), signed with headers a runtime
//! of Copilot's own lent for one request. Copilot counts a request against the plan's premium
//! requests when the person started it, and not when the model asks again after a tool (the
//! `x-initiator` header).
//!
//! Borrowing those headers needs GitHub's SDK, so it sits behind [`Borrow`]; what is kept here is
//! what the relay does with a borrowed request: how long it is used, one borrow at a time, and which
//! API each model speaks.
//!
//! "Auto" is no model: GitHub is asked for one (`/models/session`), names it, and gives a token that
//! each request on it carries. The Free and Student plans have only this one. The request goes to the
//! model GitHub named, so the harness needs that model's API and the relay keeps it while it is offered.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Json, Map, Value, json::truthy};
use url::Url;

use crate::{
    HttpClient, HttpRequest,
    http_client::{Redirects, collect_bytes},
    plans::COPILOT_AUTO as AUTO,
};

/// The API a Copilot model is spoken to in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CopilotApi {
    /// Anthropic's Messages API (`v1/messages`).
    Messages,
    /// OpenAI's Responses API.
    Responses,
    /// OpenAI's Chat Completions.
    Completions,
}

/// The gateway's paths under `/copilot`, and the API each is.
pub fn copilot_endpoint(path: &str) -> Option<CopilotApi> {
    match path {
        "chat/completions" => Some(CopilotApi::Completions),
        "responses" => Some(CopilotApi::Responses),
        "v1/messages" => Some(CopilotApi::Messages),
        _ => None,
    }
}

/// The APIs a Copilot model can be reached on, in the order they are preferred.
const COPILOT_APIS: [CopilotApi; 3] = [CopilotApi::Messages, CopilotApi::Responses, CopilotApi::Completions];

fn endpoint_api(endpoint: &str) -> Option<CopilotApi> {
    match endpoint {
        "/v1/messages" => Some(CopilotApi::Messages),
        "/responses" => Some(CopilotApi::Responses),
        "/chat/completions" => Some(CopilotApi::Completions),
        _ => None,
    }
}

/// The headers of a borrowed request that say who asks. Everything else is the harness's own.
pub const LENT_HEADERS: [&str; 7] =
    ["authorization", "copilot-integration-id", "copilot-harness-id", "editor-version", "user-agent", "x-github-api-version", "x-client-machine-id"];
/// How long borrowed headers are used before they are borrowed again.
pub const LENT_FOR_MS: i64 = 10 * 60 * 1000;
/// How long the list of which API each model speaks is kept.
const ENDPOINTS_FOR_MS: i64 = 30 * 60 * 1000;

/// The API a Copilot model is best reached on, from what GitHub lists for it (`supported_endpoints`):
/// Anthropic's for a Claude model, the Responses API for one that has it, else Chat Completions.
/// Without a listing, from the model's name.
pub fn copilot_api(id: &str, endpoints: &[String]) -> CopilotApi {
    let listed: Vec<CopilotApi> = endpoints.iter().filter_map(|endpoint| endpoint_api(endpoint)).collect();
    if let Some(best) = COPILOT_APIS.iter().find(|api| listed.contains(api)) {
        return *best;
    }
    let name = id.to_lowercase();
    if name.starts_with("claude") {
        CopilotApi::Messages
    } else if name.starts_with("gemini") || name.starts_with("gemma") {
        CopilotApi::Completions
    } else {
        CopilotApi::Responses
    }
}

/// Whether a request the runtime makes is one to a model, not a listing or a lookup.
pub fn is_model_request(url: &str) -> bool {
    let Ok(url) = Url::parse(url) else { return false };
    let path = url.path();
    let path = path.strip_suffix('/').unwrap_or(path);
    ["/v1/messages", "/responses", "/chat/completions"].iter().any(|endpoint| path.ends_with(endpoint))
}

/// Headers that sign a request to Copilot's model API, and where they were borrowed from.
#[derive(Clone, PartialEq, Eq)]
pub struct Lent {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    /// When it was borrowed (ms since 1970).
    pub at: i64,
}

/// The headers sign as the person: their names are shown, never their values.
impl std::fmt::Debug for Lent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lent").field("url", &self.url).field("headers", &self.headers.keys().collect::<Vec<_>>()).field("at", &self.at).finish()
    }
}

/// What GitHub chose for "Auto".
#[derive(Clone, PartialEq, Eq)]
pub struct Auto {
    pub model: String,
    /// The token of this choice ([`SESSION_HEADER`]). Never shown.
    pub token: String,
    /// When it runs out (ms since 1970).
    pub until: i64,
}

impl std::fmt::Debug for Auto {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Auto").field("model", &self.model).field("until", &self.until).finish_non_exhaustive()
    }
}

/// The header that carries the token of an [`Auto`].
pub const SESSION_HEADER: &str = "copilot-session-token";
/// How long before it runs out an [`Auto`] is asked for again.
const AUTO_MARGIN_MS: i64 = 5 * 60 * 1000;
/// How long an [`Auto`] is used that doesn't say when it runs out.
const AUTO_FOR_MS: i64 = 30 * 60 * 1000;

/// Reads GitHub's answer. `before` is the model in use, which stays while it is offered: a chat keeps
/// its prompt cache then.
fn auto_of(body: &Value, before: Option<&str>, now: i64) -> Option<Auto> {
    let offered = body.texts("available_models");
    let model = before
        .filter(|before| offered.contains(before))
        .or_else(|| body.text("selected_model").filter(|model| !model.is_empty()))
        .or_else(|| offered.first().copied())?;
    let token = body.text("session_token").filter(|token| !token.is_empty())?;
    // Seconds, as GitHub gives them.
    let until = body.number("expires_at").filter(|at| *at > 0.0).map_or(now + AUTO_FOR_MS, |at| if at < 1e11 { (at * 1000.0) as i64 } else { at as i64 });
    Some(Auto { model: model.to_owned(), token: token.to_owned(), until })
}

/// Why a borrow failed. A status of 401 or 403 says the sign-in was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LendError {
    pub status: Option<u16>,
    pub message: String,
}

/// What a borrow gives back.
pub type LendFuture<T> = Pin<Box<dyn Future<Output = Result<T, LendError>> + Send>>;

/// What the gateway asks of the Copilot relay.
pub trait CopilotLending: Send + Sync {
    /// Headers that sign a request for `model`; borrowed again when `fresh` or older than [`LENT_FOR_MS`].
    fn credentials(&self, model: Option<String>, fresh: bool) -> LendFuture<Lent>;
    /// Forgets the borrowed headers (GitHub refused them, or the sign-in changed).
    fn forget(&self);
    /// The model GitHub chose for "Auto", and the token that its requests carry. Asked for again when
    /// `fresh` or when it runs out.
    fn auto(&self, fresh: bool) -> LendFuture<Auto> {
        let _ = fresh;
        Box::pin(async { Err(LendError { status: None, message: "Auto isn't available here.".into() }) })
    }
    /// The API each model is best reached on; empty when the list can't be read. With "auto" asked for,
    /// the list has it too.
    fn endpoints(&self, model: Option<String>) -> Pin<Box<dyn Future<Output = HashMap<String, CopilotApi>> + Send>>;
}

/// The part that needs GitHub's SDK: starts a runtime of Copilot's own and has it lend one request.
pub trait Borrow: Send + Sync + 'static {
    /// The URL and the [`LENT_HEADERS`] of one model request (`at` is set by the relay).
    fn borrow(&self, model: Option<String>) -> LendFuture<(String, BTreeMap<String, String>)>;
}

/// What the relay keeps between requests.
#[derive(Default)]
struct Kept {
    lent: Option<Lent>,
    endpoints: Option<(HashMap<String, CopilotApi>, i64)>,
    auto: Option<Auto>,
    /// How often what was borrowed was let go of.
    forgotten: u64,
}

/// The relay's caching: borrowed headers used for [`LENT_FOR_MS`], one borrow at a time, the list of
/// models kept for half an hour.
pub struct CopilotRelay<B: Borrow> {
    inner: Arc<RelayInner<B>>,
}

struct RelayInner<B> {
    borrow: B,
    http: Arc<dyn HttpClient>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    kept: Mutex<Kept>,
    gate: tokio::sync::Mutex<()>,
    /// One question for an [`Auto`] at a time.
    auto_gate: tokio::sync::Mutex<()>,
    /// Counts borrows that finished, so a caller that waited for another's borrow uses its result.
    epoch: AtomicU64,
}

impl<B: Borrow> CopilotRelay<B> {
    /// A relay that borrows with `borrow` and lists models over `http`.
    pub fn new(borrow: B, http: Arc<dyn HttpClient>) -> Self {
        Self::with_clock(borrow, http, Arc::new(bk_base::now_ms))
    }

    /// With a clock of its own, for tests.
    pub fn with_clock(borrow: B, http: Arc<dyn HttpClient>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self {
            inner: Arc::new(RelayInner {
                borrow,
                http,
                now,
                kept: Mutex::new(Kept::default()),
                gate: tokio::sync::Mutex::new(()),
                auto_gate: tokio::sync::Mutex::new(()),
                epoch: AtomicU64::new(0),
            }),
        }
    }
}

impl<B: Borrow> RelayInner<B> {
    fn kept(&self) -> std::sync::MutexGuard<'_, Kept> {
        self.kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn credentials(&self, model: Option<String>, fresh: bool) -> Result<Lent, LendError> {
        {
            let mut kept = self.kept();
            if !fresh && let Some(lent) = kept.lent.as_ref().filter(|lent| (self.now)() - lent.at < LENT_FOR_MS) {
                return Ok(lent.clone());
            }
            if fresh {
                kept.lent = None;
            }
        }
        let arrived = self.epoch.load(Ordering::SeqCst);
        let _turn = self.gate.lock().await;
        // Another caller borrowed while this one waited: it asked for the same, so it shares the answer.
        if self.epoch.load(Ordering::SeqCst) != arrived
            && let Some(lent) = self.kept().lent.clone()
        {
            return Ok(lent);
        }
        let mut again = 0;
        loop {
            let before = self.kept().forgotten;
            let (url, headers) = self.borrow.borrow(model.clone()).await?;
            let lent = Lent { url, headers, at: (self.now)() };
            let mut kept = self.kept();
            // Let go of while it was borrowed (a sign-out, another account): it isn't used, and is borrowed again.
            if kept.forgotten != before && again < 3 {
                again += 1;
                continue;
            }
            kept.lent = Some(lent.clone());
            self.epoch.fetch_add(1, Ordering::SeqCst);
            return Ok(lent);
        }
    }

    async fn auto(&self, fresh: bool) -> Result<Auto, LendError> {
        let good = |auto: &Auto| (self.now)() < auto.until - AUTO_MARGIN_MS;
        let had = self.kept().auto.clone();
        if !fresh && let Some(auto) = had.clone().filter(good) {
            return Ok(auto);
        }
        let _turn = self.auto_gate.lock().await;
        // Another caller asked while this one waited.
        let before = self.kept().auto.clone();
        if before != had
            && let Some(auto) = before.clone().filter(good)
        {
            return Ok(auto);
        }
        let failed = |status: Option<u16>, message: String| LendError { status, message };
        let mut again = false;
        loop {
            let lent = self.credentials(Some(AUTO.to_owned()), again).await?;
            let url = copilot_url(&lent, "models/session").ok_or_else(|| failed(None, "Invalid URL".into()))?;
            let mut request = HttpRequest::post(url, br#"{"auto_mode":{"model_hints":["auto"]}}"#.to_vec());
            request.headers = lent.headers.clone();
            request.headers.insert("content-type".into(), "application/json".into());
            request.headers.insert("accept".into(), "application/json".into());
            // The token in use renews the same choice, while GitHub still knows it.
            if !again && let Some(auto) = &before {
                request.headers.insert(SESSION_HEADER.into(), auto.token.clone());
            }
            request.redirects = Redirects::Refuse;
            let cancel = tokio_util::sync::CancellationToken::new();
            let answer = self.http.send(request, cancel.clone()).await.map_err(|error| failed(None, error.to_string()))?;
            if matches!(answer.status, 400 | 401 | 403) && !again {
                again = true;
                continue;
            }
            if !(200..300).contains(&answer.status) {
                return Err(failed(Some(answer.status), format!("GitHub Copilot didn't choose a model for Auto (it answered {}).", answer.status)));
            }
            let bytes = collect_bytes(answer.body, &cancel, 1024 * 1024).await.map_err(|error| failed(None, error.to_string()))?;
            let body: Value = serde_json::from_slice(&bytes).map_err(|_| failed(None, "GitHub Copilot didn't choose a model for Auto.".into()))?;
            let auto = auto_of(&body, before.as_ref().map(|auto| auto.model.as_str()), (self.now)())
                .ok_or_else(|| failed(None, "GitHub Copilot didn't choose a model for Auto.".into()))?;
            self.kept().auto = Some(auto.clone());
            return Ok(auto);
        }
    }

    async fn endpoints(&self, model: Option<String>) -> HashMap<String, CopilotApi> {
        let wants_auto = model.as_deref() == Some(AUTO);
        let mut map = self.listed(model).await;
        if wants_auto && let Ok(auto) = self.auto(false).await {
            let api = map.get(&auto.model).copied().unwrap_or_else(|| copilot_api(&auto.model, &[]));
            map.insert(AUTO.to_owned(), api);
        }
        map
    }

    async fn listed(&self, model: Option<String>) -> HashMap<String, CopilotApi> {
        if let Some((map, at)) = self.kept().endpoints.as_ref()
            && (self.now)() - at < ENDPOINTS_FOR_MS
        {
            return map.clone();
        }
        let listed = async {
            let lent = self.credentials(model, false).await.map_err(|error| error.message)?;
            let origin = Url::parse(&lent.url).map_err(|error| error.to_string())?.origin().ascii_serialization();
            let mut request = HttpRequest::get(format!("{origin}/models"));
            request.headers = lent.headers.clone();
            request.redirects = Redirects::Refuse;
            let cancel = tokio_util::sync::CancellationToken::new();
            let answer = self.http.send(request, cancel.clone()).await.map_err(|error| error.to_string())?;
            if !(200..300).contains(&answer.status) {
                return Err(format!("GitHub Copilot answered {}.", answer.status));
            }
            let bytes = collect_bytes(answer.body, &cancel, 16 * 1024 * 1024).await.map_err(|error| error.to_string())?;
            let body: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            Ok::<_, String>(
                body.list("data")
                    .iter()
                    .filter_map(|model| {
                        let id = model.text("id").filter(|id| !id.is_empty())?;
                        Some((id.to_owned(), copilot_api(id, &model.texts("supported_endpoints").into_iter().map(str::to_owned).collect::<Vec<_>>())))
                    })
                    .collect::<HashMap<_, _>>(),
            )
        };
        match listed.await {
            Ok(map) => {
                self.kept().endpoints = Some((map.clone(), (self.now)()));
                map
            }
            Err(error) => {
                tracing::debug!("copilot relay: {error}");
                HashMap::new()
            }
        }
    }
}

impl<B: Borrow> CopilotLending for CopilotRelay<B> {
    fn credentials(&self, model: Option<String>, fresh: bool) -> LendFuture<Lent> {
        let inner = self.inner.clone();
        Box::pin(async move { inner.credentials(model, fresh).await })
    }

    fn forget(&self) {
        let mut kept = self.inner.kept();
        kept.lent = None;
        kept.auto = None;
        kept.forgotten += 1;
    }

    fn auto(&self, fresh: bool) -> LendFuture<Auto> {
        let inner = self.inner.clone();
        Box::pin(async move { inner.auto(fresh).await })
    }

    fn endpoints(&self, model: Option<String>) -> Pin<Box<dyn Future<Output = HashMap<String, CopilotApi>> + Send>> {
        let inner = self.inner.clone();
        Box::pin(async move { inner.endpoints(model).await })
    }
}

/// "agent" when the request goes on from a tool's result, else "user" (the person's turn).
pub fn initiator(api: CopilotApi, body: &Value) -> &'static str {
    match api {
        CopilotApi::Responses => {
            if body.list("input").last().and_then(|item| item.text("type")) == Some("function_call_output") {
                "agent"
            } else {
                "user"
            }
        }
        CopilotApi::Completions => {
            if body.list("messages").last().and_then(|last| last.text("role")) == Some("tool") {
                "agent"
            } else {
                "user"
            }
        }
        CopilotApi::Messages => {
            let last = body.list("messages").last();
            let ends_in_result = last
                .is_some_and(|last| last.text("role") == Some("user") && last.list("content").iter().any(|block| block.text("type") == Some("tool_result")));
            if ends_in_result { "agent" } else { "user" }
        }
    }
}

/// The headers of a request to Copilot's model API: the lent ones that say who asks, the harness's
/// own that its API needs, and who started the request. Nothing the harness sent to the gateway to
/// sign in (its secret) goes on.
pub fn copilot_headers(lent: &Lent, api: CopilotApi, body: &Value, given: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let who = initiator(api, body);
    let mut headers = lent.headers.clone();
    headers.insert("content-type".into(), "application/json".into());
    headers.insert("accept".into(), given.get("accept").cloned().unwrap_or_else(|| "application/json".into()));
    headers.insert("x-initiator".into(), who.into());
    headers.insert("x-interaction-type".into(), if who == "agent" { "conversation-agent" } else { "conversation-user" }.into());
    headers.insert("openai-intent".into(), "conversation-agent".into());
    headers.insert("x-request-id".into(), bk_base::uuid());
    if api == CopilotApi::Messages {
        for name in ["anthropic-version", "anthropic-beta"] {
            if let Some(value) = given.get(name).filter(|value| !value.is_empty()) {
                headers.insert(name.into(), value.clone());
            }
        }
        headers.entry("anthropic-version".into()).or_insert_with(|| "2023-06-01".into());
    }
    headers
}

/// The address of a Copilot API endpoint, on the host the lent request was for.
pub fn copilot_url(lent: &Lent, endpoint: &str) -> Option<String> {
    Some(format!("{}/{endpoint}", Url::parse(&lent.url).ok()?.origin().ascii_serialization()))
}

/// The string formats Copilot's schema compiler knows. It refuses the whole request for any other,
/// even on a tool that isn't strict, and MCP servers send others.
const KNOWN_FORMATS: [&str; 9] = ["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"];
/// Keywords whose values are data, not schemas: an object there is never cleaned.
const DATA_KEYWORDS: [&str; 5] = ["enum", "const", "default", "examples", "example"];
/// Keywords whose value is a map of names to schemas: the map itself is never read as a schema.
const SCHEMA_MAPS: [&str; 5] = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
/// Keywords whose value is a map of names to lists of names (or, in `dependencies`, to schemas too).
const NAME_MAPS: [&str; 2] = ["dependentRequired", "dependencies"];
/// Keywords that only describe a schema. They may stay beside an anyOf or a oneOf.
const NOTES: [&str; 11] = ["description", "title", "default", "examples", "example", "$schema", "$id", "$comment", "deprecated", "readOnly", "writeOnly"];

/// A changed copy, or none when the value stays as it is.
type Visit<'a> = &'a dyn Fn(&Value) -> Option<Value>;

fn map_list(items: &[Value], visit: Visit) -> Option<Value> {
    let next: Vec<Option<Value>> = items.iter().map(visit).collect();
    next.iter().any(Option::is_some).then(|| Value::Array(items.iter().zip(next).map(|(item, next)| next.unwrap_or_else(|| item.clone())).collect()))
}

/// `schema` with `visit` applied to each schema it holds (a map's entries one by one, a list's
/// items), leaving data and lists of names alone. None when no child changed.
fn each_child(schema: &Map, visit: Visit) -> Option<Map> {
    let mut out: Option<Map> = None;
    for (key, value) in schema {
        if DATA_KEYWORDS.contains(&key.as_str()) || !(value.is_object() || value.is_array()) {
            continue;
        }
        if (SCHEMA_MAPS.contains(&key.as_str()) || NAME_MAPS.contains(&key.as_str())) && !value.is_array() {
            let mut map: Option<Map> = None;
            for (name, entry) in value.as_object().into_iter().flatten() {
                if entry.is_array() {
                    continue;
                }
                if let Some(next) = visit(entry) {
                    map.get_or_insert_with(|| value.as_object().cloned().unwrap_or_default()).insert(name.clone(), next);
                }
            }
            if let Some(map) = map {
                out.get_or_insert_with(|| schema.clone()).insert(key.clone(), Value::Object(map));
            }
        } else if let Some(next) = visit(value) {
            out.get_or_insert_with(|| schema.clone()).insert(key.clone(), next);
        }
    }
    out
}

/// A schema without the formats Copilot doesn't know, or none when it has none.
pub fn clean_schema(schema: &Value) -> Option<Value> {
    let map = match schema {
        Value::Array(items) => return map_list(items, &clean_schema),
        Value::Object(map) => map,
        _ => return None,
    };
    let changed = each_child(map, &clean_schema);
    let out = changed.as_ref().unwrap_or(map);
    match out.get("format") {
        Some(Value::String(format)) if !KNOWN_FORMATS.contains(&format.as_str()) => {
            let mut rest = out.clone();
            rest.shift_remove("format");
            Some(Value::Object(rest))
        }
        _ => changed.map(Value::Object),
    }
}

/// The type a branch without one has, from what it holds, or none when it says too little.
fn implied_type(schema: &Map) -> Option<&'static str> {
    if truthy(schema.at("properties")) || schema.at("required").is_array() || schema.has("additionalProperties") {
        Some("object")
    } else if truthy(schema.at("items")) || truthy(schema.at("prefixItems")) {
        Some("array")
    } else {
        None
    }
}

fn same_value(a: &Value, b: &Value) -> bool {
    !matches!(a, Value::Object(_) | Value::Array(_)) && a == b
}

fn unique(items: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        if !out.iter().any(|seen| same_value(seen, &item)) {
            out.push(item);
        }
    }
    out
}

/// A schema whose anyOf and oneOf Gemini takes. Through Copilot's Chat Completions API it refuses
/// the whole request when an anyOf or a oneOf has a sibling such as `type` or `required`, or an
/// object branch with no `type`. The siblings go into each branch, which means the same thing, and a
/// branch with no type gets the one its keywords imply. None when nothing needed it.
pub fn choice_schema(schema: &Value) -> Option<Value> {
    let map = match schema {
        Value::Array(items) => return map_list(items, &choice_schema),
        Value::Object(map) => map,
        _ => return None,
    };
    let changed = each_child(map, &choice_schema);
    let out = changed.as_ref().unwrap_or(map);
    let Some(choice) = ["anyOf", "oneOf"].into_iter().find(|key| out.at(key).is_array()) else { return changed.map(Value::Object) };
    let shared: Vec<(&String, &Value)> = out.iter().filter(|(key, _)| key.as_str() != choice && !NOTES.contains(&key.as_str())).collect();
    let untyped = out.list(choice).iter().any(|branch| branch.as_object().is_some_and(|branch| !branch.has("type") && implied_type(branch).is_some()));
    if shared.is_empty() && !untyped {
        return changed.map(Value::Object);
    }
    let mut kept: Map =
        out.iter().filter(|(key, _)| key.as_str() == choice || NOTES.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect();
    let branches: Vec<Value> = out
        .list(choice)
        .iter()
        .map(|branch| {
            let Some(branch) = branch.as_object() else { return branch.clone() };
            let mut merged = branch.clone();
            for (key, value) in &shared {
                if key.as_str() == "properties" && truthy(merged.at("properties")) {
                    let mut properties = value.as_object().cloned().unwrap_or_default();
                    for (name, entry) in merged.at("properties").as_object().into_iter().flatten() {
                        properties.insert(name.clone(), entry.clone());
                    }
                    merged.insert("properties".into(), Value::Object(properties));
                } else if key.as_str() == "required" && merged.at("required").is_array() {
                    let required = unique(value.as_array().into_iter().flatten().chain(merged.list("required")).cloned());
                    merged.insert("required".into(), Value::Array(required));
                } else if !merged.has(key) {
                    merged.insert((*key).clone(), (*value).clone());
                }
            }
            if !merged.has("type")
                && let Some(kind) = implied_type(&merged)
            {
                merged.insert("type".into(), kind.into());
            }
            Value::Object(merged)
        })
        .collect();
    kept.insert(choice.into(), Value::Array(branches));
    Some(Value::Object(kept))
}

/// A schema with the parts Gemini needs that JSON Schema lets a tool leave out: an array gets
/// `items: {}`, a schema with properties gets the type they imply, a `true` schema becomes `{}`, and
/// the top gets `properties: {}`. None when nothing needed it.
pub fn filled_schema(schema: &Value, top: bool) -> Option<Value> {
    let map = match schema {
        Value::Bool(true) => return Some(Value::Object(Map::new())),
        Value::Array(items) => return map_list(items, &|item| filled_schema(item, false)),
        Value::Object(map) => map,
        _ => return None,
    };
    let mut out = each_child(map, &|child| filled_schema(child, false));
    let set = |out: &mut Option<Map>, key: &str, value: Value| {
        out.get_or_insert_with(|| map.clone()).insert(key.into(), value);
    };
    let read = |out: &Option<Map>| out.clone().unwrap_or_else(|| map.clone());
    for key in ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"] {
        if read(&out).at(key) == &Value::Bool(true) && key != "additionalProperties" {
            set(&mut out, key, Value::Object(Map::new()));
        }
    }
    for key in SCHEMA_MAPS {
        let current = read(&out);
        let Some(entries) = current.at(key).as_object().filter(|entries| entries.values().any(|entry| entry == &Value::Bool(true))) else { continue };
        let fixed: Map =
            entries.iter().map(|(name, entry)| (name.clone(), if entry == &Value::Bool(true) { Value::Object(Map::new()) } else { entry.clone() })).collect();
        set(&mut out, key, Value::Object(fixed));
    }
    let current = read(&out);
    let choice = ["anyOf", "oneOf"].iter().any(|key| current.at(key).is_array());
    if !current.has("type")
        && !current.has("$ref")
        && !choice
        && let Some(kind) = implied_type(&current).or(top.then_some("object"))
    {
        set(&mut out, "type", kind.into());
    }
    let current = read(&out);
    let has = |kind: &str| match current.at("type") {
        Value::Array(types) => types.iter().any(|each| each.as_str() == Some(kind)),
        other => other.as_str() == Some(kind),
    };
    let (array, object) = (has("array"), has("object"));
    if array && !current.has("items") {
        set(&mut out, "items", Value::Object(Map::new()));
    }
    if top && object && !current.has("properties") {
        set(&mut out, "properties", Value::Object(Map::new()));
    }
    out.map(Value::Object)
}

/// A tool's parameters as one object, when they are a choice at the top. Gemini on Copilot's Chat
/// Completions API refuses a top-level anyOf or oneOf, whatever is beside it. The branches become
/// one object with every property any branch has, and requires only what every branch requires.
/// None when the top is no choice.
pub fn flat_parameters(schema: &Value) -> Option<Value> {
    let map = schema.as_object()?;
    let key = ["anyOf", "oneOf"].into_iter().find(|key| map.at(key).is_array())?;
    let branches: Vec<&Map> = map.list(key).iter().filter_map(Value::as_object).collect();
    if branches.is_empty() || branches.iter().any(|branch| branch.has("type") && branch.text("type") != Some("object")) {
        return None;
    }
    let mut properties = map.at("properties").as_object().cloned().unwrap_or_default();
    for branch in &branches {
        for (name, value) in branch.at("properties").as_object().into_iter().flatten() {
            if properties.at(name).is_null() {
                properties.insert(name.clone(), value.clone());
            }
        }
    }
    let own: Vec<Value> = map.list("required").to_vec();
    let lists: Vec<&[Value]> = branches.iter().map(|branch| branch.list("required")).collect();
    let shared: Vec<Value> = lists[0].iter().filter(|name| lists[1..].iter().all(|next| next.contains(name))).cloned().collect();
    let required = unique(own.into_iter().chain(shared));
    let mut out = map.clone();
    out.shift_remove(key);
    out.insert("type".into(), "object".into());
    out.insert("properties".into(), Value::Object(properties));
    if !required.is_empty() {
        out.insert("required".into(), Value::Array(required));
    }
    Some(Value::Object(out))
}

/// The request's text with its tools' schemas cleaned and unsupported Responses fields stripped
/// (Copilot Responses rejects `prompt_cache_retention` on some models) for each API's tool shape, or
/// the text as it came when no change was needed. Chat Completions, the API Copilot serves Gemini on,
/// also gets its anyOf and oneOf in the shape Gemini takes and the parts a tool may leave out.
pub fn copilot_body(api: CopilotApi, body: &Value, text: Option<&str>) -> Option<String> {
    let fallback = || text.map(str::to_owned).or_else(|| Some(bk_base::js::stringify(body)));
    let Some(fields) = body.as_object() else { return fallback() };
    let mut out = fields.clone();
    let mut changed = false;
    if api == CopilotApi::Responses && out.has("prompt_cache_retention") {
        out.shift_remove("prompt_cache_retention");
        changed = true;
    }
    if let Some(tools) = out.at("tools").as_array() {
        let tools: Vec<Value> = tools
            .iter()
            .map(|tool| {
                let Some(fields) = tool.as_object() else { return tool.clone() };
                let swap = |tool: &Map, next: Value, path: &[&str]| -> Value {
                    let mut tool = tool.clone();
                    match path {
                        [key] => {
                            tool.insert((*key).into(), next);
                        }
                        [outer, inner] => {
                            let mut function = tool.at(outer).as_object().cloned().unwrap_or_default();
                            function.insert((*inner).into(), next);
                            tool.insert((*outer).into(), Value::Object(function));
                        }
                        _ => {}
                    }
                    Value::Object(tool)
                };
                let (current, path): (&Value, &[&str]) = match api {
                    CopilotApi::Messages => (fields.at("input_schema"), &["input_schema"]),
                    CopilotApi::Completions => (fields.at("function").at("parameters"), &["function", "parameters"]),
                    CopilotApi::Responses => (fields.at("parameters"), &["parameters"]),
                };
                if !truthy(current) {
                    return tool.clone();
                }
                let next = if api == CopilotApi::Completions {
                    let cleaned = clean_schema(current);
                    let chosen = choice_schema(cleaned.as_ref().unwrap_or(current));
                    let chosen = chosen.as_ref().or(cleaned.as_ref()).unwrap_or(current);
                    let flat = flat_parameters(chosen);
                    let flat = flat.as_ref().unwrap_or(chosen);
                    let filled = filled_schema(flat, true);
                    let result = filled.as_ref().unwrap_or(flat);
                    (result != current).then(|| result.clone())
                } else {
                    clean_schema(current)
                };
                match next {
                    Some(next) => {
                        changed = true;
                        swap(fields, next, path)
                    }
                    None => tool.clone(),
                }
            })
            .collect();
        if changed {
            out.insert("tools".into(), Value::Array(tools));
        }
    }
    if changed || text.is_none() { Some(bk_base::js::stringify(&Value::Object(out))) } else { text.map(str::to_owned) }
}
