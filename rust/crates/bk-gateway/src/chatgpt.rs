//! A ChatGPT plan as the model behind the engine. Follows `desktop/desktop/harness/chatgpt.mjs` and
//! `desktop/desktop/model-speed.mjs`.
//!
//! The engine writes each model request in OpenAI's Responses format. With the sign-in the person
//! made in Codex, the request is sent to the ChatGPT plan's Responses endpoint, the one Codex
//! itself uses, and the stream comes back. Usage counts against the person's plan.
//!
//! That endpoint differs from the public API in four ways, which are evened out here:
//!   - it refuses a system message, so each one is sent as a developer message in its place, and a
//!     top-level `instructions` goes first in the same way. Never as `instructions`: from GPT-6.2
//!     the endpoint puts `instructions` after `input`, so every new turn changed the request before
//!     the system prompt and nothing of it was cached;
//!   - it takes a function tool that doesn't say `strict` as strict, and refuses the whole request
//!     when one schema isn't strict-ready, so such a tool is sent as not strict;
//!   - it streams without saying so in a header;
//!   - its last event can leave `output` empty although the items went by one at a time, and the
//!     engine reads the reply from that last event.
//!
//! The sign-in is Codex's file (`auth.json` in the Codex home). It is read when a request needs it,
//! used for that request and kept nowhere. When the token is about to end, Codex is asked to renew
//! it (its own `account/read` with `refreshToken`), and the file is read again: the refresh token
//! rotates, so only Codex ever uses it.

use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Json, JsonMut, Map, Value, js, json, json::truthy};
use regex::Regex;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

use crate::{
    GatewayError, HttpClient, HttpRequest, HttpResponse, ModelEntry,
    http_client::{Redirects, collect_bytes},
    plan_error::{Failure, PlanError},
    text::Utf8Stream,
    transform::Transform,
};

/// The ChatGPT plan's Responses endpoint.
pub const CHATGPT_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
/// A token that ends within this long is renewed before it is used.
const SOON_MS: i64 = 5 * 60_000;
/// A sign-in renewal that just ran is not run again this soon: a request that waited for another
/// request's renewal reads what that one wrote.
const RENEW_PAUSE: Duration = Duration::from_secs(30);
/// The engine's thinking levels. A level Codex lists that the engine can't name is not offered.
const ENGINE_EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const NOT_SIGNED_IN: &str = "ChatGPT isn't signed in. Sign in to ChatGPT under Settings › Model providers.";
const API_KEY_ONLY: &str = "Codex is set up with an API key, not a ChatGPT plan. Sign in to ChatGPT under Settings › Model providers.";

static ASTRA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:openai/)?gpt-6\.3-astra(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$").expect("a fixed pattern"));
static TIER_WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)service[ _-]?tier|priority tier|ultra[ -]?fast mode").expect("a fixed pattern"));
static REJECT_WORDS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)invalid|unsupported|not supported|unavailable|not available|not allowed|not eligible|not enabled|unknown|not permitted|not included|unrecognized").expect("a fixed pattern")
});
static CACHE_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._:-]{1,64}$").expect("a fixed pattern"));

/// GPT-6.3 Astra retired both Pro reasoning and Ultrafast, even on plans that still list the tier.
pub fn is_astra_63(model: &Value) -> bool {
    model.as_str().is_some_and(|id| ASTRA.is_match(id))
}

/// An explicit service-tier rejection before a request starts is safe to retry at standard speed.
pub fn tier_rejected(message: &str) -> bool {
    TIER_WORDS.is_match(message) && REJECT_WORDS.is_match(message)
}

fn unauthorized(message: &str) -> PlanError {
    PlanError::new(401, "authentication_error", message)
}

/// The ChatGPT sign-in Codex keeps.
pub struct ChatgptAuth {
    pub token: String,
    pub account: String,
    /// When the token ends (ms since 1970), from the token itself. 0 when it doesn't say.
    pub expires_at: i64,
}

/// When a token ends, read from the token itself. 0 when it doesn't say.
fn end_of(token: &str) -> i64 {
    let claims = token
        .split('.')
        .nth(1)
        .and_then(|payload| URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    // JavaScript multiplies whatever `exp` is, so a number written as text counts too.
    claims.filter(|claims| claims.is_object()).map(|claims| js::to_number(claims.at("exp")) * 1000.0).filter(|ms| ms.is_finite()).map_or(0, |ms| ms as i64)
}

/// The folder Codex keeps its sign-in in: the one given, `CODEX_HOME`, or `~/.codex`.
pub fn codex_home(configured: Option<&Path>) -> PathBuf {
    configured
        .map(Path::to_path_buf)
        .or_else(|| std::env::var_os("CODEX_HOME").filter(|home| !home.is_empty()).map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))
        .or_else(|| std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".codex")))
        .unwrap_or_else(|| PathBuf::from(".codex"))
}

/// The ChatGPT sign-in Codex keeps. Refuses when there is none, or when Codex is set up with an
/// API key instead of a plan.
pub fn sign_in(home: &Path) -> Result<ChatgptAuth, PlanError> {
    let saved: Value =
        std::fs::read(home.join("auth.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or_else(|| unauthorized(NOT_SIGNED_IN))?;
    let tokens = saved.at("tokens");
    let Some(token) = tokens.text("access_token").filter(|token| !token.is_empty()) else { return Err(unauthorized(API_KEY_ONLY)) };
    Ok(ChatgptAuth { token: token.to_owned(), account: tokens.text("account_id").unwrap_or_default().to_owned(), expires_at: end_of(token) })
}

/// The text of message content: a string, or the `text` of each part.
fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.iter().map(|part| if part.at("text").is_null() { String::new() } else { js::string(part.at("text")) }).collect(),
        _ => String::new(),
    }
}

/// A developer message with this text, in the endpoint's own content shape.
fn developer(text: &str) -> Value {
    json!({"type": "message", "role": "developer", "content": [{"type": "input_text", "text": text}]})
}

/// Leave compatible requests intact so the gateway can forward their original bytes. None when the
/// request is fine as it is; else the request without what GPT-6.3 Astra retired.
pub fn open_ai_request(body: &Value) -> Option<Value> {
    if !is_astra_63(body.at("model")) || !(body.text("service_tier") == Some("ultrafast") || body.at("reasoning").text("mode") == Some("pro")) {
        return None;
    }
    let mut out = body.clone();
    if body.text("service_tier") == Some("ultrafast") {
        out.drop_field("service_tier");
    }
    if body.at("reasoning").text("mode") == Some("pro") {
        let reasoning = out.object_mut("reasoning");
        reasoning.shift_remove("mode");
        if reasoning.is_empty() {
            out.drop_field("reasoning");
        }
    }
    Some(out)
}

/// The request as the plan's endpoint takes it: the system prompt and system messages become
/// developer messages where they stood (`instructions` first), a function tool that doesn't say
/// whether it is strict is not, nothing is stored, and it streams.
pub fn plan_request(body: &Value) -> Result<Value, PlanError> {
    let adjusted = open_ai_request(body);
    let mut out = match adjusted.as_ref().unwrap_or(body) {
        Value::Object(fields) => fields.clone(),
        _ => Map::new(),
    };
    out.insert("store".into(), false.into());
    out.insert("stream".into(), true.into());
    // The plan's endpoint refuses a cache retention ("Unsupported parameter"); it keeps its own.
    out.shift_remove("prompt_cache_retention");
    if let Some(tools) = out.get("tools").and_then(Value::as_array) {
        let mut tools = tools.clone();
        if tools.iter().any(|tool| tool.text("type") == Some("function")) && out.at("parallel_tool_calls").is_null() {
            out.insert("parallel_tool_calls".into(), true.into());
        }
        for tool in &mut tools {
            if tool.text("type") == Some("function") && !tool.at("strict").is_boolean() {
                tool.put("strict", false);
            }
        }
        out.insert("tools".into(), Value::Array(tools));
    }
    let base = out.text("instructions").unwrap_or_default().to_owned();
    out.shift_remove("instructions");
    let mut items: Vec<Value> = match out.at("input") {
        Value::String(text) => vec![json!({"role": "user", "content": text})],
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    // Each system message stays where it was, so a later one never changes the cached start.
    for item in &mut items {
        if item.text("role") == Some("system") && (item.text("type") == Some("message") || !item.has("type")) {
            *item = developer(&text_of(item.at("content")));
        }
    }
    if !base.is_empty() {
        items.insert(0, developer(&base));
    }
    // A request needs a system prompt. The runtime always sends one; a request without any is
    // refused, never given words nobody wrote.
    if !items.iter().any(|item| item.text("role") == Some("developer") && !text_of(item.at("content")).is_empty()) {
        return Err(PlanError::new(400, "invalid_request_error", "A request to a ChatGPT plan needs instructions (a system prompt), and this one has none."));
    }
    out.insert("input".into(), Value::Array(items));
    Ok(Value::Object(out))
}

/// A request's conversation, from its prompt cache key: letters, digits and `- _ . :` only, 64 at
/// most; none without one.
pub fn session_of(body: &Value) -> Option<String> {
    body.text("prompt_cache_key").filter(|key| CACHE_KEY.is_match(key)).map(str::to_owned)
}

/// Told the finished response, for a caller that wants it whole.
pub type Finished = Arc<Mutex<Option<Value>>>;

/// Puts the reply's items back into the last event when the endpoint left them out of it.
pub struct CompleteOutput {
    decoder: Utf8Stream,
    pending: String,
    held: bool,
    items: Vec<Option<Value>>,
    finished: Option<Finished>,
}

impl CompleteOutput {
    /// A fixer for the output of a Responses stream.
    pub fn new() -> Self {
        Self { decoder: Utf8Stream::default(), pending: String::new(), held: false, items: Vec::new(), finished: None }
    }

    /// Also keeps the finished response.
    pub fn capturing(finished: Finished) -> Self {
        Self { finished: Some(finished), ..Self::new() }
    }

    /// The stream is cut into chunks anywhere: in the middle of a character, or between the two
    /// halves of a line ending. A character is put together before it is read, and a line ending's
    /// first half waits for its second.
    fn take(&mut self, text: &str) {
        let mut text = if std::mem::take(&mut self.held) { format!("\r{text}") } else { text.to_owned() };
        if text.ends_with('\r') {
            self.held = true;
            text.pop();
        }
        self.pending.push_str(&text.replace("\r\n", "\n"));
    }

    fn fix(&mut self, block: &str) -> String {
        let name = block.lines().find_map(|line| line.strip_prefix("event: ")).map(js::trim);
        let Some(at) = block.find("data: ") else { return block.to_owned() };
        if !matches!(name, Some("response.output_item.done" | "response.completed")) {
            return block.to_owned();
        }
        let end = block[at..].find('\n').map(|offset| at + offset);
        let Ok(mut event) = serde_json::from_str::<Value>(&block[at + 6..end.unwrap_or(block.len())]) else { return block.to_owned() };
        if name == Some("response.output_item.done") && truthy(event.at("item")) {
            let index = match event.at("output_index") {
                Value::Null => Some(self.items.len()),
                index => js_index(index),
            };
            if let Some(index) = index.filter(|index| *index < 4096) {
                if self.items.len() <= index {
                    self.items.resize(index + 1, None);
                }
                self.items[index] = Some(event.at("item").clone());
            }
            return block.to_owned();
        }
        if !truthy(event.at("response")) {
            return block.to_owned();
        }
        let response = event.object_mut("response");
        if length_of(response.at("output")) == 0 && self.items.iter().any(|item| item.as_ref().is_some_and(truthy)) {
            response.insert("output".into(), Value::Array(self.items.iter().flatten().filter(|item| truthy(item)).cloned().collect()));
        }
        if let Some(finished) = &self.finished {
            *finished.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(event.at("response").clone());
        }
        let tail = end.map_or("", |end| &block[end..]);
        format!("{}{}{tail}", &block[..at + 6], js::stringify(&event))
    }

    fn drain(&mut self) -> String {
        let mut out = String::new();
        while let Some(cut) = self.pending.find("\n\n") {
            let mut block: String = self.pending.drain(..cut + 2).collect();
            block.truncate(cut);
            out.push_str(&self.fix(&block));
            out.push_str("\n\n");
        }
        out
    }
}

impl Default for CompleteOutput {
    fn default() -> Self {
        Self::new()
    }
}

/// The index a JavaScript array takes: a whole number from 0 up, or the same written as text ("2",
/// not "02"). Any other key is a property of the list, not one of its items.
fn js_index(value: &Value) -> Option<usize> {
    if let Value::String(text) = value {
        return text.parse::<usize>().ok().filter(|index| index.to_string() == *text);
    }
    let number = value.as_f64()?;
    (number >= 0.0 && number.fract() == 0.0).then_some(number as usize)
}

/// `.length` of a value, 0 for what has none.
fn length_of(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.len(),
        Value::String(text) => js::len(text),
        _ => 0,
    }
}

impl Transform for CompleteOutput {
    fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        let text = self.decoder.push(chunk);
        self.take(&text);
        self.drain().into_bytes()
    }

    fn finish(&mut self) -> Vec<u8> {
        let rest = self.decoder.finish();
        self.take(&rest);
        if std::mem::take(&mut self.held) {
            self.pending.push('\r');
        }
        let mut out = self.drain();
        let rest = std::mem::take(&mut self.pending);
        if !rest.is_empty() {
            out.push_str(&self.fix(&rest));
        }
        out.into_bytes()
    }
}

/// What a ChatGPT request needs from outside.
pub struct Turn<'a> {
    pub http: &'a dyn HttpClient,
    pub codex: &'a dyn CodexCli,
    pub renewed: &'a tokio::sync::Mutex<Option<Instant>>,
    pub home: &'a Path,
    /// Botkins' version, for the request's own name.
    pub version: &'a str,
    /// Where the request goes (the plan's endpoint; a test's own).
    pub url: &'a str,
}

/// What the plan answered, and the service tier the request was finally sent with (none for standard).
pub struct Sent {
    pub response: HttpResponse,
    pub tier: Option<String>,
}

impl Turn<'_> {
    /// Has Codex renew its token, once for requests that ask close together. A failure is not an
    /// error here: the request goes on with the token it has.
    async fn renew(&self) {
        let mut last = self.renewed.lock().await;
        if last.is_some_and(|at| at.elapsed() < RENEW_PAUSE) {
            return;
        }
        let _ = self.codex.renew().await;
        *last = Some(Instant::now());
    }

    fn request(&self, auth: &ChatgptAuth, body: &Value, session: Option<&str>) -> HttpRequest {
        let mut headers = BTreeMap::from([
            ("accept".to_owned(), "text/event-stream".to_owned()),
            ("authorization".to_owned(), format!("Bearer {}", auth.token)),
            ("content-type".to_owned(), "application/json".to_owned()),
            ("openai-beta".to_owned(), "responses=experimental".to_owned()),
            ("originator".to_owned(), "botkins".to_owned()),
            ("user-agent".to_owned(), if self.version.is_empty() { "Botkins".to_owned() } else { format!("Botkins/{}", self.version) }),
        ]);
        if !auth.account.is_empty() {
            headers.insert("chatgpt-account-id".into(), auth.account.clone());
        }
        if let Some(session) = session {
            headers.insert("session-id".into(), session.to_owned());
            headers.insert("x-client-request-id".into(), session.to_owned());
        }
        HttpRequest { headers, ..HttpRequest::post(self.url, js::stringify(body).into_bytes()) }
    }

    /// Sends one Responses request once, for computer use: no service tier, and a turned-down token
    /// is not renewed and sent again (`requireSuccess` in `computer-inference.mjs`). A token about to
    /// end is renewed before, as for a turn.
    pub async fn once(&self, body: &Value, cancel: &CancellationToken) -> Result<HttpResponse, Failure> {
        let wire = plan_request(body)?;
        let mut auth = sign_in(self.home)?;
        if auth.expires_at != 0 && auth.expires_at - bk_base::now_ms() < SOON_MS {
            self.renew().await;
            auth = sign_in(self.home)?;
        }
        let mut request = self.request(&auth, &wire, session_of(body).as_deref());
        request.redirects = Redirects::Refuse;
        Ok(self.http.send(request, cancel.clone()).await?)
    }

    /// Sends one Responses request to the person's ChatGPT plan.
    ///
    /// A turned-down token is renewed once and the request sent again; a refused service tier is
    /// dropped once and the request sent at standard speed.
    pub async fn send(&self, body: &Value, service_tier: Option<&str>, cancel: &CancellationToken) -> Result<Sent, Failure> {
        // The conversation's cache key also names the session, as Codex's own requests do: the
        // endpoint sends a conversation's requests to where its prompt is cached.
        let session = session_of(body);
        let mut request = match service_tier {
            Some(tier) => {
                let mut tiered = body.clone();
                tiered.put("service_tier", tier);
                plan_request(&tiered)?
            }
            None => plan_request(body)?,
        };
        let send = |auth: &ChatgptAuth, request: &Value| self.http.send(self.request(auth, request, session.as_deref()), cancel.clone());
        let mut auth = sign_in(self.home)?;
        if auth.expires_at != 0 && auth.expires_at - bk_base::now_ms() < SOON_MS {
            self.renew().await;
            auth = sign_in(self.home)?;
        }
        let mut answer = send(&auth, &request).await?;
        if answer.status == 401 {
            // Turned down: Codex renews the token once, and the request is sent again. A token that
            // didn't change gets the same answer again, so the turned-down answer is the answer.
            self.renew().await;
            let again = sign_in(self.home)?;
            if again.token != auth.token {
                drop(answer);
                auth = again;
                answer = send(&auth, &request).await?;
            }
        }
        if service_tier.is_some() && truthy(request.at("service_tier")) && [400, 403, 422].contains(&answer.status) {
            let bytes = collect_bytes(answer.body, cancel, 16 * 1024 * 1024).await?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if tier_rejected(&text) {
                // Clear the effective tier. Rebuilding from the original body could restore another rejected tier.
                request.drop_field("service_tier");
                answer = send(&auth, &request).await?;
            } else {
                answer = HttpResponse {
                    status: answer.status,
                    headers: answer.headers,
                    body: Box::pin(futures_util::stream::once(async move { Ok(bytes::Bytes::from(bytes)) })),
                };
            }
        }
        let tier = service_tier.filter(|_| truthy(request.at("service_tier"))).map(str::to_owned);
        Ok(Sent { response: answer, tier })
    }
}

/// The models Codex last listed for this sign-in (`models_cache.json` in the Codex home). A model
/// Codex hides is left out; the first one it lists is the recommended one.
pub(crate) fn read_models(home: &Path) -> Vec<ModelEntry> {
    let Ok(bytes) = std::fs::read(home.join("models_cache.json")) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Vec::new();
    };
    let mut listed: Vec<(i64, ModelEntry)> = value
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model.get("slug").or_else(|| model.get("model")).or_else(|| model.get("id")).and_then(Value::as_str).filter(|id| !id.is_empty())?;
            if model.get("visibility").and_then(Value::as_str) == Some("hide") {
                return None;
            }
            let levels: Vec<String> = model
                .get("supported_reasoning_levels")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|level| level.as_str().or_else(|| level.get("effort").and_then(Value::as_str)))
                .filter(|level| ENGINE_EFFORTS.contains(level))
                .map(str::to_owned)
                .collect();
            let default_effort =
                model.get("default_reasoning_level").and_then(Value::as_str).filter(|level| levels.iter().any(|listed| listed == level)).map(str::to_owned);
            let modalities = model.get("input_modalities").and_then(Value::as_array);
            Some((
                model.get("priority").and_then(Value::as_i64).unwrap_or(i64::MAX),
                ModelEntry {
                    id: id.into(),
                    name: model.get("display_name").and_then(Value::as_str).filter(|name| !name.trim().is_empty()).unwrap_or(id).trim().into(),
                    context_window: model.get("context_window").and_then(Value::as_u64),
                    max_prompt: usable_share(model).and_then(|share| Some((model.get("context_window")?.as_f64()? * share).floor() as u64)),
                    max_output: model.get("max_output_tokens").and_then(Value::as_u64),
                    efforts: levels,
                    default_effort,
                    // A model that doesn't say takes pictures, as the JavaScript host assumes.
                    vision: modalities.is_none_or(|items| items.iter().any(|item| item.as_str() == Some("image"))),
                    // Codex lists models capable of running Codex, whose work is tool calls.
                    tools: true,
                    recommended: false,
                },
            ))
        })
        .collect();
    listed.sort_by_key(|(priority, _)| *priority);
    let mut models: Vec<ModelEntry> = listed.into_iter().map(|(_, model)| model).collect();
    if let Some(first) = models.first_mut() {
        first.recommended = true;
    }
    models
}

/// The share of a model's window that Codex says a prompt may fill, when that isn't all of it.
fn usable_share(model: &Value) -> Option<f64> {
    model.get("effective_context_window_percent").and_then(Value::as_f64).filter(|percent| *percent > 0.0 && *percent < 100.0).map(|percent| percent / 100.0)
}

/// What the gateway asks of Codex: only Codex renews its sign-in, and it knows its models before
/// it has written them down.
pub trait CodexCli: Send + Sync + 'static {
    fn renew(&self) -> CodexFuture<()>;
    fn models(&self) -> CodexFuture<Vec<ModelEntry>>;
}

/// What a Codex call gives back.
pub type CodexFuture<T> = Pin<Box<dyn Future<Output = Result<T, GatewayError>> + Send>>;

/// The Codex CLI the person installed, asked through its own app server.
pub(crate) struct InstalledCodex {
    pub home: Option<PathBuf>,
    pub version: String,
}

impl CodexCli for InstalledCodex {
    fn renew(&self) -> CodexFuture<()> {
        let (home, version) = (self.home.clone(), self.version.clone());
        Box::pin(async move { ask(home, version, "account/read", json!({"refreshToken": true})).await.map(|_| ()) })
    }

    fn models(&self) -> CodexFuture<Vec<ModelEntry>> {
        let (home, version) = (self.home.clone(), self.version.clone());
        Box::pin(async move { ask(home, version, "model/list", json!({})).await.map(|answer| listed_models(&answer)) })
    }
}

/// The models Codex names when it is asked (`model/list`).
fn listed_models(answer: &Value) -> Vec<ModelEntry> {
    let mut models: Vec<ModelEntry> = answer
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|model| model.get("hidden").and_then(Value::as_bool) != Some(true))
        .filter_map(|model| {
            let text = |name: &str| model.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
            let id = text("model").or(text("id"))?;
            let efforts: Vec<String> = model
                .get("supportedReasoningEfforts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|level| level.get("reasoningEffort").and_then(Value::as_str))
                .filter(|level| ENGINE_EFFORTS.contains(level))
                .map(str::to_owned)
                .collect();
            let inputs = model.get("inputModalities").and_then(Value::as_array);
            Some(ModelEntry {
                id: id.into(),
                name: text("displayName").unwrap_or(id).into(),
                context_window: None,
                max_prompt: None,
                max_output: None,
                default_effort: text("defaultReasoningEffort").filter(|level| efforts.iter().any(|listed| listed == level)).map(str::to_owned),
                efforts,
                vision: inputs.is_none_or(|inputs| inputs.iter().any(|input| input == "image")),
                tools: true,
                recommended: model.get("isDefault").and_then(Value::as_bool) == Some(true),
            })
        })
        .collect();
    if !models.iter().any(|model| model.recommended)
        && let Some(first) = models.first_mut()
    {
        first.recommended = true;
    }
    models
}

/// Starts Codex's app server, asks it one thing, and stops it.
async fn ask(home: Option<PathBuf>, version: String, method: &str, params: Value) -> Result<Value, GatewayError> {
    let codex = bk_rt::env::find_binary("codex").await.ok_or_else(|| GatewayError::Message("The Codex CLI isn't installed on this computer.".into()))?;
    let mut command = tokio::process::Command::new(codex);
    command.arg("app-server").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    // Codex runs as the person runs it: their environment, without this host's own settings.
    command.env("PATH", bk_rt::env::search_path().await);
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("BOTKINS") {
            command.env_remove(key);
        }
    }
    if let Some(home) = home {
        command.env("CODEX_HOME", home);
    }
    let mut child = command.spawn().map_err(|error| GatewayError::Message(format!("The Codex CLI couldn't start: {error}")))?;
    let mut stdin = child.stdin.take().ok_or_else(|| GatewayError::Message("The Codex CLI gave no input.".into()))?;
    let stdout = child.stdout.take().ok_or_else(|| GatewayError::Message("The Codex CLI gave no output.".into()))?;
    let mut lines = BufReader::new(stdout).lines();
    let exchange = async {
        let initialize = json!({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "botkins", "title": "Botkins", "version": version}, "capabilities": {"experimentalApi": true, "requestAttestation": false}}});
        write_line(&mut stdin, &initialize).await?;
        read_reply(&mut lines, 1).await?;
        write_line(&mut stdin, &json!({"method": "initialized"})).await?;
        write_line(&mut stdin, &json!({"id": 2, "method": method, "params": params})).await?;
        read_reply(&mut lines, 2).await
    };
    let result = match tokio::time::timeout(Duration::from_secs(30), exchange).await {
        Ok(result) => result,
        Err(_) => Err(GatewayError::Message("The Codex CLI took too long to answer.".into())),
    };
    drop(stdin);
    let _ = child.start_kill();
    let _ = child.wait().await;
    result
}

async fn write_line(stdin: &mut tokio::process::ChildStdin, message: &Value) -> Result<(), GatewayError> {
    let mut line = serde_json::to_vec(message).map_err(|error| GatewayError::Message(error.to_string()))?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

async fn read_reply(lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>, id: u64) -> Result<Value, GatewayError> {
    while let Some(line) = lines.next_line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message.get("id").and_then(Value::as_u64) != Some(id) || message.get("method").is_some() {
            continue;
        }
        if let Some(error) = message.get("error") {
            let said = error.get("message").and_then(Value::as_str).unwrap_or("no reason given");
            return Err(GatewayError::Message(format!("The Codex CLI answered with an error: {said}")));
        }
        return Ok(message.get("result").cloned().unwrap_or(Value::Null));
    }
    Err(GatewayError::Message("The Codex CLI stopped before it answered.".into()))
}
