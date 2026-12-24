//! The `assistant.usage` event of desktop/canvas.mjs: what a model request cost, kept on the run.

use bk_base::{Json, JsonMut, Map, Value, js, json::number};
use bk_models::pricing::{Billing, BillingFacts, MAX_REQUESTS, add_request, billing_of, pricer, recorded_model, request_row, speed_ledger};
use bk_state::{Chat, Run};

use crate::util::{Fields, items_mut};

/// `Math.round(value * scale) / scale`.
fn round_to(value: f64, scale: f64) -> f64 {
    js::round(value * scale) / scale
}

/// `usage[key] || 0` as a number.
fn held(usage: &Map, key: &str) -> f64 {
    usage.at(key).as_f64().unwrap_or(0.0)
}

/// `data[key] || 0` as a number.
fn count(data: &Value, key: &str) -> f64 {
    data.number(key).unwrap_or(0.0)
}

/// `Number.isFinite(data[key])`.
fn finite(data: &Value, key: &str) -> Option<f64> {
    data.number(key).filter(|value| value.is_finite())
}

/// The events's request rows: the list it carries, or the event itself as the one request.
fn request_rows(data: &Value) -> Vec<&Value> {
    match data.at("requests").as_array() {
        Some(rows) if !rows.is_empty() => rows.iter().collect(),
        _ => vec![data],
    }
}

/// `{ ...each, model: each.model ?? data.model }`: a request with the turn's model when it has none.
fn with_model(each: &Value, data: &Value) -> Map {
    let mut merged = each.as_object().cloned().unwrap_or_default();
    let model = if each.at("model").is_null() { data.at("model") } else { each.at("model") };
    if !model.is_null() {
        merged.insert("model".into(), model.clone());
    }
    merged
}

/// Marks the row that [`add_request`] just kept with who it was for and how it was billed.
fn mark_row(usage: &mut Map, kept: bool, agent: Option<&str>, billing: Option<&str>) {
    if !kept {
        return;
    }
    if let Some(Value::Object(row)) = usage.list_mut("requests").last_mut() {
        if let Some(agent) = agent {
            row.insert("agent".into(), js::head(agent, 40).into());
        }
        if let Some(billing) = billing {
            row.insert("billing".into(), billing.into());
        }
    }
}

fn kept_next(usage: &Map) -> bool {
    usage.list("requests").len() < MAX_REQUESTS
}

/// Records one `assistant.usage` event. Gives true when it handled it.
pub(super) fn record_usage(run: &mut Run, chat: Option<&Chat>, data: &Value, agent_id: Option<&str>) -> bool {
    if !bk_base::json::truthy(data) {
        return false;
    }
    let price = pricer();
    let model = run.model.clone().map(Value::Object).unwrap_or(Value::Null);
    let mut u = run.usage.take().unwrap_or_else(|| Fields::new().put("input", 0).put("output", 0).end());
    // `input` is the uncached input. Both cache counts are kept, as 0 when none was used: a run that has
    // `cacheWrite` was counted this way, so its cache hit rate can be trusted.
    u.insert("input".into(), number(held(&u, "input") + count(data, "inputTokens")));
    u.insert("output".into(), number(held(&u, "output") + count(data, "outputTokens")));
    u.insert("cacheRead".into(), number(held(&u, "cacheRead") + count(data, "cacheReadTokens")));
    u.insert("cacheWrite".into(), number(held(&u, "cacheWrite") + count(data, "cacheWriteTokens")));
    let metered = data.yes("metered");
    let local = data.yes("local");
    let credits = finite(data, "aiCredits").is_some();

    // Who pays: a plan's turn stays a plan's whichever harness ran it. A worker (a subagent or teammate,
    // `agentId`) on another provider is billed as its own provider bills it (`workerProvider`, set by the
    // one who started it): it never relabels the turn, and its cost is kept apart.
    if let (Some(agent), true) = (agent_id, data.truthy("workerProvider")) {
        let provider = js::string(data.at("workerProvider"));
        let kind = if data.at("billing").is_null() {
            billing_of(BillingFacts { provider: Some(&provider), metered, local, credits }).as_str().to_owned()
        } else {
            js::string(data.at("billing"))
        };
        // Tokens were added to the turn above; the price goes to the worker's own billing kind.
        let workers = u.object_mut("workers");
        if workers.at(&kind).is_null() {
            workers.insert(kind.clone(), Fields::new().put("requests", 0).put("apiCost", 0).put("priced", true).value());
        }
        let mut part = workers.at(&kind).as_object().cloned().unwrap_or_default();
        let mut listed = 0.0;
        for each in request_rows(data) {
            let row = request_row(&Value::Object(with_model(each, data)), &price);
            let kept = kept_next(&u);
            add_request(&mut u, &row);
            mark_row(&mut u, kept, Some(agent), Some(&kind));
            part.insert("requests".into(), number(held(&part, "requests") + 1.0));
            match row.cost {
                None => {
                    part.insert("priced".into(), false.into());
                }
                Some(cost) => {
                    listed += cost;
                    part.insert("apiCost".into(), number(round_to(held(&part, "apiCost") + cost, 1e9)));
                }
            }
        }
        // Real USD charged by a key provider (its own figure, else list price) or credits: never a plan or local model's.
        if kind == Billing::Api.as_str() || kind == Billing::Credits.as_str() {
            let priced = part.at("priced") != &Value::Bool(false) && bk_base::json::truthy(part.at("priced"));
            let charged = finite(data, "cost").or(priced.then_some(listed));
            if let Some(charged) = charged {
                part.insert("cost".into(), number(round_to(held(&part, "cost") + charged, 1e11)));
            }
        }
        u.object_mut("workers").insert(kind, Value::Object(part));
        if let Some(duration) = data.number("duration").filter(|duration| *duration != 0.0) {
            u.insert("durationMs".into(), number(held(&u, "durationMs") + duration));
        }
        run.usage = Some(u);
        return true;
    }

    let provider = model.text("provider");
    let billing_value: Value =
        if data.at("billing").is_null() { billing_of(BillingFacts { provider, metered, local, credits }).as_str().into() } else { data.at("billing").clone() };
    let billing = billing_value.as_str().map(str::to_owned);
    u.insert("billing".into(), billing_value);
    let is = |kind: Billing| billing.as_deref() == Some(kind.as_str());
    // Every model request priced at API list price, then summed. A request the gateway answered for a plan
    // takes the model and speed the plan really used.
    let planned = is(Billing::Plan) && model.filled("harness").is_some_and(|harness| Some(harness) != provider);
    // What the turn's own model really was, when the gateway saw it answer an alias ("opus").
    let mut answered = data.at("resolvedModel").clone();
    for each in request_rows(data) {
        let merged = with_model(each, data);
        let asked = merged.get("model").cloned().unwrap_or(Value::Null);
        let used = if planned {
            let session = chat.map(|chat| chat.session_id.clone().unwrap_or_else(|| chat.id.clone()));
            speed_ledger().used(provider.unwrap_or_default(), asked.as_str().unwrap_or_default(), session.as_deref(), run.time)
        } else {
            None
        };
        let mut merged = merged;
        if let Some(used) = &used {
            match used.speed {
                Some(speed) => merged.insert("speed".into(), speed.as_str().into()),
                None => merged.remove("speed"),
            };
            if let Some(resolved) = used.model.as_ref().filter(|model| !model.is_empty()) {
                merged.insert("resolvedModel".into(), resolved.clone().into());
            }
        }
        let row = request_row(&Value::Object(merged), &price);
        if let Some(resolved) = used.as_ref().and_then(|used| used.model.as_ref()).filter(|model| !model.is_empty())
            && &asked == data.at("model")
            && answered.is_null()
        {
            answered = resolved.clone().into();
        }
        // A worker on the turn's own provider: its rows say whose they are, for the router's estimate.
        let kept = kept_next(&u);
        add_request(&mut u, &row);
        mark_row(&mut u, kept, agent_id, None);
    }
    // `cost` is real USD charged: a key's own figure (else the API price), Copilot credits at $0.01. A plan
    // or a local model charges nothing per token, so it records none, and never the credits the Copilot
    // runtime reports for a request it didn't bill.
    if is(Billing::Credits)
        && let Some(ai) = finite(data, "aiCredits")
    {
        u.insert("aiCredits".into(), number(round_to(held(&u, "aiCredits") + ai, 1e9)));
    }
    if is(Billing::Credits)
        && let Some(cost) = finite(data, "cost")
    {
        u.insert("cost".into(), number(round_to(held(&u, "cost") + cost, 1e11)));
    }
    if is(Billing::Api) {
        // A Copilot runtime's figure is AI credits, never what a key provider charged.
        if let (Some(cost), None) = (finite(data, "cost"), finite(data, "aiCredits")) {
            u.insert("reportedCost".into(), number(round_to(held(&u, "reportedCost") + cost, 1e11)));
        }
        // Worker requests on other providers live in `u.workers` (and their apiCost is also in `u.apiCost`),
        // so they are left out of the parent's own API charge to avoid double counting.
        let worker_api: f64 = u
            .object("workers")
            .into_iter()
            .flat_map(|workers| workers.values())
            .map(|worker| if worker.at("priced") != &Value::Bool(false) { held_value(worker, "apiCost") } else { 0.0 })
            .sum();
        let own_api = round_to(held(&u, "apiCost") - worker_api, 1e9).max(0.0);
        let charged = match u.at("reportedCost").as_f64() {
            Some(reported) => Some(reported),
            None if bk_base::json::truthy(u.at("priced")) => Some(own_api),
            None => None,
        };
        match charged {
            None => u.drop_field("cost"),
            Some(charged) => u.put("cost", number(charged)),
        }
    }
    if let Some(duration) = data.number("duration").filter(|duration| *duration != 0.0) {
        u.insert("durationMs".into(), number(held(&u, "durationMs") + duration));
    }
    if agent_id.is_none() && run.first_token_ms.is_none() && finite(data, "firstTokenMs").is_some_and(|first| first >= 0.0) {
        run.first_token_ms = finite(data, "firstTokenMs").map(js::round);
    }
    // Recorded as the model itself, never a family alias that a later generation would take over.
    if agent_id.is_none() && data.truthy("model") {
        let named = Fields::new().put("model", data.at("model").clone()).maybe("resolvedModel", (!answered.is_null()).then(|| answered.clone())).value();
        u.insert("model".into(), recorded_model(&named, Some(&price.table)).into());
    }
    // A helper's own tokens, for the turn's route: only what its model reported.
    if let Some(agent) = agent_id
        && let Some(helper) = items_mut(&mut run.extra, "agents").iter_mut().find(|helper| helper.text("id") == Some(agent))
    {
        let input = held_value(helper, "input") + count(data, "inputTokens") + count(data, "cacheReadTokens") + count(data, "cacheWriteTokens");
        helper.put("input", number(input));
        helper.put("output", number(held_value(helper, "output") + count(data, "outputTokens")));
    }
    run.usage = Some(u);
    true
}

fn held_value(value: &Value, key: &str) -> f64 {
    value.at(key).as_f64().unwrap_or(0.0)
}
