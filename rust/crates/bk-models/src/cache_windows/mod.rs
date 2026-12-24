//! Prompt cache window tracking across all providers and harnesses (`cache-windows.mjs`).
//!
//! One row per model request (and per prefix-breaking event) in the workspace's `cache_windows` table, with
//! zero prompt text. From them: TTL expiry and refresh, 1h to 5m downgrades once per session, TTL-expired cold
//! misses, and the cache status the context meters, `[meter]`, Usage > Context, Link and `botkins usage cache`
//! show.
//!
//! The pure parts are here ([`compute_cache_window_row`], [`state_from_row`], ...). [`CacheWindowTracker`] keeps
//! rows in a [`CacheStore`]: the workspace's SQLite, or [`MemoryCacheStore`] for a workspace without it.

mod row;
mod store;
mod tracker;

use sha2::{Digest, Sha256};

pub use row::{CacheRow, EventKind, Scope};
pub use store::{CacheStore, MemoryCacheStore, WindowTotals, aggregate_totals};
pub use tracker::{BreakAsk, CacheWindowTracker, FollowUpAsk, Recorded, ReportAsk, WarmingAsk};

use bk_base::{Json, Map, Value, js, json::truthy};

use crate::{
    engines::normalize_harness_engine,
    model_ids::{Known, canonical_model_id},
    util::text_of,
};

pub const TTL_5M_MS: i64 = 5 * 60_000;
pub const TTL_1H_MS: i64 = 60 * 60_000;
pub const TTL_24H_MS: i64 = 24 * 60 * 60_000;
/// Conservative estimate for providers with automatic server-side prompt caching (OpenAI, Gemini, etc.).
pub const AUTO_CACHE_EST_MS: i64 = 5 * 60_000;
/// Minimum prompt size where OpenAI / Gemini implicit server-side caching engages.
const AUTO_CACHE_MIN_TOKENS: f64 = 1024.0;

pub const BREAK_REASONS: [&str; 4] = ["compaction", "model_switch", "tool_set_change", "new_session"];

/// `Number.isFinite(v) && v > 0 ? Math.floor(v) : 0`.
fn non_neg_int(value: Option<f64>) -> f64 {
    value.filter(|v| v.is_finite() && *v > 0.0).map_or(0.0, f64::floor)
}

/// True when `row_model` belongs to the same model (or resolved version / Claude alias) as `primary_model`.
/// Used to tell main-agent requests from helper/sub-model calls (for example Haiku alongside Opus).
pub fn is_same_model_family(row_model: &str, primary_model: &str) -> bool {
    let norm = |value: &str| js::trim(value).to_lowercase().rsplit('/').next().unwrap_or("").to_owned();
    let (row, primary) = (norm(row_model), norm(primary_model));
    if row.is_empty() || primary.is_empty() || primary == "auto" || primary == "default" {
        return true;
    }
    if row == primary || canonical_model_id(&row, Known::default()) == canonical_model_id(&primary, Known::default()) {
        return true;
    }
    let starts_with_delim = |a: &str, b: &str| a.strip_prefix(b).is_some_and(|rest| rest.starts_with(['-', ':', '@', '.']));
    if starts_with_delim(&row, &primary) || starts_with_delim(&primary, &row) {
        return true;
    }
    matches!(primary.as_str(), "opus" | "sonnet" | "haiku")
        && (row.contains(&format!("claude-{primary}")) || row.contains(&format!("-{primary}-")) || row.ends_with(&format!("-{primary}")))
}

/// What a request says of the provider it goes to.
#[derive(Clone, Copy, Debug, Default)]
struct Target<'a> {
    provider: &'a str,
    model: &'a str,
    api: &'a str,
}

/// True when provider/model speaks Anthropic explicit ephemeral caching (5m / 1h TTL).
fn is_anthropic_cache_target(target: Target) -> bool {
    if target.api == "anthropic-messages" {
        return true;
    }
    let (p, m) = (target.provider.to_lowercase(), target.model.to_lowercase());
    p == "claude" || p == "anthropic" || m.contains("claude")
}

/// True when provider/model uses automatic server-side prompt caching with no exact reported TTL.
fn is_auto_cache_target(target: Target) -> bool {
    let (p, m) = (target.provider.to_lowercase(), target.model.to_lowercase());
    if matches!(target.api, "openai-responses" | "openai-completions" | "google-generative-ai") && matches!(p.as_str(), "ollama" | "lmstudio" | "local") {
        return false;
    }
    if ["codex", "chatgpt", "openai", "google", "gemini", "deepseek", "xai", "grok", "moonshot", "kimi", "minimax"].contains(&p.as_str()) {
        return true;
    }
    static AUTO: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^(?:gpt-|o[134](?:$|-)|chatgpt-|gemini-|deepseek|grok-|kimi-|qwen)").expect("a fixed pattern"));
    AUTO.is_match(m.rsplit('/').next().unwrap_or(""))
}

/// The TTL a request asked for: it said nothing, it said "none", or a number of ms.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum TtlAsk {
    #[default]
    Unset,
    Null,
    Ms(f64),
}

/// How a provider/model handles prompt caching.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachePolicy {
    /// "explicit", "auto" or "unknown".
    pub mode: &'static str,
    /// The TTL Botkins requested, when explicit.
    pub ttl_requested_ms: Option<i64>,
    pub estimated: bool,
    pub est_ttl_ms: Option<i64>,
}

/// What `classify_provider_cache` is asked about.
#[derive(Clone, Copy, Debug, Default)]
pub struct ProviderCache<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub harness: &'a str,
    pub api: &'a str,
    pub cache_retention: Option<&'a str>,
    pub ttl_requested: TtlAsk,
}

/// Classifies how a provider/model handles prompt caching and what TTL Botkins requested (if explicit).
pub fn classify_provider_cache(ask: ProviderCache) -> CachePolicy {
    // `None` is "no number was given"; `Some(None)` is an explicit null.
    let explicit: Option<Option<i64>> = match ask.ttl_requested {
        TtlAsk::Null => Some(None),
        TtlAsk::Ms(ms) if ms.is_finite() && ms > 0.0 => Some(Some(ms.floor() as i64)),
        _ => None,
    };
    let target = Target { provider: ask.provider, model: ask.model, api: ask.api };
    if is_anthropic_cache_target(target) {
        let requested = match explicit {
            Some(value) => value,
            None => {
                let (p, h) = (ask.provider.to_lowercase(), ask.harness.to_lowercase());
                // Both built-in harnesses and Pi can set the cache_control TTL on Anthropic Messages.
                let controls_ttl = normalize_harness_engine(&h).is_some() || h == "pi" || ask.api == "anthropic-messages" || p == "anthropic";
                match ask.cache_retention {
                    Some("long") if controls_ttl => Some(TTL_1H_MS),
                    Some("short") if controls_ttl => Some(TTL_5M_MS),
                    _ => None,
                }
            }
        };
        return CachePolicy { mode: "explicit", ttl_requested_ms: requested, estimated: false, est_ttl_ms: None };
    }
    if is_auto_cache_target(target) {
        let mut requested = explicit.flatten();
        if requested.is_none() && ask.cache_retention == Some("long") && ask.provider.to_lowercase() == "copilot" {
            requested = Some(TTL_24H_MS);
        }
        let est = if requested == Some(TTL_24H_MS) { TTL_24H_MS } else { AUTO_CACHE_EST_MS };
        return CachePolicy { mode: "auto", ttl_requested_ms: requested, estimated: true, est_ttl_ms: Some(est) };
    }
    CachePolicy { mode: "unknown", ttl_requested_ms: explicit.flatten(), estimated: false, est_ttl_ms: None }
}

/// Compares as JavaScript's `sort()` does: by UTF-16 code units.
pub(crate) fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Deterministic short hash of a session's active tool/MCP/skill surface (an opaque hex digest; stores no prompt
/// text). Nothing when no tool metadata is supplied.
pub fn tool_set_hash(tools: &Value, mcp_servers: &Value, skills: &Value) -> Option<String> {
    if !truthy(tools) && !truthy(mcp_servers) && !truthy(skills) {
        return None;
    }
    let name_of = |item: &Value| -> String {
        match item {
            Value::String(text) => text.clone(),
            other => {
                let name = other.at("name");
                let name = if name.is_null() { other.at("function").at("name") } else { name };
                text_of(name)
            }
        }
    };
    let mut tool_names: Vec<String> = tools.as_array().map_or_else(Vec::new, |list| list.iter().map(name_of).filter(|name| !name.is_empty()).collect());
    tool_names.sort_by(|a, b| utf16_cmp(a, b));
    let mut server_names: Vec<String> = match mcp_servers {
        Value::Object(map) => map.keys().cloned().collect(),
        Value::Array(list) => list.iter().map(js::string).collect(),
        _ => Vec::new(),
    };
    server_names.sort_by(|a, b| utf16_cmp(a, b));
    let mut skill_names: Vec<String> = skills.as_array().map_or_else(Vec::new, |list| {
        list.iter().map(|item| if let Value::String(text) = item { text.clone() } else { text_of(item.at("name")) }).filter(|name| !name.is_empty()).collect()
    });
    skill_names.sort_by(|a, b| utf16_cmp(a, b));
    let strings = |names: Vec<String>| Value::Array(names.into_iter().map(Value::from).collect());
    let mut payload = Map::new();
    payload.insert("t".into(), strings(tool_names));
    payload.insert("m".into(), strings(server_names));
    payload.insert("s".into(), strings(skill_names));
    let digest = Sha256::digest(js::stringify(&Value::Object(payload)).as_bytes());
    Some(digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect())
}

/// One model request, as a provider reported it.
#[derive(Clone, Debug, Default)]
pub struct CacheRequest {
    pub chat_id: String,
    pub session_id: Option<String>,
    pub run_id: String,
    pub provider: String,
    pub model: String,
    pub harness: Option<String>,
    /// "aux" or "main"; anything else says nothing.
    pub scope: Option<String>,
    pub at: Option<f64>,
    pub write_tokens: Option<f64>,
    pub write_1h_tokens: Option<f64>,
    pub read_tokens: Option<f64>,
    pub input_tokens: Option<f64>,
    pub tool_set_hash: Option<String>,
    pub api: String,
    pub cache_retention: Option<String>,
    pub ttl_requested: TtlAsk,
    /// The request came from a sub-agent or a helper (`agentId`, `helper`).
    pub helper: bool,
    /// The model of the turn: a request on another model is an auxiliary one.
    pub primary_model: Option<String>,
}

impl CacheRequest {
    /// A request as the JavaScript hosts pass it: `{ chatId, sessionId, runId, provider, model, harness, scope, at, writeTokens, ... }`.
    pub fn from_json(input: &Value) -> Self {
        let text = |key: &str| text_of(input.at(key));
        let given = |key: &str| truthy(input.at(key)).then(|| js::string(input.at(key)));
        let or_unknown = |key: &str| if input.at(key).is_null() { "unknown".to_owned() } else { js::string(input.at(key)) };
        Self {
            chat_id: text("chatId"),
            session_id: given("sessionId"),
            run_id: text("runId"),
            provider: or_unknown("provider"),
            model: or_unknown("model"),
            harness: given("harness"),
            scope: input.text("scope").map(str::to_owned),
            at: input.number("at"),
            write_tokens: input.number("writeTokens"),
            write_1h_tokens: input.number("write1hTokens"),
            read_tokens: input.number("readTokens"),
            input_tokens: input.number("inputTokens"),
            tool_set_hash: given("toolSetHash"),
            api: input.text("api").unwrap_or("").to_owned(),
            cache_retention: input.text("cacheRetention").map(str::to_owned),
            ttl_requested: match input.get("ttlRequestedMs") {
                None => TtlAsk::Unset,
                Some(Value::Null) => TtlAsk::Null,
                Some(value) => value.as_f64().map_or(TtlAsk::Unset, TtlAsk::Ms),
            },
            helper: truthy(input.at("agentId")) || truthy(input.at("helper")),
            primary_model: given("primaryModel"),
        }
    }

    /// Where the request goes: a helper, an explicit scope, or a model other than the turn's is auxiliary.
    pub fn scope_of(&self) -> Scope {
        if self.scope.as_deref() == Some("aux") || self.helper {
            Scope::Aux
        } else if self.scope.as_deref() == Some("main") || self.primary_model.as_deref().is_none_or(|primary| is_same_model_family(&self.model, primary)) {
            Scope::Main
        } else {
            Scope::Aux
        }
    }
}

/// What one request does to its prefix's window.
#[derive(Clone, Debug)]
pub struct Computed {
    pub break_row: Option<CacheRow>,
    pub row: CacheRow,
    pub prior_expired: bool,
    pub cold_miss: bool,
    pub ttl_mismatch: bool,
    pub is_first_session_mismatch: bool,
}

impl Computed {
    /// The transition as JSON, as the JavaScript gives it.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("breakRow".into(), self.break_row.as_ref().map_or(Value::Null, CacheRow::to_json));
        out.insert("row".into(), self.row.to_json());
        out.insert("priorExpired".into(), self.prior_expired.into());
        out.insert("coldMiss".into(), self.cold_miss.into());
        out.insert("ttlMismatch".into(), self.ttl_mismatch.into());
        out.insert("isFirstSessionMismatch".into(), self.is_first_session_mismatch.into());
        Value::Object(out)
    }
}

/// Pure transition for one model request against its prefix's previous row (or a newer chat-level break).
/// `scope` is the request's own (see [`CacheRequest::scope_of`]); `now` stands in for a request with no time.
pub fn compute_cache_window_row(input: &CacheRequest, scope: Scope, prev_row: Option<&CacheRow>, has_session_mismatch: bool, now: i64) -> Computed {
    let session_id = input.session_id.clone();
    let harness = input.harness.as_deref().map(|harness| normalize_harness_engine(harness).unwrap_or(harness).to_owned());
    let at = input.at.filter(|at| at.is_finite()).map_or(now, |at| at.floor() as i64);
    let write_tokens = non_neg_int(input.write_tokens);
    let write_1h_tokens = write_tokens.min(non_neg_int(input.write_1h_tokens));
    let read_tokens = non_neg_int(input.read_tokens);
    let input_tokens = non_neg_int(input.input_tokens);
    let tool_hash = input.tool_set_hash.clone();

    // Auxiliary/helper requests (such as a Haiku side-call during an Opus turn) never inherit the main agent's
    // long cache retention assumption unless they explicitly requested a TTL of their own.
    let policy = classify_provider_cache(ProviderCache {
        provider: &input.provider,
        model: &input.model,
        harness: harness.as_deref().unwrap_or(""),
        api: &input.api,
        cache_retention: if scope == Scope::Aux { None } else { input.cache_retention.as_deref() },
        ttl_requested: input.ttl_requested,
    });

    // Detect implicit prefix breaks (new session or tool-set change) on the main prefix only. Model switches are
    // recorded explicitly via `record_break` on real switches, never inferred from multi-model requests inside a turn.
    let mut implicit_break = None;
    let prev_was_request = prev_row.filter(|prev| prev.event_kind != EventKind::Break);
    if let (Scope::Main, Some(prev)) = (scope, prev_was_request)
        && prev.expires_at.is_some_and(|expires| at < expires)
    {
        if prev.session_id.as_deref().is_some_and(|prev| !prev.is_empty()) && session_id.is_some() && prev.session_id != session_id {
            implicit_break = Some("new_session");
        } else if prev.tool_set_hash.is_some() && tool_hash.is_some() && prev.tool_set_hash != tool_hash {
            implicit_break = Some("tool_set_change");
        }
    }
    let break_row = implicit_break.map(|reason| CacheRow {
        chat_id: input.chat_id.clone(),
        session_id: session_id.clone(),
        run_id: format!("{}:break:{reason}", if input.run_id.is_empty() { "req" } else { &input.run_id }),
        provider: input.provider.clone(),
        model: input.model.clone(),
        harness: harness.clone(),
        at: (at - 1).max(0),
        event_kind: EventKind::Break,
        break_reason: Some(reason.to_owned()),
        tool_set_hash: tool_hash.clone(),
        scope: Scope::Main,
        ..CacheRow::default()
    });

    let effective_prev = break_row.as_ref().or(prev_row);
    let prev_active = effective_prev.filter(|prev| prev.event_kind != EventKind::Break);
    let prior_expired = prev_active.is_some_and(|prev| prev.expires_at.is_some_and(|expires| at >= expires));
    let cold_miss = scope == Scope::Main && prior_expired && read_tokens == 0.0;

    let (mut mode, mut est_ttl_ms) = (policy.mode, policy.est_ttl_ms);
    if mode == "unknown" {
        if write_tokens > 0.0 || write_1h_tokens > 0.0 {
            mode = "explicit";
        } else if read_tokens > 0.0 {
            mode = "auto";
            est_ttl_ms = Some(AUTO_CACHE_EST_MS);
        }
    }

    let mut ttl_observed = "unknown";
    let mut expires_at = None;
    let mut estimated = false;
    let mut ttl_mismatch = false;
    let prev_ttl = prev_active.and_then(|prev| prev.ttl_observed.as_deref()).filter(|ttl| matches!(*ttl, "1h" | "5m"));
    if mode == "explicit" {
        if write_1h_tokens > 0.0 {
            ttl_observed = "1h";
            expires_at = Some(at + TTL_1H_MS);
        } else if write_tokens > 0.0 {
            ttl_observed = "5m";
            expires_at = Some(at + TTL_5M_MS);
            if scope == Scope::Main && policy.ttl_requested_ms == Some(TTL_1H_MS) {
                ttl_mismatch = true;
            }
        } else if read_tokens > 0.0 {
            // A cache hit refreshes the timer using the TTL currently in effect for this prefix.
            let inherited = prev_ttl.unwrap_or(if policy.ttl_requested_ms == Some(TTL_1H_MS) { "1h" } else { "5m" });
            ttl_observed = inherited;
            expires_at = Some(at + if inherited == "1h" { TTL_1H_MS } else { TTL_5M_MS });
        } else if prior_expired {
            // A request after TTL expiry with neither a hit nor a new cache write stays expired.
            ttl_observed = prev_ttl.unwrap_or("5m");
        }
    } else if mode == "auto" && (read_tokens > 0.0 || input_tokens + read_tokens + write_tokens >= AUTO_CACHE_MIN_TOKENS) {
        ttl_observed = "auto";
        estimated = true;
        expires_at = Some(at + est_ttl_ms.unwrap_or(AUTO_CACHE_EST_MS));
    }

    let row = CacheRow {
        chat_id: input.chat_id.clone(),
        session_id,
        run_id: input.run_id.clone(),
        provider: input.provider.clone(),
        model: input.model.clone(),
        harness,
        at,
        ttl_requested_ms: policy.ttl_requested_ms,
        ttl_observed: Some(ttl_observed.to_owned()),
        write_tokens: write_tokens as i64,
        write_1h_tokens: write_1h_tokens as i64,
        read_tokens: read_tokens as i64,
        input_tokens: input_tokens as i64,
        expires_at,
        event_kind: EventKind::Request,
        break_reason: None,
        cold_miss,
        ttl_mismatch,
        estimated,
        tool_set_hash: tool_hash,
        scope,
    };
    Computed {
        break_row,
        row,
        prior_expired,
        cold_miss,
        ttl_mismatch,
        is_first_session_mismatch: scope == Scope::Main && ttl_mismatch && !has_session_mismatch,
    }
}

/// A raw `cache_windows` row as the camelCase JSON Link and the CLI return.
pub fn format_cache_row(row: &CacheRow) -> Value {
    let mut out = Map::new();
    out.insert("chatId".into(), row.chat_id.as_str().into());
    out.insert("sessionId".into(), row.session_id.as_deref().map_or(Value::Null, Value::from));
    out.insert("runId".into(), row.run_id.as_str().into());
    out.insert("provider".into(), row.provider.as_str().into());
    out.insert("model".into(), row.model.as_str().into());
    if let Some(harness) = row.harness.as_deref().filter(|harness| !harness.is_empty()) {
        out.insert("harness".into(), normalize_harness_engine(harness).unwrap_or(harness).into());
    }
    out.insert("at".into(), row.at.into());
    out.insert("ttlRequestedMs".into(), row.ttl_requested_ms.map_or(Value::Null, Value::from));
    out.insert("ttlObserved".into(), row.ttl_observed.as_deref().map_or(Value::Null, Value::from));
    out.insert("writeTokens".into(), row.write_tokens.into());
    out.insert("write1hTokens".into(), row.write_1h_tokens.into());
    out.insert("readTokens".into(), row.read_tokens.into());
    out.insert("inputTokens".into(), row.input_tokens.into());
    out.insert("expiresAt".into(), row.expires_at.map_or(Value::Null, Value::from));
    out.insert("eventKind".into(), row.event_kind.as_str().into());
    out.insert("breakReason".into(), row.break_reason.as_deref().map_or(Value::Null, Value::from));
    out.insert("coldMiss".into(), row.cold_miss.into());
    out.insert("ttlMismatch".into(), row.ttl_mismatch.into());
    out.insert("estimated".into(), row.estimated.into());
    out.insert("scope".into(), row.scope.as_str().into());
    Value::Object(out)
}

/// What a state is made with.
#[derive(Clone, Copy, Debug, Default)]
pub struct StateAsk {
    pub now: i64,
    pub cold_misses: i64,
    pub session_mismatch: bool,
}

/// A compact `ChatCacheState` snapshot from a chat's latest row and optional counters.
pub fn state_from_row(row: Option<&CacheRow>, ask: StateAsk) -> Value {
    let StateAsk { now, cold_misses, session_mismatch } = ask;
    let mut out = Map::new();
    let Some(row) = row else {
        out.insert("status".into(), "unknown".into());
        out.insert("ttlObserved".into(), "unknown".into());
        out.insert("expiresAt".into(), Value::Null);
        if cold_misses > 0 {
            out.insert("coldMisses".into(), cold_misses.into());
        }
        return Value::Object(out);
    };
    let mismatch = row.ttl_mismatch || session_mismatch;
    if row.event_kind == EventKind::Break {
        out.insert("status".into(), "broken".into());
        out.insert("provider".into(), row.provider.as_str().into());
        out.insert("model".into(), row.model.as_str().into());
        out.insert("ttlRequestedMs".into(), row.ttl_requested_ms.map_or(Value::Null, Value::from));
        out.insert("ttlObserved".into(), "unknown".into());
        out.insert("expiresAt".into(), Value::Null);
        out.insert("lastAt".into(), row.at.into());
        out.insert("brokenReason".into(), row.break_reason.as_deref().map_or(Value::Null, Value::from));
        out.insert("estimated".into(), false.into());
    } else {
        let ttl_observed = row.ttl_observed.as_deref().filter(|ttl| !ttl.is_empty()).unwrap_or("unknown");
        let estimated = row.estimated || ttl_observed == "auto";
        let expires_at = row.expires_at;
        let status = if ttl_observed == "unknown" && !estimated && expires_at.is_none() {
            "unknown"
        } else if estimated {
            if expires_at.is_some_and(|expires| now >= expires) { "expired" } else { "estimated" }
        } else if expires_at.is_some_and(|expires| now < expires) {
            "warm"
        } else {
            "expired"
        };
        out.insert("status".into(), status.into());
        out.insert("provider".into(), row.provider.as_str().into());
        out.insert("model".into(), row.model.as_str().into());
        out.insert("ttlRequestedMs".into(), row.ttl_requested_ms.map_or(Value::Null, Value::from));
        out.insert("ttlObserved".into(), ttl_observed.into());
        out.insert("expiresAt".into(), expires_at.map_or(Value::Null, Value::from));
        out.insert("lastAt".into(), row.at.into());
        out.insert("brokenReason".into(), Value::Null);
        out.insert("estimated".into(), estimated.into());
    }
    if mismatch {
        out.insert("ttlMismatch".into(), true.into());
    }
    if cold_misses > 0 {
        out.insert("coldMisses".into(), cold_misses.into());
    }
    Value::Object(out)
}

/// A `ChatCacheState` (or raw row) for the `[meter]` line: "cache 52m left" | "cache expired" | "cache broken" | "cache est." | "cache n/a".
pub fn meter_cache_text(state: &Value, now: i64) -> String {
    if !state.is_object() {
        return "cache n/a".into();
    }
    if state.text("status") == Some("broken") {
        return "cache broken".into();
    }
    let ttl_observed = state.text("ttlObserved").unwrap_or("unknown");
    let estimated = truthy(state.at("estimated")) || ttl_observed == "auto" || state.text("status") == Some("estimated");
    let expires_at = state.number("expiresAt");
    if state.text("status") == Some("unknown") || (ttl_observed == "unknown" && !estimated && expires_at.is_none()) {
        return "cache n/a".into();
    }
    let now = now as f64;
    if estimated {
        return if expires_at.is_some_and(|expires| now >= expires) { "cache expired".into() } else { "cache est.".into() };
    }
    let Some(expires) = expires_at.filter(|expires| now < *expires && state.text("status") != Some("expired")) else { return "cache expired".into() };
    let remaining = (expires - now).max(0.0);
    let span = if remaining < 60_000.0 { "<1m".to_owned() } else { format!("{}m", js::number(js::round(remaining / 60_000.0))) };
    format!("cache {span} left")
}
