//! The gateway's server: every route, refusal, retry and answer. Follows
//! `desktop/desktop/harness/gateway.mjs`.
//!
//! One handler answers every path and method, so each request passes the same checks in the same
//! order: a request that names a browser origin is turned away unread, then the secret, then the
//! method, then the body.

use std::{
    collections::BTreeMap,
    net::SocketAddr,
    sync::{Arc, LazyLock, Mutex, RwLock},
    time::Instant,
};

use axum::{
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, Request, Uri},
    response::Response,
};
use bk_base::{Json, JsonMut, Value, js};
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use regex::Regex;
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    GatewayError, GatewayOptions, HttpBody, HttpClient, HttpRequest, HttpResponse,
    answer::{Answer, Headers, Post, response},
    cache_writes::{CacheWriteReader, WarmingUsage},
    chatgpt::{self, CHATGPT_URL, CodexCli, CompleteOutput, Turn, is_astra_63},
    context::BotkinsContexts,
    copilot::{self, CopilotApi, copilot_body, copilot_endpoint, copilot_headers, copilot_url},
    fit::fit_botkins_request,
    history::{said, settle_history},
    http_client::{Redirects, collect_bytes},
    keyed::{self, KEY_PATHS, KeyedModels},
    names::{EngineNamer, bridge_route, to_model_names},
    opencode::{Completion, OpenCodeRelay},
    plan_error::{Failure, PlanError},
    request_prompt::{Api, leading_system_text, set_request_prompt},
    results::{ResultFilters, UNCHECKED_MESSAGE, filter_results},
    rewrite::{apply_long_cache, clamp_output},
    scrub::{TrustedPrompts, UNTRUSTED_MESSAGE, scrub_botkins_request},
    seams::{ClaudePlan, ClaudeRequest, Credentials, Pricing, ServedNote, SpeedRecord},
    sessions::{BotkinsSessions, SESSION_HEADER, Session, connection_route, is_warming_request, track_generation},
    timing::{BotkinsTimings, Timing, TimingHook},
    tool_schema::request_metrics,
    transform::Transformed,
};

const MAX_BODY: usize = 64 * 1024 * 1024;
/// An upstream error's body is read whole, up to this much.
const MAX_ERROR_BODY: usize = 16 * 1024 * 1024;

/// Where the gateway writes what went wrong on this computer (never a key or a prompt).
pub(crate) type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// Everything the gateway's requests share.
pub(crate) struct Shared {
    pub options: GatewayOptions,
    pub http: Arc<dyn HttpClient>,
    pub codex: Arc<dyn CodexCli>,
    /// When the last sign-in renewal ended. Held for the length of a renewal, so only one runs.
    pub renewed: tokio::sync::Mutex<Option<Instant>>,
    pub credentials: RwLock<Arc<dyn Credentials>>,
    pub pricing: RwLock<Arc<dyn Pricing>>,
    pub claude: RwLock<Option<Arc<dyn ClaudePlan>>>,
    pub opencode: RwLock<Option<Arc<dyn OpenCodeRelay>>>,
    pub trusted: RwLock<TrustedPrompts>,
    pub filters: ResultFilters,
    pub timings: BotkinsTimings,
    pub contexts: BotkinsContexts,
    pub sessions: BotkinsSessions,
    pub keyed: KeyedModels,
    pub log: RwLock<Log>,
    pub secret: String,
    pub address: SocketAddr,
    pub shutdown: CancellationToken,
}

fn read<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Shared {
    pub(crate) fn log(&self, line: &str) {
        let log = read(&self.log).clone();
        log(line);
    }

    pub(crate) fn credentials(&self) -> Arc<dyn Credentials> {
        read(&self.credentials).clone()
    }

    pub(crate) fn pricing(&self) -> Arc<dyn Pricing> {
        read(&self.pricing).clone()
    }

    fn allowed(&self, headers: &HeaderMap) -> bool {
        // The OpenAI client sends "Authorization: Bearer"; the Anthropic one may send "x-api-key".
        let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
        let authorization = text("authorization");
        let bearer =
            authorization.get(..7).filter(|head| head.eq_ignore_ascii_case("bearer ")).map(|_| authorization[7..].to_owned()).filter(|rest| !rest.is_empty());
        let given = bearer.unwrap_or_else(|| text("x-api-key"));
        given.len() == self.secret.len() && bool::from(given.as_bytes().ct_eq(self.secret.as_bytes()))
    }
}

/// The path of a request as the routes see it: dot segments resolved, no trailing slash.
fn pathname(uri: &Uri) -> String {
    let base = Url::parse("http://127.0.0.1").ok();
    let joined = base.and_then(|base| base.join(&uri.to_string()).ok());
    let path = joined.map_or_else(|| uri.path().to_owned(), |url| url.path().to_owned());
    path.trim_end_matches('/').to_owned()
}

/// The server's one handler.
pub(crate) async fn handle(State(shared): State<Arc<Shared>>, request: Request<Body>) -> Response {
    // The client hanging up ends the work behind the request.
    let cancel = CancellationToken::new();
    let guard = cancel.clone().drop_guard();
    let (parts, body) = request.into_parts();
    let mut path = pathname(&parts.uri);
    let botkins = path.starts_with("/botkins/") || path.starts_with("/next/");
    let (mut bridge, mut session, mut connection): (Option<String>, Option<Arc<Session>>, Option<String>) = (None, None, None);
    let engine_id = parts.headers.get(SESSION_HEADER).and_then(|value| value.to_str().ok()).map(str::to_owned);
    if botkins {
        let route = path[path[1..].find('/').map_or(0, |at| at + 1)..].to_owned();
        // The Botkins harness's requests: its config names a connection (/botkins/c/<name>/...); the
        // session comes in the engine's session header, and the request goes on to that session's own
        // address for the connection. The older /botkins/b/<bridge>/... route names the session itself.
        if let Some(found) = connection_route(&route) {
            session = engine_id.as_deref().and_then(|id| shared.sessions.get(id));
            let own = session.as_ref().and_then(|session| session.route.route_for(&found.connection));
            bridge = session.as_ref().and_then(|session| session.route.bridge.clone());
            path = own.map_or_else(|| "/not-found".to_owned(), |own| format!("{own}{}", found.rest));
            connection = Some(found.connection);
        } else {
            let (found, rest) = bridge_route(&route);
            bridge = found;
            path = rest.unwrap_or_else(|| "/not-found".to_owned());
        }
    }
    let anthropic = path.starts_with("/claude") || path == "/copilot/v1/messages";
    let mut work = Work {
        shared: shared.clone(),
        anthropic,
        botkins,
        bridge,
        session,
        connection,
        engine_id,
        path,
        long_cache: false,
        timing: None,
        post: None,
        said: None,
    };
    let result = work.run(&parts.headers, parts.method.as_str(), body, &cancel).await;
    let (answer, failed) = match result {
        Ok(answer) => (answer, false),
        Err(Failure::Cancelled) => (Answer::Gone, false),
        Err(failure) => {
            let error = failure.answer();
            if let Failure::Other(message) = &failure {
                shared.log(&format!("gateway: {message}"));
            }
            (Answer::json(error.status, error.body(anthropic)), true)
        }
    };
    // The guard goes with the body: the client hanging up ends the work behind a stream.
    response(work.post.take().unwrap_or_default().apply(answer, failed, Some(guard)))
}

/// One request being answered.
struct Work {
    shared: Arc<Shared>,
    anthropic: bool,
    botkins: bool,
    bridge: Option<String>,
    session: Option<Arc<Session>>,
    connection: Option<String>,
    engine_id: Option<String>,
    path: String,
    long_cache: bool,
    timing: Option<TimingHook>,
    post: Option<Post>,
    /// The answer to a request that goes to no model.
    said: Option<Answer>,
}

fn plan(status: u16, kind: &str, message: &str) -> Failure {
    Failure::Plan(PlanError::new(status, kind, message))
}

static KEY_ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/key/([^/]+)/(.+)$").expect("a fixed pattern"));
static COPILOT_ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/copilot/(.+)$").expect("a fixed pattern"));
static PLAN_ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/(chatgpt|claude)(?:/s/([^/]+))?(?:/(fast|ultrafast))?(/.*)$").expect("a fixed pattern"));

/// The headers a request carries that a plan's own client sends, by lowercase name.
fn given(headers: &HeaderMap) -> BTreeMap<String, String> {
    headers.iter().filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str().to_owned(), value.to_owned()))).collect()
}

impl Work {
    async fn run(&mut self, headers: &HeaderMap, method: &str, body: Body, cancel: &CancellationToken) -> Result<Answer, Failure> {
        let shared = self.shared.clone();
        // A page in a browser must never reach a plan: one that names an origin is turned away unread.
        if headers.get("origin").is_some_and(|origin| !origin.is_empty()) {
            return Err(plan(403, "permission_error", "Forbidden"));
        }
        if !shared.allowed(headers) {
            return Err(plan(401, "authentication_error", "Unauthorized"));
        }
        if method != "POST" {
            return Err(plan(405, "invalid_request_error", "Method not allowed"));
        }
        let received = Instant::now();
        let bytes = match to_bytes(body, MAX_BODY).await {
            Ok(bytes) => bytes,
            Err(error) => {
                return Err(
                    if std::error::Error::source(&error).is_some_and(|source| source.to_string().contains("length limit"))
                        || error.to_string().contains("length limit")
                    {
                        plan(413, "request_too_large", "The request is too large.")
                    } else {
                        Failure::Cancelled
                    },
                );
            }
        };
        let raw = String::from_utf8_lossy(&bytes);
        let mut body: Value = serde_json::from_str(&raw).map_err(|_| plan(400, "invalid_request_error", "The request isn't JSON."))?;
        let raw = if self.botkins {
            // The original bytes are stale after preparation. Release them before running hooks.
            let size = bytes.len();
            drop(raw);
            drop(bytes);
            let parsed = Instant::now();
            self.prepare(&mut body).await?;
            if let Some(answer) = self.said.take() {
                return Ok(answer);
            }
            tracing::debug!(
                request_bytes = size,
                read_and_parse_us = (parsed - received).as_micros(),
                prepare_us = parsed.elapsed().as_micros(),
                "gateway prepared model request"
            );
            None
        } else {
            Some(raw)
        };
        let path = self.path.clone();
        // A key provider gets the person's key in place of this run's secret.
        if let Some(found) = KEY_ROUTE.captures(&path) {
            let (id, endpoint) = (&found[1], &found[2]);
            if keyed::spec(id).is_none() || !KEY_PATHS.contains(&endpoint) {
                return Err(Failure::Plan(PlanError::not_found()));
            }
            return keyed_request(&shared, id, endpoint, &body, raw.as_deref(), headers, cancel).await;
        }
        if let Some(found) = COPILOT_ROUTE.captures(&path) {
            let Some(api) = copilot_endpoint(&found[1]) else { return Err(Failure::Plan(PlanError::not_found())) };
            let asked = Asked { endpoint: &found[1], api, body: &body, raw: raw.as_deref(), timing: self.timing.as_ref() };
            return copilot_request(&shared, asked, headers, cancel).await;
        }
        if path == "/opencode/chat/completions" {
            return opencode_request(&shared, body, cancel).await;
        }
        if let Some(found) = PLAN_ROUTE.captures(&path) {
            let (plan_id, raw_session, requested, endpoint) =
                (&found[1], found.get(2).map(|part| part.as_str()), found.get(3).map(|part| part.as_str()), &found[4]);
            let speed = if plan_id == "chatgpt" && requested == Some("ultrafast") && is_astra_63(body.at("model")) { None } else { requested };
            let session_key = match raw_session {
                Some(raw_session) => Some(js::decode_component(raw_session).ok_or_else(|| plan(400, "invalid_request_error", "Invalid session identifier."))?),
                None => None,
            };
            let tier = match speed {
                Some(speed) => shared.pricing().speed_tier(if plan_id == "chatgpt" { "codex" } else { "claude" }, body.at("model"), speed).await,
                None => None,
            };
            if plan_id == "chatgpt" && session_key.is_none() && endpoint == "/responses" {
                return chatgpt_request(&shared, &body, cancel, tier, speed).await;
            }
            if plan_id == "claude" && endpoint == "/v1/messages" {
                // A Botkins session's longer cache reaches the request Claude Code sends (its own marks).
                let on_breakdown: Option<Arc<dyn Fn(Value) + Send + Sync>> = self
                    .timing
                    .clone()
                    .map(|hook| Arc::new(move |breakdown: Value| hook(Timing::ContextBreakdown(breakdown))) as Arc<dyn Fn(Value) + Send + Sync>);
                let on_schema: Option<Arc<dyn Fn(Value) + Send + Sync>> =
                    self.timing.clone().map(|hook| Arc::new(move |schema: Value| hook(Timing::ToolSchema(schema))) as Arc<dyn Fn(Value) + Send + Sync>);
                let request = ClaudeRequest {
                    body,
                    headers: given(headers).into_iter().filter(|(name, _)| name == "anthropic-version" || name == "anthropic-beta").collect(),
                    session: session_key,
                    fast: tier.as_deref() == Some("fast"),
                    cache_ttl: self.long_cache.then_some("1h"),
                    on_breakdown,
                    on_schema,
                    cancel: cancel.clone(),
                };
                return claude_request(&shared, request).await;
            }
        }
        Err(Failure::Plan(PlanError::not_found()))
    }

    /// The Botkins harness's requests: cleaned of the engine's own text, results checked, older
    /// images left out, and the model's stable tool names put in.
    async fn prepare(&mut self, body: &mut Value) -> Result<(), Failure> {
        let shared = self.shared.clone();
        let api = Api::of_path(&self.path);
        let warming = self.connection.is_some() && is_warming_request(body, api);
        // The native scheduler is server-wide. A loop can outlive a disabled setting or a released
        // chat. Never send these requests to the plan.
        if warming && !self.session.as_ref().is_some_and(|session| session.route.can_warm()) {
            return Err(plan(403, "permission_error", "Cache warming is off for this session."));
        }
        let refused = |reason: &str| {
            // Refused, never forwarded: the log names the reason only, never the text.
            shared.log(&format!("gateway: refused a Botkins harness request: {reason}."));
            plan(400, "invalid_request_error", UNTRUSTED_MESSAGE)
        };
        // A request on a connection route belongs to a session Botkins started, or to none.
        if let Some(connection) = &self.connection {
            let Some(session) = &self.session else { return Err(refused("a request from no Botkins session")) };
            // A known session asking on a connection it wasn't given: there's nowhere to send it.
            if session.route.route_for(connection).is_none() {
                return Err(Failure::Plan(PlanError::not_found()));
            }
        }
        let dropped = scrub_botkins_request(body, api, &read(&shared.trusted), self.session.as_ref().map(|session| &session.route));
        if let Err(error) = dropped {
            return Err(refused(&error.reason));
        }
        // The compatible Chat adapter omits the key, so the OpenCode relay would create a fresh
        // upstream session on every tool step. Use the verified engine id (also Botkins' normal
        // Responses key) only on routes that support conversation affinity.
        if self.session.is_some()
            && (self.path == "/opencode/chat/completions" || self.path == "/copilot/responses" || self.path.starts_with("/chatgpt/"))
            && let Some(id) = &self.engine_id
        {
            body.put("prompt_cache_key", id.as_str());
        }
        clamp_output(body, self.session.as_ref().and_then(|session| session.route.max_output_tokens));
        // The engine's own tool results and MCP results get the session's secret scrubbing and
        // post-tool hooks before the model sees them.
        let filter = self.bridge.as_deref().and_then(|bridge| shared.filters.get(bridge));
        let checking = Instant::now();
        let Ok(results) = filter_results(body, api, filter.as_ref()).await else {
            shared.log("gateway: refused a Botkins harness request: tool results with no session to check them.");
            return Err(plan(400, "invalid_request_error", UNCHECKED_MESSAGE));
        };
        tracing::debug!(results, filter_us = checking.elapsed().as_micros(), "gateway checked tool results");
        // What a compacted conversation starts with is the session's to say, and so is a summary it has already.
        if let Some(history) = self.session.as_ref().and_then(|session| session.route.history.clone()) {
            let answer = settle_history(body, api, &*history.0).await;
            if let Some(summary) = answer.summary {
                let reply = said(api, body.text("model").unwrap_or_default(), &summary);
                self.said = Some(Answer::Whole { status: 200, headers: vec![("content-type".into(), "text/event-stream".into())], body: reply.into_bytes() });
                return Ok(());
            }
            if let Some(prompt) = answer.prompt {
                set_request_prompt(body, api, &prompt, true).map_err(|error| refused(&error.to_string()))?;
                self.session = self.engine_id.as_deref().and_then(|id| shared.sessions.renew(id, &prompt)).or(self.session.take());
            }
        }
        // Only the newest images are sent, per session and in batches so the cached prefix holds.
        let retention = self.bridge.as_deref().and_then(|bridge| shared.timings.get_retention(bridge));
        let now = bk_base::now_ms();
        let state = self.bridge.as_deref().and_then(|bridge| shared.contexts.state(bridge));
        let fitted = match &state {
            Some(state) => fit_botkins_request(body, api, Some(&mut state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())), now, warming),
            None => fit_botkins_request(body, api, None, now, warming),
        };
        // Kept with the chat, so a restart of Botkins sends the same again.
        if let Some(bridge) = self.bridge.as_deref().filter(|_| !warming) {
            shared.contexts.keep(bridge, fitted.changed);
        }
        let Some(bridge) = self.bridge.clone() else { return Ok(()) };
        // The model sees one stable name for Botkins' tools, so its prompt cache holds across chats;
        // the engine gets its own names back in the answer.
        let code_mode = self.session.as_ref().is_some_and(|session| session.route.code_mode);
        to_model_names(body, &bridge, code_mode);
        let mut post = Post::default();
        let on_warm = self.session.as_ref().and_then(|session| session.route.on_warm.clone());
        let warm = warming.then_some(on_warm).flatten().map(|on_warm| (on_warm, Arc::new(Mutex::new(WarmingUsage::new(api)))));
        if let (Some((on_warm, usage)), Some(session)) = (&warm, &self.session) {
            let (at, model) = (now, body.text("model").map(str::to_owned));
            let (engine_id, session, on_warm, usage, shared) = (self.engine_id.clone(), session.clone(), on_warm.clone(), usage.clone(), shared.clone());
            post.on_finish = Some(Box::new(move || {
                let same = engine_id.as_deref().and_then(|id| shared.sessions.get(id)).is_some_and(|current| Arc::ptr_eq(&current, &session));
                if !same || !session.route.can_warm() {
                    return;
                }
                let found = usage.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).result();
                if let Some(usage) = found {
                    (on_warm.0)(crate::sessions::WarmReport { usage, at, model });
                }
            }));
        }
        let primary = self.session.as_ref().filter(|session| !warming && body.yes("stream") && leading_system_text(body, api) == session.route.prompt);
        let observe: Option<crate::names::Observe> = match primary {
            Some(session) => {
                let (generation, observer) = track_generation(session);
                post.generation = Some(generation);
                Some(observer)
            }
            None => warm.map(|(_, usage)| {
                Box::new(move |data: Option<&Value>| usage.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).observe(data)) as crate::names::Observe
            }),
        };
        post.namer = Some(EngineNamer::new(&bridge, code_mode, observe));
        if retention.as_deref() == Some("long") {
            apply_long_cache(body, api, &self.path);
            self.long_cache = true;
        }
        if let Some(hook) = (!warming).then(|| shared.timings.get(&bridge)).flatten() {
            hook(Timing::Request(bk_base::now_ms()));
            // For the Claude plan this is not the request that goes out: Claude Code writes its own,
            // and the plan tells the size of its tools once it is sent.
            let (schema, breakdown) = request_metrics(body);
            if !self.path.starts_with("/claude")
                && let Some(schema) = schema
            {
                hook(Timing::ToolSchema(schema));
            }
            if let Some(breakdown) = breakdown {
                hook(Timing::ContextBreakdown(breakdown));
            }
            post.timing = Some(hook.clone());
            // The engine keeps only the total of an answer's cache writes; Anthropic's own 1h/5m
            // split is read here, as the answer passes (before the renaming), for the session's pricing.
            if self.anthropic {
                let on_split = hook.clone();
                post.tap = Some(CacheWriteReader::new(Box::new(move |split| on_split(Timing::CacheWrites(split)))));
            }
            self.timing = Some(hook);
        }
        self.post = Some(post);
        Ok(())
    }
}

/// Sends one request upstream; a client that left is `Cancelled`, anything else the sentence for `name`.
async fn send(shared: &Shared, request: HttpRequest, name: &str, cancel: &CancellationToken) -> Result<HttpResponse, Failure> {
    match shared.http.send(request, cancel.clone()).await {
        Ok(answer) => Ok(answer),
        Err(GatewayError::Cancelled) => Err(Failure::Cancelled),
        Err(_) if cancel.is_cancelled() => Err(Failure::Cancelled),
        Err(_) => Err(plan(502, "api_error", &format!("Couldn't reach {name} (no answer)."))),
    }
}

/// Streams an upstream answer back as it comes: the status, the content type and the body (an
/// event stream is not touched). An error's body is read whole, with each of `secrets` hidden.
async fn pass_on(answer: HttpResponse, secrets: &[String], cancel: &CancellationToken) -> Result<Answer, Failure> {
    let kind = answer.headers.get("content-type").cloned().unwrap_or_else(|| "application/json".into());
    let mut head: Headers = vec![("content-type".into(), kind.clone())];
    if let Some(retry) = answer.headers.get("retry-after").filter(|retry| !retry.is_empty()) {
        head.push(("retry-after".into(), retry.clone()));
    }
    if !(200..300).contains(&answer.status) {
        let bytes = collect_bytes(answer.body, cancel, MAX_ERROR_BODY).await?;
        let mut reply = String::from_utf8_lossy(&bytes).into_owned();
        for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
            reply = reply.replace(secret.as_str(), "[key]");
        }
        return Ok(Answer::Whole { status: answer.status, headers: head, body: reply.into_bytes() });
    }
    if kind.to_ascii_lowercase().contains("event-stream") {
        head.push(("cache-control".into(), "no-cache".into()));
    }
    Ok(Answer::Stream { status: answer.status, headers: head, body: answer.body })
}

/// Sends one request to a key provider and streams the answer back as it comes. The key is in the
/// headers only; where it appears in an error from upstream it is hidden.
async fn keyed_request(
    shared: &Arc<Shared>,
    id: &str,
    endpoint: &str,
    body: &Value,
    raw: Option<&str>,
    headers: &HeaderMap,
    cancel: &CancellationToken,
) -> Result<Answer, Failure> {
    let start = Instant::now();
    let name = keyed::spec(id).map_or("", |spec| spec.name);
    let config = shared.keyed.settings.config(id);
    let key = shared.credentials().key(id).await;
    let Some(connection) = keyed::connection(id, &config, key.as_deref()) else {
        return Err(plan(503, "api_error", &format!("{name} isn't set up on this computer. Add its key and settings in Settings › Model providers.")));
    };
    // A server on this computer or the private network is a local model: its turns cost nothing.
    if id == "openai-api" {
        shared.pricing().provider_local(id, keyed::is_local_address(config.text("baseUrl").unwrap_or_default()));
    }
    let mut url = Url::parse(&format!("{}/{endpoint}", connection.base_url)).map_err(|_| Failure::Other("Invalid URL".into()))?;
    for (name, value) in &connection.query {
        let kept: Vec<(String, String)> = url.query_pairs().filter(|(key, _)| key != name).map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
        let mut pairs = url.query_pairs_mut();
        pairs.clear().extend_pairs(kept).append_pair(name, value);
    }
    let adjusted = if id == "openai-api" && url.origin().ascii_serialization() == "https://api.openai.com" { chatgpt::open_ai_request(body) } else { None };
    let text = match (raw, &adjusted) {
        (Some(raw), None) => raw.to_owned(),
        (_, adjusted) => js::stringify(adjusted.as_ref().unwrap_or(body)),
    };
    let mut request = HttpRequest::post(url.to_string(), text.into_bytes());
    request.redirects = Redirects::Refuse;
    request.headers.insert("content-type".into(), "application/json".into());
    request.headers.insert("accept".into(), headers.get("accept").and_then(|value| value.to_str().ok()).unwrap_or("application/json").to_owned());
    request.headers.extend(connection.headers.iter().cloned());
    tracing::debug!(keyed_request_us = start.elapsed().as_micros(), "gateway sending keyed model request");
    let answer = send(shared, request, name, cancel).await?;
    if matches!(answer.status, 401 | 403) {
        shared.credentials().refused(id, answer.status);
    }
    pass_on(answer, &connection.secrets, cancel).await
}

/// A request for GitHub Copilot.
struct Asked<'a> {
    endpoint: &'a str,
    api: CopilotApi,
    body: &'a Value,
    /// The body as it came, when nothing of it changed.
    raw: Option<&'a str>,
    /// Who hears which model answers.
    timing: Option<&'a TimingHook>,
}

/// Sends one request to GitHub Copilot's model API, signed with headers the Copilot runtime lent,
/// and streams the answer back as it comes. Headers GitHub refuses are borrowed again once. The
/// sign-in is in the headers only, and hidden in an error.
async fn copilot_request(shared: &Arc<Shared>, asked: Asked<'_>, headers: &HeaderMap, cancel: &CancellationToken) -> Result<Answer, Failure> {
    let Asked { endpoint, api, body, raw, timing } = asked;
    let Some(relay) = shared.credentials().copilot() else {
        return Err(plan(503, "api_error", "GitHub Copilot isn't set up on this computer. Sign in to it in Settings › Model providers."));
    };
    let model = body.text("model").map(str::to_owned);
    let refused = |error: copilot::LendError| {
        let status = error.status.filter(|status| matches!(status, 401 | 403)).unwrap_or(503);
        plan(status, if status == 503 { "api_error" } else { "authentication_error" }, &format!("GitHub Copilot couldn't sign the request: {}", error.message))
    };
    let named = match copilot_auto(&*relay, api, body, false).await {
        Ok(named) => named,
        Err(error) => return Err(auto_refused(&error)),
    };
    let (body, raw) = named.as_ref().map_or((body, raw), |(named, _)| (named, None));
    if let (Some((named, _)), Some(timing)) = (&named, timing) {
        timing(Timing::Answers(named.text("model").unwrap_or_default().to_owned()));
    }
    let text = copilot_body(api, body, raw).unwrap_or_default();
    let token = named.as_ref().map(|(_, token)| token.clone());
    let borrow = |fresh: bool| {
        let (relay, model) = (relay.clone(), model.clone());
        async move { relay.credentials(model, fresh).await.map_err(refused) }
    };
    let given = given(headers);
    let send_with = |lent: copilot::Lent, session: Option<String>| {
        let (text, given) = (text.clone(), given.clone());
        async move {
            let url = copilot_url(&lent, endpoint).ok_or_else(|| Failure::Other("Invalid URL".into()))?;
            let mut request = HttpRequest::post(url, text.into_bytes());
            request.redirects = Redirects::Refuse;
            request.headers = copilot_headers(&lent, api, body, &given);
            request.headers.extend(session.map(|token| (copilot::SESSION_HEADER.to_owned(), token)));
            send(shared, request, "GitHub Copilot", cancel).await
        }
    };
    let mut lent = borrow(false).await?;
    let mut session = token;
    let mut answer = send_with(lent.clone(), session.clone()).await?;
    if matches!(answer.status, 401 | 403) && bk_base::now_ms() - lent.at > 1000 {
        drop(answer);
        relay.forget();
        lent = borrow(true).await?;
        if session.is_some() {
            session = Some(relay.auto(true).await.map_err(|error| auto_refused(&error))?.token);
        }
        answer = send_with(lent.clone(), session.clone()).await?;
    }
    if matches!(answer.status, 401 | 403) {
        shared.credentials().refused("copilot", answer.status);
    }
    let token = lent
        .headers
        .get("authorization")
        .and_then(|value| value.get(..7).filter(|head| head.eq_ignore_ascii_case("bearer ")).map(|_| value[7..].to_owned()))
        .filter(|token| !token.is_empty());
    pass_on(answer, &token.into_iter().chain(session).collect::<Vec<_>>(), cancel).await
}

fn auto_refused(error: &copilot::LendError) -> Failure {
    let status = error.status.filter(|status| matches!(status, 401 | 403)).unwrap_or(503);
    plan(status, if status == 503 { "api_error" } else { "authentication_error" }, &error.message)
}

/// A request for "Auto" as one for the model GitHub chose, and the token it carries. None for any
/// other model.
async fn copilot_auto(relay: &dyn copilot::CopilotLending, api: CopilotApi, body: &Value, fresh: bool) -> Result<Option<(Value, String)>, copilot::LendError> {
    if body.text("model") != Some(crate::plans::COPILOT_AUTO) {
        return Ok(None);
    }
    let auto = relay.auto(fresh).await?;
    let speaks = relay.endpoints(Some(crate::plans::COPILOT_AUTO.to_owned())).await.get(crate::plans::COPILOT_AUTO).copied();
    if speaks.is_some_and(|speaks| speaks != api) {
        return Err(copilot::LendError { status: None, message: "Auto moved to another model. Send the message again.".into() });
    }
    let mut named = body.clone();
    named.put("model", auto.model);
    Ok(Some((named, auto.token)))
}

/// Answers a Chat Completions request with one step of an OpenCode model: as an event stream of
/// chunks, or with `stream: false` as one completion.
async fn opencode_request(shared: &Arc<Shared>, body: Value, cancel: &CancellationToken) -> Result<Answer, Failure> {
    let relay = read(&shared.opencode).clone();
    let Some(relay) = relay else {
        return Err(plan(503, "api_error", "OpenCode isn't set up on this computer. Install it and connect a model service in Settings › Model providers."));
    };
    let streaming = !body.no("stream");
    if !streaming {
        let whole = Arc::new(Mutex::new(Completion::new()));
        let taken = whole.clone();
        relay
            .turn(
                body,
                Arc::new(move |chunk| {
                    taken.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take(&chunk);
                    Box::pin(std::future::ready(Ok(())))
                }),
                cancel.clone(),
            )
            .await
            .map_err(Failure::Plan)?;
        let reply = js::stringify(&whole.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).message());
        return Ok(Answer::json(200, reply));
    }
    let (emit, mut chunks) = opencode_stream(cancel.clone());
    let turn = tokio::spawn({
        let cancel = cancel.clone();
        async move { relay.turn(body, emit, cancel).await }
    });
    // Before the reply began the failure is the answer; after, it ends the stream as OpenAI's own would.
    let Some(first) = chunks.recv().await else {
        return match turn.await {
            Ok(Err(error)) => Err(Failure::Plan(error)),
            Ok(Ok(())) => Ok(Answer::Whole { status: 200, headers: Vec::new(), body: b"data: [DONE]\n\n".to_vec() }),
            Err(_) => Err(plan(502, "api_error", "OpenCode stopped.")),
        };
    };
    let cancelled = cancel.clone();
    let rest = stream::unfold((chunks, Some(turn), false), move |(mut chunks, turn, done)| {
        let cancelled = cancelled.clone();
        async move {
            if done {
                return None;
            }
            if let Some(chunk) = chunks.recv().await {
                return Some((Ok(Bytes::from(chunk)), (chunks, turn, false)));
            }
            let ended = match turn {
                Some(turn) => turn.await.unwrap_or_else(|_| Err(PlanError::new(502, "api_error", "OpenCode stopped."))),
                None => Ok(()),
            };
            let tail = match ended {
                Ok(()) => "data: [DONE]\n\n".to_owned(),
                Err(_) if cancelled.is_cancelled() => String::new(),
                Err(error) => {
                    format!("data: {}\n\n", js::stringify(&bk_base::json!({"error": {"message": error.message, "type": error.kind, "code": error.status}})))
                }
            };
            Some((Ok(Bytes::from(tail)), (chunks, None, true)))
        }
    });
    let body: HttpBody = Box::pin(stream::once(async move { Ok(Bytes::from(first)) }).chain(rest));
    Ok(Answer::Stream { status: 200, headers: vec![("content-type".into(), "text/event-stream".into()), ("cache-control".into(), "no-cache".into())], body })
}

fn opencode_stream(cancel: CancellationToken) -> (crate::opencode::Emit, mpsc::Receiver<Vec<u8>>) {
    let (sender, chunks) = mpsc::channel(1);
    let emit: crate::opencode::Emit = Arc::new(move |chunk| {
        let sender = sender.clone();
        let cancel = cancel.clone();
        Box::pin(async move {
            let cancelled = || PlanError::new(499, "api_error", "The request was cancelled.");
            let permit = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(cancelled()),
                slot = sender.reserve() => slot.map_err(|_| cancelled())?,
            };
            permit.send(format!("data: {}\n\n", js::stringify(&chunk)).into_bytes());
            Ok(())
        })
    });
    (emit, chunks)
}

#[tokio::test]
async fn opencode_waits_for_the_reader_and_releases_the_writer_on_cancel() {
    let cancel = CancellationToken::new();
    let (emit, mut chunks) = opencode_stream(cancel.clone());
    emit(Value::from(1)).await.unwrap();
    let mut next = emit(Value::from(2));
    assert!(futures_util::poll!(&mut next).is_pending());
    assert_eq!(chunks.recv().await.unwrap(), b"data: 1\n\n");
    next.await.unwrap();
    let mut blocked = emit(Value::from(3));
    assert!(futures_util::poll!(&mut blocked).is_pending());
    cancel.cancel();
    assert_eq!(blocked.await.unwrap_err().status, 499);
    assert_eq!(chunks.recv().await.unwrap(), b"data: 2\n\n");
    let (emit, chunks) = opencode_stream(CancellationToken::new());
    drop(chunks);
    assert_eq!(emit(Value::Null).await.unwrap_err().status, 499);
}

/// Sends one Responses request to the person's ChatGPT plan.
async fn chatgpt_request(shared: &Arc<Shared>, body: &Value, cancel: &CancellationToken, tier: Option<String>, speed: Option<&str>) -> Result<Answer, Failure> {
    let home = chatgpt::codex_home(shared.options.codex_home.as_deref());
    let turn = Turn { http: &*shared.http, codex: &*shared.codex, renewed: &shared.renewed, home: &home, version: &shared.options.version, url: CHATGPT_URL };
    let sent = turn.send(body, tier.as_deref(), cancel).await?;
    // The speed this request is billed at: the one asked for, unless the plan refused its tier.
    shared.pricing().record(SpeedRecord {
        provider: "codex".into(),
        model: body.at("model").clone(),
        session: None,
        speed: sent.tier.as_ref().and(speed).map(str::to_owned),
        resolved: None,
    });
    let answer = sent.response;
    if !(200..300).contains(&answer.status) {
        // The endpoint's own words go back as they are: the runtime shows them.
        let kind = answer.headers.get("content-type").cloned().unwrap_or_else(|| "application/json".into());
        let bytes = collect_bytes(answer.body, cancel, MAX_ERROR_BODY).await?;
        if matches!(answer.status, 401 | 403) {
            shared.credentials().refused("chatgpt", answer.status);
        }
        return Ok(Answer::Whole { status: answer.status, headers: vec![("content-type".into(), kind)], body: bytes });
    }
    if body.no("stream") {
        // Asked for one answer, not a stream: the stream is read to its end and the finished response returned.
        let finished = Arc::new(Mutex::new(None));
        let mut fixed = Transformed::new(answer.body, vec![Box::new(CompleteOutput::capturing(finished.clone()))]);
        while let Some(piece) = fixed.next().await {
            piece?;
        }
        let whole = finished.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
        let Some(whole) = whole else { return Err(plan(502, "api_error", "ChatGPT's answer ended early.")) };
        return Ok(Answer::json(200, js::stringify(&whole)));
    }
    let body: HttpBody = Box::pin(Transformed::new(answer.body, vec![Box::new(CompleteOutput::new())]));
    Ok(Answer::Stream { status: 200, headers: vec![("content-type".into(), "text/event-stream".into()), ("cache-control".into(), "no-cache".into())], body })
}

/// Sends one Messages request to the Claude plan and gives the answer back as Anthropic's own.
async fn claude_request(shared: &Arc<Shared>, request: ClaudeRequest) -> Result<Answer, Failure> {
    let claude = read(&shared.claude).clone();
    let Some(claude) = claude else { return Err(plan(503, "api_error", "Claude isn't set up on this computer.")) };
    let (model, session, fast, cancel) = (request.body.at("model").clone(), request.session.clone(), request.fast, request.cancel.clone());
    let streaming = !request.body.no("stream");
    let answer = claude.messages(request).await?;
    let pricing = shared.pricing();
    let record = move |served: (Value, Value)| {
        let (resolved, speed) = served;
        let speed = speed.as_str().map(str::to_owned).or(fast.then(|| "fast".to_owned()));
        pricing.record(SpeedRecord {
            provider: "claude".into(),
            model: model.clone(),
            session: session.clone(),
            speed,
            resolved: resolved.as_str().map(str::to_owned),
        });
    };
    if !streaming {
        let bytes = collect_bytes(answer.body, &cancel, MAX_BODY).await?;
        if let Ok(message) = serde_json::from_slice::<Value>(&bytes) {
            let mut note = ServedNote::default();
            note.note(&bk_base::json!({"type": "message_start", "message": message}));
            if let Some(served) = note.note(&bk_base::json!({"type": "message_stop"})) {
                record(served);
            }
        }
        return Ok(Answer::Whole { status: answer.status, headers: vec![("content-type".into(), "application/json".into())], body: bytes });
    }
    let reader = ClaudeStream {
        inner: answer.body,
        decoder: crate::text::Utf8Stream::default(),
        buffer: String::new(),
        note: ServedNote::default(),
        record: Box::new(record),
        cancel,
        ended: false,
        out: None,
    };
    let body: HttpBody = Box::pin(reader);
    Ok(Answer::Stream {
        status: answer.status,
        headers: vec![("content-type".into(), "text/event-stream".into()), ("cache-control".into(), "no-cache".into())],
        body,
    })
}

/// What one request of computer use got back: the status, what the service says it is, and the
/// bytes as they come. The words of an error stay here, since they can quote the request.
pub struct Once {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: HttpBody,
}

impl Once {
    fn new(status: u16, content_type: Option<String>, body: HttpBody) -> Self {
        let body = if (200..300).contains(&status) { body } else { Box::pin(stream::empty()) };
        Self { status, content_type, body }
    }
}

/// One request of computer use to a plan: one attempt, no session, no second try with a renewed
/// sign-in (`computer-inference.mjs`). `api` is the one the model is asked through. An error means
/// there was no answer at all.
pub(crate) async fn once(shared: &Arc<Shared>, plan_id: &str, api: &str, body: Value, cancel: &CancellationToken) -> Result<Once, Failure> {
    let answer = match (plan_id, api) {
        ("codex", "responses") => return chatgpt_once(shared, &body, cancel).await,
        ("copilot", "messages") => return copilot_once(shared, "v1/messages", &body, cancel).await,
        ("copilot", "responses") => return copilot_once(shared, "responses", &body, cancel).await,
        ("copilot", "completions") => return copilot_once(shared, "chat/completions", &body, cancel).await,
        // Claude Code sends it, as it does a turn's.
        ("claude", "messages") => {
            let request = ClaudeRequest {
                body,
                headers: Default::default(),
                session: None,
                fast: false,
                cache_ttl: None,
                on_breakdown: None,
                on_schema: None,
                cancel: cancel.clone(),
            };
            claude_request(shared, request).await
        }
        ("opencode", "completions") => opencode_request(shared, body, cancel).await,
        _ => Err(Failure::Plan(PlanError::not_found())),
    };
    let kind = |headers: &Headers| headers.iter().find(|(name, _)| name == "content-type").map(|(_, value)| value.clone());
    match answer {
        Ok(Answer::Whole { status, headers, body }) => Ok(Once::new(status, kind(&headers), Box::pin(stream::once(async move { Ok(Bytes::from(body)) })))),
        Ok(Answer::Stream { status, headers, body }) => Ok(Once::new(status, kind(&headers), body)),
        Ok(Answer::Gone) => Err(Failure::Cancelled),
        // The plan's own refusal, as the gateway's route would answer it.
        Err(Failure::Plan(error)) => Ok(Once::new(error.status, None, Box::pin(stream::empty()))),
        Err(other) => Err(other),
    }
}

async fn chatgpt_once(shared: &Arc<Shared>, body: &Value, cancel: &CancellationToken) -> Result<Once, Failure> {
    let home = chatgpt::codex_home(shared.options.codex_home.as_deref());
    let turn = Turn { http: &*shared.http, codex: &*shared.codex, renewed: &shared.renewed, home: &home, version: &shared.options.version, url: CHATGPT_URL };
    let answer = turn.once(body, cancel).await?;
    let kind = answer.headers.get("content-type").cloned();
    Ok(Once::new(answer.status, kind, answer.body))
}

async fn copilot_once(shared: &Arc<Shared>, endpoint: &str, body: &Value, cancel: &CancellationToken) -> Result<Once, Failure> {
    let (Some(relay), Some(api)) = (shared.credentials().copilot(), copilot_endpoint(endpoint)) else {
        return Err(Failure::Other("GitHub Copilot isn't set up on this computer.".into()));
    };
    let model = body.text("model").map(str::to_owned);
    let (lent, named) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Failure::Cancelled),
        lent = async { Ok((relay.credentials(model, false).await?, copilot_auto(&*relay, api, body, false).await?)) } => {
            lent.map_err(|error: copilot::LendError| Failure::Other(error.message))?
        }
    };
    let body = named.as_ref().map_or(body, |(named, _)| named);
    let url = copilot_url(&lent, endpoint).ok_or_else(|| Failure::Other("Invalid URL".into()))?;
    let mut request = HttpRequest::post(url, copilot_body(api, body, None).unwrap_or_default().into_bytes());
    request.redirects = Redirects::Refuse;
    let given = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned()), ("accept".to_owned(), "text/event-stream".to_owned())]);
    request.headers = copilot_headers(&lent, api, body, &given);
    request.headers.extend(named.as_ref().map(|(_, token)| (copilot::SESSION_HEADER.to_owned(), token.clone())));
    let answer = send(shared, request, "GitHub Copilot", cancel).await?;
    if matches!(answer.status, 401 | 403) {
        relay.forget();
    }
    let kind = answer.headers.get("content-type").cloned();
    Ok(Once::new(answer.status, kind, answer.body))
}

/// The Claude plan's event stream, read for what the ledger needs; an error after the reply began
/// ends it as Anthropic's own would.
struct ClaudeStream {
    inner: HttpBody,
    decoder: crate::text::Utf8Stream,
    buffer: String,
    note: ServedNote,
    record: Box<dyn Fn((Value, Value)) + Send>,
    cancel: CancellationToken,
    ended: bool,
    out: Option<Bytes>,
}

impl ClaudeStream {
    fn read(&mut self, chunk: &[u8]) {
        let text = self.decoder.push(chunk);
        self.buffer.push_str(&text.replace("\r\n", "\n"));
        while let Some(cut) = self.buffer.find("\n\n") {
            let block: String = self.buffer.drain(..cut + 2).take(cut).collect();
            let data: String =
                block.lines().filter_map(|line| line.strip_prefix("data:")).map(|data| data.strip_prefix(' ').unwrap_or(data)).collect::<Vec<_>>().join("\n");
            if let Ok(event) = serde_json::from_str::<Value>(&data)
                && let Some(served) = self.note.note(&event)
            {
                (self.record)(served);
            }
        }
    }
}

impl futures_util::Stream for ClaudeStream {
    type Item = Result<Bytes, GatewayError>;

    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        use std::task::Poll;
        if let Some(out) = self.out.take() {
            return Poll::Ready(Some(Ok(out)));
        }
        if self.ended {
            return Poll::Ready(None);
        }
        match self.inner.as_mut().poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(chunk))) => {
                self.read(&chunk);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(error))) => {
                self.ended = true;
                if self.cancel.is_cancelled() || matches!(error, GatewayError::Cancelled) {
                    return Poll::Ready(None);
                }
                let event = bk_base::json!({"type": "error", "error": {"type": "api_error", "message": error.to_string()}});
                Poll::Ready(Some(Ok(Bytes::from(format!("event: error\ndata: {}\n\n", js::stringify(&event))))))
            }
            Poll::Ready(None) => {
                self.ended = true;
                Poll::Ready(None)
            }
        }
    }
}
