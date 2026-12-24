//! Usage reports, the ledger, `/cost` and the CSV against the JavaScript's own answers.

mod common;

use std::collections::HashMap;

use bk_base::{Json, Map, Value, js};
use bk_models::usage::{
    CacheAsk, CacheSummary, CacheUsage, ChatCache, CostAsk, CsvAsk, Filters, ReportOptions, Row, ToolSchema, Total, billing_of_run, cache_hit_rate, chat_usage,
    cost_text, day_key, decision_line, first_prompt_tokens, group_key, harness_label, harness_of, hour_key, job_usage, model_of, outcome_of, percentile_sorted,
    range_buckets, range_field, run_api_cost, run_context_breakdown, run_cost, saving_tips, source_of, tool_schema_tokens, usage_csv, usage_report,
    usage_turns,
};
use bk_state::{Doc, Run, State};
use common::{Answer, Step, replay, state_of, undefined};

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

fn said<T: Into<Value>>(result: bk_base::Result<T>) -> Answer {
    result.map(|value| Some(value.into())).map_err(|error| error.message().to_owned())
}

fn nullable(value: Option<f64>) -> Value {
    value.map_or(Value::Null, bk_base::json::number)
}

/// The cache the generator described: what `usageSummary` gives.
struct Cache(Value);

impl CacheSummary for Cache {
    fn usage_summary(&self, _ask: &CacheAsk) -> CacheUsage {
        let by_chat = self
            .0
            .list("byChat")
            .iter()
            .map(|pair| {
                let items = pair.as_array().cloned().unwrap_or_default();
                let each = items.get(1).cloned().unwrap_or(Value::Null);
                (
                    items.first().and_then(Value::as_str).unwrap_or_default().to_owned(),
                    ChatCache {
                        cache: each.at("cache").clone(),
                        cold_misses: each.number("coldMisses").unwrap_or(0.0),
                        ttl_mismatch: each.yes("ttlMismatch"),
                        ttl_mismatch_count: each.number("ttlMismatchCount").unwrap_or(0.0),
                        requests: each.number("requests").unwrap_or(0.0),
                        breaks: each.number("breaks").unwrap_or(0.0),
                    },
                )
            })
            .collect();
        CacheUsage {
            cold_misses: self.0.number("coldMisses").unwrap_or(0.0),
            ttl_mismatch_sessions: self.0.number("ttlMismatchSessions").unwrap_or(0.0),
            ttl_mismatches: self.0.list("ttlMismatches").to_vec(),
            by_chat,
        }
    }
}

/// What a report says in short (the generator's `brief`).
fn brief(out: &Value) -> Value {
    let totals = out.at("totals");
    let mut map = Map::new();
    for key in ["botId", "chatId", "billing", "harness"] {
        if out.has(key) {
            map.insert(key.into(), out.at(key).clone());
        }
    }
    for key in ["turns", "input", "output", "cost", "apiCost"] {
        map.insert(key.into(), totals.at(key).clone());
    }
    map.insert("kinds".into(), Value::Array(totals.at("billing").as_object().map_or(vec![], |kinds| kinds.keys().map(|key| key.as_str().into()).collect())));
    let rows = |key: &str, fields: &[&str]| {
        Value::Array(out.list(key).iter().map(|row| Value::Array(fields.iter().map(|field| row.at(field).clone()).collect())).collect())
    };
    map.insert("harnesses".into(), rows("byHarness", &["harness", "turns"]));
    map.insert("models".into(), rows("byModel", &["model", "provider", "turns"]));
    map.insert("bots".into(), rows("byBot", &["botId", "name", "turns"]));
    let ids = |key: &str, field: &str| Value::Array(out.list(key).iter().map(|row| row.at(field).clone()).collect());
    map.insert("picker".into(), Value::Array(vec![ids("harnesses", "id"), ids("bots", "id")]));
    if out.has("decisions") {
        map.insert("decisions".into(), out.at("decisions").at("calls").clone());
    }
    let days: Vec<String> = out.list("byDay").iter().map(|day| js::string(day.at("turns"))).collect();
    map.insert("days".into(), days.join(",").into());
    Value::Object(map)
}

fn picked(out: Value, pick: &Value) -> Value {
    let keys: Vec<&str> = pick.as_array().map(|keys| keys.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if keys.first() == Some(&"@brief") {
        return brief(&out);
    }
    Value::Object(keys.into_iter().filter(|key| out.has(key)).map(|key| (key.to_owned(), out.at(key).clone())).collect())
}

fn report(state: &State, args: &[Value]) -> Answer {
    let options = args.get(1).unwrap_or(&Value::Null);
    let cache = options.has("cacheSummary").then(|| Cache(options.at("cacheSummary").clone()));
    let mut asked = ReportOptions::from_json(options, 0);
    asked.cache = cache.as_ref().map(|cache| cache as &dyn CacheSummary);
    let out = usage_report(state, &asked).map_err(|error| error.message().to_owned())?;
    Ok(Some(match args.get(2).filter(|pick| pick.is_array()) {
        Some(pick) => picked(out, pick),
        None => out,
    }))
}

fn limit(options: &Value) -> Option<f64> {
    options.has("limit").then(|| js::to_number(options.at("limit")))
}

fn row_of(each: &Value) -> Row {
    let mut head = Vec::new();
    for (key, name) in [("botId", "botId"), ("name", "name"), ("model", "model")] {
        if let Some(text) = each.text(key) {
            head.push((name, Value::from(text)));
        }
    }
    let mut total = Total::default();
    let n = |key: &str| each.number(key).unwrap_or(0.0);
    total.turns = n("turns");
    total.api_priced = n("apiPriced");
    total.api_cost = n("apiCost");
    total.fast_turns = n("fastTurns");
    total.fast_api_cost = n("fastApiCost");
    total.unpriced = n("unpriced");
    total.long_context = n("longContext");
    total.long_context_cost = n("longContextCost");
    total.cache_hit_rate = each.number("cacheHitRate");
    Row { head, total, performance: None, tail: Map::new() }
}

fn run_of(spec: &Value) -> Run {
    let items = spec.as_array().cloned().unwrap_or_default();
    let mut map = Map::new();
    map.insert("id".into(), "x".into());
    map.insert("chatId".into(), "c".into());
    map.insert("time".into(), 1000.into());
    map.insert("status".into(), "Completed".into());
    for (key, at) in [("model", 1), ("usage", 0)] {
        if let Some(value) = items.get(at).filter(|value| !undefined(value)) {
            map.insert(key.into(), value.clone());
        }
    }
    if let Some(more) = items.get(2).and_then(Value::as_object) {
        map.extend(more.clone());
    }
    Run::from_map(map)
}

fn flat(run: &Run) -> Value {
    let breakdown = run_context_breakdown(run).map_or(Value::Null, |ctx| {
        let mut map = Map::new();
        for (key, value) in
            [("system", ctx.system), ("tools", ctx.tools), ("subagents", ctx.subagents), ("conversation", ctx.conversation), ("total", ctx.total)]
        {
            map.insert(key.into(), bk_base::json::number(value));
        }
        Value::Object(map)
    });
    Value::Array(vec![
        nullable(run_cost(run)),
        nullable(run_api_cost(run)),
        billing_of_run(run).into(),
        outcome_of(run).into(),
        source_of(run).into(),
        breakdown,
        nullable(first_prompt_tokens(run)),
        nullable(tool_schema_tokens(run)),
        model_of(run).into(),
        harness_of(run).into(),
    ])
}

#[test]
fn the_javascript_answers_are_ours() {
    let mut states: HashMap<String, State> = HashMap::new();
    let steps = replay("usage", |step: &Step| {
        let arg = |at: usize| step.args.get(at).unwrap_or(&Value::Null);
        let state = || states.get(arg(0).get("$obj").and_then(Value::as_str).unwrap_or_default()).expect("a state the steps made");
        match step.call {
            "state" => {
                states.insert(step.id.unwrap_or_default().to_owned(), state_of(arg(0)));
                Ok(None)
            }
            "report" => report(state(), step.args),
            "tips" => report(state(), &[arg(0).clone(), arg(1).clone(), Value::from(vec!["tips"])]),
            "chatUsage" => Ok(Some(chat_usage(state(), arg(1).as_str().unwrap_or_default(), limit(arg(2))).unwrap_or(Value::Null))),
            "usageTurns" => {
                let options = arg(1);
                said(usage_turns(state(), options.text("chatId"), options.text("botId"), limit(options)).map(Value::Array))
            }
            "jobUsage" => Ok(Some(arg(1).as_str().and_then(|job| job_usage(state(), job)).unwrap_or(Value::Null))),
            "costText" => {
                let options = arg(1);
                let ask = CostAsk {
                    chat_id: options.text("chatId").unwrap_or_default(),
                    run_id: options.text("runId"),
                    form: options.text("form").unwrap_or_default(),
                    now: options.whole("now").unwrap_or(0),
                    time_zone: options.text("timeZone"),
                };
                said(cost_text(state(), &ask))
            }
            "csv" => {
                let options = arg(1);
                let ask = CsvAsk {
                    days: options.whole("days").unwrap_or(30),
                    now: options.whole("now").unwrap_or(0),
                    time_zone: options.text("timeZone"),
                    harness: options.text("harness"),
                    range: options.has("range").then(|| options.at("range")),
                };
                said(usage_csv(state(), &ask))
            }
            "decisionLine" => {
                let options = arg(1);
                let out = usage_report(state(), &ReportOptions::from_json(options, 0)).map_err(|error| error.message().to_owned())?;
                some(out.has("decisions").then(|| decision_line(out.at("decisions"))).map_or(Value::Null, Value::from))
            }
            "rangeField" => some(match range_field(arg(0), arg(1).as_i64().unwrap_or(0)) {
                Ok(range) => range.to_json(),
                Err(sentence) => sentence.into(),
            }),
            "rangeBuckets" => {
                let buckets = range_buckets(arg(0).as_i64().unwrap_or(0), arg(1).as_i64().unwrap_or(0), arg(2).as_str());
                let mut map = Map::new();
                map.insert("unit".into(), buckets.unit.into());
                map.insert("keys".into(), Value::Array(buckets.keys.iter().map(|key| key.as_str().into()).collect()));
                some(Value::Object(map))
            }
            "groupKey" => said(group_key(arg(0).as_str().unwrap_or_default(), arg(1).as_str().unwrap_or_default())),
            "dayKey" => some(day_key(arg(0).as_i64().unwrap_or(0), arg(1).as_str())),
            "hourKey" => some(hour_key(arg(0).as_i64().unwrap_or(0), arg(1).as_str())),
            "filters" => {
                let checked = Filters::from_json(arg(0)).check().map_err(|error| error.message().to_owned())?;
                let mut map = Map::new();
                for (key, value) in [("harness", checked.harness), ("botId", checked.bot_id), ("chatId", checked.chat_id), ("billing", checked.billing)] {
                    if let Some(value) = value {
                        map.insert(key.into(), value.into());
                    }
                }
                some(Value::Object(map))
            }
            "harnessLabels" => some(Value::Array(
                arg(0).as_array().map(|ids| ids.iter().map(|id| harness_label(id.as_str().unwrap_or_default()).into()).collect()).unwrap_or_default(),
            )),
            "percentile" => {
                let sorted: Vec<f64> = arg(0).as_array().map(|list| list.iter().filter_map(Value::as_f64).collect()).unwrap_or_default();
                some(nullable(percentile_sorted(&sorted, arg(1).as_f64().unwrap_or(0.0))))
            }
            "hitRate" => some(Value::Array(
                arg(0)
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .map(|each| {
                                let n = |key: &str| if undefined(each) { 0.0 } else { each.number(key).unwrap_or(0.0) };
                                nullable(cache_hit_rate(n("input"), n("cacheRead"), n("cacheWrite")))
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            )),
            "runs" => some(Value::Array(arg(0).as_array().map(|specs| specs.iter().map(|spec| flat(&run_of(spec))).collect()).unwrap_or_default())),
            "savingTips" => {
                let input = arg(0);
                let rows = |key: &str| -> Vec<Row> { input.list(key).iter().map(row_of).collect() };
                let (by_bot_model, by_model) = (rows("byBotModel"), rows("byModel"));
                let mut totals = row_of(input.at("totals"));
                totals.total.long_context = input.at("totals").number("longContext").unwrap_or(0.0);
                let schemas: Vec<ToolSchema> = input
                    .list("toolSchemas")
                    .iter()
                    .map(|each| ToolSchema {
                        tools: each.number("tools"),
                        tokens: each.number("tokens").unwrap_or(0.0),
                        loading: each.text("loading").map(str::to_owned),
                        time: each.whole("time").unwrap_or(0),
                    })
                    .collect();
                some(Value::Array(saving_tips(&by_bot_model.iter().collect::<Vec<_>>(), &by_model.iter().collect::<Vec<_>>(), &totals, &schemas)))
            }
            other => panic!("the generator has a call this test doesn't know: {other}"),
        }
    });
    assert!(steps > 250, "{steps} steps");
}
