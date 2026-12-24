//! What a routed reply shows of its route: the trace, the counters the decision ledger keeps, the
//! label and the estimated saving.
//!
//! Follows router.mjs: `routerTrace`, `routerCounters`, `routerLabel`, `routerSaving`.

use bk_base::{Json, JsonMut, Map, Value, js, json, json::number};
use bk_models::pricing::{Pricer, Request};

fn copy_if_truthy(out: &mut Map, from: &Value, key: &str) {
    if from.truthy(key) {
        out.insert(key.to_owned(), from.at(key).clone());
    }
}

/// The trace a reply shows: pattern, models and efforts, why, and the estimated saving. `r` is the
/// router's record of the turn.
pub fn router_trace(r: &Value) -> Value {
    let mut out = Map::new();
    copy_if_truthy(&mut out, r, "orchestration");
    for key in ["level", "pattern", "parent"] {
        if r.has(key) {
            out.insert(key.to_owned(), r.at(key).clone());
        }
    }
    if !r.list("workers").is_empty() {
        out.put("workers", r.list("workers").iter().take(6).cloned().collect::<Vec<_>>());
    }
    for key in ["reason", "rule", "policyVersion", "limit", "wanted", "job"] {
        copy_if_truthy(&mut out, r, key);
    }
    if r.whole("depth").is_some_and(|depth| depth > 0) {
        out.insert("depth".into(), r.at("depth").clone());
    }
    for key in ["dispatch", "fallback", "boundary", "keptPlan", "kept", "switch"] {
        copy_if_truthy(&mut out, r, key);
    }
    if !r.list("healthSkipped").is_empty() {
        out.insert("healthSkipped".into(), r.at("healthSkipped").clone());
    }
    copy_if_truthy(&mut out, r, "healthFallback");
    if r.truthy("domain") && r.text("domain") != Some("general") {
        out.insert("domain".into(), r.at("domain").clone());
    }
    copy_if_truthy(&mut out, r, "decision");
    if r.at("savedTokens").as_f64().is_some_and(f64::is_finite) {
        out.insert("savedTokens".into(), r.at("savedTokens").clone());
    }
    if r.has("savedUsd") {
        out.insert("savedUsd".into(), r.at("savedUsd").clone());
    }
    Value::Object(out)
}

/// What a routed turn adds to the decision ledger's router counters: `keptPlan` (a short message
/// skipped the decision call), `keptOnTimeout` (the decision call timed out and the previous plan was
/// kept), `healthSkipped` (pool models left out as held or failing lately) and `healthFallbacks` (a
/// root or a workflow moved to Single on a healthy model). Zeros are left out.
pub fn router_counters(r: &Value) -> Value {
    let mut out = Map::new();
    if r.text("keptPlan") == Some("short-follow-up") {
        out.put("keptPlan", 1);
    }
    if r.text("keptPlan") == Some("decision-timeout") {
        out.put("keptOnTimeout", 1);
    }
    if !r.list("healthSkipped").is_empty() {
        out.put("healthSkipped", r.list("healthSkipped").len());
    }
    if r.truthy("healthFallback") {
        out.insert("healthFallbacks".into(), r.at("healthFallback").clone());
    }
    Value::Object(out)
}

fn money(n: f64) -> String {
    format!("${}", js::fixed(n, if n < 0.01 { 4 } else { 2 }))
}

/// A short label for a trace: "Botkins Router balanced · Cascade · Sonnet → Opus · saved ~$0.04 (est.)".
/// `name` gives a model's short name.
pub fn router_label(trace: &Value, name: &dyn Fn(&str) -> String) -> String {
    if !json::truthy(trace) {
        return String::new();
    }
    let level = if trace.at("level").is_null() { String::new() } else { js::string(trace.at("level")) };
    let mut parts = vec![format!("Botkins Router {level}")];
    parts.push(
        match trace.text("pattern") {
            Some("critique") => "Critique",
            Some("cascade") => "Cascade",
            _ => "Single",
        }
        .to_owned(),
    );
    let mut models: Vec<String> = Vec::new();
    for m in std::iter::once(trace.at("parent")).chain(trace.list("workers")) {
        if !json::truthy(m) {
            continue;
        }
        let model = if m.at("model").is_null() { "undefined".to_owned() } else { js::string(m.at("model")) };
        let effort = m.filled("reasoningEffort").map(|effort| format!(" {effort}")).unwrap_or_default();
        let text = format!("{}{effort}", name(&model));
        if !models.contains(&text) {
            models.push(text);
        }
    }
    if !models.is_empty() {
        parts.push(models.join(" → "));
    }
    if trace.truthy("fallback") {
        parts.push(format!("fallback: {}", js::string(trace.at("fallback"))));
    }
    if trace.truthy("limit") {
        parts.push(format!("limit: {}", js::string(trace.at("limit"))));
    }
    if let Some(saved) = trace.at("savedUsd").as_f64().filter(|saved| saved.is_finite()) {
        if saved > 0.0 {
            parts.push(format!("saved ~{} (est.)", money(saved)));
        } else if saved < 0.0 {
            parts.push(format!("~{} more (est.)", money(-saved)));
        }
    }
    parts.join(" · ")
}

fn count(row: &Value, key: &str) -> f64 {
    row.at(key).as_f64().filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(0.0)
}

/// The estimated saving of a routed turn against a frontier baseline: the turn's own requests (rows
/// without `agent`) as if the frontier reference model had served them, less what the turn really
/// cost at list price (its own requests and every worker's), less the decision calls. An estimate:
/// it can be negative. `requests` are the run's usage rows.
///
/// Gives `{ routedTokens, savedTokens, savedUsd, overheadUsd, frontier }`. `savedUsd` is null
/// whenever the frontier model, any request or any decision call has no known price: unknown is
/// never $0.
pub fn router_saving(requests: &[Value], frontier: &Value, decision_cost: f64, price: &Pricer) -> Value {
    if !frontier.truthy("model") {
        return json!({"routedTokens": 0, "savedTokens": 0, "savedUsd": null, "overheadUsd": null, "frontier": null});
    }
    let (mut routed, mut baseline, mut actual, mut overhead) = (0.0, 0.0, 0.0, 0.0);
    let mut priced = decision_cost.is_finite();
    for row in requests {
        if !json::truthy(row) {
            continue;
        }
        let same = row.at("model") == frontier.at("model");
        if !same {
            routed += count(row, "input") + count(row, "output") + count(row, "cacheRead") + count(row, "cacheWrite");
        }
        let cost = row.at("cost").as_f64().filter(|cost| cost.is_finite());
        match cost {
            None => priced = false,
            Some(cost) => {
                actual += cost;
                if row.truthy("agent") {
                    overhead += cost;
                }
            }
        }
        if row.truthy("agent") {
            continue;
        }
        let would = if same {
            cost
        } else {
            price
                .cost(&Request {
                    model: js::string(frontier.at("model")),
                    input: count(row, "input"),
                    output: count(row, "output"),
                    cache_read: count(row, "cacheRead"),
                    cache_write: count(row, "cacheWrite"),
                    ..Request::default()
                })
                .filter(|cost| cost.is_finite())
        };
        match would {
            Some(would) => baseline += would,
            None => priced = false,
        }
    }
    let round = |n: f64| js::round(n * 1e9) / 1e9;
    json!({
        "routedTokens": number(routed),
        "savedTokens": 0,
        "savedUsd": if priced { number(round(baseline - actual - decision_cost)) } else { Value::Null },
        "overheadUsd": if priced { number(round(overhead)) } else { Value::Null },
        "frontier": frontier.at("model").clone(),
    })
}
