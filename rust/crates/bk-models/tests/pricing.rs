//! Prices, billing kinds, the speed ledger, request rows and the backfill against the JavaScript's own answers.

mod common;

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, Map, Value, json::number};
use bk_models::{
    BillingFacts, Parts, Pricer, ProviderBilling, Rate, RateTable, Request, RequestRow, Seen, Source, SpeedLedger, Speeds, TokenRates, add_request,
    backfill_run_prices, billing_of, clear_model_aliases, note_model_alias, override_rate, price_info, price_key, rate_of, recorded_model,
    repair_providerless_billing, request_cost, request_row, set_provider_billing, slim_prices, speed_of_value,
};
use bk_state::Run;
use common::{Answer, Ctx, Step, replay, text, undefined};

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

fn nullable(value: Option<Value>) -> Answer {
    Ok(Some(value.unwrap_or(Value::Null)))
}

fn tokens_json(rates: &TokenRates) -> Value {
    let mut out = Map::new();
    for (key, value) in [
        ("input", rates.input),
        ("output", rates.output),
        ("cacheRead", rates.cache_read),
        ("cacheWrite", rates.cache_write),
        ("cacheWrite1h", rates.cache_write_1h),
    ] {
        out.insert(key.into(), number(value));
    }
    Value::Object(out)
}

fn speeds_json(speeds: &Speeds) -> Map {
    let Value::Object(mut out) = tokens_json(&speeds.standard) else { unreachable!("made just above") };
    out.insert("fast".into(), speeds.fast.as_ref().map_or(Value::Null, tokens_json));
    out.insert("ultrafast".into(), speeds.ultrafast.as_ref().map_or(Value::Null, tokens_json));
    out
}

fn rate_json(rate: &Rate) -> Value {
    let mut out = speeds_json(&rate.speeds);
    let tiers = rate.tiers.iter().map(|tier| bk_base::json!({ "threshold": number(tier.threshold), "rate": speeds_json(&tier.speeds) })).collect();
    out.insert("tiers".into(), Value::Array(tiers));
    Value::Object(out)
}

fn table_json(table: &RateTable) -> Value {
    bk_base::json!({
        "size": table.len(),
        "aliases": table.aliases().map(|(alias, target)| bk_base::json!([alias, target])).collect::<Vec<_>>(),
        "entries": table.iter().map(|(key, rate)| bk_base::json!([key, rate_json(rate)])).collect::<Vec<_>>(),
    })
}

/// A request as the JavaScript's tests write it.
fn request_of(data: &Value) -> Request {
    let count = |key: &str| data.number(key).unwrap_or(0.0);
    Request {
        model: text(data.at("model")),
        resolved_model: (!data.at("resolvedModel").is_null()).then(|| text(data.at("resolvedModel"))),
        input: count("input"),
        output: count("output"),
        cache_read: count("cacheRead"),
        cache_write: count("cacheWrite"),
        cache_write_1h: count("cacheWrite1h"),
        speed: speed_of_value(data.at("speed")),
    }
}

fn parts_json(parts: &Parts) -> Value {
    bk_base::json!({
        "input": number(parts.input), "cacheRead": number(parts.cache_read), "cacheWrite": number(parts.cache_write), "output": number(parts.output), "total": number(parts.total),
        "saved": number(parts.saved), "tier": parts.tier.map_or(Value::Null, number),
    })
}

/// A row as the JavaScript's tests write it.
fn row_of(row: &Value) -> RequestRow {
    RequestRow {
        model: text(row.at("model")),
        input: row.number("input").unwrap_or(0.0),
        output: row.number("output").unwrap_or(0.0),
        cache_read: row.number("cacheRead").unwrap_or(0.0),
        cache_write: row.number("cacheWrite").unwrap_or(0.0),
        cache_write_1h: row.number("cacheWrite1h"),
        speed: speed_of_value(row.at("speed")),
        cost: row.number("cost"),
        parts: None,
    }
}

/// A usage with a long list of requests, as it is shown.
fn view(usage: &Map) -> Value {
    let mut out = usage.clone();
    if let Some(rows) = usage.get("requests").and_then(Value::as_array).filter(|rows| rows.len() > 5) {
        out.insert("requests".into(), bk_base::json!({ "length": rows.len(), "first": rows[0], "last": rows[rows.len() - 1] }));
    }
    Value::Object(out)
}

fn mixed(at: usize) -> RequestRow {
    if at % 7 == 6 {
        RequestRow {
            model: "m".into(),
            input: 3.0,
            output: 4.0,
            cache_read: 5.0,
            cache_write: 6.0,
            cache_write_1h: Some(2.0),
            speed: speed_of_value(&Value::from(if at % 2 == 1 { "fast" } else { "ultrafast" })),
            cost: None,
            parts: None,
        }
    } else {
        RequestRow {
            model: "m".into(),
            input: 1.0,
            output: 2.0,
            cache_read: 1.0,
            cache_write: 1.0,
            cache_write_1h: Some(1.0),
            speed: speed_of_value(&Value::from("fast")),
            cost: Some(0.0003 + at as f64 * 1e-5),
            parts: None,
        }
    }
}

#[test]
fn the_javascript_answers_are_ours() {
    let mut ctx = Ctx::default();
    let mut pricers: HashMap<String, Pricer> = HashMap::new();
    let mut usages: HashMap<String, Map> = HashMap::new();
    let mut ledgers: HashMap<String, SpeedLedger> = HashMap::new();
    clear_model_aliases();
    let steps = replay("pricing", |step: &Step| {
        let arg = |at: usize| step.args.get(at).unwrap_or(&Value::Null);
        let id = step.id.unwrap_or_default().to_owned();
        match step.call {
            "clear" => {
                clear_model_aliases();
                Ok(None)
            }
            "note" => {
                note_model_alias(&text(arg(0)), &text(arg(1)));
                Ok(None)
            }
            "const" => {
                ctx.keep(&id, arg(0).clone());
                Ok(None)
            }
            "table" => {
                ctx.keep_table(&id, arg(0));
                Ok(None)
            }
            "tableView" => some(table_json(ctx.table(arg(0)).expect("a table"))),
            "rateOf" => nullable(rate_of(arg(0)).map(|rate| rate_json(&rate))),
            "priceKeys" => {
                let table = ctx.table(arg(0)).expect("a table");
                let models = ctx.value(arg(1));
                some(models.as_array().unwrap().iter().map(|model| price_key(table, &text(model), None).map_or(Value::Null, Value::from)).collect::<Vec<_>>())
            }
            "priceKey" => {
                let table = ctx.table(arg(0)).expect("a table");
                let resolved = arg(2).as_str();
                nullable(price_key(table, &text(arg(1)), resolved).map(Value::from))
            }
            "requestCosts" => {
                let table = ctx.table(arg(0)).expect("a table");
                let rate = table.get(arg(1).as_str().unwrap()).expect("a priced key");
                let requests = ctx.value(arg(2));
                some(
                    requests
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|request| {
                            let cost = request_cost(rate, &request_of(request));
                            Value::Array([cost.input, cost.cache_read, cost.cache_write, cost.output, cost.total].into_iter().map(number).collect())
                        })
                        .collect::<Vec<_>>(),
                )
            }
            "pricer" => {
                let table = Arc::new(ctx.table(arg(0)).expect("a table").clone());
                pricers.insert(id, Pricer::new(table, arg(1), None));
                Ok(None)
            }
            "priced" => {
                let pricer = &pricers[arg(0).get("$obj").and_then(Value::as_str).unwrap()];
                let asked = ctx.value(arg(1));
                some(
                    asked
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|request| {
                            let request = request_of(request);
                            let found = pricer.lookup(&request.model, request.resolved_model.as_deref());
                            bk_base::json!({
                                "cost": pricer.cost(&request).map_or(Value::Null, number),
                                "parts": pricer.parts(&request).map_or(Value::Null, |parts| parts_json(&parts)),
                                "found": found.map_or(Value::Null, |found| bk_base::json!({ "key": found.key, "override": found.is_override })),
                            })
                        })
                        .collect::<Vec<_>>(),
                )
            }
            "overrideRateOf" => nullable(override_rate(arg(0)).map(|rate| rate_json(&rate))),
            "speedOf" => nullable(if undefined(arg(0)) { None } else { speed_of_value(arg(0)).map(|speed| Value::from(speed.as_str())) }),
            "priceInfo" => {
                let pricer = &pricers[arg(1).get("$obj").and_then(Value::as_str).unwrap()];
                let model = (!arg(0).is_null() && !undefined(arg(0))).then(|| text(arg(0)));
                some(price_info(model.as_deref(), pricer, arg(2)))
            }
            "priceInfoSourced" => {
                let spec = arg(0);
                let source = match (spec.get("litellm"), spec.get("shipped")) {
                    (Some(at), _) => Some(Source { kind: "litellm", fetched_at: at.as_i64() }),
                    (_, Some(at)) => Some(Source { kind: "shipped", fetched_at: at.as_i64() }),
                    _ => None,
                };
                let table = Arc::new(RateTable::parse(&serde_json::json!({})));
                let _ = table;
                let doc_table = Arc::new(ctx_opus(&ctx));
                some(price_info(Some("opus"), &Pricer::new(doc_table, &Value::Null, source), &bk_base::json!({})))
            }
            "billingOf" => {
                let facts = arg(0);
                some(
                    billing_of(BillingFacts {
                        provider: facts.as_str().or(facts.text("provider")),
                        metered: facts.yes("metered"),
                        local: facts.yes("local"),
                        credits: facts.yes("credits"),
                    })
                    .as_str(),
                )
            }
            "billingsOf" => {
                let kinds = ctx.value(arg(0));
                some(
                    kinds
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|facts| {
                            Value::from(
                                billing_of(BillingFacts {
                                    provider: facts.text("provider"),
                                    metered: facts.yes("metered"),
                                    local: facts.yes("local"),
                                    credits: facts.yes("credits"),
                                })
                                .as_str(),
                            )
                        })
                        .collect::<Vec<_>>(),
                )
            }
            "setProviderBilling" => {
                let hint = arg(1);
                set_provider_billing(&text(arg(0)), ProviderBilling { metered: hint.yes("metered"), local: hint.yes("local") });
                Ok(None)
            }
            "recordedModels" => {
                let datas = ctx.value(arg(0));
                let table = ctx.table(arg(1)).expect("a table");
                some(datas.as_array().unwrap().iter().map(|data| Value::from(recorded_model(data, Some(table)))).collect::<Vec<_>>())
            }
            "requestRows" => {
                let datas = ctx.value(arg(0));
                let pricer = &pricers[arg(1).get("$obj").and_then(Value::as_str).unwrap()];
                some(
                    datas
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|data| !data.is_null())
                        .map(|data| {
                            let row = request_row(data, pricer);
                            let values = |each: Value| each.as_object().map_or(each.clone(), |fields| Value::Array(fields.values().cloned().collect()));
                            bk_base::json!({ "row": values(row.to_json()), "parts": row.parts.map_or(Value::Null, |parts| values(parts_json(&parts))) })
                        })
                        .collect::<Vec<_>>(),
                )
            }
            "usage" => {
                usages.insert(id, Map::new());
                Ok(None)
            }
            "usageFrom" => {
                usages.insert(id, arg(0).as_object().cloned().unwrap_or_default());
                Ok(None)
            }
            "addRequest" => {
                let name = arg(0).get("$obj").and_then(Value::as_str).unwrap();
                let pricer = &pricers[arg(2).get("$obj").and_then(Value::as_str).unwrap()];
                let spec = arg(1);
                let row = match spec.get("data") {
                    Some(data) => request_row(data, pricer),
                    None => row_of(spec.at("row")),
                };
                let usage = usages.get_mut(name).unwrap();
                add_request(usage, &row);
                some(view(usage))
            }
            "addMany" => {
                let usage = usages.get_mut(arg(0).get("$obj").and_then(Value::as_str).unwrap()).unwrap();
                for at in 0..arg(1).as_u64().unwrap() as usize {
                    let row = if arg(2).as_str() == Some("same") {
                        RequestRow {
                            model: "m".into(),
                            input: 1.0,
                            output: 0.0,
                            cache_read: 0.0,
                            cache_write: 0.0,
                            cache_write_1h: None,
                            speed: None,
                            cost: Some(0.001),
                            parts: None,
                        }
                    } else {
                        mixed(at)
                    };
                    add_request(usage, &row);
                }
                Ok(None)
            }
            "showUsage" => some(view(&usages[arg(0).get("$obj").and_then(Value::as_str).unwrap()])),
            "ledger" => {
                let options = arg(0);
                ledgers.insert(id, SpeedLedger::new(options.whole("keepMs").unwrap_or(30 * 60_000), options.whole("max").unwrap_or(400)));
                Ok(None)
            }
            "record" => {
                let ledger = ledgers.get_mut(arg(0).get("$obj").and_then(Value::as_str).unwrap()).unwrap();
                let entry = arg(1);
                ledger.record(
                    &Seen {
                        provider: entry.text("provider").unwrap_or_default(),
                        model: entry.text("model").unwrap_or_default(),
                        session: entry.text("session"),
                        speed: entry.text("speed"),
                        resolved: entry.text("resolved"),
                    },
                    arg(2).as_i64().unwrap(),
                );
                some(ledger.len())
            }
            "used" => {
                let ledger = &ledgers[arg(0).get("$obj").and_then(Value::as_str).unwrap()];
                let query = arg(1);
                let found = ledger.used(
                    query.text("provider").unwrap_or_default(),
                    query.text("model").unwrap_or_default(),
                    query.text("session"),
                    query.whole("since").unwrap_or(0),
                );
                nullable(found.map(|used| {
                    let mut out = Map::new();
                    if let Some(speed) = used.speed {
                        out.insert("speed".into(), speed.as_str().into());
                    }
                    out.insert("model".into(), used.model.map_or(Value::Null, Value::from));
                    Value::Object(out)
                }))
            }
            "slimOf" => some(slim_prices(arg(0))),
            "backfill" => {
                let mut runs: Vec<Run> = arg(0).as_array().unwrap().iter().map(|run| serde_json::from_value(run.clone()).unwrap_or_default()).collect();
                let pricer = &pricers[arg(1).get("$obj").and_then(Value::as_str).unwrap()];
                let changed = backfill_run_prices(&mut runs, pricer);
                let shown: Vec<Value> = runs.iter().map(|run| bk_base::json!({ "model": run.field("model"), "usage": run.field("usage") })).collect();
                some(bk_base::json!({ "changed": changed, "runs": shown }))
            }
            "repair" => {
                let mut runs: Vec<Run> = arg(0).as_array().unwrap().iter().map(|run| serde_json::from_value(run.clone()).unwrap_or_default()).collect();
                let changed = repair_providerless_billing(&mut runs);
                let shown: Vec<Value> = runs.iter().map(|run| bk_base::json!({ "model": run.field("model"), "usage": run.field("usage") })).collect();
                some(bk_base::json!({ "changed": changed, "runs": shown }))
            }
            "shippedSize" => some(RateTable::shipped().len()),
            "shippedKey" => nullable(price_key(RateTable::shipped(), &text(arg(0)), None).map(Value::from)),
            "shippedCost" => {
                let table = RateTable::shipped();
                let Some(key) = price_key(table, &text(arg(0)), None) else { return Ok(Some(Value::Null)) };
                let cost = request_cost(table.get(&key).unwrap(), &request_of(arg(1)));
                some(
                    bk_base::json!({ "key": key, "input": number(cost.input), "cacheRead": number(cost.cache_read), "cacheWrite": number(cost.cache_write), "output": number(cost.output), "total": number(cost.total) }),
                )
            }
            "shippedAlias" => nullable(RateTable::shipped().alias(&text(arg(0))).map(Value::from)),
            other => panic!("no step {other}"),
        }
    });
    clear_model_aliases();
    assert!(steps > 300);
}

/// The table of the document the JavaScript's `priceInfoSourced` uses (the "opus" one of the steps).
fn ctx_opus(ctx: &Ctx) -> RateTable {
    ctx.table(&bk_base::json!({ "$obj": "opus" })).expect("the opus table").clone()
}
