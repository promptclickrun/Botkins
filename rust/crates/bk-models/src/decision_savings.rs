//! What decision-model calls cost, and what they saved ("decision-savings-v1"); follows
//! `decision-savings.mjs`.
//!
//! A decision model answers in one forward pass and writes no text. When its answer lets Botkins skip a
//! frontier-model turn, that turn's tokens and API price are saved, less the decision call's own. Every
//! call is kept in `state.decisionCalls` (newest last), as the JSON the window and the phone read. A saving
//! is an estimate, never a charge, and is clamped at 0 (a router's own estimate may be negative).

use bk_base::{Json, JsonMut, Map, Value, js, json::number, json::truthy};
use bk_state::{Run, State};

use crate::{
    pricing::{Billing, BillingFacts, Pricer, Request, billing_of},
    util::{count, or_zero, round9},
};

pub const DECISION_SAVINGS: &str = "decision-savings-v1";
/// The decision calls kept: the newest this many, and none older than [`MAX_AGE_DAYS`].
pub const MAX_CALLS: usize = 5000;
pub const MAX_AGE_DAYS: i64 = 120;
/// What a call was for.
pub const DECISION_KINDS: [&str; 6] = ["route", "wake", "workflow", "router", "test", "computer"];
/// A conservative turn of a model with no observed turns yet: a small prompt and a short reply, under what a real
/// Coordinator triage or agent turn reads. Documented so the estimate can be checked.
pub const BASELINE_INPUT: f64 = 6000.0;
pub const BASELINE_OUTPUT: f64 = 300.0;
/// The observed turns a baseline reads: at most this many, from the last [`LOOKBACK_DAYS`].
const SAMPLE: usize = 40;
const LOOKBACK_DAYS: i64 = 30;
const DAY: i64 = 86_400_000;

/// Where a call happened: the Project Coordinator (route, wake, test), a Workflow, Botkins Router or the computer.
pub fn surface_of(kind: &str) -> &'static str {
    match kind {
        "computer" => "computer",
        "workflow" => "workflow",
        "router" => "router",
        _ => "coordinator",
    }
}

fn median(list: &[f64]) -> Option<f64> {
    if list.is_empty() {
        return None;
    }
    let mut sorted = list.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() >> 1;
    Some(if sorted.len() % 2 == 1 { sorted[mid] } else { (sorted[mid - 1] + sorted[mid]) / 2.0 })
}

/// All the tokens a turn moved: input, cache read and written, and output.
pub fn turn_tokens(usage: &Map) -> f64 {
    ["input", "cacheRead", "cacheWrite", "output"].iter().map(|key| count(usage.at(key))).sum()
}

/// A decision call's own price at API list price: the pricing engine's for its model, else what the provider
/// reported (OpenRouter's `usage.cost`), else none. Never $0 for an unknown price.
pub fn decision_api_cost(model: &str, input: f64, output: f64, reported: Option<f64>, price: &Pricer) -> Option<f64> {
    let request = Request { model: model.to_owned(), input, output, ..Request::default() };
    price.cost(&request).or_else(|| reported.filter(|reported| *reported >= 0.0).map(round9))
}

/// A turn a decision avoided, estimated.
#[derive(Clone, Debug, PartialEq)]
pub struct Avoided {
    pub tokens: f64,
    pub api_cost: Option<f64>,
    /// "observed", "baseline" or "router".
    pub basis: &'static str,
    pub samples: usize,
    /// None is JavaScript's `null` of a model nobody named; "" is a model named with no letters.
    pub model: Option<String>,
    pub provider: Option<String>,
}

/// What `avoided_turn` is asked: `matches` picks the runs of the same kind (the coordinator's triage turns, its
/// wakes, one workflow step's turns), `model` is the model that turn would run on, for the baseline.
pub struct AvoidedAsk<'a> {
    pub matches: &'a dyn Fn(&Run) -> bool,
    pub model: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub now: i64,
}

/// The turn a decision avoided, estimated from the workspace's own runs (newest last, as the caller holds them).
pub fn avoided_turn(runs: &[Run], ask: &AvoidedAsk, price: &Pricer) -> Avoided {
    let since = ask.now - LOOKBACK_DAYS * DAY;
    let mut seen: Vec<(&Run, &Map)> = Vec::new();
    for run in runs.iter().rev() {
        if seen.len() >= SAMPLE {
            break;
        }
        let Some(usage) = &run.usage else { continue };
        if run.status == "Working" || run.time < since || !(ask.matches)(run) {
            continue;
        }
        seen.push((run, usage));
    }
    if let Some((first, usage)) = seen.first() {
        let priced: Vec<f64> = seen
            .iter()
            .filter(|(_, usage)| usage.number("apiCost").is_some() && !usage.no("priced"))
            .filter_map(|(_, usage)| usage.number("apiCost"))
            .collect();
        let tokens: Vec<f64> = seen.iter().map(|(_, usage)| turn_tokens(usage)).collect();
        let model = usage
            .filled("model")
            .or_else(|| first.model.as_ref().and_then(|model| model.filled("model")))
            .or(ask.model.filter(|model| !model.is_empty()))
            .map(str::to_owned);
        return Avoided {
            tokens: js::round(median(&tokens).unwrap_or(0.0)),
            api_cost: median(&priced).map(round9),
            basis: "observed",
            samples: seen.len(),
            model,
            provider: None,
        };
    }
    let api_cost = ask
        .model
        .filter(|model| !model.is_empty())
        .and_then(|model| price.cost(&Request { model: model.to_owned(), input: BASELINE_INPUT, output: BASELINE_OUTPUT, ..Request::default() }));
    Avoided {
        tokens: BASELINE_INPUT + BASELINE_OUTPUT,
        api_cost,
        basis: "baseline",
        samples: 0,
        model: ask.model.map(str::to_owned),
        provider: ask.provider.filter(|provider| !provider.is_empty()).map(str::to_owned),
    }
}

/// What a call saved against the turn it avoided.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Saving {
    pub saved_tokens: f64,
    /// None when the avoided model or the call has no known price.
    pub saved_usd: Option<f64>,
}

/// What a call saved against the turn it avoided, clamped at 0.
pub fn saving_of(call: &Map, avoided: Option<&Avoided>) -> Saving {
    let Some(avoided) = avoided else { return Saving { saved_tokens: 0.0, saved_usd: Some(0.0) } };
    let spent = or_zero(call.at("input")) + or_zero(call.at("output"));
    let saved_tokens = js::round(avoided.tokens - spent).max(0.0);
    let saved_usd = match (avoided.api_cost, call.number("apiCost")) {
        (Some(avoided), Some(spent)) => Some(round9(avoided - spent).max(0.0)),
        _ => None,
    };
    Saving { saved_tokens, saved_usd }
}

/// A string cut to `n` UTF-16 units, or nothing for what isn't a string.
fn clip(value: &Value, n: usize) -> Option<Value> {
    value.as_str().map(|text| Value::from(js::head(text, n)))
}

/// A field of the entry that counts as true, cut to `n` units.
fn kept(call: &mut Map, key: &str, value: &Value, n: usize) {
    if truthy(value)
        && let Some(text) = clip(value, n)
    {
        call.put(key, text);
    }
}

fn avoided_object(avoided: &Avoided) -> Map {
    let mut out = Map::new();
    out.put("tokens", number(avoided.tokens));
    out.put("apiCost", avoided.api_cost.map_or(Value::Null, number));
    out.put("basis", avoided.basis);
    out.put("samples", avoided.samples as u64);
    if let Some(model) = avoided.model.as_deref().filter(|model| !model.is_empty()) {
        out.put("model", js::head(model, 128));
    }
    out
}

/// The router's own estimate for a turn it routed, already net of its calls (`router.mjs routerSaving`).
pub type RouterSaving = Value;

/// What `decision_call` is given besides the entry.
pub struct CallOptions<'a> {
    pub avoided: Option<&'a Avoided>,
    pub saving: Option<&'a RouterSaving>,
    pub now: i64,
    pub price: &'a Pricer,
}

/// One decision call as kept: its spend, and its saving when `avoided` is the turn it let Botkins skip. `entry` is
/// `{ provider, model, kind, input, output?, cost? (provider-reported USD), latencyMs, projectId?, workflowId?,
/// nodeId?, botId? }`. Gives the record, not yet stored.
pub fn decision_call(entry: &Value, options: &CallOptions) -> Map {
    let kind = entry.text("kind").filter(|kind| DECISION_KINDS.contains(kind)).unwrap_or("test");
    let input = js::round(count(entry.at("input"))).max(0.0);
    let output = js::round(count(entry.at("output"))).max(0.0);
    let has_model = truthy(entry.at("model"));
    let reported = entry.number("cost");
    let api_cost = decision_api_cost(entry.text("model").unwrap_or(""), input, output, reported, options.price);
    // No decision call (a routed turn that kept its plan or failed open): no billing kind, no spend.
    // Anything JavaScript counts as a provider is one, even when it isn't a name.
    let provider = entry.truthy("provider").then(|| js::string(entry.at("provider")));
    let billing = has_model.then(|| billing_of(BillingFacts { provider: provider.as_deref(), ..BillingFacts::default() }));
    let mut call = Map::new();
    call.put("id", format!("dc_{}", &bk_base::uuid()[..12]));
    call.put("at", options.now);
    call.put("kind", kind);
    call.put("surface", surface_of(kind));
    if let Some(provider) = clip(entry.at("provider"), 40) {
        call.put("provider", provider);
    }
    if let Some(model) = clip(entry.at("model"), 128) {
        call.put("model", model);
    }
    call.put("input", number(input));
    call.put("output", number(output));
    if let Some(latency) = entry.number("latencyMs") {
        call.put("durationMs", number(js::round(latency).max(0.0)));
    }
    if let Some(billing) = billing {
        call.put("billing", billing.as_str());
    }
    call.put("apiCost", if has_model { api_cost.map_or(Value::Null, number) } else { Value::from(0) });
    call.put("priced", if has_model { api_cost.is_some() } else { true });
    // What the provider really charged, for an API key (a plan or a local model charges nothing per call).
    if let (Some(Billing::Api), Some(cost)) = (billing, reported) {
        call.put("cost", number(round9(cost)));
    }
    for key in ["projectId", "workflowId", "nodeId", "botId"] {
        kept(&mut call, key, entry.at(key), 80);
    }
    if let Some(avoided) = options.avoided {
        let Saving { saved_tokens, saved_usd } = saving_of(&call, Some(avoided));
        call.put("avoided", Value::Object(avoided_object(avoided)));
        call.put("savedTokens", number(saved_tokens));
        call.put("savedUsd", saved_usd.map_or(Value::Null, number));
    } else if let Some(saving) = options.saving.filter(|saving| truthy(saving)) {
        // `routedTokens` (tokens served by a cheaper model) is tracked apart from `savedTokens` (avoided turns).
        let routed = unsigned_tokens(saving.at("routedTokens"));
        let avoided_tokens = unsigned_tokens(saving.at("savedTokens"));
        let mut avoided = Map::new();
        avoided.put("tokens", number(avoided_tokens));
        avoided.put("routedTokens", number(routed));
        avoided.put("apiCost", Value::Null);
        avoided.put("basis", "router");
        avoided.put("samples", 0);
        kept(&mut avoided, "model", saving.at("model"), 128);
        kept(&mut avoided, "pattern", saving.at("pattern"), 12);
        call.put("avoided", Value::Object(avoided));
        call.put("routedTokens", number(routed));
        call.put("savedTokens", number(avoided_tokens));
        // A router estimate can be negative: its judges, reviewers and revisions may cost more than they save.
        call.put("savedUsd", saving.number("savedUsd").map_or(Value::Null, |usd| number(round9(usd))));
        kept(&mut call, "job", saving.at("job"), 80);
        for key in ["keptPlan", "keptOnTimeout", "healthSkipped", "healthFallbacks"] {
            let n = js::round(count(saving.at(key))).max(0.0);
            if n != 0.0 {
                call.put(key, number(n.min(99.0)));
            }
        }
    }
    call
}

/// `Math.max(0, Math.round(value || 0))`: a text that is no number stays one that isn't, as it does in JavaScript.
fn unsigned_tokens(value: &Value) -> f64 {
    let tokens = if truthy(value) { js::round(js::to_number(value)) } else { 0.0 };
    if tokens.is_nan() { tokens } else { tokens.max(0.0) }
}

fn calls_of(state: &mut State) -> &mut Vec<Value> {
    let held = state.key_mut("decisionCalls");
    if !held.is_array() {
        *held = Value::Array(Vec::new());
    }
    held.as_array_mut().expect("made just above")
}

/// Keeps a call in `state.decisionCalls`, dropping the oldest past the limits. Gives the call.
pub fn store_decision_call(state: &mut State, call: Map, now: i64) -> Value {
    let call = Value::Object(call);
    let list = calls_of(state);
    list.push(call.clone());
    let oldest = (now - MAX_AGE_DAYS * DAY) as f64;
    let mut drop = list.len().saturating_sub(MAX_CALLS);
    while drop < list.len() && !list[drop].number("at").is_some_and(|at| at >= oldest) {
        drop += 1;
    }
    list.drain(..drop);
    call
}

/// Attaches the avoided turn to a call kept earlier: a routing call learns only after it answered whether a
/// specialist took the turn. Gives the call, or nothing when it is gone.
pub fn mark_avoided(state: &mut State, call_id: &str, avoided: &Avoided) -> Option<Value> {
    if !state.key("decisionCalls").is_array() {
        return None;
    }
    let call = calls_of(state).iter_mut().find(|call| call.text("id") == Some(call_id))?;
    if truthy(call.at("avoided")) {
        return Some(call.clone());
    }
    let Saving { saved_tokens, saved_usd } = saving_of(call.as_object()?, Some(avoided));
    let fields = call.fields();
    fields.put("avoided", Value::Object(avoided_object(avoided)));
    fields.put("savedTokens", number(saved_tokens));
    fields.put("savedUsd", saved_usd.map_or(Value::Null, number));
    Some(call.clone())
}

// ── Reports ──────────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Default)]
struct Kind {
    calls: f64,
    api_cost: f64,
    api_priced: f64,
    cost: f64,
    priced: f64,
}

#[derive(Clone, Default)]
struct Side {
    calls: f64,
    routed_turns: f64,
    kept_on_timeout: f64,
    input: f64,
    output: f64,
    api_cost: f64,
    api_priced: f64,
    cost: f64,
    priced: f64,
    avoided: f64,
    routing_saved_tokens: f64,
    routing_routed_tokens: f64,
    routing_saved_usd: f64,
    saved_priced: f64,
    saved_unpriced: f64,
    kept_plan: f64,
    health_skipped: f64,
    health_fallbacks: f64,
    billing: indexmap::IndexMap<String, Kind>,
}

impl Side {
    fn add_call(&mut self, call: &Value) {
        let router = call.text("kind") == Some("router");
        let has_model = truthy(call.at("model"));
        // A routed turn that made no decision call (keep-plan, or one that failed open) is counted, never as a call.
        if router {
            self.routed_turns += 1.0;
        }
        if has_model || !router {
            self.calls += 1.0;
        }
        self.kept_plan += or_zero(call.at("keptPlan"));
        self.kept_on_timeout += or_zero(call.at("keptOnTimeout"));
        self.health_skipped += or_zero(call.at("healthSkipped"));
        self.health_fallbacks += or_zero(call.at("healthFallbacks"));
        self.input += or_zero(call.at("input"));
        self.output += or_zero(call.at("output"));
        let api = call.number("apiCost");
        let cost = call.number("cost");
        if let Some(api) = api {
            self.api_cost = round9(self.api_cost + api);
            self.api_priced += 1.0;
        }
        if let Some(cost) = cost {
            self.cost = round9(self.cost + cost);
            self.priced += 1.0;
        }
        // Each billing kind apart: never added into one spend.
        if !has_model && router {
            return self.add_saving(call);
        }
        let name = call.filled("billing").unwrap_or("unknown");
        let kind = self.billing.entry(name.to_owned()).or_default();
        kind.calls += 1.0;
        if let Some(api) = api {
            kind.api_cost = round9(kind.api_cost + api);
            kind.api_priced += 1.0;
        }
        if let Some(cost) = cost {
            kind.cost = round9(kind.cost + cost);
            kind.priced += 1.0;
        }
        self.add_saving(call);
    }

    fn add_saving(&mut self, call: &Value) {
        let avoided = call.at("avoided");
        if !truthy(avoided) {
            return;
        }
        let router = avoided.text("basis") == Some("router");
        let saved_tokens = or_zero(call.at("savedTokens"));
        // Only count an avoided turn when a turn was actually skipped (not when Botkins Router shifted work to a cheaper model).
        if !router || saved_tokens > 0.0 {
            self.avoided += 1.0;
        }
        self.routing_saved_tokens += saved_tokens.max(0.0);
        let routed = if call.at("routedTokens").is_null() { avoided.at("routedTokens") } else { call.at("routedTokens") };
        self.routing_routed_tokens += or_zero(routed).max(0.0);
        match call.number("savedUsd") {
            Some(usd) => {
                self.routing_saved_usd = round9(self.routing_saved_usd + if router { usd } else { usd.max(0.0) });
                self.saved_priced += 1.0;
            }
            None => self.saved_unpriced += 1.0,
        }
    }

    fn to_json(&self) -> Map {
        let mut out = Map::new();
        for (key, value) in [
            ("calls", self.calls),
            ("routedTurns", self.routed_turns),
            ("keptOnTimeout", self.kept_on_timeout),
            ("input", self.input),
            ("output", self.output),
            ("apiCost", self.api_cost),
            ("apiPriced", self.api_priced),
            ("cost", self.cost),
            ("priced", self.priced),
            ("avoided", self.avoided),
            ("routingSavedTokens", self.routing_saved_tokens),
            ("routingRoutedTokens", self.routing_routed_tokens),
            ("routingSavedUsd", self.routing_saved_usd),
            ("savedPriced", self.saved_priced),
            ("savedUnpriced", self.saved_unpriced),
            ("keptPlan", self.kept_plan),
            ("healthSkipped", self.health_skipped),
            ("healthFallbacks", self.health_fallbacks),
        ] {
            out.put(key, number(value));
        }
        let mut billing = Map::new();
        for (name, kind) in &self.billing {
            let mut each = Map::new();
            for (key, value) in
                [("calls", kind.calls), ("apiCost", kind.api_cost), ("apiPriced", kind.api_priced), ("cost", kind.cost), ("priced", kind.priced)]
            {
                each.put(key, number(value));
            }
            billing.insert(name.clone(), Value::Object(each));
        }
        out.put("billing", Value::Object(billing));
        out
    }
}

/// The decision calls in [from, to), of one billing kind and one avoided bot when asked.
pub fn decision_calls_between<'a>(state: &'a State, from: i64, to: i64, billing: Option<&str>, bot_id: Option<&str>) -> Vec<&'a Value> {
    state
        .key("decisionCalls")
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .filter(|call| {
            call.number("at").is_some_and(|at| at >= from as f64 && at < to as f64)
                && billing.is_none_or(|billing| call.filled("billing").unwrap_or("unknown") == billing)
                && bot_id.is_none_or(|bot| call.text("botId") == Some(bot))
        })
        .collect()
}

/// The Decision routing part of a usage report: totals, the Coordinator and Workflows apart, and each kind. Savings
/// are estimated (`estimated: true`); `routingSavedUsd` counts only the calls whose saving has a price, and
/// `savedUnpriced` says how many avoided turns had none. Nothing when there were no calls.
pub fn decision_summary(calls: &[&Value]) -> Option<Value> {
    if calls.is_empty() {
        return None;
    }
    let mut totals = Side::default();
    let mut surfaces: indexmap::IndexMap<&str, Side> = ["coordinator", "workflow", "router"].into_iter().map(|name| (name, Side::default())).collect();
    let mut kinds: indexmap::IndexMap<String, Side> = indexmap::IndexMap::new();
    for call in calls {
        totals.add_call(call);
        let surface = match call.text("surface") {
            Some("computer") => "computer",
            Some("workflow") => "workflow",
            Some("router") => "router",
            _ => "coordinator",
        };
        surfaces.entry(surface).or_default().add_call(call);
        kinds.entry(crate::util::text_of(call.at("kind"))).or_default().add_call(call);
    }
    let mut out = Map::new();
    out.put("estimated", true);
    out.extend(totals.to_json());
    out.put("bySurface", Value::Object(surfaces.into_iter().map(|(name, side)| (name.to_owned(), Value::Object(side.to_json()))).collect()));
    out.put("byKind", Value::Object(kinds.into_iter().map(|(name, side)| (name, Value::Object(side.to_json()))).collect()));
    Some(Value::Object(out))
}
