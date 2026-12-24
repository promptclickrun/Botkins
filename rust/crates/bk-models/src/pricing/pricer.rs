//! What a request would cost at list price (`pricing/index.mjs`: `overrideRate` to `Pricer`).
//!
//! The price is the provider's public one ("API price"), whatever paid for it. Every harness and
//! backend sends its usage through here.
//!
//!   speed rates      fast = the `_priority` fields, else base x provider_specific_entry.fast;
//!                    ultrafast = the `_ultrafast` fields.
//!   context tiers    a request whose prompt exceeds a tier's threshold bills every token at that
//!                    tier. Tiers are per request: a turn's summed tokens must never pick a tier.
//!   cache writes     5-minute writes at the cache write rate, 1-hour writes at the 1-hour rate.
//!
//! A model the table doesn't know is unpriced: its cost is nothing, never 0.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, RwLock},
};

use bk_base::{Json, Value, js};

use super::table::{AMBIGUOUS, PER_MILLION, Rate, RateTable, Speed, Speeds, TokenRates};
use crate::{
    model_ids::{bare, resolve_alias},
    util::{entries, finite, js_object, normal, round9, text_of},
};

/// Rates from a person's override, per 1M tokens: `{ input, output, cacheRead?, cacheWrite? }`.
pub fn override_rate(prices: &Value) -> Option<Rate> {
    let input = finite(prices.at("input"))?;
    let output = finite(prices.at("output"))?;
    if input < 0.0 || output < 0.0 {
        return None;
    }
    let cache_write = finite(prices.at("cacheWrite")).unwrap_or(input) / PER_MILLION;
    let standard = TokenRates {
        input: input / PER_MILLION,
        output: output / PER_MILLION,
        cache_read: finite(prices.at("cacheRead")).unwrap_or(input) / PER_MILLION,
        cache_write,
        cache_write_1h: cache_write,
    };
    Some(Rate { speeds: Speeds { standard, fast: None, ultrafast: None }, tiers: Vec::new() })
}

/// Claude Code's own short names, for when no resolved model was reported: today's model for each
/// family. Only used when the table says what that family's "-latest" alias is.
fn family_latest(name: &str) -> Option<&'static str> {
    Some(match name {
        "opus" => "claude-opus-latest",
        "sonnet" => "claude-sonnet-latest",
        "haiku" => "claude-haiku-latest",
        "fable" => "claude-fable-latest",
        _ => return None,
    })
}

/// The table's key for a recorded model id, or nothing when it can't be priced. Drops a bracketed
/// variant (Claude's `[1m]`), a provider prefix the table doesn't know, a dated or `-fast` suffix
/// where the table has the base, and turns dots between digits into dashes for Anthropic's ids.
/// A bare family name (`opus`) resolves only through `resolved` (Claude Code's resolvedModel) or
/// the table's `-latest` alias.
pub fn price_key(table: &RateTable, model: &str, resolved: Option<&str>) -> Option<String> {
    if let Some(resolved) = resolved.filter(|resolved| !resolved.is_empty())
        && let Some(key) = price_key(table, resolved, None)
    {
        return Some(key);
    }
    let mut key = normal(model);
    if let Some(bracket) = key.find('[') {
        key.truncate(bracket);
    }
    if key.is_empty() {
        return None;
    }
    if table.has(&key) {
        return Some(key);
    }
    let name = bare(&key);
    if AMBIGUOUS.contains(&name.as_str()) {
        // What the provider's catalog said the alias stands for today, else the table's own.
        if let Some(known) = resolve_alias(&name, None).filter(|known| table.has(known)) {
            return Some(known);
        }
        return family_latest(&name).filter(|latest| table.has(latest)).map(str::to_owned);
    }
    let tries = [name.clone(), dotted(&name), name.strip_suffix("-fast").unwrap_or(&name).to_owned(), strip_stamp(&name, 8), strip_dated(&name)];
    tries.into_iter().find(|each| !each.is_empty() && table.has(each))
}

/// `name.replace(/(\d)\.(\d)/g, "$1-$2")`.
fn dotted(name: &str) -> String {
    let bytes: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at].is_ascii_digit() && bytes.get(at + 1) == Some(&'.') && bytes.get(at + 2).is_some_and(char::is_ascii_digit) {
            out.push(bytes[at]);
            out.push('-');
            out.push(bytes[at + 2]);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    out
}

/// `name.replace(/-\d{8}$/, "")` (`digits` is 8).
fn strip_stamp(name: &str, digits: usize) -> String {
    match name.len().checked_sub(digits + 1).and_then(|at| name.get(at..)) {
        Some(tail) if tail.starts_with('-') && tail[1..].bytes().all(|byte| byte.is_ascii_digit()) => name[..name.len() - digits - 1].to_owned(),
        _ => name.to_owned(),
    }
}

/// `name.replace(/-\d{4}-\d{2}-\d{2}$/, "")`.
fn strip_dated(name: &str) -> String {
    match name.len().checked_sub(11).and_then(|at| name.get(at..)) {
        Some(tail)
            if tail.len() == 11 && tail.bytes().enumerate().all(|(at, byte)| if matches!(at, 0 | 5 | 8) { byte == b'-' } else { byte.is_ascii_digit() }) =>
        {
            name[..name.len() - 11].to_owned()
        }
        _ => name.to_owned(),
    }
}

/// The speed a request ran at: "fast", "ultrafast" or nothing for standard.
pub fn speed_of(value: &str) -> Option<Speed> {
    match normal(value).as_str() {
        "ultrafast" => Some(Speed::Ultrafast),
        "fast" | "priority" => Some(Speed::Fast),
        _ => None,
    }
}

/// [`speed_of`] for a JSON value, which JavaScript turns into text first.
pub fn speed_of_value(value: &Value) -> Option<Speed> {
    speed_of(&text_of(value))
}

/// One request's tokens, and what it ran on.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Request {
    pub model: String,
    pub resolved_model: Option<String>,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    /// The part of `cache_write` written for an hour.
    pub cache_write_1h: f64,
    pub speed: Option<Speed>,
}

impl Request {
    /// The tokens of the prompt: what was sent, read from the cache and written to it.
    fn prompt(&self) -> f64 {
        self.input + self.cache_read + self.cache_write
    }
}

/// The rates one request bills at: its context tier (by its own prompt), then its speed.
pub fn rates_for(rate: &Rate, speed: Option<Speed>, prompt: f64) -> &TokenRates {
    let tier = rate.tiers.iter().find(|each| prompt > each.threshold).map(|tier| &tier.speeds);
    let Some(speed) = speed else { return &tier.unwrap_or(&rate.speeds).standard };
    tier.and_then(|tier| tier.at(speed)).or_else(|| rate.speeds.at(speed)).unwrap_or(&tier.unwrap_or(&rate.speeds).standard)
}

/// One request's cost by part, in USD.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cost {
    pub input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
    pub total: f64,
}

/// One request's cost at list price, by part.
pub fn request_cost(rate: &Rate, request: &Request) -> Cost {
    let rates = rates_for(rate, request.speed, request.prompt());
    let write = request.cache_write;
    let hour = request.cache_write_1h.min(write);
    let input = request.input * rates.input;
    let cache_read = request.cache_read * rates.cache_read;
    let cache_write = (write - hour) * rates.cache_write + hour * rates.cache_write_1h;
    let output = request.output * rates.output;
    Cost { input, cache_read, cache_write, output, total: input + cache_read + cache_write + output }
}

/// A request's cost by part, as [`Pricer::parts`] says it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Parts {
    pub input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
    pub total: f64,
    /// What its cached tokens would have cost more as plain input.
    pub saved: f64,
    /// The context tier's threshold when its prompt went over one.
    pub tier: Option<f64>,
}

/// Where a pricer's table came from.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    /// "shipped" or "litellm".
    pub kind: &'static str,
    pub fetched_at: Option<i64>,
}

impl Source {
    pub fn shipped() -> Self {
        Self { kind: "shipped", fetched_at: None }
    }
}

/// A rate found for a model.
#[derive(Clone, Debug)]
pub struct Found {
    /// The table key, or the model's own name for an override.
    pub key: String,
    pub rate: Arc<Rate>,
    pub is_override: bool,
}

/// A pricer over a rate table and the person's overrides (`settings.pricing.overrides`, keyed by
/// the model id as recorded, per 1M tokens).
#[derive(Debug)]
pub struct Pricer {
    pub table: Arc<RateTable>,
    pub source: Option<Source>,
    overrides: HashMap<String, Arc<Rate>>,
    /// The key found for a model, kept as the JavaScript does: also when it was none, and not
    /// asked again if a provider reports what an alias stands for later.
    keys: Mutex<HashMap<String, Option<String>>>,
}

impl Pricer {
    pub fn new(table: Arc<RateTable>, overrides: &Value, source: Option<Source>) -> Self {
        let mut held = HashMap::new();
        for (model, prices) in entries(overrides) {
            if let Some(rate) = override_rate(prices) {
                held.insert(normal(&model), Arc::new(rate));
            }
        }
        Self { table, source, overrides: held, keys: Mutex::new(HashMap::new()) }
    }

    /// The rate and the key it was found under, or nothing for an unpriced model.
    pub fn lookup(&self, model: &str, resolved: Option<&str>) -> Option<Found> {
        let named = resolved.unwrap_or_default();
        let own = self.overrides.get(&normal(named)).or_else(|| self.overrides.get(&normal(model)));
        if let Some(rate) = own {
            let key = if named.is_empty() { normal(model) } else { normal(named) };
            return Some(Found { key, rate: rate.clone(), is_override: true });
        }
        let memo = format!("{model}\n{named}");
        let key = self.keys.lock().unwrap_or_else(PoisonError::into_inner).entry(memo).or_insert_with(|| price_key(&self.table, model, resolved)).clone()?;
        let rate = self.table.get(&key)?.clone();
        Some(Found { key, rate, is_override: false })
    }

    /// One request priced: its cost in USD, or nothing when its model has no price.
    pub fn cost(&self, request: &Request) -> Option<f64> {
        let found = self.lookup(&request.model, request.resolved_model.as_deref())?;
        Some(round9(request_cost(&found.rate, request).total))
    }

    /// One request's cost by part, or nothing when unpriced.
    pub fn parts(&self, request: &Request) -> Option<Parts> {
        let found = self.lookup(&request.model, request.resolved_model.as_deref())?;
        let prompt = request.prompt();
        let cost = request_cost(&found.rate, request);
        let rates = rates_for(&found.rate, request.speed, prompt);
        let saved = (request.cache_read * (rates.input - rates.cache_read)).max(0.0);
        let tier = found.rate.tiers.iter().find(|each| prompt > each.threshold).map(|tier| tier.threshold);
        Some(Parts {
            input: round9(cost.input),
            cache_read: round9(cost.cache_read),
            cache_write: round9(cost.cache_write),
            output: round9(cost.output),
            total: round9(cost.total),
            saved: round9(saved),
            tier,
        })
    }
}

impl Default for Pricer {
    /// A pricer of the shipped table.
    fn default() -> Self {
        Self::new(RateTable::shipped().clone(), &Value::Null, Some(Source::shipped()))
    }
}

static CURRENT: RwLock<Option<Arc<Pricer>>> = RwLock::new(None);

/// The pricer every path uses: the shipped snapshot until a refresh sets a fresher one.
pub fn pricer() -> Arc<Pricer> {
    if let Some(current) = CURRENT.read().unwrap_or_else(PoisonError::into_inner).as_ref() {
        return current.clone();
    }
    CURRENT.write().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(|| Arc::new(Pricer::default())).clone()
}

/// Replaces the pricer (a refreshed table or changed overrides).
pub fn set_pricer(next: Arc<Pricer>) {
    *CURRENT.write().unwrap_or_else(PoisonError::into_inner) = Some(next);
}

/// A rate as people read it: USD per 1M tokens, rounded to six decimals.
fn per_million(rate: f64) -> Value {
    bk_base::json::number(js::round(rate * PER_MILLION * 1e6) / 1e6)
}

fn view(rates: &TokenRates) -> bk_base::Map {
    let mut out = bk_base::Map::new();
    out.insert("input".into(), per_million(rates.input));
    out.insert("output".into(), per_million(rates.output));
    out.insert("cacheRead".into(), per_million(rates.cache_read));
    out.insert("cacheWrite".into(), per_million(rates.cache_write));
    out.insert("cacheWrite1h".into(), per_million(rates.cache_write_1h));
    out
}

/// A rate as people read it, with its fast and long-context forms when listed.
fn rates_view(rate: &Rate) -> bk_base::Map {
    let mut out = view(&rate.speeds.standard);
    if let Some(fast) = &rate.speeds.fast {
        out.insert("fast".into(), Value::Object(view(fast)));
    }
    if let Some(ultrafast) = &rate.speeds.ultrafast {
        out.insert("ultrafast".into(), Value::Object(view(ultrafast)));
    }
    if !rate.tiers.is_empty() {
        let tiers = rate
            .tiers
            .iter()
            .map(|tier| {
                let mut each = bk_base::Map::new();
                each.insert("above".into(), bk_base::json::number(tier.threshold));
                each.extend(view(&tier.speeds.standard));
                Value::Object(each)
            })
            .collect();
        out.insert("tiers".into(), Value::Array(tiers));
    }
    out
}

/// The Prices view (Usage, Prices; `botkins usage prices`): where the prices come from and when,
/// the person's overrides, and with `model` the price that model is billed at (null when unpriced).
pub fn price_info(model: Option<&str>, price: &Pricer, overrides: &Value) -> Value {
    let source = price.source.clone().unwrap_or_else(Source::shipped);
    let mut shown = bk_base::Map::new();
    shown.insert("kind".into(), source.kind.into());
    shown.insert("name".into(), if source.kind == "litellm" { "LiteLLM, refreshed daily" } else { "LiteLLM, shipped with Botkins" }.into());
    if let Some(at) = source.fetched_at.filter(|at| *at != 0) {
        shown.insert("fetchedAt".into(), at.into());
    }
    let mut listed: Vec<bk_base::Map> = entries(overrides)
        .into_iter()
        .map(|(id, prices)| {
            // `{ model: id, ...prices }`: a text spreads into its letters, a list into its items.
            let mut each = vec![("model".to_owned(), Value::from(id))];
            match prices {
                Value::Object(fields) => each.extend(fields.iter().map(|(key, value)| (key.clone(), value.clone()))),
                Value::Array(items) => each.extend(items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone()))),
                Value::String(text) => each.extend(text.chars().enumerate().map(|(at, letter)| (at.to_string(), Value::from(letter.to_string())))),
                _ => {}
            }
            js_object(each)
        })
        .collect();
    listed.sort_by(|a, b| crate::util::locale_compare(a.text("model").unwrap_or_default(), b.text("model").unwrap_or_default()));
    let mut out = bk_base::Map::new();
    out.insert("source".into(), Value::Object(shown));
    out.insert("models".into(), price.table.len().into());
    out.insert("overrides".into(), Value::Array(listed.into_iter().map(Value::Object).collect()));
    let Some(model) = model.filter(|model| !model.is_empty()) else { return Value::Object(out) };
    out.insert("model".into(), model.into());
    let priced = price.lookup(model, None).map(|found| {
        let mut each = bk_base::Map::new();
        each.insert("key".into(), found.key.into());
        each.insert("override".into(), found.is_override.into());
        each.extend(rates_view(&found.rate));
        Value::Object(each)
    });
    out.insert("price".into(), priced.unwrap_or(Value::Null));
    Value::Object(out)
}
