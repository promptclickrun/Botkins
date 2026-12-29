//! What a turn has used so far, step by step: the meter of `onStepUsage` in
//! `providers/botkins/default/index.mjs`, with `priceOf`, `advanceMeterCache` and `meterLine` of
//! `providers/botkins/capabilities/meter.capability.mjs`.
//!
//! A turn holds one [`Meter`], made when the turn starts (it reads the saved price table then, so a
//! step never touches the disk) and fed each model step as it ends. It is one value of the turn: no
//! lock, no queue, nothing shared.

use std::{fs, path::Path, sync::Arc};

use bk_base::{Json, Value, js, json::number};
use bk_models::cache_windows::{CacheRequest, CacheRow, EventKind, StateAsk, TtlAsk, compute_cache_window_row, meter_cache_text, state_from_row};
use bk_models::pricing::{Pricer, RateTable, Request, Speed, speed_of_value};
use serde_json::json;
use sha2::{Digest, Sha256};

/// The harness the rows are made for.
const HARNESS: &str = "botkins";

/// The first of the values that is not null (JavaScript's `a ?? b ?? c`), as text.
fn first_text(values: [&Value; 3]) -> Option<&str> {
    values.into_iter().find(|value| !value.is_null()).and_then(Value::as_str)
}

/// The table a turn prices with: the one saved in `dir` when it holds prices, else the shipped one.
fn table_in(dir: Option<&str>) -> (Arc<RateTable>, u64) {
    if let Some(text) = dir.filter(|dir| !dir.is_empty()).and_then(|dir| fs::read_to_string(Path::new(dir).join("prices.json")).ok())
        && let Ok(document) = serde_json::from_str::<Value>(&text)
        && let table = RateTable::parse(&document)
        && !table.is_empty()
    {
        return (Arc::new(table), version(text.as_bytes()));
    }
    static SHIPPED: std::sync::LazyLock<u64> = std::sync::LazyLock::new(|| version(include_bytes!("../../../../desktop/desktop/pricing/prices.json")));
    (RateTable::shipped().clone(), *SHIPPED)
}

fn version(bytes: &[u8]) -> u64 {
    // Integer is exactly representable by both the host and JSON consumers.
    u64::from_le_bytes(Sha256::digest(bytes)[..8].try_into().unwrap()) >> 12
}

/// The cache row a chat's saved state stands for, which the first step continues from.
fn seeded(seed: &Value, provider: Option<&str>, model: Option<&str>) -> Option<CacheRow> {
    let status = seed.text("status").filter(|status| !status.is_empty() && *status != "unknown")?;
    let text = |key: &str| seed.text(key).map(str::to_owned);
    let whole = |key: &str| seed.number(key).map(|each| each as i64);
    Some(CacheRow {
        event_kind: if status == "broken" { EventKind::Break } else { EventKind::Request },
        break_reason: text("brokenReason"),
        provider: text("provider").or_else(|| provider.map(str::to_owned)).unwrap_or_else(|| "unknown".to_owned()),
        model: text("model").or_else(|| model.map(str::to_owned)).unwrap_or_else(|| "unknown".to_owned()),
        ttl_observed: Some(text("ttlObserved").unwrap_or_else(|| "unknown".to_owned())),
        ttl_requested_ms: whole("ttlRequestedMs"),
        expires_at: whole("expiresAt"),
        estimated: seed.truthy("estimated"),
        ttl_mismatch: seed.truthy("ttlMismatch"),
        ..CacheRow::default()
    })
}

fn rounded(value: f64) -> String {
    js::number(js::round(value))
}

fn k(value: f64) -> String {
    if value >= 1e6 {
        format!("{}M", js::fixed(value / 1e6, if value >= 1e7 { 1 } else { 2 }))
    } else if value >= 1e3 {
        let digits = if value >= 1e5 || (value >= 1e4 && value % 1000.0 == 0.0) { 0 } else { 1 };
        format!("{}k", js::fixed(value / 1e3, digits))
    } else {
        rounded(value)
    }
}

fn usd(value: f64) -> String {
    let amount = if value < 0.01 {
        js::fixed(value, 3)
    } else if value < 100.0 {
        js::fixed(value, 2)
    } else {
        rounded(value)
    };
    format!("${amount}")
}

fn time(ms: f64) -> String {
    let seconds = js::round(ms / 1000.0).max(0.0) as u64;
    if seconds < 60 { format!("{seconds}s") } else { format!("{}m{:02}s", seconds / 60, seconds % 60) }
}

/// A turn's model steps added up, with the prompt cache's window as the last of them left it.
#[derive(Debug, Default)]
pub struct Meter {
    pricer: Pricer,
    price_version: u64,
    last_price: Option<f64>,
    speed: Option<Speed>,
    provider: Option<String>,
    model: Option<String>,
    api: String,
    retention: Option<String>,
    on: bool,
    chat_api: Option<f64>,
    started: u64,
    limit: Option<f64>,
    requests: u64,
    input: f64,
    cache_read: f64,
    cache_write: f64,
    output: f64,
    cost: f64,
    unpriced: bool,
    context: Option<(f64, f64)>,
    previous: Option<CacheRow>,
    cache: Option<Value>,
}

impl Meter {
    /// A turn's meter. `spec` is the `meter` of the turn's message (`speed`, `overrides`, `pricesDir`,
    /// `contextLimit`, `provider`, `cacheRetention`, `cache`, `on`, `chatApi`, `chatPriced`), `model`
    /// the turn's `{ provider, model, source }`, `api` the API of the model's provider, `retention`
    /// the session's cache retention (empty when it has none, then the message's is used) and
    /// `window` the model's context window.
    /// The saved prices are read here, so call it before the turn lock is held.
    pub fn new(spec: &Value, model: &Value, api: &str, retention: &str, window: Option<u64>, started: u64) -> Self {
        let provider = first_text([spec.at("provider"), model.at("provider"), model.at("source")]).map(str::to_owned);
        let name = model.text("model").map(str::to_owned);
        let retention = Some(retention).filter(|each| !each.is_empty()).or_else(|| spec.text("cacheRetention")).map(str::to_owned);
        let (table, mut price_version) = table_in(spec.text("pricesDir"));
        if let Some(overrides) = spec.object("overrides").filter(|v| !v.is_empty()) {
            price_version ^= version(&serde_json::to_vec(overrides).unwrap_or_default());
        }
        Self {
            price_version,
            pricer: Pricer::new(table, spec.at("overrides"), None),
            speed: Some(spec.at("speed")).filter(|speed| bk_base::json::truthy(speed)).and_then(speed_of_value),
            previous: seeded(spec.at("cache"), provider.as_deref(), name.as_deref()),
            provider,
            model: name,
            api: api.to_owned(),
            retention,
            on: spec.truthy("on"),
            chat_api: (spec.at("chatPriced").as_bool() != Some(false)).then(|| spec.number("chatApi").unwrap_or(0.0)),
            started,
            limit: spec.number("contextLimit").filter(|limit| *limit != 0.0).or(window.filter(|window| *window != 0).map(|window| window as f64)),
            ..Self::default()
        }
    }

    /// A quote for diagnostics only. Never update cache state or count another step.
    pub(crate) fn quote(&self, counts: bk_proto::outcome::Tokens, native: &Value, priority: bool, accepted: bool) -> Option<(f64, u64)> {
        let name = self.model.as_deref()?;
        let usage = crate::usage::native_usage(Some(native), name);
        if accepted && usage.resolved_model.is_none() && priority == self.speed.is_some() {
            return self.last_price.map(|cost| (cost, self.price_version));
        }
        let request = Request {
            model: name.into(),
            resolved_model: usage.resolved_model,
            input: counts.fresh as f64,
            output: counts.output as f64,
            cache_read: counts.read as f64,
            cache_write: counts.write as f64,
            cache_write_1h: usage.cache_write_1h.min(counts.write) as f64,
            speed: priority.then_some(self.speed.unwrap_or(Speed::Fast)),
        };
        self.pricer.cost(&request).map(|cost| (cost, self.price_version))
    }

    /// Adds a step that ended: `tokens` as the engine reports them (`input`, `output`, `reasoning`,
    /// `cache.read`, `cache.write`) and the 1-hour part of its cache writes. Gives the chat's cache
    /// state after it, as the JavaScript's `onStepUsage` does.
    pub fn step(&mut self, tokens: &Value, cache_write_1h: u64, now: u64) -> Value {
        let count = |value: &Value| value.as_f64().unwrap_or(0.0);
        let input = count(tokens.at("input"));
        let output = count(tokens.at("output")) + count(tokens.at("reasoning"));
        let read = count(tokens.at("cache").at("read"));
        let write = count(tokens.at("cache").at("write"));
        let hour = cache_write_1h as f64;
        self.requests += 1;
        self.input += input;
        self.cache_read += read;
        self.cache_write += write;
        self.output += output;
        let request = Request {
            model: self.model.clone().unwrap_or_default(),
            input,
            output,
            cache_read: read,
            cache_write: write,
            cache_write_1h: hour,
            speed: self.speed,
            ..Request::default()
        };
        self.last_price = self.pricer.cost(&request);
        match self.last_price {
            Some(cost) => self.cost += cost,
            None => self.unpriced = true,
        }
        if let Some(limit) = self.limit {
            self.context = Some((input + read + write + output, limit));
        }
        let provider = self.provider.clone().unwrap_or_else(|| "unknown".to_owned());
        let asked = CacheRequest {
            chat_id: "meter".to_owned(),
            run_id: format!("step-{}", self.requests),
            provider,
            model: self.model.clone().unwrap_or_else(|| "unknown".to_owned()),
            harness: Some(HARNESS.to_owned()),
            at: Some(now as f64),
            api: self.api.clone(),
            cache_retention: self.retention.clone(),
            ttl_requested: TtlAsk::Unset,
            input_tokens: Some(input),
            read_tokens: Some(read),
            write_tokens: Some(write),
            write_1h_tokens: Some(hour),
            ..CacheRequest::default()
        };
        let row = compute_cache_window_row(&asked, asked.scope_of(), self.previous.as_ref(), false, now as i64).row;
        let state = state_from_row(Some(&row), StateAsk { now: now as i64, ..StateAsk::default() });
        self.previous = Some(row);
        self.cache = Some(state.clone());
        state
    }

    /// The turn so far in the JavaScript's shape (`turn.meter`), for the `[meter]` line.
    pub fn turn(&self) -> Value {
        let mut turn = json!({
            "requests": self.requests,
            "input": number(self.input),
            "cacheRead": number(self.cache_read),
            "cacheWrite": number(self.cache_write),
            "output": number(self.output),
            "apiCost": number(self.cost),
            "priced": !self.unpriced,
            "startedAt": self.started,
        });
        if let Some((current, limit)) = self.context {
            turn["context"] = json!({ "current": number(current), "limit": number(limit) });
        }
        if let Some(cache) = &self.cache {
            turn["cache"] = cache.clone();
        }
        turn
    }

    /// The model-facing `[meter]` line at `now` (milliseconds), if enabled and at least one step ended.
    pub fn line(&self, now: u64) -> Option<String> {
        if !self.on || self.requests == 0 {
            return None;
        }

        let turn = self.turn();
        let count = |key| js::to_number(turn.at(key));
        let mut parts = Vec::with_capacity(8);
        let context = turn.at("context");
        if let Some(limit) = context.number("limit").filter(|limit| *limit > 0.0) {
            let current = js::to_number(context.at("current"));
            parts.push(format!("context {}/{} ({}%)", k(current), k(limit), rounded((current / limit) * 100.0)));
        }
        if let Some(cache) = turn.get("cache") {
            parts.push(meter_cache_text(cache, now as i64));
        }
        let requests = count("requests");
        let noun = if requests == 1.0 { "request" } else { "requests" };
        parts.push(format!("turn {} {noun}", js::number(requests)));
        let read = count("cacheRead");
        let input = count("input") + read + count("cacheWrite");
        let mut input_text = format!("{} in", k(input));
        if input > 0.0 {
            input_text.push_str(&format!(" ({}% cached)", rounded((read / input) * 100.0)));
        }
        parts.push(input_text);
        parts.push(format!("{} out", k(count("output"))));
        if turn.at("priced").as_bool() == Some(false) {
            parts.push("– API".to_owned());
        } else {
            let cost = count("apiCost");
            parts.push(format!("{} API", usd(cost)));
            if let Some(chat) = self.chat_api {
                parts.push(format!("chat {}", usd(chat + cost)));
            }
        }
        parts.push(time(now as f64 - count("startedAt")));
        Some(format!("[meter] {}", parts.join(" · ")))
    }
}
