//! The rows of a report (`usage.mjs`: `blank`, `add`, `measure`, `settle`): a row's totals, how its turns went,
//! and the leading and trailing fields a report adds to it.

use bk_base::{Json, Map, Value, js, json::number};
use bk_state::Run;
use indexmap::IndexMap;

use super::run::{billing_of_run, cache_hit_rate, first_prompt_tokens, outcome_of, run_api_cost, run_cost, tool_schema_tokens, usage_of};
use crate::util::{count, entries, round9};

/// One billing kind of a row.
#[derive(Clone, Debug, Default)]
pub struct BillingTotal {
    pub turns: f64,
    pub api_cost: f64,
    pub api_priced: f64,
    pub cost: f64,
    pub priced: f64,
    pub ai_credits: f64,
}

/// What a row adds up: tokens, spend at the price the turn was billed and at API price, and the cache.
#[derive(Clone, Debug, Default)]
pub struct Total {
    pub turns: f64,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub cost: f64,
    pub ai_credits: f64,
    pub priced: f64,
    pub api_cost: f64,
    pub api_priced: f64,
    pub cache_hit_rate: Option<f64>,
    pub billing: IndexMap<String, BillingTotal>,
    pub fast_turns: f64,
    pub fast_api_cost: f64,
    pub long_context: f64,
    pub long_context_cost: f64,
    pub cache_saved: f64,
    pub unpriced: f64,
    /// What the hit rate counts: only the runs counted the current way.
    measured: Option<[f64; 3]>,
}

impl Total {
    /// Counts a run in.
    pub fn add(&mut self, run: &Run) {
        let usage = usage_of(run);
        self.turns += 1.0;
        self.input += count(usage.at("input"));
        self.output += count(usage.at("output"));
        self.cache_read += count(usage.at("cacheRead"));
        self.cache_write += count(usage.at("cacheWrite"));
        let cost = run_cost(run);
        if let Some(cost) = cost {
            self.cost += cost;
            self.priced += 1.0;
        }
        let credits = usage.number("aiCredits").filter(|_| cost.is_some());
        if let Some(credits) = credits {
            self.ai_credits += credits;
        }
        let api = run_api_cost(run);
        if let Some(api) = api {
            self.api_cost = round9(self.api_cost + api);
            self.api_priced += 1.0;
        }
        // Each billing kind apart: their spends are never added into one. A worker on another provider (a routed
        // subagent or teammate, `usage.workers`) is under its own kind; its list price is in the run's apiCost
        // once, so it is moved, not added again.
        let workers = entries(usage.at("workers"));
        let moved: f64 = workers.iter().map(|(_, worker)| if worker.no("priced") { 0.0 } else { crate::util::or_zero(worker.at("apiCost")) }).sum();
        let kind = self.billing.entry(billing_of_run(run).to_owned()).or_default();
        kind.turns += 1.0;
        if let Some(api) = api {
            kind.api_cost = round9(kind.api_cost + api - moved);
            kind.api_priced += 1.0;
        }
        if let Some(cost) = cost {
            kind.cost += cost;
            kind.priced += 1.0;
        }
        for (name, worker) in &workers {
            let other = self.billing.entry(name.clone()).or_default();
            if !worker.no("priced") {
                other.api_cost = round9(other.api_cost + crate::util::or_zero(worker.at("apiCost")));
                other.api_priced += 1.0;
            }
            if let Some(cost) = worker.number("cost").filter(|_| name == "api" || name == "credits") {
                other.cost += cost;
                other.priced += 1.0;
                self.cost += cost;
            }
        }
        if let Some(credits) = credits {
            self.billing.entry(billing_of_run(run).to_owned()).or_default().ai_credits += credits;
        }
        // Fast mode, long-context tiers and what the cache saved, at API price (`pricing::add_request`).
        if bk_base::json::truthy(usage.at("speed")) {
            self.fast_turns += 1.0;
            if let Some(api) = api {
                self.fast_api_cost = round9(self.fast_api_cost + api);
            }
        }
        if let Some(long) = usage.number("longContext").filter(|long| *long > 0.0) {
            self.long_context += long;
            self.long_context_cost = round9(self.long_context_cost + count(usage.at("longContextCost")));
        }
        if let (Some(_), Some(saved)) = (api, usage.number("cacheSaved")) {
            self.cache_saved = round9(self.cache_saved + saved);
        }
        // A priced turn whose model has no price (a turn from before pricing is "not recorded", not unpriced).
        if usage.no("priced") {
            self.unpriced += 1.0;
        }
        if let Some(written) = usage.number("cacheWrite") {
            let measured = self.measured.get_or_insert([0.0; 3]);
            measured[0] += count(usage.at("input"));
            measured[1] += count(usage.at("cacheRead"));
            measured[2] += written;
            self.cache_hit_rate = cache_hit_rate(measured[0], measured[1], measured[2]);
        }
    }

    fn write(&self, out: &mut Map) {
        let num = |out: &mut Map, key: &str, value: f64| {
            out.insert(key.to_owned(), number(value));
        };
        num(out, "turns", self.turns);
        num(out, "input", self.input);
        num(out, "output", self.output);
        num(out, "cacheRead", self.cache_read);
        num(out, "cacheWrite", self.cache_write);
        num(out, "cost", self.cost);
        num(out, "aiCredits", self.ai_credits);
        num(out, "priced", self.priced);
        num(out, "apiCost", self.api_cost);
        num(out, "apiPriced", self.api_priced);
        out.insert("cacheHitRate".into(), self.cache_hit_rate.map_or(Value::Null, number));
        let mut billing = Map::new();
        for (name, kind) in &self.billing {
            let mut each = Map::new();
            for (key, value) in [
                ("turns", kind.turns),
                ("apiCost", kind.api_cost),
                ("apiPriced", kind.api_priced),
                ("cost", kind.cost),
                ("priced", kind.priced),
                ("aiCredits", kind.ai_credits),
            ] {
                num(&mut each, key, value);
            }
            billing.insert(name.clone(), Value::Object(each));
        }
        out.insert("billing".into(), Value::Object(billing));
        num(out, "fastTurns", self.fast_turns);
        num(out, "fastApiCost", self.fast_api_cost);
        num(out, "longContext", self.long_context);
        num(out, "longContextCost", self.long_context_cost);
        num(out, "cacheSaved", self.cache_saved);
        num(out, "unpriced", self.unpriced);
    }
}

/// How the turns of a row went: their time start to finish and to the first token, their tools, how they ended,
/// and the median prompt and tool-schema size of their first request ("prompt-size-v1"; an estimate), each with
/// its count of turns that recorded it. A row with none has null: unavailable, never 0.
#[derive(Clone, Debug, Default)]
pub struct Performance {
    finished: f64,
    failed: f64,
    stopped: f64,
    interrupted: f64,
    ms: Vec<f64>,
    first: Vec<f64>,
    prompt: Vec<f64>,
    schema: Vec<f64>,
    tools: f64,
    counted: f64,
}

/// The median of a list, rounded; nothing for none.
pub fn median(list: &[f64]) -> Option<f64> {
    if list.is_empty() {
        return None;
    }
    let sorted = sorted(list);
    let mid = sorted.len() >> 1;
    Some(if sorted.len() % 2 == 1 { sorted[mid] } else { js::round((sorted[mid - 1] + sorted[mid]) / 2.0) })
}

pub(crate) fn sorted(list: &[f64]) -> Vec<f64> {
    let mut sorted = list.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted
}

impl Performance {
    fn measure(&mut self, run: &Run) {
        match outcome_of(run) {
            "failed" => self.failed += 1.0,
            "stopped" => self.stopped += 1.0,
            "interrupted" => self.interrupted += 1.0,
            _ => self.finished += 1.0,
        }
        if let Some(finished) = run.finished.filter(|finished| *finished >= run.time) {
            self.ms.push((finished - run.time) as f64);
        }
        if let Some(first) = run.first_token_ms.filter(|first| *first >= 0.0) {
            self.first.push(first);
        }
        self.prompt.extend(first_prompt_tokens(run));
        self.schema.extend(tool_schema_tokens(run));
        if let Some(used) = super::run::extra(run, "usedTools").as_array() {
            self.tools += used.len() as f64;
            self.counted += 1.0;
        }
    }

    fn to_json(&self) -> Value {
        let at = |value: Option<f64>| value.map_or(Value::Null, number);
        let samples = |list: &[f64]| Value::Array(sorted(list).into_iter().map(number).collect());
        let mut out = Map::new();
        out.insert("medianMs".into(), at(median(&self.ms)));
        out.insert("firstTokenMs".into(), at(median(&self.first)));
        out.insert("firstTokenSamples".into(), number(self.first.len() as f64));
        out.insert("firstPromptTokens".into(), at(median(&self.prompt)));
        out.insert("firstPromptSamples".into(), number(self.prompt.len() as f64));
        out.insert("toolSchemaTokens".into(), at(median(&self.schema)));
        out.insert("toolSchemaSamples".into(), number(self.schema.len() as f64));
        out.insert("toolsPerTurn".into(), at((self.counted > 0.0).then_some(self.tools / self.counted)));
        out.insert("finished".into(), number(self.finished));
        out.insert("failed".into(), number(self.failed));
        out.insert("stopped".into(), number(self.stopped));
        out.insert("interrupted".into(), number(self.interrupted));
        // The samples behind the three medians, sorted, so a report merged from several computers takes the
        // median of all their turns, not an average of medians. `usage_report` for a model drops them.
        let mut kept = Map::new();
        kept.insert("firstTokenMs".into(), samples(&self.first));
        kept.insert("firstPromptTokens".into(), samples(&self.prompt));
        kept.insert("toolSchemaTokens".into(), samples(&self.schema));
        out.insert("samples".into(), Value::Object(kept));
        Value::Object(out)
    }
}

/// A row of a report: the fields it starts with, its totals, how its turns went when that is measured, and the
/// fields a report adds after.
#[derive(Clone, Debug, Default)]
pub struct Row {
    pub head: Vec<(&'static str, Value)>,
    pub total: Total,
    pub performance: Option<Performance>,
    pub tail: Map,
}

impl Row {
    pub fn new(head: Vec<(&'static str, Value)>) -> Self {
        Self { head, ..Self::default() }
    }

    /// Counts a run in, and how it went.
    pub fn add(&mut self, run: &Run) {
        self.total.add(run);
    }

    /// Counts how the run went.
    pub fn measure(&mut self, run: &Run) {
        self.performance.get_or_insert_with(Performance::default).measure(run);
    }

    /// A field the row starts with, as text.
    pub fn head_text(&self, key: &str) -> &str {
        self.head.iter().find(|(name, _)| *name == key).and_then(|(_, value)| value.as_str()).unwrap_or("")
    }

    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        for (key, value) in &self.head {
            out.insert((*key).to_owned(), value.clone());
        }
        self.total.write(&mut out);
        if let Some(performance) = &self.performance {
            out.insert("performance".into(), performance.to_json());
        }
        out.extend(self.tail.clone());
        Value::Object(out)
    }

    /// The row with performance that is blank when nothing was measured.
    pub fn with_blank_performance(mut self) -> Self {
        self.performance.get_or_insert_with(Performance::default);
        self
    }
}
